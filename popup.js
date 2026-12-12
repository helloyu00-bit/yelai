import { highlightSegments, openTabOrders, orderedOpenTabs, resultAddresses, visitLabel } from './result-labels.mjs';

const $ = (id) => document.getElementById(id);
const presentation = new URLSearchParams(location.search).get('mode');
const nativePanel = presentation === 'native' && location.protocol === 'yexu:';
const nativeCall = (method, data) => window.webkit.messageHandlers.page.postMessage({method,data:data ?? {}});
const embedded = window.parent !== window;
const centered = presentation === 'palette' || presentation === 'window';
if ((embedded && presentation !== 'palette') || (!embedded && presentation === 'palette'))
  throw Error('请从 Chrome 窗口打开页序。');

const paletteToken = centered ? location.hash.slice(1) : '';

// A standby document has no active grant. Only the isolated host receives its
// nonce from the worker. Wait to read settings, request results or take focus.
if (embedded && paletteToken) {
  await new Promise(resolve => {
    function launch(event) {
      if (event.source !== window.parent || event.data?.type !== 'yexu-palette-launch' ||
          event.data.token !== paletteToken) return;
      window.removeEventListener('message', launch);
      resolve();
    }
    window.addEventListener('message', launch);
    window.parent.postMessage({ type: 'yexu-palette-loaded' }, '*');
  });
}
const savedOrder = chrome.storage.local.get(['openTabOrder', 'paletteTheme', 'triedPageSearch']).catch(() => ({}));
let owner;
if (centered) {
  const context = paletteToken && await chrome.runtime.sendMessage({ type: 'palette-context', paletteToken });
  if (!context?.ok || !Number.isInteger(context.value?.windowId)) throw Error('查找窗口已经关闭。');
  owner = context.value;
  document.documentElement.classList.add('centered');
  document.documentElement.classList.toggle('detached', presentation === 'window');
} else {
  owner = await chrome.windows.getCurrent();
  if (nativePanel) document.documentElement.classList.add('centered');
}
function applyTheme(value) {
  const picker = $('palette-theme');
  picker.value = value ?? 'pink';
  if (!picker.value) picker.value = 'pink';
  document.documentElement.dataset.theme = picker.value;
}
applyTheme((await savedOrder).paletteTheme);
chrome.storage.local.onChanged.addListener(changes => {
  if (changes.paletteTheme) applyTheme(changes.paletteTheme.newValue);
});
$('palette-theme').onchange = async event => {
  try {
    await chrome.storage.local.set({ paletteTheme: event.target.value });
  } catch {
    applyTheme(document.documentElement.dataset.theme);
    tell('主题保存失败，请重试。');
  }
};

function closeSearch(returnToSource = false) {
  if (nativePanel) {
    const restore = returnToSource ? nativeCall('focusSource').catch(() => {}) : Promise.resolve();
    void restore.then(() => nativeCall('dismiss')).catch(() => {});
    return;
  }
  if (paletteToken) {
    void chrome.runtime.sendMessage({ type: 'palette-dismiss', paletteToken }).catch(() => {});
  }
  if (embedded) window.parent.postMessage({ type: 'yexu-palette-close' }, '*');
  else window.close();
}
let model, current, section, draft;
let mode = 'search';
let revision = 0;
let noticeTimer;
async function call(type, data = {}) {
  const r = await chrome.runtime.sendMessage({ type, windowId: owner.windowId ?? owner.id, paletteToken, ...data });
  if (!r?.ok) throw Error(r?.error || '请重新打开页序。');
  return r.value;
}
function tell(text) {
  clearTimeout(noticeTimer);
  $('status').textContent = text;
  $('status').hidden = false;
  noticeTimer = setTimeout(() => {
    $('status').hidden = true;
  }, 2700);
}
const query = $('query');
const results = $('results');
const resultScroll = $('result-scroll');
const scopes = ['all', 'groups', 'open'];
const mac = navigator.platform.startsWith('Mac');
$('rename-key').textContent = mac ? '⌘R' : 'F2';
const closeShortcut = mac ? '⌘⌫' : 'Ctrl+Backspace';
const restoreShortcut = mac ? '⌘⇧T' : 'Ctrl+Shift+T';
const historyAccess = { permissions: ['history'] };
let allowHistory = false;
let rows = [], selection = -1, renderedQuery, pageCursor, nextPage;
let totalRows = 0;
// Eight rows fit on screen. Keep a second screen ready without building a long
// list for every keystroke. Subsequent batches still fill the rest of a page.
const initialRows = 16;
const batchSize = 64;
let addresses = new Map();
let resumed = owner.resume;
const initialOrder = resumed?.order ?? (await savedOrder).openTabOrder;
let openOrder = Object.hasOwn(openTabOrders, initialOrder) ? initialOrder : 'native';
let nativeRows = [];
let filter = resumed ? (resumed.scope ?? 'open') : 'all', scopedGroup, parentList = resumed?.parentView;
let copyOwner = resumed?.copiesOf, editReturn, menuRow, archiveUnavailable = false;
let navigatingRows = false, selectedByUser, keyboardNavAt = 0;
let searchRevision = 0, lookup, pendingQuery;
let choosing = false, composing = false;
let closing = false, closedTimer;
let compositionEscapeSeen = false;
let refreshTimer;
let confirmedGroupKey = '';
let enteredSettingsFromSearch = false;

function paint() {
  $('launcher').hidden = mode !== 'search';
  $('page-header').hidden = mode === 'search';
  $('heading').textContent = mode === 'edit' ? (draft?.result ? '给选中页起名' : '给当前网页起名') :
    mode === 'window' ? '以后在哪里打开' : mode === 'group' ? '移入分组' : '页序设置';
  $('editor').hidden = mode !== 'edit';
  $('window-editor').hidden = mode !== 'window';
  $('group-editor').hidden = mode !== 'group';
  $('settings').hidden = mode !== 'settings';
  $('back').hidden = mode === 'settings' && toolbar && !enteredSettingsFromSearch && !model?.triedPageSearch;
  if (!model) return;
  if (mode === 'settings') {
    $('old-names').hidden = !model.aliasCount;
    $('old-count').textContent = model.aliasCount || '';
    $('guide-help').hidden = model.triedPageSearch;
    $('history-setting').checked = allowHistory;
    $('fuzzy-groups').checked = model.fuzzyGroups;
    $('automatic').checked = model.automatic;
    const companion = model.companion;
    $('archive-note').hidden = !mac || companion?.searchIndex && companion.archive === 'ready';
    $('archive-note').textContent = companion?.searchIndex ? '正在读取 Chrome 已保存的分组。' :
      '要查已关闭的分组，请在 Mac 上运行「安装页序」，然后在 Chrome 重新加载扩展。';
    $('native-names').checked = model.nativeNames;
    const group = model.groups.find((g) => g.id === current?.groupId);
    const name = group?.title?.trim();
    const site = current?.siteGroup;
    $('site-setting').hidden = !current?.origin || !name || group?.shared;
    $('site-label').textContent = '同网站的新页面也归入「' + (name || '') + '」';
    $('site-origin').textContent = current?.origin || '';
    $('site-rule').checked = !!name && site === name;
    $('remove-site').hidden = !site || site === name;
    $('remove-site').textContent = '解除此网站与「' + (site || '') + '」的关联';
    const origin = current?.origin || '';
    $('bypass-setting').hidden = !origin;
    if (origin) {
      $('site-bypass').checked = !!model.shortcutBypassSites?.[origin];
      $('bypass-origin').textContent = '在 ' + origin + ' 将 ' + (localKey || (mac ? '⌘K' : 'Alt+K')) + ' 留给网页自身，仍可用全局快捷键唤出页序。';
    }
  }
}
async function refresh() {
  const ticket = ++revision;
  try {
    const next = await call('read-window');
    if (ticket !== revision) return;
    model = next;
    section = model.sections.find((s) => s.tabs.some((t) => t.active));
    current = section?.tabs.find((t) => t.active);
    paint();
  } catch (e) {
    tell(e.message);
  }
}
function showSearch() {
  if (editReturn) { resumed = editReturn; editReturn = undefined; }
  mode = 'search';
  draft = undefined;
  paint();
  query.focus();
  startSearch();
}

function setOptions(select, options) {
  select.replaceChildren(...options.map(({ value, label }) => new Option(label, value)));
}

function paintName(reset = true) {
  const local = draft.local, info = draft.info, marks = info.marks;
  const selected = marks.find(mark => mark.id === $('name-target').value);
  const useMark = !local && selected;
  const newBookmark = !local && !selected;
  const chooseTarget = !local && (marks.length > 1 || marks.some(mark => mark.managed));
  $('name-target').hidden = $('target-label').hidden = !chooseTarget;
  $('name-folder').hidden = $('folder-label').hidden = !newBookmark;
  $('source').textContent = local ? '仅本机' : 'Chrome 书签';
  $('current-name').textContent = draft.original;
  if (reset) {
    $('alias').value = local ? draft.alias || draft.name : useMark ? selected.title : info.alias || draft.original;
    $('alias').select();
  }
  $('alias').readOnly = !!useMark?.managed;
  $('save').textContent = local ? '保存本机名称' : useMark ? '保存书签名称' :
    marks.some(mark => mark.managed) ? '另存为个人书签' : '保存为书签';
  $('save').disabled = !!useMark?.managed;
  $('name-mode').textContent = local ? '改用 Chrome 书签' : '仅在本机起名';
  $('clear').hidden = !local || !draft.alias;
  $('fallback').textContent = local ? '名称只保存在这台电脑。' : useMark?.managed ?
    '这条书签由组织管理。可以在保存位置选择「另存为个人书签」。' :
    useMark ? '保存到「' + selected.path + '」中的原书签。' : '保存到账户的书签可以在其他电脑使用。';
}

