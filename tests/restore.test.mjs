import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import {
  rememberStandalone,
  sawTab,
  sawGroup,
  sawMembership,
  sawNavigation,
  sawUse,
  reuseRestoredMember,
  forgetGroup,
  forgetTab,
} from '../restore.js';

test('an edited restored tab, a pre-existing tab, and an intentional second saved copy are all kept', async () => {
  const url = 'https://example.test/doc/17',
    group = { id: 10, windowId: 7 };
  const original = { id: 1, windowId: 7, groupId: -1, url },
    copy = { id: 2, windowId: 7, groupId: 10, url };
  const saved = { id: 'saved-uuid', count: 1 };
  const changes = [];
  let time = 1000;
  const realNow = Date.now,
    previousChrome = globalThis.chrome;
  Date.now = () => time;
  globalThis.chrome = {
    tabs: {
      get: async (id) => (id === copy.id ? copy : original),
      sendMessage: async () => ({ untouched: true, url }),
      group: async () => {
        changes.push('group');
      },
      remove: async () => {
        changes.push('remove');
      },
    },
  };
  try {
    rememberStandalone(original, saved);
    time++;
    sawGroup(group);
    assert.equal(await reuseRestoredMember(original, group, saved, [copy]), 'represented');
    sawTab({ ...copy, groupId: -1, openerTabId: original.id, active: false });
    sawMembership(copy.id, group.id);
    assert.equal(
      await reuseRestoredMember(original, group, { ...saved, count: 2 }, [copy]),
      'represented',
    );
    sawUse(copy.id);
    assert.equal(await reuseRestoredMember(original, group, saved, [copy]), 'represented');
    assert.deepEqual(changes, []);
  } finally {
    Date.now = realNow;
    if (previousChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = previousChrome;
    forgetGroup(group.id);
    forgetTab(copy.id);
    forgetTab(original.id);
  }
});

test('a temporary archive miss preserves proof, while leaving the document or opting out invalidates it', async () => {
  const url = 'https://example.test/doc/coverage';
  const original = { id: 101, windowId: 9, groupId: -1, index: 0, url };
  const group = { id: 37, windowId: 9 };
  const copy = { id: 102, windowId: 9, groupId: 37, index: 1, url };
  const saved = { id: 'exact-archive', count: 1 };
  const previousChrome = globalThis.chrome, realNow = Date.now;
  let time = 1000;
  const removed = [];
  Date.now = () => time++;
  globalThis.chrome = { tabs: {
    get: async (id) => id === original.id ? original : copy,
    sendMessage: async () => ({ untouched: true, url }),
    group: async () => { original.groupId = group.id; },
    remove: async (id) => { removed.push(id); },
  } };
  try {
    const attempt = async (afterObservation) => {
      rememberStandalone(original, saved);
      afterObservation();
      sawGroup(group);
      sawTab(copy);
      return reuseRestoredMember(original, group, saved, [copy]);
    };
    assert.equal(await attempt(() => sawNavigation(original.id, url + '/different')), 'represented');
    assert.equal(await attempt(() => rememberStandalone(original, saved, true)), 'represented');
    assert.deepEqual(removed, []);
    assert.equal(await attempt(() => rememberStandalone(original, null)), 'reused');
    assert.deepEqual(removed, [copy.id]);
  } finally {
    Date.now = realNow;
    if (previousChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = previousChrome;
    forgetGroup(group.id);
    forgetTab(copy.id);
    forgetTab(original.id);
  }
});

test('restore-guard stays silent on user input and executeScript checks every frame on demand', async () => {
  const guardCode = readFileSync(new URL('../restore-guard.js', import.meta.url), 'utf8');
  const previousChrome = globalThis.chrome,
    realNow = Date.now;
  const url = 'https://example.test/doc/frames';
  const original = { id: 201, windowId: 11, groupId: -1, index: 0, url };
  const group = { id: 41, windowId: 11 };
  const copy = { id: 202, windowId: 11, groupId: 41, index: 1, url };
  const saved = { id: 'frame-archive', count: 1 };
  let sentMessages = 0;

  const makeFrame = ({ href = url, isTop = true, withGuard = true } = {}) => {
    const listeners = new Map();
    let expiryFn = null;
    const win = {
      addEventListener(type, fn) {
        listeners.set(type, fn);
      },
      removeEventListener(type, fn) {
        if (listeners.get(type) === fn) listeners.delete(type);
      },
    };
    win.top = isTop ? win : {};
    const ctx = vm.createContext({
      window: win,
      document: { activeElement: { tagName: 'DIV' } },
      location: { href },
      setTimeout(fn) {
        expiryFn = fn;
        return 1;
      },
      clearTimeout() {
        expiryFn = null;
      },
      chrome: {
        runtime: {
          id: 'ext',
          sendMessage: async () => {
            sentMessages++;
          },
          onMessage: { addListener() {} },
        },
      },
    });
    if (withGuard) vm.runInContext(guardCode, ctx);
    return {
      ctx,
      listeners,
      expire: () => expiryFn?.(),
      evalFunc: (func) => ({ result: vm.runInContext(`(${func})()`, ctx) }),
    };
  };

  try {
    for (const eventType of ['pointerdown', 'wheel']) {
      const frame = makeFrame();
      assert.equal(frame.ctx.__yexuRestoreClosed(), false);
      frame.listeners.get(eventType)({ isTrusted: false });
      assert.equal(frame.ctx.__yexuRestoreClosed(), false);
      frame.listeners.get(eventType)({ isTrusted: true });
      assert.equal(frame.ctx.__yexuRestoreClosed(), true);
      assert.equal(frame.listeners.size, 0);
    }
    const expiring = makeFrame();
    assert.equal(expiring.ctx.__yexuRestoreClosed(), false);
    expiring.expire();
    assert.equal(expiring.ctx.__yexuRestoreClosed(), true);
    assert.equal(sentMessages, 0);

    let time = 2000;
    const removed = [];
    Date.now = () => time++;
    let frames = [
      makeFrame({ href: url, isTop: true }),
      makeFrame({ href: 'https://embed.test/frame', isTop: false }),
      makeFrame({ href: 'about:blank', isTop: false, withGuard: false }),
    ];
    frames[1].listeners.get('wheel')({ isTrusted: true });
    assert.equal(sentMessages, 0);

    globalThis.chrome = {
      scripting: {
        executeScript: async ({ func }) => frames.map((f) => f.evalFunc(func)),
      },
      tabs: {
        get: async (id) => (id === original.id ? original : copy),
        group: async () => {
          original.groupId = group.id;
        },
        remove: async (id) => {
          removed.push(id);
        },
      },
    };

    rememberStandalone(original, saved);
    sawGroup(group);
    sawTab(copy);
    assert.equal(await reuseRestoredMember(original, group, saved, [copy]), 'represented');
    assert.deepEqual(removed, []);
    assert.equal(original.groupId, -1);

    forgetGroup(group.id);
    forgetTab(copy.id);
    frames = [
      makeFrame({ href: url, isTop: true }),
      makeFrame({ href: 'https://embed.test/frame', isTop: false }),
      makeFrame({ href: 'about:blank', isTop: false, withGuard: false }),
    ];
    rememberStandalone(original, saved);
    sawGroup(group);
    sawTab(copy);
    assert.equal(await reuseRestoredMember(original, group, saved, [copy]), 'reused');
    assert.deepEqual(removed, [copy.id]);
  } finally {
    Date.now = realNow;
    if (previousChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = previousChrome;
    forgetGroup(group.id);
    forgetTab(copy.id);
    forgetTab(original.id);
  }
});
