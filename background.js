import { resultAddresses } from './result-labels.mjs';
import { setupNativePanel, notifyNativePanel } from './panel.mjs';
import { windowChoices, bindPageWindow, installPageSearch, prepareFirstPage, forgetRecent, searchPages, openSearchPage, switchPreviousTab, searchGroups, groupMembers, chooseGroupPage, openGroup, searchOpenTabs, actOnOpenTab, groupChoicesForRow, moveRowToGroup, closeDuplicateTabs } from './search.mjs';
import { showGlobalPalette, togglePalette, paletteOwner, dismissFromHost, closePaletteTab } from './palette.mjs';
import { setupOmnibox } from './omnibox.mjs';
import {
  sawTab,
  sawGroup,
  sawMembership,
  sawUse,
  sawNavigation,
  forgetTab,
  forgetGroup,
  rememberStandalone,
  reuseRestoredMember,
} from './restore.js';
import { archiveKey } from './identity.mjs';
import { nameDetails, migrationPreview, rememberOriginal, savePageName } from './naming.mjs';
import {
  archiveState,
  archiveWarming,
  companionStatus,
  connectCompanion,
  refreshArchive,
  setupCompanion,
} from './native.mjs';
import {
  NONE,
  DEFAULTS,
  COLORS,
  pageKey,
  webOrigin,
  canGroup,
  indexBookmarks,
  windowIndex,
  targetGroup,
  describeTab,
  savedHome,
  closedGroupTitle,
  sectionsFor,
} from './model.mjs';

const popupURL = chrome.runtime.getURL('popup.html');
const popupActions = new Set(['window-choices', 'bind-window', 'read-window', 'forget-recent', 'search-slice', 'search-first', 'search-pages', 'choose-page', 'search-open-tabs', 'choose-open-tab', 'close-open-tab', 'close-duplicate-tabs', 'search-groups', 'group-members', 'choose-group-page', 'open-group', 'group-choices', 'move-to-group', 'activate', 'name-details', 'migration-preview', 'save-name', 'migrate-name', 'try-search', 'open-downloads', 'set-alias', 'site-rule', 'shortcut-bypass', 'setting']);
const firstPages = new Set();

const pausedTabs = new Map();
let bookmarkIndex;
let writeTail = Promise.resolve();
let organizeTimer;
let displayTimer;

function serialize(job) {
  const result = writeTail.then(job);
  writeTail = result.catch(() => {});
  return result;
}

function report(error) {
  if (!/No tab with id|No group with id|No window with id|tab was closed/i.test(error.message)) {
    console.warn('页序', error.message);
  }
}

const readState = () =>
  chrome.storage.local.get({
    ...DEFAULTS,
    aliases: {},
    bookmarkChoices: {},
    triedPageSearch: false,
    homes: {},
    sites: {},
    shortcutBypassSites: {},
    groupColors: {},
    homeIds: {},
  });
function bookmarks() {
  if (!bookmarkIndex)
    bookmarkIndex = chrome.bookmarks
      .getTree()
      .then(indexBookmarks)
      .catch((error) => {
        bookmarkIndex = undefined;
        throw error;
      });
  return bookmarkIndex;
}

function toPopup(message) {
  if (message.type === 'window-changed') notifyNativePanel();
  return chrome.runtime.sendMessage(message).catch(() => undefined);
}
function toTop(tabId, message) {
  return chrome.tabs.sendMessage(tabId, message, { frameId: 0 }).catch(() => undefined);
}

function notifyViews() {
  if (displayTimer) return;
  displayTimer = setTimeout(() => {
    displayTimer = undefined;
    void toPopup({ type: 'window-changed' });
  }, 45);
}

function describeObservedTab(tab, group, state, marks) {
  const row = describeTab(tab, group, state, marks);
  // The saved name can already be on screen while the debounced organizer is still waiting.
  if (tab.groupId === NONE && row.savedHome?.id && (!tab.pendingUrl || tab.pendingUrl === tab.url))
    rememberStandalone(tab, row.savedHome);
  return row;
}