async function editName(row) {
  if (!row) await refresh();
  if (!(row ? nameable(row) : current?.key)) { tell('这个页面暂时无法起名。'); return; }
  const target = row ? { ...row, name: row.title, result: { url: row.url, tabId: row.tabId, windowId: row.windowId } } : { ...current };
  const group = row ? { name: row.group || '', color: row.color } : section;
  if (rows[selection]) editReturn = { query: query.value, selectionKey: rows[selection].key, index: selection, scrollTop: resultScroll.scrollTop, afterEdit: true };
  try {
    const info = await call('name-details', { id: target.id, key: target.key, group: group.name, result: target.result });
    draft = { ...target, info, original: info.original || target.title || target.name, local: false };
    mode = 'edit';
    paint();
    $('heading').textContent = row ? '给选中页起名' : '给当前网页起名';
    $('edit-address').hidden = !row;
    $('edit-address').textContent = row?.url || '';
    $('group-name').textContent = group.saved ? '已存归属 · ' + group.name : group.name;
    $('group-name').style.setProperty('--group', group.color);
    const options = info.marks.map(mark => ({ value: mark.id, label: mark.title + ' · ' + mark.path + (mark.managed ? '（组织管理）' : '') }));
    if (!info.marks.some(mark => !mark.managed)) options.push({ value: '', label: '另存为个人书签' });
    setOptions($('name-target'), options);
    $('name-target').value = (info.marks.find(mark => mark.id === info.selectedId && !mark.managed) ||
      info.marks.find(mark => !mark.managed))?.id || '';
    setOptions($('name-folder'), [{ value: '', label: '其他书签 / 页序' },
      ...info.folders.map(folder => ({ value: folder.id, label: folder.path }))]);
    paintName();
    $('alias').focus();
    $('alias').select();
  } catch (error) { tell(error.message); }
}
$('edit').onclick = () => void editName();
$('name-target').onchange = () => paintName();
$('name-mode').onclick = () => { draft.local = !draft.local; paintName(); $('alias').focus(); };
async function save(name) {
  if (!draft || $('save').disabled) return;
  $('save').disabled = $('clear').disabled = true;
  try {
    const tab = { id: draft.id, key: draft.key, result: draft.result }, local = draft.local;
    if (local) await call('set-alias', { ...tab, alias: name });
    else {
      const mark = draft.info.marks.find(item => item.id === $('name-target').value);
      await call('save-name', { ...tab, choice: { expectedAlias: draft.info.alias, name,
        id: mark?.id, was: mark?.title, parentId: mark?.parentId, folderId: $('name-folder').value } });
    }
    await refresh();
    showSearch();
    tell(local ? name.trim() ? '本机名称已保存' : '已恢复默认名称' : '已保存书签名称');
  } catch (e) { tell(e.message); }
  finally { $('save').disabled = $('clear').disabled = false; }
}
$('editor').onsubmit = e => { e.preventDefault(); void save($('alias').value); };
$('clear').onclick = () => void save('');

async function previewNames() {
  const list = $('migration-list');
  try {
    const items = await call('migration-preview');
    list.replaceChildren();
    for (const { url, alias, marks } of items) {
      const row = element('div', 'migration-row');
      const label = element('strong', '', alias);
      const address = element('small', '', url);
      address.title = url;
      const select = element('select', '');
      select.setAttribute('aria-label', '为「' + alias + '」选择保存方式');
      const matching = marks.find(mark => mark.title === alias);
      const choices = [{ label: '保留本机别名' }];
      if (!marks.some(mark => !mark.managed)) choices.push({ name: alias, label: '新建个人书签 · ' + alias });
      for (const mark of marks) {
        choices.push({ mark, name: mark.title, label: '沿用「' + mark.title + '」 · ' + mark.path });
        if (!mark.managed && alias !== mark.title) choices.push({ mark, name: alias, label: '将「' +
          mark.title + '」改名为「' + alias + '」 · ' + mark.path });
      }
      setOptions(select, choices.map((choice, index) => ({ value: String(index), label: choice.label })));
      select.selectedIndex = matching ? choices.findIndex(c => c.mark === matching) : marks.length ? 0 : 1;
      const apply = element('button', 'plain', '保存');
      apply.type = 'button';
      apply.disabled = !select.selectedIndex;
      select.onchange = () => { apply.disabled = !select.selectedIndex; };
      apply.onclick = async () => {
        apply.disabled = true;
        const { mark, name } = choices[select.selectedIndex];
        try {
          await call('migrate-name', { url, choice: { expectedAlias: alias, name,
            id: mark?.id, was: mark?.title, parentId: mark?.parentId } });
          row.remove();
          await refresh();
          tell('已保存书签「' + name + '」');
        } catch (error) { apply.disabled = false; tell(error.message); }
      };
      row.append(label, address, select, apply);
      list.append(row);
    }
  } catch (error) { tell(error.message); }
}
$('old-names').ontoggle = () => { if ($('old-names').open) void previewNames(); };
const toolbar = !presentation && chrome.extension.getViews({ type: 'popup' }).includes(window);
const settingsPort = toolbar && chrome.runtime.connect({ name: 'toolbar-settings' });
if (settingsPort) settingsPort.onMessage.addListener(message => { if (message.close) window.close(); });
let localKey = '';
function tryPageSearch() {
  if (presentation || (toolbar && (enteredSettingsFromSearch || model?.triedPageSearch))) {
    if (toolbar) document.documentElement.classList.add('toolbar-popup');
    showSearch();
    return;
  }
  void call('try-search').catch(error => { if (!toolbar) tell(error.message); });
}
$('back').onclick = () => {
  if (mode === 'settings' && toolbar && !enteredSettingsFromSearch && !model?.triedPageSearch) tryPageSearch();
  else showSearch();
};
$('try-search').onclick = tryPageSearch;
$('bind-search').onclick = () => $('shortcuts').click();
document.addEventListener('keydown', event => {
  if (!toolbar || mode !== 'settings' || !localKey || event.repeat || event.isComposing) return;
  const modifiers = (event.ctrlKey ? 'ctrl+' : '') + (event.altKey ? 'alt+' : '') +
    (event.shiftKey ? 'shift+' : '') + (event.metaKey ? 'cmd+' : '');
  const key = event.code.startsWith('Key') ? event.code.slice(3).toLowerCase() : event.key.toLowerCase();
  const tokens = localKey.toLowerCase().replace(/⌃|control/g, 'ctrl+').replace(/⌥|option/g, 'alt+')
    .replace(/⇧/g, 'shift+').replace(/⌘|command/g, 'cmd+').replace(/\s/g, '').split('+').filter(Boolean);
  if ((modifiers + key).split('+').sort().join('+') !== tokens.sort().join('+')) return;
  event.preventDefault();
  tryPageSearch();
});
function showSettings() {
  mode = 'settings';
  paint();
  void refresh();
  void chrome.commands.getAll().then((cmds) => {
    const shortcut = (name) => cmds.find((c) => c.name === name)?.shortcut;
    const globalKey = shortcut('find-page-global');
    localKey = shortcut('find-page') || '';
    $('launch-key').textContent = localKey || '未设置';
    $('guide-title').textContent = localKey ? '按 ' + localKey + ' 找一页' : '用快捷键找页面';
    $('guide-help').textContent = localKey ? '输几个字，按回车打开。' : '给「在当前窗口中央查找页面」选一个顺手的组合键。';
    $('bind-search').hidden = !!localKey;
    $('download-key').textContent = shortcut('open-download-folder') || '未设置';
    $('global-key').textContent = globalKey || '未设置';
    $('previous-key').textContent = shortcut('previous-tab') || '未设置';
    const needsGlobalKey = mac && !globalKey;
    $('shortcuts').textContent = needsGlobalKey ? '设置 ⇧⌘K' : '修改快捷键';
    $('shortcuts').title = needsGlobalKey
      ? '在「从任意应用唤出页序」一行录入 ⇧⌘K，并确认范围为全局'
      : '修改 Chrome 快捷键';
  });
}
$('settings-button').onclick = () => {
  enteredSettingsFromSearch = true;
  showSettings();
  $('back').focus();
};
$('shortcuts').onclick = () =>
  chrome.tabs.create({ windowId: owner.windowId ?? owner.id, url: 'chrome://extensions/shortcuts' });
