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
  await worker.rememberPage(tab, now - 5000, windows, changed);
  assert.equal((await worker.recentPages()).size, 0);
  await worker.rememberPage(tab, local.recentClearedAt + 1, windows, changed);
  assert.equal((await worker.recentPages()).get(first).closedAt, undefined);
  await worker.forgetRecentPages(null, changed);
  assert.deepEqual(local.searchRecent, []);
});
