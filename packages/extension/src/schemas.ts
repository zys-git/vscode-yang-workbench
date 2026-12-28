import * as vscode from 'vscode';
import { basename, extname } from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import {
  ModelCache,
  buildSchemaBundle,
  buildSourceChain,
  compileFromModuleNames,
  compileFromYangLibrary,
  declaredDeps,
  moduleKey,
  parseModuleIdentity,
  precheckModules,
  readModuleDirectory,
  type IndexedModule
} from '@yang-workbench/core';
import type { BundleModuleEntry, ImportOutcome, ImportResult, ModelScope, SchemaBundle, YangModuleSource } from '@yang-workbench/core/protocol';
import { DeviceManager } from './devices.js';
import type { LogSink } from './logger.js';
import { WorkbenchState } from './state.js';

export type SchemaScope = 'device' | 'workspace' | 'global';

export interface SchemaTreeItemOptions {
  deviceId?: string;
  moduleName?: string;
  moduleRevision?: string;
  sourcePath?: string;
  contextValue?: string;
  groupId?: SchemaScope;
}

export class SchemaTreeItem extends vscode.TreeItem {
  readonly kind: 'group' | 'module' | 'binding';
  readonly deviceId?: string;
  readonly moduleName?: string;
  readonly moduleRevision?: string;
  readonly sourcePath?: string;
  readonly groupId?: SchemaScope;

  constructor(kind: 'group' | 'module' | 'binding', label: string, description?: string, opts: SchemaTreeItemOptions = {}) {
    super(label, kind === 'group' ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
    this.kind = kind;
    this.deviceId = opts.deviceId;
    this.moduleName = opts.moduleName;
    this.moduleRevision = opts.moduleRevision;
    this.sourcePath = opts.sourcePath;
    this.groupId = opts.groupId;
    this.description = description;
    this.tooltip = description ? `${label}  ${description}` : label;
    this.iconPath = new vscode.ThemeIcon(
      kind === 'group' ? (opts.groupId === 'global' ? 'globe' : opts.groupId === 'workspace' ? 'folder-library' : 'vm')
        : kind === 'binding' ? 'folder' : 'file-code'
    );
    this.contextValue = opts.contextValue ?? kind;
    if (kind === 'module') {
      // TreeItem.command fires on every click (including both clicks of a double-click).
      // The command handler distinguishes single vs double click by timestamp.
      this.command = {
        command: 'yangWorkbench.onModuleClick',
        title: '查看 YANG 源码',
        arguments: [{ deviceId: opts.deviceId, moduleName: opts.moduleName, moduleRevision: opts.moduleRevision }]
      };
    }
  }
}

interface DeviceModuleView {
  readonly name: string;
  readonly revision?: string;
  readonly scope: 'auto' | 'device';
  readonly override?: boolean;
  readonly source?: string;
}

export interface DownloadedModule {
  readonly name: string;
  readonly revision?: string;
  readonly source: string;
  readonly dependency: boolean;
}

export interface DownloadResult {
  readonly downloaded: DownloadedModule[];
  readonly missing: string[];
  readonly skipped: string[];
  readonly scope: SchemaScope;
  readonly message: string;
}

type ManagedModule = IndexedModule & { enabled?: boolean };

const SCOPE_LABEL: Record<SchemaScope, string> = { global: '全局', workspace: '工作区', device: '设备' };

export class SchemaManager implements vscode.TreeDataProvider<SchemaTreeItem> {
  private readonly changed = new vscode.EventEmitter<SchemaTreeItem | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private memoryModules: ManagedModule[];
  private readonly bundles = new Map<string, SchemaBundle>();
  private readonly building = new Map<string, Promise<SchemaBundle>>();
  private readonly cache: ModelCache;
  private deviceModules: DeviceModuleView[] = [];
  private activeDeviceId?: string;
  private importing = false;

  constructor(private readonly ctx: vscode.ExtensionContext, private readonly state: WorkbenchState, private readonly devices: DeviceManager, private readonly logger: LogSink) {
    this.cache = new ModelCache(ctx.globalStorageUri.fsPath + '/models',
      vscode.workspace.getConfiguration('yangWorkbench').get<number>('maxModelCacheMb', 200));
    this.memoryModules = [];
  }

  /** Loads persisted imported modules (texts live in globalStorage files). */
  async init(): Promise<void> {
    const persisted = await this.state.loadManualModules();
    this.memoryModules = persisted.map(m => ({ ...m, enabled: m.enabled !== false }));
    this.refresh();
  }

  getTreeItem(element: SchemaTreeItem): vscode.TreeItem {
    return element;
  }

  get activeDevice(): string | undefined {
    return this.activeDeviceId;
  }