function capMapObject(obj, maxEntries, keepKeys) {
  const keys = Object.keys(obj);
  if (keys.length <= maxEntries) return obj;
  for (const key of keys) {
    if (Object.keys(obj).length <= maxEntries) break;
    if (!keepKeys?.has(key)) delete obj[key];
  }
  for (const key of Object.keys(obj)) {
    if (Object.keys(obj).length <= maxEntries) break;
    delete obj[key];
  }
  return obj;
}

async function readWindow(windowId) {
  const [tabs, groups, state, marks] = await Promise.all([
    chrome.tabs.query({ windowId }),
    chrome.tabGroups.query({ windowId }),
    readState(),
    bookmarks(),
  ]);
  const skipKeys = tabs.map((t) => 'skip.' + t.id);
  const [skipped, archive] = await Promise.all([
    skipKeys.length ? chrome.storage.session.get(skipKeys) : {},
    archiveState(tabs.map((t) => t.url)),
  ]);
  Object.assign(state, archive, { skipped });
  const byId = new Map(groups.map((g) => [g.id, g]));
  const rows = tabs
    .sort((a, b) => a.index - b.index)
    .map((t) => describeObservedTab(t, byId.get(t.groupId), state, marks));
  return {
    sections: sectionsFor(rows, groups),
    count: rows.length,
    groups: groups.map((g) => ({
      id: g.id,
      title: g.title || '',
      color: g.color,
      collapsed: g.collapsed,
      shared: g.shared,
    })),
    companion: companionStatus(),
    aliasCount: Object.keys(state.aliases).length,
    triedPageSearch: state.triedPageSearch,
    shortcutBypassSites: state.shortcutBypassSites || {},

    fuzzyGroups: state.fuzzyGroups,
    automatic: state.automatic,
    nativeNames: state.nativeNames,
  };
}

async function refreshTitles(predicate = () => true) {
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
  await Promise.all(
    tabs.filter((t) => !t.discarded && predicate(t)).map((t) => toTop(t.id, { type: 'refresh-title' })),
  );
}

function scheduleOrganize(delay = 110) {
  if (organizeTimer) return;
  organizeTimer = setTimeout(() => {
    organizeTimer = undefined;
    void serialize(organize).catch(report);
  }, delay);
}

