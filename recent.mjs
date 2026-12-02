import { archiveKey, pageKey } from './identity.mjs';

// Per-page visits survive restart. Per-tab pointers only live for a Chrome session.
export const RECENT_LIFETIME = 90 * 86400000;
const limit = 300, forgottenLimit = 500;
const pages = new Map(), forgotten = new Map(), tabKeys = new Map();
let loading, cutoff = 0, lastStamp = 0, tail = Promise.resolve(), timer;
const tabKey = id => 'recentPage.' + id;

export function monotonicNow() {
  const now = Date.now();
  lastStamp = now > lastStamp ? now : lastStamp + 1;
  return lastStamp;
}

export async function recentPages() {
  loading ??= chrome.storage.local.get({ searchRecent: [], recentClearedAt: 0, recentForgotten: {} }).then(state => {
    const minAt = Date.now() - RECENT_LIFETIME;
    cutoff = state.recentClearedAt || 0;
    if (state.recentForgotten && typeof state.recentForgotten === 'object' && !Array.isArray(state.recentForgotten)) {
      for (const [key, at] of Object.entries(state.recentForgotten)) {
        if (key && Number.isFinite(at) && at > cutoff && at >= minAt) forgotten.set(key, at);
      }
      pruneForgotten(minAt);
    }
    for (const row of Array.isArray(state.searchRecent) ? state.searchRecent : []) {
      if (!safeUrl(row?.url) || !(row.lastAccessed >= minAt)) continue;
      const key = identity(row.url);
      if (key && row.lastAccessed > cutoff && row.lastAccessed > (forgotten.get(key) || 0))
        pages.set(key, row);
    }
    return pages;
  }).catch(error => { loading = undefined; throw error; });
  return loading;
}

const identity = url => archiveKey(url) || pageKey(url);
function safeUrl(url) {
  if (typeof url !== 'string' || url.length > 4096 || !/^https?:\/\//i.test(url)) return false;
  try { const parsed = new URL(url); return !!parsed.hostname && !parsed.username && !parsed.password; }
  catch { return false; }
}
function pruneForgotten(minAt) {
  const kept = [...forgotten.entries()]
    .filter(([, at]) => at > cutoff && at >= minAt)
    .sort((a, b) => b[1] - a[1])
    .slice(0, forgottenLimit);
  forgotten.clear();
  for (const [key, at] of kept) forgotten.set(key, at);
  return Object.fromEntries(kept);
}
function enqueue(work) {
  const result = tail.then(work);
  tail = result.catch(error => console.warn('页序 · 最近记录', error.message));
  return result;
}
async function persist() {
  clearTimeout(timer);
  if (!globalThis.chrome?.storage?.local) return;
  const minAt = Date.now() - RECENT_LIFETIME;
  const rows = [...pages.entries()].sort((a,b) => b[1].lastAccessed - a[1].lastAccessed);
  for (const [i,[key,row]] of rows.entries()) {
    if (i >= limit || row.lastAccessed < minAt) pages.delete(key);
  }
  await chrome.storage.local.set({
    searchRecent: [...pages.values()],
    recentClearedAt: cutoff,
    recentForgotten: pruneForgotten(minAt),
  });
}
function scheduleWrite() {
  clearTimeout(timer);
  timer = setTimeout(() => { void enqueue(persist).catch(() => {}); }, 300);
  timer.unref?.();
}

export function rememberPage(tab, at, normal, changed) {
  if (tab.incognito || !Number.isInteger(tab.id)) return Promise.resolve();
  const url = tab.pendingUrl || tab.url, key = safeUrl(url) ? identity(url) : '';
  return enqueue(async () => {
    await recentPages();
    if (!(await normal()).has(tab.windowId)) return;
    if (tabKeys.get(tab.id) !== key) {
      tabKeys.set(tab.id, key);
      if (key) await chrome.storage.session.set({ [tabKey(tab.id)]: key });
      else await chrome.storage.session.remove(tabKey(tab.id));
    }
    const forgottenAt = forgotten.get(key) || 0;
    if (!key || !at || at <= cutoff || at <= forgottenAt) return;
    if (forgottenAt) forgotten.delete(key);
    const old = pages.get(key);
    const lastAccessed = Math.max(old?.lastAccessed || 0, at);
    const title = (tab.pendingUrl && tab.pendingUrl !== tab.url ? '' : tab.title)?.slice(0,512) || old?.title || '';
    const reopened = old?.closedAt && at > old.closedAt;
    if (!forgottenAt && !reopened && old?.title === title && old.url === url && old.lastAccessed === lastAccessed) return;
    const row = { ...old, url, title, lastAccessed };
    if (reopened) delete row.closedAt;
    pages.set(key, row);
    changed();
    scheduleWrite();
  });
}

export function recordClosure(id, changed) {
  return enqueue(async () => {
    await recentPages();
    const field = tabKey(id);
    const key = tabKeys.get(id) ?? (await chrome.storage.session.get(field))[field];
    tabKeys.delete(id);
    await chrome.storage.session.remove(field);
    const row = pages.get(key);
    if (row) {
      row.closedAt = Date.now();
      changed();
      await persist();
    }
  });
}

export function forgetRecentPages(urls, changed) {
  return enqueue(async () => {
    await recentPages();
    if (urls) {
      const stamp = Date.now();
      for (const url of urls) {
        const key = typeof url === 'string' ? identity(url) : '';
        if (key) {
          pages.delete(key);
          forgotten.set(key, stamp);
        }
      }
    } else {
      cutoff = Date.now();
      pages.clear();
      forgotten.clear();
    }
    changed();
    await persist();
  });
}
