import test from 'node:test';
import { archiveKey } from '../identity.mjs';
import assert from 'node:assert/strict';
import {
  pageKey,
  savedHome,
  closedGroupTitle,
  indexBookmarks,
  describeTab,
  windowIndex,
  targetGroup,
  sectionsFor,
} from '../model.mjs';

const board = 'https://reports.example/work?project=A#/board/17';
const other = 'https://reports.example/work?project=B#/board/17';
const groups = [
  { id: 10, title: '活动筹备', color: 'green' },
  { id: 11, title: '历史方案', color: 'blue' },
];
const tab = (id, url, groupId = -1, fields = {}) => ({
  id,
  url,
  groupId,
  title: '数据平台',
  ...fields,
});
const state = () => ({ automatic: true, homes: {}, aliases: {}, sites: {} });
const empty = new Map();
const marks = new Map([[board, [{ title: '准备进度明细', folder: '活动筹备', url: board }]]]);

test('query IDs, hash routes and duplicate query parameters survive URL normalization', () => {
  assert.notEqual(pageKey(board), pageKey(other));
  assert.notEqual(pageKey(board), pageKey(board.replace('/17', '/18')));
  assert.equal(pageKey('https://x.test/?x=%20&utm_source=a&x=2#/b'), 'https://x.test/?x=%20&x=2#/b');
  assert.notEqual(pageKey('https://x.test/?id=1&id=2'), pageKey('https://x.test/?id=2&id=1'));
});

test('aliases take priority and clearing an alias immediately reveals the bookmark or page title', () => {
  const s = state();
  s.aliases[board] = '本周完成率';
  assert.equal(describeTab(tab(1, board), groups[0], s, marks).name, '本周完成率');
  delete s.aliases[board];
  assert.equal(describeTab(tab(1, board), groups[0], s, marks).name, '准备进度明细');
  assert.equal(describeTab(tab(2, other), groups[1], s, marks).name, '数据平台');
});

test('bookmark selection prefers the exact URL and group folder; built-in folders do not imply a project', () => {
  const item = (url, title, dateAdded) => ({ url, title, dateAdded });
  const tree = [
    {
      id: '0',
      children: [
        {
          id: '1',
          parentId: '0',
          title: '书签栏',
          children: [
            item(board, '默认名称', 20),
            {
              id: '9',
              parentId: '1',
              title: '活动筹备',
              children: [
                item(board, '项目名称', 10),
                item(board.replace('#', '&utm_source=copy#'), '分享链接', 30),
              ],
            },
          ],
        },
      ],
    },
  ];
  const index = indexBookmarks(tree);
  assert.equal(index.get(board).find((b) => b.title === '默认名称').folder, '');
  assert.equal(describeTab(tab(1, board), groups[0], state(), index).name, '项目名称');
  assert.equal(describeTab(tab(1, board), undefined, state(), index).name, '默认名称');
});

test('independently opened pages on the same site do not inherit a project', () => {
  const idx = windowIndex([tab(1, board, 10)], groups);
  assert.equal(targetGroup(tab(2, other), idx, state(), empty), null);
  assert.equal(targetGroup(tab(2, board), idx, state(), empty), 10);
});

test('same page present in two groups stays ambiguous even with a site rule or a bookmark', () => {
  const s = state();
  s.sites['https://reports.example'] = '活动筹备';
  const idx = windowIndex([tab(1, board, 10), tab(2, board, 11)], groups);
  assert.equal(targetGroup(tab(3, board), idx, s, marks), null);
});

test('a remembered closed destination is distinguished from ambiguous open groups', () => {
  const s = state();
  s.homes[board] = ['已关闭'];
  assert.equal(targetGroup(tab(1, board), windowIndex([], groups), s, marks), null);
  s.homes[board] = ['活动筹备'];
  const idx = windowIndex([], [...groups, { id: 12, title: '活动筹备' }]);
  assert.equal(targetGroup(tab(1, board), idx, s, marks), null);
});

test('a bookmark folder or explicit site rule can classify a previously unseen page', () => {
  const s = state();
  const idx = windowIndex([], groups);
  s.sites['https://reports.example'] = '历史方案';
  assert.equal(targetGroup(tab(1, board), idx, s, marks), 10);
  assert.equal(targetGroup(tab(2, other), idx, s, marks), 11);
  const ambiguous = new Map([
    [board, [...marks.get(board), { url: board, folder: '历史方案', title: '历史' }]],
  ]);
  assert.equal(targetGroup(tab(1, board), idx, s, ambiguous), null);
});

test('only the first same-origin navigation can inherit a grouped opener', () => {
  const idx = windowIndex([tab(1, board, 10)], groups);
  const child = tab(2, 'https://reports.example/help', -1, { openerTabId: 1 });
  assert.equal(targetGroup(child, idx, state(), empty, '', true), 10);
  assert.equal(targetGroup(child, idx, state(), empty, '', false), null);
  child.url = 'https://elsewhere.example/link';
  assert.equal(targetGroup(child, idx, state(), empty, '', true), null);
  child.url = other;
  assert.equal(targetGroup(child, idx, state(), empty, '', true), null);
});

