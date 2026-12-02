import { openNativePanel, dismissNativePanel, focusNativePanel } from './panel.mjs';
// One launcher per profile. Keep its owner through service-worker suspension and window changes.
const page = chrome.runtime.getURL('popup.html');
const sessionKey = 'activeSearchPalette';
let grant;
const ready = chrome.storage.session.get(sessionKey).then(state => { grant = state[sessionKey]; });
let writes = ready;
let toggles = Promise.resolve();
let closingHost;
let standby;
let bypassedOrigins = new Set();
let bypassReady;
function loadBypassSites() {
  if (!chrome.storage?.local) return Promise.resolve(bypassedOrigins);
  bypassReady ??= chrome.storage.local.get({ shortcutBypassSites: {} }).then(state => {
    bypassedOrigins = new Set(Object.keys(state.shortcutBypassSites || {}).filter(k => state.shortcutBypassSites[k]));
    return bypassedOrigins;
  }).catch(() => bypassedOrigins);
  return bypassReady;
}
void loadBypassSites();
chrome.storage?.onChanged?.addListener((changes, area) => {
  if (area === 'local' && 'shortcutBypassSites' in changes) {
    const next = changes.shortcutBypassSites.newValue || {};
    bypassedOrigins = new Set(Object.keys(next).filter(k => next[k]));
    bypassReady = Promise.resolve(bypassedOrigins);
    if (standby?.origin && bypassedOrigins.has(standby.origin)) {
      standby.port.disconnect();
      standby = undefined;
    }
  }
});
function originOf(raw) {
  try {
    const u = new URL(raw);
    return (u.protocol === 'http:' || u.protocol === 'https:') ? u.origin : '';
  } catch { return ''; }
}
chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'palette-standby') return;
  const sender = port.sender;
  if (sender?.id !== chrome.runtime.id || sender.frameId !== 0 || !sender.tab?.active ||
      sender.tab.incognito || !/^https?:\/\//i.test(sender.url)) return port.disconnect();
  const origin = originOf(sender.url);
  if (origin && bypassedOrigins.has(origin)) return port.disconnect();
  standby?.port.disconnect();
  const entry = { port, tabId: sender.tab.id, windowId: sender.tab.windowId, origin, token: crypto.randomUUID() };
  standby = entry;
  port.onDisconnect.addListener(() => { if (standby === entry) standby = undefined; });
  port.postMessage({ prepare: entry.token });
});

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  if (standby?.windowId === windowId && standby.tabId !== tabId) {
    standby.port.disconnect();
    standby = undefined;
  }
});

function save(next) {
  grant = next;
  writes = writes.catch(() => {}).then(() => next
    ? chrome.storage.session.set({ [sessionKey]: next })
    : chrome.storage.session.remove(sessionKey));
  return writes;
}

function sendToHost(tabId, type, token) {
  return chrome.tabs.sendMessage(tabId, { type, token }, { frameId: 0 });
}

function pageUrl(mode, token) {
  return page + '?mode=' + mode + '#' + token;
}

async function retire(previous) {
  if (!previous || grant?.token !== previous.token) return;
  await save(null);
  if (previous.mode === 'palette') {
    await sendToHost(previous.tabId, 'dismiss-palette', previous.token).catch(() => {});
  } else if (previous.popupId != null) {
    await chrome.windows.remove(previous.popupId).catch(() => {});
  }
}

async function openDetached(tab, window, token, resume) {
  const width = Math.min(768, window.width);
  const height = Math.min(504, window.height);
  const bounds = {
    width, height,
    left: window.left + Math.round((window.width - width) / 2),
    top: window.top + Math.round((window.height - height) / 2),
  };
  const next = { token, tabId: tab.id, windowId: tab.windowId, mode: 'window', ...(resume && { resume }) };
  await save(next);
  try {
    const popup = await chrome.windows.create({
      ...bounds, type: 'popup', focused: true, url: pageUrl('window', token),
    });
    if (grant?.token === token) await save({ ...grant, popupId: popup.id });
    else await chrome.windows.remove(popup.id).catch(() => {});
  } catch (e) {
    if (grant?.token === token) await save(null);
    throw e;
  }
}

