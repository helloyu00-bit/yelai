import { ensurePinyin, matchFields, searchTerms } from './matching.mjs';
import { archiveKey, pageKey } from './identity.mjs';
import { COLORS, canGroup, groupName, indexBookmarks, preferredBookmark, savedHome } from './model.mjs';
import { archiveState, peekSavedSearchIndex, readSavedGroupMembers, savedSearchIndex } from './native.mjs';

import { recentPages, rememberPage, recordClosure, forgetRecentPages, monotonicNow, RECENT_LIFETIME } from './recent.mjs';

let catalog, normalWindows, treeIndex, historyAllowed;
const recentClosedLimit = 3;
let openingWrites = Promise.resolve();
const openingKey = id => 'tabOpened.' + id;
let actions = Promise.resolve();
let installed = false;
let focusedWindowId;

function identity(url) {
  return archiveKey(url) || pageKey(url);
}

function webAddress(raw) {
  if (!/^https?:\/\//i.test(raw || '')) return '';
  try {
    const u = new URL(raw);
    return u.hostname && !u.username && !u.password ? u.href : '';
  } catch {
    return '';
  }
}

function tabAddress(tab) {
  return tab.pendingUrl || tab.url || '';
}

function exposed(tab) {
  return !tab.incognito && !tabAddress(tab).startsWith(chrome.runtime.getURL(''));
}

function knownWindows() {
  return (normalWindows ??= chrome.windows
    .getAll({ windowTypes: ['normal'] })
    .then((wins) => new Set(wins.filter((w) => !w.incognito).map((w) => w.id)))
    .catch((error) => {
      normalWindows = undefined;
      throw error;
    }));
}

function liveTabs() {
  return chrome.tabs.query({ windowType: 'normal' }).then((tabs) => tabs.filter(exposed));
}

function remember(tab, at = tab.lastAccessed) {
  return rememberPage(tab, at, knownWindows, refresh);
}

export async function forgetRecent(urls) {
  await forgetRecentPages(urls, refresh);
}

function refresh() {
  catalog = undefined;
}
function bookmarks() {
  return (treeIndex ??= chrome.bookmarks
    .getTree()
    .then(tree => {
      // The bookmark index already uses the same page identity as search.
      // Validate addresses once per tree, not again on every tab change.
      const index = indexBookmarks(tree);
      for (const [key, marks] of index) {
        const usable = marks.filter(mark => webAddress(mark.url));
        if (usable.length) index.set(key, usable);
        else index.delete(key);
      }
      return index;
    })
    .catch((error) => {
      treeIndex = undefined;
      throw error;
    }));
}

const accessTimes = new Map();
let accessReady,
  accessTimer,
  accessTail = Promise.resolve();
function hydrateAccess() {
  return (accessReady ??= chrome.storage.session
    .get({ searchTabAccess: [] })
    .then((s) => {
      for (const [id, at] of s.searchTabAccess) {
        if (!accessTimes.has(id)) accessTimes.set(id, at);
      }
    })
    .catch((error) => {
      accessReady = undefined;
      throw error;
    }));
}
function flushAccess() {
  clearTimeout(accessTimer);
  accessTimer = undefined;
  accessTail = accessTail
    .catch(() => {})
    .then(() =>
      chrome.storage.session?.set({
        searchTabAccess: [...accessTimes].sort((a, b) => b[1] - a[1]).slice(0, 500),
      }),
    );
  accessTail.catch(() => {});
}
function saveAccess() {
  clearTimeout(accessTimer);
  accessTimer = setTimeout(flushAccess, 300);
  accessTimer.unref?.();
}
async function accessed(tab, at) {
  if (!exposed(tab) || !(await knownWindows()).has(tab.windowId)) return;
  await hydrateAccess();
  accessTimes.set(tab.id, Math.max(at, accessTimes.get(tab.id) || 0));
  refresh();
  saveAccess();
  await remember(tab, at);
}

export function installPageSearch(historyChanged = () => {}) {
  if (installed) return;
  installed = true;
  const report = (e) => console.warn('页序 · 页面搜索', e.message);
  // Per-tab keys survive worker suspension. Existing tabs have no creation timestamp in Chrome.
  const writeOpening = operation => {
    refresh();
    openingWrites = openingWrites.then(operation).catch(report);
  };
  chrome.tabs.onCreated.addListener(tab => {
    const at = Date.now();
    if (exposed(tab) && tab.id >= 0)
      writeOpening(() => chrome.storage.session.set({ [openingKey(tab.id)]: at }));
    else refresh();
  });
  chrome.tabs.onReplaced.addListener((added, removed) => {
    writeOpening(async () => {
      const oldKey = openingKey(removed);
      const newKey = openingKey(added);
      const at = (await chrome.storage.session.get(oldKey))[oldKey];
      if (at) await chrome.storage.session.set({ [newKey]: at });
      await chrome.storage.session.remove(at ? oldKey : [oldKey, newKey]);
    });
  });
  const activate = ({ tabId }) => {
    refresh();
    const at = monotonicNow();
    const eventWindow = focusedWindowId;
    chrome.tabs
      .get(tabId)
      .then(async (tab) => {
        const focused =
          eventWindow ?? (await chrome.windows.getLastFocused({ windowTypes: ['normal'] })).id;
        if (tab.windowId === focused) return accessed(tab, at);
      })
      .catch(() => {});
  };
  chrome.tabs.onActivated.addListener(activate);
  chrome.windows.onFocusChanged.addListener((id) => {
    focusedWindowId = id;
    if (id < 0) return;
    const at = monotonicNow();
    chrome.tabs
      .query({ windowId: id, active: true })
      .then(([tab]) => tab && accessed(tab, at))
      .catch(() => {});
  });
  chrome.tabs.onUpdated.addListener((id, change, tab) => {
    if ('url' in change || 'title' in change || 'groupId' in change || 'status' in change || 'pinned' in change || 'audible' in change) {
      refresh();
      if (change.url) remember({ ...tab, url: change.url, pendingUrl: undefined }, Date.now()).catch(report);
      else if (change.title || change.status === 'complete') remember(tab).catch(report);
    }
  });
  chrome.tabs.onRemoved.addListener((id) => {
    void recordClosure(id, refresh).catch(report);
    writeOpening(() => chrome.storage.session.remove(openingKey(id)));
    hydrateAccess()
      .then(() => {
        if (accessTimes.delete(id)) saveAccess();
      })
      .catch(report);
  });
  for (const event of [
    chrome.tabs.onAttached,
    chrome.tabs.onDetached,
    chrome.tabs.onMoved,
    chrome.tabGroups.onCreated,
    chrome.tabGroups.onRemoved,
    chrome.tabGroups.onUpdated,
  ]) {
    event.addListener(refresh);
  }
  for (const event of [chrome.windows.onCreated, chrome.windows.onRemoved]) {
    event.addListener(() => {
      normalWindows = undefined;
      refresh();
    });
  }
  for (const event of [
    chrome.bookmarks.onCreated,
    chrome.bookmarks.onRemoved,
    chrome.bookmarks.onChanged,
    chrome.bookmarks.onMoved,
    chrome.bookmarks.onImportEnded,
  ]) {
    event.addListener(() => {
      treeIndex = undefined;
      refresh();
    });
  }
  function historyRemoved({ allHistory, urls }) {
    resetHistoryIndex();
    void forgetRecent(allHistory ? null : urls || []).then(historyChanged).catch(report);
  }
  function bindHistory() {
    historyAllowed = undefined;
    resetHistoryIndex();
    const h = chrome.history;
    if (h && !h.onVisitRemoved.hasListener(historyRemoved)) h.onVisitRemoved.addListener(historyRemoved);
    if (h && !h.onVisited.hasListener(historyVisited)) h.onVisited.addListener(historyVisited);
  }
  chrome.permissions.onAdded.addListener(bindHistory);
  chrome.permissions.onRemoved.addListener(() => { bindHistory(); historyChanged(); });
  bindHistory();
  chrome.storage.onChanged.addListener((changes, area) => {
    const keys =
      area === 'local'
        ? ['aliases', 'homes', 'homeIds', 'groupColors', 'originalTitles', 'bookmarkChoices', 'fuzzyGroups', 'pageWindows']
        : ['archiveIndex', 'archiveGroups', 'archiveBindings', 'namedWindows'];
    if (keys.some((k) => k in changes)) refresh();
  });
  liveTabs()
    .then((tabs) => Promise.all(tabs.map((tab) => remember(tab))))
    .catch(report);
}

function entryFor(map, url, key = identity(url)) {
  if (!key) return null;
  if (!map.has(key))
    map.set(key, {
      key,
      url,
      aliases: [],
      marks: [],
      tabs: [],
      title: '',
      lastAccessed: 0,
    });
  return map.get(key);
}

async function recoverNamedWindows(tabs, rawNamed, pageWindows, validWindowIds) {
  const named = { ...(rawNamed || {}) };
  let dirty = false;
  if (validWindowIds) {
    for (const id of Object.keys(named)) {
      if (!validWindowIds.has(Number(id))) {
        delete named[id];
        dirty = true;
      }
    }
  }
  const boundEntries = pageWindows ? Object.entries(pageWindows) : [];
  if (boundEntries.length && tabs?.length) {
    const usedNames = new Set(Object.values(named));
    const votes = new Map();
    const seenPerWin = new Map();
    for (const tab of tabs) {
      if (named[tab.windowId]) continue;
      const key = identity(tabAddress(tab));
      const wanted = key && pageWindows[key];
      if (!wanted || usedNames.has(wanted)) continue;
      const seenKey = tab.windowId + '\0' + key;
      if (seenPerWin.has(seenKey)) continue;
      seenPerWin.set(seenKey, true);
      const winVotes = votes.get(wanted) || new Map();
      winVotes.set(tab.windowId, (winVotes.get(tab.windowId) || 0) + 1);
      votes.set(wanted, winVotes);
    }
    const candidates = [];
    for (const [label, winVotes] of votes) {
      const ranked = [...winVotes.entries()].sort((a, b) => b[1] - a[1]);
      if (ranked.length === 1 || ranked[0][1] > ranked[1][1]) {
        candidates.push({ label, windowId: ranked[0][0], count: ranked[0][1] });
      }
    }
    candidates.sort((a, b) => b.count - a.count);
    for (const { label, windowId } of candidates) {
      if (!named[windowId] && !usedNames.has(label)) {
        named[windowId] = label;
        usedNames.add(label);
        dirty = true;
      }
    }
  }
  if (dirty) await chrome.storage.session?.set({ namedWindows: named }).catch(() => {});
  return named;
}

async function buildCatalog() {
  const [tabs, groups, index, state, recent, { namedWindows }] = await Promise.all([
    liveTabs(),
    chrome.tabGroups.query({}),
    bookmarks(),
    chrome.storage.local.get({ aliases: {}, homes: {}, homeIds: {}, groupColors: {}, originalTitles: {}, bookmarkChoices: {}, fuzzyGroups: true, pageWindows: {} }),
    recentPages(),
    chrome.storage.session.get({ namedWindows: {} }),
    hydrateAccess(),
  ]);
  state.namedWindows = await recoverNamedWindows(tabs, namedWindows, state.pageWindows);
  const pages = new Map();
  const cutoff = Date.now() - RECENT_LIFETIME;
  for (const [key, r] of recent) {
    if (r.lastAccessed >= cutoff) Object.assign(entryFor(pages, r.url, key), r, { recentVisit: true });
  }
  // URLs from past versions can still identify a closed, previously grouped document.
  for (const url of [...Object.keys(state.homes), ...Object.keys(state.homeIds), ...Object.keys(state.pageWindows)]) {
    if (webAddress(url)) entryFor(pages, url);
  }
  for (const [url, alias] of Object.entries(state.aliases)) {
    if (alias && webAddress(url)) entryFor(pages, url).aliases.push(alias);
  }
  // A new tab snapshot is cheap even with a large bookmark tree. Look up the
  // marks on the live rows directly, and expand the rest only on a real query.
  const liveOnly = new Map();
  for (const tab of tabs) {
    const url = tabAddress(tab);
    const key = identity(url);
    if (!key) continue;
    const entry = pages.get(key) ?? entryFor(liveOnly, index.get(key)?.[0].url ?? url, key);
    entry.tabs.push(tab);
  }
  const first = new Map(), closed = [];
  for (const entry of pages.values()) {
    if (entry.tabs.length) first.set(entry.key, entry);
    else if (entry.closedAt) closed.push(entry);
  }
  for (const entry of closed.sort((a, b) => b.closedAt - a.closedAt).slice(0, recentClosedLimit))
    first.set(entry.key, entry);
  for (const [key, entry] of liveOnly) first.set(key, entry);
  for (const [key, entry] of first) entry.marks = index.get(key) ?? entry.marks;

  function allPages() {
    // Keep the original order (recent, saved, bookmarks, remaining tabs)
    // and the exact same tab objects when the first keystroke arrives.
    for (const [key, marks] of index) {
      if (liveOnly.has(key)) pages.set(key, liveOnly.get(key));
      entryFor(pages, marks[0].url, key).marks = marks;
    }
    for (const [key, entry] of liveOnly) pages.set(key, entry);
    return pages;
  }
  return { first, allPages, tabs, groups: new Map(groups.map(g => [g.id, g])), state };
}

async function withArchive(source, quick) {
  const { first, allPages, ...data } = await source;
  const pages = quick ? first : allPages();
  const archive = await archiveState([...pages.keys()]);
  return { ...data, pages, state: { ...data.state, ...archive } };
}

function pageCatalog(quick = false) {
  const snapshot = catalog ??= { source: buildCatalog() };
  if (quick && !snapshot.quick && snapshot.full) {
    snapshot.quick = Promise.all([snapshot.source, snapshot.full])
      .then(([source, full]) => ({ ...full, pages: source.first }));
  }
  const view = quick ? 'quick' : 'full';
  return snapshot[view] ??= withArchive(snapshot.source, quick).catch(error => {
    if (catalog === snapshot) refresh();
    throw error;
  });
}

// Only an authenticated launcher may start the first lookup. Share the in-flight
// catalog with the UI. A failed read invalidates it so the UI can retry.
export function prepareFirstPage() {
  if (!catalog) void pageCatalog(true).catch(() => {});
}

function normalized(s) {
  return String(s || '')
    .normalize('NFKC')
    .toLocaleLowerCase()
    .trim();
}
function access(tab) {
  return accessTimes.get(tab.id) ?? tab.lastAccessed ?? 0;
}
function observedOrder(a, b) {
  return Number(accessTimes.has(b)) - Number(accessTimes.has(a));
}
function preferred(tabs, windowId, id) {
  if (tabs.length < 2) return tabs[0];
  const priority = (t) => (t.id === id ? 3 : t.windowId === windowId ? (t.active ? 2 : 1) : 0);
  return [...tabs].sort(
    (a, b) => priority(b) - priority(a) || observedOrder(a.id, b.id) || access(b) - access(a),
  )[0];
}

function describeResult(entry, windowId, data, historicalTitles, preferAlternate = false) {
  const pageId = identity(entry.url);
  const bound = data.state.pageWindows?.[pageId];
  const inBoundWindow = bound && entry.tabs.filter(tab => data.state.namedWindows?.[tab.windowId] === bound);
  const candidates = inBoundWindow?.length ? inBoundWindow : entry.tabs;
  const nonCurrent = preferAlternate && candidates.length > 1
    ? candidates.filter(t => !(t.active && t.windowId === windowId))
    : [];
  const tab = preferred(nonCurrent.length ? nonCurrent : candidates, windowId);
  const liveGroup = data.groups.get(tab?.groupId);
  const home = savedHome(entry.url, data.state) || entry.savedGroup;
  const group = liveGroup ? groupName(liveGroup) : home?.name || '';
  const color = COLORS[liveGroup?.color || home?.color] || '';
  const alias = (tab && data.state.aliases[pageKey(tabAddress(tab))]) || entry.aliases[0];
  const bookmark = preferredBookmark(entry.marks, group, data.state.bookmarkChoices?.[pageId]);
  // An applied native title can already contain the group. The picker has a separate group label.
  const rawTitle = tab?.title || entry.title || historicalTitles[0] || '';
  const title =
    alias ||
    bookmark?.title ||
    (group && rawTitle.startsWith(group + ' › ') ? rawTitle.slice(group.length + 3) : rawTitle) ||
    entry.url;
  let lastAccessed = entry.lastAccessed || 0;
  for (const t of entry.tabs) lastAccessed = Math.max(lastAccessed, access(t), t.lastAccessed || 0);
  for (const mark of entry.marks) lastAccessed = Math.max(lastAccessed, mark.lastUsed || 0);
  return {
    key: entry.key,
    url: tab ? tabAddress(tab) : bookmark?.url || entry.url,
    title,
    group,
    color,
    windowName: bound,
    liveWindowName: data.state.namedWindows?.[tab?.windowId],
    original: data.state.originalTitles?.[pageId] || '',
    source: alias
      ? '别名'
      : bookmark
        ? '书签'
        : tab
          ? '标签页'
          : historicalTitles.length
            ? '历史记录'
            : entry.lastAccessed
              ? '最近浏览'
              : bound ? '已固定窗口' : '已存分组',
    open: !!tab,
    audible: entry.tabs.some(t => !!t.audible),
    copies: entry.tabs.length,
    localVisit: !!entry.recentVisit,
    current: !!tab?.active && tab.windowId === windowId,
    otherWindow: !!tab && tab.windowId !== windowId,
    tabId: tab?.id,
    windowId: tab?.windowId,
    lastAccessed,
  };
}

function searchableFields(entry, result, historicalTitles) {
  const ordered = [
    ...entry.aliases.map((s) => [s, 6]),
    [result.title, 5],
    ...entry.marks.map((m) => [m.title, 5]),
    ...entry.tabs.map((t) => [t.title, 4]),
    [entry.title, 4],
    [result.original, 4],
    ...(entry.savedTitles || []).map(title => [title, 4]),
    ...(entry.savedNames || []).map(name => [name, 3]),
    ...historicalTitles.map((s) => [s, 4]),
    [result.group, 3],
    ...entry.marks.map((m) => [m.folder, 2]),
    [entry.url, 1],
  ];
  const fields = new Map();
  for (const [value, weight] of ordered) {
    if (!value) continue;
    const raw = String(value);
    const label = normalized(raw);
    if (!fields.has(label)) fields.set(label, [weight, raw]);
  }
  return [...fields].map(([label, [weight, raw]]) => [label, weight, raw]);
}

// Only catalog entries are retained by these weak keys. Closed pages have no
// window-specific preferred tab. History titles and visits are always query-local.
const closedSearchRows = new WeakMap();

function resultFor(entry, query, terms, windowId, data, historicalTitles, exactAddress, includeClosed = false) {
  if (!query && !includeClosed && !entry.tabs.length && !exactAddress) return null;
  const cacheable = query && !entry.tabs.length && !historicalTitles.length && data.pages?.get(entry.key) === entry;
  const cached = cacheable && closedSearchRows.get(entry);
  const result = cached?.result || describeResult(entry, windowId, data, historicalTitles, !query && !includeClosed);
  if (exactAddress) return { result, score: 1000 };
  if (!query) return { result, score: result.current ? -1 : 1 };
  const fields = cached?.fields || searchableFields(entry, result, historicalTitles);
  if (cacheable && !cached) closedSearchRows.set(entry, { result, fields });
  const match = matchFields(fields, terms);
  if (!match) return null;
  if (fields.some(([s, w]) => w >= 4 && s === query)) match.score += 30;
  if (result.open) match.score += 5;
  let decorated = result;
  const hasAlternate = entry.marks.length > 1 && result.source !== '别名';
  if ((hasAlternate || result.original) && !matchFields([[normalized(result.title), 5, result.title]], terms)) {
    const alternate = hasAlternate && entry.marks.find(mark => mark.title && matchFields([[normalized(mark.title), 5, mark.title]], terms));
    if (alternate) decorated = { ...decorated, title: alternate.title };
    else if (result.original && matchFields([[normalized(result.original), 4, result.original]], terms))
      decorated = { ...decorated, matchedOriginal: result.original };
  }
  if (entry.marks.some(m => m.folder) && !matchFields(fields.filter(([, w]) => w !== 2), terms)) {
    const folderHit = entry.marks.find(m => m.folder && matchFields([[normalized(m.folder), 2, m.folder]], terms));
    if (folderHit) decorated = { ...decorated, matchedFolder: folderHit.folder };
  }
  return { result: decorated, ...match };
}

async function historyForText(text, limit, signal) {
  let maxResults = Number.isFinite(limit) ? Math.min(100, Math.max(30, limit * 4)) : 256;
  for (;;) {
    const hits = await chrome.history.search({ text, startTime: 0, maxResults });
    if (signal?.aborted) return [];
    if (Number.isFinite(limit) || hits.length < maxResults) return hits;
    maxResults *= 2;
  }
}

let historyIndex, historyRevision = 0;
function historyVisited() { historyIndex = undefined; }
function resetHistoryIndex() { historyIndex = undefined; historyRevision++; }
function recentHistoryTitles() {
  if (!historyIndex || Date.now() - historyIndex.at > 120000) {
    const read = chrome.history.search({ text: '', startTime: Date.now() - RECENT_LIFETIME, maxResults: 2000 })
      .then(hits => hits.filter(h => h.title && webAddress(h.url)).map(hit => ({ hit, title: normalized(hit.title), raw: hit.title })));
    historyIndex = { at: Date.now(), read };
    read.catch(() => { if (historyIndex?.read === read) historyIndex = undefined; });
  }
  return historyIndex.read;
}
async function historyMatches(query, limit, signal) {
  if (!query) return [];
  historyAllowed ??= chrome.permissions.contains({ permissions: ['history'] });
  if (!(await historyAllowed) || !chrome.history) return [];
  const rawTerms = query.split(/\s+/);
  const variants = [...new Set([query, ...(rawTerms.length > 1 ? rawTerms.slice(0, 3) : [])])];
  try {
    const revision = historyRevision, terms = searchTerms(query);
    await ensurePinyin(terms);
    if (signal?.aborted) return [];
    const [hits, index] = await Promise.all([Promise.all(variants.map(text => historyForText(text, limit, signal))),
      terms.some(t => t.phonetic || t.ideographs) ? recentHistoryTitles() : []]);
    if (signal?.aborted || revision !== historyRevision) return [];
    return [...hits.flat().filter(r => webAddress(r.url)),
      ...index.filter(row => matchFields([[row.title, 4, row.raw]], terms)).map(row => row.hit)];
  } catch {
    return [];
  } // Permission may be revoked while a request is running.
}

const archiveSearchRows = new WeakMap();
function archivePages(members, groups) {
  const cached = archiveSearchRows.get(members);
  if (cached?.groups === groups) return cached.pages;
  const pages = new Map();
  for (const { id, url, title } of members) {
    const home = groups[id];
    if (!home || !webAddress(url)) continue;
    const entry = entryFor(pages, url);
    if (!entry) continue;
    if (!entry.savedTitles) Object.assign(entry, { title, savedGroup: home, savedTitles: [], savedNames: [] });
    if (title && !entry.savedTitles.includes(title)) entry.savedTitles.push(title);
    if (!entry.savedNames.includes(home.name)) entry.savedNames.push(home.name);
  }
  archiveSearchRows.set(members, { groups, pages });
  return pages;
}

export async function searchPages(text, windowId, limit = Infinity, { palette = false, local = false, fastArchive = false, signal } = {}) {
  const query = normalized(text);
  const terms = searchTerms(query);
  await ensurePinyin(terms);
  limit = Math.max(1, Number(limit) || 1);
  signal?.throwIfAborted();
  const [data, history, members] = await Promise.all([pageCatalog(!query), local ? [] : historyMatches(query, limit, signal),
    query && !local ? (fastArchive ? peekSavedSearchIndex() : savedSearchIndex()) : []]);
  signal?.throwIfAborted();
  const archived = members.length ? archivePages(members, data.state.archiveGroups) : new Map();
  const extras = new Map(), historyByKey = new Map();
  for (const hit of history) {
    const key = identity(hit.url);
    if (!historyByKey.has(key)) historyByKey.set(key, { titles: new Set(), lastVisit: 0 });
    const record = historyByKey.get(key);
    if (hit.title) record.titles.add(hit.title);
    record.lastVisit = Math.max(record.lastVisit, hit.lastVisitTime || 0);
    if (!data.pages.has(key) && !archived.has(key)) entryFor(extras, hit.url).lastAccessed = record.lastVisit;
  }
  const extraState = extras.size
    ? { ...data.state, ...(await archiveState([...extras.keys()])) }
    : null;
  signal?.throwIfAborted();
  const ranked = [], closed = [];
  const typed = webAddress(typeof text === 'string' ? text.trim() : '');
  const typedKey = typed && identity(typed);
  const collect = (entry, sources) => {
    // Strip recognized tracking parameters for identity, even when the literal typed URL has
    // never appeared in the catalog. Always return the existing live row for that identity.
    const exactAddress = typedKey && entry.key === typedKey;
    const record = historyByKey.get(entry.key);
    const names = record ? [...record.titles] : [];
    if (palette && !query && !entry.tabs.length && entry.closedAt) {
      closed.push(entry);
      return;
    }
    const item = resultFor(entry, query, terms, windowId, sources, names, exactAddress);
    if (!item) return;
    if (record?.lastVisit) {
      item.result = { ...item.result, lastAccessed: Math.max(item.result.lastAccessed, record.lastVisit), historyMatched: true };
    }
    ranked.push(item);
  };
  for (const entry of data.pages.values()) {
    const saved = archived.get(entry.key);
    collect(saved ? { ...entry, title: entry.title || saved.title, savedTitles: saved.savedTitles,
      savedNames: saved.savedNames, savedGroup: saved.savedGroup } : entry, data);
  }
  for (const [key, entry] of archived) if (!data.pages.has(key)) collect(entry, data);
  if (palette && query) {
    const downloadScore = { '打开下载文件夹': 400, '下载文件夹': 400, 'downloads': 88, '下载': 86, 'xz': 86 }[query];
    if (typeof downloadScore === 'number') ranked.push({ score: downloadScore, result: {
      key: 'action/downloads', kind: 'downloads', title: '打开下载文件夹', lastAccessed: 0 } });
    const groupHit = name => {
      const label = normalized(name);
      if (label === query) return { tier: 0, score: 85 };
      if (!data.state.fuzzyGroups || query.length < 2) return null;
      const hit = matchFields([[label, 5, name]], terms);
      return hit && hit.tier <= 1 ? { tier: hit.tier, score: hit.score + 6 } : null;
    };
    if ([...data.groups.values(), ...Object.values(data.state.archiveGroups)].some(g => groupHit(g.name || groupName(g)))) {
      const { byKey } = await groupDirectory(windowId);
      for (const group of byKey.values()) {
        const hit = groupHit(group.name);
        if (hit) ranked.push({ ...hit, result: { ...describeGroup(group), kind: 'group', title: group.name, lastAccessed: 0 } });
      }
    }
  }
  for (const entry of extras.values()) collect(entry, { groups: data.groups, state: extraState });
  if (typed && !ranked.some((r) => r.result.key === typedKey)) {
    ranked.push({
      score: 1000,
      result: {
        key: typedKey,
        url: typed,
        title: typed,
        group: '',
        color: '',
        source: '网址',
        open: false,
        current: false,
        otherWindow: false,
        lastAccessed: 0,
      },
    });
  }
  ranked.sort(
    (a, b) =>
      (a.tier || 0) - (b.tier || 0) || b.score - a.score ||
      Number(b.result.open) - Number(a.result.open) ||
      observedOrder(a.result.tabId, b.result.tabId) ||
      b.result.lastAccessed - a.result.lastAccessed ||
      a.result.title.localeCompare(b.result.title),
  );
  const rows = ranked.slice(0, limit).map(r => r.result);
  if (closed.length) for (const entry of closed.sort((a, b) => b.closedAt - a.closedAt).slice(0, recentClosedLimit)) {
    if (rows.length < limit) rows.push({ ...describeResult(entry, windowId, data, []), recentlyClosed: true });
  }
  return rows;
}

async function activateLive(tab, active, sourceWindowId) {
  if (active) {
    // The issuing window knows which document the user is leaving, even when Chrome
    // does not emit a tab activation for a cross-window focus change.
    const [[origin], win] = await Promise.all([
      chrome.tabs.query({ windowId: sourceWindowId, active: true }),
      chrome.windows.get(tab.windowId),
    ]);
    if (origin && origin.id !== tab.id) await accessed(origin, monotonicNow());
    const updated = await chrome.tabs.update(tab.id, { active: true });
    if (win.state === 'minimized') await chrome.windows.update(updated.windowId, { state: 'normal' });
    await chrome.windows.update(updated.windowId, { focused: true });
    focusedWindowId = updated.windowId;
    await accessed(updated, monotonicNow());
  }
  return { tabId: tab.id, windowId: tab.windowId, created: false };
}

function serializeAction(fn) {
  const result = actions.then(fn);
  actions = result.catch(() => {});
  return result;
}

// Window IDs last for one Chrome session. Only the page-to-name preference is permanent.
export async function windowChoices(url, windowId) {
  const [windows, { namedWindows: rawNamed }, { pageWindows }] = await Promise.all([
    chrome.windows.getAll({ populate: true, windowTypes: ['normal'] }),
    chrome.storage.session.get({ namedWindows: {} }),
    chrome.storage.local.get({ pageWindows: {} }),
  ]);
  const normal = windows.filter(win => !win.incognito);
  const populatedTabs = normal.flatMap(win => (win.tabs || []).map(tab => ({ ...tab, windowId: win.id })));
  const allTabs = populatedTabs.length ? populatedTabs : await liveTabs();
  const namedWindows = await recoverNamedWindows(allTabs, rawNamed, pageWindows, new Set(normal.map(w => w.id)));
  const choices = normal.map(win => ({
    id: win.id, name: namedWindows[win.id] || '', current: win.id === windowId,
    title: win.tabs?.find(tab => tab.active)?.title || 'Chrome 窗口',
  }));
  const liveNames = new Set(choices.map(win => win.name));
  for (const name of new Set(Object.values(pageWindows))) {
    if (!liveNames.has(name)) choices.push({ name, closed: true });
  }
  return { choices, bound: pageWindows[identity(url)] || '' };
}

export function bindPageWindow(url, target, name) {
  return serializeAction(async () => {
    const key = identity(webAddress(url));
    if (!key) throw Error('这个页面无法固定窗口。');
    const { pageWindows } = await chrome.storage.local.get({ pageWindows: {} });
    if (target === null) delete pageWindows[key];
    else {
      const { choices } = await windowChoices(url);
      const choice = choices.find(win => win.closed ? target === win.name : target === win.id);
      if (!choice) throw Error('窗口已经变化，请重新选择。');
      const label = choice.name || String(name || '').trim();
      if (!label || label.length > 32) throw Error('请给窗口起一个简短的名字。');
      if (!choice.name) {
        if (choices.some(win => win.name === label)) throw Error('这个名字已使用，请选择已有窗口或换个名字。');
        const { namedWindows } = await chrome.storage.session.get({ namedWindows: {} });
        await chrome.storage.session.set({ namedWindows: { ...namedWindows, [choice.id]: label } });
      }
      pageWindows[key] = label;
    }
    await chrome.storage.local.set({ pageWindows });
    refresh();
  });
}

export function openSearchPage(choice, windowId, { active = true } = {}) {
  return serializeAction(async () => {
    const key = identity(choice?.url);
    if (!key || choice.key !== key) throw Error('这条结果已经变化，请重新搜索。');
    const findLive = async () =>
      preferred(
        (await liveTabs()).filter((t) => identity(tabAddress(t)) === key),
        windowId,
        choice.tabId,
      );
    let existing = await findLive();
    if (existing) {
      try {
        return await activateLive(existing, active, windowId);
      } catch (error) {
        if (await chrome.tabs.get(existing.id).catch(() => null)) throw error;
      }
    }
    const url = webAddress(choice.url);
    if (!url) throw Error('这张标签已经关闭，请重新搜索。');
    const [windows, groups, state, archive] = await Promise.all([
      chrome.windows.getAll({ windowTypes: ['normal'] }),
      chrome.tabGroups.query({}),
      chrome.storage.local.get({ automatic: true, homes: {}, homeIds: {}, groupColors: {}, pageWindows: {} }),
      archiveState([url]),
    ]);
    const wins = new Map(windows.filter((w) => !w.incognito).map((w) => [w.id, w]));
    let destination =
      wins.get(windowId) || [...wins.values()].find((w) => w.focused) || [...wins.values()][0];
    if (!destination) throw Error('请先打开普通 Chrome 窗口。');
    const bound = state.pageWindows[key];
    let namedWindows;
    if (bound) {
      const [{ namedWindows: rawNamed }, currentTabs] = await Promise.all([
        chrome.storage.session.get({ namedWindows: {} }),
        liveTabs(),
      ]);
      namedWindows = await recoverNamedWindows(currentTabs, rawNamed, state.pageWindows, new Set(wins.keys()));
      destination = [...wins.values()].find(win => namedWindows[win.id] === bound);
    }
    const home = savedHome(url, { ...state, ...archive });
    const originals =
      state.automatic && home?.id
        ? groups.filter(
            (g) => !g.shared && wins.has(g.windowId) && archive.archiveBindings[g.id] === home.id,
          )
        : [];
    const group =
      originals.find((g) => g.windowId === destination?.id) ||
      (!bound && originals.length === 1 ? originals[0] : null);
    if (group) destination = wins.get(group.windowId);
    existing = await findLive();
    if (existing) return activateLive(existing, active, windowId);
    if (!destination && bound) {
      const win = await chrome.windows.create({ url, type: 'normal', focused: active });
      await chrome.storage.session.set({ namedWindows: { ...namedWindows, [win.id]: bound } });
      const tab = win.tabs?.[0] || (await chrome.tabs.query({ windowId: win.id }))[0];
      refresh();
      return { tabId: tab.id, windowId: win.id, created: true };
    }
    const tab = await chrome.tabs.create({ url, windowId: destination.id, active: false });
    if (group) {
      // A manual move or a group closed during navigation takes precedence.
      const now = await chrome.tabs.get(tab.id);
      if (
        now.windowId === group.windowId &&
        now.groupId === -1 &&
        canGroup(now) &&
        identity(tabAddress(now)) === key
      ) {
        await chrome.tabs.group({ tabIds: [tab.id], groupId: group.id }).catch(() => {});
      }
    }
    if (active) await activateLive(tab, true, windowId);
    refresh();
    return { tabId: tab.id, windowId: tab.windowId, created: true };
  });
}

export function switchPreviousTab(windowId) {
  return serializeAction(async () => {
    await hydrateAccess();
    const tabs = await liveTabs();
    const previous = tabs
      .filter((t) => !(t.active && t.windowId === windowId))
      .sort((a, b) => observedOrder(a.id, b.id) || access(b) - access(a))[0];
    return previous ? activateLive(previous, true, windowId) : null;
  });
}

export async function searchOpenTabs(text, windowId, copiesOf) {
  const data = await pageCatalog(true);
  await openingWrites;
  const openings = await (data.openingTimes ??= chrome.storage.session
    .get(data.tabs.map(tab => openingKey(tab.id)))
    .catch(() => {
      delete data.openingTimes;
      return {};
    }));
  const query = normalized(text);
  const terms = searchTerms(query);
  await ensurePinyin(terms);
  const copies = new Map();
  const windows = [...new Set(data.tabs.map(tab => tab.windowId))]
    .filter(id => id !== windowId).sort((a, b) => a - b);
  for (const tab of data.tabs) {
    const url = identity(tabAddress(tab)) || tabAddress(tab);
    copies.set(url, (copies.get(url) || 0) + 1);
  }
  // Keep the native order while filtering and closing adjacent tabs.
  const ordered = [...data.tabs].sort((a, b) =>
    Number(b.windowId === windowId) - Number(a.windowId === windowId) ||
    a.windowId - b.windowId || a.index - b.index);
  const rows = [];
  for (const tab of ordered) {
    const url = tabAddress(tab);
    const key = identity(url);
    if (copiesOf && key !== copiesOf) continue;
    const page = data.pages.get(key);
    const entry = { ...page, key: 'tab/' + tab.id, url, tabs: [tab],
      title: tab.title || page?.title || url || '新标签页', aliases: page?.aliases || [], marks: page?.marks || [] };
    const hit = resultFor(entry, query, terms, windowId, data, [], false);
    if (!hit) continue;
    const location = [];
    if (copiesOf && tab.windowId === windowId) location.push('本窗口');
    if (tab.windowId !== windowId) {
      location.push(windows.length === 1 ? '其他窗口' : '窗口 ' + (windows.indexOf(tab.windowId) + 2));
    }
    if (copies.get(key || url) > 1) location.push('第 ' + (tab.index + 1) + ' 张');
    rows.push({ ...hit.result, url, audible: !!tab.audible, lastAccessed: access(tab), openedAt: openings[openingKey(tab.id)] || 0, pinned: tab.pinned,
      tabLocation: location.join(' · ') });
  }
  return rows;
}

// A live-row action addresses one tab. A stale row must never affect another copy or reopen a URL.
export function actOnOpenTab(choice, windowId, close = false) {
  return serializeAction(async () => {
    const windows = await knownWindows();
    const tab = Number.isInteger(choice?.tabId) && await chrome.tabs.get(choice.tabId).catch(() => null);
    if (!tab || !exposed(tab) || !windows.has(tab.windowId) ||
        tab.windowId !== choice.windowId || tabAddress(tab) !== choice.url) {
      refresh();
      throw Error('这张标签已关闭、移动或跳转，请从列表重新选择。');
    }
    if (!close) return activateLive(tab, true, windowId);
    if (choice.onlyCopy && (await liveTabs()).filter(t => identity(tabAddress(t)) === identity(choice.url)).length > 1)
      throw Error('这页现在打开了多张，请展开后选择要关闭的那张。');
    await chrome.tabs.remove(tab.id);
    refresh();
  });
}

// Saved UUIDs survive Chrome restarts. Live-only groups use their session ID.
async function groupDirectory(windowId) {
  const data = await pageCatalog();
  const byKey = new Map();
  const local = new Map();
  const saved = data.state.archiveGroups || {};
  for (const home of Object.values(saved)) {
    const key = 'saved/' + home.id;
    byKey.set(key, { key, savedId: home.id, name: home.name, color: COLORS[home.color],
      total: home.total, openCount: 0, live: false, tabs: [], examples: [], liveIds: [] });
  }
  for (const group of data.groups.values()) {
    const savedId = data.state.archiveBindings?.[group.id];
    const key = savedId && saved[savedId] ? 'saved/' + savedId : 'live/' + group.id;
    const item = byKey.get(key) || { key, tabs: [], examples: [], liveIds: [] };
    item.live = true;
    item.liveIds.push(group.id);
    item.inWindow ||= group.windowId === windowId;
    item.name = groupName(group);
    item.color = COLORS[group.color];
    local.set(group.id, item);
    byKey.set(key, item);
  }
  for (const entry of data.pages.values()) {
    const homes = data.state.archived.get(entry.key) || [];
    const sample = entry.aliases[0] || entry.marks[0]?.title || entry.tabs[0]?.title || entry.title;
    for (const home of homes) {
      const item = byKey.get('saved/' + home.id);
      if (!item) continue;
      if (!item.live && entry.tabs.length) item.openCount++;
      if (sample && item.examples.length < 2 && !item.examples.includes(sample)) item.examples.push(sample);
    }
  }
  for (const tab of data.tabs) {
    const item = local.get(tab.groupId);
    if (!item) continue;
    item.tabs.push(tab);
    const sample = data.state.aliases[pageKey(tabAddress(tab))] || tab.title;
    if (sample && item.examples.length < 2 && !item.examples.includes(sample)) item.examples.push(sample);
  }
  for (const item of byKey.values()) {
    if (item.live) item.total = item.openCount = item.tabs.length;
    item.context = item.examples.join(' · ');
  }
  return { data, byKey };
}

function describeGroup(item) {
  const { key, name, color, total, openCount, live, context } = item;
  return { key, name, color, total, openCount, live, context };
}

export async function searchGroups(query, windowId) {
  const { byKey } = await groupDirectory(windowId);
  const text = normalized(query);
  const terms = searchTerms(text);
  await ensurePinyin(terms);
  const result = [];
  for (const group of byKey.values()) {
    const name = normalized(group.name);
    const match = matchFields([[name, 5, group.name]], terms);
    if (match) result.push({ group, match, exact: name === text });
  }
  result.sort((a, b) => a.match.tier - b.match.tier || Number(b.exact) - Number(a.exact)
    || (a.match.tier && b.match.score - a.match.score)
    || Number(!!b.group.inWindow) - Number(!!a.group.inWindow) || Number(b.group.live) - Number(a.group.live)
    || a.group.name.localeCompare(b.group.name, 'zh-CN') || a.group.key.localeCompare(b.group.key));
  return result.map(item => describeGroup(item.group));
}

async function resolveGroup(key, windowId) {
  const { byKey, data } = await groupDirectory(windowId);
  const group = byKey.get(key);
  if (!group) throw Error('这个分组已经变化，请返回分组列表。');
  return { group, data };
}

let memberCache;
async function membersOf(savedId, data, fresh) {
  // Only cache the group being browsed, so typing in its search field does not re-read disk.
  if (fresh || memberCache?.id !== savedId || memberCache.data !== data ||
      Date.now() - memberCache.at > 15000) {
    const request = { id: savedId, data, at: Date.now(), read: readSavedGroupMembers(savedId) };
    memberCache = request;
    request.read.catch(() => { if (memberCache === request) memberCache = undefined; });
  }
  return memberCache.read;
}

async function rowsInGroup(group, data, query, windowId, fresh = false) {
  const records = group.live
    ? group.tabs.slice().sort((a, b) => a.windowId - b.windowId || a.index - b.index)
        .map(tab => ({ url: tabAddress(tab), title: tab.title, tab }))
    : await membersOf(group.savedId, data, fresh);
  const rows = [];
  const terms = searchTerms(query);
  await ensurePinyin(terms);
  for (const record of records) {
    const key = identity(record.url);
    if (!key) {
      const tab = record.tab;
      if (tab && (!query || normalized(tab.title + ' ' + record.url).includes(query) ||
          matchFields([[normalized(tab.title), 4, tab.title], [normalized(record.url), 1, record.url]], terms))) {
        rows.push({ key: 'tab/' + tab.id, url: record.url, title: tab.title || record.url || '新标签页',
          group: group.name, color: group.color, source: '标签页', open: true, tabId: tab.id,
          windowId: tab.windowId, current: tab.active && tab.windowId === windowId,
          otherWindow: tab.windowId !== windowId, lastAccessed: access(tab) });
      }
      continue;
    }
    const entry = data.pages.get(key) || { key, url: record.url, aliases: [], marks: [], tabs: [],
      title: record.title, lastAccessed: 0 };
    const scoped = record.tab ? { ...entry, tabs: [record.tab] } : entry;
    const match = resultFor(scoped, query, terms, windowId, data, [record.title].filter(Boolean), false, true);
    if (!match) continue;
    rows.push({ ...match.result, group: group.name, color: group.color });
  }
  return rows;
}

export async function groupMembers(key, query, windowId) {
  const { group, data } = await resolveGroup(key, windowId);
  // A blank global query lists only active tabs. A blank scoped query includes every saved member.
  return { group: describeGroup(group), rows: await rowsInGroup(group, data, normalized(query), windowId) };
}

export async function chooseGroupPage(key, choice, windowId) {
  const { group, data } = await resolveGroup(key, windowId);
  const rows = await rowsInGroup(group, data, '', windowId, true);
  const row = rows.find(r => r.key === choice?.key && (choice.tabId == null || r.tabId === choice.tabId));
  if (!row) throw Error('这个页面已离开分组，请重新选择。');
  if (group.live) {
    const tab = await chrome.tabs.get(row.tabId).catch(() => null);
    if (!tab || !group.liveIds.includes(tab.groupId) || tabAddress(tab) !== row.url)
      throw Error('这个页面已离开分组，请重新选择。');
    await chrome.tabGroups.update(tab.groupId, { collapsed: false });
    return activateLive(tab, true, windowId);
  }
  return openSearchPage(row, windowId);
}

export async function openGroup(key, windowId, { confirmed = false } = {}) {
  const { group, data } = await resolveGroup(key, windowId);
  if (group.live) {
    const candidates = (await liveTabs()).filter(tab => group.liveIds.includes(tab.groupId));
    const inWindow = candidates.filter(tab => tab.windowId === windowId);
    const tabs = inWindow.length ? inWindow : candidates;
    const tab = tabs.find(t => t.active) || tabs.sort((a,b) => access(b) - access(a))[0];
    if (!tab) throw Error('这个分组刚刚关闭，请重新选择。');
    await chrome.tabGroups.update(tab.groupId, { collapsed: false });
    await activateLive(tab, true, windowId);
    return { opened: 0, live: true };
  }
  const rows = await rowsInGroup(group, data, '', windowId, true);
  const distinct = new Map(rows.map(row => [row.key, row]));
  if (!distinct.size) throw Error('这个分组没有可打开的网页。');
  const currentLive = await liveTabs();
  const liveKeys = new Set(currentLive.map(t => identity(tabAddress(t))));
  const missing = [...distinct.values()].filter(row => !liveKeys.has(row.key) && webAddress(row.url));
  if (!confirmed && missing.length > 12) {
    return { confirmRequired: true, count: missing.length, total: distinct.size, name: group.name };
  }
  if (missing.length) {
    const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
    const wins = new Map(windows.filter(w => !w.incognito).map(w => [w.id, w]));
    const dest = wins.get(windowId) || [...wins.values()].find(w => w.focused) || [...wins.values()][0];
    if (!dest) throw Error('请先打开普通 Chrome 窗口。');
    // The archive already owns the group ID. Creating a lookalike here makes
    // Chrome save a second group, and only the newly opened tabs land in it.
    for (const row of missing) {
      await chrome.tabs.create({ url: webAddress(row.url), windowId: dest.id, active: false });
    }
    refresh();
  }
  await openSearchPage(rows[0], windowId);
  return { opened: missing.length };
}

export async function groupChoicesForRow(row, windowId) {
  const url = webAddress(row?.url);
  if (!url) throw Error('这个页面暂时无法归组。');
  const [groups, windows, { groupColors }, tab] = await Promise.all([
    chrome.tabGroups.query({}),
    chrome.windows.getAll({ windowTypes: ['normal'] }),
    chrome.storage.local.get({ groupColors: {} }),
    Number.isInteger(row.tabId) ? chrome.tabs.get(row.tabId).catch(() => null) : null,
  ]);
  const normalIds = new Set(windows.filter(w => !w.incognito).map(w => w.id));
  const targetWindowId = tab?.windowId ?? windowId;
  const liveGroups = groups
    .filter(g => !g.shared && normalIds.has(g.windowId))
    .sort((a, b) => Number(b.windowId === targetWindowId) - Number(a.windowId === targetWindowId) || a.id - b.id)
    .map(g => ({
      id: g.id,
      windowId: g.windowId,
      title: g.title?.trim() || '未命名分组',
      color: g.color || 'blue',
      inWindow: g.windowId === targetWindowId,
      current: tab?.groupId === g.id,
    }));
  const liveTitles = new Set(liveGroups.map(g => g.title));
  const saved = Object.entries(groupColors || {})
    .filter(([title]) => title && !liveTitles.has(title))
    .map(([title, color]) => ({ title, color: Object.hasOwn(COLORS, color) ? color : 'blue', savedOnly: true }));
  return {
    groups: [...liveGroups, ...saved],
    currentGroupId: tab && tab.groupId >= 0 ? tab.groupId : -1,
    hasLiveTab: !!tab,
  };
}

export function moveRowToGroup(choice, target, windowId) {
  return serializeAction(async () => {
    const url = webAddress(choice?.url);
    const key = archiveKey(url);
    if (!url || !key) throw Error('这个页面暂时无法归组。');
    let tab = Number.isInteger(choice?.tabId) ? await chrome.tabs.get(choice.tabId).catch(() => null) : null;
    if (tab && (tab.incognito || identity(tabAddress(tab)) !== identity(url))) tab = null;
    const { homes, groupColors } = await chrome.storage.local.get({ homes: {}, groupColors: {} });
    if (target?.ungroup) {
      if (tab && tab.groupId >= 0) await chrome.tabs.ungroup(tab.id);
      delete homes[key];
      await chrome.storage.local.set({ homes });
      refresh();
      return { ungrouped: true };
    }
    if (!tab) {
      const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
      const wins = windows.filter(w => !w.incognito);
      const dest = wins.find(w => w.id === windowId) || wins.find(w => w.focused) || wins[0];
      if (!dest) throw Error('请先打开普通 Chrome 窗口。');
      tab = await chrome.tabs.create({ url, windowId: dest.id, active: false });
    }
    if (!canGroup(tab)) throw Error('固定标签页无法放入分组，请先取消固定。');
    let groupTitle = '';
    if (Number.isInteger(target?.groupId)) {
      const live = await chrome.tabGroups.get(target.groupId).catch(() => null);
      if (!live || live.shared) throw Error('目标分组已关闭，请重新选择。');
      groupTitle = live.title?.trim() || '';
      await chrome.tabs.group({ tabIds: [tab.id], groupId: live.id });
    } else {
      groupTitle = String(target?.title || '').trim();
      if (!groupTitle || groupTitle.length > 48) throw Error('请输入简短的分组名称。');
      const color = Object.hasOwn(COLORS, target?.color) ? target.color : (groupColors[groupTitle] || 'blue');
      const gid = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
      await chrome.tabGroups?.update?.(gid, { title: groupTitle, color })?.catch?.(() => {});
      groupColors[groupTitle] = color;
    }
    if (groupTitle) {
      homes[key] = [groupTitle];
      await chrome.storage.local.set({ homes, groupColors });
    }
    refresh();
    return { title: groupTitle || '分组' };
  });
}

export function closeDuplicateTabs(windowId) {
  return serializeAction(async () => {
    await hydrateAccess();
    const tabs = await liveTabs();
    const buckets = new Map();
    for (const tab of tabs) {
      const key = identity(tabAddress(tab));
      if (!key) continue;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(tab);
    }
    const toClose = [];
    const keepRank = t =>
      (t.active && t.windowId === windowId ? 8 : 0) +
      (t.active ? 4 : 0) +
      (t.pinned ? 2 : 0) +
      (t.audible ? 1 : 0);
    for (const list of buckets.values()) {
      if (list.length < 2) continue;
      const sorted = [...list].sort((a, b) =>
        keepRank(b) - keepRank(a) || observedOrder(a.id, b.id) || access(b) - access(a) || a.id - b.id);
      for (const extra of sorted.slice(1)) {
        if (!extra.pinned && !extra.active && !extra.audible) toClose.push(extra.id);
      }
    }
    if (toClose.length) {
      await Promise.all(toClose.map(id => chrome.tabs.remove(id)));
      refresh();
    }
    return { closed: toClose.length };
  });
}
