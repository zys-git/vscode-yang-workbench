import * as vscode from 'vscode';
import { parseXml, serializeXml, type PlainElement, type XmlChild, type XmlElementLike } from '@node-net/yang/core';
import type { DeviceConfig, HistoryEntry, TextFormat } from '@yang-workbench/core/protocol';

const DEVICES_KEY = 'yangWorkbench.devices';
const TRUSTED_HOSTS_KEY = 'yangWorkbench.trustedHosts';
const HISTORY_KEY = 'yangWorkbench.history';
const MANUAL_DIRS_KEY = 'yangWorkbench.manualDirs';
const MANUAL_MODULES_KEY = 'yangWorkbench.manualModules';
const SECRET_PREFIX = 'yangWorkbench.secret.';

export interface TrustedHost {
  readonly host: string;
  readonly port: number;
  readonly fingerprint: string;
}

export interface ManualDirBinding {
  readonly scope: 'device' | 'workspace' | 'global';
  readonly deviceId?: string;
  readonly path: string;
  readonly override?: boolean;
}

export interface ActiveOperation {
  readonly id: string;
  readonly label: string;
  readonly deviceId?: string;
  readonly deviceName?: string;
  readonly target?: string;
  readonly detail?: string;
  readonly startedAt: number;
  /** When true, finishing this operation also persists a record in the Operation Records list. */
  readonly record?: boolean;
}

export interface StatusSnapshot {
  readonly connected?: boolean;
  readonly protocol?: string;
  readonly modules?: number;
  readonly errors?: number;
  readonly changes?: number;
  readonly format?: 'xml' | 'json';
  readonly schemaUnavailable?: boolean;
}

export interface PersistedManualModule {
  readonly name: string;
  readonly revision?: string;
  readonly text: string;
  readonly source: string;
  readonly format?: 'yang' | 'yin';
  readonly scope: 'device' | 'workspace' | 'global';
  readonly deviceId?: string;
  readonly override?: boolean;
  readonly enabled?: boolean;
}

type ManualModuleMeta = Omit<PersistedManualModule, 'text'> & { readonly file?: string; readonly text?: string };

export class WorkbenchState {
  private readonly historyChanged = new vscode.EventEmitter<void>();
  readonly onDidChangeHistory = this.historyChanged.event;
  private readonly activeOpsChanged = new vscode.EventEmitter<void>();
  readonly onDidChangeActiveOps = this.activeOpsChanged.event;
  private readonly activeOps: ActiveOperation[] = [];
  private readonly stateTrees = new Map<string, string>();
  private status: StatusSnapshot = {};

  constructor(private readonly ctx: vscode.ExtensionContext) {}

  /** Kept as an in-memory snapshot only; the VS Code status bar item is intentionally retired. */
  setStatus(patch: Partial<StatusSnapshot>): void {
    this.status = { ...this.status, ...patch };
  }

  get devices(): DeviceConfig[] {
    return this.ctx.globalState.get<DeviceConfig[]>(DEVICES_KEY, []);
  }

  async saveDevices(devices: DeviceConfig[]): Promise<void> {
    await this.ctx.globalState.update(DEVICES_KEY, devices);
  }

  async addDevice(device: DeviceConfig): Promise<void> {
    const list = this.devices.filter(d => d.id !== device.id);
    list.push(device);
    await this.saveDevices(list);
  }

  async removeDevice(id: string): Promise<void> {
    await this.saveDevices(this.devices.filter(d => d.id !== id));
    for (const field of ['password', 'privateKey', 'passphrase']) {
      await this.ctx.secrets.delete(`${SECRET_PREFIX}${id}.${field}`);
    }
  }

  async getSecret(deviceId: string, field: string): Promise<string | undefined> {
    return this.ctx.secrets.get(`${SECRET_PREFIX}${deviceId}.${field}`);
  }

  async setSecret(deviceId: string, field: string, value: string): Promise<void> {
    await this.ctx.secrets.store(`${SECRET_PREFIX}${deviceId}.${field}`, value);
  }

  get trustedHosts(): TrustedHost[] {
    return this.ctx.globalState.get<TrustedHost[]>(TRUSTED_HOSTS_KEY, []);
  }

