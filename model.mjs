import { pageKey, archiveKey } from './identity.mjs';
export { pageKey } from './identity.mjs';
export const NONE = -1;
export const DEFAULTS = { automatic: true, nativeNames: true, fuzzyGroups: true };
export const COLORS = {
  grey: '#8c929a',
  blue: '#4285eb',
  red: '#e0635b',
  yellow: '#d7a42c',
  green: '#39976a',
  pink: '#ce76a1',
  purple: '#9674ce',
  cyan: '#379baa',
  orange: '#d48648',
};

export function webOrigin(raw) {
  try {
    const url = new URL(raw);
    return ['http:', 'https:'].includes(url.protocol) ? url.origin : '';
  } catch {
    return '';
  }
}

// Recognize explicit project coordinates without teaching the extension individual websites.
// A generic /dashboard/17, a hostname, and an arbitrary ?id=17 carry no project signal.
function projectScope(raw) {
  if (!webOrigin(raw)) return '';
  const url = new URL(raw);
  const route = url.hash.match(/^#!?(\/(?!\/)[^?]*)(?:\?(.*))?$/);
  function prefix(pathname) {
    const parts = pathname.split('/');
    let end = 0;
    for (let i = 1; i + 1 < parts.length; i++) {
      if (
        /^(projects?|workspaces?|spaces?)$/i.test(parts[i]) &&
        parts[i + 1] &&
        !/^(new|create|edit|list|all|index|search|settings)$/i.test(parts[i + 1])
      )
        end = i + 2;
    }
    return end ? parts.slice(0, end).join('/') : '';
  }
  function identifiers(params, pattern) {
    return [...params].filter(([k, v]) => pattern.test(k) && v.trim() && !/^(all|none|null)$/i.test(v));
  }
  const path = prefix(url.pathname);
  const hashPath = route ? prefix(route[1]) : '';
  const projectParam = /^(project|workspace|space)([_-]?(id|key))?$/i;
  const tenantParam = /^(tenant|organization|org|account|team)([_-]?(id|key))?$/i;
  const hashParams = new URLSearchParams(route?.[2]);
  const query = identifiers(url.searchParams, projectParam);
  const hashQuery = identifiers(hashParams, projectParam);
  if (!path && !hashPath && !query.length && !hashQuery.length) return '';
  return JSON.stringify([
    url.origin,
    path || url.pathname,
    hashPath || (hashQuery.length ? route[1] : ''),
    query,
    hashQuery,
    identifiers(url.searchParams, tenantParam),
    identifiers(hashParams, tenantParam),
  ]);
}

export function groupName(group) {
  return group?.title?.trim() || '未命名分组';
}

export function canGroup(tab) {
  return !tab.pinned && !(tab.splitViewId >= 0);
}

export function indexBookmarks(tree) {
  const index = new Map();
  function visit(node, folder, parentPath, managed, inOther) {
    if (!node.url) {
      // Chrome's root and built-in bookmark containers aren't project folders.
      const next = !node.parentId || node.parentId === '0' || node.folderType ? '' : node.title;
      const path = [...parentPath, node.title].filter(Boolean);
      const defaultNamingFolder = inOther && node.title === '页序';
      const other = node.folderType === 'other' || node.id === '2' && node.parentId === '0';
      for (const child of node.children || [])
        visit(child, defaultNamingFolder ? '' : next, path, managed || !!node.unmodifiable || node.folderType === 'managed', other);
      return;
    }
    const key = archiveKey(node.url) || pageKey(node.url);
    if (!key) return;
    if (!index.has(key)) index.set(key, []);
    index
      .get(key)
      .push({ id: node.id, parentId: node.parentId, url: node.url, title: node.title.trim(),
        folder, path: parentPath.join(' / '), managed: managed || !!node.unmodifiable,
        added: node.dateAdded || 0, lastUsed: node.dateLastUsed || 0 });
  }
  for (const node of tree) visit(node, '', [], false, false);
  for (const entries of index.values()) entries.sort((a, b) => b.added - a.added);
  return index;
}

export function matchingBookmarks(index, raw) {
  const entries = index.get(archiveKey(raw) || pageKey(raw)) || [];
  const exact = entries.filter((b) => b.url === raw);
  return exact.length ? exact : entries;
}

export function preferredBookmark(entries, group, id) {
  return entries.find(b => id && b.id === id) ||
    entries.find(b => group && b.folder === group && b.title) || entries.find(b => b.title);
}

export function windowIndex(tabs, groups) {
  const byId = new Map(groups.map((g) => [g.id, g]));
  const byName = new Map();
  const byPage = new Map();
  const byProject = new Map();
  const byOrigin = new Map();
  for (const group of groups) {
    const name = group.title?.trim();
    if (!name) continue;
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(group.id);
  }
  for (const tab of tabs) {
    const key = pageKey(tab.url);
    if (!key || !byId.has(tab.groupId)) continue;
    if (!byPage.has(key)) byPage.set(key, new Set());
    byPage.get(key).add(tab.groupId);
    for (const [map, value] of [
      [byProject, projectScope(tab.url)],
      [byOrigin, webOrigin(tab.url)],
    ]) {
      if (!value) continue;
      if (!map.has(value)) map.set(value, new Set());
      map.get(value).add(tab.groupId);
    }
  }
  return { byId, byName, byPage, byProject, byOrigin, tabs: new Map(tabs.map((t) => [t.id, t])) };
}

function uniqueTarget(ids, index) {
  const unique = [...new Set(ids)];
  if (unique.length !== 1 || index.byId.get(unique[0])?.shared) return null;
  return unique[0];
}

// A saved group UUID survives closing a window, renaming a group and restarting Chrome.
export function savedHome(raw, state) {
  const key = archiveKey(raw);
  if (!key) return null;
  const records = state.archived?.get(key) || [];
  const catalog = state.archiveGroups || {};
  const remembered = (state.homeIds?.[key] || []).filter((id) => Object.hasOwn(catalog, id));
  const choices = records.length ? records : remembered.map((id) => catalog[id]);
  if (choices.length) {
    if (choices.length === 1) return choices[0];
    const first = choices[0];
    return {
      ambiguous: true,
      name: choices.every((g) => g.name === first.name) ? first.name : '',
      color: first.color,
    };
  }
  // A removed saved UUID is never rebound to a new group just because its name was reused.
  if (state.homeIds?.[key]?.length && state.archiveVerified) return null;
  const legacy = state.homes?.[key] || state.homes?.[pageKey(raw)];
  if (!legacy?.length) return null;
  if (legacy.length !== 1) return { ambiguous: true, name: '' };
  const name = legacy[0];
  return { name, color: state.groupColors?.[name] || 'grey', legacy: true };
}

export function closedGroupTitle(name, home) {
  if (!home?.name || !name || name === home.name) return name;
  const prefix = home.name + ' › ';
  if (name.startsWith(prefix)) return name;
  // If a saved bookmark already names the group in its own segment, move that segment to the front.
  const parts = name.split(/\s*[|｜]\s*|\s+[·›–—-]\s+/u);
  const rest = parts.includes(home.name)
    ? parts.filter((part) => part !== home.name).join(' · ')
    : name;
  return rest ? prefix + rest : home.name;
}

export function targetGroup(tab, index, state, bookmarks, excluded, firstNavigation = false) {
  const key = pageKey(tab.url),
    origin = webOrigin(tab.url);
  if (!state.automatic || !origin || tab.groupId !== NONE || !canGroup(tab) || excluded === key)
    return null;
  const home = savedHome(tab.url, state);
  if (home?.ambiguous) return null;
  if (home?.id) {
    const live = [...index.byId.values()].filter((g) => state.archiveBindings?.[g.id] === home.id);
    return uniqueTarget(
      live.map((g) => g.id),
      index,
    );
  }
  const live = index.byPage.get(key);
  if (home) return null; // A v1 name is still useful for display, but cannot identify an original group.
  if (live?.size) return uniqueTarget(live, index);
  if (state.waitForArchive) return null;
  const folders = matchingBookmarks(bookmarks, tab.url).flatMap(
    (b) => index.byName.get(b.folder) || [],
  );
  if (folders.length) return uniqueTarget(folders, index);
  const scope = projectScope(tab.url);
  const project = index.byProject.get(scope);
  if (project?.size) return uniqueTarget(project, index);
  const site = state.sites[origin];
  if (site) return uniqueTarget(index.byName.get(site) || [], index);
  const opener = firstNavigation && index.tabs.get(tab.openerTabId);
  if (
    !scope &&
    opener &&
    webOrigin(opener.url) === origin &&
    index.byOrigin.get(origin)?.size === 1 &&
    index.byId.has(opener.groupId)
  ) {
    return uniqueTarget([opener.groupId], index);
  }
  return null;
}

export function describeTab(tab, group, state, bookmarks) {
  const url = tab.url || tab.pendingUrl || '';
  const key = pageKey(url);
  const origin = webOrigin(url);
  const home =
    tab.groupId === NONE && !tab.pinned && state.skipped?.['skip.' + tab.id] !== key
      ? savedHome(url, state)
      : null;
  const saved = home?.name ? home : null;
  const entries = matchingBookmarks(bookmarks, url).filter((b) => b.title);
  const folder = group?.title?.trim() || saved?.name;
  const bookmark = preferredBookmark(entries, folder, state.bookmarkChoices?.[archiveKey(url) || key])?.title || '';
  const alias = state.aliases[key] || '';
  let original = tab.title || '';
  if (saved && original.startsWith(saved.name + ' › '))
    original = original.slice(saved.name.length + 3);
  const name = alias || bookmark || original || url || '新标签页';
  return {
    id: tab.id,
    groupId: tab.groupId,
    savedHome: saved,
    active: tab.active,
    pinned: tab.pinned,
    movable: canGroup(tab),
    url,
    key,
    origin,
    siteGroup: state.sites[origin] || '',
    title: tab.title || '',
    name,
    alias,
    bookmark,
    source: alias ? '页面别名' : bookmark ? '书签名称' : '网页标题',
  };
}

// Match the native strip, including separate runs of ungrouped tabs between groups.
export function sectionsFor(tabs, groups) {
  const sections = [];
  const byId = new Map(groups.map((g) => [g.id, g]));
  for (const tab of tabs) {
    const group = byId.get(tab.groupId);
    const saved = tab.savedHome;
    const id = tab.pinned
      ? 'pinned'
      : group
        ? group.id
        : saved
          ? 'saved:' + (saved.id || saved.name)
          : 'ungrouped';
    if (sections.at(-1)?.id !== id)
      sections.push({
        id,
        name: tab.pinned ? '已固定' : group ? groupName(group) : saved?.name || '未分组',
        saved: !!saved,
        color: COLORS[group?.color || saved?.color] || COLORS.grey,
        tabs: [],
      });
    sections.at(-1).tabs.push(tab);
  }
  return sections;
}
