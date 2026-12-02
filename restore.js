// During Chrome's "open saved group" gesture, keep a previously opened document when
// Chrome creates a fresh copy of it. Never close a tab that predates that gesture.
import { archiveKey } from './identity.mjs';
import { canGroup, NONE } from './model.mjs';

const standalone = new Map(),
  born = new Map(),
  opened = new Map();
const windowMs = 14_000;
function prune(now) {
  for (const records of [born, opened])
    for (const [id, entry] of records) if (now - entry.time > windowMs) records.delete(id);
}
export function sawTab(tab) {
  const time = Date.now();
  prune(time);
  born.set(tab.id, {
    time,
    windowId: tab.windowId,
    url: tab.pendingUrl || tab.url || '',
    used: !!tab.active && tab.openerTabId != null,
    changes: 0,
    firstGroup: tab.groupId >= 0 ? { id: tab.groupId, time } : null,
  });
}
export function sawMembership(id, groupId) {
  const birth = born.get(id);
  if (birth && !birth.firstGroup && groupId >= 0) birth.firstGroup = { id: groupId, time: Date.now() };
}
export function sawGroup(group) {
  const time = Date.now();
  prune(time);
  opened.set(group.id, { time, windowId: group.windowId });
}
export function sawUse(id) {
  const b = born.get(id);
  if (b) b.used = true;
}
export function sawNavigation(id, url) {
  const prior = standalone.get(id);
  if (prior && prior.key !== archiveKey(url)) standalone.delete(id);
  const b = born.get(id);
  if (!b) return;
  b.changes++;
  if (b.changes > 1 || (b.url && archiveKey(url) !== archiveKey(b.url))) b.used = true;
}
export function forgetTab(id) {
  born.delete(id);
  standalone.delete(id);
}
export function forgetGroup(id) {
  opened.delete(id);
}
export function rememberStandalone(tab, home, excluded = false) {
  if (excluded || home?.ambiguous || !canGroup(tab)) {
    standalone.delete(tab.id);
    return;
  }
  const key = archiveKey(tab.url),
    old = standalone.get(tab.id);
  // An intermediate archive read may have no UUID. A different page or window invalidates the proof.
  if (!home?.id) {
    if (old && (old.key !== key || old.windowId !== tab.windowId)) standalone.delete(tab.id);
    return;
  }
  if (old?.home === home.id && old.key === key && old.windowId === tab.windowId) return;
  standalone.set(tab.id, { time: Date.now(), home: home.id, key, windowId: tab.windowId });
}
function sameSlot(t, windowId, groupId, key) {
  return (
    t &&
    t.windowId === windowId &&
    t.groupId === groupId &&
    canGroup(t) &&
    archiveKey(t.url) === key &&
    (!t.pendingUrl || archiveKey(t.pendingUrl) === key)
  );
}
async function untouched(tab) {
  const proof = born.get(tab.id);
  if (!proof || proof.used || tab.audible || (tab.highlighted && !tab.active)) return false;
  if (tab.discarded) return true;
  try {
    if (typeof chrome.scripting?.executeScript === 'function') {
      const frames = await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        func: () => {
          const top = window === window.top;
          const closed =
            typeof globalThis.__yexuRestoreClosed === 'function'
              ? globalThis.__yexuRestoreClosed()
              : top;
          return {
            top,
            untouched: !closed && (!top || document.activeElement?.tagName !== 'IFRAME'),
            url: top ? location.href : '',
          };
        },
      });
      const top = frames?.find((f) => f?.result?.top)?.result;
      if (!top?.untouched || archiveKey(top.url) !== archiveKey(tab.url)) return false;
      return frames.every((f) => f?.result?.untouched !== false) && !proof.used;
    }
    const answer = await chrome.tabs.sendMessage(
      tab.id,
      { type: 'restored-copy-status' },
      { frameId: 0 },
    );
    return !!answer?.untouched && archiveKey(answer.url) === archiveKey(tab.url) && !proof.used;
  } catch {
    return false;
  }
}
const get = (id) => chrome.tabs.get(id).catch(() => null);
export async function reuseRestoredMember(original, group, home, rows) {
  const key = archiveKey(original.url),
    members = rows.filter((t) => t.groupId === group.id && archiveKey(t.url) === key);
  if (!members.length) return 'absent';
  const previous = standalone.get(original.id),
    opening = opened.get(group.id),
    copy = members[0],
    creation = born.get(copy.id);
  if (
    members.length !== 1 ||
    home.count > 1 ||
    !previous ||
    previous.home !== home.id ||
    previous.key !== key ||
    previous.windowId !== group.windowId ||
    !opening ||
    !creation ||
    creation.windowId !== group.windowId ||
    Date.now() - opening.time > windowMs ||
    previous.time >= creation.time ||
    Math.abs(creation.time - opening.time) > 1200 ||
    creation.firstGroup?.id !== group.id ||
    Math.abs(creation.firstGroup.time - opening.time) > 1200 ||
    !creation.url ||
    archiveKey(creation.url) !== key
  )
    return 'represented';
  const current = await get(copy.id);
  if (!sameSlot(current, group.windowId, group.id, key) || !(await untouched(current)))
    return 'represented';
  // Recheck the user-owned tab after the async content check, before changing anything.
  const src = await get(original.id);
  if (!sameSlot(src, group.windowId, NONE, key)) return 'represented';
  await chrome.tabs.group({ groupId: group.id, tabIds: [src.id] });
  const rollback = async () => {
    const moved = await get(src.id);
    if (sameSlot(moved, group.windowId, group.id, key))
      await chrome.tabs.ungroup(src.id).catch(() => {});
  };
  try {
    const fresh = await get(copy.id),
      kept = await get(src.id);
    if (!fresh) return 'reused';
    if (
      !sameSlot(fresh, group.windowId, group.id, key) ||
      !sameSlot(kept, group.windowId, group.id, key) ||
      !(await untouched(fresh))
    ) {
      await rollback();
      return 'represented';
    }
    // Place the original next to the restored member so the saved order survives the swap.
    if (Math.abs(kept.index - fresh.index) > 1) await chrome.tabs.move(kept.id, { index: fresh.index });
    const [finalCopy, finalOriginal] = await Promise.all([get(copy.id), get(src.id)]);
    if (!finalCopy) return 'reused';
    if (
      !sameSlot(finalCopy, group.windowId, group.id, key) ||
      !sameSlot(finalOriginal, group.windowId, group.id, key) ||
      !(await untouched(finalCopy))
    ) {
      await rollback();
      return 'represented';
    }
    if (finalCopy.active) await chrome.tabs.update(src.id, { active: true });
    if (creation.used) {
      await rollback();
      return 'represented';
    }
    await chrome.tabs.remove(copy.id);
    standalone.delete(original.id);
    return 'reused';
  } catch (error) {
    await rollback();
    throw error;
  }
}