for (const [id, name] of [
  ['fuzzy-groups', 'fuzzyGroups'],
  ['automatic', 'automatic'],
  ['native-names', 'nativeNames'],
]) {
  $(id).onchange = async (e) => {
    const input = e.currentTarget;
    input.disabled = true;
    try {
      await call('setting', { name, value: input.checked });
      await refresh();
    } catch (error) {
      tell(error.message);
      await refresh();
    } finally {
      input.disabled = false;
    }
  };
}
async function siteRule(enable) {
  if (!current) return;
  try {
    await call('site-rule', { id: current.id, key: current.key, groupId: current.groupId, enable });
    await refresh();
  } catch (e) {
    tell(e.message);
    await refresh();
  }
}
$('site-rule').onchange = (e) => void siteRule(e.currentTarget.checked);
$('remove-site').onclick = () => void siteRule(false);
$('site-bypass').onchange = async (e) => {
  if (!current?.origin) return;
  const input = e.currentTarget;
  input.disabled = true;
  try {
    await call('shortcut-bypass', { origin: current.origin, bypass: input.checked });
    await refresh();
  } catch (error) {
    tell(error.message);
    await refresh();
  } finally {
    input.disabled = false;
  }
};
chrome.runtime.onMessage.addListener((m, sender) => {
  if (sender.id !== chrome.runtime.id || m.type !== 'window-changed') return;
  if (mode === 'settings') void refresh();
  if (mode !== 'search') return;
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    if (mode === 'search' && !choosing && !closing && !composing) startSearch();
  }, 100);
});

window.addEventListener('focus', () => {
  if (mode === 'settings') void refresh();
});

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text) node.textContent = text;
  return node;
}

function fillHighlighted(node, text, queryText, prefix = '') {
  const value = String(text || '');
  const segments = queryText ? highlightSegments(value, queryText) : null;
  if (!segments) {
    node.textContent = prefix + value;
    return;
  }
  node.replaceChildren();
  if (prefix) node.append(prefix);
  for (const seg of segments) {
    if (seg.hit) {
      const mark = document.createElement('mark');
      mark.textContent = seg.text;
      node.append(mark);
    } else node.append(seg.text);
  }
}

const iconCacheNodes = new Map();
const loadingIcons = new WeakSet();
function loadPageIcon(wrapper, url) {
  if (wrapper.dataset.iconLoaded === url || loadingIcons.has(wrapper)) return;
  loadingIcons.add(wrapper);
  const icon = new Image(18, 18);
  icon.alt = '';
  const finish = () => loadingIcons.delete(wrapper);
  icon.onerror = finish;
  icon.onload = () => {
    finish();
    wrapper.dataset.iconLoaded = url;
    wrapper.replaceChildren(icon);
  };
  if (nativePanel) {
    nativeCall('icon', { url }).then(src => {
      if (src) icon.src = src;
      else finish();
    }).catch(finish);
  } else {
    const local = new URL(chrome.runtime.getURL('/_favicon/'));
    local.searchParams.set('pageUrl', url);
    local.searchParams.set('size', '32');
    icon.src = local.href;
  }
}

const deferredIconUrls = new WeakMap();
const nearbyIcons = new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting || !target.isConnected) continue;
    const url = deferredIconUrls.get(target);
    if (!url) continue;
    nearbyIcons.unobserve(target);
    deferredIconUrls.delete(target);
    loadPageIcon(target, url);
  }
}, { root: resultScroll, rootMargin: '64px 0px' });

function pageIcon(row, index) {
  const kind = row.open ? '1' : row.source === '书签' ? '2' : '0';
  const cacheKey = /^https?:\/\//i.test(row.url) ? row.key + '\0' + row.url + '\0' + kind : '';
  const reusable = cacheKey && iconCacheNodes.get(cacheKey);
  if (reusable && !reusable.isConnected) {
    if (reusable.dataset.iconLoaded !== row.url) {
      if (index < 8) loadPageIcon(reusable, row.url);
      else {
        deferredIconUrls.set(reusable, row.url);
        nearbyIcons.observe(reusable);
      }
    }
    return reusable;
  }
  const wrapper = element('span', 'page-icon');
  wrapper.setAttribute('aria-hidden', 'true');
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  const shape = document.createElementNS(ns, 'path');
  const tab = 'M4 6.5h16v12H4z M4 10h16';
  const bookmark = 'M7 4.5h10v15l-5-3.5-5 3.5z';
  const clock = 'M12 4a8 8 0 1 1-.1 0z M12 7.5V12l3 2';
  shape.setAttribute('d', row.open ? tab : row.source === '书签' ? bookmark : clock);
  svg.append(shape);
  wrapper.append(svg);
  if (/^https?:\/\//i.test(row.url)) {
    if (cacheKey) {
      if (iconCacheNodes.size >= 240) iconCacheNodes.delete(iconCacheNodes.keys().next().value);
      iconCacheNodes.set(cacheKey, wrapper);
    }
    // The default panel fits eight rows. Reveal those immediately, then follow scrolling.
    if (index < 8) loadPageIcon(wrapper, row.url);
    else {
      deferredIconUrls.set(wrapper, row.url);
      nearbyIcons.observe(wrapper);
    }
  }
  return wrapper;
}

function showVisit(time, value, opening = false) {
  const label = visitLabel(value);
  time.textContent = label?.short ?? '—';
  time.title = label ? (opening ? '打开时间 ' : '上次访问 ') + label.full :
    opening ? '这张标签的打开时间未记录' : '暂无访问记录';
  time.setAttribute('aria-label', time.title);
  if (label) time.dateTime = label.iso;
}

// A bookmark name or alias can match even when the history search text does not.
// Fetch exact-URL visits only for visible rows in this palette with history access.
const visitQueries = new Map();
const visibleTimes = new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting || !target.isConnected || !allowHistory || !chrome.history) continue;
    visibleTimes.unobserve(target);
    const url = target.dataset.visitUrl;
    if (!visitQueries.has(url)) {
      visitQueries.set(url, chrome.history.getVisits({ url })
        .then(visits => visits.reduce((latest, v) => Math.max(latest, v.visitTime || 0), 0))
        .catch(() => 0));
    }
    void visitQueries.get(url).then(latest => {
      if (allowHistory && target.isConnected && latest > (Date.parse(target.dateTime) || 0))
        showVisit(target, latest);
    });
  }
}, { root: resultScroll });

function renderRow(row, index, address, existingNode) {
  const openScope = filter === 'open';
  const qText = query.value.trim();
  const option = existingNode || element('div', '');
  option.className = (openScope ? 'result open-tab-row' : 'result') +
    (row.recentlyClosed && !rows[index-1]?.recentlyClosed ? ' recent-start' : '');
  option.id = 'page-option-' + index;
  option.dataset.index = String(index);
  option.dataset.rowKey = row.key;
  option.setAttribute('role', 'option');
  const label = element('div', 'result-label');
  const title = element('div', 'result-title');
  fillHighlighted(title, row.title, qText);
  title.title = row.title;
  const detail = element('div', 'result-detail');
  if (row.group && !scopedGroup) {
    const group = element('span', 'group');
    fillHighlighted(group, row.group, qText);
    group.style.setProperty('--dot', row.color || 'var(--dim)');
    detail.append(group);
  }
  if (row.audible) detail.append(element('span', 'audible-badge', '正在播放'));
  if (row.windowName) detail.append(element('span', 'location', row.windowName + '窗口'));
  if (row.matchedOriginal) {
    const orig = element('span', 'original-name');
    fillHighlighted(orig, row.matchedOriginal, qText, '原名 · ');
    detail.append(orig);
  }
  if (row.matchedFolder) {
    const folder = element('span', 'folder-hint');
    fillHighlighted(folder, row.matchedFolder, qText, '文件夹 · ');
    detail.append(folder);
  }
  if (row.kind === 'downloads') detail.append(element('span', 'domain', 'Chrome 设置的下载位置'));
  if (address) detail.append(element('span', 'domain', address));
  const location = openScope ? row.tabLocation : row.otherWindow ? '其他窗口' : '';
  if (location) detail.append(element('span', 'location', location));
  if (openScope && row.pinned) detail.append(element('span', 'location', '已固定'));
  const action = element('span', 'result-action', row.current ? '当前页' : row.open ? '切换' : row.recentlyClosed ? '重新打开' : '打开');
  if (row.open && !row.current) action.classList.add('can-switch');
  const trailing = element('div', 'result-meta');
  const time = element('time', 'result-time');
  const opening = openScope && openTabOrders[openOrder].by === 'openedAt';
  showVisit(time, opening ? row.openedAt : row.lastAccessed, opening);
  if (!openScope && !row.historyMatched && /^https?:\/\//i.test(row.url)) {
    time.dataset.visitUrl = row.url;
    if (allowHistory) visibleTimes.observe(time);
  }
  if (row.kind === 'downloads') action.textContent = mac ? '访达' : /^Win/.test(navigator.platform) ? '文件资源管理器' : '文件管理器';
  else trailing.append(time);
  if (merged(row)) {
    const copies = element('button', 'copies-button', row.copies + ' 张已打开');
    copies.type = 'button';
    copies.tabIndex = -1;
    copies.title = '→ 查看各张标签，回车直接切换';
    copies.setAttribute('aria-label', '查看已打开的 ' + row.copies + ' 张标签');
    trailing.append(copies);
  } else if (!openScope || row.current) trailing.append(action);
  label.append(title, detail);
  option.title = row.url || row.title;
  option.setAttribute('aria-posinset', String(index + 1));
  option.setAttribute('aria-setsize', String(totalRows));
  const oldIcon = existingNode?.querySelector('.page-icon');
  let icon;
  if (row.kind === 'downloads') {
    icon = element('span', 'group-icon');
    icon.style.setProperty('--dot', 'var(--accent)');
    icon.setAttribute('aria-hidden', 'true');
  } else if (oldIcon && oldIcon.dataset.iconLoaded === row.url) {
    icon = oldIcon;
  } else {
    oldIcon?.remove();
    icon = pageIcon(row, index);
  }
  const tools = element('div', 'row-tools');
  if (nameable(row)) {
    const more = element('button', 'row-more', '⋯');
    more.type = 'button';
    more.tabIndex = -1;
    more.setAttribute('aria-label', '页面操作');
    more.setAttribute('aria-haspopup', 'menu');
    more.title = '页面操作（Shift+F10）';
    tools.append(more);
  }
  if (merged(row)) tools.append(detailButton('查看已打开的 ' + row.copies + ' 张标签'));
  else if (canClose(row)) {
    const close = element('button', 'close-tab');
    close.type = 'button';
    close.tabIndex = -1;
    close.title = '关闭此标签页（' + closeShortcut + '）';
    close.setAttribute('aria-label', '关闭标签页「' + row.title + '」');
    close.setAttribute('aria-keyshortcuts', mac ? 'Meta+Backspace' : 'Control+Backspace');
    close.innerHTML = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15"/></svg>';
    tools.append(close);
  }
  option.replaceChildren(icon, label, trailing, ...(tools.childElementCount ? [tools] : []));
  return option;
}

