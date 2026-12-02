import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { actOnOpenTab, bindPageWindow, closeDuplicateTabs, groupChoicesForRow, groupMembers, moveRowToGroup, openSearchPage, searchGroups, searchOpenTabs, searchPages, switchPreviousTab, windowChoices } from '../search.mjs';
import { highlightSegments, openTabOrders, orderedOpenTabs, visitLabel } from '../result-labels.mjs';

test('open tabs sort across windows by the chosen clock, retaining ties and putting unknown times last', () => {
  const rows = [
    { key: 'a', windowId: 1, lastAccessed: 70, openedAt: 10 },
    { key: 'b', windowId: 1, lastAccessed: 20, openedAt: 60 },
    { key: 'c', windowId: 1, lastAccessed: 0, openedAt: NaN },
    { key: 'd', windowId: 2, lastAccessed: 70, openedAt: 30 },
    { key: 'e', windowId: 2 },
  ];
  const keys = mode => orderedOpenTabs(rows, mode).map(row => row.key).join('');
  assert.equal(keys('visit-desc'), 'adbce');
  assert.equal(keys('visit-asc'), 'badce');
  assert.equal(keys('open-desc'), 'bdace');
  assert.equal(keys('open-asc'), 'adbce');
  assert.equal(keys('native'), 'abcde');
  assert.equal(orderedOpenTabs(rows, 'obsolete'), rows);
  for (const first of ['visit-desc', 'open-desc'])
    assert.equal(openTabOrders[openTabOrders[first].next].next, 'native');
  const longList = Array.from({length: 75}, (_, i) => ({key: i, openedAt: i + 1}));
  assert.equal(orderedOpenTabs(longList, 'open-desc')[0].key, 74);
});

test('visit labels respect local calendar boundaries and leave missing visits unknown', () => {
  const now = new Date(2026, 0, 1, 0, 10);
  const yesterday = new Date(2025, 11, 31, 23, 59);
  assert.equal(visitLabel(yesterday.getTime(), now).short, '昨天 23:59');
  assert.equal(visitLabel(now.getTime(), now).short, '今天 00:10');
  const older = visitLabel(new Date(2025, 4, 3, 8, 7).getTime(), now);
  assert.equal(older.short, '2025/5/3 08:07');
  assert.equal(older.full, '2025年5月3日 08:07');
  assert.equal(visitLabel(0), null);
  assert.equal(visitLabel(undefined), null);
});

