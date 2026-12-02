import { resultAddresses } from './result-labels.mjs';

// Chrome owns the address bar. Keep the displayed default and the target of Return together.
const hint = '输入页面别名、书签名或分组名';
const xml = (s) => String(s).replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);

function description(row, address) {
  const action = row.current ? '当前页' : row.otherWindow ? '切换窗口' : row.open ? '切换' : '打开';
  const context = [row.group, address].filter(Boolean).join(' · ');
  return '<match>' + xml(row.title) + '</match> <dim>' + xml(context) + '</dim>  <url>' + action + '</url>';
}

export function setupOmnibox(searchPages, openSearchPage) {
  let revision = 0, displayed;
  const reset = () => {
    revision++;
    displayed = undefined;
    chrome.omnibox.setDefaultSuggestion({ description: hint });
  };
  const windowId = async () => (await chrome.windows.getLastFocused({ windowTypes: ['normal'] })).id;
  chrome.omnibox.onInputStarted.addListener(reset);
  chrome.omnibox.onInputCancelled.addListener(reset);
  chrome.omnibox.onInputChanged.addListener((query, suggest) => {
    const ticket = ++revision;
    const update = async () => {
      const id = await windowId();
      const rows = await searchPages(query, id, 6, { fastArchive: true });
      if (revision !== ticket) return;
      displayed = { query, rows, id };
      const addresses = resultAddresses(rows);
      const describe = row => description(row, addresses.get(row.key));
      chrome.omnibox.setDefaultSuggestion({
        description: rows.length ? describe(rows[0]) : '没有找到这个页面 <dim>· 试试书签名或完整网址</dim>',
      });
      suggest(rows.slice(1).map(row => ({ content: row.url, description: describe(row) })));
    };
    void update().catch(() => {
      if (revision !== ticket) return;
      displayed = undefined;
      chrome.omnibox.setDefaultSuggestion({ description: hint });
      suggest([]);
    });
  });
  chrome.omnibox.onInputEntered.addListener((input, disposition) => {
    const snapshot = displayed;
    reset();
    const select = async () => {
      const id = await windowId();
      const list = snapshot?.id === id ? snapshot : undefined;
      let selected = input === list?.query ? list.rows[0] : list?.rows.find(row => row.url === input);
      if (!selected) [selected] = await searchPages(input, id, 1, { fastArchive: true });
      if (selected) await openSearchPage(selected, id, { active: disposition !== 'newBackgroundTab' });
    };
    void select().catch(error => console.warn('页序地址栏', error.message));
  });
}
