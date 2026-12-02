import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_ORIGINAL_TITLES, migrationPreview, nameDetails, rememberOriginal, savePageName } from '../naming.mjs';
import { indexBookmarks, matchingBookmarks } from '../model.mjs';

const url = 'https://reports.test/view?project=17';

function setup(children = [], state = {}) {
  const folder = { id: '2', parentId: '0', folderType: 'other', title: '其他书签', children };
  const tree = [{ id: '0', title: '', children: [folder] }];
  const stored = structuredClone(state);
  let nextId = 10, failVerification = false;
  function byId(id, nodes = tree) {
    for (const node of nodes) {
      if (node.id === id) return node;
      const found = node.children && byId(id, node.children);
      if (found) return found;
    }
  }
  globalThis.chrome = {
    bookmarks: {
      getTree: async () => structuredClone(tree),
      create: async data => {
        const node = { id: String(nextId++), ...data, ...(data.url ? {} : { children: [] }) };
        byId(data.parentId).children.push(node);
        return structuredClone(node);
      },
      get: async id => { if (failVerification) throw Error('readback failed'); return [structuredClone(byId(id))]; },
      update: async (id, data) => Object.assign(byId(id), data),
    },
    storage: { local: { get: async defaults => structuredClone({ ...defaults, ...stored }),
      set: async patch => Object.assign(stored, structuredClone(patch)) } },
  };
  return { stored, tree, byId, failReadback: value => { failVerification = value; } };
}

test('creating a naming bookmark is lazy, reusable and independent from native group inference', async () => {
  const fixture = setup([], { aliases: { [url]: '周报' } });
  const choice = { expectedAlias: '周报', name: '周报' };
  assert.equal((await migrationPreview())[0].marks.length, 0);
  assert.equal(fixture.byId('2').children.length, 0);
  fixture.failReadback(true);
  await assert.rejects(savePageName(url, choice), /readback/);
  assert.equal(fixture.stored.aliases[url], '周报');
  fixture.failReadback(false);
  await savePageName(url, choice);
  await savePageName(url, choice);
  assert.deepEqual(fixture.stored.aliases, {});
  assert.equal(fixture.byId('2').children.length, 1);
  assert.equal(fixture.byId('2').children[0].children.length, 1);
  const [mark] = matchingBookmarks(indexBookmarks(fixture.tree), url);
  assert.equal(mark.title, '周报');
  assert.equal(mark.folder, '');
  assert.equal((await nameDetails(url)).selectedId, mark.id);
});

test('renaming one bookmark preserves its folder, siblings and unrelated report identifiers', async () => {
  const bookmark = (id, title, target = url) => ({ id, title, url: target, parentId: '2' });
  const { byId } = setup([bookmark('3', '甲'), bookmark('4', '乙'), bookmark('5', '丙', url + '0')]);
  const choice = { id: '4', was: '乙', parentId: '2', expectedAlias: '', name: '新名称' };
  await savePageName(url, choice);
  assert.equal(byId('3').title, '甲');
  assert.deepEqual([byId('4').title, byId('4').parentId], ['新名称', '2']);
  assert.equal((await nameDetails(url)).marks.length, 2);
  assert.equal((await nameDetails(url)).selectedId, '4');
  assert.equal(byId('5').title, '丙');
  byId('4').title = '外部修改';
  await assert.rejects(savePageName(url, choice), /重新查看/);
  assert.equal(byId('4').title, '外部修改');
});

test('a managed bookmark allows a personal copy, and an unchanged title can be adopted', async () => {
  const { byId } = setup([{ id: '3', parentId: '2', title: '团队', unmodifiable: 'managed',
    children: [{ id: '4', parentId: '3', url, title: '团队周报' }] }], { aliases: { [url]: '我的周报' } });
  const existing = { expectedAlias: '我的周报', id: '4', was: '团队周报', parentId: '3' };
  await assert.rejects(savePageName(url, { ...existing, name: '新名称' }), /组织管理/);
  assert.equal((await nameDetails(url)).folders.some(folder => folder.id === '3'), false);
  await savePageName(url, { expectedAlias: '我的周报', name: '我的周报', folderId: '2' });
  assert.equal(byId('4').title, '团队周报');
  assert.equal((await nameDetails(url)).marks.length, 2);
  await savePageName(url, { ...existing, expectedAlias: '', name: '团队周报' });
  assert.equal((await nameDetails(url)).selectedId, '4');
});

test('rememberOriginal skips unchanged writes and evicts oldest titles above 1500 entries', async () => {
  const initial = {};
  for (let i = 0; i < MAX_ORIGINAL_TITLES; i++) initial[`https://reports.test/item/${i}`] = `标题 ${i}`;
  const { stored } = setup([], { originalTitles: initial });
  let writes = 0;
  const baseSet = globalThis.chrome.storage.local.set;
  globalThis.chrome.storage.local.set = async patch => {
    writes++;
    return baseSet(patch);
  };

  await rememberOriginal('https://reports.test/item/0', '  标题 0  ');
  assert.equal(writes, 0);

  await rememberOriginal('https://reports.test/item/0', '新标题 0');
  assert.equal(writes, 1);
  assert.equal(Object.keys(stored.originalTitles).length, MAX_ORIGINAL_TITLES);

  await rememberOriginal('https://reports.test/item/1500', '标题 1500');
  await rememberOriginal('https://reports.test/item/1501', '标题 1501');
  assert.equal(writes, 3);
  assert.equal(Object.keys(stored.originalTitles).length, MAX_ORIGINAL_TITLES);
  assert.equal('https://reports.test/item/1' in stored.originalTitles, false);
  assert.equal('https://reports.test/item/2' in stored.originalTitles, false);
  assert.equal(stored.originalTitles['https://reports.test/item/0'], '新标题 0');
  assert.equal(stored.originalTitles['https://reports.test/item/3'], '标题 3');
  assert.equal(stored.originalTitles['https://reports.test/item/1501'], '标题 1501');
});
