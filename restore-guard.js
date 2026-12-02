// A single boolean protects a restored tab someone has already started using.
// No key, pointer coordinates or edited content leave the document.
(() => {
  if (globalThis.yexuRestoreGuard) return;
  globalThis.yexuRestoreGuard = true;
  let closed = false;
  const events = [
    'pointerdown',
    'keydown',
    'beforeinput',
    'input',
    'change',
    'drop',
    'compositionstart',
    'wheel',
  ];
  function stopWatching() {
    closed = true;
    for (const type of events) window.removeEventListener(type, onUse, true);
  }
  const expiry = setTimeout(stopWatching, 16000);
  function onUse(e) {
    if (!e.isTrusted || closed) return;
    clearTimeout(expiry);
    stopWatching();
    try {
      chrome.runtime.sendMessage({ type: 'restore-interaction' }).catch(() => {});
    } catch {}
  }
  for (const type of events) window.addEventListener(type, onUse, { capture: true, passive: true });
  if (window === window.top)
    chrome.runtime.onMessage.addListener((m, sender, answer) => {
      if (sender.id === chrome.runtime.id && m.type === 'restored-copy-status')
        answer({
          untouched: !closed && document.activeElement?.tagName !== 'IFRAME',
          url: location.href,
        });
    });
})();