  async getChildren(element?: SchemaTreeItem): Promise<SchemaTreeItem[]> {
    if (!element) {
      const globalCount = this.scopeModules('global').length;
      const workspaceCount = this.scopeModules('workspace').length;
      const wsDirs = this.state.manualDirs.filter(d => d.scope === 'workspace').length;
      const device = this.activeDeviceId ? this.state.devices.find(d => d.id === this.activeDeviceId) : undefined;
      const deviceCount = this.deviceItems().length;
      return [
        new SchemaTreeItem('group', '全局', `${globalCount} modules`, { groupId: 'global', contextValue: 'scope-global' }),
        new SchemaTreeItem('group', '工作区', `${workspaceCount} modules${wsDirs ? ` · ${wsDirs} dir` : ''}`, { groupId: 'workspace', contextValue: 'scope-workspace' }),
        new SchemaTreeItem('group', '设备', `${device ? `${device.name} · ` : ''}${deviceCount} modules`, { groupId: 'device', deviceId: this.activeDeviceId, contextValue: 'scope-device' })
      ];
    }
    if (element.kind === 'group') {
      if (element.groupId === 'global') {
        return this.scopeModules('global').map(m => this.moduleItem(m, 'global'));
      }
      if (element.groupId === 'workspace') {
        const mods = this.scopeModules('workspace').map(m => this.moduleItem(m, 'workspace'));
        const bindings = this.state.manualDirs.filter(d => d.scope === 'workspace')
          .map(d => new SchemaTreeItem('binding', d.path, '绑定目录', {
            deviceId: d.deviceId, sourcePath: d.path, contextValue: 'binding'
          }));
        return [...mods, ...bindings];
      }
      if (element.groupId === 'device') return this.deviceItems();
    }
    return [];
  }

  private scopeModules(scope: SchemaScope): ManagedModule[] {
    return this.memoryModules.filter(m => m.enabled !== false && m.scope === scope);
  }

  private moduleItem(m: ManagedModule, tag: SchemaScope): SchemaTreeItem {
    const override = m.scope === 'device' && !!m.override;
    const description = override ? `[${SCOPE_LABEL[tag]} · OVERRIDE]` : `[${SCOPE_LABEL[tag]}]`;
    const contextValue = override ? 'module-override'
      : m.scope === 'device' ? 'module-device'
      : m.scope === 'workspace' ? 'module-workspace' : 'module-global';
    return new SchemaTreeItem('module', moduleKey(m.name, m.revision), description, {
      deviceId: m.deviceId, moduleName: m.name, moduleRevision: m.revision,
      sourcePath: m.source, contextValue
    });
  }

  private deviceItems(): SchemaTreeItem[] {
    const activeId = this.activeDeviceId;
    const imports = this.memoryModules.filter(m => m.enabled !== false && m.scope === 'device' &&
      (!activeId || !m.deviceId || m.deviceId === activeId));
    const items = imports.map(m => {
      const item = this.moduleItem(m, 'device');
      return activeId || !m.deviceId ? item : new SchemaTreeItem('module', moduleKey(m.name, m.revision),
        `${item.description} · ${this.state.devices.find(d => d.id === m.deviceId)?.name ?? m.deviceId}`, {
          deviceId: m.deviceId, moduleName: m.name, moduleRevision: m.revision,
          sourcePath: m.source, contextValue: item.contextValue
        });
    });
    const shadowed = new Set(imports.map(m => m.name));
    for (const m of this.deviceModules) {
      if (m.scope !== 'auto' || shadowed.has(m.name)) continue;
      const autoItem = new SchemaTreeItem('module', moduleKey(m.name, m.revision), '[自动来源]', {
        deviceId: activeId, moduleName: m.name, moduleRevision: m.revision,
        sourcePath: m.source, contextValue: 'module-auto'
      });
      autoItem.tooltip = `自动来源：设备 hello / <yang-library> 通告的模块，经 NETCONF <get-schema>（ietf-netconf-monitoring）拉取 YANG 源码，缓存在本地模型缓存中${m.source ? ` · ${m.source}` : ''}`;
      items.push(autoItem);
    }
    return items;
  }

  get manualCount(): number {
    return this.memoryModules.filter(m => m.enabled !== false).length;
  }

  get isImporting(): boolean {
    return this.importing;
  }

  refresh(): void {
    this.changed.fire(undefined);
  }

  private allIndexedModules(): IndexedModule[] {
    return this.memoryModules.filter(m => m.enabled !== false);
  }

  async buildBundle(deviceId: string, target: string): Promise<SchemaBundle> {
    // Schema modules do not depend on the datastore: one cached bundle serves every target of a device.
    const cached = this.bundles.get(deviceId);
    if (cached) return cached;
    const pending = this.building.get(deviceId);
    if (pending) return pending;
    const task = this.buildBundleInner(deviceId, target).finally(() => {
      if (this.building.get(deviceId) === task) this.building.delete(deviceId);
    });
    this.building.set(deviceId, task);
    return task;
  }