function select(index, scroll = false) {
  if (index >= results.childElementCount) appendBatch(index + 1);
  results.children[selection]?.setAttribute('aria-selected', 'false');
  selection = index;
  syncCloseHint(rows[index]);
  const option = results.children[selection];
  paintResultActions();
  if (!option) {
    query.removeAttribute('aria-activedescendant');
    return;
  }
  option.setAttribute('aria-selected', 'true');
  query.setAttribute('aria-activedescendant', option.id);
  if (scroll) option.scrollIntoView({ block: 'nearest' });
}

function searchKey() {
  return JSON.stringify([filter, scopedGroup?.key, copyOwner?.key, query.value]);
}
function listingGroups() {
  return filter === 'groups' && !scopedGroup;
}

const sortMenu = $('sort-menu');
const sortButton = $('sort-options');
const sortShortcut = mac ? '⌥S' : 'Alt+S';
sortButton.title = '选择排序方式（' + sortShortcut + '）';
sortButton.setAttribute('aria-keyshortcuts', 'Alt+S');
for (const [mode, order] of Object.entries(openTabOrders)) {
  if (mode === 'visit-desc' || mode === 'open-desc') {
    const line = document.createElement('div');
    line.setAttribute('role', 'separator');
    sortMenu.append(line);
  }
  const item = element('button', '', order.label);
  item.type = 'button';
  item.tabIndex = -1;
  item.dataset.order = mode;
  item.setAttribute('role', 'menuitemradio');
  item.onclick = () => changeOrder(mode);
  sortMenu.append(item);
}
function paintOrder() {
  const order = openTabOrders[openOrder];
  $('sort-column').textContent = order.by === 'openedAt' ? '打开时间' : '上次访问';
  $('sort-direction').textContent = openOrder === 'native' ? '↕' : order.direction < 0 ? '↓' : '↑';
  const hint = '当前为' + order.label + '，点击切换为' + openTabOrders[order.next].label;
  $('cycle-sort').title = hint;
  $('cycle-sort').setAttribute('aria-label', hint);
  $('cycle-sort').dataset.active = String(openOrder !== 'native');
  for (const item of sortMenu.querySelectorAll('button'))
    item.setAttribute('aria-checked', String(item.dataset.order === openOrder));
}
function hideSortMenu() {
  sortMenu.hidden = true;
  sortButton.setAttribute('aria-expanded', 'false');
}
function showSortMenu() {
  sortMenu.hidden = false;
  sortButton.setAttribute('aria-expanded', 'true');
  sortMenu.querySelector('[aria-checked="true"]').focus();
}
function changeOrder(mode) {
  hideSortMenu();
  query.focus({ preventScroll: true });
  if (filter !== 'open' || mode === openOrder) return;
  openOrder = mode;
  navigatingRows = false;
  paintOrder();
  if (renderedQuery === searchKey()) paintResults(nativeRows, renderedQuery, true);
  void chrome.storage.local.set({ openTabOrder: mode }).catch(() => tell('这次排序已生效，偏好未能保存。'));
}
$('cycle-sort').onclick = () => changeOrder(openTabOrders[openOrder].next);
sortButton.onclick = () => {
  if (sortMenu.hidden) showSortMenu();
  else { hideSortMenu(); query.focus(); }
};
sortMenu.onkeydown = event => {
  if (event.isComposing || event.keyCode === 229) return;
  const items = [...sortMenu.querySelectorAll('button')];
  let index = items.indexOf(document.activeElement);
  switch (event.key) {
    case 'ArrowDown': index = (index + 1) % items.length; break;
    case 'ArrowUp': index = (index + items.length - 1) % items.length; break;
    case 'Home': index = 0; break;
    case 'End': index = items.length - 1; break;
    case 'Escape': case 'Tab':
      event.preventDefault(); event.stopPropagation();
      hideSortMenu(); query.focus(); return;
    default: return;
  }
  event.preventDefault();
  items[index].focus();
};
document.addEventListener('pointerdown', event => {
  if (!sortMenu.hidden && !$('open-sort').contains(event.target)) hideSortMenu();
});
sortMenu.addEventListener('focusout', event => {
  if (event.relatedTarget && !sortMenu.contains(event.relatedTarget) && event.relatedTarget !== sortButton)
    hideSortMenu();
});
sortMenu.addEventListener('pointermove', event => aimMenu(sortMenu, event));
$('row-menu').addEventListener('pointermove', event => aimMenu($('row-menu'), event));

