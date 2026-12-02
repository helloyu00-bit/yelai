import assert from 'node:assert/strict';
import test from 'node:test';
import { openNativePanel, setupNativePanel, dismissNativePanel, focusNativePanel } from '../panel.mjs';

test('a native palette sends actions only to its originating window and falls back if the host is absent', async () => {
  let onMessage, onDisconnect;
  const sent = [];
  const port = {
    onMessage: {addListener(fn) { onMessage = fn; }},
    onDisconnect: {addListener(fn) { onDisconnect = fn; }},
    postMessage(message) { sent.push(message); },
    disconnect() {},
  };
  const original = globalThis.chrome;
  globalThis.chrome = {runtime: {
    getPlatformInfo: async () => ({os:'mac'}),
    connectNative(name) { assert.equal(name, 'com.yexu.panel'); return port; },
  }};
  const preferences = {};
  globalThis.chrome.storage = {local: {
    set: async values => Object.assign(preferences, values),
    get: async () => ({...preferences}),
  }};
  const win = {id:9,left:100,top:50,width:1000,height:800};
  try {
    setupNativePanel(async message => message.windowId);
    const launched = openNativePanel(win);
    await new Promise(resolve => setImmediate(resolve));
    await onMessage({op:'ready'});
    assert.equal(await launched, true);
    await onMessage({op:'request',id:5,request:{method:'popup',data:{type:'search-groups',windowId:99}}});
    assert.deepEqual(sent.at(-1), {op:'reply',id:5,value:{ok:true,value:9}});
    await onMessage({op:'request',id:6,request:{method:'setPreference',data:{paletteTheme:'yellow'}}});
    assert.deepEqual(sent.at(-1), {op:'reply',id:6,value:true});
    await onMessage({op:'request',id:7,request:{method:'preferences'}});
    assert.deepEqual(sent.at(-1).value, {paletteTheme:'yellow'});
    assert.equal(dismissNativePanel(99), false);
    assert.equal(dismissNativePanel(win.id), true);
    const missing = openNativePanel(win);
    await new Promise(resolve => setImmediate(resolve));
    onDisconnect();
    assert.equal(await missing, false);
  } finally {
    globalThis.chrome = original;
  }
});

