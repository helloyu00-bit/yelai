// The panel port belongs to one originating Chrome window. All browser operations stay in the extension.
const iconCache = new Map();
const ICON_CACHE_LIMIT = 512;
let warmPort, current, runAction;
export function setupNativePanel(action) {
  if (current) {
    try { current.port.disconnect(); } catch {}
    current = undefined;
  } else if (warmPort) {
    try { warmPort.port.disconnect(); } catch {}
  }
  warmPort = undefined;
  iconCache.clear();
  runAction = action;
}
export function notifyNativePanel() { current?.port.postMessage({op:'changed'}); }
export function focusNativePanel() {
  if (!current?.visible) return false;
  current.port.postMessage({op:'focus'});
  return true;
}
export function dismissNativePanel(windowId) {
  if (!current || (windowId != null && current.windowId !== windowId)) return false;
  const session = current;
  current = undefined;
  session.finish?.(false);
  if (warmPort?.port === session.port && warmPort.reusable && session.visible) {
    session.port.postMessage({op:'hide'});
    return true;
  }
  if (warmPort?.port === session.port) warmPort = undefined;
  session.port.disconnect();
  return true;
}

async function handle(request, session) {
  const {method, data} = request;
  const history = {permissions:['history']};
  switch (method) {
    case 'owner': return {id:session.windowId, resume:session.resume};
    case 'popup':
      try {
        const value = await runAction({...data, windowId:session.windowId});
        return {ok:true,value};
      } catch (error) { return {ok:false,error:error.message}; }
    case 'focusSource':
      await chrome.windows.update(session.windowId,{focused:true});
      return true;
    case 'commands': return chrome.commands.getAll();
    case 'shortcuts':
      await chrome.tabs.create({windowId:session.windowId,url:'chrome://extensions/shortcuts'});
      return true;
    case 'historyEnabled': return chrome.permissions.contains(history);
    case 'disableHistory': return chrome.permissions.remove(history);
    case 'enableHistory': throw Error('请在 Chrome 工具栏的页序设置中开启浏览记录权限。');
    case 'visits': return chrome.history?.getVisits({url:data.url}) ?? [];
    case 'preferences': return chrome.storage.local.get(['openTabOrder','paletteTheme']);
    case 'setPreference':
      if (['neutral','pink','blue','yellow'].includes(data.paletteTheme)) await chrome.storage.local.set({paletteTheme:data.paletteTheme});
      else if (['native','visit-desc','visit-asc','open-desc','open-asc'].includes(data.openTabOrder))
        await chrome.storage.local.set({openTabOrder:data.openTabOrder});
      else throw Error('无效的偏好设置');
      return true;
    case 'icon': {
      const pageUrl = data?.url;
      if (typeof pageUrl !== 'string' || !/^https?:\/\//i.test(pageUrl)) return '';
      if (iconCache.has(pageUrl)) {
        const cached = iconCache.get(pageUrl);
        iconCache.delete(pageUrl);
        iconCache.set(pageUrl, cached);
        return cached;
      }
      const url = new URL(chrome.runtime.getURL('/_favicon/'));
      url.searchParams.set('pageUrl', pageUrl);
      url.searchParams.set('size', '32');
      const response = await fetch(url);
      if (!response.ok) return '';
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length > 65536) return '';
      let binary = '';
      for (let i = 0; i < bytes.length; i += 8192) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      }
      const icon = 'data:image/png;base64,' + btoa(binary);
      if (bytes.length) {
        iconCache.delete(pageUrl);
        if (iconCache.size >= ICON_CACHE_LIMIT) {
          iconCache.delete(iconCache.keys().next().value);
        }
        iconCache.set(pageUrl, icon);
      }
      return icon;
    }
    default: throw Error('未知面板请求');
  }
}

function getNativePort() {
  if (warmPort?.reusable) return warmPort;
  if (warmPort) {
    try { warmPort.port.disconnect(); } catch {}
    warmPort = undefined;
  }
  const port = chrome.runtime.connectNative('com.yexu.panel');
  const entry = {port, reusable:false};
  warmPort = entry;
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    if (warmPort === entry) warmPort = undefined;
    if (current?.port === port) {
      const session = current;
      current = undefined;
      session.finish?.(false);
    }
  });
  port.onMessage.addListener(async msg => {
    if (msg?.op === 'hidden') {
      if (current?.port === port) {
        const session = current;
        current = undefined;
        session.finish?.(false);
      }
      return;
    }
    const session = current;
    if (!session || session.port !== port) return;
    if (msg?.op === 'ready') {
      if (warmPort === entry) entry.reusable = msg.reusable === true;
      session.visible = true;
      session.finish?.(true);
      return;
    }
    if (msg?.op !== 'request' || !Number.isInteger(msg.id)) return;
    const reply = {op:'reply',id:msg.id};
    try { reply.value = await handle(msg.request, session) ?? null; }
    catch (error) { reply.error = error.message; }
    if (current === session) port.postMessage(reply);
  });
  return entry;
}

export async function openNativePanel(win, resume) {
  if (!runAction || (await chrome.runtime.getPlatformInfo()).os !== 'mac') return false;
  dismissNativePanel();
  const {port} = getNativePort();
  const session = {port,windowId:win.id,resume,visible:false,finish:undefined};
  current = session;
  return new Promise(resolve => {
    let settled = false;
    const finish = visible => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(visible);
    };
    session.finish = finish;
    const timer = setTimeout(() => {
      if (current === session) dismissNativePanel();
      finish(false);
    }, 4800);
    const {left,top,width,height} = win;
    port.postMessage({op:'show',version:1,left,top,width,height});
  });
}