test('search and activation share page identity across a saved group, aliases, history and windows', async (t) => {
  const site = 'https://reports.test';
  const a = site + '/view?project=17',
    b = site + '/view?project=18',
    closed = site + '/standalone';
  const second = { id: 2, type: 'normal', focused: false },
    first = { id: 1, type: 'normal', focused: true };
  const tabs = [
    {
      id: 10,
      windowId: 1,
      url: site + '/work',
      title: '我的桌面',
      active: true,
      groupId: -1,
      lastAccessed: 100,
    },
    { id: 21, windowId: 2, url: a, title: '工厂 · 查询', active: false, groupId: 5, lastAccessed: 90 },
    {
      id: 22,
      windowId: 2,
      url: site + '/other',
      title: '排期',
      active: true,
      groupId: -1,
      lastAccessed: 80,
    },
    {
      id: 99,
      windowId: 3,
      url: site + '/secret',
      title: '工厂的私人页面',
      active: true,
      incognito: true,
    },
  ];
  const groups = [{ id: 5, windowId: 2, title: '历史方案', color: 'blue' }];
  const home = { id: 'uuid-original', name: '历史方案', color: 'blue' };
  const hash = (s) => createHash('sha256').update(s).digest('hex');
  const session = {
    archiveIndex: { [hash(b)]: [home] },
    archiveGroups: { [home.id]: home },
    archiveBindings: { 5: home.id },
  };
  const local = { aliases: { [a]: '查表' }, homes: { [closed]: ['早期项目'] }, searchRecent: [],
    originalTitles: { [a]: '鸢尾底表' } };
  const history = [
    { url: a, title: '汉堡采购流水', lastVisitTime: 130 },
    { url: closed, title: '门店营业日报', lastVisitTime: 62 },
    ...Array.from({ length: 275 }, (_, i) => ({
      url: site + '/h5/' + i, title: 'h5 报表 ' + i, lastVisitTime: 1000 + i,
    })),
  ];
  const calls = { created: 0, focus: [], group: [], history: [] };
  function area(initial) {
    return {
      get: async (keys) => {
        if (!keys) return { ...initial };
        if (Array.isArray(keys)) return Object.fromEntries(keys.map((k) => [k, initial[k]]));
        if (typeof keys === 'string') return { [keys]: initial[keys] };
        return { ...keys, ...initial };
      },
      set: async (values) => Object.assign(initial, values),
    };
  }
  const get = async (id) => {
    const t = tabs.find((t) => t.id === id);
    if (!t) throw Error('closed');
    return { ...t };
  };
  globalThis.chrome = {
    runtime: { getURL: () => 'chrome-extension://test/' },
    storage: { local: area(local), session: area(session) },
    permissions: { contains: async () => true },
    history: {
      search: async (q) => {
        calls.history.push(q.text);
        return history.filter((h) => (h.title + h.url).includes(q.text)).slice(0, q.maxResults);
      },
    },
    bookmarks: {
      getTree: async () => [
        {
          id: '0',
          children: [
            {
              id: '1',
              parentId: '0',
              children: [
                {
                  id: '9',
                  parentId: '1',
                  title: '工作',
                  children: [
                    { url: a, title: '数据工厂', dateAdded: 5 },
                    { url: site + '/my-downloads', title: 'xz' },
                    { url: site + '/literal', title: 'sjgc', dateAdded: 5 },
                    { url: b, title: '工厂排期', dateAdded: 400, dateLastUsed: 42 },
                    { url: site + '/h5/0', title: 'H5 书签副本', dateAdded: 9000, dateLastUsed: 500 },
                    { url: site + '/unvisited', title: 'H5 新书签', dateAdded: 9000 },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
    windows: {
      getAll: async () => [first, second],
      get: async (id) => [first, second].find((w) => w.id === id),
      update: async (id) => {
        calls.focus.push(id);
      },
    },
    tabGroups: { query: async () => groups },
    tabs: {
      query: async (q) =>
        tabs
          .filter(
            (t) =>
              (!q.windowId || t.windowId === q.windowId) &&
              (q.active === undefined || t.active === q.active),
          )
          .map((t) => ({ ...t })),
      get,
      remove: async (id) => {
        const i = tabs.findIndex(tab => tab.id === id);
        assert.ok(i >= 0);
        tabs.splice(i, 1);
      },
      update: async (id, change) => {
        const t = tabs.find((x) => x.id === id);
        if (change.active)
          for (const x of tabs.filter((x) => x.windowId === t.windowId)) x.active = x === t;
        Object.assign(t, change);
        return get(id);
      },
      create: async ({ url, windowId, active }) => {
        calls.created++;
        const t = {
          id: 100 + calls.created,
          pendingUrl: url,
          url: '',
          title: '',
          groupId: -1,
          windowId,
          active,
        };
        tabs.push(t);
        return { ...t };
      },
      group: async ({ groupId, tabIds }) => {
        calls.group.push(groupId);
        tabs.find((t) => t.id === tabIds[0]).groupId = groupId;
      },
    },
  };

  const results = await searchPages('工厂', 1, 10);
  assert.equal(results[0].key, a);
  assert.equal(results[0].title, '查表');
  assert.equal(results[0].otherWindow, true);
  assert.equal(results[0].group, '历史方案');
  assert.equal(results.filter((r) => r.key === a).length, 1);
  assert.equal(
    results.some((r) => r.url.endsWith('/secret')),
    false,
  );
  await t.test('short queries preserve exact hits, page identity and scope', async () => {
    const matches = await searchPages('ＳＪＧＣ', 1);
    assert.deepEqual(matches.map(row => row.key), [site + '/literal', a]);
    for (const word of ['sgc', '数工', 'shujugongchang', 'cb lsfa'])
      assert.equal((await searchPages(word, 1))[0]?.key, a);
    assert.deepEqual((await searchOpenTabs('sgc', 1)).map(row => row.tabId), [21]);
    const [group] = await searchGroups('lfa', 1);
    assert.equal(group.name, '历史方案');
    assert.deepEqual((await groupMembers(group.key, 'sgc', 1)).rows.map(row => row.tabId), [21]);
    assert.equal(calls.created, 0);
  });
  await t.test('All offers groups and downloads without overriding an exact personal name or searching history for its first results', async () => {
    const options = { palette: true, local: true }, before = calls.history.length;
    const [own, action] = await searchPages('xz', 1, Infinity, options);
    assert.equal(own.title, 'xz');
    assert.equal(action.kind, 'downloads');
    assert.equal((await searchPages('下载文件夹', 1, Infinity, options))[0].kind, 'downloads');
    assert.equal((await searchPages('历史方案', 1, Infinity, options))[0].kind, 'group');
    assert.ok((await searchPages('lsfa', 1, Infinity, options)).some(row => row.kind === 'group' && row.name === '历史方案'));
    const [original] = await searchPages('ywdb', 1, Infinity, options);
    assert.equal(original.title, '查表');
    assert.equal(original.matchedOriginal, '鸢尾底表');
    assert.equal(calls.history.length, before);
    assert.deepEqual((await searchPages('xz', 1)).map(row => row.url), [site + '/my-downloads']);
  });
  const [historicalAlias] = await searchPages('汉堡采购', 1);
  assert.equal(historicalAlias.title, '查表');
  assert.equal(historicalAlias.lastAccessed, 130);
  const [past] = await searchPages('门店营业日报', 1);
  assert.equal(past.title, '门店营业日报');
  assert.equal(past.lastAccessed, 62);
  assert.equal((await searchPages('mdyingyrb', 1))[0]?.key, closed);
  assert.equal(results.find(row => row.key === b).lastAccessed, 42);
  const h5 = await searchPages('H5', 1);
  assert.equal(h5.length, 276);
  assert.equal(new Set(h5.map(row => row.key)).size, 276);
  assert.equal(h5.find(row => row.key === site + '/h5/0').lastAccessed, 1000);
  assert.equal(h5.find(row => row.key === site + '/unvisited').lastAccessed, 0);
  assert.equal((await searchPages('H5', 1, 6)).length, 6);
  assert.equal((await searchPages(a + '&utm_source=mail', 1))[0].tabId, 21);
  await openSearchPage(results[0], 1);
  assert.equal(calls.created, 0);
  assert.equal(calls.focus.at(-1), 2);
  assert.equal(tabs.find((t) => t.id === 21).active, true);

  const reopen = results.find((r) => r.key === b);
  const beforeFocus = calls.focus.length;
  const [r, s] = await Promise.all([
    openSearchPage(reopen, 1, { active: false }),
    openSearchPage(reopen, 1, { active: false }),
  ]);
  assert.equal(r.tabId, s.tabId);
  assert.equal(calls.created, 1);
  assert.equal(calls.focus.length, beforeFocus);
  assert.deepEqual(calls.group, [5]);
  assert.equal(r.windowId, 2);
  const typed = await searchPages(site + '/brand-new', 1);
  assert.equal(typed[0].source, '网址');
  assert.equal((await searchPages('javascript:alert(1)', 1)).length, 0);

  const before = calls.history.length;
  const blank = await searchPages('', 1);
  assert.equal(calls.history.length, before);
  assert.equal(blank[0].tabId, 21);
  assert.equal((await switchPreviousTab(1)).tabId, 21);
  // Chrome may give a never-viewed background tab a newer native lastAccessed timestamp.
  // Two consecutive shortcuts still return to the specific page that initiated the switch.
  tabs.find((t) => t.id === 22).lastAccessed = Date.now() + 1;
  assert.equal((await switchPreviousTab(2)).tabId, 10);
  assert.equal((await switchPreviousTab(1)).tabId, 21);

  // Preserve a specific older working copy if a search was open while a tab navigated elsewhere.
  tabs.find((t) => t.id === 21).url = site + '/now-different';
  const fallback = await openSearchPage(results[0], 1, { active: false });
  assert.notEqual(fallback.tabId, 21);
  assert.equal(tabs.find((t) => t.id === fallback.tabId).pendingUrl, a);

  await t.test('open scope keeps actual tab IDs and never substitutes a copy for a stale result', async () => {
    const copy = { id: 44, index: 2, windowId: 1, url: a, title: '查询副本', lastAccessed: 36, pinned: true };
    const moved = { ...copy, id: 45, index: 1 };
    tabs.push(copy, moved);
    const existing = tabs.find(tab => tab.id === fallback.tabId);
    existing.windowId = 2;
    existing.index = 0;
    // A failed stale operation also invalidates the catalog used for the next read.
    await assert.rejects(actOnOpenTab(results[0], 1, true), /重新选择/);
    const historyBefore = calls.history.length;
    const copies = await searchOpenTabs('查表', 1);
    assert.deepEqual(copies.map(tab => tab.tabId), [45, 44, existing.id]);
    assert.equal(new Set(copies.map(tab => tab.key)).size, 3);
    assert.equal(copies[1].title, '查表');
    assert.equal(copies[1].pinned, true);
    assert.equal(copies[1].lastAccessed, 36);
    assert.match(copies[1].tabLocation, /第 3 张/);
    assert.match(copies[2].tabLocation, /其他窗口/);
    assert.deepEqual(await searchOpenTabs('门店营业日报', 1), []);
    assert.equal((await searchOpenTabs('', 1)).some(tab => tab.tabId === 99), false);
    assert.equal(calls.history.length, historyBefore);
    const created = calls.created;
    moved.windowId = 2;
    await assert.rejects(actOnOpenTab(copies[0], 1, true), /重新选择/);
    await actOnOpenTab(copies[1], 1, true);
    await assert.rejects(actOnOpenTab(copies[1], 1), /重新选择/);
    assert.deepEqual((await searchOpenTabs('查表', 1)).map(tab => tab.tabId).sort((a,b) => a-b),
      [45, existing.id].sort((a,b) => a-b));
    assert.equal((await actOnOpenTab(copies[2], 1)).tabId, existing.id);
    assert.equal(calls.created, created);
  });

  await t.test('folder match hint, namedWindow restart recovery, duplicate cleanup and group move work end-to-end', async () => {
    const folderHits = await searchPages('工作', 1, 10, { local: true });
    assert.ok(folderHits.some(row => row.matchedFolder === '工作'));

    // Blank search keeps a duplicate background copy of the active tab near the top instead of sinking it.
    const activeTab = tabs.find(tab => tab.windowId === 1 && tab.active);
    const bgCopy = { id: 301, index: 5, windowId: 1, url: activeTab.url, title: activeTab.title, active: false, groupId: -1, lastAccessed: 95 };
    const audibleCopy = { id: 302, index: 6, windowId: 1, url: activeTab.url, title: activeTab.title, active: false, audible: true, groupId: -1, lastAccessed: 94 };
    tabs.push(bgCopy, audibleCopy);
    // Invalidate catalog via a failed stale tab check (since test mock pushes directly to tabs without firing onCreated).
    await assert.rejects(actOnOpenTab({ tabId: 9999, windowId: 1, url: activeTab.url }, 1), /重新选择/);
    const blankWithCopy = await searchPages('', 1, 10, { local: true });
    const dupEntry = blankWithCopy.find(row => row.key === activeTab.url);
    assert.equal(dupEntry.current, false);
    assert.equal(dupEntry.audible, true);
    assert.equal(dupEntry.tabId, 301);

    // closeDuplicateTabs closes non-active, non-pinned, non-audible copies while protecting active & audible tabs.
    const cleaned = await closeDuplicateTabs(1);
    assert.equal(cleaned.closed >= 1, true);
    assert.equal(tabs.some(tab => tab.id === 301), false);
    assert.equal(tabs.some(tab => tab.id === 302), true);

    // Automatic namedWindows recovery after session storage is wiped on restart.
    local.pageWindows = { [a]: '数据窗口', [closed]: '数据窗口' };
    session.namedWindows = {};
    const winInfo = await windowChoices(closed, 1);
    assert.equal(winInfo.choices.find(c => c.id === 2)?.name, '数据窗口');

    // Move row into existing group 5.
    groups[0].windowId = 1;
    chrome.tabGroups.get = async id => groups.find(g => g.id === id) || null;
    const choices = await groupChoicesForRow({ url: activeTab.url, tabId: activeTab.id, windowId: 1 }, 1);
    assert.ok(choices.groups.some(g => g.id === 5));
    await moveRowToGroup({ url: activeTab.url, tabId: activeTab.id, windowId: 1 }, { groupId: 5 }, 1);
    assert.equal(tabs.find(tab => tab.id === activeTab.id).groupId, 5);
  });
});

test('highlightSegments marks literal, Chinese skip and CamelCase initial matches', () => {
  assert.deepEqual(highlightSegments('数据工厂看板', '工厂'), [
    { text: '数据', hit: false },
    { text: '工厂', hit: true },
    { text: '看板', hit: false },
  ]);
  assert.deepEqual(highlightSegments('数据工厂', '数工'), [
    { text: '数', hit: true },
    { text: '据', hit: false },
    { text: '工', hit: true },
    { text: '厂', hit: false },
  ]);
  assert.deepEqual(highlightSegments('DataWorks 看板', 'dw'), [
    { text: 'D', hit: true },
    { text: 'ata', hit: false },
    { text: 'W', hit: true },
    { text: 'orks 看板', hit: false },
  ]);
  assert.equal(highlightSegments('数据工厂', ''), null);
  assert.equal(highlightSegments('数据工厂', '不存在'), null);
});