test('explicit project paths and parameters generalize between pages on any site, including hash routers', () => {
  for (const [a, b, c] of [
    [board, board.replace('/17', '/29'), other],
    [
      'https://tools.test/teams/x/projects/8/a',
      'https://tools.test/teams/x/projects/8/b',
      'https://tools.test/teams/y/projects/8/b',
    ],
    [
      'https://x.test/app#/workspaces/red/x',
      'https://x.test/app#/workspaces/red/y',
      'https://x.test/app#/workspaces/blue/y',
    ],
    [
      'https://x.test/app#/view?projectId=A&panel=1',
      'https://x.test/app#/view?projectId=A&panel=2',
      'https://x.test/app#/view?projectId=B&panel=2',
    ],
    [
      'https://x.test/work?tenant=a&projectId=9&view=1',
      'https://x.test/work?tenant=a&projectId=9&view=2',
      'https://x.test/work?tenant=b&projectId=9&view=2',
    ],
  ]) {
    const index = windowIndex([tab(1, a, 10)], groups);
    assert.equal(targetGroup(tab(3, b), index, state(), empty), 10);
    assert.equal(targetGroup(tab(3, c), index, state(), empty), null);
    const conflict = windowIndex([tab(1, a, 10), tab(2, b, 11)], groups);
    assert.equal(targetGroup(tab(3, b + '&extra'), conflict, state(), empty), null);
  }
});

test('manual ungroup, native groups, pinned tabs, split views, shared groups and pause take precedence', () => {
  const idx = windowIndex([], groups);
  for (const t of [
    tab(1, board, 11),
    tab(1, board, -1, { pinned: true }),
    tab(1, board, -1, { splitViewId: 7 }),
  ]) {
    assert.equal(targetGroup(t, idx, state(), marks), null);
  }
  assert.equal(targetGroup(tab(1, board), idx, state(), marks, board), null);
  assert.equal(targetGroup(tab(1, board), idx, { ...state(), automatic: false }, marks), null);
  assert.equal(
    targetGroup(tab(1, board), windowIndex([], [{ ...groups[0], shared: true }]), state(), marks),
    null,
  );
});

test('panel retains Chrome group order and keeps pinned and ungrouped tabs readily identifiable', () => {
  const tabs = [
    tab(1, board, -1, { pinned: true }),
    tab(2, other),
    tab(3, other, 11),
    tab(4, board, 10),
    tab(5, other),
  ];
  assert.deepEqual(
    sectionsFor(tabs, groups).map((s) => s.name),
    ['已固定', '未分组', '历史方案', '活动筹备', '未分组'],
  );
});

test('saved UUID routes to its live group only, even with stale preferences and same-name groups', () => {
  const original = { id: 'guid-one', name: '历史方案', color: 'blue' };
  const copy = { ...original, id: 'guid-two' };
  const s = {
    ...state(),
    restoreClosed: true,
    archiveGroups: { [original.id]: original, [copy.id]: copy },
    archiveBindings: { 12: copy.id },
    archived: new Map([[archiveKey(board), [original]]]),
  };
  const lookalike = { id: 12, title: '历史方案', color: 'blue' };
  assert.equal(targetGroup(tab(1, board), windowIndex([], []), s, marks), null);
  assert.equal(
    targetGroup(tab(1, board), windowIndex([tab(3, board, 12)], [lookalike]), s, marks),
    null,
  );
  s.archiveBindings[11] = original.id;
  assert.equal(targetGroup(tab(1, board), windowIndex([], [groups[1], lookalike]), s, marks), 11);
  assert.equal(targetGroup(tab(2, other), windowIndex([], []), s, empty), null);
  s.archived.get(archiveKey(board)).push(copy);
  assert.equal(savedHome(board, s).ambiguous, true);
  assert.equal(targetGroup(tab(1, board), windowIndex([], [groups[1], lookalike]), s, marks), null);
  s.homeIds = { [board]: [original.id] };
  assert.equal(targetGroup(tab(1, board), windowIndex([], [groups[1], lookalike]), s, marks), null);
  s.archived.clear();
  delete s.homeIds;
  s.homes[board] = ['历史方案'];
  assert.equal(targetGroup(tab(1, board), windowIndex([], [lookalike]), s, marks), null);
});
test('a standalone tab keeps its alias and saved home without acquiring a native group/header', () => {
  const original = { id: 'uuid', name: '历史方案', color: 'blue' },
    s = { ...state(), archived: new Map([[archiveKey(board), [original]]]) };
  const t = describeTab(tab(1, board), undefined, s, marks);
  assert.equal(t.name, '准备进度明细');
  assert.equal(t.groupId, -1);
  assert.equal(t.savedHome.id, original.id);
  assert.equal(sectionsFor([t], [])[0].saved, true);
  assert.equal(closedGroupTitle(t.name, t.savedHome), '历史方案 › 准备进度明细');
  assert.equal(
    closedGroupTitle('活动排期 | 历史方案 - 飞书云文档', t.savedHome),
    '历史方案 › 活动排期 · 飞书云文档',
  );
  assert.equal(closedGroupTitle('历史方案 › 准备进度明细', t.savedHome), '历史方案 › 准备进度明细');
  assert.equal(describeTab(tab(1, board, 11), groups[1], s, marks).savedHome, null);
});
test('Feishu transport flags do not turn the same saved document into a new project', () => {
  const url = 'https://company.feishu.cn/wiki/test-doc?sheet=test1';
  assert.equal(archiveKey(url + '&chunked=false'), archiveKey(url));
  assert.notEqual(archiveKey(url), archiveKey(url.replace('test1', 'test2')));
  assert.notEqual(
    archiveKey('https://other.test/wiki/a?chunked=false'),
    archiveKey('https://other.test/wiki/a'),
  );
  assert.notEqual(archiveKey(board), archiveKey(other));
});
