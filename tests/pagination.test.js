import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.gopeed = {
  settings: {},
  storage: { get() { return ''; }, set() {} },
  logger: { debug() {}, info() {}, warn() {}, error() {} },
  events: { onResolve() {}, onStart() {} },
};

const pageOf = (start, count, extra = {}) => ({
  list: Array.from({ length: count }, (_, i) => ({ fid: `f${start + i}` })),
  ...extra,
});

test('分页不信 _total：_total 只回本页条数时仍翻完 205 条', async () => {
  const { collectPagedDetail } = await import('../src/index.js?pagination-total');
  const pages = [pageOf(0, 100, { _total: 100 }), pageOf(100, 100, { _total: 100 }), pageOf(200, 5, { _total: 5 })];
  const result = await collectPagedDetail(async (page) => pages[page - 1], 100);
  assert.equal(result.list.length, 205);
  assert.equal(new Set(result.list.map((f) => f.fid)).size, 205);
});

test('分页无 metadata 时满页继续、短页停止', async () => {
  const { collectPagedDetail } = await import('../src/index.js?pagination-nometa');
  const pages = [pageOf(0, 100), pageOf(100, 3)];
  let calls = 0;
  const result = await collectPagedDetail(async (page) => { calls++; return pages[page - 1]; }, 100);
  assert.equal(result.list.length, 103);
  assert.equal(calls, 2);
});

test('总条数为页大小整数倍时多取一页空页后停止', async () => {
  const { collectPagedDetail } = await import('../src/index.js?pagination-exact');
  const pages = [pageOf(0, 100), pageOf(100, 100), pageOf(200, 0)];
  const result = await collectPagedDetail(async (page) => pages[page - 1], 100);
  assert.equal(result.list.length, 200);
});

test('接口忽略 _page 返回重复页时去重并停止，不死循环', async () => {
  const { collectPagedDetail } = await import('../src/index.js?pagination-dup');
  const result = await collectPagedDetail(async () => pageOf(0, 100), 100);
  assert.equal(result.list.length, 100);
});
