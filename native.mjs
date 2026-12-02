import { archiveKey } from './identity.mjs';
const HOST = 'com.yexu.rows';
const startup = Date.now();
// Avoid putting a known archived page in a weaker matching bookmark/site group during initial indexing.
export const archiveWarming = (session) =>
  !!port &&
  !archiveIndex &&
  !session.archiveIndex &&
  status.archive === 'waiting' &&
  Date.now() - startup < 12000;
let port, connecting, options, tried = 0, archiveTime = 0, retryTimer, requested = false;
let status = { installed: false, archive: 'waiting' };
let archiveIndex, archiveGroups, archiveBindings, tokenPromise;
const hashes = new Map();
const pendingMembers = new Map();
let memberLookup = false, searchIndexSupported = false, searchCache;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function profileToken() {
  const { archiveProfileKey: key } = await chrome.storage.local.get('archiveProfileKey');
  if (key) return key;
  const id = crypto.randomUUID();
  await chrome.storage.local.set({ archiveProfileKey: id });
  return id;
}
export const companionStatus = () => ({ ...status, searchIndex: searchIndexSupported });
export function setupCompanion(callbacks) {
  options = callbacks;
  void connectCompanion();
}
export async function connectCompanion() {
  if (port) return companionStatus();
  if (connecting) return connecting;
  if (Date.now() - tried < 5000) return companionStatus();
  tried = Date.now();
  connecting = startCompanion().finally(() => { connecting = undefined; });
  return connecting;
}

async function startCompanion() {
  if ((await chrome.runtime.getPlatformInfo()).os !== 'mac') return companionStatus();
  const p = chrome.runtime.connectNative(HOST);
  port = p;
  p.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    if (port !== p) return;
    port = undefined;
    memberLookup = searchIndexSupported = false;
    searchCache = undefined;
    for (const request of pendingMembers.values()) request.reject(Error('分组组件连接已断开，请重试。'));
    requested = false;
    clearTimeout(retryTimer);
    status = { installed: false, archive: 'waiting' };
    options?.changed();
    void chrome.runtime.sendMessage({ type: 'window-changed' }).catch(() => {});
  });
  p.onMessage.addListener((m) => {
    if (port !== p) return;
    if (m.op === 'search-index') {
      const request = pendingMembers.get(m.requestId);
      if (!request?.rows) return;
      if (Array.isArray(m.members)) for (const row of m.members) request.rows.push(row);
      if (m.status === 'ready') request.resolve(request.rows);
      else if (m.status) request.reject(Error('暂时无法读取已保存分组。'));
      return;
    }
    if (m.op === 'group-members') {
      const request = pendingMembers.get(m.requestId);
      if (!request) return;
      if (m.status === 'ready' && Array.isArray(m.members)) request.resolve(m.members);
      else request.reject(Error(m.status === 'missing' ? '这个已存分组已经移除。' : '暂时无法读取这个分组，请重试。'));
      return;
    }
    if (m.op === 'ready') {
      memberLookup = m.memberLookup === true;
      searchIndexSupported = m.searchIndex === true;
      if (!memberLookup) {
        for (const request of pendingMembers.values()) request.reject(Error('请更新本机分组归属组件。'));
      }
      status = { installed: true, archive: 'waiting' };
      refreshArchive(true);
      void chrome.runtime.sendMessage({ type: 'window-changed' }).catch(() => {});
    } else if (m.op === 'archive') {
      requested = false;
      status.archive = m.status;
      if (m.status === 'ready' && m.homes && typeof m.homes === 'object') {
        const changed =
          JSON.stringify([archiveIndex, archiveGroups, archiveBindings]) !==
          JSON.stringify([m.homes, m.groups, m.bindings]);
        archiveIndex = m.homes;
        archiveGroups = m.groups;
        archiveBindings = m.bindings;
        archiveTime = Date.now();
        if (changed) {
          searchCache = undefined;
          void chrome.storage.session
            .set({
              archiveIndex,
              archiveGroups: archiveGroups ?? null,
              archiveBindings: archiveBindings ?? null,
            })
            .then(() => options?.changed())
            .catch(() => {});
        }
      } else {
        clearTimeout(retryTimer);
        retryTimer = setTimeout(() => refreshArchive(true), m.status === 'waiting' ? 6500 : 60000);
      }
      void chrome.runtime.sendMessage({ type: 'window-changed' }).catch(() => {});
    }
  });
  return companionStatus();
}
export function refreshArchive(force = false) {
  if (!port || !status.installed || requested || (!force && Date.now() - archiveTime < 45000)) return;
  requested = true;
  const p = port;
  void (tokenPromise ??= profileToken())
    .then((token) => {
      if (port === p) p.postMessage({ op: 'archive', token });
    })
    .catch(() => {
      requested = false;
      tokenPromise = undefined;
    });
}
export async function readSavedGroupMembers(id) {
  if (typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))
    throw Error('找不到这个已存分组。');
  await connectCompanion();
  const p = port;
  if (!p || (status.installed && !memberLookup)) throw Error('请启用最新的本机分组归属组件。');
  const token = await (tokenPromise ??= profileToken());
  const requestId = crypto.randomUUID();
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      pendingMembers.set(requestId, { resolve, reject });
      timer = setTimeout(() => reject(Error('读取分组超时，请重试。')), 12000);
      p.postMessage({ op: 'group-members', token, groupId: id, requestId });
    });
  } finally {
    clearTimeout(timer);
    pendingMembers.delete(requestId);
  }
}

