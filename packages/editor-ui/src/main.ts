import { EditorApp, type InitPayload } from './editor.js';
import { ResponseApp } from './response.js';
import { CapabilitiesApp } from './capabilities.js';
import { vscode } from './rpc.js';

let started = false;

window.addEventListener('message', (event: MessageEvent) => {
  const msg = event.data as { type?: string; payload?: InitPayload } | undefined;
  if (started || msg?.type !== 'init' || !msg.payload) return;
  started = true;
  const init = msg.payload;
  vscode.setState(init.role === 'editor' ? { sessionKey: init.sessionKey } :
    init.role === 'response' ? { responseId: init.responseId } : { deviceId: init.deviceId });
  const root = document.getElementById('app')!;
  if (init.role === 'response') {
    new ResponseApp(root, init.responseId).start(init.response);
  } else if (init.role === 'capabilities') {
    new CapabilitiesApp(root, init.deviceId, init.capabilities).start();
  } else {
    void new EditorApp(root, init).start();
  }
});

vscode.postMessage({ type: 'ready' });
