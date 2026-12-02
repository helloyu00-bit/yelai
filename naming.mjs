import { archiveKey, pageKey } from './identity.mjs';
import { indexBookmarks, matchingBookmarks, preferredBookmark } from './model.mjs';

const identity = url => archiveKey(url) || pageKey(url);
const managedChange = '书签已被移动或修改，请重新查看后保存。';
export const MAX_ORIGINAL_TITLES = 1500;

function foldersIn(tree) {
  const folders = [];
  function walk(node, path, managed) {
    if (node.url) return;
    const next = [...path, node.title].filter(Boolean);
    managed ||= !!node.unmodifiable || node.folderType === 'managed';
    if (node.parentId && !managed)
      folders.push({ id: node.id, parentId: node.parentId, title: node.title, path: next.join(' / '),
        other: node.folderType === 'other' || node.id === '2' && node.parentId === '0', syncing: node.syncing });
    for (const child of node.children || []) walk(child, next, managed);
  }
  tree.forEach(root => walk(root, [], false));
  return folders;
}

async function library() {
  const [tree, state] = await Promise.all([chrome.bookmarks.getTree(),
    chrome.storage.local.get({ aliases: {}, bookmarkChoices: {}, originalTitles: {} })]);
  return { marks: indexBookmarks(tree), folders: foldersIn(tree), ...state };
}

function details(url, lib, group) {
  const marks = matchingBookmarks(lib.marks, url);
  const pick = preferredBookmark(marks, group, lib.bookmarkChoices[identity(url)]);
  return { marks, selectedId: pick?.id, alias: lib.aliases[pageKey(url)] || '',
    original: lib.originalTitles[identity(url)] || '', folders: lib.folders };
}

export async function nameDetails(url, group) {
  return details(url, await library(), group);
}

export async function migrationPreview() {
  const lib = await library();
  return Object.entries(lib.aliases).filter(([url, alias]) => pageKey(url) && alias).map(([url, alias]) => {
    const { marks } = details(url, lib);
    return { url, alias, marks };
  });
}

export async function rememberOriginal(url, title) {
  const key = identity(url);
  if (!key || !title?.trim()) return;
  const { originalTitles } = await chrome.storage.local.get({ originalTitles: {} });
  const name = title.trim().slice(0, 1024);
  if (originalTitles[key] === name) return;
  delete originalTitles[key];
  originalTitles[key] = name;
  const keys = Object.keys(originalTitles);
  for (let i = 0; i < keys.length - MAX_ORIGINAL_TITLES; i++) delete originalTitles[keys[i]];
  await chrome.storage.local.set({ originalTitles });
}

// Executed under the worker's write queue. A preview never authorizes changing a different bookmark.
export async function savePageName(url, choice) {
  const lib = await library(), key = pageKey(url);
  if (!key) throw Error('这个地址暂时无法保存名称。');
  const alias = lib.aliases[key] || '';
  const title = String(choice.name || '').trim();
  if (!title) throw Error('请输入页面名称。');
  const marks = matchingBookmarks(lib.marks, url);
  if (choice.expectedAlias !== alias) {
    const verified = marks.find(mark => mark.id === lib.bookmarkChoices[identity(url)] && mark.title === title);
    if (!alias && verified && (!choice.id || choice.id === verified.id) &&
        (!choice.parentId || choice.parentId === verified.parentId)) return true;
    throw Error('本机名称已经变化，请重新查看。');
  }
  let mark;
  if (choice.id) {
    mark = marks.find(item => item.id === choice.id);
    if (!mark || (mark.title !== choice.was && mark.title !== title) || mark.parentId !== choice.parentId) throw Error(managedChange);
    if (title !== mark.title) {
      if (mark.managed) throw Error('这是组织管理的书签，可以另存为个人书签。');
      await chrome.bookmarks.update(mark.id, { title });
    }
  } else {
    const personal = marks.filter(item => !item.managed);
    const selectedFolder = choice.folderId;
    mark = personal.find(item => item.title === title && (!selectedFolder || item.parentId === selectedFolder));
    if (!mark) {
      if (personal.length) throw Error('这个页面已有个人书签，请重新选择要修改的书签。');
      let parent = selectedFolder && lib.folders.find(f => f.id === selectedFolder);
      if (selectedFolder && !parent) throw Error('这个文件夹已变化，请重新选择。');
      if (!parent) {
        const other = lib.folders.filter(f => f.other).sort((a,b) => Number(!!b.syncing) - Number(!!a.syncing))[0];
        if (!other) throw Error('请选择一个可保存的书签文件夹。');
        parent = lib.folders.find(f => f.parentId === other.id && f.title === '页序') ||
          await chrome.bookmarks.create({ parentId: other.id, title: '页序' });
      }
      mark = await chrome.bookmarks.create({ parentId: parent.id, url, title });
    }
  }
  const [verified] = await chrome.bookmarks.get(mark.id);
  if (identity(verified?.url) !== identity(url) || verified.title !== title) throw Error(managedChange);
  const choices = lib.bookmarkChoices;
  choices[identity(url)] = mark.id;
  delete lib.aliases[key];
  await chrome.storage.local.set({ aliases: lib.aliases, bookmarkChoices: choices });
  return true;
}