export async function savedSearchIndex() {
  if (!options) return [];
  await connectCompanion();
  if (!port || !searchIndexSupported) return [];
  if (searchCache && Date.now() - searchCache.at < 60000) return searchCache.read;
  const activePort = port;
  const request = { at: Date.now() };
  request.read = (async () => {
    const token = await (tokenPromise ??= profileToken());
    const requestId = crypto.randomUUID();
    let timer;
    try {
      const rows = await new Promise((resolve, reject) => {
        pendingMembers.set(requestId, { rows: [], resolve, reject });
        timer = setTimeout(() => reject(Error('读取分组超时。')), 12000);
        activePort.postMessage({ op: 'search-index', token, requestId });
      });
      request.rows = rows;
      return rows;
    } finally {
      clearTimeout(timer);
      pendingMembers.delete(requestId);
    }
  })().catch(() => { if (searchCache === request) searchCache = undefined; return []; });
  searchCache = request;
  return request.read;
}

export function peekSavedSearchIndex() {
  if (searchCache?.rows && Date.now() - searchCache.at < 60000) return searchCache.rows;
  void savedSearchIndex();
  return [];
}

export async function archiveState(urls, session, waitForInitial = false) {
  session ??= archiveIndex
    ? {}
    : await chrome.storage.session.get(['archiveIndex', 'archiveGroups', 'archiveBindings']);
  const archived = new Map();

  if (waitForInitial && !archiveIndex && !session.archiveIndex && requested) {
    for (let i = 0; i < 8 && requested && !archiveIndex; i++) await wait(70);
  }
  const data = archiveIndex || session.archiveIndex;
  // Without a saved archive, computing URL fingerprints cannot produce a match.
  const keys = data ? new Set(urls.map(archiveKey).filter(Boolean)) : [];

  await Promise.all(
    Array.from(keys, async (k) => {
      let h = hashes.get(k);
      if (!h) {
        const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(k));
        h = Array.from(new Uint8Array(bytes), (n) => n.toString(16).padStart(2, '0')).join('');
        if (hashes.size > 1024) hashes.clear();
        hashes.set(k, h);
      }
      if (data[h]?.length) archived.set(k, data[h]);
    }),
  );
  return {
    archived,
    archiveVerified: !!(archiveGroups || session.archiveGroups),
    archiveGroups: archiveGroups || session.archiveGroups || {},
    archiveBindings: archiveBindings || session.archiveBindings || {},
  };
}
