(() => {
  if (globalThis.pageOrderInstalled === chrome.runtime.id) return;
  globalThis.pageOrderInstalled = chrome.runtime.id;
  if (window !== window.top) return;
  async function send(message) {
    try {
      return (await chrome.runtime.sendMessage(message))?.value;
    } catch {
      return undefined;
    }
  }
  // Native-strip names. Observe only the head's title, never the page body.
  const badgePrefix = /^(?:(?:\(\d+\+?\) *|【\d+\+?】 *|\[\d+\+?\] *|[●•🔴🟢🔔⏳]\s*)+)/u;
  function withUnreadBadge(raw, name) {
    const prefix = String(raw || '').match(badgePrefix)?.[0] || '';
    return prefix && !name.startsWith(prefix) ? prefix + name : name;
  }
  let applied = '';
  let baseName = '';
  let original = '';
  let printing = false;
  let address = location.href;
  let nameRequest = 0;
  let titleTimer;
  const titleObserver = new MutationObserver(() => {
    if (printing) return;
    if (!chrome.runtime?.id) {
      restoreTitle();
      return;
    }
    if (address !== location.href) {
      void refreshTitle();
      return;
    }
    if (applied && document.title !== applied) {
      original = document.title;
      // Some apps also observe <title>. Yield a task between writes to avoid a mutation loop.
      if (!titleTimer)
        titleTimer = setTimeout(() => {
          titleTimer = undefined;
          if (!printing && applied && location.href === address && document.title !== applied) {
            original = document.title;
            if (baseName) {
              applied = withUnreadBadge(original, baseName);
              if (document.title !== applied) document.title = applied;
              watchTitle();
            } else void refreshTitle();
          }
        }, 48);
    }
    watchTitle();
  });
  function watchTitle() {
    titleObserver.disconnect();
    if (printing || !applied || !document.head) return;
    titleObserver.observe(document.head, { childList: true });
    const title = document.head.querySelector('title');
    if (title) titleObserver.observe(title, { childList: true, characterData: true, subtree: true });
  }
  function restoreTitle() {
    clearTimeout(titleTimer);
    titleTimer = undefined;
    titleObserver.disconnect();
    if (applied && document.title === applied) document.title = original;
    applied = '';
    baseName = '';
  }
  async function refreshTitle() {
    const request = ++nameRequest;
    const url = location.href;
    if (url !== address) {
      restoreTitle();
      address = url;
    }
    const rawTitle = applied && document.title === applied ? original : document.title;
    const cleanRaw = rawTitle.replace(badgePrefix, '').trim() || rawTitle;
    const name = await send({ type: 'document-name', url, title: cleanRaw });
    if (request !== nameRequest || location.href !== url || name === undefined) return;
    if (!name) {
      restoreTitle();
      return;
    }
    if (!document.head) return;
    if (!applied || document.title !== applied) original = document.title;
    baseName = name;
    applied = withUnreadBadge(original, name);
    if (!printing && document.title !== applied) document.title = applied;
    watchTitle();
  }
  chrome.runtime.onMessage.addListener((m, sender, reply) => {
    if (sender.id !== chrome.runtime.id) return;
    if (m.type === 'original-title' && m.url === location.href) {
      const currentRaw = applied && document.title === applied ? original : document.title;
      reply(currentRaw.replace(badgePrefix, '').trim() || currentRaw);
    }
    if (m.type === 'refresh-title') void refreshTitle();
  });
  window.addEventListener('beforeprint', () => {
    if (!applied) return;
    printing = true;
    clearTimeout(titleTimer);
    titleTimer = undefined;
    titleObserver.disconnect();
    if (document.title === applied) document.title = original;
  });
  window.addEventListener('afterprint', () => {
    if (!printing) return;
    printing = false;
    if (baseName) {
      applied = withUnreadBadge(original, baseName);
      if (document.title !== applied) document.title = applied;
      watchTitle();
    }
  });
  window.addEventListener('pagehide', () => {
    ++nameRequest;
    restoreTitle();
  });
  window.addEventListener('pageshow', () => void refreshTitle());
  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', () => void refreshTitle(), { once: true });
  else void refreshTitle();
})();
