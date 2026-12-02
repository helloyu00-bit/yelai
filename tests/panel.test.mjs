import assert from 'node:assert/strict';
import test from 'node:test';
import { openNativePanel, setupNativePanel, dismissNativePanel } from '../panel.mjs';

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