let dragRetries = 0;
async function organize() {
  const [tabs, groups, state, marks] = await Promise.all([
    chrome.tabs.query({ windowType: 'normal' }),
    chrome.tabGroups.query({}),
    readState(),
    bookmarks(),
  ]);
  const sessionKeys = ['groupNames', ...tabs.map((t) => 'skip.' + t.id)];
  const [session, archive] = await Promise.all([
    chrome.storage.session.get(sessionKeys),
    archiveState(tabs.map((t) => t.url), undefined, true),
  ]);
  Object.assign(state, archive);
  const observedIds = new Map();
  const windows = new Map();
  const groupsById = new Map(groups.map((g) => [g.id, g]));
  const observed = new Map();
  for (const tab of tabs) {
    if (!windows.has(tab.windowId)) windows.set(tab.windowId, []);
    windows.get(tab.windowId).push(tab);
    const observedGroup = groupsById.get(tab.groupId);
    if (observedGroup?.shared) continue;
    const name = observedGroup?.title?.trim();
    if (!name || !webOrigin(tab.url)) continue;
    const key = archiveKey(tab.url);
    if (!observed.has(key)) observed.set(key, new Set());
    observed.get(key).add(name);
    const id = state.archiveBindings[tab.groupId];
    if (id) {
      if (!observedIds.has(key)) observedIds.set(key, new Set());
      observedIds.get(key).add(id);
    }
  }

  // Group IDs expire across Chrome sessions. Save names, including genuine ambiguity.
  const previous = session.groupNames || {};
  const names = Object.fromEntries(groups.map((g) => [g.id, g.title?.trim() || '']));
  const renames = new Map();
  for (const [id, name] of Object.entries(names)) {
    const old = previous[id];
    if (name && old && name !== old && !Object.values(names).includes(old)) {
      if (!renames.has(old)) renames.set(old, new Set());
      renames.get(old).add(name);
    }
  }
  state.waitForArchive = archiveWarming(session);
  if (state.waitForArchive) scheduleOrganize(2400);
  let colorsDirty = false;
  for (const g of groups) {
    const n = g.title?.trim();
    if (
      !g.shared &&
      n &&
      Object.hasOwn(COLORS, g.color) &&
      (!Object.hasOwn(state.groupColors, n) || state.groupColors[n] !== g.color)
    ) {
      Object.defineProperty(state.groupColors, n, {
        value: g.color,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      colorsDirty = true;
    }
  }
  let homesDirty = false;
  let sitesDirty = false;
  const renamed = (name) => (renames.get(name)?.size === 1 ? [...renames.get(name)][0] : name);
  if (renames.size) {
    for (const [key, home] of Object.entries(state.homes)) {
      const updated = [...new Set(home.map(renamed))].sort();
      if (JSON.stringify(home) !== JSON.stringify(updated)) {
        state.homes[key] = updated;
        homesDirty = true;
      }
    }
    for (const [origin, name] of Object.entries(state.sites)) {
      if (renamed(name) !== name) {
        state.sites[origin] = renamed(name);
        sitesDirty = true;
      }
    }
  }
  for (const [key, destinations] of observed) {
    const observedNames = [...destinations].sort();
    if (JSON.stringify(state.homes[key]) !== JSON.stringify(observedNames)) {
      state.homes[key] = observedNames;
      homesDirty = true;
    }
  }
  for (const [key, ids] of observedIds) {
    const value = [...ids].sort();
    if (JSON.stringify(state.homeIds[key]) !== JSON.stringify(value)) {
      state.homeIds[key] = value;
      homesDirty = true;
    }
  }
  if (homesDirty || sitesDirty || colorsDirty) {
    const activeKeys = new Set([...observed.keys(), ...observedIds.keys()]);
    const liveGroupNames = new Set(groups.map((g) => g.title?.trim()).filter(Boolean));
    await chrome.storage.local.set({
      homes: capMapObject(state.homes, 2000, activeKeys),
      homeIds: capMapObject(state.homeIds, 2000, activeKeys),
      sites: capMapObject(state.sites, 500),
      groupColors: capMapObject(state.groupColors, 300, liveGroupNames),
    });
  }
  if (JSON.stringify(names) !== JSON.stringify(previous)) {
    await chrome.storage.session.set({ groupNames: names });
    if (state.nativeNames)
      void refreshTitles((t) => names[t.groupId] !== previous[t.groupId]).catch(report);
  }

  for (const [windowId, windowTabs] of windows) {
    const index = windowIndex(
      windowTabs,
      groups.filter((g) => g.windowId === windowId),
    );
    const batches = new Map();
    for (const tab of windowTabs) {
      if (tab.pendingUrl && tab.pendingUrl !== tab.url) continue;
      const excluded = pausedTabs.get(tab.id) ?? session['skip.' + tab.id];
      const target = targetGroup(tab, index, state, marks, excluded, firstPages.has(tab.id));
      if (webOrigin(tab.url) && !state.waitForArchive) firstPages.delete(tab.id);
      if (target === null) {
        if (tab.groupId === NONE)
          rememberStandalone(tab, savedHome(tab.url, state), excluded === pageKey(tab.url));
        continue;
      }
      if (!batches.has(target)) batches.set(target, []);
      batches.get(target).push(tab);
    }
    for (const [destination, candidates] of batches) {
      // Re-read just before the write. A tab may have moved, navigated, or been pinned.
      const groupId = destination;
      const group = await chrome.tabGroups.get(groupId).catch(() => null);
      if (!group || group.windowId !== windowId || group.shared) continue;
      const current = await Promise.all(candidates.map((t) => chrome.tabs.get(t.id).catch(() => null)));
      const valid = current.filter(
        (t, i) =>
          t &&
          t.windowId === windowId &&
          t.groupId === NONE &&
          canGroup(t) &&
          t.url === candidates[i].url &&
          (!t.pendingUrl || t.pendingUrl === t.url) &&
          pausedTabs.get(t.id) !== pageKey(t.url),
      );
      if (!valid.length) continue;
      try {
        const tabIds = [],
          pendingSavedPages = new Set();
        for (const t of valid) {
          const home = savedHome(t.url, state);
          if (home?.id && state.archiveBindings[groupId] === home.id) {
            const key = archiveKey(t.url);
            if (pendingSavedPages.has(key)) continue;
            const rows = await chrome.tabs.query({ windowId, groupId });
            const outcome = await reuseRestoredMember(t, group, home, rows);
            if (outcome !== 'absent') continue;
            pendingSavedPages.add(key);
          }
          tabIds.push(t.id);
        }
        if (tabIds.length) await chrome.tabs.group({ groupId, tabIds });
        dragRetries = 0;
      } catch (error) {
        if (/dragging|cannot be edited/i.test(error.message) && dragRetries++ < 3)
          scheduleOrganize(500);
        else report(error);
      }
    }
  }
  notifyViews();
}

function trackUngroup(tabId, groupId, url) {
  const key = 'skip.' + tabId;
  if (groupId === NONE) {
    const page = pageKey(url);
    pausedTabs.set(tabId, page);
    void serialize(() => chrome.storage.session.set({ [key]: page })).catch(report);
  } else {
    pausedTabs.delete(tabId);
    void serialize(() => chrome.storage.session.remove(key)).catch(report);
  }
}

async function namingTarget(message) {
  const result = message.result;
  if (!result) return editingTab(message);
  const url = result.url;
  if (!webOrigin(url) || !/^https?:\/\//i.test(url) || !pageKey(url)) throw Error('这页暂时无法起名。');
  if (!Number.isInteger(result.tabId)) return { url };
  const tab = await chrome.tabs.get(result.tabId).catch(() => null);
  if (!tab || tab.incognito || tab.windowId !== result.windowId || tab.url !== url || (tab.pendingUrl && tab.pendingUrl !== url))
    throw Error('这张标签已变化，请重新选择。');
  return tab;
}

async function editingTab(message) {
  const tab = await chrome.tabs.get(message.id).catch(() => null);
  if (!tab || tab.windowId !== message.windowId || pageKey(tab.url || tab.pendingUrl) !== message.key) {
    throw new Error('标签页已经跳转或关闭，请重新打开页序。');
  }
  return tab;
}

let toolbarPort;
chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'toolbar-settings' || port.sender?.url !== popupURL || port.sender?.tab) return;
  toolbarPort = port;
  port.onDisconnect.addListener(() => { if (toolbarPort === port) toolbarPort = undefined; });
});