  findTrusted(host: string, port: number): TrustedHost | undefined {
    return this.trustedHosts.find(h => h.host === host && h.port === port);
  }

  async trustHost(host: string, port: number, fingerprint: string): Promise<void> {
    const next = this.trustedHosts.filter(h => !(h.host === host && h.port === port));
    next.push({ host, port, fingerprint });
    await this.ctx.globalState.update(TRUSTED_HOSTS_KEY, next);
  }

  get operations(): ActiveOperation[] {
    return [...this.activeOps];
  }

  beginOperation(opts: { label: string; deviceId?: string; deviceName?: string; target?: string; detail?: string; record?: boolean }): string {
    const id = `op-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.activeOps.push({ id, startedAt: Date.now(), ...opts });
    this.activeOpsChanged.fire();
    return id;
  }

  endOperation(id: string, outcome?: { status?: 'ok' | 'rpc-error'; requestText?: string; responseText?: string; durationMs?: number }): void {
    const idx = this.activeOps.findIndex(o => o.id === id);
    if (idx < 0) return;
    const op = this.activeOps.splice(idx, 1)[0]!;
    this.activeOpsChanged.fire();
    if (!op.record) return;
    const status = outcome?.status ?? 'ok';
    const startedAt = op.startedAt;
    const responseId = `op:${op.id}`;
    const entry: HistoryEntry = {
      responseId,
      originSessionKey: op.deviceId && op.target ? `${op.deviceId}:${op.target}` : undefined,
      deviceId: op.deviceId ?? '',
      deviceName: op.deviceName ?? op.deviceId ?? '',
      operation: op.label,
      status,
      startedAt,
      durationMs: outcome?.durationMs ?? Math.max(0, Date.now() - startedAt),
      requestText: outcome?.requestText ?? op.label,
      responseText: outcome?.responseText ?? (status === 'ok' ? `${op.label} 完成` : `${op.label} 失败`),
      error: status === 'rpc-error' ? { message: outcome?.responseText ?? `${op.label} 失败` } : undefined
    };
    void this.addHistory(entry);
  }

  get history(): HistoryEntry[] {
    return this.ctx.globalState.get<HistoryEntry[]>(HISTORY_KEY, []);
  }

  async addHistory(entry: HistoryEntry): Promise<void> {
    const limit = vscode.workspace.getConfiguration('yangWorkbench').get<number>('historyLimit', 200);
    const next = [entry, ...this.history.filter(h => h.responseId !== entry.responseId)].slice(0, limit);
    await this.ctx.globalState.update(HISTORY_KEY, next);
    await this.writeHistoryBody(entry.responseId, entry.requestText, entry.responseText);
    this.historyChanged.fire();
  }

  async clearHistory(): Promise<void> {
    await this.ctx.globalState.update(HISTORY_KEY, []);
    const dir = vscode.Uri.joinPath(this.ctx.globalStorageUri, 'history');
    await vscode.workspace.fs.delete(dir, { recursive: true });
    this.historyChanged.fire();
  }

  private historyPath(responseId: string): vscode.Uri {
    return vscode.Uri.joinPath(this.ctx.globalStorageUri, 'history', `${safeKey(responseId)}.json`);
  }

  async writeHistoryBody(responseId: string, requestText: string, responseText: string): Promise<void> {
    const uri = this.historyPath(responseId);
    await vscode.workspace.fs.writeFile(uri, Buffer.from(JSON.stringify({ requestText, responseText }), 'utf8'));
  }

  async readHistoryBody(responseId: string): Promise<{ requestText: string; responseText: string } | undefined> {
    try {
      const raw = await vscode.workspace.fs.readFile(this.historyPath(responseId));
      return JSON.parse(Buffer.from(raw).toString('utf8')) as { requestText: string; responseText: string };
    } catch {
      return undefined;
    }
  }

  get manualDirs(): ManualDirBinding[] {
    return this.ctx.globalState.get<ManualDirBinding[]>(MANUAL_DIRS_KEY, []);
  }

  async addManualDir(binding: ManualDirBinding): Promise<void> {
    const list = this.manualDirs.filter(b => !(b.scope === binding.scope && b.deviceId === binding.deviceId && b.path === binding.path));
    list.push(binding);
    await this.ctx.globalState.update(MANUAL_DIRS_KEY, list);
  }

  async removeManualDir(binding: ManualDirBinding): Promise<void> {
    await this.ctx.globalState.update(MANUAL_DIRS_KEY, this.manualDirs.filter(b =>
      !(b.scope === binding.scope && b.deviceId === binding.deviceId && b.path === binding.path)));
  }

  private manualDirUri(): vscode.Uri {
    return vscode.Uri.joinPath(this.ctx.globalStorageUri, 'manual');
  }

  private manualMeta(): ManualModuleMeta[] {
    return this.ctx.globalState.get<ManualModuleMeta[]>(MANUAL_MODULES_KEY, []);
  }

  private manualFileName(module: PersistedManualModule): string {
    const id = safeKey(`${module.scope}:${module.deviceId ?? ''}:${module.name}@${module.revision ?? ''}`);
    return `${id}.${module.format === 'yin' ? 'yin' : 'yang'}`;
  }

  /** Loads manual module texts from globalStorage; migrates legacy inline-text entries. */
  async loadManualModules(): Promise<PersistedManualModule[]> {
    const meta = this.manualMeta();
    if (!meta.length) return [];
    const dir = this.manualDirUri();
    const loaded: PersistedManualModule[] = [];
    let legacy = false;
    for (const entry of meta) {
      if (typeof entry.text === 'string') {
        legacy = true;
        const { file: _file, ...rest } = entry;
        loaded.push({ ...rest, text: entry.text } as PersistedManualModule);
        continue;
      }
      if (!entry.file) continue;
      try {
        const raw = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(dir, entry.file));
        const { file: _file, text: _text, ...rest } = entry;
        loaded.push({ ...rest, text: Buffer.from(raw).toString('utf8') } as PersistedManualModule);
      } catch {
        // Missing text file: drop the stale entry rather than importing an empty module.
      }
    }
    if (legacy) await this.saveManualModules(loaded);
    return loaded;
  }

  /** Texts go to globalStorage files; globalState keeps only lightweight metadata. */
  async saveManualModules(modules: PersistedManualModule[]): Promise<void> {
    const dir = this.manualDirUri();
    const previous = this.manualMeta().map(m => m.file).filter((f): f is string => !!f);
    await vscode.workspace.fs.createDirectory(dir);
    const nextMeta: ManualModuleMeta[] = [];
    const used = new Set<string>();
    for (const module of modules) {
      const file = this.manualFileName(module);
      used.add(file);
      await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(dir, file), Buffer.from(module.text, 'utf8'));
      const { text: _text, ...rest } = module;
      nextMeta.push({ ...rest, file });
    }
    for (const stale of new Set(previous)) {
      if (used.has(stale)) continue;
      try {
        await vscode.workspace.fs.delete(vscode.Uri.joinPath(dir, stale), { useTrash: false });
      } catch { /* already gone */ }
    }
    await this.ctx.globalState.update(MANUAL_MODULES_KEY, nextMeta);
  }

  /** Workspace drafts when a folder is open; globalStorage fallback otherwise so drafts always survive. */
  private draftDir(): vscode.Uri {
    const folder = vscode.workspace.workspaceFolders?.[0];
    return folder
      ? vscode.Uri.joinPath(folder.uri, '.yang-workbench', 'drafts')
      : vscode.Uri.joinPath(this.ctx.globalStorageUri, 'drafts');
  }

  async saveDraft(sessionKey: string, text: string, format: TextFormat): Promise<void> {
    const dir = this.draftDir();
    if (!dir) return;
    await vscode.workspace.fs.createDirectory(dir);
    await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(dir, `${safeKey(sessionKey)}.${format}`), Buffer.from(text, 'utf8'));
  }

  async loadDraft(sessionKey: string, format: TextFormat): Promise<string | undefined> {
    const dir = this.draftDir();
    if (!dir) return undefined;
    try {
      const raw = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(dir, `${safeKey(sessionKey)}.${format}`));
      return Buffer.from(raw).toString('utf8');
    } catch {
      return undefined;
    }
  }

  async clearDrafts(): Promise<void> {
    const dir = this.draftDir();
    if (dir) await vscode.workspace.fs.delete(dir, { recursive: true });
  }

  // ── Device-global operational state tree ─────────────────────────────────

  private stateTreePath(deviceId: string): vscode.Uri {
    return vscode.Uri.joinPath(this.ctx.globalStorageUri, 'state', `${safeKey(deviceId)}.xml`);
  }

  async getStateTree(deviceId: string): Promise<string> {
    const cached = this.stateTrees.get(deviceId);
    if (cached !== undefined) return cached;
    try {
      const raw = await vscode.workspace.fs.readFile(this.stateTreePath(deviceId));
      const text = Buffer.from(raw).toString('utf8');
      this.stateTrees.set(deviceId, text);
      return text;
    } catch {
      return '';
    }
  }

  /** Merges data elements from a <get> / <get-config> reply into the device's state tree recursively. */
  async mergeStateTree(deviceId: string, xml: string): Promise<string> {
    const incoming = WorkbenchState.dataElements(xml);
    const current = await this.getStateTree(deviceId);
    if (!incoming.length) return current;
    const merged = new Map<string, XmlElementLike>();
    for (const el of WorkbenchState.dataElements(current)) merged.set(WorkbenchState.elementKey(el), el);
    for (const el of incoming) {
      const key = WorkbenchState.elementKey(el);
      const prev = merged.get(key);
      merged.set(key, prev ? WorkbenchState.mergeElement(prev, el) : el);
    }
    const text = serializeXml([...merged.values()], { indent: 2 });
    this.stateTrees.set(deviceId, text);
    await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(this.ctx.globalStorageUri, 'state'));
    await vscode.workspace.fs.writeFile(this.stateTreePath(deviceId), Buffer.from(text, 'utf8'));
    return text;
  }

  async clearStateTree(deviceId: string): Promise<void> {
    this.stateTrees.delete(deviceId);
    try { await vscode.workspace.fs.delete(this.stateTreePath(deviceId)); } catch { /* already gone */ }
  }

  /** Extracts the <data> children of a NETCONF reply, or top-level elements of a config fragment. */
  static dataElements(xml: string): PlainElement[] {
    if (!xml.trim()) return [];
    try {
      const roots = parseXml(xml, { positions: false });
      const reply = roots.find(r => typeof r !== 'string' && r.name === 'rpc-reply');
      if (reply && typeof reply !== 'string') {
        const data = (reply.children ?? []).find(c => typeof c !== 'string' && c.name === 'data');
        return data && typeof data !== 'string'
          ? (data.children ?? []).filter((c): c is PlainElement => typeof c !== 'string')
          : [];
      }
      return roots.filter((c): c is PlainElement => typeof c !== 'string');
    } catch {
      return [];
    }
  }

  private static elementKey(el: XmlElementLike): string {
    return `${el.ns ?? ''}|${el.name}`;
  }

  /** Recursive subtree merge: partial <get> replies only replace their tracked leaves. */
  private static mergeElement(prev: XmlElementLike, next: XmlElementLike): XmlElementLike {
    const kids = new Map<string, XmlElementLike>();
    for (const c of [...(prev.children ?? []), ...(next.children ?? [])]) {
      if (typeof c === 'string') continue;
      const key = WorkbenchState.elementKey(c);
      const existing = kids.get(key);
      kids.set(key, existing ? WorkbenchState.mergeElement(existing, c) : c);
    }
    const textOf = (el: XmlElementLike): string =>
      (el.children ?? []).filter((c): c is string => typeof c === 'string').join('').trim();
    const nextText = textOf(next);
    const children: XmlChild[] = [];
    if (nextText || (!kids.size && textOf(prev))) children.push(nextText || textOf(prev));
    children.push(...kids.values());
    return { ...next, children };
  }
}

export function safeKey(key: string): string {
  return key.replace(/[^A-Za-z0-9@._-]/g, '_');
}