  private async buildBundleInner(deviceId: string, target: string): Promise<SchemaBundle> {
    const session = this.devices.getSession(deviceId);
    if (!session) throw new Error('Device is not connected');
    this.activeDeviceId = deviceId;

    const allModules = this.allIndexedModules();
    const deviceManual = allModules.filter(m => m.scope === 'device' && m.deviceId === deviceId);
    const workspaceManual = allModules.filter(m => m.scope === 'workspace');
    const globalManual = allModules.filter(m => m.scope === 'global');
    const imported = [...globalManual, ...workspaceManual, ...deviceManual];

    // Device automatic schema is best-effort: imported models alone must still produce a usable view.
    let autoSource: YangModuleSource | undefined;
    let autoModules: Array<{ name: string; revision?: string }> = [];
    let autoError: string | undefined;
    try {
      autoSource = await session.getSchemaSource();
      const library = await session.getYangLibrary() as {
        moduleSets?: Array<{ modules: Array<{ name: string; revision?: string }>; importOnly?: Array<{ name: string; revision?: string }>; importOnlyModules?: Array<{ name: string; revision?: string }> }>;
      } | undefined;
      if (library?.moduleSets) {
        // Read the module list directly from yang-library instead of compiling in the host
        // (the Worker compiles the bundle once; host-side compilation doubled startup cost).
        for (const set of library.moduleSets) {
          const importOnly = (set as unknown as { importOnly?: Array<{ name: string; revision?: string }>; importOnlyModules?: Array<{ name: string; revision?: string }> }).importOnly
            ?? (set as unknown as { importOnlyModules?: Array<{ name: string; revision?: string }> }).importOnlyModules ?? [];
          for (const m of set.modules) autoModules.push({ name: m.name, revision: m.revision || undefined });
          for (const m of importOnly) autoModules.push({ name: m.name, revision: m.revision || undefined });
        }
      } else {
        const caps = await session.capabilities();
        autoModules = caps.modules.map(m => ({ name: m.name, revision: m.revision }));
      }
    } catch (err) {
      autoError = err instanceof Error ? err.message : String(err);
      this.logger.appendLine(`[${deviceId}] device automatic schema unavailable: ${autoError}`);
    }
    autoModules = [...new Map(autoModules.map(m => [m.name, m])).values()];

    // Pull the automatic source texts in parallel (disk cache first) so the Worker bundle
    // carries device-native modules without one network round-trip per module.
    const autoIndexed: IndexedModule[] = [];
    if (autoSource && autoModules.length) {
      const queue = [...autoModules];
      const worker = async (): Promise<void> => {
        for (;;) {
          const m = queue.shift();
          if (!m) return;
          try {
            const cacheKey = moduleKey(m.name, m.revision);
            const cachedText = await this.cache.get(cacheKey) ?? await this.cache.get(m.name);
            if (cachedText) {
              autoIndexed.push({ name: m.name, revision: m.revision, text: cachedText, source: `cache:${cacheKey}`, scope: 'auto', format: 'yang' });
              continue;
            }
            const found = await autoSource!.load(m.name, m.revision) ?? await autoSource!.load(m.name);
            if (!found) continue;
            const text = typeof found.text === 'string' ? found.text : Buffer.from(found.text).toString('utf8');
            autoIndexed.push({ name: m.name, revision: m.revision, text, source: found.source ?? 'get-schema', scope: 'auto', format: found.format ?? 'yang' });
          } catch (err) {
            this.logger.appendLine(`[${deviceId}] load auto module ${m.name} failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(6, autoModules.length) }, () => worker()));
    }

    // Effective view per priority: device import > auto source > workspace import > global import.
    const effective = new Map<string, { name: string; revision?: string; scope: ModelScope; override?: boolean; source?: string }>();
    for (const m of globalManual) effective.set(m.name, { name: m.name, revision: m.revision, scope: 'global', source: m.source });
    for (const m of workspaceManual) effective.set(m.name, { name: m.name, revision: m.revision, scope: 'workspace', source: m.source });
    for (const m of autoModules) effective.set(m.name, { name: m.name, revision: m.revision, scope: 'auto' });
    for (const m of deviceManual) {
      effective.set(m.name, { name: m.name, revision: m.revision, scope: 'device', override: m.override, source: m.source });
    }
    if (!effective.size) {
      throw new Error(autoError ? `NO_SCHEMA: ${autoError}` : 'NO_SCHEMA');
    }

    const schemaModules = [...effective.values()].map(m => ({ name: m.name, revision: m.revision }));
    const catalog: BundleModuleEntry[] = [...effective.values()].map(m => ({
      key: moduleKey(m.name, m.revision), name: m.name, revision: m.revision, scope: m.scope,
      ...(m.override ? { override: true } : {}), ...(m.source ? { source: m.source } : {})
    }));

    const bundle = await buildSchemaBundle({
      deviceId, target, format: 'xml', modules: [...imported, ...autoIndexed], schemaModules, catalog
    });
    const compiledNames = new Set(bundle.compile ?? schemaModules.map(m => m.name));
    if (!compiledNames.size) throw new Error('NO_SCHEMA: 未取得任何可编译的模型源码');
    this.bundles.set(deviceId, bundle);
    this.deviceModules = [...effective.values()]
      .filter(m => (m.scope === 'auto' || m.scope === 'device') && compiledNames.has(m.name))
      .map(m => ({
        name: m.name, revision: m.revision, scope: m.scope as 'auto' | 'device',
        override: m.override, source: m.source
      }));
    this.state.setStatus({ modules: compiledNames.size, schemaUnavailable: false });
    this.refresh();
    for (const [name, text] of Object.entries(bundle.modules)) {
      await this.cache.put(name, text);
    }
    return bundle;
  }

  invalidate(deviceId?: string): void {
    for (const key of [...this.bundles.keys()]) {
      if (!deviceId || key === deviceId || key.startsWith(`${deviceId}:`)) this.bundles.delete(key);
    }
    for (const key of [...this.building.keys()]) {
      if (!deviceId || key === deviceId || key.startsWith(`${deviceId}:`)) this.building.delete(key);
    }
    this.refresh();
  }

  /** Prompts for file mode (multi-select files, or recursive directory) then reads the module texts. */
  private async collectModuleTexts(scope: SchemaScope, deviceId?: string): Promise<Array<{ text: string; source: string }>> {
    // Electron cannot combine file+directory selection on Windows/Linux: a dialog with both
    // flags silently becomes a single directory picker. Ask for the mode first so multi-select works.
    type Mode = { label: string; description: string; mode: 'files' | 'dir' };
    const modes: Mode[] = [
      { label: '$(files) 选择模型文件（可多选）', description: '.yang / .yin / .zip', mode: 'files' },
      { label: '$(folder-opened) 选择模型目录（递归扫描）', description: '.yang / .yin', mode: 'dir' }
    ];
    const pickedMode = await vscode.window.showQuickPick(modes, {
      title: '导入 YANG 模型',
      placeHolder: '选择导入方式'
    });
    if (!pickedMode) return [];

    const picked = pickedMode.mode === 'dir'
      ? await vscode.window.showOpenDialog({
          canSelectMany: true,
          canSelectFiles: false,
          canSelectFolders: true,
          openLabel: '导入模型目录'
        })
      : await vscode.window.showOpenDialog({
          canSelectMany: true,
          canSelectFiles: true,
          canSelectFolders: false,
          filters: { 'YANG 模型': ['yang', 'yin', 'zip'] },
          openLabel: '导入 YANG 模块（可多选）'
        });
    if (!picked?.length) return [];

    const texts: Array<{ text: string; source: string }> = [];
    for (const uri of picked) {
      try {
        const stat = await vscode.workspace.fs.stat(uri);
        if (stat.type === vscode.FileType.Directory) {
          const mods = await readModuleDirectory(uri.fsPath, scope, deviceId);
          texts.push(...mods.map(m => ({ text: m.text, source: m.source })));
        } else if (extname(uri.fsPath).toLowerCase() === '.zip') {
          const bytes = await vscode.workspace.fs.readFile(uri);
          const entries = unzipSync(new Uint8Array(bytes));
          for (const [name, data] of Object.entries(entries)) {
            if (name.endsWith('/') || !/\.(yang|yin)$/i.test(name)) continue;
            texts.push({ text: strFromU8(data), source: `${basename(uri.fsPath)}/${name}` });
          }
        } else {
          const bytes = await vscode.workspace.fs.readFile(uri);
          texts.push({ text: Buffer.from(bytes).toString('utf8'), source: uri.fsPath });
        }
      } catch (err) {
        this.logger.appendLine(`read model source failed: ${uri.toString()} ${err instanceof Error ? err.message : String(err)}`);
        vscode.window.showWarningMessage(`无法读取：${uri.fsPath}（${err instanceof Error ? err.message : String(err)}）`);
      }
    }
    if (!texts.length) {
      vscode.window.showWarningMessage('所选路径下未找到 .yang / .yin 模型文件');
    }
    return texts;
  }

  private static isErrorDiagnostic(d: ImportResult['diagnostics'][number]): boolean {
    if (d.severity) return d.severity === 'error';
    return d.message.startsWith('ERR_') || /error|invalid|syntax|not found/i.test(d.message);
  }

  private static shortPath(file: string): string {
    const parts = file.split(/[\\/]/).filter(Boolean);
    return parts.length <= 2 ? file : `…/${parts.slice(-2).join('/')}`;
  }

  private async openDiagnosticSource(file: string, line: number): Promise<boolean> {
    if (!file) return false;
    try {
      const stat = await vscode.workspace.fs.stat(vscode.Uri.file(file));
      if (stat.type !== vscode.FileType.File) return false;
    } catch {
      return false; // virtual source (e.g. zip entry)
    }
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
      const editor = await vscode.window.showTextDocument(doc, { preview: true });
      const pos = new vscode.Position(Math.max(0, line - 1), 0);
      editor.selection = new vscode.Selection(pos, pos);
      editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      return true;
    } catch {
      return false;
    }
  }

  /** Global / workspace / device / auto sources that can satisfy import & include dependencies. */
  private async collectPrecheckContext(incomingTexts: readonly { text: string }[]): Promise<Array<{ text: string; source: string }>> {
    const deps = new Set(incomingTexts.flatMap(t => declaredDeps(t.text)));
    const manual = this.memoryModules.filter(m => m.enabled !== false &&
      (m.scope === 'global' || m.scope === 'workspace' || (m.scope === 'device' && (!m.deviceId || m.deviceId === this.activeDeviceId))));
    const context = manual.map(m => ({ text: m.text, source: m.source }));
    const covered = new Set([...manual.map(m => m.name), ...incomingTexts.map(t => parseModuleIdentity(t.text).name)]);
    const missingDeps = [...deps].filter(d => !covered.has(d));
    if (missingDeps.length) {
      try {
        const source = await this.devices.getSession(this.activeDeviceId ?? '')?.getSchemaSource();
        if (source) {
          for (const dep of missingDeps) {
            const found = await source.load(dep);
            if (found) context.push({ text: typeof found.text === 'string' ? found.text : Buffer.from(found.text).toString('utf8'), source: found.source ?? `get-schema:${dep}` });
          }
        }
      } catch (err) {
        this.logger.appendLine(`[precheck] auto source dependency lookup failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return context;
  }

  /** Precheck report shown to user; never silently modifies生效模型源. */
  private async confirmImport(result: ImportResult): Promise<boolean> {
    const errors = result.diagnostics.filter(d => SchemaManager.isErrorDiagnostic(d));
    const warnings = result.diagnostics.filter(d => !SchemaManager.isErrorDiagnostic(d));
    const summary = `预检完成：${result.modules.length} 个模块${errors.length ? ` · ${errors.length} 个错误` : ''}${warnings.length ? ` · ${warnings.length} 个警告` : ''}`;
    this.logger.appendLine(`[IMPORT_PRECHECK] ${summary}`);
    for (const c of result.conflicts) {
      this.logger.appendLine(`[IMPORT_PRECHECK] WARN 重复模块 ${c.name}：${c.incoming} 将替换 ${c.existing}`);
    }
    for (const dep of result.satisfiedDeps ?? []) {
      this.logger.appendLine(`[IMPORT_PRECHECK] INFO 依赖 ${dep} 已由全局 / 工作区 / 设备自动模型源满足`);
    }
    for (const dep of result.missingDeps) {
      this.logger.appendLine(`[IMPORT_PRECHECK] WARN 缺失依赖 ${dep}（全局 / 工作区 / 自动源均未找到）`);
    }
    for (const d of result.diagnostics) {
      this.logger.appendLine(`[IMPORT_PRECHECK] ${SchemaManager.isErrorDiagnostic(d) ? 'ERROR' : 'WARN'} ${d.file || '(全局)'}:${d.line} ${d.message}`);
    }
    type Item = vscode.QuickPickItem & { action?: 'confirm' | 'cancel'; file?: string; line?: number };
    const items: Item[] = [
      { label: '$(check) 确认纳入生效模型源', description: `导入 ${result.modules.length} 个模块`, action: 'confirm' },
      { label: '$(close) 取消导入', description: '不改动任何模型源', action: 'cancel' },
      { label: '预检结果', kind: vscode.QuickPickItemKind.Separator },
      {
        label: `$(info) 可解析模块 ${result.modules.length} 个`,
        description: result.modules.slice(0, 3).map(m => moduleKey(m.name, m.revision)).join(', ') + (result.modules.length > 3 ? ` 等 ${result.modules.length} 个` : '')
      },
      ...(result.satisfiedDeps ?? []).map(dep => ({
        label: `$(check) 依赖已满足：${dep}`,
        description: '已从全局 / 工作区 / 设备自动模型源自动解析'
      })),
      ...result.missingDeps.map(dep => ({
        label: `$(warning) 缺失依赖：${dep}`,
        description: '全局 / 工作区 / 自动源均未找到，将尝试由 builtin 模型满足'
      })),
      ...result.conflicts.map(c => ({
        label: `$(warning) 重复模块：${c.name}`,
        description: `保留后导入的 ${SchemaManager.shortPath(c.incoming)}，替换 ${SchemaManager.shortPath(c.existing)}`
      })),
      ...warnings.slice(0, 10).map(d => ({
        label: `$(warning) ${SchemaManager.shortPath(d.file)}:${d.line} ${d.message}`,
        description: d.file ? '点击跳转到源码行' : '警告',
        file: d.file,
        line: d.line
      })),
      ...errors.slice(0, 30).map(d => ({
        label: `$(error) ${SchemaManager.shortPath(d.file || '(全局)')}:${d.line} ${d.message}`,
        description: d.file ? '点击跳转到源码行（错误模块不会纳入）' : '预检错误',
        file: d.file,
        line: d.line
      }))
    ];
    for (;;) {
      const picked = await vscode.window.showQuickPick(items, {
        title: 'YANG 模型预检',
        placeHolder: `${summary}｜选择「确认纳入生效模型源」完成导入，Esc 取消`,
        ignoreFocusOut: true
      });
      if (!picked) return false;
      if (picked.action === 'confirm') return true;
      if (picked.action === 'cancel') return false;
      if (picked.file) {
        const opened = await this.openDiagnosticSource(picked.file, picked.line ?? 1);
        if (!opened) await vscode.window.showInformationMessage(`无法跳转到源码：${picked.file}:${picked.line ?? 1}`);
      }
      // Non-action rows loop back to the report so the flow never silently dies.
    }
  }

  async importFiles(scope: SchemaScope, deviceId?: string, options?: { quiet?: boolean }): Promise<ImportOutcome> {
    if (scope === 'device' && !deviceId) {
      const message = '请先选择目标设备：设备级导入需要绑定到一台设备';
      if (!options?.quiet) void vscode.window.showWarningMessage(message);
      return { status: 'failed', message };
    }
    if (this.importing) {
      const message = '已有导入流程正在进行，请先完成当前对话框';
      if (!options?.quiet) void vscode.window.showInformationMessage(message);
      return { status: 'busy', message };
    }
    this.importing = true;
    try {
      const texts = await this.collectModuleTexts(scope, deviceId);
      if (!texts.length) return { status: 'cancelled' };

      const context = await this.collectPrecheckContext(texts);
      const result = await precheckModules(texts, { context });
      if (!await this.confirmImport(result)) {
        this.logger.appendLine('[IMPORT_PRECHECK] 用户取消导入');
        return { status: 'cancelled', result };
      }

      const errors = result.diagnostics.filter(d => SchemaManager.isErrorDiagnostic(d));
      const globalError = errors.find(d => !d.file);
      if (globalError) {
        const message = `预检失败：${globalError.message}`;
        this.logger.appendLine(`[IMPORT_FAILED] ${message}`);
        void vscode.window.showErrorMessage(message);
        return { status: 'failed', message, result };
      }
      const errorFiles = new Set(errors.map(d => d.file));
      const identBySource = new Map(result.modules.map(m => [m.source, m]));
      const okTexts = texts.filter(t => !errorFiles.has(t.source) && identBySource.has(t.source));
      if (!okTexts.length) {
        const message = '所有模块均未通过预检，未纳入生效模型源';
        this.logger.appendLine(`[IMPORT_FAILED] ${message}`);
        void vscode.window.showErrorMessage(message);
        return { status: 'failed', message, result };
      }
      if (errors.length) {
        this.logger.appendLine(`[IMPORT_PRECHECK] ${errors.length} 个文件存在错误，已排除：${[...errorFiles].join(', ')}`);
      }

      // OVERRIDE is opt-in: only when the user explicitly chooses it on a shadow conflict.
      let override = false;
      let toImport = okTexts;
      if (scope === 'device') {
        const okNames = new Set(okTexts.map(t => identBySource.get(t.source)!.name));
        const shadowed = this.deviceModules.filter(m => okNames.has(m.name) && m.scope === 'auto');
        if (shadowed.length) {
          const names = [...new Set(shadowed.map(m => m.name))];
          const choice = await vscode.window.showWarningMessage(
            `导入的 ${names.slice(0, 5).join(', ')}${names.length > 5 ? ` 等 ${names.length} 个模块` : ''} 与设备自动模型源同名`,
            {
              modal: true,
              detail: '覆盖自动来源 (OVERRIDE)：对导入模块及其依赖锁定，缺失依赖直接报错。\n保留自动来源：跳过冲突模块，其余模块正常导入。'
            },
            '覆盖自动来源 (OVERRIDE)',
            '保留自动来源'
          );
          if (!choice) return { status: 'cancelled', result };
          if (choice === '覆盖自动来源 (OVERRIDE)') {
            override = true;
          } else {
            toImport = okTexts.filter(t => !shadowed.some(m => m.name === identBySource.get(t.source)!.name));
            if (!toImport.length) {
              const message = '已保留设备自动模型源，未导入冲突模块';
              if (!options?.quiet) void vscode.window.showInformationMessage(message);
              return { status: 'cancelled', message, result };
            }
          }
        }
      }

      let imported = 0;
      for (const item of toImport) {
        const ident = identBySource.get(item.source)!;
        const idx = this.memoryModules.findIndex(m => m.name === ident.name && m.revision === ident.revision && m.scope === scope && m.deviceId === deviceId);
        const entry: ManagedModule = {
          name: ident.name, revision: ident.revision, text: item.text, source: item.source,
          format: item.text.trimStart().startsWith('<') ? 'yin' : 'yang',
          scope, deviceId, override, enabled: true
        };
        if (idx >= 0) this.memoryModules.splice(idx, 1, entry);
        else this.memoryModules.push(entry);
        imported++;
      }
      await this.persist();
      if (scope === 'device') this.invalidate(deviceId);
      else this.invalidate();
      const message = `已导入 ${imported} 个 YANG 模块（${SCOPE_LABEL[scope]}作用域${override ? ' · OVERRIDE' : ''}）`;
      if (!options?.quiet) void vscode.window.showInformationMessage(message);
      return { status: 'imported', imported, message, result };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.appendLine(`import failed: ${err instanceof Error ? err.stack ?? message : message}`);
      void vscode.window.showErrorMessage(`导入失败：${message}`);
      return { status: 'failed', message };
    } finally {
      this.importing = false;
    }
  }

  async bindModelDir(scope: SchemaScope, deviceId?: string): Promise<void> {
    if (scope === 'device' && !deviceId) {
      void vscode.window.showWarningMessage('请先选择目标设备：设备级目录绑定需要绑定到一台设备');
      return;
    }
    if (this.importing) {
      void vscode.window.showInformationMessage('已有导入流程正在进行，请先完成当前对话框');
      return;
    }
    this.importing = true;
    try {
      const picked = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, openLabel: '绑定 YANG 模型目录' });
      if (!picked?.[0]) return;
      const dirPath = picked[0].fsPath;
      const mods = await readModuleDirectory(dirPath, scope, deviceId);
      if (!mods.length) {
        void vscode.window.showWarningMessage('所选目录下未找到 .yang / .yin 模型文件');
        return;
      }
      const texts = mods.map(m => ({ text: m.text, source: m.source }));
      const context = await this.collectPrecheckContext(texts);
      const result = await precheckModules(texts, { context });
      if (!await this.confirmImport(result)) return;
      const errorFiles = new Set(result.diagnostics.filter(d => SchemaManager.isErrorDiagnostic(d)).map(d => d.file));
      const okMods = mods.filter(m => !errorFiles.has(m.source) && m.text.trim());
      for (const m of okMods) {
        const idx = this.memoryModules.findIndex(x => x.name === m.name && x.revision === m.revision && x.scope === scope && x.deviceId === deviceId);
        const entry: ManagedModule = { ...m, scope, deviceId, override: false, enabled: true };
        if (idx >= 0) this.memoryModules.splice(idx, 1, entry);
        else this.memoryModules.push(entry);
      }
      await this.state.addManualDir({ scope, deviceId, path: dirPath, override: false });
      await this.persist();
      if (scope === 'device') this.invalidate(deviceId);
      else this.invalidate();
      vscode.window.showInformationMessage(`已绑定模型目录：${dirPath}（${okMods.length} 模块）`);
    } finally {
      this.importing = false;
    }
  }

  async rescanModelDir(item?: SchemaTreeItem): Promise<void> {
    const dirs = item?.sourcePath
      ? this.state.manualDirs.filter(d => d.path === item.sourcePath)
      : this.state.manualDirs;
    for (const d of dirs) {
      this.memoryModules = this.memoryModules.filter(m => m.source !== d.path && !m.source.startsWith(d.path + '/'));
      const mods = await readModuleDirectory(d.path, d.scope, d.deviceId);
      this.memoryModules.push(...mods.map(m => ({ ...m, override: d.override, enabled: true })));
    }
    await this.persist();
    this.invalidate();
    vscode.window.showInformationMessage(`已重新扫描 ${dirs.length} 个绑定目录`);
  }

  async setDeviceOverride(item?: SchemaTreeItem): Promise<void> {
    if (!item?.moduleName) return;
    const deviceId = item.deviceId ?? this.activeDeviceId;
    if (!deviceId) return;
    const existing = this.memoryModules.find(m => m.name === item.moduleName && m.revision === item.moduleRevision && m.scope === 'device' && m.deviceId === deviceId);
    if (existing) {
      this.memoryModules.splice(this.memoryModules.indexOf(existing), 1, { ...existing, override: true, enabled: true });
    } else {
      const session = this.devices.getSession(deviceId);
      const text = await session?.getSchemaSource().then(s => s?.load(item.moduleName!, item.moduleRevision)).then(r => r?.text);
      if (!text) {
        await vscode.window.showWarningMessage('无法取得该模块源码，无法设为设备级覆盖');
        return;
      }
      this.memoryModules.push({
        name: item.moduleName, revision: item.moduleRevision, text, source: item.sourcePath ?? `override:${item.moduleName}`,
        format: 'yang', scope: 'device', deviceId, override: true, enabled: true
      });
    }
    await this.persist();
    this.invalidate(deviceId);
    vscode.window.showInformationMessage(`已设为设备级覆盖（OVERRIDE）：${item.moduleName}`);
  }

  async clearDeviceOverride(item?: SchemaTreeItem): Promise<void> {
    if (!item?.moduleName) return;
    this.memoryModules = this.memoryModules.filter(m => !(m.name === item.moduleName && m.revision === item.moduleRevision && m.deviceId === (item.deviceId ?? this.activeDeviceId)));
    await this.persist();
    this.invalidate(item.deviceId);
    vscode.window.showInformationMessage(`已恢复自动来源：${item.moduleName}`);
  }

  async removeManualSource(item?: SchemaTreeItem): Promise<void> {
    if (!item?.moduleName || !item.sourcePath) return;
    this.memoryModules = this.memoryModules.filter(m => !(m.name === item.moduleName && m.revision === item.moduleRevision && m.source === item.sourcePath));
    await this.persist();
    this.invalidate(item.deviceId);
    this.refresh();
  }

  async viewYangSource(item?: SchemaTreeItem | { moduleName?: string; moduleRevision?: string; deviceId?: string }): Promise<void> {
    if (!item?.moduleName) return;
    const mod = this.memoryModules.find(m => m.name === item.moduleName && m.revision === item.moduleRevision)
      ?? this.deviceModules.find(m => m.name === item.moduleName && m.revision === item.moduleRevision);
    let text = mod ? (mod as { text?: string }).text : undefined;
    if (!text) {
      const key = item.moduleRevision ? `${item.moduleName}@${item.moduleRevision}` : item.moduleName;
      text = await this.cache.get(key) ?? await this.cache.get(item.moduleName);
    }
    if (!text) {
      await vscode.window.showWarningMessage('当前无该模块的本地源码（仅设备自动来源）');
      return;
    }
    const doc = await vscode.workspace.openTextDocument({ language: 'yang', content: text });
    await vscode.window.showTextDocument(doc, { preview: true });
  }

  /** Where each advertised module is currently available: device import > workspace > global > auto. */
  getModelStatus(): Record<string, ModelScope> {
    const status: Record<string, ModelScope> = {};
    for (const m of this.memoryModules) {
      if (m.enabled === false) continue;
      if (m.scope === 'global') status[m.name] = 'global';
    }
    for (const m of this.memoryModules) {
      if (m.enabled === false) continue;
      if (m.scope === 'workspace') status[m.name] = 'workspace';
    }
    for (const m of this.deviceModules) status[m.name] = m.scope;
    for (const m of this.memoryModules) {
      if (m.enabled === false) continue;
      if (m.scope === 'device') status[m.name] = 'device';
    }
    return status;
  }

  /** Downloads selected device modules plus their import/include closure into a chosen scope. */
  async downloadFromDevice(
    deviceId: string,
    scope: SchemaScope,
    selections: readonly { name: string; revision?: string }[],
    includeDeps = true
  ): Promise<DownloadResult> {
    const session = this.devices.getSession(deviceId);
    if (!session) throw new Error('设备未连接，无法下载模型');
    const caps = await session.capabilities();
    const hasGetSchema = caps.capabilities.some(c =>
      c.includes('ietf-netconf-monitoring') || c.includes('get-schema') || c.includes('NETCONF_MONITORING'));
    if (!hasGetSchema) {
      const message = `设备未通告 ietf-netconf-monitoring / get-schema 能力（当前 ${caps.capabilities.length} 条 capability），` +
        '无法通过 NETCONF 下载 YANG 源码；请在 Capabilities 页核对能力，或改用「导入本地 YANG」';
      this.logger.appendLine(`[${deviceId}] GET_SCHEMA_UNAVAILABLE · ${message}`);
      throw new Error(message);
    }
    const source = await session.getSchemaSource();
    if (!source) throw new Error('设备未提供 get-schema 能力');
    const revisionByName = new Map<string, string>();
    for (const m of caps.modules) if (m.revision) revisionByName.set(m.name, m.revision);
    const texts: Array<{ text: string; source: string; dependency: boolean }> = [];
    const seen = new Set<string>();
    const missing = new Set<string>();
    let attempts = 0;
    const queue: Array<{ name: string; revision?: string; dependency: boolean }> =
      selections.map(m => ({ name: m.name, revision: m.revision, dependency: false }));
    let guard = 0;
    while (queue.length && guard++ < 2000) {
      const item = queue.shift()!;
      const revision = item.revision ?? revisionByName.get(item.name);
      const key = moduleKey(item.name, revision);
      if (seen.has(key)) continue;
      seen.add(key);
      attempts++;
      const found = await source.load(item.name, revision) ?? (revision ? await source.load(item.name) : undefined);
      if (!found) {
        missing.add(key);
        continue;
      }
      const text = typeof found.text === 'string' ? found.text : Buffer.from(found.text).toString('utf8');
      const ident = parseModuleIdentity(text, found.source ?? `get-schema:${key}`);
      const name = ident.name ?? item.name;
      const resolvedRevision = ident.revision ?? revision;
      const canonical = moduleKey(name, resolvedRevision);
      if (seen.has(canonical) && canonical !== key) continue;
      seen.add(canonical);
      texts.push({ text, source: found.source ?? `get-schema:${canonical}`, dependency: item.dependency });
      if (includeDeps) {
        for (const dep of declaredDeps(text)) {
          if (!seen.has(dep)) queue.push({ name: dep, dependency: true });
        }
      }
    }
    if (!texts.length) {
      const diagnostics = session.getSchemaDiagnostics?.() ?? {};
      const reasons = [...missing].slice(0, 3)
        .map(k => `${k}: ${diagnostics[k] ?? diagnostics[k.split('@')[0]!] ?? '未返回源码'}`).join('；');
      const message = `未从设备获取到任何模型源码（尝试 ${attempts} 个，缺失 ${missing.size} 个：${[...missing].slice(0, 5).join(', ')}）` +
        (reasons ? `\n定位原因：${reasons}` : '') +
        '\n排查步骤：打开「查看日志」检索 GET_SCHEMA / SEND / RECV 的 rpc-error；在 Capabilities 页核对模块名与 revision 是否与设备 get-schema 的 identifier / version 一致；若设备不支持 get-schema，请导入本地 YANG。';
      this.logger.appendLine(`[${deviceId}] DOWNLOAD_FAILED · ${message.replace(/\n/g, ' | ')}`);
      throw new Error(message);
    }
    const downloadTexts = texts.map(t => ({ text: t.text, source: t.source }));
    const precheck = await precheckModules(downloadTexts, { context: await this.collectPrecheckContext(downloadTexts) });
    for (const d of precheck.diagnostics) {
      this.logger.appendLine(`[DOWNLOAD_PRECHECK] ${SchemaManager.isErrorDiagnostic(d) ? 'ERROR' : 'WARN'} ${d.file || '(全局)'}:${d.line} ${d.message}`);
    }
    const errorFiles = new Set(precheck.diagnostics.filter(d => SchemaManager.isErrorDiagnostic(d)).map(d => d.file));
    const accepted = texts.filter(t => !errorFiles.has(t.source));
    const skipped = texts.filter(t => errorFiles.has(t.source)).map(t => t.source);
    const targetDeviceId = scope === 'device' ? deviceId : undefined;
    for (const t of accepted) {
      const ident = parseModuleIdentity(t.text, t.source);
      if (!ident.name) continue;
      const idx = this.memoryModules.findIndex(m =>
        m.name === ident.name && m.revision === ident.revision && m.scope === scope && m.deviceId === targetDeviceId);
      const entry: ManagedModule = {
        name: ident.name, revision: ident.revision, text: t.text, source: t.source,
        format: ident.format, scope, deviceId: targetDeviceId, override: false, enabled: true
      };
      if (idx >= 0) this.memoryModules.splice(idx, 1, entry);
      else this.memoryModules.push(entry);
    }
    await this.persist();
    if (scope === 'device') this.invalidate(deviceId);
    else this.invalidate();
    const direct = accepted.filter(t => !t.dependency).length;
    const deps = accepted.length - direct;
    const message = `已保存至${SCOPE_LABEL[scope]}作用域：${accepted.length} 个模块（选中 ${direct} · 依赖 ${deps}）` +
      (missing.size ? `，${missing.size} 个未获取` : '') + (skipped.length ? `，${skipped.length} 个预检失败` : '');
    this.logger.appendLine(`[${deviceId}] download modules (${scope}): ${message}`);
    if (missing.size) {
      const diagnostics = session.getSchemaDiagnostics?.() ?? {};
      for (const k of [...missing].slice(0, 5)) {
        this.logger.appendLine(`[${deviceId}] GET_SCHEMA_MISSING ${k}: ${diagnostics[k] ?? diagnostics[k.split('@')[0]!] ?? '未返回源码'}`);
      }
    }
    return {
      downloaded: accepted.map(t => {
        const ident = parseModuleIdentity(t.text, t.source);
        return { name: ident.name ?? '', revision: ident.revision, source: t.source, dependency: t.dependency };
      }),
      missing: [...missing], skipped, scope, message
    };
  }

  async clearModelCache(): Promise<void> {
    await this.cache.clear();
    this.invalidate();
    vscode.window.showInformationMessage('模型缓存已清理');
  }

  private async persist(): Promise<void> {
    const persisted = this.memoryModules
      .filter(m => m.scope === 'device' || m.scope === 'workspace' || m.scope === 'global')
      .map(m => ({ ...m, scope: m.scope as SchemaScope, enabled: m.enabled !== false }));
    await this.state.saveManualModules(persisted);
  }
}