function trySearch(windowId) {
  if (toolbarPort) {
    try { toolbarPort.postMessage({ close: true }); } catch {}
  }
  return showGlobalPalette(windowId);
}

let guideCompletion;
async function openedPage(operation) {
  const value = await operation;
  guideCompletion ??= chrome.storage.local.get('triedPageSearch')
    .then(state => state.triedPageSearch || chrome.storage.local.set({ triedPageSearch: true }))
    .catch(error => { guideCompletion = undefined; report(error); });
  return value;
}

async function openDownloads(windowId) {
  if (await chrome.permissions.contains({ permissions: ['downloads'] })) {
    chrome.downloads.showDefaultFolder();
    return;
  }
  const url = chrome.runtime.getURL('downloads.html');
  const [existing] = await chrome.tabs.query({ url });
  if (existing) { await chrome.windows.update(existing.windowId, { focused: true }); return; }
  const source = Number.isInteger(windowId) && await chrome.windows.get(windowId).catch(() => null);
  const size = { width: 410, height: 212 };
  const position = source ? { left: Math.round(source.left + (source.width - size.width) / 2),
    top: Math.round(source.top + (source.height - size.height) / 2) } : {};
  await chrome.windows.create({ url, type: 'popup', focused: true, ...size, ...position });
}

installPageSearch(() => { searchViews.clear(); notifyViews(); });
setupOmnibox(searchPages, openSearchPage);
chrome.commands.onCommand.addListener((command, tab) => {
  if (tab?.incognito) return;
  if (command === 'open-download-folder') {
    void openDownloads(tab?.windowId).catch(report);
    return;
  }
  if (command === 'find-page-global') {
    void showGlobalPalette().catch(report);
    return;
  }
  if (command === 'find-page') {
    void (toolbarPort ? trySearch(tab?.windowId) : togglePalette(tab)).catch(report);
    return;
  }
  if (command !== 'previous-tab') return;
  const previous = async () => {
    const windowId = tab?.windowId ?? (await chrome.windows.getLastFocused({ windowTypes: ['normal'] })).id;
    await switchPreviousTab(windowId);
  };
  void previous().catch(report);
});

