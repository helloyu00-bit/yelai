import test from 'node:test';
import assert from 'node:assert/strict';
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
