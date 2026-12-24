/**
 * Gopeed 夸克网盘解析扩展
 * @version 1.0.8
 * @author muyan556
 */

import superagent from 'superagent';

const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/2.5.20 Chrome/100.0.4896.160 Electron/18.3.5.4-b478491100 Safari/537.36 Channel/pckk_other_ch";
const API_BASE_URL = "https://pan.quark.cn";
const DRIVE_BASE_URL = "https://drive-pc.quark.cn";
const MAX_RETRY = 3;
const RETRY_DELAY = 1500;
const PAGE_SIZE = 100;
// 转存接口单批回传的 save_as_top_fids 上限为 100：206 个文件一批转存
// 实际全存进了网盘，却只回 100 个 fid，导致只解析出 100 个直链、其余
// 106 个成孤儿堆在转存文件夹。每批最多 100 个（Gopeed 解析上下文只有
// 60 秒，批数太多串行跑不完，批次之间还要并行，见 processSmartChunks）。
const MAX_SAVE_BATCH_FILES = 100;
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// 限并发 map，保持结果顺序。Gopeed 解析上下文只有 60 秒，扫描和转存
// 串行跑大分享必超时，必须并行。
async function mapLimit(items, limit, fn) {
    const results = new Array(items.length);
    let next = 0;
    async function worker() {
        while (next < items.length) {
            const i = next++;
            results[i] = await fn(items[i], i);
        }
    }
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
}

// 工具函数

