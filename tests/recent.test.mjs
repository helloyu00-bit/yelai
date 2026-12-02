import assert from 'node:assert/strict';
import test from 'node:test';

test('older visits become closed only on removal, survive a worker restart and stay erased after clearing', async t => {
  const now = Date.now(), first = 'https://example.test/report', other = 'https://example.test/notes';
  function area(values) {
    return { get: async keys => typeof keys === 'string' ? { [keys]: values[keys] } : { ...keys, ...values },
      set: async change => Object.assign(values, structuredClone(change)), remove: async key => { delete values[key]; } };
  }
  const local = { searchRecent: [{ url: first, title: '旧标题', lastAccessed: now - 5000 }] };
  globalThis.chrome = { storage: { local: area(local), session: area({}) } };
  t.after(() => { delete globalThis.chrome; });
  const original = await import('../recent.mjs?previous');
  const windows = async () => new Set([1]), changed = () => {};
  const tab = { id: 10, windowId: 1, url: first, title: '旧标题' };
  assert.equal((await original.recentPages()).get(first).closedAt, undefined);
  await original.rememberPage(tab, now - 5000, windows, changed);
  const worker = await import('../recent.mjs?restart');
  await worker.recordClosure(10, changed);
  assert.ok(local.searchRecent[0].closedAt >= now);
  await worker.rememberPage({ ...tab, url: other, id: 12, incognito: true }, now, windows, changed);
  await worker.rememberPage({ ...tab, url: other, id: 13, windowId: 2 }, now, windows, changed);
  assert.equal((await worker.recentPages()).has(other), false);
  await worker.forgetRecentPages([first], changed);
  assert.equal(local.recentClearedAt, 0);
  await worker.rememberPage(tab, now - 5000, windows, changed);
  assert.equal((await worker.recentPages()).size, 0);
  await worker.rememberPage(tab, Date.now() + 1, windows, changed);
  assert.equal((await worker.recentPages()).get(first).closedAt, undefined);
  await worker.forgetRecentPages(null, changed);
  assert.deepEqual(local.searchRecent, []);
  assert.ok(local.recentClearedAt >= now);
  await worker.rememberPage(tab, now, windows, changed);
  assert.equal((await worker.recentPages()).size, 0);
});

test('forgetting a single page keeps other older open tabs updatable across worker restarts', async t => {
  const now = Date.now(), first = 'https://example.test/one', second = 'https://example.test/two';
  function area(values) {
    return { get: async keys => typeof keys === 'string' ? { [keys]: values[keys] } : { ...keys, ...values },
      set: async change => Object.assign(values, structuredClone(change)), remove: async key => { delete values[key]; } };
  }
  const local = {
    searchRecent: [
      { url: first, title: '一', lastAccessed: now - 5000 },
      { url: second, title: '二', lastAccessed: now - 3000 },
    ],
  };
  globalThis.chrome = { storage: { local: area(local), session: area({}) } };
  t.after(() => { delete globalThis.chrome; });
  const windows = async () => new Set([1]), changed = () => {};
  const before = await import('../recent.mjs?single');
  await before.forgetRecentPages([first], changed);
  assert.equal(local.recentClearedAt, 0);
  await before.rememberPage({ id: 10, windowId: 1, url: first, title: '一（忽略）' }, now - 5000, windows, changed);
  await before.rememberPage({ id: 11, windowId: 1, url: second, title: '二（已更新）' }, now - 3000, windows, changed);
  assert.equal((await before.recentPages()).has(first), false);
  assert.equal((await before.recentPages()).get(second).title, '二（已更新）');

  const restarted = await import('../recent.mjs?restart2');
  assert.equal((await restarted.recentPages()).has(first), false);
  assert.equal((await restarted.recentPages()).has(second), true);
  await restarted.rememberPage({ id: 10, windowId: 1, url: first, title: '一（仍被遗忘）' }, now - 5000, windows, changed);
  await restarted.rememberPage({ id: 11, windowId: 1, url: second, title: '二（重启后更新）' }, now - 3000, windows, changed);
  assert.equal((await restarted.recentPages()).has(first), false);
  assert.equal((await restarted.recentPages()).get(second).title, '二（重启后更新）');

  await restarted.rememberPage({ id: 10, windowId: 1, url: first, title: '一（重新访问）' }, Date.now() + 1, windows, changed);
  assert.equal((await restarted.recentPages()).get(first).title, '一（重新访问）');

  const base = Date.now();
  const a = restarted.monotonicNow(), b = restarted.monotonicNow(), c = restarted.monotonicNow();
  assert.ok(Number.isInteger(a) && Number.isInteger(b) && Number.isInteger(c));
  assert.ok(a >= base && b > a && c > b && c <= Date.now() + 10);
});
