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
  let applied = '';
  let original = '';
  let address = location.href;
  let nameRequest = 0;
  let titleTimer;
  const titleObserver = new MutationObserver(() => {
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
          if (applied && location.href === address && document.title !== applied) {
            original = document.title;
            void refreshTitle();
          }
        }, 48);
    }
    watchTitle();
  });
  function watchTitle() {
    titleObserver.disconnect();
    if (!applied || !document.head) return;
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
  }
  async function refreshTitle() {
    const request = ++nameRequest;
    const url = location.href;
    if (url !== address) {
      restoreTitle();
      address = url;
    }
    const rawTitle = applied && document.title === applied ? original : document.title;
    const name = await send({ type: 'document-name', url, title: rawTitle });
    if (request !== nameRequest || location.href !== url || name === undefined) return;
    if (!name) {
      restoreTitle();
      return;
    }
    if (!document.head) return;
    if (!applied || document.title !== applied) original = document.title;
    applied = name;
    if (document.title !== name) document.title = name;
    watchTitle();
  }
  chrome.runtime.onMessage.addListener((m, sender, reply) => {
    if (sender.id !== chrome.runtime.id) return;
    if (m.type === 'original-title' && m.url === location.href)
      reply(applied && document.title === applied ? original : document.title);
    if (m.type === 'refresh-title') void refreshTitle();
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
