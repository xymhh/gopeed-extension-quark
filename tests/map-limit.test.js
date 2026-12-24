import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.gopeed = {
  settings: {},
  storage: { get() { return ''; }, set() {} },
  logger: { debug() {}, info() {}, warn() {}, error() {} },
  events: { onResolve() {}, onStart() {} },
};

test('mapLimit 限并发且保持结果顺序', async () => {
  const { mapLimit } = await import('../src/index.js?map-limit');
  let running = 0;
  let maxRunning = 0;
  const result = await mapLimit([30, 10, 20, 5, 15], 2, async (ms, i) => {
    running++;
    maxRunning = Math.max(maxRunning, running);
    await new Promise((r) => setTimeout(r, ms));
    running--;
    return i * 10;
  });
  assert.deepEqual(result, [0, 10, 20, 30, 40]);
  assert.equal(maxRunning, 2);
});