function paintScope() {
  $('launcher').dataset.scope = filter;
  $('open-sort').hidden = filter !== 'open';
  if (filter === 'open' || listingGroups()) $('visit-heading').hidden = true;
  if (filter !== 'open') hideSortMenu();
  const detail = scopedGroup || copyOwner;
  const parent = detail ? (parentList?.filter ?? (copyOwner ? 'all' : 'groups')) : filter;
  for (const scope of scopes) $(scope + '-filter').setAttribute('aria-pressed', String(scope === parent));
  const crumb = $('group-crumb');
  crumb.hidden = !detail;
  $('scope-key').hidden = !!detail;
  $('back-hint').hidden = !detail;
  if (detail) {
    const name = scopedGroup ? scopedGroup.name : copyOwner.title;
    const back = parent === 'groups' ? '返回分组列表' : '返回搜索结果';
    $('scope-name').textContent = name;
    crumb.style.setProperty('--dot', scopedGroup ? (scopedGroup.color || 'var(--dim)') : 'var(--switch-ink)');
    crumb.title = '← ' + back;
    crumb.setAttribute('aria-label', back + '，当前：' + name);
  }
  syncCloseHint(rows[selection]);
  if (filter === 'open') query.setAttribute('aria-description', '上下键选择，回车切换，' + closeShortcut + ' 关闭选中的标签页，' + sortShortcut + ' 选择排序方式');
  else query.removeAttribute('aria-description');
  paintResultActions();
  query.placeholder = copyOwner ? '筛选这些标签页' : scopedGroup ? '搜索组内页面' : listingGroups() ? '搜索分组' :
    filter === 'open' ? '搜索已打开的标签页' : '搜索页面、别名或分组';
  query.setAttribute('aria-label', query.placeholder);
}
function changeScope(nextFilter, group, text, copies) {
  hideRowMenu();
  copyOwner = copies;
  if (parentList && !group && !copies && nextFilter !== parentList.filter) parentList = undefined;
  resumed = undefined;
  selectedByUser = undefined;
  $('closed-notice').hidden = true;
  navigatingRows = false;
  filter = nextFilter;
  scopedGroup = group;
  query.value = text;
  paintScope();
  query.focus({ preventScroll: true });
  startSearch();
}
function backToList() {
  const source = parentList;
  changeScope(source?.filter || 'groups', undefined, source?.query ?? '');
  if (source) selectedByUser = searchKey();
}
for (const scope of scopes) {
  $(scope + '-filter').onclick = () => {
    if ((scopedGroup || copyOwner) && scope === parentList?.filter) backToList();
    else if (scope !== filter || scopedGroup || copyOwner) changeScope(scope, undefined, query.value);
    else query.focus();
  };
}
$('group-crumb').onclick = backToList;
function actionGroup() {
  if (scopedGroup) return scopedGroup;
  return renderedQuery === searchKey() && (listingGroups() || rows[selection]?.kind === 'group') ? rows[selection] : null;
}
function paintResultActions() {
  const row = renderedQuery === searchKey() ? rows[selection] : undefined;
  $('copy-hint').hidden = listingGroups() || !row?.url;
  const group = actionGroup();
  if (confirmedGroupKey && confirmedGroupKey !== group?.key) confirmedGroupKey = '';
  const enters = listingGroups() || hasDetails(row);
  $('action-hint-key').textContent = enters ? '→' : '↵';
  const pageAction = filter === 'open' || row?.open ? '切换' : '打开';
  $('action-hint-label').textContent = enters ? '进入' : (scopedGroup || filter === 'open') ? pageAction : '确认';
  $('open-group').hidden = !group;
  if (!group) return;
  const confirming = confirmedGroupKey === group.key;
  const label = group.live ? '切到分组' :
    confirming ? '确认打开 ' + (group.pendingCount || group.total) + ' 页' :
    Number.isInteger(group.total) && group.total > 0 ? '打开组内 ' + group.total + ' 页' : '打开组内页面';
  $('group-action-label').textContent = label;
  $('open-group').dataset.confirm = String(confirming);
  $('open-group').disabled = !group.live && group.total === 0;
  $('open-group').title = group.live ? '切换到「' + group.name + '」' : '只打开还没开的成员，原存档保留';
}
async function openGroup(group) {
  if (!group || choosing || (!group.live && group.total === 0)) return;
  const confirmed = confirmedGroupKey === group.key;
  choosing = true;
  try {
    const reply = await call('open-group', { groupKey: group.key, confirmed });
    if (reply?.confirmRequired) {
      choosing = false;
      confirmedGroupKey = group.key;
      group.pendingCount = reply.count;
      paintResultActions();
      tell('将新打开 ' + reply.count + ' 张网页，再按一次确认打开。');
      return;
    }
    confirmedGroupKey = '';
    closeSearch();
  } catch (error) {
    choosing = false;
    confirmedGroupKey = '';
    tell(error.message);
    startSearch();
  }
}
$('open-group').onclick = () => void openGroup(actionGroup());
$('dedupe-tabs').onclick = async () => {
  if (choosing || closing) return;
  closing = true;
  try {
    const res = await call('close-duplicate-tabs');
    startSearch(true);
    tell(res?.closed ? '已关闭 ' + res.closed + ' 张重复标签页' : '没有可关闭的重复标签页');
  } catch (error) {
    tell(error.message);
  } finally {
    closing = false;
    query.focus({ preventScroll: true });
  }
};

function detailButton(label) {
  const button = element('button', 'detail-button');
  button.type = 'button';
  button.tabIndex = -1;
  button.title = label + '（→）';
  button.setAttribute('aria-label', label);
  button.setAttribute('aria-keyshortcuts', 'ArrowRight');
  button.innerHTML = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m7.5 4 6 6-6 6"/></svg>';
  return button;
}

function renderGroup(group, index, existingNode) {
  const option = existingNode || element('div', '');
  option.className = 'result group-row';
  option.id = 'page-option-' + index;
  option.dataset.index = String(index);
  option.dataset.rowKey = 'group:' + group.key;
  option.setAttribute('role', 'option');
  const icon = element('span', 'group-icon');
  icon.style.setProperty('--dot', group.color || 'var(--dim)');
  icon.setAttribute('aria-hidden', 'true');
  const label = element('div', 'result-label');
  const detail = element('div', 'result-detail');
  const counts = [];
  if (!group.live) counts.push('已保存');
  if (Number.isInteger(group.total) && (group.total !== group.openCount || !group.live))
    counts.push(group.total + ' 页');
  if (group.live || group.openCount > 0) counts.push(group.openCount + ' 页已打开');
  if (group.context) counts.push(group.context);
  detail.append(element('span', 'group-context', counts.join(' · ')));
  const titleNode = element('div', 'result-title');
  fillHighlighted(titleNode, group.name, query.value.trim());
  label.append(titleNode, detail);
  const tools = element('div', 'row-tools');
  tools.append(detailButton('查看「' + group.name + '」内的页面'));
  option.replaceChildren(icon, label, tools);
  return option;
}

function renderRange(start, end, reusableByKey) {
  const list = document.createDocumentFragment();
  for (let index = start; index < end; index++) {
    const row = rows[index];
    const isGroup = listingGroups() || row.kind === 'group';
    const rKey = isGroup ? 'group:' + row.key : row.key;
    const reused = reusableByKey?.get(rKey);
    if (reused) reusableByKey.delete(rKey);
    list.append(isGroup
      ? renderGroup(row, index, reused)
      : renderRow(row, index, row.displayAddress ?? addresses.get(row.key), reused));
  }
  return list;
}
async function ensureRows(minimum) {
  while (minimum > rows.length && rows.length < totalRows && pageCursor) {
    const cursor = pageCursor;
    const ticket = searchRevision;
    nextPage ??= call('search-slice', { cursor, offset: rows.length }).then(reply => {
      if (pageCursor !== cursor || ticket !== searchRevision) return false;
      if (!reply?.rows?.length) { startSearch(true); return false; }
      rows.push(...reply.rows);
      return true;
    }).catch(error => { tell(error.message); return false; });
    const request = nextPage;
    const appended = await request;
    if (nextPage === request) nextPage = undefined;
    if (!appended) return false;
  }
  return true;
}
function appendBatch(minimum) {
  const start = results.childElementCount;
  const end = Math.min(rows.length, Math.max(minimum, start + batchSize));
  if (start < end) results.append(renderRange(start, end));
}
resultScroll.addEventListener('scroll', () => {
  if (renderedQuery === searchKey() && resultScroll.scrollHeight - resultScroll.scrollTop < resultScroll.clientHeight * 1.5)
    void ensureRows(Math.min(totalRows, results.childElementCount + batchSize)).then(ok => { if (ok) appendBatch(results.childElementCount + 1); });
}, { passive: true });

function sameRow(a, b) {
  if (!b) return false;
  const fields = Object.keys(a);
  return fields.length === Object.keys(b).length && fields.every(field => a[field] === b[field]);
}
function paintResults(response, key, resetPosition = false, stage = '') {
  const previousRows = rows, previousTotal = totalRows, previousAddresses = addresses;
  const items = Array.isArray(response) ? response : response.rows;
  totalRows = response.total ?? items.length;
  pageCursor = response.cursor;
  nextPage = undefined;
  const sameSearch = !resetPosition && renderedQuery === key;
  const previousScroll = sameSearch ? resultScroll.scrollTop : 0;
  const returning = !scopedGroup && !copyOwner && parentList?.filter === filter && parentList.query === query.value ? parentList : undefined;
  const continuation = resumed?.query === query.value ? resumed : undefined;
  resumed = undefined;
  if (returning) parentList = undefined;
  const selectedKey = continuation?.selectionKey ?? returning?.groupKey ?? (sameSearch && (stage !== 'complete' || selectedByUser === key) ? rows[selection]?.key : undefined);
  const oldIndex = continuation?.index ?? selection;
  renderedQuery = key;
  nativeRows = filter === 'open' ? items : [];
  rows = filter === 'open' ? orderedOpenTabs(nativeRows, openOrder) : items;
  addresses = listingGroups() || pageCursor ? new Map() : resultAddresses(rows);
  let next = selectedKey ? rows.findIndex(row => row.key === selectedKey) : -1;
  if (next < 0 && (sameSearch || continuation) && filter === 'open')
    next = Math.min(oldIndex, rows.length - 1);
  const retained = sameSearch ? results.childElementCount : 0;
  const throughSelection = next + (continuation || returning ? initialRows : 1);
  const count = Math.min(rows.length, Math.max(initialRows, retained, throughSelection));
  // History and saved groups arrive after local results. Keep the visible DOM,
  // icons and observers when only the unseen tail changed.
  const unchanged = sameSearch && stage === 'complete' && totalRows === previousTotal &&
    count === retained && rows.slice(0, count).every((row, i) =>
      sameRow(row, previousRows[i]) && addresses.get(row.key) === previousAddresses.get(row.key));
  if (!unchanged) {
    nearbyIcons.disconnect();
    visibleTimes.disconnect();
    results.children[selection]?.setAttribute('aria-selected', 'false');
    const reusableByKey = new Map();
    for (const child of results.children) {
      if (child.dataset.rowKey && !reusableByKey.has(child.dataset.rowKey))
        reusableByKey.set(child.dataset.rowKey, child);
    }
    results.replaceChildren(renderRange(0, count, reusableByKey));
  }
  if (listingGroups()) $('list-title').textContent = '分组';
  else if (filter === 'open') $('list-title').textContent = copyOwner ? '同一页面的标签' : '已打开';
  else if (scopedGroup) $('list-title').textContent = '组内页面';
  else $('list-title').textContent = query.value.trim() ? '搜索结果' : '最近使用';
  $('result-count').textContent = filter === 'open' ? rows.length + ' 张' : totalRows ? totalRows + ' 项' : '';
  if (filter === 'open' && !copyOwner && !query.value.trim()) {
    const urlCounts = new Map();
    let closableDupes = 0;
    for (const r of rows) {
      const k = r.url || r.key;
      const prev = urlCounts.get(k) || 0;
      urlCounts.set(k, prev + 1);
      if (prev >= 1 && !r.pinned && !r.current && !r.audible) closableDupes++;
    }
    $('dedupe-tabs').hidden = closableDupes < 1;
    if (closableDupes > 0) $('dedupe-tabs').textContent = '关闭重复 ' + closableDupes + ' 张';
  } else {
    $('dedupe-tabs').hidden = true;
  }
  $('visit-heading').hidden = filter === 'open' || listingGroups() || !rows.length;
  $('empty').hidden = rows.length > 0;
  if (listingGroups()) $('empty-title').textContent = query.value.trim() ? '没有找到匹配的分组' : '暂无分组';
  else if (filter === 'open') $('empty-title').textContent = query.value.trim() ? '已打开的标签页中没有匹配项' : '暂无已打开的标签页';
  else if (scopedGroup) $('empty-title').textContent = query.value.trim() ? '没有匹配的组内页面' : '暂无可显示的组内页面';
  else $('empty-title').textContent = query.value.trim() ? '没有找到匹配的页面' : '暂无最近使用的标签页';
  if (!rows.length && stage === 'partial') $('empty-title').textContent = '正在查找更多页面…';
  $('history-action').hidden = stage === 'partial' || filter !== 'all' || allowHistory || !query.value.trim();
  resultScroll.scrollTop = continuation?.scrollTop ?? (returning && next >= 0 ? returning.scrollTop : sameSearch ? previousScroll : 0);
  if (continuation) navigatingRows = true;
  select(next >= 0 ? next : rows.length ? 0 : -1, !!(continuation || returning) && next >= 0);
  if (continuation && !continuation.afterEdit) showClosedNotice();
  $('archive-help').hidden = !archiveUnavailable || !listingGroups() || !!rows.length;
}

