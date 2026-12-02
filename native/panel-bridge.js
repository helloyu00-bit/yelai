// The local WKWebView displays the same popup module as Chrome. Only these operations cross the port.
const panelCall = (method, data) => window.webkit.messageHandlers.page.postMessage({ method, data: data ?? {} });
const chrome = {
  runtime: {
    id: 'yexu-panel',
    sendMessage: data => panelCall('popup', data),
    onMessage: { addListener: listener => window.addEventListener('yexu-changed',
      () => listener({type:'window-changed'}, {id:'yexu-panel'})) },
  },
  windows: { getCurrent: () => panelCall('owner') },
  tabs: { create: () => panelCall('shortcuts') },
  commands: { getAll: () => panelCall('commands') },
  permissions: {
    contains: () => panelCall('historyEnabled'),
    remove: () => panelCall('disableHistory'),
    request: () => panelCall('enableHistory'),
  },
  history: { getVisits: data => panelCall('visits', data) },
  storage: { local: {
    get: () => panelCall('preferences'),
    set: async data => {
      await panelCall('setPreference', data);
      if (data.paletteTheme) window.dispatchEvent(new CustomEvent('yexu-theme', {detail:data.paletteTheme}));
    },
    onChanged: { addListener: listener => window.addEventListener('yexu-theme',
      e => listener({paletteTheme:{newValue:e.detail}})) },
  } },
};