function parseShareUrl(url) {
    if (!url || typeof url !== 'string') throw new Error('无效的分享链接');
    const clean = url.replace(/\[.*?\]/g, '').trim();
    let pwdId = '', passcode = '', pdirFid = '';

    const idMatch = clean.match(/\/s\/([a-zA-Z0-9]+)/);
    if (idMatch && idMatch[1]) pwdId = idMatch[1];
    else if (clean.length > 10 && clean.match(/^[a-zA-Z0-9]+$/)) pwdId = clean;

    const pwMatch = clean.match(/[?&](pwd|password|pw)=([a-zA-Z0-9]{4})/i);
    if (pwMatch && pwMatch[2]) passcode = pwMatch[2];

    const dirMatch = clean.match(/#\/list\/share\/([a-zA-Z0-9]+)/);
    if (dirMatch && dirMatch[1]) pdirFid = dirMatch[1];

    if (!pwdId) throw new Error('无法从链接中解析出分享 ID');
    return { pwdId, passcode, pdirFid };
}

// Cookie 管理

function getCookie() {
    return gopeed.storage.get('quark_cookie') || gopeed.settings.cookie;
}

function updateCookie(newCookie) {
    gopeed.storage.set('quark_cookie', newCookie);
    gopeed.logger.debug(`Cookie 已更新`);
}

// 网络请求 (使用 superagent)

async function requestApi(url, method, data = {}, retryCount = 0) {
    const cookie = getCookie();
    if (!cookie) throw new Error('未配置 Cookie，请在扩展设置中填入');

    try {
        let req;
        if (method === 'POST') {
            req = superagent.post(url).send(data);
        } else {
            req = superagent.get(url);
        }

        const response = await req
            .set({
                'Cookie': cookie,
                'User-Agent': USER_AGENT,
                'Referer': `${API_BASE_URL}/`,
                'Origin': API_BASE_URL,
                'Content-Type': 'application/json;charset=UTF-8'
            })
            .ok(res => true);  // 接受所有状态码，手动处理错误

        // __puus 刷新机制 (superagent 可以获取 set-cookie 头)
        updatePuusFromResponse(response);

        // 手动检查 HTTP 状态
        if (response.status >= 400) {
            throw new Error(`HTTP ${response.status}`);
        }

        const result = response.body;

        if (result.code === 40001 || result.code === 10000) {
            throw new Error(`Cookie 已失效或登录过期，请重新获取 (代码: ${result.code})`);
        }
        return result;
    } catch (error) {
        if (error.message.includes('Cookie 已失效')) throw error;
        if (retryCount < MAX_RETRY) {
            await sleep(RETRY_DELAY);
            return requestApi(url, method, data, retryCount + 1);
        }
        throw new Error(`网络请求失败: ${error.message}`);
    }
}

// 从响应头中提取并更新 __puus
function updatePuusFromResponse(response) {
    try {
        // superagent 可以访问 set-cookie 头
        const setCookies = Array.isArray(response.headers['set-cookie'])
            ? response.headers['set-cookie']
            : [response.headers['set-cookie']].filter(Boolean);

        const puusCookie = setCookies.find(c => c && c.startsWith('__puus'));

        if (puusCookie) {
            // 提取 __puus=value 部分 (去掉 ; 后面的属性)
            const puusPart = puusCookie.split(';')[0];
            if (puusPart) {
                const currentCookie = getCookie() || '';
                const cookieParts = currentCookie.split(';').map(s => s.trim());
                const puusIndex = cookieParts.findIndex(c => c.startsWith('__puus='));

                if (puusIndex >= 0) {
                    cookieParts[puusIndex] = puusPart;
                } else {
                    cookieParts.push(puusPart);
                }

                const newCookie = cookieParts.join('; ');
                updateCookie(newCookie);
                gopeed.logger.debug(`__puus 已自动刷新`);
            }
        }
    } catch (e) {
        // 静默失败
    }
}

// 夸克 API

async function apiGetToken(pwdId, passcode) {
    const url = `${API_BASE_URL}/1/clouddrive/share/sharepage/token?pr=ucpro&fr=pc&__dt=${Date.now()}`;
    const res = await requestApi(url, 'POST', { pwd_id: pwdId, passcode: passcode || '' });
    if (res.code !== 0) {
        if (res.code === 31001) throw new Error('此分享需要提取码，请在链接末尾加上 ?pwd=密码');
        if (res.code === 31002) throw new Error('分享链接已失效或被取消');
        throw new Error(`获取 Token 失败: ${res.message} (${res.code})`);
    }
    return res.data;
}

function extractDetailPayload(response) {
    // Quark has returned both {data:{list}} and {data:{data:{list}}}
    // during API migrations. Keep the parser independent of that envelope.
    const candidates = [
        response?.data,
        response?.data?.data,
        response?.data?.res,
        response?.res,
        response,
    ];
    for (const candidate of candidates) {
        if (Array.isArray(candidate)) return { list: candidate, metadata: response?.metadata || {} };
        if (!candidate || typeof candidate !== 'object') continue;
        const list = candidate.list || candidate.items || candidate.files;
        if (Array.isArray(list)) {
            return {
                list,
                metadata: candidate.metadata || response?.metadata || {},
                count: candidate.count,
                total: candidate.total,
            };
        }
    }
    return { list: [], metadata: response?.metadata || {} };
}

async function apiGetDetail(pwdId, stoken, pdirFid = '0', page = 1) {
    const rootFid = pdirFid || '0';
    // 不要用 URLSearchParams 拼这个 URL：1.0.6 改成它之后在 Gopeed
    // 运行时里扫描阶段稳定 HTTP 400（stoken 含 +/=，编码后被服务端拒），
    // 模板字符串 + encodeURIComponent 是真机验证过的写法。
    const url = `${API_BASE_URL}/1/clouddrive/share/sharepage/detail?pr=ucpro&fr=pc&pwd_id=${pwdId}&stoken=${encodeURIComponent(stoken)}&pdir_fid=${rootFid}&_page=${page}&_size=${PAGE_SIZE}&_sort=file_type:asc,updated_at:desc&__dt=${Date.now()}`;
    const res = await requestApi(url, 'GET');
    if (res.code !== 0) throw new Error(`获取文件列表失败: ${res.message || res.msg || res.code}`);
    const payload = extractDetailPayload(res);
    const metadata = payload.metadata || {};
    const list = payload.list || [];
    // metadata._total/_count 只作参考，不作分页终止依据；缺失时保持
    // 0（未知），绝不能兜底成本页条数，否则满页时会被误判为“已取完”。
    const count = Number(payload.count ?? metadata._count ?? metadata.count ?? 0);
    const total = Number(payload.total ?? metadata._total ?? metadata.total ?? 0);
    return { list, _count: Number.isFinite(count) ? count : 0, _total: Number.isFinite(total) ? total : 0 };
}

// 分页收集：是否还有下一页只看本页是否满页，不信 _total/_count。
// 满页就继续翻，直到短页/空页；整页都是已见 fid 时判定接口忽略了
// _page 参数，停下防死循环。总条数恰为页大小整数倍时多请求一页空页。
async function collectPagedDetail(fetchPage, pageSize = PAGE_SIZE) {
    const allFiles = [];
    const seenFids = new Set();
    let expectedTotal = 0;

    for (let page = 1; ; page++) {
        if (page > 1000) throw new Error('分享文件列表分页超过安全上限');
        const result = await fetchPage(page);
        const list = result.list || [];
        expectedTotal = Math.max(expectedTotal, result._total || 0);

        let newCount = 0;
        for (const item of list) {
            const fid = item?.fid;
            if (fid && seenFids.has(fid)) continue;
            if (fid) seenFids.add(fid);
            allFiles.push(item);
            newCount++;
        }

        if (list.length < pageSize || newCount === 0) break;
        gopeed.logger.debug(`正在获取第 ${page + 1} 页...`);
    }

    return { list: allFiles, total: expectedTotal };
}

async function apiGetAllDetail(pwdId, stoken, pdirFid = '0') {
    const rootFid = pdirFid || '0';
    return collectPagedDetail((page) => apiGetDetail(pwdId, stoken, rootFid, page));
}

async function apiSaveFile(pwdId, stoken, fidList, fidTokenList) {
    const url = `${DRIVE_BASE_URL}/1/clouddrive/share/sharepage/save?pr=ucpro&fr=pc`;
    const res = await requestApi(url, 'POST', {
        fid_list: fidList, fid_token_list: fidTokenList,
        to_pdir_fid: await getSaveFolderFid(), pwd_id: pwdId, stoken, pdir_fid: "0", scene: "link"
    });
    if (res.code !== 0) throw new Error(`转存失败 (代码:${res.code}): ${res.message}`);
    
    // 如果 API 同步返回了转存结果，直接取出 savedFids
    const syncFids = res.data?.task_resp?.data?.save_as?.save_as_top_fids;
    if (res.data?.task_sync && Array.isArray(syncFids) && syncFids.length > 0) {
        return { taskId: res.data.task_id, savedFids: syncFids };
    }
    return { taskId: res.data?.task_id };
}

async function apiPollTask(taskId, fileCount = 1) {
    const maxPollTimes = Math.min(300, 30 + fileCount);
    let pollCount = 0;
    gopeed.logger.info(`[任务 ${taskId}] 云端转存排队中...`);

    while (pollCount < maxPollTimes) {
        await sleep(1000);
        pollCount++;
        if (pollCount % 10 === 0) {
            gopeed.logger.info(`[任务 ${taskId}] 处理中... 已等待 ${pollCount} 秒`);
        }

        const url = `${DRIVE_BASE_URL}/1/clouddrive/task?pr=ucpro&fr=pc&task_id=${taskId}&__dt=${Date.now()}`;
        const res = await requestApi(url, 'GET');

        if (res.data?.status === 2 || res.data?.status === 1) {
            const fids = res.data.save_as?.save_as_top_fids || res.data.save_as?.save_as_select_top_fids;
            if (Array.isArray(fids) && fids.length > 0) {
                return fids;
            }
            if (res.data?.status === 2) return [];
        }
        if (res.data?.status === 3) throw new Error(`转存失败，云端空间满或风控触发`);
    }
    throw new Error(`转存超时`);
}

async function apiGetDownloadLink(fids) {
    if (!fids || fids.length === 0) return [];
    const BATCH_SIZE = 50;
    const chunks = [];
    for (let i = 0; i < fids.length; i += BATCH_SIZE) chunks.push(fids.slice(i, i + BATCH_SIZE));

    const parts = await mapLimit(chunks, 3, async (chunk) => {
        const url = `${DRIVE_BASE_URL}/1/clouddrive/file/download?pr=ucpro&fr=pc`;
        const res = await requestApi(url, 'POST', { fids: chunk });
        if (res.code === 23018) throw new Error('触发夸克限制(23018)，账号可能被风控');
        if (res.code !== 0) throw new Error(`获取直链失败: ${res.message}`);
        return Array.isArray(res.data) ? res.data : [];
    });
    return parts.reduce((all, part) => all.concat(part), []);
}


let _saveFolderFid = null;
async function getSaveFolderFid() {
    if (_saveFolderFid) return _saveFolderFid;
    const name = (gopeed.settings.save_folder || 'GopeedTemp').trim() || 'GopeedTemp';
    try {
        const list = await requestApi(`${DRIVE_BASE_URL}/1/clouddrive/file/sort?pr=ucpro&fr=pc&pdir_fid=0&_page=1&_size=200&_fetch_total=1`, 'GET');
        const found = (list.data?.list || []).find(f => f.dir && f.file_name === name);
        if (found) { _saveFolderFid = found.fid; return _saveFolderFid; }
        const res = await requestApi(`${DRIVE_BASE_URL}/1/clouddrive/file?pr=ucpro&fr=pc`, 'POST',
            { pdir_fid: '0', file_name: name, dir_path: '', dir_init_lock: false });
        _saveFolderFid = res.data?.fid || '0';
    } catch (e) {
        gopeed.logger.warn(`转存文件夹获取失败，回退根目录: ${e.message}`);
        _saveFolderFid = '0';
    }
    return _saveFolderFid;
}

// 只删进回收站。清回收站很慢（列表+删除各一次请求），默认攒到全部
// 批次结束统一清一次，见 apiClearRecycle。
async function apiDeleteFile(fids) {
    const url = `${DRIVE_BASE_URL}/1/clouddrive/file/delete?pr=ucpro&fr=pc`;
    try {
        await requestApi(url, 'POST', { action_type: 2, filelist: fids, exclude_fids: [] });
    } catch (e) {
        gopeed.logger.warn(`清理失败 (忽略): ${e.message}`);
    }
}

async function apiClearRecycle(fids) {
    if (!fids || fids.length === 0) return;
    const wanted = new Set(fids);
    try {
        const ids = [];
        for (let page = 1; page <= 5 && ids.length < wanted.size; page++) {
            const rec = await requestApi(`${DRIVE_BASE_URL}/1/clouddrive/file/recycle/list?pr=ucpro&fr=pc&_page=${page}&_size=200`, 'GET');
            const list = rec.data?.list || [];
            for (const item of list) if (wanted.has(item.fid)) ids.push(item.record_id);
            if (list.length < 200) break;
        }
        const chunks = [];
        for (let i = 0; i < ids.length; i += 100) chunks.push(ids.slice(i, i + 100));
        await mapLimit(chunks, 3, (chunk) =>
            requestApi(`${DRIVE_BASE_URL}/1/clouddrive/file/recycle/remove?pr=ucpro&fr=pc`, 'POST', { record_list: chunk, select_mode: 2 }));
        if (ids.length) gopeed.logger.info(`[清理] 回收站已清 ${ids.length} 个文件`);
    } catch (e) {
        gopeed.logger.warn(`回收站清理失败 (忽略): ${e.message}`);
    }
}

async function apiGetCapacity() {
    const url = `${DRIVE_BASE_URL}/1/clouddrive/member?pr=ucpro&fr=pc&fetch_subscribe=true&fetch_identity=true`;
    try {
        const res = await requestApi(url, 'GET');
        if (res?.data?.total_capacity !== undefined && res?.data?.use_capacity !== undefined) {
            return Math.max(0, res.data.total_capacity - res.data.use_capacity);
        }
        return -1;
    } catch (e) {
        return -1;
    }
}

// 业务逻辑

async function getAllFiles(pwdId, stoken, pdirFid = '0', parentPath = '', maxCount = 0, currentCount = { value: 0 }) {
    const detail = await apiGetAllDetail(pwdId, stoken, pdirFid);

    // 子目录并行扫描（限并发 5）：串行扫 11 个目录要 30 多秒，
    // 加上转存必超 Gopeed 解析的 60 秒上下文。
    const parts = await mapLimit(detail.list || [], 5, async (item) => {
        if (maxCount > 0 && currentCount.value >= maxCount) return [];
        const currentPath = parentPath ? `${parentPath}/${item.file_name}` : item.file_name;
        if (item.dir) {
            gopeed.logger.debug(`扫描文件夹: ${currentPath}`);
            return getAllFiles(pwdId, stoken, item.fid, currentPath, maxCount, currentCount);
        }
        currentCount.value++;
        return [{ ...item, path: parentPath }];
    });
    return parts.reduce((all, part) => all.concat(part), []);
}

async function processSmartChunks(pwdId, stoken, allFiles, availableSpace, shouldDelete) {
    const finalParsedFiles = [];
    let chunks = [];
    let skippedCount = 0;

    allFiles.sort((a, b) => (a.size || 0) - (b.size || 0));
    const safeBuffer = 100 * 1024 * 1024;
    const maxChunkSize = availableSpace !== -1 ? Math.max(0, availableSpace - safeBuffer) : Infinity;

    let validFiles = [];
    for (const file of allFiles) {
        if (availableSpace !== -1 && file.size > maxChunkSize) {
            skippedCount++;
        } else {
            validFiles.push(file);
        }
    }

    if (validFiles.length === 0) {
        throw new Error(`网盘空间严重不足 (可用: ${(availableSpace / 1073741824).toFixed(2)}GB)，最小的一个文件也无法转存！`);
    }

    let currentChunk = [];
    let currentChunkSize = 0;
    let totalAccumulatedSize = 0;

    for (const file of validFiles) {
        if (!shouldDelete && availableSpace !== -1 && (totalAccumulatedSize + file.size > maxChunkSize)) {
            skippedCount++;
            continue;
        }
        if ((currentChunkSize + file.size > maxChunkSize || currentChunk.length >= MAX_SAVE_BATCH_FILES) && currentChunk.length > 0) {
            chunks.push(currentChunk);
            currentChunk = [];
            currentChunkSize = 0;
        }
        currentChunk.push(file);
        currentChunkSize += file.size;
        totalAccumulatedSize += file.size;
    }
    if (currentChunk.length > 0) chunks.push(currentChunk);

    // 空间装得下全部文件时批次可并行、回收站最后统一清；装不下靠
    // 边存边删轮转时必须串行且逐批清回收站真正释放空间。
    const rotateForSpace = shouldDelete && availableSpace !== -1 && totalAccumulatedSize > maxChunkSize;
    const batchConcurrency = rotateForSpace ? 1 : 3;
    gopeed.logger.info(`[策略] 共提交 ${allFiles.length - skippedCount} 个文件，切割为 ${chunks.length} 批次，并发 ${batchConcurrency}。边存边删模式: ${shouldDelete ? '已开启' : '未开启'}`);

    await getSaveFolderFid();
    const pendingRecycle = [];

    await mapLimit(chunks, batchConcurrency, async (chunk, i) => {
        gopeed.logger.info(`[进度] 正在处理第 ${i + 1}/${chunks.length} 批次 (包含 ${chunk.length} 个文件)...`);

        const fids = chunk.map(f => f.fid);
        const tokens = chunk.map(f => f.share_fid_token || f.fid_token);

        try {
            const saveRes = await apiSaveFile(pwdId, stoken, fids, tokens);
            const savedFids = (saveRes.savedFids && saveRes.savedFids.length > 0)
                ? saveRes.savedFids
                : await apiPollTask(saveRes.taskId, chunk.length);
            if (savedFids.length < chunk.length) {
                gopeed.logger.warn(`[警告] 第 ${i + 1} 批转存 ${chunk.length} 个只回 ${savedFids.length} 个 fid，可能触发接口上限，未回文件会留在转存文件夹`);
            }

            if (savedFids.length > 0) {
                const downloadData = await apiGetDownloadLink(savedFids);
                const usedMap = new Set();

                downloadData.forEach(dLink => {
                    let matchIdx = chunk.findIndex((orig, idx) =>
                        !usedMap.has(idx) && orig.size === dLink.size &&
                        (dLink.file_name.includes(orig.file_name.replace(/\.[^/.]+$/, "")) || orig.file_name === dLink.file_name)
                    );
                    if (matchIdx === -1) matchIdx = chunk.findIndex((o, idx) => !usedMap.has(idx) && o.size === dLink.size);
                    if (matchIdx === -1) matchIdx = chunk.findIndex((o, idx) => !usedMap.has(idx));

                    if (matchIdx !== -1) {
                        usedMap.add(matchIdx);
                        const orig = chunk[matchIdx];
                        finalParsedFiles.push({
                            name: orig.file_name,
                            size: dLink.size,
                            path: orig.path || '',
                            url: dLink.download_url,
                            fid: savedFids[matchIdx] || orig.fid,
                        });
                    }
                });

                if (shouldDelete) {
                    gopeed.logger.info(`[清理] 正在释放第 ${i + 1} 批次占据的网盘空间...`);
                    await apiDeleteFile(savedFids);
                    if (rotateForSpace) {
                        await apiClearRecycle(savedFids);
                    } else {
                        pendingRecycle.push(...savedFids);
                    }
                }
            }
        } catch (e) {
            gopeed.logger.error(`[警告] 第 ${i + 1} 批转存失败跳过: ${e.message}`);
        }
    });

    if (pendingRecycle.length > 0) await apiClearRecycle(pendingRecycle);

    return { finalParsedFiles, skippedCount };
}

// onResolve 事件
//
// 同一链接并发解析（手动预览+确认、或与其它调用方撞车）时，两次会
// 转存同一批文件、互相删对方刚转存的文件，后到的一次拿不到直链报
// “提取失败”。每次 onResolve 是独立 JS 实例，模块变量不共享，只能
// 用 gopeed.storage 做跨实例锁 + 短时结果缓存：同链接只跑一次，
// 其余等结果；3 分钟内重复解析直接复用（直链未过期）。
function resolveCacheKey(url) {
    let hash = 0;
    for (let i = 0; i < url.length; i++) hash = ((hash << 5) - hash + url.charCodeAt(i)) | 0;
    return `resolve_cache_${hash}`;
}

function readResolveCache(key) {
    try {
        const raw = gopeed.storage.get(key);
        return raw ? JSON.parse(raw) : null;
    } catch (e) {
        return null;
    }
}

gopeed.events.onResolve(async (ctx) => {
    const key = resolveCacheKey(ctx.req.url);
    const owner = `${Date.now()}_${Math.random()}`;

    for (let waited = 0; waited <= 55000; waited += 2000) {
        const cache = readResolveCache(key);
        if (cache?.res && Date.now() - cache.doneAt < 180000) {
            gopeed.logger.info("复用 3 分钟内同链接解析结果");
            ctx.res = cache.res;
            return;
        }
        const lockFresh = cache?.lockAt && Date.now() - cache.lockAt < 120000;
        if (!lockFresh) break;
        if (waited === 0) gopeed.logger.info("同链接解析进行中，等待同一次结果");
        await sleep(2000);
    }

    try {
        gopeed.storage.set(key, JSON.stringify({ lockAt: Date.now(), owner }));
    } catch (e) { /* 存储不可用则不加锁直接跑 */ }
    await sleep(500);
    const check = readResolveCache(key);
    if (check?.owner && check.owner !== owner && !check.res) {
        // 撞车时对方先占了锁，等它的结果
        for (let waited = 0; waited <= 55000; waited += 2000) {
            const cache = readResolveCache(key);
            if (cache?.res && Date.now() - cache.doneAt < 180000) {
                ctx.res = cache.res;
                return;
            }
            if (!cache?.lockAt) break;
            await sleep(2000);
        }
    }

    try {
        const res = await doResolve(ctx);
        try {
            gopeed.storage.set(key, JSON.stringify({ doneAt: Date.now(), res }));
        } catch (e) { /* 缓存失败不影响结果 */ }
        return res;
    } catch (e) {
        const cache = readResolveCache(key);
        if (cache?.owner === owner) {
            try { gopeed.storage.set(key, JSON.stringify({})); } catch (err) { /* ignore */ }
        }
        throw e;
    }
});

async function doResolve(ctx) {
    try {
        gopeed.logger.info("=== 夸克网盘解析开始 ===");

        const settingsCookie = (gopeed.settings.cookie || '').trim();
        if (!settingsCookie) throw new Error('未配置 Cookie，请在扩展设置中填入');
        
        const lastSettingsCookie = gopeed.storage.get('last_settings_cookie');
        if (!gopeed.storage.get('quark_cookie') || settingsCookie !== lastSettingsCookie) {
            gopeed.storage.set('quark_cookie', settingsCookie);
            gopeed.storage.set('last_settings_cookie', settingsCookie);
            gopeed.logger.debug("已同步最新 Cookie 到扩展存储");
        }

        const { pwdId, passcode, pdirFid } = parseShareUrl(ctx.req.url);

        gopeed.logger.info("1. 正在获取分享信息...");
        const tokenData = await apiGetToken(pwdId, passcode);
        const shareTitle = tokenData.title || 'Quark_Download';

        gopeed.logger.info("2. 正在递归扫描文件夹结构...");
        const maxFileCount = parseInt(gopeed.settings.max_file_count) || 0;
        if (maxFileCount > 0) {
            gopeed.logger.info(`--> 最大文件数量限制: ${maxFileCount}`);
        }
        
        const allFiles = await getAllFiles(pwdId, tokenData.stoken, pdirFid, '', maxFileCount);
        if (allFiles.length === 0) throw new Error('此分享链接中没有找到文件');

        const totalSize = allFiles.reduce((s, f) => s + (f.size || 0), 0);
        gopeed.logger.info(`--> 扫描完毕: 共 ${allFiles.length} 个文件，总计 ${(totalSize / 1073741824).toFixed(2)} GB`);

        gopeed.logger.info("3. 检查网盘空间，制定转存策略...");
        const availableSpace = await apiGetCapacity();
        if (availableSpace >= 0) {
            gopeed.logger.info(`--> 当前网盘单次可用承载空间: ${(availableSpace / 1073741824).toFixed(2)} GB`);
        } else {
            gopeed.logger.info(`--> 获取容量失败，将执行盲转策略`);
        }

        const shouldDelete = gopeed.settings.delete_file === "1";

        gopeed.logger.info("4. 开始轮转提取下载直链...");
        const { finalParsedFiles, skippedCount } = await processSmartChunks(pwdId, tokenData.stoken, allFiles, availableSpace, shouldDelete);

        if (finalParsedFiles.length === 0) {
            throw new Error(`提取失败，转存任务未生成有效直链。可能原因：网盘空间不足、分享链接已失效、或 API 调用失败。请检查：
- 分享链接是否还能正常查看文件
- Cookie 是否完整有效（建议重新在浏览器复制）
- 文件大小是否超过当前网盘可用空间（扩展会自动跳过超大文件）`);
        }
        gopeed.logger.info(`=== 解析成功! 本次有效获取: ${finalParsedFiles.length}/${allFiles.length} 个文件直链 ===`);

        let finalTitle = shareTitle;
        if (skippedCount > 0) {
            finalTitle += ` (因空间满已跳过${skippedCount}个大文件)`;
            gopeed.logger.warn(`存在 ${skippedCount} 个文件因自身大小超过了网盘可用空间，无法处理。`);
        }

        ctx.res = {
            name: finalTitle,
            files: finalParsedFiles.map(item => ({
                name: item.name,
                size: item.size,
                path: item.path,
                req: {
                    url: item.url,
                    labels: {
                        type: 'quark',
                        fid: item.fid,
                    },
                    extra: {
                        header: {
                            'User-Agent': USER_AGENT,
                            'Cookie': getCookie(),
                            'Referer': 'https://pan.quark.cn/'
                        }
                    }
                }
            }))
        };

    } catch (error) {
        gopeed.logger.error(`致命错误: ${error.message}`);
        throw new MessageError(error.message);
    }
    return ctx.res;
}

// onStart 事件

gopeed.events.onStart(async (ctx) => {
    const { req } = ctx.task.meta;
    const labels = req.labels;
    const downloadUrl = req.url;

    gopeed.logger.debug(`任务开始，检查下载链接是否过期...`);

    try {
        const isExpired = await checkLinkExpire(downloadUrl, req.extra?.header);

        if (isExpired && labels?.fid) {
            gopeed.logger.debug(`下载链接已过期，正在获取新链接...`);
            const result = await apiGetDownloadLink([labels.fid]);
            if (result && result[0]?.download_url) {
                req.url = result[0].download_url;
                gopeed.logger.debug(`成功获取新的下载链接`);
            } else {
                throw new Error('获取新链接失败');
            }
        } else {
            gopeed.logger.debug(`下载链接仍然有效`);
        }
    } catch (error) {
        gopeed.logger.error(`下载链接刷新失败: ${error.message}`);
    }
});

async function checkLinkExpire(url, headers = {}) {
    try {
        const query = new URL(url).searchParams;
        const expires = query.get('Expires');
        if (expires && Date.now() < new Date(parseInt(expires) * 1000)) {
            const { status } = await fetch(url, {
                method: 'GET',
                headers: { 'Range': 'bytes=0-0', ...headers }
            });
            return status < 200 || status >= 400;
        }
    } catch (error) {
        gopeed.logger.warn(`检查链接有效期时发生错误: ${error.message}`);
    }
    return true;
}

export { extractDetailPayload, collectPagedDetail, mapLimit };