// Keep complete rankings in the worker. The panel only transfers rows it is about to display.
const searchViews = new Map();
function pageSlice(view, offset = 0, end = offset + 80) {
  const rows = view.rows.slice(offset, end);
  const addresses = resultAddresses(view.rows, rows);
  return { rows: rows.map(row => ({ ...row, displayAddress: addresses.get(row.key) })),
    total: view.rows.length, cursor: view.cursor };
}
function publishRows(rows, windowId) {
  if (rows.length <= 80) return { rows, total: rows.length };
  const cursor = crypto.randomUUID();
  const view = { cursor, rows, windowId };
  searchViews.set(cursor, view);
  while (searchViews.size > 4) searchViews.delete(searchViews.keys().next().value);
  return pageSlice(view);
}
// A result from an older keystroke will be discarded by the panel. Stop its
// history expansion and ranking too, without affecting another window or the omnibox.
const panelSearches = new Map();
async function popupAction(m, panelId = m.windowId) {
  if (m.type === 'search-first' || m.type === 'search-pages' || m.type === 'search-open-tabs' ||
      m.type === 'search-groups' || m.type === 'group-members') {
    panelSearches.get(panelId)?.abort();
  }
  if (m.type === 'window-choices') return windowChoices(m.url, m.windowId);
  if (m.type === 'bind-window') {
    await bindPageWindow(m.url, m.target, m.name);
    searchViews.clear();
    notifyViews();
    return true;
  }
  if (m.type === 'search-slice') {
    const view = searchViews.get(m.cursor);
    if (!view || view.windowId !== m.windowId || !Number.isSafeInteger(m.offset) || m.offset < 0) return null;
    if (m.restore) {
      const position = view.rows.findIndex(row => row.key === m.restore.key);
      const visible = Number.isSafeInteger(m.restore.visible) ? m.restore.visible : 0;
      return pageSlice(view, m.offset, Math.max(m.offset, position + 1, visible));
    }
    return pageSlice(view, m.offset);
  }
  if (m.type === 'try-search') return trySearch(m.windowId);
  if (m.type === 'open-downloads') return openDownloads(m.windowId);
  if (m.type === 'name-details') {
    const tab = await namingTarget(m);
    return nameDetails(tab.url, m.group);
  }
  if (m.type === 'migration-preview') return migrationPreview();
  if (m.type === 'forget-recent') {
    if (!m.all && !webOrigin(m.url)) throw Error('请选择要移除的页面。');
    await forgetRecent(m.all === true ? null : [m.url]);
    searchViews.clear();
    notifyViews();
    return true;
  }
  if (m.type === 'search-open-tabs') return searchOpenTabs(m.query, m.windowId, m.copiesOf);
  if (m.type === 'choose-open-tab') return openedPage(actOnOpenTab(m.choice, m.windowId));
  if (m.type === 'close-open-tab') return closePaletteTab(m, () => actOnOpenTab(m.choice, m.windowId, true));
  if (m.type === 'close-duplicate-tabs') {
    const res = await closeDuplicateTabs(m.windowId);
    searchViews.clear();
    notifyViews();
    return res;
  }
  if (m.type === 'group-choices') return groupChoicesForRow(m.row, m.windowId);
  if (m.type === 'move-to-group') {
    const res = await moveRowToGroup(m.choice, m.target, m.windowId);
    searchViews.clear();
    scheduleOrganize();
    notifyViews();
    return res;
  }
  if (m.type === 'search-groups') {
    const rows = await searchGroups(m.query, m.windowId);
    return m.withStatus ? { rows, archiveUnavailable: !companionStatus().searchIndex } : rows;
  }
  if (m.type === 'group-members') return groupMembers(m.groupKey, m.query, m.windowId);
  if (m.type === 'choose-group-page') return openedPage(chooseGroupPage(m.groupKey, m.choice, m.windowId));
  if (m.type === 'open-group') return openGroup(m.groupKey, m.windowId, { confirmed: m.confirmed === true });
  if (m.type === 'search-first' || m.type === 'search-pages') {
    const first = m.type === 'search-first';
    const request = new AbortController();
    panelSearches.set(panelId, request);
    try {
      const [rows, history] = await Promise.all([
        searchPages(m.query, m.windowId, Infinity, {
          palette: true, local: first || m.local === true, signal: request.signal,
        }),
        first && chrome.permissions.contains({ permissions: ['history'] }),
      ]);
      request.signal.throwIfAborted();
      const result = m.paged ? publishRows(rows, m.windowId) : { rows };
      if (first) return { ...result, more: history || companionStatus().installed };
      return m.paged ? result : rows;
    } finally {
      if (panelSearches.get(panelId) === request) panelSearches.delete(panelId);
    }
  }
  if (m.type === 'choose-page') return openedPage(openSearchPage(m.choice, m.windowId));
  if (m.type === 'read-window') {
    connectCompanion();
    return readWindow(m.windowId);
  }
  if (m.type === 'activate') {
    const tab = await chrome.tabs.get(m.id);
    if (tab.windowId !== m.windowId) throw new Error('这个页面已移到另一个窗口。');
    await chrome.tabs.update(m.id, { active: true });
    return true;
  }
  return serialize(async () => {
    if (m.type === 'save-name' || m.type === 'migrate-name') {
      const target = m.type === 'save-name' ? await namingTarget(m) : null;
      const url = target?.url || m.url;
      if (m.type === 'migrate-name' && !m.choice?.expectedAlias) throw Error('未找到待迁移的别名。');
      if (target?.id != null) {
        const raw = await toTop(target.id, { type: 'original-title', url });
        if (raw) await rememberOriginal(url, raw);
      }
      await savePageName(url, m.choice);
      void refreshTitles(t => archiveKey(t.url) === archiveKey(url)).catch(report);
    } else if (m.type === 'set-alias') {
      const tab = await namingTarget(m);
      const key = pageKey(tab.url);
      if (!key) throw new Error('这个临时地址无法保存别名。');
      const { aliases } = await chrome.storage.local.get({ aliases: {} });
      const alias = String(m.alias || '').trim();
      if (alias) {
        const raw = tab.id != null && await toTop(tab.id, { type: 'original-title', url: tab.url });
        if (raw) await rememberOriginal(tab.url, raw);
        aliases[key] = alias;
      }
      else delete aliases[key];
      await chrome.storage.local.set({ aliases });
      void refreshTitles((t) => pageKey(t.url) === pageKey(tab.url)).catch(report);
    } else if (m.type === 'site-rule') {
      const tab = await editingTab(m);
      const origin = webOrigin(tab.url);
      if (!origin) throw new Error('这个地址不支持网站归组。');
      const { sites } = await chrome.storage.local.get({ sites: {} });
      if (m.enable) {
        const g = await chrome.tabGroups.get(tab.groupId).catch(() => null);
        if (tab.groupId !== m.groupId || !g?.title?.trim() || g.shared)
          throw new Error('请先在左栏将此页放入一个已命名的个人分组。');
        sites[origin] = g.title.trim();
      } else delete sites[origin];
      await chrome.storage.local.set({ sites });
      scheduleOrganize();
    } else if (m.type === 'shortcut-bypass') {
      const origin = webOrigin(m.origin);
      if (!origin) throw new Error('这个地址不支持单独配置页内快捷键。');
      const { shortcutBypassSites } = await chrome.storage.local.get({ shortcutBypassSites: {} });
      if (m.bypass) shortcutBypassSites[origin] = true;
      else delete shortcutBypassSites[origin];
      await chrome.storage.local.set({ shortcutBypassSites: capMapObject(shortcutBypassSites, 500) });
    } else if (
      m.type === 'setting' &&
      Object.hasOwn(DEFAULTS, m.name) &&
      typeof m.value === 'boolean'
    ) {
      await chrome.storage.local.set({ [m.name]: m.value });
      if (m.name === 'nativeNames') void refreshTitles().catch(report);
      if (m.name === 'automatic') scheduleOrganize();
    } else throw new Error('未知操作。');
    notifyViews();
    return true;
  });
}

