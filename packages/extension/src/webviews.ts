import * as vscode from 'vscode';
import { extractNetconfOperation, operationOfXml } from '@yang-workbench/core';
import type {
  CapabilityInfo, CommitOptions, Envelope, HistoryEntry, PanelState, ProtocolKind,
  ResultEnvelope, RpcErrorInfo, SchemaBundle, TextFormat
} from '@yang-workbench/core/protocol';
import { DeviceManager } from './devices.js';
import type { WorkbenchLogger } from './logger.js';
import type { StatusPanel } from './panel.js';
import { SchemaManager, type DownloadResult } from './schemas.js';
import { WorkbenchState, safeKey } from './state.js';

interface InitPayload {
  readonly role: 'editor' | 'response' | 'capabilities';
  readonly sessionKey?: string;
  readonly responseId?: string;
  readonly deviceId?: string;
  readonly deviceName?: string;
  readonly protocol?: ProtocolKind;
  readonly hostKeyVerified?: boolean;
  readonly connected?: boolean;
  readonly schemaCount?: number;
  readonly manualCount?: number;
  readonly lastResponse?: HistoryEntry;
  readonly capabilities?: CapabilityInfo;
  readonly workerUri: string;
  readonly format: TextFormat;
  readonly text: string;
  readonly baselineText?: string;
  readonly schemaBundle?: SchemaBundle;
  readonly schemaError?: string;
  readonly schemaLoading?: boolean;
  readonly response?: HistoryEntry;
  readonly datastore?: string;
  readonly datastores?: string[];
}

/** NETCONF <hello>/<capabilities> payloads must never be treated as configuration data. */
function looksLikeCapabilitiesDocument(text: string): boolean {
  const trimmed = text.trimStart();
  return /^(?:<\?xml[^>]*>\s*)?<(?:hello|capabilities)(?:[\s>])/i.test(trimmed);
}

interface FilterNode {
  readonly local: string;
  readonly ns?: string;
  readonly children: Map<string, FilterNode>;
}

/** Builds a NETCONF <get> subtree filter that requests only the tracked state paths. */
export function buildSubtreeFilterXml(paths: readonly string[], nsMap: ReadonlyMap<string, string>): string {
  const root = new Map<string, FilterNode>();
  for (const raw of paths) {
    let level = root;
    for (const seg of raw.split('/').filter(Boolean)) {
      const colon = seg.indexOf(':');
      const prefix = colon >= 0 ? seg.slice(0, colon) : undefined;
      const local = colon >= 0 ? seg.slice(colon + 1) : seg;
      const ns = prefix ? nsMap.get(prefix) : undefined;
      const key = `${ns ?? ''}|${local}`;
      let node = level.get(key);
      if (!node) {
        node = { local, ns, children: new Map<string, FilterNode>() };
        level.set(key, node);
      }
      level = node.children;
    }
  }
  const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const render = (nodes: ReadonlyMap<string, FilterNode>): string =>
    [...nodes.values()].map(n => {
      const attrs = n.ns ? ` xmlns="${esc(n.ns)}"` : '';
      return n.children.size
        ? `<${esc(n.local)}${attrs}>${render(n.children)}</${esc(n.local)}>`
        : `<${esc(n.local)}${attrs}/>`;
    }).join('');
  return `<get xmlns="urn:ietf:params:xml:ns:netconf:base:1.0"><filter type="subtree">${render(root)}</filter></get>`;
}

interface PanelMeta {
  readonly role: 'editor' | 'response' | 'capabilities';
  readonly sessionKey?: string;
  readonly responseId?: string;
  init: InitPayload;
  ready: boolean;
  readonly queue: unknown[];
}

export class WebviewHost {
  private readonly editors = new Map<string, vscode.WebviewPanel>();
  private readonly responses = new Map<string, vscode.WebviewPanel>();
  private readonly capabilitiesPanels = new Map<string, vscode.WebviewPanel>();
  private readonly meta = new WeakMap<vscode.WebviewPanel, PanelMeta>();
  private lastEditorKey?: string;
  private messageSeq = 0;
  private lastPanelState?: PanelState;
  private readonly stateNsCache = new Map<string, { revision: string; map: Map<string, string> }>();

  constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly state: WorkbenchState,
    private readonly devices: DeviceManager,
    private readonly schemas: SchemaManager,
    private readonly logger: WorkbenchLogger,
    private readonly panel?: StatusPanel
  ) {}

  registerSerializers(): void {
    this.ctx.subscriptions.push(
      vscode.window.registerWebviewPanelSerializer('yangWorkbench.contentEditor', {
        deserializeWebviewPanel: async (panel, state: { sessionKey?: string }) => {
          if (state?.sessionKey) {
            const [deviceId, target] = state.sessionKey.split(':');
            panel.dispose();
            if (deviceId && target) await this.openEditor(deviceId, target);
          }
        }
      }),
      vscode.window.registerWebviewPanelSerializer('yangWorkbench.response', {
        deserializeWebviewPanel: async (panel, state: { responseId?: string }) => {
          if (state?.responseId) {
            panel.dispose();
            await this.openResponse(state.responseId);
          }
        }
      }),
      vscode.window.registerWebviewPanelSerializer('yangWorkbench.capabilities', {
        deserializeWebviewPanel: async (panel, state: { deviceId?: string }) => {
          if (state?.deviceId) {
            panel.dispose();
            await this.openCapabilities(state.deviceId);
          }
        }
      })
    );
  }

  /** Channel-specific datastore views; NETCONF never advertises gNMI views and vice versa. */
  private protocolDatastores(protocol: ProtocolKind | undefined, declared?: readonly string[]): string[] {
    const allowed = protocol === 'gnmi'
      ? ['CONFIG', 'STATE', 'OPERATIONAL']
      : ['running', 'candidate', 'startup'];
    const filtered = (declared ?? []).filter(d => allowed.includes(d));
    return filtered.length ? filtered : allowed;
  }

  async openEditor(deviceId: string, target: string): Promise<void> {
    const sessionKey = `${deviceId}:${target}`;
    const existing = this.editors.get(sessionKey);
    if (existing) {
      existing.reveal(vscode.ViewColumn.One, true);
      return;
    }
    const device = this.state.devices.find(d => d.id === deviceId);
    if (!device) throw new Error(`Device not found: ${deviceId}`);

    // First open is a clean canvas: only a saved draft is restored, never the device's
    // running configuration or hello/capabilities text. Use the 读取 button to load config.
    let text = await this.state.loadDraft(sessionKey, 'xml');
    if (text !== undefined && looksLikeCapabilitiesDocument(text)) {
      this.logger.warn(device.name, 'DRAFT_IGNORED_CAPABILITIES', `${sessionKey} 草稿为设备 hello/capabilities 信息，已忽略`);
      text = undefined;
    }

    // Create the webview immediately; connecting and compiling schemas happen in the background
    // so the editor panel appears without waiting for SSH / get-schema / YANG compilation.
    const title = `${device.name} · ${target}`;
    const panel = vscode.window.createWebviewPanel('yangWorkbench.contentEditor', title, vscode.ViewColumn.One, {
      enableScripts: true,
      // Keep the webview (and its CodeMirror document/undo history) alive when switching tabs.
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(vscode.Uri.file(this.ctx.extensionPath), 'dist', 'media')]
    });
    const workerUri = panel.webview.asWebviewUri(vscode.Uri.joinPath(vscode.Uri.file(this.ctx.extensionPath), 'dist', 'media', 'worker.js')).toString();
    const init: InitPayload = {
      role: 'editor', sessionKey, deviceId, deviceName: device.name, protocol: device.protocol,
      hostKeyVerified: true, connected: this.devices.getStatus(deviceId) === 'connected',
      schemaCount: 0, manualCount: this.schemas.manualCount,
      lastResponse: this.state.history.find(h => h.originSessionKey === sessionKey),
      workerUri, format: 'xml',
      text: text ?? '', baselineText: undefined,
      schemaBundle: undefined, schemaError: undefined, schemaLoading: true,
      datastore: target,
      datastores: this.protocolDatastores(device.protocol)
    };
    const meta: PanelMeta = { role: 'editor', sessionKey, init, ready: false, queue: [] };
    this.meta.set(panel, meta);
    this.editors.set(sessionKey, panel);
    this.lastEditorKey = sessionKey;
    panel.webview.html = this.html(panel);
    panel.onDidDispose(() => {
      this.editors.delete(sessionKey);
      if (this.lastEditorKey === sessionKey) this.lastEditorKey = [...this.editors.keys()].at(-1);
    });
    panel.webview.onDidReceiveMessage(raw => void this.handleMessage(panel, raw as Envelope));
    void this.state.getStateTree(deviceId).then(stateText => {
      if (stateText) this.post(panel, meta, 'stateTree', { text: stateText });
    });
    this.logger.appendLine(`[${sessionKey}] open editor · blank canvas (draft=${text !== undefined ? 'restored' : 'none'}) · target=${target}`);
    void this.prepareEditor(panel, meta, device);
  }

  private async track<T>(label: string, opts: { deviceName?: string; target?: string; detail?: string }, fn: () => Promise<T>): Promise<T> {
    const id = this.state.beginOperation({ label, ...opts });
    try { return await fn(); }
    finally { this.state.endOperation(id); }
  }

  private deviceLabel(deviceId?: string): string | undefined {
    return deviceId ? this.state.devices.find(d => d.id === deviceId)?.name ?? deviceId : undefined;
  }

  /** Labels for host-side background operations displayed in the Operation Records view. */
  private operationLabel(meta: PanelMeta, msg: Envelope): { label: string; deviceName?: string; target?: string } | undefined {
    const payload = msg.payload as Record<string, unknown> | undefined;
    const deviceId = String(payload?.deviceId ?? meta.init.deviceId ?? meta.sessionKey?.split(':')[0] ?? '');
    const deviceName = this.deviceLabel(deviceId);
    const target = String(payload?.target ?? meta.init.datastore ?? meta.sessionKey?.split(':')[1] ?? '');
    switch (msg.type) {
      case 'read': return { label: '读取配置 · get-config', deviceName, target };
      case 'runQuery': return { label: '执行查询 · get', deviceName, target };
      case 'commit': return { label: '下发配置 · edit-config', deviceName, target };
      case 'downloadCapabilitiesModules': return { label: '下载 YANG 模块', deviceName };
      case 'downloadDeviceYang': return { label: '下载设备 YANG', deviceName };
      case 'importModules': return { label: '导入本地 YANG', deviceName };
      case 'bindModelDir': return { label: '绑定模型目录', deviceName };
      case 'rebuildSchema': return { label: '编译模型', deviceName, target };
      case 'confirmedCommitAction': return { label: 'confirmed-commit 操作', deviceName };
      default: return undefined;
    }
  }

  /** Background initialization for an editor panel: connect, fetch capabilities, compile schemas. */
  private async prepareEditor(panel: vscode.WebviewPanel, meta: PanelMeta, device: { id: string; name: string; protocol: ProtocolKind }): Promise<void> {
    const deviceId = device.id;
    const sessionKey = meta.sessionKey ?? `${deviceId}:${meta.init.datastore ?? 'running'}`;
    try {
      await this.track('建链 · 编译模型', { deviceName: device.name, target: meta.init.datastore }, async () => {
      await this.devices.connect(deviceId);
      if (!this.editors.has(sessionKey)) return;
      let datastores = meta.init.datastores;
      try {
        const session = this.devices.getSession(deviceId);
        const caps = await session!.capabilities();
        const next = this.protocolDatastores(device.protocol, caps.datastores);
        // Only narrow/update with real capabilities when the current target stays available.
        if (next.includes(meta.init.datastore ?? 'running')) {
          datastores = next;
          meta.init = { ...meta.init, datastores };
          this.post(panel, meta, 'datastores', { datastores });
        }
      } catch (err) {
        this.logger.warn(device.name, 'CAPABILITIES_UNAVAILABLE', err instanceof Error ? err.message : String(err));
      }
      const bundle = await this.schemas.buildBundle(deviceId, meta.init.datastore ?? 'running');
      if (!this.editors.has(sessionKey)) return;
      // Identical schema revision: never push a redundant schemaReady that would re-decode the editor.
      if (meta.init.schemaBundle?.revision === bundle.revision) return;
      const modules = Object.keys(bundle.modules).length;
      meta.init = { ...meta.init, schemaBundle: bundle, schemaError: undefined, schemaLoading: false, schemaCount: modules, datastores };
      this.state.setStatus({ modules, schemaUnavailable: false });
      this.post(panel, meta, 'schemaReady', bundle);
      this.logger.appendLine(`[${sessionKey}] schema ready · ${modules} modules`);
      });
    } catch (err) {
      if (!this.editors.has(sessionKey)) return;
      const message = err instanceof Error ? err.message : String(err);
      this.logger.appendLine(`[${sessionKey}] editor init failed: ${message}`);
      meta.init = { ...meta.init, schemaLoading: false, schemaError: message, connected: this.devices.getStatus(deviceId) === 'connected' };
      this.state.setStatus({ schemaUnavailable: true, modules: 0 });
      this.post(panel, meta, 'schemaError', { message });
    }
  }

  async openResponse(responseId: string): Promise<void> {
    const existing = this.responses.get(responseId);
    if (existing) {
      existing.reveal(vscode.ViewColumn.Beside, true);
      return;
    }
    const entry = this.state.history.find(h => h.responseId === responseId);
    if (!entry) return;
    const body = await this.state.readHistoryBody(responseId);
    const full: HistoryEntry = body ? { ...entry, requestText: body.requestText, responseText: body.responseText } : entry;
    const panel = vscode.window.createWebviewPanel('yangWorkbench.response', `${entry.deviceName} · ${entry.operation}`, vscode.ViewColumn.Beside, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(vscode.Uri.file(this.ctx.extensionPath), 'dist', 'media')]
    });
    const init: InitPayload = {
      role: 'response', responseId, workerUri: '', format: 'xml', text: '', response: full
    };
    const meta: PanelMeta = { role: 'response', responseId, init, ready: false, queue: [] };
    this.meta.set(panel, meta);
    this.responses.set(responseId, panel);
    panel.webview.html = this.html(panel);
    panel.onDidDispose(() => this.responses.delete(responseId));
    panel.webview.onDidReceiveMessage(raw => void this.handleMessage(panel, raw as Envelope));
  }

  async openCapabilities(deviceId: string): Promise<void> {
    const existing = this.capabilitiesPanels.get(deviceId);
    if (existing) {
      existing.reveal(vscode.ViewColumn.Beside, true);
      return;
    }
    const device = this.state.devices.find(d => d.id === deviceId);
    if (!device) return;
    const session = await this.devices.connect(deviceId);
    const caps = await session.capabilities();
    const panel = vscode.window.createWebviewPanel('yangWorkbench.capabilities', `${device.name} · Capabilities`, vscode.ViewColumn.Beside, {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(vscode.Uri.file(this.ctx.extensionPath), 'dist', 'media')]
    });
    const init: InitPayload = {
      role: 'capabilities', deviceId, deviceName: device.name, protocol: device.protocol,
      capabilities: caps, workerUri: '', format: 'xml', text: ''
    };
    this.meta.set(panel, { role: 'capabilities', init, ready: false, queue: [] });
    this.capabilitiesPanels.set(deviceId, panel);
    panel.webview.html = this.html(panel);
    panel.onDidDispose(() => this.capabilitiesPanels.delete(deviceId));
    panel.webview.onDidReceiveMessage(raw => void this.handleMessage(panel, raw as Envelope));
  }

  /** Handles commands sent from the VS Code panel view (separate webview from editor panels). */
  async handlePanelRequest(msg: Envelope): Promise<unknown> {
    const payload = msg.payload as Record<string, unknown> | undefined;
    switch (msg.type) {
      case 'getPanelState':
        return { state: this.lastPanelState, workbenchLogs: this.logger.getRecent(400) };
      case 'panelLocateNode': {
        const sessionKey = String(payload?.sessionKey ?? '');
        const path = String(payload?.path ?? '');
        if (sessionKey && path) {
          this.broadcast(sessionKey, 'locateNode', { path, allowState: true });
          this.focusEditor(sessionKey);
        }
        return { located: !!sessionKey && !!path };
      }
      case 'panelCommand': {
        const sessionKey = String(payload?.sessionKey ?? '');
        const command = String(payload?.command ?? '');
        if (sessionKey && command) {
          this.broadcast(sessionKey, 'command', { type: command });
          this.focusEditor(sessionKey);
        }
        return { sent: !!sessionKey && !!command };
      }
      case 'openResponse': {
        const responseId = String(payload?.responseId ?? '');
        if (responseId) await this.openResponse(responseId);
        return { opened: true };
      }
      case 'panelLoadResponse': {
        const sessionKey = String(payload?.sessionKey ?? '');
        const responseId = String(payload?.responseId ?? '');
        const entry = this.state.history.find(h => h.responseId === responseId);
        const body = entry ? await this.state.readHistoryBody(responseId) : undefined;
        if (sessionKey && entry && body) {
          this.broadcast(sessionKey, 'loadResponseIntoEditor', {
            text: body.responseText || body.requestText,
            format: 'xml', responseId, operation: entry.operation, messageId: entry.messageId
          });
          this.focusEditor(sessionKey);
        }
        return { loaded: !!(sessionKey && entry && body) };
      }
      case 'panelLoadState':
        return { loaded: await this.loadResponseIntoState(String(payload?.sessionKey ?? ''), String(payload?.responseId ?? '')) };
      case 'panelLocateState': {
        const sessionKey = String(payload?.sessionKey ?? '');
        const path = String(payload?.path ?? '');
        if (sessionKey && path) {
          this.broadcast(sessionKey, 'locateStateNode', { path });
          this.focusEditor(sessionKey);
        }
        return { located: !!sessionKey && !!path };
      }
      case 'openLogs':
        await vscode.commands.executeCommand('yangWorkbench.openLogs');
        return { ok: true };
      default:
        throw new Error(`UNKNOWN_PANEL_MESSAGE: ${msg.type}`);
    }
  }

  /** Loads a recorded response into the device state tree and focuses the editor's state tab. */
  private async loadResponseIntoState(sessionKey: string, responseId: string): Promise<boolean> {
    const entry = this.state.history.find(h => h.responseId === responseId);
    if (!sessionKey || !entry) return false;
    const body = await this.state.readHistoryBody(responseId);
    const hasData = body ? WorkbenchState.dataElements(body.responseText).length > 0 : false;
    const merged = await this.state.mergeStateTree(entry.deviceId, hasData ? body!.responseText : '');
    this.broadcastStateTree(entry.deviceId, merged);
    this.broadcast(sessionKey, 'loadResponseIntoState', {
      text: hasData ? body!.responseText : merged,
      operation: entry.operation,
      focusPath: /<(?:\w+:)?error-path>([^<]+)<\/(?:\w+:)?error-path>/.exec(body?.responseText ?? '')?.[1]?.trim()
    });
    this.focusEditor(sessionKey);
    return true;
  }

  private focusEditor(sessionKey: string): void {
    this.editors.get(sessionKey)?.reveal(vscode.ViewColumn.One, true);
  }

  async openModelBrowser(deviceId: string): Promise<void> {
    const preferred = [...this.editors.keys()].find(k => k.startsWith(`${deviceId}:`));
    const [devId, target] = (preferred ?? `${deviceId}:running`).split(':');
    await this.openEditor(devId, target);
    const panel = this.editors.get(`${devId}:${target}`);
    const meta = panel ? this.meta.get(panel) : undefined;
    if (panel && meta) this.post(panel, meta, 'command', { type: 'openModelBrowser' });
  }

  backToEditor(sessionKey?: string): void {
    if (!sessionKey) return;
    const panel = this.editors.get(sessionKey);
    if (panel) panel.reveal(vscode.ViewColumn.One, true);
    else {
      const [deviceId, target] = sessionKey.split(':');
      if (deviceId && target) void this.openEditor(deviceId, target);
    }
  }

  sendToActiveEditor(type: 'read' | 'validate' | 'showDiff' | 'commit' | 'saveDraft'): void {
    const panel = this.lastEditorKey ? this.editors.get(this.lastEditorKey) : undefined;
    const meta = panel ? this.meta.get(panel) : undefined;
    if (panel && meta) this.post(panel, meta, 'command', { type });
    else vscode.window.showInformationMessage('请先打开 Content Editor');
  }

  switchPane(): void {
    if (!this.lastEditorKey) return;
    const editor = this.editors.get(this.lastEditorKey);
    if (!editor) return;
    const related = [...this.responses.values()].at(-1);
    if (editor.active) related?.reveal(vscode.ViewColumn.Beside, true);
    else editor.reveal(vscode.ViewColumn.One, true);
  }

  /** One-click download of all device-advertised YANG modules + dependencies into device scope. */
  async downloadDeviceYang(deviceId: string): Promise<DownloadResult> {
    const session = this.devices.getSession(deviceId);
    if (!session) throw new Error('设备未连接，无法下载 YANG 模型');
    const caps = await session.capabilities();
    const implemented = caps.modules.filter(m => m.implemented !== false);
    const selections = (implemented.length ? implemented : caps.modules).map(m => ({ name: m.name, revision: m.revision }));
    if (!selections.length) throw new Error('设备未通告任何 YANG 模块（请检查 hello / yang-library 能力）');
    const result = await this.schemas.downloadFromDevice(deviceId, 'device', selections, true);
    await this.rebuildSchemas(deviceId);
    return result;
  }

  async rebuildSchemas(deviceId?: string): Promise<void> {
    for (const [sessionKey, panel] of this.editors) {
      const meta = this.meta.get(panel);
      if (!meta || (deviceId && !sessionKey.startsWith(`${deviceId}:`))) continue;
      try {
        const [devId, target] = sessionKey.split(':');
        const bundle = await this.schemas.buildBundle(devId, target);
        if (meta.init.schemaBundle?.revision === bundle.revision) continue;
        this.state.setStatus({ modules: Object.keys(bundle.modules).length, schemaUnavailable: false });
        meta.init = { ...meta.init, schemaBundle: bundle, schemaError: undefined };
        this.post(panel, meta, 'schemaReady', bundle);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.appendLine(`[${sessionKey}] rebuild schema failed: ${message}`);
        this.state.setStatus({ schemaUnavailable: true, modules: 0 });
        meta.init = { ...meta.init, schemaError: message };
        this.post(panel, meta, 'schemaError', { message });
      }
    }
  }

  private html(panel: vscode.WebviewPanel): string {
    const csp = panel.webview.cspSource;
    const editorUri = panel.webview.asWebviewUri(vscode.Uri.joinPath(vscode.Uri.file(this.ctx.extensionPath), 'dist', 'media', 'editor.js'));
    const styleUri = panel.webview.asWebviewUri(vscode.Uri.joinPath(vscode.Uri.file(this.ctx.extensionPath), 'dist', 'media', 'editor.css'));
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${csp} blob:; worker-src blob:; connect-src ${csp} blob: data:; style-src ${csp} 'unsafe-inline'; img-src ${csp} https:;" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<link rel="stylesheet" href="${styleUri}" />
</head>
<body><div id="app"></div><script src="${editorUri}"></script></body>
</html>`;
  }

  private async handleMessage(panel: vscode.WebviewPanel, msg: Envelope | undefined): Promise<void> {
    const meta = this.meta.get(panel);
    if (!meta || !msg || typeof msg.type !== 'string') {
      this.logger.appendLine('REJECT bare/invalid webview message');
      return;
    }
    // `ready` is the only message sent before identity injection by the host.
    if (msg.type === 'ready') {
      meta.ready = true;
      await panel.webview.postMessage({ requestId: `init-${++this.messageSeq}`, type: 'init', payload: meta.init });
      for (const queued of meta.queue.splice(0)) await panel.webview.postMessage(queued);
      return;
    }
    if (typeof msg.requestId !== 'string') {
      this.logger.appendLine('REJECT message without requestId');
      return;
    }
    // Strict identity check prevents cross-tab message leakage.
    const expected = meta.role === 'editor' ? meta.sessionKey
      : meta.role === 'capabilities' ? meta.init.deviceId
      : meta.responseId;
    const actual = meta.role === 'editor' ? msg.sessionKey
      : meta.role === 'capabilities' ? String((msg.payload as { deviceId?: string } | undefined)?.deviceId ?? '')
      : msg.responseId;
    if (!expected || actual !== expected) {
      this.logger.appendLine(`REJECT identity mismatch on ${meta.role}: expected ${expected}, got ${actual}`);
      return;
    }

    try {
      const op = this.operationLabel(meta, msg);
      const data = op
        ? await this.track(op.label, op, () => this.dispatch(panel, meta, msg))
        : await this.dispatch(panel, meta, msg);
      this.postRaw(panel, meta, { requestId: msg.requestId, ok: true, data } satisfies ResultEnvelope);
    } catch (err) {
      this.postRaw(panel, meta, {
        requestId: msg.requestId, ok: false,
        error: { code: 'HOST_ERROR', message: err instanceof Error ? err.message : String(err) }
      } satisfies ResultEnvelope);
    }
  }

  private async dispatch(panel: vscode.WebviewPanel, meta: PanelMeta, msg: Envelope): Promise<unknown> {
    const payload = msg.payload as Record<string, unknown> | undefined;
    switch (msg.type) {
      case 'read': {
        const sessionKey = meta.sessionKey ?? String(payload?.sessionKey ?? '');
        const [deviceId, target] = sessionKey.split(':');
        const session = this.devices.getSession(deviceId);
        if (!session) throw new Error('DEVICE_NOT_CONNECTED');
        const startedAt = Date.now();
        const read = await session.read(target);
        const entry = await this.recordResponse({
          deviceId, target, sessionKey, operation: 'get-config', status: 'ok',
          messageId: `r-${startedAt}`, requestText: `<get-config><source><${target}/></source></get-config>`,
          responseText: read.text, startedAt, durationMs: Date.now() - startedAt
        }, meta);
        return { ...read, responseId: entry.responseId };
      }
      case 'runQuery': {
        const sessionKey = meta.sessionKey ?? String(payload?.sessionKey ?? '');
        const [deviceId, target] = sessionKey.split(':');
        const session = this.devices.getSession(deviceId);
        if (!session) throw new Error('DEVICE_NOT_CONNECTED');
        if (!session.query) throw new Error('QUERY_UNSUPPORTED');
        const xml = String(payload?.xml ?? '').trim();
        if (!xml) throw new Error('查询语句为空');
        const startedAt = Date.now();
        const messageId = `q-${startedAt}`;
        const operation = operationOfXml(xml) ?? 'get';
        try {
          const result = await session.query(xml);
          const entry = await this.recordResponse({
            deviceId, target: target ?? '', sessionKey, operation, status: 'ok',
            messageId, requestText: xml, responseText: result.text,
            startedAt, durationMs: Date.now() - startedAt
          }, meta);
          return { entry, failed: false };
        } catch (err) {
          const info = err && typeof err === 'object' && 'error' in err
            ? (err as { error?: RpcErrorInfo }).error
            : undefined;
          const error: RpcErrorInfo = {
            severity: 'error',
            ...info,
            message: info?.message ?? (err instanceof Error ? err.message : String(err))
          };
          const responseText = `<rpc-reply><rpc-error><error-type>${error.type ?? 'protocol'}</error-type>` +
            `<error-tag>${error.tag ?? 'operation-failed'}</error-tag><error-severity>${error.severity ?? 'error'}</error-severity>` +
            `${error.path ? `<error-path>${error.path}</error-path>` : ''}` +
            `<error-message>${error.message ?? ''}</error-message></rpc-error></rpc-reply>`;
          const entry = await this.recordResponse({
            deviceId, target: target ?? '', sessionKey, operation, status: 'rpc-error',
            messageId, requestText: xml, responseText, error,
            startedAt, durationMs: Date.now() - startedAt
          }, meta);
          return { entry, failed: true, error: error.message };
        }
      }
      case 'commit': {
        const sessionKey = meta.sessionKey ?? String(payload?.sessionKey ?? '');
        const [deviceId] = sessionKey.split(':');
        const session = this.devices.getSession(deviceId);
        if (!session) throw new Error('设备未连接，无法下发，请先执行「建链」');
        const text = String(payload?.text ?? '');
        const options = payload?.options as CommitOptions | undefined;
        const force = payload?.force === true;
        const startedAt = Date.now();
        const target = options?.target ?? '';
        let sentXml = text;
        let operation = 'edit-config';
        let okText = '<ok/>';
        try {
          if (force && session.commitRaw) {
            sentXml = extractNetconfOperation(text, options?.target === 'candidate' ? 'candidate' : 'running');
            const reply = await session.commitRaw(text, options);
            operation = operationOfXml(sentXml) ?? 'edit-config';
            okText = reply.text;
          } else {
            await session.commit(text, options);
          }
          const entry = await this.recordResponse({
            deviceId, target, sessionKey, operation, status: 'ok',
            messageId: `c-${startedAt}`, requestText: sentXml, responseText: okText,
            startedAt, durationMs: Date.now() - startedAt
          }, meta);
          this.broadcast(meta.sessionKey, 'commitResult', { ok: true, force, response: entry });
          await this.rebuildSchemas(deviceId);
          this.broadcast(meta.sessionKey, 'stateRefreshRequest', { reason: 'commit' });
          return { ok: true, message: '已下发' };
        } catch (err) {
          const info = err && typeof err === 'object' && 'error' in err
            ? (err as { error?: RpcErrorInfo }).error
            : undefined;
          const error: RpcErrorInfo = {
            severity: 'error',
            ...info,
            message: info?.message ?? (err instanceof Error ? err.message : String(err))
          };
          const responseText = `<rpc-reply><rpc-error><error-type>${error.type ?? 'protocol'}</error-type>` +
            `<error-tag>${error.tag ?? 'operation-failed'}</error-tag><error-severity>${error.severity ?? 'error'}</error-severity>` +
            `${error.path ? `<error-path>${error.path}</error-path>` : ''}` +
            `<error-message>${error.message ?? ''}</error-message></rpc-error></rpc-reply>`;
          const entry = await this.recordResponse({
            deviceId, target, sessionKey, operation, status: 'rpc-error',
            messageId: `c-${startedAt}`, requestText: sentXml, responseText, error,
            startedAt, durationMs: Date.now() - startedAt
          }, meta);
          this.broadcast(meta.sessionKey, 'commitResult', { ok: false, error, message: error.message, response: entry });
          throw err;
        }
      }
      case 'refreshStateTree': {
        const deviceId = String(payload?.deviceId ?? meta.init.deviceId ?? meta.sessionKey?.split(':')[0] ?? '');
        if (!deviceId) throw new Error('缺少设备上下文，无法更新状态树');
        const session = this.devices.getSession(deviceId);
        if (!session) throw new Error('设备未连接，无法更新状态树，请先执行「建链」');
        if (!session.query) throw new Error('设备不支持状态查询');
        const paths = Array.isArray(payload?.paths)
          ? payload.paths.filter((p): p is string => typeof p === 'string' && p.startsWith('/'))
          : [];
        if (!paths.length) return { refreshed: false, text: await this.state.getStateTree(deviceId) };
        const xml = buildSubtreeFilterXml(paths, await this.namespaceMap(deviceId));
        const startedAt = Date.now();
        const reply = await session.query(xml);
        // Manual refresh records the operation; automatic polling and post-commit updates do not flood history.
        if (payload?.manual === true) {
          await this.state.addHistory({
            responseId: `state:${deviceId}:${startedAt}`,
            originSessionKey: meta.sessionKey,
            deviceId,
            deviceName: this.deviceLabel(deviceId) ?? deviceId,
            operation: '状态树更新 · get',
            status: 'ok',
            startedAt,
            durationMs: Date.now() - startedAt,
            requestText: xml,
            responseText: reply.text
          });
        }
        const text = await this.state.mergeStateTree(deviceId, reply.text);
        this.broadcastStateTree(deviceId, text);
        return { refreshed: true, text, paths: paths.length };
      }
      case 'status': {
        const errors = Number(payload?.errors ?? 0);
        const changes = Number(payload?.changes ?? 0);
        const format = payload?.format === 'json' ? 'json' : 'xml';
        this.state.setStatus({ errors, changes, format });
        const deviceId = String(payload?.deviceId ?? meta.init.deviceId ?? meta.sessionKey?.split(':')[0] ?? '');
        const connected = deviceId ? this.devices.getStatus(deviceId) === 'connected' : undefined;
        return { ok: true, connected };
      }
      case 'panelState': {
        this.lastPanelState = payload as unknown as PanelState;
        this.panel?.update(this.lastPanelState);
        return { ok: true };
      }
      case 'locateNode': {
        const targetKey = String(payload?.sessionKey ?? meta.init.response?.originSessionKey ?? '');
        const path = String(payload?.path ?? '');
        if (targetKey && path) this.broadcast(targetKey, 'locateNode', { path, messageId: payload?.messageId, allowState: true });
        return { located: !!targetKey && !!path };
      }
      case 'loadResponseIntoState': {
        const targetKey = String(payload?.sessionKey ?? meta.init.response?.originSessionKey ?? '');
        return { loaded: await this.loadResponseIntoState(targetKey, String(payload?.responseId ?? '')) };
      }
      case 'loadResponseIntoEditor': {
        const targetKey = String(payload?.sessionKey ?? '');
        const responseId = String(payload?.responseId ?? '');
        const entry = this.state.history.find(h => h.responseId === responseId);
        const body = entry ? await this.state.readHistoryBody(responseId) : undefined;
        if (targetKey && entry && body) {
          this.broadcast(targetKey, 'loadResponseIntoEditor', {
            text: body.responseText || body.requestText,
            format: 'xml',
            responseId,
            operation: entry.operation,
            messageId: entry.messageId
          });
        }
        return { loaded: !!(targetKey && entry && body) };
      }
      case 'getCapabilities': {
        const deviceId = String(payload?.deviceId ?? meta.init.deviceId ?? meta.sessionKey?.split(':')[0] ?? '');
        const session = this.devices.getSession(deviceId);
        if (!session) throw new Error('DEVICE_NOT_CONNECTED');
        return session.capabilities();
      }
      case 'getModelStatus': {
        return this.schemas.getModelStatus();
      }
      case 'downloadCapabilitiesModules': {
        const deviceId = String(payload?.deviceId ?? meta.init.deviceId ?? meta.sessionKey?.split(':')[0] ?? '');
        const scope = payload?.scope === 'global' ? 'global' : payload?.scope === 'workspace' ? 'workspace' : 'device';
        const selections = Array.isArray(payload?.modules)
          ? (payload.modules as unknown[]).filter((m): m is { name: string; revision?: string } =>
              !!m && typeof m === 'object' && typeof (m as { name?: unknown }).name === 'string')
          : [];
        if (!selections.length) throw new Error('请先选中要下载的 YANG 模块');
        const result = await this.schemas.downloadFromDevice(deviceId, scope, selections, payload?.includeDeps !== false);
        await this.rebuildSchemas(scope === 'device' ? deviceId : undefined);
        return result;
      }
      case 'downloadDeviceYang': {
        const deviceId = String(payload?.deviceId ?? meta.init.deviceId ?? meta.sessionKey?.split(':')[0] ?? '');
        if (!deviceId) throw new Error('缺少设备上下文，无法下载设备 YANG');
        return this.downloadDeviceYang(deviceId);
      }
      case 'confirmedCommitAction': {
        const deviceId = String(payload?.deviceId ?? meta.init.response?.deviceId ?? '');
        const session = this.devices.getSession(deviceId);
        const action = payload?.action === 'confirm' ? 'confirmCommit' : 'cancelCommit';
        if (!session?.[action]) throw new Error('CONFIRMED_COMMIT_UNSUPPORTED');
        await session[action]!();
        await this.rebuildSchemas(deviceId);
        return { ok: true, action };
      }
      case 'saveDraft': {
        const sessionKey = meta.sessionKey ?? String(payload?.sessionKey ?? '');
        await this.state.saveDraft(sessionKey, String(payload?.text ?? ''), 'xml');
        return { saved: true };
      }
      case 'importModules': {
        const scope = payload?.scope === 'device' ? 'device' : payload?.scope === 'global' ? 'global' : 'workspace';
        const deviceId = scope === 'device' ? (payload?.deviceId as string | undefined ?? meta.sessionKey?.split(':')[0]) : undefined;
        if (scope === 'device' && !deviceId) {
          return { status: 'failed', message: '设备级导入需要绑定目标设备' };
        }
        const outcome = await this.schemas.importFiles(scope, deviceId, { quiet: true });
        if (outcome.status === 'imported') await this.rebuildSchemas(scope === 'device' ? deviceId : undefined);
        return outcome;
      }
      case 'bindModelDir': {
        const scope = payload?.scope === 'device' ? 'device' : payload?.scope === 'global' ? 'global' : 'workspace';
        const deviceId = scope === 'device' ? (payload?.deviceId as string | undefined ?? meta.sessionKey?.split(':')[0]) : undefined;
        if (scope === 'device' && !deviceId) {
          return { bound: false, message: '设备级目录绑定需要绑定目标设备' };
        }
        await this.schemas.bindModelDir(scope, deviceId);
        await this.rebuildSchemas(scope === 'device' ? deviceId : undefined);
        return { bound: true };
      }
      case 'switchDatastore': {
        const deviceId = String(payload?.deviceId ?? meta.sessionKey?.split(':')[0] ?? '');
        const target = String(payload?.target ?? '');
        if (deviceId && target) await this.openEditor(deviceId, target);
        return { opened: true };
      }
      case 'rebuildSchema': {
        const deviceId = String(payload?.deviceId ?? meta.sessionKey?.split(':')[0] ?? '');
        const target = String(payload?.target ?? meta.sessionKey?.split(':')[1] ?? 'candidate');
        if (!deviceId || !meta.sessionKey) return { ok: false, message: '缺少设备或 datastore 上下文' };
        try {
          const bundle = await this.schemas.buildBundle(deviceId, target);
          this.state.setStatus({ modules: Object.keys(bundle.modules).length, schemaUnavailable: false });
          meta.init = { ...meta.init, schemaBundle: bundle, schemaError: undefined };
          this.post(panel, meta, 'schemaReady', bundle);
          return { ok: true, modules: Object.keys(bundle.modules).length };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.logger.appendLine(`[${meta.sessionKey}] rebuild schema failed: ${message}`);
          meta.init = { ...meta.init, schemaError: message };
          this.post(panel, meta, 'schemaError', { message });
          return { ok: false, message };
        }
      }
      case 'openLogs': {
        await vscode.commands.executeCommand('yangWorkbench.openLogs');
        return { ok: true };
      }
      case 'openCapabilities': {
        const deviceId = String(payload?.deviceId ?? meta.init.deviceId ?? meta.sessionKey?.split(':')[0] ?? '');
        if (!deviceId) throw new Error('缺少设备上下文，无法打开 Capabilities 页面');
        await this.openCapabilities(deviceId);
        return { opened: true };
      }
      case 'focusPanel': {
        const tab = payload?.tab === 'changes' || payload?.tab === 'response' || payload?.tab === 'log'
          ? payload.tab : 'problems';
        if (this.panel) await this.panel.focusTab(tab);
        else await vscode.commands.executeCommand('yangWorkbench.focusPanel');
        return { ok: true };
      }
      case 'openResponse': {
        const responseId = String(payload?.responseId ?? '');
        if (responseId) await this.openResponse(responseId);
        return { opened: true };
      }
      case 'backToEditor': {
        this.backToEditor(payload?.sessionKey as string | undefined ?? meta.init.response?.originSessionKey);
        return { opened: true };
      }
      case 'saveResponse': {
        const entry = meta.init.response ?? this.state.history.find(h => h.responseId === meta.responseId);
        if (!entry) return { saved: false };
        const uri = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(`${safeKey(entry.responseId)}.xml`), filters: { XML: ['xml'], Text: ['txt'] } });
        if (!uri) return { saved: false };
        await vscode.workspace.fs.writeFile(uri, Buffer.from(entry.responseText, 'utf8'));
        vscode.window.showInformationMessage(`已保存到 ${uri.fsPath}`);
        return { saved: true };
      }
      default:
        throw new Error(`UNKNOWN_HOST_MESSAGE: ${msg.type}`);
    }
  }

  private async recordResponse(args: {
    deviceId: string; target: string; sessionKey?: string; operation: string; status: HistoryEntry['status'];
    messageId?: string; requestText: string; responseText: string; error?: HistoryEntry['error']; startedAt?: number; durationMs?: number;
  }, origin?: PanelMeta): Promise<HistoryEntry> {
    const startedAt = args.startedAt ?? Date.now();
    const responseId = `${args.deviceId}:${args.operation}:${args.messageId ?? startedAt}`;
    const device = this.state.devices.find(d => d.id === args.deviceId);
    const entry: HistoryEntry = {
      responseId,
      originSessionKey: origin?.sessionKey ?? args.sessionKey,
      messageId: args.messageId,
      deviceId: args.deviceId,
      deviceName: device?.name ?? args.deviceId,
      operation: args.operation,
      status: args.status,
      startedAt,
      durationMs: args.durationMs ?? 0,
      requestText: args.requestText,
      responseText: args.responseText,
      error: args.error
    };
    await this.state.addHistory(entry);
    if (origin?.sessionKey) {
      origin.init = { ...origin.init, lastResponse: entry };
      this.broadcast(origin.sessionKey, 'responseRecord', entry);
    }
    if (WorkbenchState.dataElements(entry.responseText).length) {
      const stateText = await this.state.mergeStateTree(args.deviceId, entry.responseText);
      this.broadcastStateTree(args.deviceId, stateText);
    }
    return entry;
  }

  /** Extracts module-name → namespace from the loaded YANG bundle for subtree filters. */
  private async namespaceMap(deviceId: string): Promise<Map<string, string>> {
    const bundle = await this.schemas.buildBundle(deviceId, 'running');
    const cached = this.stateNsCache.get(deviceId);
    if (cached?.revision === bundle.revision) return cached.map;
    const map = new Map<string, string>();
    for (const text of Object.values(bundle.modules)) {
      for (const chunk of (`\n${text}`).split(/\n\s*module\s+/).slice(1)) {
        const m = /^([\w.-]+)[\s\S]*?\bnamespace\s+"([^"]+)"/.exec(chunk.trim());
        if (m) map.set(m[1]!, m[2]!);
      }
    }
    this.stateNsCache.set(deviceId, { revision: bundle.revision, map });
    return map;
  }

  private broadcastStateTree(deviceId: string, text: string): void {
    for (const [key, panel] of this.editors) {
      const meta = this.meta.get(panel);
      if (!meta || (meta.init.deviceId ?? key.split(':')[0]) !== deviceId) continue;
      this.post(panel, meta, 'stateTree', { text });
    }
  }

  /** Mirrors connection lifecycle into every editor opened for this device. */
  notifyDeviceConnection(deviceId: string, connected: boolean, reason?: string): void {
    for (const [key, panel] of this.editors) {
      const meta = this.meta.get(panel);
      if (!meta) continue;
      const owner = meta.init.deviceId ?? meta.sessionKey?.split(':')[0];
      if (owner !== deviceId) continue;
      meta.init = { ...meta.init, connected, deviceId };
      this.broadcast(key, 'connectionState', { connected, reason });
    }
  }

  private broadcast(sessionKey: string | undefined, type: string, payload: unknown): void {
    if (!sessionKey) return;
    const panel = this.editors.get(sessionKey);
    const meta = panel ? this.meta.get(panel) : undefined;
    if (panel && meta) this.post(panel, meta, type, payload);
  }

  private post(panel: vscode.WebviewPanel, meta: PanelMeta, type: string, payload: unknown): void {
    this.postRaw(panel, meta, { requestId: `host-${++this.messageSeq}`, type, payload });
  }

  private postRaw(panel: vscode.WebviewPanel, meta: PanelMeta, message: unknown): void {
    if (!meta.ready) {
      meta.queue.push(message);
      return;
    }
    void panel.webview.postMessage(message);
  }
}
