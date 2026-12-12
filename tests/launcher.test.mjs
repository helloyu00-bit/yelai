import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { prepareFirstPage, searchOpenTabs, searchPages } from '../search.mjs';

test('the first screen defers unrelated archive lookups without losing names, closures or later results', async t => {
  const now = Date.now();
  const live = 'https://demo.test/active';
  const saved = 'https://demo.test/manual';
  const home = { id: 'a', name: '收藏夹', color: 'blue' };
  const archived = Object.fromEntries([live, saved].map(url =>
    [createHash('sha256').update(url).digest('hex'), [home]]));
  const recent = [2, 4, 1, 3].map(n => ({
    url: 'https://demo.test/' + n, title: '页面' + n, closedAt: now - n, lastAccessed: now - n,
  }));
  const marks = [
    { url: live + '?utm_source=ad', title: '收件箱' },
    { url: saved, title: '用户手册' },
    { url: 'https://user@demo.test/', title: '不应收录' },
    ...Array.from({ length: 100 }, (_, i) => ({ url: 'https://demo.test/page/' + i, title: '其他书签' })),
  ];
  const read = data => async keys => ({ ...(!Array.isArray(keys) && keys), ...data });
  globalThis.chrome = {
    runtime: { getURL: () => 'chrome-extension://test/' },
    permissions: { contains: async () => true },
    tabs: { query: async () => [{ id: 5, windowId: 1, url: live, title: '收信', groupId: -1, active: true }] },
    tabGroups: { query: async () => [] },
    bookmarks: { getTree: async () => marks },
    storage: {
      local: { get: read({ searchRecent: recent }) },
      session: { get: read({ archiveIndex: archived, archiveGroups: { a: home } }) },
    },
  };
  t.after(() => { delete globalThis.chrome; });
  const digest = t.mock.method(crypto.subtle, 'digest');
  const options = { palette: true, local: true };
  const liveQuery = t.mock.method(chrome.tabs, 'query');
  const getBookmarks = t.mock.method(chrome.bookmarks, 'getTree');
  // The launcher can start the snapshot before its first request, without
  // blocking the actual search or dispatching two sets of browser reads.
  prepareFirstPage();
  prepareFirstPage();
  const first = await searchPages('', 1, Infinity, options);
  assert.equal(liveQuery.mock.callCount(), 1);
  assert.equal(getBookmarks.mock.callCount(), 1);
  assert.equal(first[0].title, '收件箱');
  assert.equal(first[0].group, home.name);
  assert.deepEqual(first.slice(1).map(r => r.title), ['页面1', '页面2', '页面3']);
  assert.equal((await searchOpenTabs('', 1))[0].title, '收件箱');
  assert.equal(digest.mock.callCount(), 4);
  const hits = await searchPages('用户手册', 1, Infinity, options);
  assert.equal(hits[0].url, saved);
  assert.equal(hits[0].group, home.name);
  assert.equal((await searchPages('其他书签', 1, Infinity, options)).length, 100);
  assert.deepEqual(await searchPages('不应收录', 1, Infinity, options), []);
  assert.deepEqual(await searchPages('', 1, Infinity, options), first);
  assert.equal(liveQuery.mock.callCount(), 1);
  assert.equal(getBookmarks.mock.callCount(), 1);
  assert.equal((await searchOpenTabs('', 1))[0].title, '收件箱');

  await t.test('an obsolete prefix never asks Chrome for a bigger history batch', async () => {
    const controller = new AbortController();
    const sizes = [];
    chrome.history = { search: async ({ text, maxResults }) => {
      if (!text) return [];
      sizes.push(maxResults);
      controller.abort();
      return sizes.length === 1 ? Array(maxResults).fill({ url: live, title: '旧搜索' }) : [];
    } };
    await assert.rejects(searchPages('h', 1, Infinity, { signal: controller.signal }), { name: 'AbortError' });
    assert.deepEqual(sizes, [256]);
    // The bookmark supplies the label. The address must come from the open tab.
    const [current] = await searchPages('收件箱', 1, Infinity, options);
    assert.equal(current.url, live);
    assert.equal(current.tabId, 5);
  });
});