async function paintPageReply(reply, key, ticket, stage) {
  if (ticket !== searchRevision || searchKey() !== key) return;
  const same = renderedQuery === key;
  const anchor = resumed?.selectionKey || (parentList?.query === query.value && parentList?.groupKey) ||
    (same && (stage !== 'complete' || selectedByUser === key) && rows[selection]?.key);
  const visible = same ? results.childElementCount : 0;
  if (reply.cursor && (visible > reply.rows.length || (anchor && !reply.rows.some(row => row.key === anchor)))) {
    const tail = await call('search-slice', { cursor: reply.cursor, offset: reply.rows.length, restore: { key: anchor, visible } });
    if (ticket !== searchRevision || searchKey() !== key || !tail) return;
    reply.rows = reply.rows.concat(tail.rows);
  }
  paintResults(reply, key, false, stage);
}

function startSearch(force = false) {
  const text = query.value;
  const key = searchKey();
  if (key !== renderedQuery) hideRowMenu();
  if (!force && pendingQuery === key) return;
  pendingQuery = key;
  const ticket = ++searchRevision;
  $('clear-query').hidden = !text;
  paintResultActions();
  const groupKey = scopedGroup?.key;
  let request;
  if (!groupKey && filter === 'all' && text.trim()) {
    request = call('search-first', { query: text, paged: true }).then(async first => {
      if (ticket !== searchRevision || searchKey() !== key) return;
      await paintPageReply(first, key, ticket, first.more ? 'partial' : '');
      if (!first.more || ticket !== searchRevision || searchKey() !== key) return;
      const combined = await call('search-pages', { query: text, paged: true });
      await paintPageReply(combined, key, ticket, 'complete');
    });
  } else if (listingGroups()) request = call('search-groups', { query: text, withStatus: true }).then(reply => {
    archiveUnavailable = mac && reply.archiveUnavailable;
    return reply.rows;
  });
  else if (groupKey) request = call('group-members', { groupKey, query: text });
  else request = call(listingGroups() ? 'search-groups' : filter === 'open' ? 'search-open-tabs' : 'search-pages', { query: text, copiesOf: copyOwner?.key });
  lookup = request.then(reply => {
      if (ticket !== searchRevision || searchKey() !== key) return;
      if (groupKey) {
        if (!reply?.group) {
          backToList();
          tell('这个分组已关闭或移除。');
          return;
        }
        scopedGroup = reply.group;
        paintScope();
        paintResults(reply.rows, key);
      } else if (reply) paintResults(reply, key);
    })
    .catch(e => {
      if (ticket !== searchRevision) return;
      if (renderedQuery !== key || !rows.length) paintResults([], key);
      tell(e.message);
    })
    .finally(() => { if (ticket === searchRevision) pendingQuery = undefined; });
}

async function choose(row, key) {
  if (!row || choosing || closing || key !== searchKey()) return;
  if (listingGroups() || row.kind === 'group') {
    enterDetails(row);
    return;
  }
  choosing = true;
  const choice = { key: row.key, url: row.url, tabId: row.tabId, windowId: row.windowId };
  try {
    if (row.kind === 'downloads') {
      if (nativePanel) await call('open-downloads');
      else if (await chrome.permissions.request({ permissions: ['downloads'] })) chrome.downloads.showDefaultFolder();
      else { choosing = false; tell('需要下载权限才能打开文件夹。'); return; }
    } else if (scopedGroup) await call('choose-group-page', { groupKey: scopedGroup.key, choice });
    else if (filter === 'open') await call('choose-open-tab', { choice });
    else await call('choose-page', { choice });
    closeSearch();
  } catch (e) {
    choosing = false;
    tell(e.message);
    startSearch();
  }
}

function showClosedNotice() {
  const notice = $('closed-notice');
  clearTimeout(closedTimer);
  notice.textContent = '已关闭 · ' + restoreShortcut + ' 恢复';
  notice.hidden = false;
  closedTimer = setTimeout(() => { notice.hidden = true; }, 3000);
}