async function toggle(tab, resume, sourceWindow, honorSiteBypass = false) {
  await ready;
  if (tab?.incognito || dismissNativePanel()) return;
  if (!tab) {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    tab = active;
  }
  if (!tab || tab.incognito) return;
  if (grant?.mode === 'window' && tab.url === pageUrl('window', grant.token)) {
    await retire(grant);
    return;
  }
  const win = sourceWindow ?? await chrome.windows.get(tab.windowId);
  if (win.type !== 'normal') return;
  if (grant?.mode === 'palette' && grant.tabId === tab.id) {
    // Only consume the shortcut as a dismissal if that same UI still exists.
    const previous = grant;
    const result = await sendToHost(tab.id, 'dismiss-palette', previous.token).catch(() => null);
    if (grant?.token === previous.token) await save(null);
    if (result?.dismissed) return;
  } else if (grant) {
    await retire(grant);
  }
  if (honorSiteBypass && /^https?:\/\//i.test(tab.url)) {
    const bypassed = await loadBypassSites();
    const origin = originOf(tab.url);
    if (origin && bypassed.has(origin)) {
      const mac = (await chrome.runtime.getPlatformInfo?.().catch(() => null))?.os === 'mac';
      const msg = { type: 'forward-find-shortcut', mac };
      let forwarded = await chrome.tabs.sendMessage(tab.id, msg, { frameId: 0 }).catch(() => null);
      if (!forwarded && chrome.scripting?.executeScript) {
        await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] }, files: ['palette-host.js'], injectImmediately: true }).catch(() => {});
        await chrome.tabs.sendMessage(tab.id, msg, { frameId: 0 }).catch(() => null);
      }
      return;
    }
  }
  const prepared = standby && standby.tabId === tab.id && standby.windowId === tab.windowId ? standby : null;
  if (prepared) standby = undefined;
  const token = prepared?.token ?? crypto.randomUUID();
  if (/^https?:\/\//i.test(tab.url)) {
    try {
      const target = { tabId: tab.id, frameIds: [0] };
      // The frame handshake persists the grant together with its document ID.
      // A shell that never opened needs no entry in session storage.
      grant = { token, tabId: tab.id, windowId: tab.windowId, mode: 'palette', ...(resume && { resume }) };
      let shown = await sendToHost(tab.id, 'toggle-palette', token).catch(() => null);
      if (!shown) {
        // A tab that predates installation or an extension reload has no current host.
        await chrome.scripting.executeScript({ target, files: ['palette-host.js'], injectImmediately: true });
        shown = await sendToHost(tab.id, 'toggle-palette', token);
      }
      if (shown?.visible) return;
      if (grant?.token === token) await save(null);
      if (shown?.visible === false && !shown.fallback) return;
    } catch {
      if (grant?.token === token) await save(null);
    }
  }
  // Navigation, site policies and Chrome's internal tabs can make the document unavailable.
  const current = await chrome.tabs.get(tab.id).catch(() => null);
  if (!current?.active || current.windowId !== win.id) return;
  if (!await openNativePanel(win, resume)) {
    const source = await chrome.tabs.get(tab.id).catch(() => null);
    if (source?.active && source.windowId === win.id) await openDetached(tab, win, token, resume);
  }
}

function queueToggle(run) {
  const job = toggles.then(run);
  toggles = job.catch(() => {});
  return job;
}

async function focusWindow(win) {
  if (win.state === 'minimized') await chrome.windows.update(win.id, { state: 'normal' });
  await chrome.windows.update(win.id, { focused: true });
}

