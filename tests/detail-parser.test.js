import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.gopeed = {
  settings: {},
  storage: { get() { return ''; }, set() {} },
  logger: { debug() {}, info() {}, warn() {}, error() {} },
  events: { onResolve() {}, onStart() {} },
};

test('详情解析兼容 Quark data.list 和嵌套 data.data.list', async () => {
  const { extractDetailPayload } = await import('../src/index.js?detail-test');
  assert.deepEqual(extractDetailPayload({
    code: 0,
    data: { list: [{ fid: 'f1' }] },
    metadata: { _count: 1, _total: 1 },
  }), {
    list: [{ fid: 'f1' }],
    metadata: { _count: 1, _total: 1 },
    count: undefined,
    total: undefined,
  });
  assert.deepEqual(extractDetailPayload({
    code: 0,
    data: { data: { files: [{ fid: 'f2' }], total: 1 } },
  }), {
    list: [{ fid: 'f2' }],
    metadata: {},
    count: undefined,
    total: 1,
  });
});

test('详情解析识别空列表响应而不把非数组字段当文件', async () => {
  const { extractDetailPayload } = await import('../src/index.js?detail-test-empty');
  assert.deepEqual(extractDetailPayload({ code: 0, data: { list: null }, metadata: { _total: 0 } }), {
    list: [], metadata: { _total: 0 },
  });
});