function nameable(row) { return !!row?.url && /^https?:\/\//i.test(row.url); }
function merged(row) { return filter === 'all' && row?.copies > 1; }
function hasDetails(row) {
  return !!row && (listingGroups() || row.kind === 'group' || merged(row));
}
function enterDetails(row) {
  if (!hasDetails(row) || renderedQuery !== searchKey()) return;
  parentList = { filter, query: query.value, groupKey: row.key, scrollTop: resultScroll.scrollTop };
  if (merged(row)) changeScope('open', undefined, '', { key: row.key, title: row.title });
  else changeScope('groups', row, '');
}
function hideRowMenu(focus = false) {
  $('row-menu').hidden = true;
  menuRow = undefined;
  if (focus) query.focus({ preventScroll: true });
}
function showRowMenu(index, point) {
  const row = rows[index];
  if (!nameable(row) || renderedQuery !== searchKey()) return;
  select(index);
  selectedByUser = renderedQuery;
  menuRow = row;
  const button = results.children[index]?.querySelector('.row-more');
  if (!button && !point) return;
  const menu = $('row-menu');
  const rect = button?.getBoundingClientRect();
  $('window-result').textContent = row.windowName ? '更改打开窗口' : row.liveWindowName ? '以后在「' + row.liveWindowName + '」窗口打开' : '以后在这个窗口打开';
  $('forget-result').hidden = !row.localVisit;
  menu.hidden = false;
  const width = menu.offsetWidth, height = menu.offsetHeight;
  const anchorX = point ? point.x : rect.right - width;
  const anchorY = point ? point.y : rect.bottom;
  menu.style.left = Math.max(4, Math.min(anchorX, innerWidth - width - 4)) + 'px';
  const below = point ? anchorY + height < innerHeight : rect.bottom + height < innerHeight;
  menu.style.top = (below ? anchorY : (point ? point.y - height : rect.top - height)) + 'px';
  $('name-result').focus({ preventScroll: true });
}
function aimMenu(menu, event) {
  const item = event.target.closest('button:not([hidden])');
  if (item && menu.contains(item) && document.activeElement !== item) item.focus({ preventScroll: true });
}
$('name-result').onclick = () => { const row = menuRow; hideRowMenu(); if (row) void editName(row); };
let groupDraft;
$('group-result').onclick = async () => {
  const row = menuRow;
  hideRowMenu();
  if (!row) return;
  if (rows[selection]) editReturn = { query: query.value, selectionKey: rows[selection].key, index: selection, scrollTop: resultScroll.scrollTop, afterEdit: true };
  mode = 'group';
  groupDraft = { row, choices: [] };
  paint();
  $('group-page').textContent = row.title;
  $('group-target').replaceChildren();
  $('new-group-name').value = '';
  $('new-group-label').hidden = $('new-group-name').hidden = true;
  $('ungroup-page').hidden = true;
  $('save-group').disabled = true;
  try {
    const { groups, currentGroupId } = await call('group-choices', {
      row: { url: row.url, tabId: row.tabId, windowId: row.windowId },
    });
    if (mode !== 'group' || groupDraft.row !== row) return;
    groupDraft.choices = groups;
    const opts = groups.map((g, idx) => ({
      value: String(idx),
      label: g.title + (g.current ? '（当前分组）' : g.savedOnly ? '（新建并归入）' : !g.inWindow ? '（其他窗口）' : ''),
    }));
    opts.push({ value: 'new', label: '新建分组…' });
    setOptions($('group-target'), opts);
    const currentIdx = groups.findIndex(g => g.current || (row.group && g.title === row.group));
    $('group-target').value = currentIdx >= 0 ? String(currentIdx) : (groups.length ? '0' : 'new');
    $('ungroup-page').hidden = !(currentGroupId >= 0 || row.group);
    $('save-group').disabled = false;
    $('group-target').onchange();
    ($('new-group-name').hidden ? $('group-target') : $('new-group-name')).focus();
  } catch (error) {
    tell(error.message);
  }
};
$('group-target').onchange = () => {
  const isNew = $('group-target').value === 'new';
  $('new-group-name').required = isNew;
  $('new-group-label').hidden = $('new-group-name').hidden = !isNew;
};
async function saveGroupMove(ungroup) {
  const activeDraft = groupDraft;
  if (!activeDraft) return;
  $('save-group').disabled = $('ungroup-page').disabled = true;
  try {
    let target;
    if (ungroup) target = { ungroup: true };
    else if ($('group-target').value === 'new') target = { title: $('new-group-name').value };
    else {
      const picked = activeDraft.choices[Number($('group-target').value)];
      target = picked?.savedOnly ? { title: picked.title, color: picked.color } : { groupId: picked?.id, title: picked?.title };
    }
    const res = await call('move-to-group', {
      choice: { url: activeDraft.row.url, tabId: activeDraft.row.tabId, windowId: activeDraft.row.windowId },
      target,
    });
    if (mode === 'group' && activeDraft === groupDraft) {
      pendingQuery = undefined;
      showSearch();
      tell(ungroup ? '已移出分组' : '已移入「' + (res?.title || '分组') + '」');
    }
  } catch (error) {
    tell(error.message);
  } finally {
    $('save-group').disabled = $('ungroup-page').disabled = false;
  }
}
$('group-editor').onsubmit = event => { event.preventDefault(); void saveGroupMove(false); };
$('ungroup-page').onclick = () => void saveGroupMove(true);
let windowDraft;
$('window-result').onclick = async () => {
  const row = menuRow;
  hideRowMenu();
  if (!row.windowName && row.liveWindowName && row.windowId != null) {
    try {
      await call('bind-window', { url: row.url, target: row.windowId, name: row.liveWindowName });
      startSearch(true);
      tell('已固定到「' + row.liveWindowName + '」窗口');
    } catch (error) { tell(error.message); }
    query.focus();
    return;
  }
  mode = 'window';
  windowDraft = { row, choices: [] };
  paint();
  $('window-page').textContent = row.title;
  $('window-target').replaceChildren();
  $('window-name').value = '';
  $('window-name-label').hidden = $('window-name').hidden = true;
  $('unbind-window').hidden = true;
  $('save-window').disabled = true;
  try {
    const { choices, bound } = await call('window-choices', { url: row.url });
    if (mode !== 'window' || windowDraft.row !== row) return;
    windowDraft.choices = choices;
    setOptions($('window-target'), choices.map((win, i) => ({ value: String(i),
      label: (win.name || win.title) + (win.closed ? '（已关闭）' : win.current ? '（当前窗口）' : '') })));
    const preferred = choices.find(win => bound && win.name === bound) ||
      choices.find(win => row.windowId != null && win.id === row.windowId) || choices.find(win => win.current);
    $('window-target').selectedIndex = Math.max(0, choices.indexOf(preferred));
    $('unbind-window').hidden = !bound;
    $('save-window').disabled = !choices.length;
    $('window-target').onchange();
    ($('window-name').hidden ? $('window-target') : $('window-name')).focus();
  } catch (error) { tell(error.message); }
};
$('window-target').onchange = () => {
  const choice = windowDraft.choices[$('window-target').selectedIndex];
  const needsName = choice && !choice.name;
  $('window-name').required = !!needsName;
  $('window-name-label').hidden = $('window-name').hidden = !needsName;
};
async function saveWindowBinding(remove) {
  const draft = windowDraft;
  const choice = draft.choices[$('window-target').selectedIndex];
  if (!choice) return;
  $('save-window').disabled = $('unbind-window').disabled = true;
  try {
    await call('bind-window', { url: draft.row.url, target: remove ? null : choice.id ?? choice.name,
      name: $('window-name').value });
    if (mode === 'window' && draft === windowDraft) {
      pendingQuery = undefined;
      showSearch();
      tell(remove ? '已取消固定' : '已记住打开窗口');
    }
  } catch (error) { tell(error.message); }
  finally { $('save-window').disabled = $('unbind-window').disabled = false; }
}
$('window-editor').onsubmit = event => { event.preventDefault(); void saveWindowBinding(false); };
$('unbind-window').onclick = () => void saveWindowBinding(true);
$('forget-result').onclick = async () => {
  const row = menuRow;
  hideRowMenu(true);
  if (!row) return;
  try { await call('forget-recent', { url: row.url }); startSearch(true); tell('已从页序最近记录移除'); }
  catch (error) { tell(error.message); }
};
$('row-menu').onkeydown = event => {
  if (event.key === 'Escape' || event.key === 'Tab') {
    event.preventDefault(); event.stopPropagation(); hideRowMenu(true); return;
  }
  if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
    event.preventDefault();
    const buttons = [...$('row-menu').querySelectorAll('button:not([hidden])')];
    const index = buttons.indexOf(document.activeElement);
    buttons[event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 :
      (index + (event.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length].focus();
  }
};
document.addEventListener('pointerdown', event => {
  if (menuRow && !event.target.closest('#row-menu,.row-more')) hideRowMenu();
});
results.addEventListener('contextmenu', event => {
  const opt = event.target.closest('[role=option]');
  if (opt && nameable(rows[Number(opt.dataset.index)])) {
    event.preventDefault();
    showRowMenu(Number(opt.dataset.index), { x: event.clientX, y: event.clientY });
  }
});
function confirmClear(show) {
  $('clear-recent').hidden = show;
  $('confirm-recent').hidden = !show;
  $(show ? 'cancel-recent' : 'clear-recent').focus();
}
$('clear-recent').onclick = () => confirmClear(true);
$('cancel-recent').onclick = () => confirmClear(false);
$('erase-recent').onclick = async () => {
  try { await call('forget-recent', { all: true }); confirmClear(false); tell('已清除页序本机最近记录'); }
  catch (error) { tell(error.message); }
};
function syncCloseHint(row) {
  $('close-hint').hidden = !canClose(row) || !!(query.value && !navigatingRows);
}
function canClose(row) {
  return (filter === 'open' || filter === 'all') && !merged(row) && Number.isInteger(row?.tabId);
}

async function closeRow(index) {
  const key = searchKey();
  const row = rows[index];
  if (!canClose(row) || renderedQuery !== key || choosing || closing) return;
  closing = true;
  select(index);
  const resume = { scope: filter, copiesOf: copyOwner, parentView: copyOwner && parentList, query: query.value, selectionKey: (rows[index + 1] || rows[index - 1])?.key,
    index, scrollTop: resultScroll.scrollTop, order: openOrder };
  try {
    await call('close-open-tab', { choice: { tabId: row.tabId, url: row.url, windowId: row.windowId, onlyCopy: filter === 'all' }, resume });
    if (searchKey() === key && mode === 'search') {
      if (filter === 'open') paintResults(nativeRows.filter(item => item.key !== row.key), key);
      navigatingRows = true;
      query.focus({ preventScroll: true });
      showClosedNotice();
    }
  } catch (e) {
    tell(e.message);
  } finally {
    closing = false;
    if (mode === 'search') startSearch(true);
  }
}

query.addEventListener('compositionstart', () => {
  navigatingRows = false;
  composing = true;
  compositionEscapeSeen = false;
});
query.addEventListener('compositionend', () => {
  composing = false;
  compositionEscapeSeen = false;
  startSearch();
});
query.addEventListener('input', () => {
  navigatingRows = false;
  selectedByUser = undefined;
  $('clear-query').hidden = !query.value;
  if (!composing) startSearch();
});
query.addEventListener('pointerdown', () => { navigatingRows = false; });
query.addEventListener('copy', event => {
  if (mode !== 'search' || document.activeElement !== query || composing ||
      query.selectionStart !== query.selectionEnd || listingGroups() || renderedQuery !== searchKey()) return;
  const url = rows[selection]?.url;
  if (!url || !event.clipboardData) return;
  event.clipboardData.setData('text/plain', url);
  event.preventDefault();
  tell('已复制网址');
});
document.addEventListener('keydown', event => {
  const rename = mac ? event.metaKey && !event.ctrlKey && event.code === 'KeyR'
    : !event.metaKey && !event.ctrlKey && event.key === 'F2';
  if (!rename || event.altKey || event.shiftKey || mode !== 'search') return;
  event.preventDefault();
  if (event.repeat || composing || event.isComposing || renderedQuery !== searchKey()) return;
  const row = menuRow || rows[selection];
  if (!nameable(row)) return;
  hideRowMenu();
  void editName(row);
}, true);
query.addEventListener('keydown', async (event) => {
  if (event.code === 'KeyC' && (mac ? event.metaKey : event.ctrlKey) && !event.altKey && !event.shiftKey) return;
  if (['Meta', 'Shift', 'Control', 'Alt'].includes(event.key)) return;
  const fromList = navigatingRows;
  navigatingRows = false;
  if (event.key !== 'Escape' && event.code !== 'Escape') compositionEscapeSeen = false;
  if (composing || event.isComposing || event.keyCode === 229 || mode !== 'search') return;
  if (filter === 'open' && event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && event.code === 'KeyS') {
    event.preventDefault();
    if (!event.repeat) showSortMenu();
    return;
  }
  if (event.key === 'F10' && event.shiftKey && renderedQuery === searchKey() && nameable(rows[selection])) {
    event.preventDefault(); showRowMenu(selection); return;
  }
  if (event.key === 'ArrowDown' && !rows.length && renderedQuery === searchKey() && !$('empty').hidden) {
    const button = $('empty').querySelector('button:not([hidden])');
    if (button) { event.preventDefault(); button.focus(); return; }
  }
  if (event.key === 'Tab' && !event.metaKey && !event.altKey && !event.ctrlKey) {
    event.preventDefault();
    if (scopedGroup || copyOwner) return;
    const step = event.shiftKey ? -1 : 1;
    if (!event.repeat) changeScope(scopes[(scopes.indexOf(filter) + step + scopes.length) % scopes.length], undefined, query.value);
    return;
  }
  if (canClose(rows[selection]) && event.key === 'Backspace' && !event.altKey && !event.shiftKey &&
      (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) {
    if (query.value && !fromList && !closing && !event.repeat) return;
    event.preventDefault();
    navigatingRows = fromList;
    if (!event.repeat) await closeRow(selection);
    return;
  }
  const openWithKeyboard = event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.altKey &&
    !event.shiftKey && (filter === 'groups' || !!actionGroup());
  if (!openWithKeyboard && (event.metaKey || event.ctrlKey || event.altKey)) return;
  if (event.key === 'Backspace' && !query.value && (scopedGroup || copyOwner)) {
    event.preventDefault();
    backToList();
    return;
  }
  const forward = event.key === 'ArrowRight';
  if (forward || event.key === 'ArrowLeft') {
    if (event.shiftKey || (forward ? !hasDetails(rows[selection]) : !(scopedGroup || copyOwner))) return;
    // Text editing owns the arrows until the caret reaches the edge or ↑/↓ selects a result.
    const edge = forward ? query.value.length : 0;
    if (query.selectionStart !== query.selectionEnd || (!fromList && query.selectionStart !== edge)) return;
    if (forward && renderedQuery === searchKey() && !rows[selection]) return;
    if (event.repeat) { event.preventDefault(); return; }
    if (!forward) {
      event.preventDefault();
      backToList();
      return;
    }
  } else if (!['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) return;
  event.preventDefault();
  const key = searchKey();
  if (renderedQuery !== key || (event.key === 'Enter' && !rows.length && pendingQuery === key)) await lookup;
  if (renderedQuery !== key || searchKey() !== key || mode !== 'search') return;
  if (forward || event.key === 'Enter') {
    if (event.repeat) return;
    if (forward) enterDetails(rows[selection]);
    else if (openWithKeyboard) await openGroup(actionGroup());
    else await choose(rows[selection], key);
  } else if (rows.length) {
    const step = event.key === 'ArrowDown' ? 1 : -1;
    selectedByUser = key;
    const index = (selection + step + totalRows) % totalRows;
    if (index >= rows.length && !(await ensureRows(index + 1))) return;
    if (renderedQuery === key && searchKey() === key) {
      navigatingRows = true;
      keyboardNavAt = performance.now();
      select(index, true);
    }
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' && event.code !== 'Escape') return;
  // macOS IMEs can consume Escape (229) without sending compositionend. Allow the
  // next distinct, ordinary Escape through, while the first one still cancels the candidate.
  if (event.isComposing || event.keyCode === 229 || (composing && !compositionEscapeSeen)) {
    compositionEscapeSeen = true;
    return;
  }
  if (event.repeat) return;
  composing = false;
  compositionEscapeSeen = false;
  event.preventDefault();
  if (mode === 'settings' && !presentation) {
    if (enteredSettingsFromSearch) showSearch();
    else window.close();
  } else if (mode !== 'search') showSearch();
  else if ((scopedGroup || copyOwner) && !query.value) backToList();
  else if (scopedGroup || copyOwner) {
    query.value = '';
    query.focus();
    startSearch();
  } else closeSearch(true);
});
$('clear-query').onclick = () => {
  query.value = '';
  query.focus();
  startSearch();
};
results.addEventListener('pointermove', (event) => {
  if (performance.now() - keyboardNavAt < 140) return;
  if (!event.movementX && !event.movementY) return;
  const option = event.target.closest('[role=option]');
  if (option && renderedQuery === searchKey()) {
    selectedByUser = renderedQuery;
    const index = Number(option.dataset.index);
    if (selection !== index) select(index);
  }
});
results.addEventListener('mousedown', (event) => { if (event.button === 0) event.preventDefault(); });
let lastCloseClick;
results.addEventListener('click', (event) => {
  const option = event.target.closest('[role=option]');
  if (option && event.target.closest('.detail-button, .copies-button')) { enterDetails(rows[Number(option.dataset.index)]); return; }
  if (option && event.target.closest('.row-more')) { showRowMenu(Number(option.dataset.index)); return; }
  if (option && event.target.closest('.close-tab')) {
    // Rows move up after removal. A double-click in the same spot should close just one tab.
    const repeated = lastCloseClick && event.timeStamp - lastCloseClick.at < 360 &&
      Math.abs(event.clientX - lastCloseClick.x) < 5 && Math.abs(event.clientY - lastCloseClick.y) < 5;
    lastCloseClick = { at: event.timeStamp, x: event.clientX, y: event.clientY };
    if (!repeated && event.detail <= 1) void closeRow(Number(option.dataset.index));
    return;
  }
  if (option) void choose(rows[Number(option.dataset.index)], renderedQuery);
});

function setHistoryAccess(enabled) {
  allowHistory = enabled;
  if (enabled) {
    results.querySelectorAll('time[data-visit-url]').forEach(time => visibleTimes.observe(time));
  } else {
    visitQueries.clear();
    visibleTimes.disconnect();
  }
  $('history-setting').checked = enabled;
}
async function changeHistory(enable) {
  try {
    if (enable) setHistoryAccess(await chrome.permissions.request(historyAccess));
    else {
      await chrome.permissions.remove(historyAccess);
      setHistoryAccess(await chrome.permissions.contains(historyAccess));
    }
    if (mode === 'search') {
      query.focus();
      startSearch();
    }
  } catch (e) {
    tell(e.message);
  }
  $('history-setting').checked = allowHistory;
}
$('archive-help').onclick = () => { showSettings(); $('automatic').focus(); };
$('history-setting').onchange = (event) => void changeHistory(event.currentTarget.checked);
$('history-action').onclick = () => void changeHistory(true);
$('group-action-key').textContent = mac ? '⌘↵' : 'Ctrl ↵';
$('copy-key').textContent = mac ? '⌘C' : 'Ctrl+C';
$('close-key').textContent = closeShortcut;
$('close-hint').title = '用 ↑↓ 选中标签后按 ' + closeShortcut + ' 关闭';
if (resumed) query.value = resumed.query;
paintOrder();
paintScope();
if (!presentation) {
  if ((await savedOrder).triedPageSearch) {
    document.documentElement.classList.add('toolbar-popup');
    void refresh();
  } else {
    document.title = '页序设置';
    showSettings();
  }
}
document.body.hidden = false;
if (embedded) {
  window.addEventListener('message', event => {
    if (event.source !== window.parent || event.data?.type !== 'yexu-palette-focus') return;
    if (document.activeElement !== query) query.focus({ preventScroll: true });
    window.parent.postMessage({
      // An extension subframe can receive real typing while Chrome reports its document unfocused.
      type: 'yexu-palette-focused', focused: document.activeElement === query,
    }, '*');
  });
  // The grant has been checked and the input is visible. Do not wait another
  // round trip to the host to accept the first character.
  query.focus({ preventScroll: true });
  window.parent.postMessage({ type: 'yexu-palette-ready' }, '*');
} else if (mode === 'search') {
  query.focus({ preventScroll: true });
}
if (mode === 'search') startSearch();
void chrome.permissions.contains(historyAccess).then((enabled) => {
  setHistoryAccess(enabled);
  if (enabled) $('history-action').hidden = true;
});

if (nativePanel) void nativeCall('ready');