export function showGlobalPalette(sourceWindowId) {
  return queueToggle(async () => {
    await ready;
    if (focusNativePanel()) return;
    if (grant?.mode === 'window' && grant.popupId != null) {
      const popup = await chrome.windows.get(grant.popupId).catch(() => null);
      if (popup) return focusWindow(popup);
    }
    let win = await (sourceWindowId == null ? chrome.windows.getLastFocused({ windowTypes: ['normal'] }) : chrome.windows.get(sourceWindowId)).catch(() => null);
    if (!win || win.incognito || win.type !== 'normal') {
      win = (await chrome.windows.getAll({ windowTypes: ['normal'] })).find(item => !item.incognito)
        ?? await chrome.windows.create({ type: 'normal', incognito: false });
    }
    const [, [tab]] = await Promise.all([
      focusWindow(win), chrome.tabs.query({ active: true, windowId: win.id }),
    ]);
    if (!tab) return;
    if (grant?.mode === 'palette' && grant.tabId === tab.id) {
      const result = await sendToHost(tab.id, 'focus-palette', grant.token).catch(() => null);
      if (result?.focused) return;
    }
    await toggle(tab, undefined, win);
  });
}

export function togglePalette(tab) {
  return queueToggle(() => toggle(tab, undefined, undefined, true));
}

// A content palette disappears with its host tab. Continue on Chrome's chosen neighbor.
// A detached palette can keep the same document and just adopt the new active tab.
export async function closePaletteTab(message, remove) {
  await ready;
  const source = grant;
  if (!source || source.token !== message.paletteToken || source.tabId !== message.choice?.tabId)
    return remove();
  if (closingHost?.token === source.token) throw Error('正在关闭这张标签页。');
  closingHost = source;
  try {
    await remove();
    if (grant?.token !== source.token) return;
    const [next] = await chrome.tabs.query({ windowId: source.windowId, active: true }).catch(() => []);
    if (grant?.token !== source.token) return;
    if (!next) return await retire(source);
    if (source.mode === 'window') return await save({ ...grant, tabId: next.id });
    await save(null);
    await queueToggle(async () => {
      const active = await chrome.tabs.get(next.id).catch(() => null);
      if (!grant && active?.active && active.windowId === source.windowId)
        await toggle(active, message.resume);
    });
  } finally {
    if (closingHost === source) closingHost = undefined;
  }
}

export async function paletteOwner(message, sender) {
  await ready;
  if (!grant || message.paletteToken !== grant.token ||
      sender.url !== pageUrl(grant.mode, grant.token) || sender.tab?.incognito) return null;
  if (grant.mode === 'palette') {
    if (!(sender.frameId > 0) || sender.tab?.id !== grant.tabId ||
        sender.tab.windowId !== grant.windowId) return null;
  } else if (sender.frameId !== 0 || !sender.tab ||
             (grant.popupId != null && sender.tab.windowId !== grant.popupId)) return null;
  if (grant.documentId && sender.documentId !== grant.documentId) return null;
  if (!grant.documentId) {
    if (message.type !== 'palette-context') return null;
    if (grant.mode === 'window') {
      const popup = await chrome.windows.get(sender.tab.windowId);
      if (popup.type !== 'popup' || message.paletteToken !== grant?.token) return null;
    }
    await save({ ...grant, documentId: sender.documentId,
      ...(grant.mode === 'window' ? { popupId: sender.tab.windowId } : {}) });
  }
  if (message.paletteToken !== grant?.token) return null;
  const owner = { windowId: grant.windowId };
  if (message.type === 'palette-context' && grant.resume) owner.resume = grant.resume;
  if (message.type === 'palette-dismiss') await save(null);
  return owner;
}

export async function dismissFromHost(message, sender) {
  await ready;
  if (closingHost && closingHost.token === message.paletteToken) return;
  if (grant?.mode === 'palette' && sender.frameId === 0 && sender.tab?.id === grant.tabId &&
      sender.tab.windowId === grant.windowId && message.paletteToken === grant.token) {
    await save(null);
  }
}

chrome.windows.onRemoved.addListener(async id => {
  dismissNativePanel(id);
  await ready;
  if (grant?.popupId === id) await save(null);
  else if (grant?.windowId === id) await retire(grant);
});
chrome.tabs.onRemoved.addListener(async id => {
  await ready;
  if (closingHost?.tabId === id && closingHost.token === grant?.token) return;
  if (grant?.tabId === id) await retire(grant);
});