test('reusable warm panel stays connected across dismiss and hidden events', async () => {
  let onMessage, onDisconnect;
  let connectCount = 0;
  let disconnectCount = 0;
  const sent = [];
  const port = {
    onMessage: {addListener(fn) { onMessage = fn; }},
    onDisconnect: {addListener(fn) { onDisconnect = fn; }},
    postMessage(message) { sent.push(message); },
    disconnect() { disconnectCount++; },
  };
  const original = globalThis.chrome;
  globalThis.chrome = {
    runtime: {
      getPlatformInfo: async () => ({os:'mac'}),
      connectNative(name) {
        assert.equal(name, 'com.yexu.panel');
        connectCount++;
        return port;
      },
    },
  };
  const win1 = {id:11,left:80,top:40,width:1200,height:900};
  const win2 = {id:22,left:200,top:120,width:900,height:700};
  try {
    setupNativePanel(async message => message.windowId);

    // First launch connects and marks port reusable on ready
    const first = openNativePanel(win1, 'resume-1');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(connectCount, 1);
    assert.deepEqual(sent.at(-1), {op:'show',version:1,left:80,top:40,width:1200,height:900});
    await onMessage({op:'ready',reusable:true});
    assert.equal(await first, true);

    await onMessage({op:'request',id:1,request:{method:'owner'}});
    assert.deepEqual(sent.at(-1), {op:'reply',id:1,value:{id:11,resume:'resume-1'}});

    // Dismiss hides instead of disconnecting
    assert.equal(dismissNativePanel(win1.id), true);
    assert.equal(disconnectCount, 0);
    assert.deepEqual(sent.at(-1), {op:'hide'});
    assert.equal(focusNativePanel(), false);

    // Second launch reuses the same native port without reconnecting
    const second = openNativePanel(win2, 'resume-2');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(connectCount, 1);
    assert.deepEqual(sent.at(-1), {op:'show',version:1,left:200,top:120,width:900,height:700});
    await onMessage({op:'ready',reusable:true});
    assert.equal(await second, true);

    await onMessage({op:'request',id:2,request:{method:'owner'}});
    assert.deepEqual(sent.at(-1), {op:'reply',id:2,value:{id:22,resume:'resume-2'}});

    // Native hidden event clears current session while keeping warm port alive
    await onMessage({op:'hidden'});
    assert.equal(dismissNativePanel(), false);
    assert.equal(disconnectCount, 0);

    // Third launch still reuses warm port
    const third = openNativePanel(win1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(connectCount, 1);
    await onMessage({op:'ready',reusable:true});
    assert.equal(await third, true);

    // After idle exit disconnect, next launch reconnects cleanly
    await onMessage({op:'hidden'});
    onDisconnect();
    const fourth = openNativePanel(win2);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(connectCount, 2);
    await onMessage({op:'ready',reusable:true});
    assert.equal(await fourth, true);
  } finally {
    globalThis.chrome = original;
  }
});

test('icon requests use chunked base64 encoding and an LRU cache', async () => {
  let onMessage;
  const sent = [];
  const port = {
    onMessage: {addListener(fn) { onMessage = fn; }},
    onDisconnect: {addListener() {}},
    postMessage(message) { sent.push(message); },
    disconnect() {},
  };
  const originalChrome = globalThis.chrome;
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  let nextSize = 40000;
  globalThis.chrome = {
    runtime: {
      getPlatformInfo: async () => ({os:'mac'}),
      connectNative: () => port,
      getURL: path => `chrome-extension://abcdefghijklmnopabcdefghijklmnop${path}`,
    },
  };
  globalThis.fetch = async url => {
    fetchCalls++;
    const pageUrl = new URL(url).searchParams.get('pageUrl');
    const bytes = new Uint8Array(nextSize);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i + pageUrl.length) & 255;
    return {
      ok: true,
      arrayBuffer: async () => bytes.buffer,
    };
  };
  const win = {id:3,left:0,top:0,width:800,height:600};
  try {
    setupNativePanel(async () => null);
    const launched = openNativePanel(win);
    await new Promise(resolve => setImmediate(resolve));
    await onMessage({op:'ready',reusable:true});
    await launched;

    // 40 KB icon encodes cleanly across multiple 8192-byte chunks
    const targetUrl = 'https://example.com/page-0';
    await onMessage({op:'request',id:10,request:{method:'icon',data:{url:targetUrl}}});
    const firstIcon = sent.at(-1).value;
    assert.equal(fetchCalls, 1);
    assert.ok(firstIcon.startsWith('data:image/png;base64,'));
    const decoded = Buffer.from(firstIcon.slice('data:image/png;base64,'.length), 'base64');
    assert.equal(decoded.length, 40000);
    assert.equal(decoded[0], targetUrl.length & 255);
    assert.equal(decoded[39999], (39999 + targetUrl.length) & 255);

    // Repeat request serves from cache without calling fetch
    await onMessage({op:'request',id:11,request:{method:'icon',data:{url:targetUrl}}});
    assert.equal(fetchCalls, 1);
    assert.equal(sent.at(-1).value, firstIcon);

    // Oversized (>64 KB) icons return empty string and are not cached
    nextSize = 70000;
    await onMessage({op:'request',id:12,request:{method:'icon',data:{url:'https://example.com/huge'}}});
    assert.equal(sent.at(-1).value, '');
    assert.equal(fetchCalls, 2);

    // LRU eviction keeps recently accessed entry and evicts oldest beyond 512 entries
    nextSize = 16;
    for (let i = 1; i <= 511; i++) {
      await onMessage({op:'request',id:100 + i,request:{method:'icon',data:{url:`https://example.com/p-${i}`}}});
    }
    const callsAfterFill = fetchCalls;
    // Refresh targetUrl so p-1 becomes the oldest entry
    await onMessage({op:'request',id:700,request:{method:'icon',data:{url:targetUrl}}});
    assert.equal(fetchCalls, callsAfterFill);
    // Insert 513th entry -> evicts p-1, keeps targetUrl
    await onMessage({op:'request',id:701,request:{method:'icon',data:{url:'https://example.com/p-512'}}});
    assert.equal(fetchCalls, callsAfterFill + 1);
    await onMessage({op:'request',id:702,request:{method:'icon',data:{url:targetUrl}}});
    assert.equal(fetchCalls, callsAfterFill + 1);
    await onMessage({op:'request',id:703,request:{method:'icon',data:{url:'https://example.com/p-1'}}});
    assert.equal(fetchCalls, callsAfterFill + 2);
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.fetch = originalFetch;
  }
});
