// The panel port belongs to one originating Chrome window. All browser operations stay in the extension.
let current, runAction;
export function setupNativePanel(action) { runAction = action; }
export function notifyNativePanel() { current?.port.postMessage({op:'changed'}); }
export function focusNativePanel() {
  if (!current?.visible) return false;
  current.port.postMessage({op:'focus'});
  return true;
}
export function dismissNativePanel(windowId) {
  if (!current || (windowId != null && current.windowId !== windowId)) return false;
  current.port.disconnect();
  current = undefined;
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
      if (['pink','blue','yellow'].includes(data.paletteTheme)) await chrome.storage.local.set({paletteTheme:data.paletteTheme});
      else if (['native','visit-desc','visit-asc','open-desc','open-asc'].includes(data.openTabOrder))
        await chrome.storage.local.set({openTabOrder:data.openTabOrder});
      else throw Error('无效的偏好设置');
      return true;
    case 'icon': {
      if (!/^https?:\/\//i.test(data.url)) return '';
      const url = new URL(chrome.runtime.getURL('/_favicon/'));
      url.searchParams.set('pageUrl',data.url);
      url.searchParams.set('size','32');
      const response = await fetch(url);
      if (!response.ok) return '';
      const bytes = new Uint8Array(await response.arrayBuffer());
      return bytes.length <= 65536 ? 'data:image/png;base64,' + btoa(String.fromCharCode(...bytes)) : '';
    }
    default: throw Error('未知面板请求');
  }
}

export async function openNativePanel(win, resume) {
  if (!runAction || (await chrome.runtime.getPlatformInfo()).os !== 'mac') return false;
  dismissNativePanel();
  const port = chrome.runtime.connectNative('com.yexu.panel');
  const session = {port,windowId:win.id,resume,visible:false};
  current = session;
  return new Promise(resolve => {
    const finish = visible => { clearTimeout(timer); resolve(visible); };
    const timer = setTimeout(() => {
      if (current === session) dismissNativePanel();
      finish(false);
    }, 4800);
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (current === session) current = undefined;
      finish(false);
    });
    port.onMessage.addListener(async msg => {
      if (current !== session) return;
      if (msg.op === 'ready') { session.visible = true; finish(true); return; }
      if (msg.op !== 'request' || !Number.isInteger(msg.id)) return;
      const reply = {op:'reply',id:msg.id};
      try { reply.value = await handle(msg.request, session) ?? null; }
      catch (error) { reply.error = error.message; }
      if (current === session) port.postMessage(reply);
    });
    const {left,top,width,height} = win;
    port.postMessage({op:'show',version:1,left,top,width,height});
  });
}