setupNativePanel(message => {
  if (!popupActions.has(message.type)) throw Error('无效的面板操作');
  return popupAction(message);
});

setupCompanion({
  changed: () => {
    scheduleOrganize(25);
    void refreshTitles((t) => t.groupId === NONE).catch(report);
  },
});

async function nameForDocument(message, sender) {
  if (
    sender.frameId !== 0 ||
    !webOrigin(message.url) ||
    webOrigin(message.url) !== webOrigin(sender.url)
  )
    return '';
  const state = await readState();
  if (!state.nativeNames) return '';
  const raw = String(message.title ?? '');
  const url = message.url;
  const g =
    sender.tab.groupId !== NONE
      ? await chrome.tabGroups.get(sender.tab.groupId).catch(() => null)
      : null;
  if (!g) {
    const [archive, skipped] = await Promise.all([
      archiveState([url]),
      chrome.storage.session.get('skip.' + sender.tab.id),
    ]);
    Object.assign(state, archive, { skipped });
  }
  const tab = { ...sender.tab, url, title: raw };
  const marks = await bookmarks();
  const row = archiveKey(sender.tab.url) === archiveKey(url)
    ? describeObservedTab(tab, g, state, marks)
    : describeTab(tab, g, state, marks);
  const preferred = row.alias || row.bookmark;
  if (preferred && raw.trim() && raw !== preferred && raw !== closedGroupTitle(preferred, row.savedHome) &&
      archiveKey(sender.tab.url) === archiveKey(url)) {
    void serialize(() => rememberOriginal(url, raw)).catch(report);
  }
  if (row.savedHome && (preferred || raw)) return closedGroupTitle(preferred || raw, row.savedHome);
  return preferred;
}

