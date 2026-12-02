import assert from 'node:assert/strict';
import test from 'node:test';

test('the centered search frame is bound to its source tab, token and document across worker wakes', async () => {
  const origin = 'chrome-extension://fixture/';
  const initial = { token: 'issued-by-worker', mode: 'palette', tabId: 31, windowId: 9 };
  const session = { activeSearchPalette: initial };
  const event = { addListener() {} };
  const originalChrome = globalThis.chrome;
  globalThis.chrome = {
    runtime: { getURL: file => origin + file, onConnect: event },
    storage: { session: {
      get: async () => ({ ...session }),
      set: async next => Object.assign(session, next),
      remove: async key => { delete session[key]; },
    } },
    windows: { onRemoved: event },
    tabs: { onRemoved: event, onActivated: event },
  };
  try {
    const { paletteOwner, dismissFromHost } = await import('../palette.mjs');
    const handshake = { type: 'palette-context', paletteToken: initial.token };
    const sender = {
      url: origin + 'popup.html?mode=palette#' + initial.token,
      tab: { id: 31, windowId: 9 }, documentId: 'granted-frame', frameId: 3,
    };
    assert.equal(await paletteOwner({ ...handshake, paletteToken: 'other' }, sender), null);
    assert.equal(await paletteOwner(handshake, { ...sender, tab: { id: 30, windowId: 9 } }), null);
    assert.equal(await paletteOwner(handshake, { ...sender, frameId: 0 }), null);
    assert.equal(await paletteOwner({ ...handshake, type: 'search-groups' }, sender), null);
    assert.deepEqual(await paletteOwner(handshake, sender), { windowId: 9 });
    assert.equal(await paletteOwner(handshake, { ...sender, documentId: 'other-frame' }), null);
    const dismiss = { ...handshake, type: 'palette-dismiss' };
    await dismissFromHost(dismiss, { frameId: 0, tab: { id: 32, windowId: 9 } });
    assert.deepEqual(await paletteOwner({ ...handshake, type: 'search-groups' }, sender), { windowId: 9 });
    await dismissFromHost(dismiss, { frameId: 0, tab: sender.tab });
    assert.equal(await paletteOwner(handshake, sender), null);
    assert.equal(session.activeSearchPalette, undefined);
  } finally {
    if (originalChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = originalChrome;
  }
});

test('one foreground document may prepare, but only the actual shortcut grants access', async () => {
  const origin = 'chrome-extension://fixture/';
  const original = globalThis.chrome;
  let connect, activated, issued;
  const event = { addListener() {} };
  const tab = { id: 7, windowId: 2, url: 'https://example.test', active: true };
  globalThis.chrome = {
    runtime: { id: 'fixture', getURL: path => origin + path, onConnect: { addListener(fn) { connect = fn; } } },
    storage: { session: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
    windows: { get: async () => ({ id: 2, type: 'normal' }), onRemoved: event },
    tabs: { onRemoved: event, onActivated: { addListener(fn) { activated = fn; } },
      sendMessage: async (_id, message) => { issued = message.token; return { visible: true }; } },
  };
  const port = target => ({
    name: 'palette-standby', sender: { id: 'fixture', frameId: 0, url: target.url, tab: target },
    onDisconnect: event, postMessage(message) { this.token = message.prepare; },
    disconnect() { this.disconnected = true; },
  });
  try {
    const { togglePalette, paletteOwner } = await import('../palette.mjs?standby-test');
    const background = port({ ...tab, active: false });
    connect(background);
    assert.equal(background.disconnected, true);
    const first = port({ ...tab, id: 6 });
    connect(first);
    activated({ windowId: 2, tabId: 7 });
    assert.equal(first.disconnected, true);
    const second = port(tab);
    connect(second);
    const frameSender = { url: origin + 'popup.html?mode=palette#' + second.token, tab, documentId: 'shell', frameId: 4 };
    const context = { type: 'palette-context', paletteToken: second.token };
    assert.equal(await paletteOwner(context, frameSender), null);
    await togglePalette(tab);
    assert.equal(issued, second.token);
    assert.deepEqual(await paletteOwner(context, frameSender), { windowId: 2 });
    await paletteOwner({ ...context, type: 'palette-dismiss' }, frameSender);
    assert.equal(await paletteOwner(context, frameSender), null);
  } finally { globalThis.chrome = original; }
});

test('site-specific shortcut bypass forwards find-page to the page while keeping global shortcut active', async () => {
  const origin = 'chrome-extension://fixture/';
  const original = globalThis.chrome;
  const event = { addListener() {} };
  const sent = [];
  const tab = { id: 12, windowId: 4, url: 'https://feishu.example/docs/1', active: true };
  globalThis.chrome = {
    runtime: {
      id: 'fixture',
      getURL: path => origin + path,
      getPlatformInfo: async () => ({ os: 'mac' }),
      onConnect: event,
    },
    storage: {
      local: { get: async () => ({ shortcutBypassSites: { 'https://feishu.example': true } }) },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      onChanged: event,
    },
    windows: {
      get: async () => ({ id: 4, type: 'normal' }),
      update: async () => {},
      onRemoved: event,
    },
    tabs: {
      get: async () => tab,
      query: async () => [tab],
      onRemoved: event,
      onActivated: event,
      sendMessage: async (_id, message) => {
        sent.push(message.type);
        return message.type === 'forward-find-shortcut' ? { forwarded: true } : { visible: true };
      },
    },
  };
  try {
    const { togglePalette, showGlobalPalette } = await import('../palette.mjs?bypass-test');
    await togglePalette(tab);
    assert.deepEqual(sent, ['forward-find-shortcut']);
    await showGlobalPalette(4);
    assert.deepEqual(sent, ['forward-find-shortcut', 'toggle-palette']);
  } finally {
    globalThis.chrome = original;
  }
});
