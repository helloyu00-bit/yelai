// The worker permits one foreground tab to prepare the empty launcher for either shortcut.
(() => {
  if (window !== window.top || globalThis.yexuPaletteHost === chrome.runtime.id) return;
  globalThis.yexuPaletteHost = chrome.runtime.id;

  const extensionOrigin = new URL(chrome.runtime.getURL('')).origin;
  let visible;
  function focusedElement() {
    let target = document.activeElement;
    while (target?.shadowRoot?.activeElement) target = target.shadowRoot.activeElement;
    return target;
  }

  const frameURL = chrome.runtime.getURL('popup.html?mode=palette');
  let standby, lease, prepareTimer, prepareAt = Infinity, preloadingBlocked = false;

  function createShell(token, parent) {
    const host = document.createElement('div');
    host.style.setProperty('all', 'initial', 'important');
    host.style.setProperty('display', 'contents', 'important');
    const shadow = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      dialog {
        position: fixed; inset: 0; margin: auto; padding: 0; box-sizing: border-box;
        width: min(768px, calc(100vw - 32px)); height: min(504px, calc(100dvh - 32px));
        max-width: none; max-height: none; overflow: hidden; isolation: isolate;
        background: #fafaf9; color-scheme: light dark; border: 0;
        border-radius: 16px; box-shadow: 0 12px 36px rgba(0,0,0,.16), 0 2px 8px rgba(0,0,0,.06);
        opacity: 0; transform: translateY(-2px);
        transition: transform 80ms cubic-bezier(0.16, 1, 0.3, 1);
      }
      /* Resolve the frame size while idle, without a visible or focusable dialog. */
      dialog:not([open]) { display: block; visibility: hidden; pointer-events: none; contain: strict; }
      dialog::backdrop { background: transparent; transition: background-color 90ms ease; }
      dialog[data-ready] { opacity: 1; transform: none; }
      @media (prefers-reduced-motion: reduce) {
        dialog, dialog::backdrop { transition: none; }
        dialog { transform: none; }
      }
      dialog[data-ready]::backdrop { background: rgba(36,36,41,.18); }
      iframe { display: block; width: 100%; height: 100%; margin: 0; padding: 0; border: 0; }
      @media (prefers-color-scheme: dark) {
        dialog { background: #272826; }
        dialog[data-ready]::backdrop { background: rgba(0,0,0,.34); }
      }`;
    const dialog = document.createElement('dialog');
    dialog.setAttribute('aria-label', '查找与切换标签页');
    const frame = document.createElement('iframe');
    frame.title = '页序 · 查找与切换标签页';
    frame.referrerPolicy = 'no-referrer';
    frame.src = frameURL + '#' + encodeURIComponent(token);
    dialog.append(frame);
    shadow.append(style, dialog);
    parent.append(host);
    return { host, shadow, dialog, frame, token };
  }

  function releaseStandby() {
    clearTimeout(prepareTimer);
    prepareAt = Infinity;
    standby?.host.remove();
    standby = undefined;
    lease?.disconnect();
    lease = undefined;
  }

  function prepare(immediate = false) {
    if (visible || lease || preloadingBlocked || document.readyState === 'loading' ||
        document.hidden || !document.hasFocus()) return;
    // Let a quick pass through tabs settle. A slow image or video shouldn't
    // hold up preparation indefinitely, and later focus events mustn't reset it.
    const delay = immediate === true ? 0 : document.readyState === 'complete' ? 60 : 320;
    const due = performance.now() + delay;
    if (due >= prepareAt) return;
    clearTimeout(prepareTimer);
    prepareAt = due;
    prepareTimer = setTimeout(() => {
      prepareAt = Infinity;
      // Focus may have moved to another app during this delay. The worker still
      // checks that this is an active tab, and gives the lease to just one page.
      if (visible || lease || !document.documentElement || !chrome.runtime?.id) return;
      const port = chrome.runtime.connect({ name: 'palette-standby' });
      lease = port;
      port.onMessage.addListener(message => {
        if (message?.prepare && port === lease && !visible && !standby)
          standby = createShell(message.prepare, document.fullscreenElement || document.documentElement);
      });
      port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError;
        if (port === lease) releaseStandby();
      });
    }, delay);
  }

  document.addEventListener('securitypolicyviolation', event => {
    if (standby && event.effectiveDirective === 'frame-src' && event.blockedURI.startsWith(extensionOrigin)) {
      preloadingBlocked = true;
      releaseStandby();
    }
  });
  document.addEventListener('DOMContentLoaded', prepare, { once: true });
  window.addEventListener('load', prepare, { once: true });
  window.addEventListener('focus', prepare);
  window.addEventListener('pageshow', prepare);
  window.addEventListener('pagehide', releaseStandby);
  // Chrome can also mark its front window hidden when another application
  // covers it. Keep that window ready for the global command until a tab switch.
  document.addEventListener('visibilitychange', () => { if (!document.hidden) prepare(); });
  prepare();

  async function show(token, respond) {
    if (visible) {
      visible.close(true);
      respond({ visible: false });
      return;
    }
    // Chrome can dispatch the command before the page regains focus after closing
    // a launcher or activating a window. Wait only on that path.
    if (!document.hasFocus() || document.hidden) {
      await new Promise(resolve => {
        // Returning from another app can deliver focus and visibility in either order.
        const done = () => {
          clearTimeout(timer);
          window.removeEventListener('focus', check);
          document.removeEventListener('visibilitychange', check);
          resolve();
        };
        const check = () => {
          if (!document.hidden && document.hasFocus()) done();
        };
        const timer = setTimeout(done, 100);
        window.addEventListener('focus', check);
        document.addEventListener('visibilitychange', check);
      });
    }
    if (!document.hasFocus() || document.hidden || !document.documentElement) {
      respond({ fallback: true });
      return;
    }
    const previousFocus = focusedElement();
    const parent = document.fullscreenElement || document.documentElement;
    const prepared = standby?.token === token && standby.host.parentNode === parent ? standby : null;
    if (prepared) standby = undefined;
    releaseStandby();
    const { host, shadow, dialog, frame } = prepared || createShell(token, parent);
    const listeners = new AbortController();
    const on = { signal: listeners.signal };
    let timer, focusRetry, reported = false, reportedReady = false;

    function report(value) {
      if (reported) return;
      reported = true;
      clearTimeout(timer);
      respond(value);
    }
    function close(restore) {
      if (!visible) return;
      visible = undefined;
      listeners.abort();
      clearTimeout(focusRetry);
      clearTimeout(timer);
      if (dialog.open) {
        // Move focus out of the extension iframe before removing its browsing
        // context. Otherwise Chrome can leave the active tab unfocused after Esc.
        if (restore && shadow.activeElement === frame) dialog.focus({ preventScroll: true });
        dialog.close();
      }
      host.remove();
      if (reportedReady) {
        void chrome.runtime.sendMessage({ type: 'palette-dismiss', paletteToken: token }).catch(() => {});
      }
      if (restore && document.visibilityState === 'visible' && previousFocus?.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
      report({ visible: false });
      if (restore) prepare(true);
    }
    function fallback() {
      report({ fallback: true });
      close(false);
    }

    visible = { close, token, focus() {
      if (shadow.activeElement !== frame) frame.focus({ preventScroll: true });
      frame.contentWindow.postMessage({ type: 'yexu-palette-focus' }, extensionOrigin);
    } };
    window.addEventListener('message', event => {
      if (event.origin !== extensionOrigin || event.source !== frame.contentWindow) return;
      switch (event.data?.type) {
        case 'yexu-palette-loaded':
          launch();
          break;
        case 'yexu-palette-ready':
          dialog.dataset.ready = '';
          visible.focus();
          break;
        case 'yexu-palette-focused':
          if (!event.data.focused || shadow.activeElement !== frame) {
            if (focusRetry) return fallback();
            focusRetry = setTimeout(() => visible?.focus(), 32);
            break;
          }
          reportedReady = true;
          report({ visible: true });
          break;
        case 'yexu-palette-close':
          close(true);
          break;
      }
    }, on);
    dialog.addEventListener('cancel', e => {
      e.preventDefault();
      close(true);
    }, on);
    dialog.addEventListener('pointerdown', e => {
      if (e.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      if (e.clientX < rect.left || e.clientX >= rect.right || e.clientY < rect.top || e.clientY >= rect.bottom)
        close(true);
    }, on);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) close(false);
    }, on);
    window.addEventListener('pagehide', () => close(false), on);
    document.addEventListener('securitypolicyviolation', event => {
      if (event.effectiveDirective === 'frame-src' && event.blockedURI.startsWith(extensionOrigin)) fallback();
    }, on);

    function launch() {
      frame.contentWindow.postMessage({ type: 'yexu-palette-launch', token }, extensionOrigin);
    }
    try {
      dialog.showModal();
      if (prepared) launch();
      timer = setTimeout(fallback, 1500);
    } catch {
      fallback();
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return;
    if (message?.type === 'focus-palette' && visible && visible.token === message.token) {
      visible.focus();
      respond({ focused: true });
      return;
    }
    if (message?.type === 'forward-find-shortcut') {
      if (visible) {
        visible.close(true);
        respond({ dismissed: true });
        return;
      }
      const target = focusedElement() || document.body || document.documentElement;
      if (target) {
        const init = {
          key: 'k', code: 'KeyK', keyCode: 75, which: 75,
          metaKey: !!message.mac, ctrlKey: !message.mac,
          bubbles: true, cancelable: true, composed: true,
        };
        const down = new KeyboardEvent('keydown', init);
        if (target.dispatchEvent(down)) target.dispatchEvent(new KeyboardEvent('keyup', init));
      }
      respond({ forwarded: true });
      return;
    }
    if (message?.type === 'dismiss-palette') {
      const dismissed = !!visible && (!message.token || message.token === visible.token);
      if (dismissed) visible.close(true);
      respond({ visible: false, dismissed });
      return;
    }
    if (message?.type !== 'toggle-palette' || !message.token) return;
    show(message.token, respond);
    return true;
  });
})();