chrome.runtime.onMessage.addListener((m, sender, respond) => {
  if (sender.id !== chrome.runtime.id || !m) return;
  let task;
  const popupMessage = popupActions.has(m.type);
  if (sender.url === popupURL && !(sender.frameId > 0) && popupMessage) {
    task = popupAction(m, sender.documentId);
  } else if (sender.url?.startsWith(popupURL + '?mode=') &&
             (popupMessage || m.type === 'palette-context' || m.type === 'palette-dismiss')) {
    task = paletteOwner(m, sender).then(owner => {
      if (!owner) throw new Error('搜索窗口已关闭。');
      if (m.type === 'palette-context' && !owner.resume) prepareFirstPage();
      if (m.type === 'palette-dismiss') panelSearches.get(sender.documentId)?.abort();
      if (!popupMessage) return owner;
      return popupAction({ ...m, windowId: owner.windowId }, sender.documentId);
    });
  } else if (sender.tab && m.type === 'palette-dismiss') {
    task = dismissFromHost(m, sender);
  } else if (sender.tab && m.type === 'restore-interaction') {
    sawUse(sender.tab.id);
    return;
  } else if (sender.tab && m.type === 'document-name') task = nameForDocument(m, sender);
  else return;
  task.then(
    (value) => respond({ ok: true, value }),
    (e) => respond({ ok: false, error: e.message }),
  );
  return true;
});

chrome.runtime.onInstalled.addListener(async () => {
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  scheduleOrganize();
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
  connectCompanion();
  const files = ['content.js', 'palette-host.js'];
  // Attach names and the launcher to documents that were open before installation.
  await Promise.allSettled(
    tabs
      .filter((t) => !t.discarded)
      .map((t) => chrome.scripting.executeScript({ target: { tabId: t.id }, files })),
  );
});
chrome.runtime.onStartup.addListener(() => scheduleOrganize(350));

chrome.tabs.onCreated.addListener((t) => {
  sawTab(t);
  if (t.openerTabId != null) firstPages.add(t.id);
  scheduleOrganize();
  notifyViews();
});
chrome.tabs.onUpdated.addListener((id, change, tab) => {
  if (change.url) sawNavigation(id, change.url);
  if ('groupId' in change) {
    sawMembership(id, change.groupId);
    trackUngroup(id, change.groupId, tab.url);
  }
  if ('groupId' in change || change.url) void toTop(id, { type: 'refresh-title' });
  if ('groupId' in change || change.url || 'pinned' in change || change.status === 'complete')
    scheduleOrganize();
  if (change.title || change.url || 'groupId' in change || 'pinned' in change || 'audible' in change) notifyViews();
});
chrome.tabs.onRemoved.addListener((id) => {
  forgetTab(id);
  firstPages.delete(id);
  pausedTabs.delete(id);

  void serialize(() => chrome.storage.session.remove('skip.' + id)).catch(report);
  scheduleOrganize();
  notifyViews();
});
chrome.tabs.onActivated.addListener(notifyViews);
chrome.windows.onFocusChanged.addListener((id) => {
  if (id !== chrome.windows.WINDOW_ID_NONE) {
    connectCompanion();
    refreshArchive();
  }
});
// Chrome flushes native UUID bindings to its session file shortly after opening a group.
let firstArchiveRead, settledArchiveRead, lateArchiveRead;
const groupMeta = new Map();
const groupSignature = (g) => `${g.windowId}\0${g.title || ''}\0${g.color || ''}\0${!!g.shared}`;
function nativeGroupsChanged() {
  clearTimeout(firstArchiveRead);
  clearTimeout(settledArchiveRead);
  clearTimeout(lateArchiveRead);
  firstArchiveRead = setTimeout(() => refreshArchive(true), 300);
  settledArchiveRead = setTimeout(() => refreshArchive(true), 3300);
  lateArchiveRead = setTimeout(() => refreshArchive(true), 7000);
}
chrome.tabGroups.onCreated.addListener((g) => {
  groupMeta.set(g.id, groupSignature(g));
  sawGroup(g);
  nativeGroupsChanged();
  scheduleOrganize();
  notifyViews();
});
chrome.tabGroups.onRemoved.addListener((g) => {
  groupMeta.delete(g.id);
  forgetGroup(g.id);
  nativeGroupsChanged();
  scheduleOrganize();
  notifyViews();
});
chrome.tabGroups.onUpdated.addListener((g) => {
  const sig = groupSignature(g);
  const prev = groupMeta.get(g.id);
  groupMeta.set(g.id, sig);
  if (prev === sig) {
    // Pure collapse/expand toggles should not rescan LevelDB or re-run tab grouping.
    notifyViews();
    return;
  }
  nativeGroupsChanged();
  scheduleOrganize();
  notifyViews();
});
for (const event of [
  chrome.tabs.onMoved,
  chrome.tabs.onAttached,
  chrome.tabs.onDetached,
  chrome.tabs.onReplaced,
  chrome.tabGroups.onMoved,
]) {
  event.addListener(() => {
    scheduleOrganize();
    notifyViews();
  });
}
let bookmarkTimer;
for (const event of [
  chrome.bookmarks.onCreated,
  chrome.bookmarks.onChanged,
  chrome.bookmarks.onRemoved,
  chrome.bookmarks.onMoved,
  chrome.bookmarks.onImportEnded,
]) {
  event.addListener(() => {
    bookmarkIndex = undefined;
    scheduleOrganize();
    notifyViews();
    clearTimeout(bookmarkTimer);
    bookmarkTimer = setTimeout(() => {
      void refreshTitles().catch(report);
    }, 100);
  });
}
