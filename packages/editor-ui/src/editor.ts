import { EditorState } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab, redo, redoDepth, undo, undoDepth } from '@codemirror/commands';
import { bracketMatching, foldEffect, foldGutter, indentOnInput, syntaxHighlighting, defaultHighlightStyle, unfoldEffect } from '@codemirror/language';
import { xml } from '@codemirror/lang-xml';
import { json } from '@codemirror/lang-json';
import { Decoration, type DecorationSet } from '@codemirror/view';
import { StateEffect, StateField } from '@codemirror/state';
import type {
  CapabilityInfo, ChangeItem, CommitOptions, HistoryEntry, ImportOutcome, ModelFileSummary,
  ModelNodeSummary, ProtocolKind, RpcErrorInfo, SchemaBundle, TextFormat, UiNode, ValidationIssue
} from '@yang-workbench/core/protocol';
import { escapeHtml, hostRequest, vscode, WorkerClient } from './rpc.js';
import { formatXml } from './xml-format.js';

export interface InitPayload {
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

interface DecodeResult {
  snapshot?: UiNode[];
  issues?: ValidationIssue[];
  changes?: ChangeItem[];
  keepPrevious?: boolean;
  noModelMatch?: boolean;
  text?: string | null;
  editedPath?: string;
}

type TreeEditRequest =
  | { readonly op: 'addChild'; readonly parentPath: string; readonly childName: string; readonly keys?: Record<string, string> }
  | { readonly op: 'setValue'; readonly path: string; readonly value: string }
  | { readonly op: 'remove'; readonly path: string };

interface UiMenuItem {
  readonly id?: string;
  readonly label: string;
  readonly disabled?: boolean;
  readonly separatorBefore?: boolean;
  readonly danger?: boolean;
  readonly run: () => void;
}

interface InputField {
  readonly key: string;
  readonly label: string;
  readonly value?: string;
  readonly placeholder?: string;
  readonly required?: boolean;
  readonly hint?: string;
}

interface InputDialogOptions {
  readonly title: string;
  readonly description?: string;
  readonly fields: readonly InputField[];
  readonly confirmLabel?: string;
}

const cmTheme = EditorView.theme({
  '&': { backgroundColor: 'var(--vscode-editor-background)', color: 'var(--vscode-editor-foreground)' },
  '.cm-content': { caretColor: 'var(--vscode-editorCursor-foreground)', fontFamily: 'var(--vscode-editor-font-family, monospace)' },
  '.cm-gutters': { backgroundColor: 'var(--vscode-editorGutter-background, transparent)', color: 'var(--vscode-editorLineNumber-foreground, #888)', borderRight: '1px solid var(--vscode-panel-border)' },
  '.cm-activeLine': { backgroundColor: 'var(--vscode-editor-lineHighlightBackground, rgba(255,255,255,.04))' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: 'var(--vscode-editor-selectionBackground, #264f78)' },
  '.cm-tooltip': { backgroundColor: 'var(--vscode-editorHoverWidget-background, #252526)', border: '1px solid var(--vscode-editorHoverWidget-border, #454545)' },
  '.yw-err-line': { backgroundColor: 'var(--vscode-inputValidation-errorBackground, rgba(241,76,76,.12))' },
  '.yw-error-locate-line': { backgroundColor: 'var(--vscode-inputValidation-errorBackground, rgba(241,76,76,.32))' },
  '.yw-warn-line': { backgroundColor: 'var(--vscode-editorWarning-background, rgba(204,167,0,.14))' }
});

const setDiagnostics = StateEffect.define<DecorationSet>();
const diagnosticField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setDiagnostics)) value = e.value;
    return value.map(tr.changes);
  },
  provide: f => EditorView.decorations.from(f)
});

export class EditorApp {
  private readonly worker = new WorkerClient();
  private view?: EditorView;
  private format: TextFormat;
  private issues: ValidationIssue[] = [];
  private errorLocatePath?: string;
  private changes: ChangeItem[] = [];
  private selected = new Set<number>();
  private nodes: UiNode[] = [];
  private collapsed = new Set<string>();
  private selectedPath?: string;
  private activeTab: 'problems' | 'changes' | 'response' | 'log' = 'problems';
  private lastResponse?: HistoryEntry;
  private readonly logs: string[] = [];
  private dirty = false;
  private debounce?: ReturnType<typeof setTimeout>;
  private menu?: HTMLElement;
  private menuItems: UiMenuItem[] = [];
  private menuActive = -1;
  private menuOutsideHandler?: (e: PointerEvent) => void;
  private modalDismiss?: () => void;
  private hasSchema = false;
  private schemaError?: string;
  private schemaLoading = false;
  private datastores: string[] = [];
  private viewMode: 'split' | 'text' | 'tree' = 'split';
  private advancedOpen = false;
  private drawerCollapsed = false;
  private orderByName = false;
  private datastore: string;
  private importing = false;
  private schemaCount = 0;
  private workerReady = false;
  private suppressChange = false;
  private syncingSelection = false;
  private cursorLine = 0;
  // Visual Tree model browser state
  private treeTab: 'config' | 'state' | 'models' = 'config';
  private treeTabPinned = false;
  private stateNodes: UiNode[] = [];
  private stateXml = '';
  private stateCollapsed = new Set<string>();
  private stateSelectedPath?: string;
  private stateErrorLocatePath?: string;
  private stateAutoRefresh = false;
  private stateRefreshSec = 10;
  private stateRefreshTimer?: ReturnType<typeof setInterval>;
  private stateRefreshing = false;
  private models: ModelFileSummary[] = [];
  private selectedModel?: ModelFileSummary;
  private modelSearch = '';
  private readonly modelRoots = new Map<string, ModelNodeSummary[]>();
  private readonly modelChildCache = new Map<string, ModelNodeSummary[]>();
  private readonly modelExpanded = new Set<string>();
  private readonly modelIndex = new Map<string, ModelNodeSummary>();
  private readonly modelLoading = new Set<string>();
  private selectedModelPath?: string;
  private readonly initialText: string;
  private connected = true;
  private syncingFolds = false;
  private connectionSyncing = false;
  private draftTimer?: ReturnType<typeof setTimeout>;
  private loadedRevision?: string;
  private missingModules: string[] = [];

  constructor(private readonly root: HTMLElement, private readonly init: InitPayload) {
    this.format = init.format;
    this.datastore = init.datastore ?? (init.protocol === 'gnmi' ? 'CONFIG' : 'running');
    this.datastores = this.normalizeDatastores(init.datastores);
    this.lastResponse = init.lastResponse;
    this.schemaCount = init.schemaCount ?? 0;
    this.schemaError = init.schemaError;
    this.schemaLoading = init.schemaLoading === true && !init.schemaBundle;
    this.connected = init.connected !== false;
    const rawText = EditorApp.looksLikeCapabilities(init.text) ? '' : init.text;
    this.initialText = this.format === 'xml' ? formatXml(rawText) : rawText;
    if (this.schemaError) this.log(`模型未就绪：${this.schemaError}`);
    this.log('Content Editor 已打开');
  }

  /** NETCONF <hello>/<capabilities> payloads belong to connection setup, never to the config XML pane. */
  private static looksLikeCapabilities(text: string): boolean {
    return /^(?:<\?xml[^>]*>\s*)?<(?:hello|capabilities)(?:[\s>])/i.test(text.trimStart());
  }

  async start(): Promise<void> {
    this.renderShell();
    try {
      await this.worker.init(this.init.workerUri);
      this.workerReady = true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.schemaError = `YANG 引擎加载失败：${message}`;
      this.log(`YANG 引擎加载失败：${message}`);
      this.toast('YANG 引擎加载失败，文本文档仍可直接编辑');
      this.hasSchema = false;
      this.renderAll();
      this.showBanner(true);
      return;
    }
    this.hasSchema = !!this.init.schemaBundle;
    if (this.init.schemaBundle) {
      try {
        this.schemaCount = Object.keys(this.init.schemaBundle.modules).length;
        this.loadedRevision = this.init.schemaBundle.revision;
        await this.worker.request('loadSchema', this.init.schemaBundle);
        const baseline = this.init.baselineText !== undefined && !EditorApp.looksLikeCapabilities(this.init.baselineText)
          ? this.init.baselineText
          : undefined;
        if (baseline !== undefined && baseline !== this.init.text) {
          await this.worker.request('decode', { text: baseline, format: this.format, setAsBaseline: true });
        }
        const res = await this.worker.request<DecodeResult>('decode', {
          text: this.initialText, format: this.format, positions: true, setAsBaseline: baseline === undefined
        });
        this.applyDecode(res);
        await this.refreshModels();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.hasSchema = false;
        this.log(`加载 YANG 模型失败：${message}`);
        this.toast('YANG 模型编译失败，可继续编辑文本或重新导入模型');
      }
    }
    this.renderAll();
    this.showBanner(!this.hasSchema && !this.schemaLoading, this.schemaLoading);
    requestAnimationFrame(() => this.applyTreeCollapseToText());
  }

  private identity() {
    return { sessionKey: this.init.sessionKey };
  }

  /** Editor-page model import: explicit feedback + long timeout for modal dialogs. */
  private async importModel(): Promise<void> {
    if (this.importing) {
      this.toast('导入进行中，请先完成当前对话框');
      return;
    }
    this.importing = true;
    const buttons = [...this.root.querySelectorAll<HTMLButtonElement>('#btn-import, #btn-status-import, #btn-download-yang, #btn-empty-download, #btn-status-download')];
    const labels = buttons.map(b => b.textContent);
    buttons.forEach(b => {
      b.disabled = true;
      if (b.id === 'btn-import') b.textContent = '导入中…';
    });
    try {
      const res = await hostRequest<ImportOutcome>(
        'importModules',
        { scope: 'device', deviceId: this.init.deviceId, sessionKey: this.init.sessionKey },
        this.identity(),
        600000
      );
      if (!res.ok) {
        const message = res.error?.message ?? '导入失败';
        this.toast(message);
        this.log(`导入失败：${message}`);
        return;
      }
      const outcome = res.data;
      if (!outcome) return;
      if (outcome.status === 'imported') {
        const message = outcome.message ?? `已导入 ${outcome.imported ?? 0} 个模型`;
        this.toast(message);
        this.log(`导入模型：${message}`);
      } else if (outcome.status === 'cancelled') {
        this.toast(outcome.message ?? '已取消导入');
      } else if (outcome.status === 'busy') {
        this.toast(outcome.message ?? '导入进行中，请先完成当前对话框');
      } else {
        this.toast(outcome.message ?? '导入失败');
        this.log(`导入失败：${outcome.message ?? ''}`);
      }
    } finally {
      this.importing = false;
      buttons.forEach((b, i) => {
        b.disabled = false;
        if (labels[i] != null) b.textContent = labels[i];
      });
    }
  }

  /** Channel-aware datastore list: NETCONF never shows gNMI views and vice versa. */
  private normalizeDatastores(list?: readonly string[]): string[] {
    const proto = this.init?.protocol ?? 'netconf';
    const allowed = proto === 'gnmi'
      ? ['CONFIG', 'STATE', 'OPERATIONAL']
      : ['running', 'candidate', 'startup'];
    const filtered = [...new Set(list ?? [])].filter(d => allowed.includes(d));
    return filtered.length ? filtered : allowed;
  }

  private datastoreOptions(): string[] {
    const list = [...this.datastores];
    if (!list.includes(this.datastore)) {
      // Keep the current target visible even if the device stopped advertising it.
      list.unshift(this.datastore);
    }
    return list;
  }

  private applyDatastores(list?: readonly string[]): void {
    if (!list?.length) return;
    const next = this.normalizeDatastores(list);
    this.datastores = next.includes(this.datastore) ? next : [this.datastore, ...next];
    const select = this.root.querySelector<HTMLSelectElement>('#sel-datastore');
    if (!select) return;
    const labels: Record<string, string> = {
      candidate: 'candidate · 候选配置（需 commit）',
      running: 'running · 当前生效配置',
      startup: 'startup · 启动加载配置',
      CONFIG: 'CONFIG · gNMI 配置',
      STATE: 'STATE · gNMI 状态',
      OPERATIONAL: 'OPERATIONAL · gNMI 运行态'
    };
    select.innerHTML = this.datastoreOptions().map(d =>
      `<option value="${escapeHtml(d)}"${d === this.datastore ? ' selected' : ''}>${escapeHtml(labels[d] ?? d)}</option>`).join('');
    select.value = this.datastore;
  }

  private renderShell(): void {
    const labels: Record<string, string> = {
      candidate: 'candidate · 候选配置（需 commit）',
      running: 'running · 当前生效配置',
      startup: 'startup · 启动加载配置',
      CONFIG: 'CONFIG · gNMI 配置',
      STATE: 'STATE · gNMI 状态',
      OPERATIONAL: 'OPERATIONAL · gNMI 运行态'
    };
    const options = this.datastoreOptions().map(d =>
      `<option value="${escapeHtml(d)}"${d === this.datastore ? ' selected' : ''}>${escapeHtml(labels[d] ?? d)}</option>`).join('');
    const deviceTitle = `${escapeHtml(this.init.deviceName ?? this.init.sessionKey?.split(':')[0] ?? '设备')} · ${escapeHtml(this.datastore)}`;
    this.root.innerHTML = `
      <div class="app">
        <div class="identity-bar">
          <span>${deviceTitle}</span>
          <span id="dirty-mark" class="dirty" hidden>●</span>
          <span class="spacer"></span>
          <span class="badge" title="配置页实例身份（deviceId + target）">${escapeHtml(this.init.sessionKey ?? '')}</span>
        </div>
        <div class="toolbar">
          <select id="sel-datastore" title="配置库选择器">${options}</select>
          <button id="btn-read" title="从设备读取当前配置并更新变更基线">读取</button>
          <button id="btn-validate" title="Ctrl+Enter">校验</button>
          <button id="btn-diff">变更 <span class="badge" id="diff-count">0</span></button>
          <button id="btn-commit" class="primary" title="Ctrl+Alt+Enter（粘贴完整 NETCONF 报文时直接发送）">下发</button>
          <button id="btn-advanced" class="link-btn" title="edit-config 高级参数">▾ 高级参数</button>
          <span class="spacer"></span>
          <div class="segmented" id="view-switch" role="group" aria-label="视图切换">
            <button data-view="split" class="active">分栏</button>
            <button data-view="text">文本</button>
            <button data-view="tree">树</button>
          </div>
          <span id="status-text" class="badge ok">已同步</span>
        </div>
        <div id="advanced" class="advanced">
          <label>default-operation <select id="adv-default"><option>merge</option><option>replace</option><option>none</option></select></label>
          <label>test-option <select id="adv-test"><option>test-then-set</option><option>set</option><option>test-only</option></select></label>
          <label>error-option <select id="adv-error"><option>stop-on-error</option><option>continue-on-error</option><option>rollback-on-error</option></select></label>
          <label><input type="checkbox" id="adv-lock" checked /> 下发前 lock/unlock</label>
          <label><input type="checkbox" id="adv-confirmed" /> confirmed-commit <input id="adv-timeout" type="number" value="600" min="1" style="width:64px" /> 秒</label>
        </div>
        <div id="banner" class="banner warn">未匹配到 YANG 模型：补全、语义校验与树形表单已禁用，仅支持原始 XML/JSON 收发 <button id="btn-import">导入本地 YANG</button></div>
        <div class="panes" id="panes">
          <section class="pane" id="pane-text">
            <div class="pane-title"><span class="text-title">文本 · ${this.format === 'xml' ? 'XML' : 'JSON'}<span class="text-actions">
              <button id="btn-format" class="link-btn" title="${this.format === 'xml' ? '按缩进重新排版 XML（不改变数据内容）' : '重新排版 JSON'}">格式化</button>
              <button id="btn-undo" class="link-btn" title="回退（Ctrl+Z）" disabled>↶ 回退</button>
              <button id="btn-redo" class="link-btn" title="前进（Ctrl+Y）" disabled>↷ 前进</button>
              <button id="btn-clear" class="link-btn" title="清空文本与配置树（仅用户主动清除）">清空</button>
            </span></span><span id="parse-hint" class="text-hint">可编辑</span></div>
            <div class="pane-body" id="cm"></div>
          </section>
          <section class="pane" id="pane-tree">
            <div class="pane-title"><span>可视化树</span><span id="tree-count"></span></div>
            <div class="tree-tabs" role="tablist" aria-label="Visual Tree 视图">
              <button class="tree-tab active" data-tree-tab="config" id="tab-tree-config">配置树 <span class="badge" id="tab-config-count">0</span></button>
              <button class="tree-tab" data-tree-tab="state" id="tab-tree-state">状态树 <span class="badge" id="tab-state-count">0</span></button>
              <button class="tree-tab" data-tree-tab="models" id="tab-tree-models">模型浏览 <span class="badge" id="tab-models-count">0</span></button>
            </div>
            <div class="model-bar" id="model-bar" hidden></div>
            <div class="state-bar" id="state-bar" hidden>
              <button id="btn-state-refresh" class="link-btn" title="仅更新状态树中跟踪的节点">↻ 更新</button>
              <label><input type="checkbox" id="chk-state-auto" /> 自动更新</label>
              <input id="inp-state-interval" type="number" min="1" max="60" step="1" value="10" title="自动更新间隔（秒）" />
              <span class="dim">秒</span>
              <span class="spacer"></span>
              <span id="state-track-count" class="dim"></span>
            </div>
            <div class="pane-body" id="tree" tabindex="0" role="tree" aria-label="配置树"></div>
            <div class="tree-stats" id="tree-stats"></div>
            <div class="node-info" id="node-info"><span class="dim">选中节点查看 YANG 说明卡</span></div>
          </section>
        </div>
        <div class="inline-status" id="inline-status">
          <span class="dim">问题</span> <span id="problems-count">0</span>
          <span class="dim">变更</span> <span id="changes-count">+0 ~0 -0</span>
          <button id="btn-focus-panel" class="link-btn" title="在 VS Code 底部面板栏查看 问题 / 变更 / 响应 / 输出日志">面板栏 ↗</button>
          <span class="spacer"></span>
          <span class="dim">↑↓ 选择 · → 展开 · ← 折叠 · Enter菜单</span>
          <span class="dim">Ctrl+Enter 校验 · Ctrl+Alt+D 变更 · Ctrl+Alt+Enter 下发</span>
        </div>
        <div class="status-bar" id="status-bar"></div>
        <div id="modal-root"></div>
        <div id="toast" class="toast"></div>
      </div>`;

    const cmHost = this.root.querySelector<HTMLElement>('#cm')!;
    this.view = new EditorView({
      state: EditorState.create({
        doc: this.initialText,
        extensions: [
          lineNumbers(), highlightActiveLineGutter(), highlightActiveLine(), history(), drawSelection(),
          foldGutter(), indentOnInput(), bracketMatching(), syntaxHighlighting(defaultHighlightStyle),
          EditorView.editable.of(true), EditorView.lineWrapping,
          cmTheme, diagnosticField,
          this.format === 'xml' ? xml() : json(),
          keymap.of([
            { key: 'Mod-z', run: () => this.undoDocument() },
            { key: 'Mod-y', run: () => this.redoDocument() },
            { key: 'Mod-s', run: () => { void this.saveDraft(); return true; } },
            { key: 'Mod-Enter', run: () => { void this.validate(); return true; } },
            { key: 'Mod-Alt-d', run: () => { this.selectTab('changes'); return true; } },
            { key: 'Mod-Alt-Enter', run: () => { void this.openCommitModal(); return true; } },
            indentWithTab,
            ...defaultKeymap,
            ...historyKeymap
          ]),
          EditorView.updateListener.of(u => {
            if (u.docChanged) this.updateUndoButtons();
            if (u.docChanged && !this.suppressChange) this.onTextChange();
            if (u.selectionSet) {
              this.syncSelectionFromCursor();
            }
            if (!this.syncingFolds && !u.docChanged && this.hasSchema) {
              let changed = false;
              for (const tr of u.transactions) {
                for (const e of tr.effects) {
                  if (e.is(foldEffect)) changed = this.onTextFoldChanged(e.value.from, true) || changed;
                  else if (e.is(unfoldEffect)) changed = this.onTextFoldChanged(e.value.from, false) || changed;
                }
              }
              if (changed && this.treeTab === 'config') this.renderConfigTree();
            }
          })
        ]
      }),
      parent: cmHost
    });

    this.root.querySelector('#btn-read')!.addEventListener('click', () => void this.read());
    this.root.querySelector('#btn-validate')!.addEventListener('click', () => void this.validate());
    this.root.querySelector('#btn-diff')!.addEventListener('click', () => this.selectTab('changes'));
    this.root.querySelector('#btn-commit')!.addEventListener('click', () => void this.openCommitModal());
    this.root.querySelector('#btn-import')!.addEventListener('click', () => void this.importModel());
    this.root.querySelector('#btn-format')?.addEventListener('click', () => this.formatDocument());
    this.root.querySelector('#btn-undo')?.addEventListener('click', () => this.undoDocument());
    this.root.querySelector('#btn-redo')?.addEventListener('click', () => this.redoDocument());
    this.root.querySelector('#btn-clear')?.addEventListener('click', () => this.clearDocument());
    this.root.querySelector<HTMLSelectElement>('#sel-datastore')!.addEventListener('change', e => {
      const target = (e.target as HTMLSelectElement).value;
      void hostRequest('switchDatastore', { deviceId: this.init.deviceId ?? this.init.sessionKey?.split(':')[0], target }, this.identity());
    });
    this.root.querySelector('#btn-advanced')!.addEventListener('click', e => {
      this.advancedOpen = !this.advancedOpen;
      this.root.querySelector('#advanced')!.classList.toggle('open', this.advancedOpen);
      (e.currentTarget as HTMLElement).textContent = this.advancedOpen ? '▴ 高级参数' : '▾ 高级参数';
    });
    this.root.querySelectorAll<HTMLElement>('#view-switch button').forEach(btn => {
      btn.addEventListener('click', () => {
        this.viewMode = btn.dataset.view as 'split' | 'text' | 'tree';
        this.root.querySelector<HTMLElement>('#panes')!.dataset.view = this.viewMode;
        this.root.querySelectorAll<HTMLElement>('#view-switch button').forEach(b => b.classList.toggle('active', b === btn));
        if (this.view === undefined) return;
        if (this.viewMode !== 'tree') requestAnimationFrame(() => this.view?.requestMeasure());
        if (this.viewMode === 'tree' && this.treeTab === 'config') requestAnimationFrame(() => this.focusConfigTree());
      });
    });
    this.root.querySelector('#btn-focus-panel')?.addEventListener('click', () => void hostRequest('focusPanel', { tab: 'problems' }, this.identity()));
    this.root.querySelector('#btn-state-refresh')?.addEventListener('click', () => void this.refreshStateTree(true));
    this.root.querySelector('#chk-state-auto')?.addEventListener('change', e => {
      this.stateAutoRefresh = (e.target as HTMLInputElement).checked;
      this.syncStateRefreshTimer();
    });
    this.root.querySelector('#inp-state-interval')?.addEventListener('change', e => {
      const n = Number((e.target as HTMLInputElement).value);
      if (Number.isFinite(n) && n >= 1) this.stateRefreshSec = Math.min(60, Math.round(n));
      this.updateStateBar();
    });
    this.root.querySelector<HTMLElement>('#tree')?.addEventListener('keydown', e => this.onTreeKeyDown(e));
    this.root.querySelector<HTMLElement>('#tree')?.addEventListener('click', e => {
      const target = e.target as HTMLElement;
      if (target.closest('.tree-row, .model-row, button, input, a')) return;
      this.root.querySelector<HTMLElement>('#tree')?.focus({ preventScroll: true });
    });
    window.addEventListener('focus', () => void this.syncConnection());
    document.addEventListener('visibilitychange', () => { if (!document.hidden) void this.syncConnection(); });
    this.root.querySelectorAll<HTMLElement>('.tree-tab').forEach(tab => {
      tab.addEventListener('click', () => {
        this.treeTab = tab.dataset.treeTab as 'config' | 'state' | 'models';
        this.treeTabPinned = true;
        if (this.treeTab === 'config' && this.selectedPath) {
          this.showNodeInfo(this.selectedPath);
        } else if (this.treeTab === 'models' && this.selectedModelPath) {
          const node = this.findModelNode(this.selectedModelPath);
          if (node) this.showModelNodeInfo(node);
        } else if (this.treeTab === 'state') {
          this.stateErrorLocatePath = undefined;
          if (this.stateSelectedPath) this.showStateNodeInfo(this.stateSelectedPath);
        }
        this.renderTree();
        if (this.treeTab === 'config') requestAnimationFrame(() => this.focusConfigTree());
        else if (this.treeTab === 'state') requestAnimationFrame(() => this.root.querySelector<HTMLElement>('#tree')?.focus({ preventScroll: true }));
        else requestAnimationFrame(() => this.focusModelBrowser());
      });
    });
    window.addEventListener('message', event => void this.onHostMessage(event.data));
    window.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        this.closeMenu();
        this.closeModal();
      }
    });
  }

  private text(): string {
    return this.view?.state.doc.toString() ?? '';
  }

  /** Applies display formatting for device/response XML without changing semantics. */
  private displayText(text: string): string {
    return this.format === 'xml' ? formatXml(text) : text;
  }

  /** Strips NETCONF <rpc-reply><data> / <rpc><edit-config><config> wrappers before loading into the editor. */
  private static stripResponseEnvelope(text: string): string {
    const trimmed = text.trim();
    if (!trimmed.startsWith('<')) return trimmed;
    let doc: Document;
    try {
      doc = new DOMParser().parseFromString(trimmed, 'application/xml');
    } catch {
      return trimmed;
    }
    if (doc.querySelector('parsererror')) return trimmed;
    const root = doc.documentElement;
    const local = (el: Element) => (el.localName || el.tagName.split(':').pop() || '').toLowerCase();
    let payload: Element | undefined;
    if (local(root) === 'rpc-reply' || local(root) === 'rpc') {
      payload = [...root.children].find(c => ['data', 'config'].includes(local(c)));
      const edit = [...root.children].find(c => local(c) === 'edit-config');
      if (edit) payload = [...edit.children].find(c => local(c) === 'config') ?? payload;
    } else if (local(root) === 'edit-config') {
      payload = [...root.children].find(c => local(c) === 'config');
    }
    if (!payload) return trimmed;
    const defaultNs = root.getAttribute('xmlns');
    const body = [...payload.children].map(c => {
      const xml = new XMLSerializer().serializeToString(c);
      if (defaultNs && !/\sxmlns=/.test(xml.slice(0, xml.indexOf('>') + 1))) {
        return xml.replace(/^(<[\w:.-]+)/, `$1 xmlns="${escapeHtml(defaultNs)}"`);
      }
      return xml;
    }).join('\n');
    return body.trim() || trimmed;
  }

  /** Extracts namespace URIs / root tag names from pasted XML to hint which YANG resources are missing. */
  private static detectModelHints(text: string): string[] {
    const out: string[] = [];
    const push = (value: string | undefined): void => {
      if (!value) return;
      const clean = value.trim();
      if (!clean || /netconf:base|xmlschema|xmlns:ietf-netconf-with-defaults/i.test(clean)) return;
      if (!out.includes(clean)) out.push(clean);
    };
    for (const m of text.matchAll(/xmlns(?::[\w.-]+)?\s*=\s*["']([^"']+)["']/g)) push(m[1]);
    const stripped = text.replace(/^\s*<\?xml[^?]*\?>\s*/i, '');
    const root = /^<([\w.-]+:)?([\w.-]+)[\s/>]/.exec(stripped);
    if (root) push(root[1]?.replace(/:$/, '') ?? root[2]);
    return out.slice(0, 4);
  }

  private formatDocument(): void {
    const current = this.text();
    if (!current.trim()) return;
    let next: string;
    if (this.format === 'xml') {
      next = formatXml(current);
    } else {
      try {
        next = JSON.stringify(JSON.parse(current), null, 2);
      } catch {
        next = current;
      }
    }
    if (next === current) return this.toast('当前文本已是标准缩进格式');
    this.setText(next, true);
    void this.decodeText(false);
    this.log(this.format === 'xml' ? 'XML 文本已格式化' : 'JSON 文本已格式化');
  }

  private undoDocument(): boolean {
    if (!this.view || !undoDepth(this.view.state)) return false;
    const ok = undo(this.view);
    this.updateUndoButtons();
    return ok;
  }

  private redoDocument(): boolean {
    if (!this.view || !redoDepth(this.view.state)) return false;
    const ok = redo(this.view);
    this.updateUndoButtons();
    return ok;
  }

  private updateUndoButtons(): void {
    const canUndo = !!this.view && undoDepth(this.view.state) > 0;
    const canRedo = !!this.view && redoDepth(this.view.state) > 0;
    const undoBtn = this.root.querySelector<HTMLButtonElement>('#btn-undo');
    const redoBtn = this.root.querySelector<HTMLButtonElement>('#btn-redo');
    if (undoBtn) undoBtn.disabled = !canUndo;
    if (redoBtn) redoBtn.disabled = !canRedo;
  }

  /** Explicit user clearing: empties text and config tree; undo restores it. */
  private clearDocument(): void {
    if (!this.text().trim()) return this.toast('文本已为空');
    this.setText('', true);
    this.nodes = [];
    this.issues = [];
    this.changes = [];
    this.selected = new Set();
    this.selectedPath = undefined;
    this.errorLocatePath = undefined;
    this.missingModules = [];
    this.applyDiagnostics();
    this.markDirty(false);
    this.renderAll();
    if (!this.schemaLoading) this.showBanner(!this.hasSchema);
    const hint = this.root.querySelector('#parse-hint');
    if (hint) hint.textContent = '可编辑';
    this.log('已清空文本与配置树');
    this.toast('已清空文本与配置树（可点「回退」或按 Ctrl+Z 恢复）');
  }

  /** Persists the draft soon after every edit so switching windows never loses XML. */
  private scheduleDraftSave(): void {
    if (this.draftTimer) clearTimeout(this.draftTimer);
    this.draftTimer = setTimeout(() => {
      this.draftTimer = undefined;
      void hostRequest('saveDraft', { sessionKey: this.init.sessionKey, text: this.text() }, this.identity());
    }, 300);
  }

  /** Clears the config tree when no YANG model matches the pasted XML, and hints at downloading it. */
  private clearTreeForMissingModels(text: string): void {
    if (text.trim() && this.treeTab === 'models' && !this.treeTabPinned) {
      this.treeTab = 'config';
      this.treeTabPinned = true;
    }
    this.missingModules = text.trim() ? EditorApp.detectModelHints(text) : [];
    this.nodes = [];
    this.issues = [];
    this.changes = [];
    this.selected = new Set();
    this.selectedPath = undefined;
    this.errorLocatePath = undefined;
    this.applyDiagnostics();
    this.renderAll();
    if (!this.schemaLoading) this.showBanner(true, false);
    const hint = this.root.querySelector('#parse-hint');
    if (hint) hint.textContent = text.trim() ? '未匹配模型 · 配置树已清空' : '可编辑';
  }

  private setText(text: string, silent = false): void {
    if (!this.view) return;
    const view = this.view;
    this.suppressChange = true;
    try {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
    } finally {
      this.suppressChange = false;
    }
    this.scheduleDraftSave();
    if (!silent) this.onTextChange();
  }

  private onTextChange(): void {
    this.markDirty(true);
    this.scheduleDraftSave();
    if (!this.hasSchema || !this.workerReady) {
      this.clearTreeForMissingModels(this.text());
      return;
    }
    clearTimeout(this.debounce);
    this.debounce = setTimeout(() => void this.decodeText(false), 250);
  }

  private markDirty(dirty: boolean): void {
    this.dirty = dirty;
    const status = this.root.querySelector('#status-text');
    if (status) {
      status.textContent = dirty ? '未下发变更' : '已同步';
      status.className = dirty ? 'badge' : 'badge ok';
    }
    this.root.querySelector('#dirty-mark')?.toggleAttribute('hidden', !dirty);
    this.updateCommitButton();
    this.renderStatus();
  }

  private async decodeText(setAsBaseline = false, positions = true): Promise<void> {
    if (this.debounce) {
      clearTimeout(this.debounce);
      this.debounce = undefined;
    }
    if (!this.hasSchema || !this.workerReady) return;
    let res: DecodeResult;
    try {
      res = await this.worker.request<DecodeResult>('decode', {
        text: this.text(), format: this.format, positions, setAsBaseline
      });
      // Pasted NETCONF RPC/edit-config envelopes are not config data themselves:
      // decode their inner <config>/<data> so the config tree stays in sync without
      // rewriting the user's raw XML (which is still used verbatim on commit).
      if (res.keepPrevious && this.format === 'xml') {
        const unwrapped = EditorApp.stripResponseEnvelope(this.text());
        if (unwrapped !== this.text()) {
          const retry = await this.worker.request<DecodeResult>('decode', {
            text: unwrapped, format: this.format, positions, setAsBaseline
          });
          if (!retry.keepPrevious) {
            res = retry;
            this.log('已从 NETCONF 报文信封中提取配置并同步到配置树');
          } else {
            this.log('报文信封提取后仍无法按模型解析，配置树保留上次结构');
          }
        }
      }
    } catch (err) {
      this.log(`文本解析失败：${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (res.keepPrevious) {
      if (res.noModelMatch) {
        // No loaded schema defines the pasted root: clear the tree and prompt to download models.
        this.clearTreeForMissingModels(this.text());
        this.issues = res.issues ?? [];
        this.renderAll();
        this.log(`文本未匹配到可用模型资源，配置树已清空：${this.missingModules.join('、') || '未知模块'}`);
      } else {
        // Schema exists but the text is locally invalid: keep the tree for error location & editing.
        this.issues = res.issues ?? [];
        this.renderAll();
        const hint = this.root.querySelector('#parse-hint');
        if (hint) hint.textContent = '解析错误 · 树保留上次结构';
      }
      return;
    }
    this.missingModules = [];
    if (!this.schemaLoading) this.showBanner(false);
    this.applyDecode(res);
    if (this.treeTab === 'models' && !this.treeTabPinned && this.nodes.length > 0) {
      this.treeTab = 'config';
      this.treeTabPinned = true;
    }
    if (this.selectedPath && !this.findNode(this.nodes, this.selectedPath)) this.selectedPath = undefined;
    this.renderAll();
    const hint = this.root.querySelector('#parse-hint');
    if (hint) hint.textContent = '可编辑';
  }

  private applyDecode(res: DecodeResult): void {
    if (res.snapshot) this.nodes = res.snapshot;
    if (res.issues) this.issues = res.issues;
    if (res.changes) {
      this.changes = res.changes;
      this.selected = new Set(this.changes.map((_, i) => i));
    }
    this.applyDiagnostics();
  }

  private applyDiagnostics(): void {
    if (!this.view) return;
    const doc = this.view.state.doc;
    const lineClasses = new Map<number, string>();
    for (const issue of this.issues) {
      if (!issue.line || issue.line < 1 || issue.line > doc.lines) continue;
      const cls = issue.severity === 'error' ? 'yw-err-line' : 'yw-warn-line';
      if (lineClasses.get(issue.line) !== 'yw-err-line') lineClasses.set(issue.line, cls);
    }
    const markPending = (nodes: readonly UiNode[]): void => {
      for (const node of nodes) {
        const leafLike = node.kind === 'leaf' || node.kind === 'leaf-list';
        if (this.isNodePending(node) && (leafLike || node.kind === 'list') && node.line && node.line >= 1 && node.line <= doc.lines) {
          if (!lineClasses.has(node.line)) lineClasses.set(node.line, 'yw-pending-line');
        }
        markPending(node.children);
      }
    };
    markPending(this.nodes);
    if (this.errorLocatePath) {
      const locateLine = this.findNode(this.nodes, this.errorLocatePath)?.line;
      if (locateLine && locateLine >= 1 && locateLine <= doc.lines) {
        lineClasses.set(locateLine, 'yw-error-locate-line');
      }
    }
    const ranges = [...lineClasses.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([line, cls]) => Decoration.line({ class: cls }).range(doc.line(line).from));
    this.view.dispatch({ effects: setDiagnostics.of(Decoration.set(ranges)) });
  }

  /** get / get-config responses are shown only in the Response tab, formatted, never written into the draft. */
  private async read(): Promise<void> {
    const res = await hostRequest<{ text: string; format: TextFormat; responseId?: string }>('read',
      { sessionKey: this.init.sessionKey }, this.identity());
    if (!res.ok || !res.data) {
      if (/DEVICE_NOT_CONNECTED/.test(res.error?.message ?? '')) {
        this.connected = false;
        this.renderStatus();
      }
      return this.toast(res.error?.message ?? '读取失败');
    }
    this.log(`读取 ${this.datastore} 的 get-config 响应 · ${res.data.text.length} chars · 已在 Response 页签格式化显示`);
    this.toast('get-config 响应已在 Response 页签格式化显示（草稿未改动）');
    void hostRequest('focusPanel', { tab: 'response' }, this.identity());
  }

  private async reset(): Promise<void> {
    await this.read();
    this.toast('已重置为设备当前配置');
  }

  private async validate(): Promise<void> {
    if (!this.hasSchema) return this.toast('无 YANG 模型，语义校验已禁用');
    const res = await this.worker.request<{ issues: ValidationIssue[] }>('validate', { partial: false });
    this.issues = res.issues;
    this.selectTab('problems');
    this.renderAll();
    this.toast(res.issues.some(i => i.severity === 'error') ? `校验发现 ${res.issues.length} 个问题` : '校验通过');
  }

  private async saveDraft(): Promise<void> {
    const res = await hostRequest('saveDraft', { sessionKey: this.init.sessionKey, text: this.text() }, this.identity());
    this.toast(res.ok ? '草稿已保存（未下发）' : res.error?.message ?? '保存失败');
  }

  private async onHostMessage(data: unknown): Promise<void> {
    const msg = data as { type?: string; payload?: unknown; requestId?: string };
    if (!msg || !msg.type) return;
    if (msg.type === 'datastores') {
      const payload = msg.payload as { datastores?: string[] };
      this.applyDatastores(payload?.datastores);
    } else if (msg.type === 'schemaReady') {
      const bundle = msg.payload as SchemaBundle;
      this.schemaLoading = false;
      // Same compiled bundle: do not re-decode/re-render the open configuration view.
      if (this.hasSchema && this.loadedRevision === bundle.revision) {
        this.showBanner(false);
        return;
      }
      this.loadedRevision = bundle.revision;
      try {
        await this.worker.request('loadSchema', bundle);
        this.hasSchema = true;
        this.schemaError = undefined;
        this.schemaCount = Object.keys(bundle.modules).length;
        await this.decodeText(false);
        await this.refreshModels();
        this.showBanner(false);
        this.renderAll();
        requestAnimationFrame(() => this.applyTreeCollapseToText());
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.schemaError = `模型编译失败：${message}`;
        this.hasSchema = false;
        this.schemaLoading = false;
        this.log(`模型已导入但加载失败：${message}`);
        this.toast('模型已导入，但 schema 加载失败，请查看 Log');
        this.showBanner(true);
        this.renderAll();
      }
    } else if (msg.type === 'schemaError') {
      const message = String((msg.payload as { message?: string })?.message ?? '');
      this.schemaError = message || '未取得任何可用模型源码';
      this.hasSchema = false;
      this.schemaLoading = false;
      this.log(`模型未就绪：${this.schemaError}`);
      this.clearTreeForMissingModels('');
    } else if (msg.type === 'responseRecord') {
      this.lastResponse = msg.payload as HistoryEntry;
      this.log(`收到响应 ${this.lastResponse.operation} · ${this.lastResponse.status} · message-id=${this.lastResponse.messageId ?? '-'}`);
      this.renderDrawer();
      this.renderStatus();
    } else if (msg.type === 'connectionState') {
      const payload = msg.payload as { connected?: boolean; reason?: string };
      this.connected = payload?.connected !== false;
      this.log(this.connected ? '设备连接已恢复' : `设备连接已断开${payload?.reason ? `：${payload.reason}` : ''}`);
      this.renderStatus();
    } else if (msg.type === 'commitResult') {
      this.closeModal();
      const res = msg.payload as { ok: boolean; force?: boolean; error?: RpcErrorInfo; message?: string; response?: HistoryEntry };
      if (res.ok) {
        // 下发响应已由 host 记录在 Response 页签；不再额外 get-config 回读并覆写编辑器草稿
        this.toast('下发成功，响应已记录在 Response');
        void hostRequest('focusPanel', { tab: 'response' }, this.identity());
      } else {
        this.drawErrorCard(res.error);
        this.log(`下发失败：${res.message ?? 'rpc-error'}（草稿完整保留）`);
        this.toast(res.message ?? '下发失败，草稿已保留');
      }
    } else if (msg.type === 'locateNode') {
      const payload = msg.payload as { path: string; messageId?: string; allowState?: boolean };
      this.locateNode(payload.path, payload.allowState !== false);
      this.log(`响应页定位节点 ${payload.path}（草稿完整保留）`);
      this.toast(`已定位 ${payload.path}`);
    } else if (msg.type === 'command') {
      const command = (msg.payload as { type?: string })?.type;
      if (command === 'read') await this.read();
      else if (command === 'validate') await this.validate();
      else if (command === 'showDiff') this.selectTab('changes');
      else if (command === 'commit') await this.openCommitModal();
      else if (command === 'saveDraft') await this.saveDraft();
      else if (command === 'openModelBrowser') {
        this.treeTab = 'models';
        this.treeTabPinned = true;
        this.renderTree();
      }
    } else if (msg.type === 'loadResponseIntoEditor') {
      const payload = msg.payload as { text: string; format: TextFormat; responseId?: string; operation?: string; messageId?: string };
      const raw = String(payload.text ?? '');
      const extracted = payload.format === 'xml' ? EditorApp.stripResponseEnvelope(raw) : raw;
      if (payload.format === 'xml' && /^<rpc-reply[^>]*>\s*<ok\b/i.test(extracted.trim())) {
        return this.toast('该响应为 <ok/>，不包含可载入的配置数据');
      }
      this.format = payload.format;
      this.treeTab = 'config';
      this.treeTabPinned = true;
      this.setText(this.displayText(extracted), true);
      this.markDirty(false);
      await this.decodeText(true);
      this.renderAll();
      this.log(`从 Response 载入 ${payload.operation ?? '响应'} · ${payload.messageId ?? payload.responseId ?? ''}`);
      this.toast('已载入响应配置到编辑器（草稿已同步）');
    } else if (msg.type === 'stateTree') {
      const payload = msg.payload as { text?: string };
      await this.decodeStateXml(String(payload?.text ?? ''));
    } else if (msg.type === 'stateRefreshRequest') {
      // Host asks for one linked state update after a successful commit (no history spam).
      void this.refreshStateTree(false);
    } else if (msg.type === 'loadResponseIntoState') {
      const payload = msg.payload as { text?: string; operation?: string; focusPath?: string };
      await this.decodeStateXml(String(payload?.text ?? ''));
      this.treeTab = 'state';
      this.treeTabPinned = true;
      this.renderTree();
      if (payload?.focusPath) this.locateStateNode(payload.focusPath);
      this.toast(`已将 ${payload.operation ?? '响应'} 载入状态树`);
    } else if (msg.type === 'locateStateNode') {
      const payload = msg.payload as { path?: string };
      this.locateStateNode(String(payload?.path ?? ''));
    }
  }

  private showBanner(show: boolean, loading = false): void {
    const banner = this.root.querySelector<HTMLElement>('#banner');
    if (banner) {
      banner.classList.toggle('warn', show && !loading);
      banner.classList.toggle('loading', loading);
      if (loading) {
        banner.innerHTML = `<span>⏳ 正在加载 YANG 模型并编译 schema…（文本与配置树可先使用，模型就绪后自动启用补全与校验）</span>`;
        this.renderStatus();
        return;
      }
      if (show) {
        const reason = this.missingModules.length
          ? `当前文本未匹配到 YANG 模型资源（${escapeHtml(this.missingModules.join('、'))}），配置树已清空；请下载对应模型资源或导入本地 YANG`
          : this.schemaError
            ? `原因：${escapeHtml(this.schemaError)}`
            : '未匹配到 YANG 模型';
        banner.innerHTML = `<span>⚠ ${reason}。补全、语义校验与树形表单已禁用，仅支持原始 XML/JSON 收发。</span>
          <button id="btn-import" class="link-btn">导入本地 YANG</button>
          <button id="btn-download-yang" class="link-btn">下载设备YANG</button>
          <button id="btn-retry-schema" class="link-btn">重试编译</button>
          <button id="btn-open-logs" class="link-btn">查看日志</button>`;
        banner.querySelector('#btn-import')?.addEventListener('click', () => void this.importModel());
        banner.querySelector('#btn-download-yang')?.addEventListener('click', () => void this.openCapabilitiesPage());
        banner.querySelector('#btn-retry-schema')?.addEventListener('click', () => void this.retrySchema());
        banner.querySelector('#btn-open-logs')?.addEventListener('click', () => void this.openLogs());
      }
    }
    this.renderStatus();
  }

  /** Open the device Capabilities page to select modules and save scope for download. */
  private async openCapabilitiesPage(): Promise<void> {
    const res = await hostRequest<{ opened?: boolean }>(
      'openCapabilities',
      { deviceId: this.init.deviceId, sessionKey: this.init.sessionKey },
      this.identity()
    );
    if (!res.ok) {
      const message = res.error?.message ?? '打开 Capabilities 失败';
      this.log(`打开 Capabilities 失败：${message}`);
      this.toast(message);
    } else {
      this.log('已打开设备 Capabilities 页面，可勾选模块并下载');
    }
  }

  private async retrySchema(): Promise<void> {
    this.log('重新编译模型视图…');
    const res = await hostRequest('rebuildSchema', { deviceId: this.init.deviceId, target: this.datastore }, this.identity());
    if (!res.ok) this.toast(res.error?.message ?? '重试失败');
  }

  private async openLogs(): Promise<void> {
    await hostRequest('openLogs', {}, this.identity());
  }

  private log(message: string): void {
    const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    this.logs.unshift(`${time}  ${message}`);
    if (this.logs.length > 50) this.logs.length = 50;
    if (this.activeTab === 'log') this.renderDrawer();
    this.reportPanelState();
  }

  /** Finds a node by exact path first, then by path without module prefixes / list predicates. */
  private findNodeByLoosePath(path: string): UiNode | undefined {
    const norm = EditorApp.basePath(path);
    let best: UiNode | undefined;
    const walk = (list: readonly UiNode[]): void => {
      for (const n of list) {
        if (EditorApp.basePath(n.path) === norm) best = n;
        walk(n.children);
      }
    };
    walk(this.nodes);
    return best;
  }

  private locateNode(path: string, allowState = false): void {
    const matched = this.findNode(this.nodes, path) ?? this.findNodeByLoosePath(path);
    if (!matched && allowState) {
      const stateMatch = this.findNode(this.stateNodes, path) ?? this.findStateNodeByLoosePath(path);
      if (stateMatch) return this.locateStateNode(stateMatch.path);
    }
    this.errorLocatePath = matched?.path ?? path;
    this.treeTab = 'config';
    this.treeTabPinned = true;
    this.focusTreeAt(matched?.path ?? path);
    this.applyDiagnostics();
    this.toast(`已定位错误路径：${matched?.path ?? path}`);
  }

  /** Selects a node, switches the browser to the config tree, and hands keyboard focus to it. */
  private focusTreeAt(path: string): void {
    this.treeTab = 'config';
    this.treeTabPinned = true;
    this.selectedPath = path;
    this.expandTreePath(path);
    this.showNodeInfo(path);
    this.unfoldTextForPath(path);
    this.revealPathInText(path);
    this.renderTree();
    this.scrollSelectedIntoView();
    this.root.querySelector<HTMLElement>('#tree')?.focus({ preventScroll: true });
  }

  /** Returns config nodes in visual order, honouring the current fold state. */
  private visibleConfigNodes(): UiNode[] {
    const out: UiNode[] = [];
    const walk = (node: UiNode, depth: number): void => {
      out.push(node);
      if (!node.children.length) return;
      if (this.configNodeCollapsed(node, depth)) return;
      const kids = this.orderByName ? [...node.children].sort((a, b) => a.name.localeCompare(b.name)) : node.children;
      kids.forEach(c => walk(c, depth + 1));
    };
    this.nodes.forEach(n => walk(n, 0));
    return out;
  }

  private configNodeCollapsed(node: UiNode, depth: number): boolean {
    const key = node.path;
    return this.collapsed.has(key) || (depth >= 2 && !this.collapsed.has(`exp:${key}`));
  }

  /** Ensures there is always a selected config node (defaults to the first top-level node). */
  private ensureConfigSelection(): void {
    if (this.treeTab !== 'config') return;
    const visible = this.visibleConfigNodes();
    if (!visible.length) {
      this.selectedPath = undefined;
      return;
    }
    if (!this.selectedPath || !visible.some(n => n.path === this.selectedPath)) {
      this.selectedPath = visible[0]!.path;
    }
  }

  /** Focuses the config tree, defaulting the selection to the top-level node when entering. */
  private focusConfigTree(): void {
    if (this.treeTab !== 'config') return;
    if (this.selectedPath) this.expandTreePath(this.selectedPath);
    this.renderConfigTree();
    this.ensureConfigSelection();
    if (this.selectedPath) {
      this.showNodeInfo(this.selectedPath);
      this.unfoldTextForPath(this.selectedPath);
      this.revealPathInText(this.selectedPath);
      this.renderConfigTree();
      this.scrollSelectedIntoView();
    }
    this.root.querySelector<HTMLElement>('#tree')?.focus({ preventScroll: true });
  }

  /** Ensures a row is visible by adjusting only #tree vertical scroll (keeps horizontal scroll intact). */
  private ensureTreeRowVisible(row: HTMLElement | null | undefined): void {
    const tree = this.root.querySelector<HTMLElement>('#tree');
    if (!tree || !row) return;
    const treeRect = tree.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    const top = rowRect.top - treeRect.top + tree.scrollTop;
    const bottom = top + rowRect.height;
    if (top < tree.scrollTop) tree.scrollTop = top;
    else if (bottom > tree.scrollTop + tree.clientHeight) tree.scrollTop = bottom - tree.clientHeight;
  }

  private scrollSelectedIntoView(): void {
    const row = this.root.querySelector<HTMLElement>('#tree .tree-row.selected, #tree .model-node.selected');
    this.ensureTreeRowVisible(row);
  }

  private focusModelBrowser(): void {
    if (this.treeTab !== 'models') return;
    const row = this.root.querySelector<HTMLElement>('#tree .model-node.selected')
      ?? this.root.querySelector<HTMLElement>('#tree .model-node, #tree .model-row');
    if (row) {
      row.focus({ preventScroll: true });
      this.ensureTreeRowVisible(row);
    } else {
      this.root.querySelector<HTMLElement>('#tree')?.focus({ preventScroll: true });
    }
  }

  private isNodePending(node: UiNode): boolean {
    if (node.pending) return true;
    if (node.kind === 'leaf' || node.kind === 'leaf-list') return node.value === '' || node.value === undefined;
    if (node.kind === 'list') return Object.values(node.keys ?? {}).some(v => v === '');
    return false;
  }

  private collectPendingPaths(): string[] {
    const out: string[] = [];
    const walk = (list: readonly UiNode[]): void => {
      for (const node of list) {
        if (this.isNodePending(node)) out.push(node.path);
        walk(node.children);
      }
    };
    walk(this.nodes);
    return out;
  }

  /** Keyboard navigation inside the config tree: ↑↓ select, → expand, ← collapse, Enter opens the action menu. */
  private onTreeKeyDown(e: KeyboardEvent): void {
    if (e.defaultPrevented) return;
    if (this.treeTab === 'state') return this.onStateTreeKeyDown(e);
    if (this.treeTab !== 'config') return;
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
    if (this.menu || this.root.querySelector('.modal-mask')) return;
    const visible = this.visibleConfigNodes();
    if (!visible.length) {
      if (e.key === 'Enter') {
        e.preventDefault();
        void this.openChildPicker('/');
      }
      return;
    }
    const index = Math.max(0, visible.findIndex(n => n.path === this.selectedPath));
    const pick = (i: number): void => {
      const node = visible[Math.max(0, Math.min(visible.length - 1, i))];
      if (node) this.selectTreeNode(node.path, { focus: true });
    };
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        pick(index + 1);
        break;
      case 'ArrowUp':
        e.preventDefault();
        pick(index - 1);
        break;
      case 'Home':
        e.preventDefault();
        pick(0);
        break;
      case 'End':
        e.preventDefault();
        pick(visible.length - 1);
        break;
      case 'ArrowRight': {
        e.preventDefault();
        const current = visible[index];
        if (!current) return;
        const depth = this.configDepthOf(current.path, visible);
        // Fold state is synchronous with the text editor; call setTreeExpanded directly so
        // ancestors are not re-expanded by selectTreeNode -> expandTreePath.
        if (current.children.length && this.configNodeCollapsed(current, depth)) {
          this.setTreeExpanded(current.path, true);
          this.selectedPath = current.path;
          this.showNodeInfo(current.path);
          this.scrollSelectedIntoView();
          this.focusBackToTree();
                return;
        }
        const child = visible[index + 1];
        if (child && this.isAncestorPath(current.path, child.path)) this.selectTreeNode(child.path, { focus: true });
        break;
      }
      case 'ArrowLeft': {
        e.preventDefault();
        const current = visible[index];
        if (!current) return;
        const depth = this.configDepthOf(current.path, visible);
        if (current.children.length && !this.configNodeCollapsed(current, depth)) {
          this.setTreeExpanded(current.path, false);
          this.selectedPath = current.path;
          this.showNodeInfo(current.path);
          this.scrollSelectedIntoView();
          this.focusBackToTree();
                return;
        }
        const parent = this.visibleParentPath(current.path, visible);
        if (parent !== current.path) this.selectTreeNode(parent, { focus: true });
        break;
      }
      case 'Enter':
      case ' ':
        e.preventDefault();
        this.openMenuForPath(this.selectedPath ?? visible[index]!.path);
        break;
      case 'F2': {
        e.preventDefault();
        const node = visible[index];
        if (!node) break;
        if (node.kind === 'leaf' || node.kind === 'leaf-list') this.startInlineEdit(node.path);
        else if (this.isNodePending(node)) this.nextPending();
        break;
      }
      default:
        break;
    }
  }

  private configDepthOf(path: string, visible: readonly UiNode[]): number {
    let depth = 0;
    for (const node of visible) {
      if (this.isAncestorPath(node.path, path)) depth++;
    }
    return depth;
  }

  private isAncestorPath(candidate: string, path: string): boolean {
    if (candidate === path) return false;
    return path.startsWith(`${candidate}/`) || path.startsWith(`${candidate}[`);
  }

  private visibleParentPath(path: string, visible: readonly UiNode[]): string {
    let best: string | undefined;
    for (const node of visible) {
      if (this.isAncestorPath(node.path, path) && (!best || node.path.length > best.length)) best = node.path;
    }
    return best ?? path;
  }

  private selectTreeNode(path: string, opts: { focus?: boolean; reveal?: boolean } = {}): void {
    if (this.errorLocatePath && this.errorLocatePath !== path) {
      this.errorLocatePath = undefined;
      this.applyDiagnostics();
    }
    this.selectedPath = path;
    this.expandTreePath(path);
    this.showNodeInfo(path);
    if (opts.reveal !== false) {
      this.unfoldTextForPath(path);
      this.revealPathInText(path);
    }
    this.renderConfigTree();
    this.scrollSelectedIntoView();
    if (opts.focus) this.root.querySelector<HTMLElement>('#tree')?.focus({ preventScroll: true });
  }

  private nextPending(): void {
    const pending = this.collectPendingPaths();
    if (!pending.length) return this.toast('没有待填值');
    const current = pending.findIndex(p => this.isAncestorOrSelf(p, this.selectedPath));
    const next = pending[(current + 1) % pending.length] ?? pending[0]!;
    this.selectTreeNode(next, { focus: true });
    this.toast(`待填值：${next}（按 Enter 填写）`);
  }

  private isAncestorOrSelf(candidate: string, path?: string): boolean {
    if (!path) return false;
    return candidate === path || this.isAncestorPath(candidate, path);
  }

  /** Marks every ancestor of a path expanded (never the node itself, so selection does not undo folding). */
  private expandTreePath(path: string): void {
    let matched = false;
    const expand = (node: UiNode): void => {
      this.collapsed.delete(node.path);
      this.collapsed.add(`exp:${node.path}`);
    };
    const walk = (nodes: readonly UiNode[]): void => {
      for (const node of nodes) {
        if (node.path === path) {
          matched = true;
          continue;
        }
        if (this.isAncestorPath(node.path, path)) {
          matched = true;
          expand(node);
          walk(node.children);
        }
      }
    };
    walk(this.nodes);
    if (matched) return;
    // Fallback for paths not present in the snapshot (e.g. an error-path from the device).
    const segments = path.split('/').filter(Boolean);
    let acc = '';
    for (const seg of segments) {
      acc += '/' + seg;
      this.collapsed.delete(acc);
      this.collapsed.add(`exp:${acc}`);
    }
  }

  /** Folds / unfolds one config-tree node's XML range in the text editor. */
  private setTreeExpanded(path: string, expanded: boolean, syncText = true): void {
    if (expanded) {
      this.collapsed.delete(path);
      this.collapsed.add(`exp:${path}`);
    } else {
      this.collapsed.add(path);
      this.collapsed.delete(`exp:${path}`);
      // Keep the selection on a visible row when its ancestor is folded.
      if (this.selectedPath && this.isAncestorPath(path, this.selectedPath)) {
        this.selectedPath = path;
        this.showNodeInfo(path);
      }
    }
    const node = this.findNode(this.nodes, path);
    if (syncText && node && node.children.length) this.foldNodeInText(node, !expanded);
    this.renderConfigTree();
  }

  private foldNodeInText(node: UiNode, collapse: boolean): void {
    if (!this.view) return;
    const range = this.nodeTextRange(node);
    if (!range || range.from >= range.to) return;
    this.syncingFolds = true;
    try {
      this.view.dispatch({ effects: (collapse ? foldEffect : unfoldEffect).of(range) });
    } finally {
      this.syncingFolds = false;
    }
  }

  private unfoldTextForPath(path: string): void {
    if (!this.view) return;
    const effects: Array<ReturnType<typeof foldEffect.of>> = [];
    const walk = (nodes: readonly UiNode[]): void => {
      for (const node of nodes) {
        if (node.path !== path && !this.isAncestorPath(node.path, path)) continue;
        if (node.children.length) {
          const range = this.nodeTextRange(node);
          if (range && range.from < range.to) effects.push(unfoldEffect.of(range));
        }
        walk(node.children);
      }
    };
    walk(this.nodes);
    if (!effects.length) return;
    this.syncingFolds = true;
    try {
      this.view.dispatch({ effects });
    } finally {
      this.syncingFolds = false;
    }
  }

  /** Line range (from end of start line to end of matching close tag) for a node. */
  private nodeTextRange(node: UiNode): { from: number; to: number } | undefined {
    if (!this.view || !node.line || node.line < 1 || node.line > this.view.state.doc.lines) return undefined;
    const doc = this.view.state.doc;
    const escaped = node.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const tagRe = new RegExp(`<\\/?(?:[A-Za-z_][\\w.-]*:)?${escaped}(?=[\\s/>])[^>]*>`, 'g');
    let depth = 0;
    for (let ln = node.line; ln <= doc.lines; ln++) {
      const line = doc.line(ln);
      let m: RegExpExecArray | null;
      tagRe.lastIndex = 0;
      while ((m = tagRe.exec(line.text))) {
        const raw = m[0];
        if (raw.startsWith('</')) depth--;
        else if (!raw.endsWith('/>')) depth++;
        if (depth === 0) {
          if (ln === node.line) return undefined;
          return { from: doc.line(node.line).to, to: line.to };
        }
      }
    }
    return undefined;
  }

  /** Text → tree: reflects a fold/unfold gesture made in the text editor. */
  private onTextFoldChanged(from: number, folded: boolean): boolean {
    if (!this.view || this.treeTab !== 'config') return false;
    const line = this.view.state.doc.lineAt(Math.min(from, this.view.state.doc.length)).number;
    const node = this.findNodeByLine(this.nodes, line);
    if (!node || !node.children.length) return false;
    if (folded) {
      this.collapsed.add(node.path);
      this.collapsed.delete(`exp:${node.path}`);
    } else {
      this.collapsed.delete(node.path);
      this.collapsed.add(`exp:${node.path}`);
    }
    return true;
  }

  private findNodeByLine(nodes: readonly UiNode[], line: number): UiNode | undefined {
    let fallback: UiNode | undefined;
    const walk = (list: readonly UiNode[]): UiNode | undefined => {
      for (const node of list) {
        if (node.line === line) {
          if (node.children.length) return node;
          fallback = fallback ?? node;
        }
        const found = walk(node.children);
        if (found) return found;
      }
      return undefined;
    };
    return walk(nodes) ?? fallback;
  }

  /** Applies the tree's current collapse state to the text editor (initial sync). */
  private applyTreeCollapseToText(): void {
    if (!this.view || !this.hasSchema || this.treeTab !== 'config') return;
    const effects: Array<ReturnType<typeof foldEffect.of>> = [];
    const walk = (nodes: readonly UiNode[], depth: number): void => {
      for (const node of nodes) {
        const hasChildren = node.children.length > 0;
        const isCollapsed = this.collapsed.has(node.path) || (depth >= 2 && !this.collapsed.has(`exp:${node.path}`));
        if (hasChildren && isCollapsed) {
          const range = this.nodeTextRange(node);
          if (range && range.from < range.to) effects.push(foldEffect.of(range));
          continue;
        }
        walk(node.children, depth + 1);
      }
    };
    walk(this.nodes, 0);
    if (!effects.length) return;
    this.syncingFolds = true;
    try {
      this.view.dispatch({ effects });
    } finally {
      this.syncingFolds = false;
    }
  }

  /** Tree → text: select and scroll to the line recorded for a node path. */
  private revealPathInText(path: string): void {
    if (!this.view) return;
    const issue = this.issues.find(i => i.path === path);
    const line = issue?.line ?? this.findNode(this.nodes, path)?.line;
    if (line && line >= 1 && line <= this.view.state.doc.lines) {
      const pos = this.view.state.doc.line(line).from;
      this.syncingSelection = true;
      this.cursorLine = line;
      try {
        this.view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
      } finally {
        this.syncingSelection = false;
      }
    }
  }

  /** Text → tree: follow the caret line to the deepest node that starts there. */
  private syncSelectionFromCursor(): void {
    if (!this.view || !this.hasSchema || this.treeTab !== 'config' || this.syncingSelection || this.suppressChange || this.debounce) return;
    if (this.view.state.doc.lines <= 1) return;
    const line = this.view.state.doc.lineAt(this.view.state.selection.main.head).number;
    if (line === this.cursorLine) return;
    this.cursorLine = line;
    let best: UiNode | undefined;
    let bestLine = -1;
    let bestDepth = -1;
    const walk = (nodes: UiNode[], depth: number): void => {
      for (const node of nodes) {
        if (node.line && node.line <= line) {
          if (node.line > bestLine || (node.line === bestLine && depth > bestDepth)) {
            best = node;
            bestLine = node.line;
            bestDepth = depth;
          }
        }
        walk(node.children, depth + 1);
      }
    };
    walk(this.nodes, 0);
    if (!best || best.path === this.selectedPath) return;
    this.expandTreePath(best.path);
    this.selectedPath = best.path;
    this.showNodeInfo(best.path);
    this.renderTree();
  }

  private parentPath(path?: string): string {
    if (!path || path === '/') return '/';
    const clean = path.replace(/\[[^\]]*\]/g, '');
    const idx = clean.lastIndexOf('/');
    return idx <= 0 ? '/' : clean.slice(0, idx);
  }

  private renderStatus(): void {
    const bar = this.root.querySelector<HTMLElement>('#status-bar');
    if (!bar) return;
    const errors = this.issues.filter(i => i.severity === 'error').length;
    const modules = this.schemaCount || (this.init.schemaBundle ? Object.keys(this.init.schemaBundle.modules).length : 0);
    const proto = (this.init.protocol ?? 'netconf').toUpperCase();
    const device = this.init.deviceName ?? this.init.sessionKey?.split(':')[0] ?? '设备';
    const conn = this.connected ? '● Connected' : '○ Disconnected';
    const modelCount = this.hasSchema ? Math.max(modules, this.models.length) : 0;
    const parts = [
      `<span class="status-conn${this.connected ? ' online' : ' offline'}">${conn} · ${escapeHtml(device)} · ${proto}${this.connected && this.init.hostKeyVerified ? ' · 主机密钥已校验' : ''}</span>`,
      `${modelCount} models`,
      `${this.issues.length} problems`,
      `${this.changes.length} changes`,
      this.format.toUpperCase()
    ];
    if (!this.hasSchema) {
      parts.push('<button id="btn-status-import" class="link-btn">[导入本地 YANG]</button>',
        '<button id="btn-status-download" class="link-btn">[下载设备YANG]</button>');
    }
    bar.innerHTML = `<span>${parts.join('  │  ')}</span>`;
    bar.querySelector('#btn-status-import')?.addEventListener('click', () => void this.importModel());
    bar.querySelector('#btn-status-download')?.addEventListener('click', () => void this.openCapabilitiesPage());
    void this.syncConnection(errors);
  }

  /** Reports counters to the host and reconciles the connection indicator with the authoritative device state. */
  private async syncConnection(errors = this.issues.filter(i => i.severity === 'error').length): Promise<void> {
    if (this.connectionSyncing) return;
    this.connectionSyncing = true;
    try {
      const res = await hostRequest<{ ok?: boolean; connected?: boolean }>('status', {
        errors, changes: this.selected.size, format: this.format,
        deviceId: this.init.deviceId ?? this.init.sessionKey?.split(':')[0]
      }, this.identity());
      const next = res.data?.connected;
      if (typeof next === 'boolean' && next !== this.connected) {
        this.connected = next;
        this.log(next ? '连接状态同步：设备已连接' : '连接状态同步：设备已断开');
        this.renderStatus();
        this.syncStateRefreshTimer();
      }
    } finally {
      this.connectionSyncing = false;
    }
  }

  private selectTab(tab: 'problems' | 'changes' | 'response' | 'log'): void {
    this.activeTab = tab;
    void hostRequest('focusPanel', { tab }, this.identity());
  }

  private changeSummary(): string {
    const sel = this.changes.filter((_, i) => this.selected.has(i));
    const add = sel.filter(c => c.operation === 'create').length;
    const mod = sel.filter(c => c.operation === 'replace').length;
    const del = sel.filter(c => c.operation === 'delete').length;
    return `+${add} ~${mod} -${del}`;
  }

  /** Detects a pasted XML document (declaration or root element) in the text pane. */
  private static isXmlDocument(text: string): boolean {
    const stripped = text.trim().replace(/^\s*<\?xml[^?]*\?>\s*/i, '');
    return /^<[A-Za-z_][\w:.-]*[\s/>]/.test(stripped);
  }

  /** Detects a pasted NETCONF RPC / edit-config / config fragment in the text pane. */
  private static isRawXmlCommit(text: string): boolean {
    const stripped = text.trim().replace(/^\s*<\?xml[^?]*\?>\s*/i, '');
    const match = /^<([A-Za-z_][\w:.-]*)/.exec(stripped);
    if (!match) return false;
    const name = match[1]!.toLowerCase();
    const local = name.includes(':') ? name.slice(name.lastIndexOf(':') + 1) : name;
    return ['rpc', 'config', 'edit-config', 'get-config', 'get', 'copy-config', 'delete-config',
      'commit', 'discard-changes', 'lock', 'unlock', 'get-schema', 'validate'].includes(local);
  }

  private updateCommitButton(): void {
    const errors = this.issues.filter(i => i.severity === 'error').length;
    const pending = this.collectPendingPaths().length;
    const commitBtn = this.root.querySelector<HTMLButtonElement>('#btn-commit');
    if (!commitBtn) return;
    const text = this.text();
    const rawXml = EditorApp.isRawXmlCommit(text);
    const allowRaw = rawXml || (errors > 0 && EditorApp.isXmlDocument(text)) || pending > 0;
    const hasChanges = this.hasSchema ? this.selected.size > 0 : text.trim().length > 0;
    // Never disable 下发: all validation/pending/empty conditions are surfaced as prompts instead.
    commitBtn.disabled = false;
    commitBtn.title = allowRaw
      ? errors > 0
        ? `存在 ${errors} 个校验问题，仍可按原始 XML 下发（下发前会提示）`
        : pending > 0
          ? `还有 ${pending} 处待填值，仍可按原始 XML 下发（下发前会提示）`
          : '直接发送文本 XML 中的 NETCONF 报文（自动适配 <?xml?> / <rpc> / <edit-config> 与配置片段）'
      : errors > 0
        ? `存在 ${errors} 个校验错误，下发前会提示`
        : pending > 0
          ? `还有 ${pending} 处待填值，下发前会提示`
          : hasChanges ? '确认下发' : '当前无变更，仍可点击下发（将提示确认）';
  }

  private renderAll(): void {
    this.root.querySelector('#problems-count')!.textContent = String(this.issues.length);
    this.root.querySelector('#changes-count')!.textContent = this.changeSummary();
    this.root.querySelector('#diff-count')!.textContent = String(this.selected.size);
    this.updateCommitButton();
    this.renderTree();
    this.renderDrawer();
    this.renderStatus();
    this.reportPanelState();
  }

  private panelReportTimer?: ReturnType<typeof setTimeout>;

  /** Mirrors editor status into the VS Code panel view (throttled). */
  private reportPanelState(): void {
    if (this.panelReportTimer) return;
    this.panelReportTimer = setTimeout(() => {
      this.panelReportTimer = undefined;
      void hostRequest('panelState', {
        sessionKey: this.init.sessionKey,
        deviceName: this.init.deviceName,
        datastore: this.datastore,
        problems: this.issues,
        changes: this.changes,
        selectedCount: this.selected.size,
        lastResponse: this.lastResponse,
        logs: this.logs,
        models: this.models,
        hasSchema: this.hasSchema,
        schemaError: this.schemaError
      }, this.identity());
    }, 150);
  }

  /** Fixed-width indentation guides so every level aligns across config tree and model preview. */
  private indentGuides(depth: number): string {
    return `<span class="tree-guides">${'<span class="tree-guide"></span>'.repeat(depth)}</span>`;
  }

  // ── Visual Tree · read-only operational state tree ────────────────────────

  /** Paths currently tracked: visible config + operational state leaves plus located/selected ones. */
  private trackedStatePaths(): string[] {
    const out = new Set<string>();
    for (const n of this.visibleStateNodes()) {
      if (!n.children.length) out.add(n.path);
    }
    for (const p of [this.stateSelectedPath, this.stateErrorLocatePath]) {
      const node = p ? this.findNode(this.stateNodes, p) : undefined;
      if (p && node && !node.children.length) out.add(p);
    }
    return [...out];
  }

  private updateStateBar(): void {
    const count = this.root.querySelector('#state-track-count');
    if (count) count.textContent = `已跟踪 ${this.trackedStatePaths().length} 个节点`;
    const chk = this.root.querySelector<HTMLInputElement>('#chk-state-auto');
    if (chk) chk.checked = this.stateAutoRefresh;
    const inp = this.root.querySelector<HTMLInputElement>('#inp-state-interval');
    if (inp) inp.value = String(this.stateRefreshSec);
    this.syncStateRefreshTimer();
  }

  private syncStateRefreshTimer(): void {
    if (this.stateRefreshTimer) {
      clearInterval(this.stateRefreshTimer);
      this.stateRefreshTimer = undefined;
    }
    if (!this.stateAutoRefresh || this.treeTab !== 'state' || !this.connected) return;
    const sec = Math.max(1, Math.min(60, Math.round(this.stateRefreshSec)));
    this.stateRefreshTimer = setInterval(() => void this.refreshStateTree(false), sec * 1000);
  }

  /** Refreshes only the state nodes tracked by this tree (never a full-device <get>). */
  private async refreshStateTree(manual: boolean): Promise<void> {
    if (this.stateRefreshing) return;
    if (!this.connected) {
      if (manual) this.toast('设备未连接，无法更新状态树');
      return;
    }
    const paths = this.trackedStatePaths();
    if (!paths.length) {
      if (manual) this.toast('状态树中尚无跟踪的节点，请先载入响应或展开节点');
      return;
    }
    this.stateRefreshing = true;
    const btn = this.root.querySelector<HTMLButtonElement>('#btn-state-refresh');
    if (btn) { btn.disabled = true; btn.textContent = '↻ 更新中…'; }
    try {
      const res = await hostRequest<{ refreshed?: boolean; text?: string }>('refreshStateTree', {
        deviceId: this.init.deviceId, paths, manual
      }, this.identity(), 15000);
      if (!res.ok) {
        if (manual) this.toast(res.error?.message ?? '状态树更新失败');
        return;
      }
      if (res.data?.text) await this.decodeStateXml(res.data.text);
      if (manual) this.log(`状态树已更新（跟踪 ${paths.length} 个节点）`);
    } finally {
      this.stateRefreshing = false;
      if (btn) { btn.disabled = false; btn.textContent = '↻ 更新'; }
    }
  }

  /** Decodes the device's merged state XML with the loaded schema; nodes without models are skipped. */
  private async decodeStateXml(text: string): Promise<void> {
    this.stateXml = text;
    if (!this.hasSchema || !this.workerReady || !text.trim()) {
      this.stateNodes = [];
      this.stateSelectedPath = undefined;
      this.stateErrorLocatePath = undefined;
      this.renderTree();
      return;
    }
    try {
      const res = await this.worker.request<{ snapshot?: UiNode[] }>('decodeState', { text });
      this.stateNodes = res.snapshot ?? [];
      if (this.stateSelectedPath && !this.findNode(this.stateNodes, this.stateSelectedPath)) this.stateSelectedPath = undefined;
      this.renderTree();
    } catch (err) {
      this.log(`状态树解码失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private findStateNodeByLoosePath(path: string): UiNode | undefined {
    const norm = EditorApp.basePath(path);
    let best: UiNode | undefined;
    const walk = (list: readonly UiNode[]): void => {
      for (const n of list) {
        if (EditorApp.basePath(n.path) === norm) best = n;
        walk(n.children);
      }
    };
    walk(this.stateNodes);
    return best;
  }

  private locateStateNode(path: string): void {
    if (!path) return;
    const matched = this.findNode(this.stateNodes, path) ?? this.findStateNodeByLoosePath(path);
    this.treeTab = 'state';
    this.treeTabPinned = true;
    this.stateErrorLocatePath = matched?.path ?? path;
    this.stateSelectedPath = matched?.path ?? path;
    this.expandStatePath(this.stateSelectedPath!);
    this.showStateNodeInfo(this.stateSelectedPath!);
    this.renderTree();
    this.scrollSelectedIntoView();
    this.root.querySelector<HTMLElement>('#tree')?.focus({ preventScroll: true });
    this.toast(`已定位状态节点：${matched?.path ?? path}`);
  }

  private expandStatePath(path: string): void {
    const walk = (nodes: readonly UiNode[]): void => {
      for (const node of nodes) {
        if (node.path === path) continue;
        if (this.isAncestorPath(node.path, path)) {
          this.stateCollapsed.delete(node.path);
          this.stateCollapsed.add(`exp:${node.path}`);
          walk(node.children);
        }
      }
    };
    walk(this.stateNodes);
  }

  private visibleStateNodes(): UiNode[] {
    const out: UiNode[] = [];
    const walk = (node: UiNode, depth: number): void => {
      out.push(node);
      if (!node.children.length) return;
      if (this.stateCollapsed.has(node.path) || (depth >= 2 && !this.stateCollapsed.has(`exp:${node.path}`))) return;
      const kids = this.orderByName ? [...node.children].sort((a, b) => a.name.localeCompare(b.name)) : node.children;
      kids.forEach(c => walk(c, depth + 1));
    };
    this.stateNodes.forEach(n => walk(n, 0));
    return out;
  }

  private renderStateTree(): void {
    const container = this.root.querySelector<HTMLElement>('#tree')!;
    const prevTop = container.scrollTop;
    const prevLeft = container.scrollLeft;
    const rows: string[] = [];
    let stateNodeCount = 0;
    let configLeafCount = 0;
    const walk = (node: UiNode, depth: number): void => {
      if (node.config === false) stateNodeCount++;
      else if (!node.children.length) configLeafCount++;
      const key = node.path;
      const hasChildren = node.children.length > 0;
      const collapsed = this.stateCollapsed.has(key) || (depth >= 2 && !this.stateCollapsed.has(`exp:${key}`));
      const twist = hasChildren ? (collapsed ? '▸' : '▾') : ' ';
      const keyText = node.keys
        ? Object.entries(node.keys).map(([k, v]) => `${k}=${v === '' ? '<空>' : `"${v}"`}`).join(', ')
        : '';
      const keys = node.keys ? ` <span class="tree-key">[${escapeHtml(keyText)}]</span>` : '';
      const value = node.kind === 'leaf' || node.kind === 'leaf-list'
        ? ` <span class="tree-value">= ${escapeHtml(node.value ?? '')}</span>` : '';
      const roleMark = node.config === false ? ' · state' : !node.children.length ? ' · config' : '';
      const type = ` <span class="tree-type">${escapeHtml(node.typeText ?? node.kind)}${roleMark}</span>`;
      rows.push(`<div class="tree-row${this.stateSelectedPath === key ? ' selected' : ''}${this.stateErrorLocatePath === key ? ' tree-error-locate' : ''}" data-path="${escapeHtml(key)}" data-collapsed="${collapsed ? '1' : '0'}" style="padding-left:6px" tabindex="-1" role="treeitem" aria-selected="${this.stateSelectedPath === key}" aria-expanded="${hasChildren ? String(!collapsed) : ''}">
        ${this.indentGuides(depth)}<span class="tree-twist" data-twist="${escapeHtml(key)}">${twist}</span>
        <span class="tree-name">${escapeHtml(node.name)}</span>${keys}${value}${type}
      </div>`);
      if (hasChildren && !collapsed) {
        const kids = this.orderByName ? [...node.children].sort((a, b) => a.name.localeCompare(b.name)) : node.children;
        kids.forEach(c => walk(c, depth + 1));
      }
    };
    this.stateNodes.forEach(n => walk(n, 0));
    container.innerHTML = rows.join('') || `<div class="dim tree-empty">${!this.hasSchema
      ? '尚无可用模型：状态树仅显示已加载模型定义的节点，请先导入或下载设备 YANG'
      : '暂无设备数据：执行「读取」或查询节点后，响应会自动合并到设备全局状态树'}</div>`;
    container.scrollTop = prevTop;
    container.scrollLeft = prevLeft;
    const stats = this.root.querySelector<HTMLElement>('#tree-stats');
    if (stats) {
      stats.innerHTML = `<span>只读 · ${rows.length} 节点 · ${stateNodeCount} 个 state 节点 · ${configLeafCount} 个 config 节点 · 仅显示已加载模型部分</span>`;
    }
    this.updateStateBar();
    if (!this.stateSelectedPath) {
      this.stateSelectedPath = this.visibleStateNodes()[0]?.path;
      if (this.stateSelectedPath) this.showStateNodeInfo(this.stateSelectedPath);
    }
    container.querySelectorAll<HTMLElement>('.tree-row').forEach(row => {
      const path = row.dataset.path!;
      row.addEventListener('click', e => {
        if ((e.target as HTMLElement).dataset.twist) {
          const expand = row.dataset.collapsed === '1';
          if (expand) {
            this.stateCollapsed.delete(path);
            this.stateCollapsed.add(`exp:${path}`);
          } else {
            this.stateCollapsed.add(path);
            this.stateCollapsed.delete(`exp:${path}`);
          }
          this.stateErrorLocatePath = undefined;
          this.renderStateTree();
          container.focus({ preventScroll: true });
          return;
        }
        this.stateErrorLocatePath = undefined;
        this.stateSelectedPath = path;
        this.showStateNodeInfo(path);
        this.renderStateTree();
        container.focus({ preventScroll: true });
      });
    });
  }

  private showStateNodeInfo(path: string): void {
    const node = this.findNode(this.stateNodes, path);
    const target = this.root.querySelector<HTMLElement>('#node-info')!;
    if (!node) return;
    target.innerHTML = `<strong>${escapeHtml(node.name)}</strong> <span class="dim">${escapeHtml(node.kind)}</span> <span class="dim">${node.config === false ? 'state · 只读' : 'config'}</span>
      ${node.typeText ? `<div>type: ${escapeHtml(node.typeText)}</div>` : ''}
      <div class="dim">${escapeHtml(node.description ?? '')}</div>
      <div class="mono dim xpath-row">${escapeHtml(node.path)}<button id="ni-copy" class="link-btn" title="复制 XPath">⧉ 复制</button></div>`;
    target.querySelector('#ni-copy')?.addEventListener('click', () => void this.copyText(node.path));
  }

  private onStateTreeKeyDown(e: KeyboardEvent): void {
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
    const visible = this.visibleStateNodes();
    if (!visible.length) return;
    const index = Math.max(0, visible.findIndex(n => n.path === this.stateSelectedPath));
    const pick = (i: number): void => {
      const node = visible[Math.max(0, Math.min(visible.length - 1, i))];
      if (!node) return;
      this.stateErrorLocatePath = undefined;
      this.stateSelectedPath = node.path;
      this.expandStatePath(node.path);
      this.showStateNodeInfo(node.path);
      this.renderStateTree();
      this.scrollSelectedIntoView();
      this.root.querySelector<HTMLElement>('#tree')?.focus({ preventScroll: true });
    };
    switch (e.key) {
      case 'ArrowDown': e.preventDefault(); pick(index + 1); break;
      case 'ArrowUp': e.preventDefault(); pick(index - 1); break;
      case 'Home': e.preventDefault(); pick(0); break;
      case 'End': e.preventDefault(); pick(visible.length - 1); break;
      case 'ArrowRight': {
        e.preventDefault();
        const current = visible[index];
        if (!current?.children.length) break;
        const depth = this.visibleStateNodes().filter(n => this.isAncestorPath(n.path, current.path)).length;
        const collapsed = this.stateCollapsed.has(current.path) || (depth >= 2 && !this.stateCollapsed.has(`exp:${current.path}`));
        if (collapsed) {
          this.stateCollapsed.delete(current.path);
          this.stateCollapsed.add(`exp:${current.path}`);
          this.stateSelectedPath = current.path;
          this.stateErrorLocatePath = undefined;
          this.showStateNodeInfo(current.path);
          this.renderStateTree();
          this.scrollSelectedIntoView();
        } else {
          const child = visible[index + 1];
          if (child && this.isAncestorPath(current.path, child.path)) pick(index + 1);
        }
        break;
      }
      case 'ArrowLeft': {
        e.preventDefault();
        const current = visible[index];
        if (!current) break;
        const depth = this.visibleStateNodes().filter(n => this.isAncestorPath(n.path, current.path)).length;
        const collapsed = this.stateCollapsed.has(current.path) || (depth >= 2 && !this.stateCollapsed.has(`exp:${current.path}`));
        if (current.children.length && !collapsed) {
          this.stateCollapsed.add(current.path);
          this.stateCollapsed.delete(`exp:${current.path}`);
          this.stateSelectedPath = current.path;
          this.stateErrorLocatePath = undefined;
          this.showStateNodeInfo(current.path);
          this.renderStateTree();
          this.scrollSelectedIntoView();
        } else {
          let parent: string | undefined;
          for (const n of visible) {
            if (this.isAncestorPath(n.path, current.path) && (!parent || n.path.length > parent.length)) parent = n.path;
          }
          if (parent && parent !== current.path) pick(visible.findIndex(n => n.path === parent));
        }
        break;
      }
      case 'Enter':
        e.preventDefault();
        if (this.stateSelectedPath) this.showStateNodeInfo(this.stateSelectedPath);
        break;
      default: break;
    }
  }

  private renderTree(): void {
    const isModels = this.treeTab === 'models';
    const isState = this.treeTab === 'state';
    this.root.querySelector('#tab-tree-config')?.classList.toggle('active', this.treeTab === 'config');
    this.root.querySelector('#tab-tree-state')?.classList.toggle('active', isState);
    this.root.querySelector('#tab-tree-models')?.classList.toggle('active', isModels);
    const bar = this.root.querySelector<HTMLElement>('#model-bar')!;
    bar.hidden = !isModels;
    const stateBar = this.root.querySelector<HTMLElement>('#state-bar')!;
    stateBar.hidden = !isState;
    if (isState) this.updateStateBar();
    const count = this.root.querySelector('#tree-count');
    if (count) count.textContent = isModels ? `${this.models.length} models` : isState ? `${this.stateNodes.length} nodes` : `${this.nodes.length} root`;
    const cfgCount = this.root.querySelector('#tab-config-count');
    if (cfgCount) cfgCount.textContent = String(this.nodes.length);
    const stateCount = this.root.querySelector('#tab-state-count');
    if (stateCount) stateCount.textContent = String(this.stateNodes.length);
    const modelCount = this.root.querySelector('#tab-models-count');
    if (modelCount) modelCount.textContent = String(this.models.length);
    if (isModels) {
      this.renderModels();
      return;
    }
    if (isState) {
      this.renderStateTree();
      return;
    }
    this.renderConfigTree();
  }

  private renderConfigTree(): void {
    const container = this.root.querySelector<HTMLElement>('#tree')!;
    const prevTop = container.scrollTop;
    const prevLeft = container.scrollLeft;
    this.ensureConfigSelection();
    const pending = this.collectPendingPaths();
    const rows: string[] = [];
    const walk = (node: UiNode, depth: number): void => {
      const hasChildren = node.children.length > 0;
      const key = node.path;
      const isCollapsed = this.configNodeCollapsed(node, depth);
      const twist = hasChildren ? (isCollapsed ? '▸' : '▾') : ' ';
      const isPending = this.isNodePending(node);
      const mandatory = node.mandatory ? '<span class="tree-mandatory">*</span>' : '';
      const keyText = node.keys
        ? Object.entries(node.keys).map(([k, v]) => `${k}=${v === '' ? '<空>' : `"${v}"`}`).join(', ')
        : '';
      const keys = node.keys
        ? ` <span class="tree-key${node.kind === 'list' && Object.values(node.keys).some(v => v === '') ? ' missing' : ''}">[${escapeHtml(keyText)}]</span>`
        : '';
      const value = node.kind === 'leaf' || node.kind === 'leaf-list'
        ? (node.value === '' || node.value === undefined
          ? ' <span class="tree-pending">待填值</span>'
          : ` <span class="tree-value">= ${escapeHtml(node.value)}</span>`)
        : '';
      const type = ` <span class="tree-type">${escapeHtml(node.typeText ?? node.kind)}</span>`;
      const changed = this.changes.some(c => c.path === key);
      const issue = this.issues.some(i => i.path === key && i.severity === 'error');
      rows.push(`<div class="tree-row${this.selectedPath === key ? ' selected' : ''}${changed ? ' tree-changed' : ''}${isPending ? ' tree-pending-row' : ''}${this.errorLocatePath === key ? ' tree-error-locate' : ''}" data-path="${escapeHtml(key)}" data-line="${node.line ?? ''}" data-collapsed="${isCollapsed ? '1' : '0'}" style="padding-left:6px" tabindex="-1" role="treeitem" aria-selected="${this.selectedPath === key}" aria-expanded="${hasChildren ? String(!isCollapsed) : ''}">
        ${this.indentGuides(depth)}<span class="tree-twist" data-twist="${escapeHtml(key)}">${twist}</span>
        <span class="tree-name">${escapeHtml(node.name)}</span>${mandatory}${keys}${value}${type}
        ${issue ? '<span class="tree-issue" title="存在语义校验错误">✕</span>' : ''}
      </div>`);
      if (hasChildren && !isCollapsed) {
        const kids = this.orderByName ? [...node.children].sort((a, b) => a.name.localeCompare(b.name)) : node.children;
        kids.forEach(c => walk(c, depth + 1));
      }
    };
    this.nodes.forEach(n => walk(n, 0));
    container.innerHTML = rows.join('') || `<div class="dim tree-empty">（空配置）
      <button id="btn-add-root" class="link-btn">＋ 添加顶层元素</button>
      <span>焦点在树上时按 Enter 也可添加</span></div>`;
    container.querySelector('#btn-add-root')?.addEventListener('click', e => {
      e.stopPropagation();
      void this.openChildPicker('/');
    });
    container.scrollTop = prevTop;
    container.scrollLeft = prevLeft;
    const stats = this.root.querySelector<HTMLElement>('#tree-stats');
    if (stats) {
      const pendingBtn = pending.length
        ? `<button id="btn-next-pending" class="link-btn" title="跳到下一处待填值">待填 ${pending.length} · 下一处 ▾</button>`
        : '';
      stats.innerHTML = `<span>${rows.length} 节点 · ${this.changes.length} 个修订标记${pending.length ? ` · <span class="pending-count">${pending.length} 处待填</span>` : ''}</span>${pendingBtn}`;
      stats.querySelector('#btn-next-pending')?.addEventListener('click', () => this.nextPending());
    }
    container.querySelectorAll<HTMLElement>('.tree-row').forEach(row => {
      const path = row.dataset.path!;
      row.addEventListener('click', e => {
        if ((e.target as HTMLElement).dataset.twist) {
          const expand = row.dataset.collapsed === '1';
          this.setTreeExpanded(path, expand);
          this.root.querySelector<HTMLElement>('#tree')?.focus({ preventScroll: true });
          return;
        }
        if (this.errorLocatePath && this.errorLocatePath !== path) {
          this.errorLocatePath = undefined;
          this.applyDiagnostics();
        }
        this.selectTreeNode(path, { focus: true });
      });
      row.addEventListener('dblclick', e => {
        if ((e.target as HTMLElement).dataset.twist) return;
        const node = this.findNode(this.nodes, path);
        if (node && (node.kind === 'leaf' || node.kind === 'leaf-list')) {
          e.preventDefault();
          this.startInlineEdit(path);
        }
      });
      row.addEventListener('contextmenu', e => {
        e.preventDefault();
        this.selectedPath = path;
        this.expandTreePath(path);
        this.showNodeInfo(path);
        this.renderConfigTree();
        this.scrollSelectedIntoView();
        void this.openTreeMenu(e.clientX, e.clientY, path);
      });
    });
  }

  private findNode(nodes: UiNode[], path: string): UiNode | undefined {
    for (const n of nodes) {
      if (n.path === path) return n;
      const found = this.findNode(n.children, path);
      if (found) return found;
    }
    return undefined;
  }

  private showNodeInfo(path: string): void {
    const node = this.findNode(this.nodes, path);
    const target = this.root.querySelector<HTMLElement>('#node-info')!;
    if (!node) return;
    const pending = this.isNodePending(node);
    target.innerHTML = `<strong>${escapeHtml(node.name)}</strong> <span class="dim">${escapeHtml(node.kind)}</span>
      ${node.typeText ? `<div>type: ${escapeHtml(node.typeText)}</div>` : ''}
      ${node.mandatory ? '<div>mandatory: true</div>' : ''}
      ${pending ? '<div class="pending-note">⚠ 待填值：按 Enter 选择“填写值”在配置树上直接输入，或直接在文本中补全</div>' : ''}
      <div class="dim">${escapeHtml(node.description ?? '')}</div>
      <div class="mono dim xpath-row">${escapeHtml(node.path)}<button id="ni-copy" class="link-btn" title="复制 XPath">⧉ 复制</button></div>`;
    target.querySelector('#ni-copy')?.addEventListener('click', () => void this.copyText(node.path));
  }

  private async copyText(value: string): Promise<void> {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
      } else {
        const ta = document.createElement('textarea');
        ta.value = value;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      this.toast('已复制 XPath');
    } catch {
      this.toast('复制失败，请手动选择路径');
    }
  }

  private static propTable(rows: ReadonlyArray<readonly [string, string | undefined]>): string {
    return `<table class="prop-table"><tbody>${rows.map(([k, v]) =>
      `<tr><th>${escapeHtml(k)}</th><td>${v || '<span class="dim">—</span>'}</td></tr>`).join('')}</tbody></table>`;
  }

  /** Keeps a floating context menu fully inside the visible webview. */
  private positionMenu(menu: HTMLElement, x: number, y: number): void {
    const rect = menu.getBoundingClientRect();
    const maxLeft = Math.max(4, window.innerWidth - rect.width - 8);
    const maxTop = Math.max(4, window.innerHeight - rect.height - 8);
    menu.style.left = `${Math.max(4, Math.min(x, maxLeft))}px`;
    menu.style.top = `${Math.max(4, Math.min(y, maxTop))}px`;
  }

  private openNodePropsModal(path: string): void {
    const node = this.findNode(this.nodes, path);
    if (!node) return this.toast(`未找到节点 ${path}`);
    const changed = this.changes.filter(c => c.path === path || c.path.startsWith(`${path}/`));
    const issues = this.issues.filter(i => i.path === path);
    const rows: Array<[string, string]> = [
      ['元素名', `<strong>${escapeHtml(node.name)}</strong>`],
      ['路径', `<span class="mono">${escapeHtml(node.path)}</span>`],
      ['节点类型', escapeHtml(node.kind)],
      ['YANG 类型', node.typeText ? `<span class="mono">${escapeHtml(node.typeText)}</span>` : ''],
      ['必填', node.mandatory ? '是 (mandatory)' : '否'],
      ['可配置', node.config === false ? '否（state 数据）' : '是'],
      ['list keys', node.keys ? `<span class="mono">${escapeHtml(Object.entries(node.keys).map(([k, v]) => `${k}=${v}`).join(', '))}</span>` : ''],
      ['当前取值', node.value !== undefined ? `<span class="mono">${escapeHtml(node.value)}</span>` : ''],
      ['变更', changed.length ? changed.map(c => escapeHtml(`${c.operation}: ${c.path}`)).join('<br/>') : '无'],
      ['校验', issues.length ? issues.map(i => escapeHtml(`${i.severity}: ${i.message}`)).join('<br/>') : '无'],
      ['说明', node.description ? escapeHtml(node.description) : '']
    ];
    this.openModal(`节点属性 · ${node.name}`, EditorApp.propTable(rows), undefined, true, true);
  }

  /** Keyboard Enter: opens the node's action menu anchored to the selected row. */
  private openMenuForPath(path: string): void {
    this.selectedPath = path;
    this.showNodeInfo(path);
    const row = this.root.querySelector<HTMLElement>('#tree .tree-row.selected');
    const rect = row?.getBoundingClientRect();
    const x = rect ? rect.left + 32 : 60;
    const y = rect ? rect.bottom : 80;
    void this.openTreeMenu(x, y, path);
  }

  /** Shared keyboard-friendly menu: ↑↓ move, Enter/Space activate, Esc close and return focus. */
  private openUiMenu(items: UiMenuItem[], opts: { x: number; y: number; defaultId?: string }): void {
    this.closeMenu();
    const menu = document.createElement('div');
    menu.className = 'menu';
    menu.tabIndex = -1;
    this.menu = menu;
    this.menuItems = items;
    const html = items.map((item, i) =>
      `${item.separatorBefore ? '<div class="sep"></div>' : ''}<button class="menu-item${item.danger ? ' danger' : ''}" data-mi="${i}" ${item.disabled ? 'disabled' : ''}>${escapeHtml(item.label)}</button>`
    ).join('');
    menu.innerHTML = `${html}<div class="menu-hint">↑↓ 选择 · Enter 确认 · Esc 关闭</div>`;
    document.body.appendChild(menu);
    this.positionMenu(menu, opts.x, opts.y);
    const preferred = opts.defaultId ? items.findIndex(it => it.id === opts.defaultId) : -1;
    const firstEnabled = items.findIndex(it => !it.disabled);
    const initial = preferred >= 0 && !items[preferred]?.disabled ? preferred : firstEnabled;
    this.setMenuActive(initial);
    menu.querySelectorAll<HTMLButtonElement>('.menu-item').forEach(btn => {
      btn.addEventListener('mouseenter', () => {
        const i = Number(btn.dataset.mi);
        if (this.menuItems[i] && !this.menuItems[i]!.disabled) this.setMenuActive(i);
      });
      btn.addEventListener('click', e => {
        e.stopPropagation();
        this.activateMenuItem(Number(btn.dataset.mi));
      });
    });
    menu.addEventListener('click', e => e.stopPropagation());
    this.menuOutsideHandler = (e: PointerEvent) => {
      if (!menu.contains(e.target as Node)) this.closeMenu();
    };
    document.addEventListener('pointerdown', this.menuOutsideHandler, true);
    menu.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'ArrowDown') { e.preventDefault(); this.moveMenuActive(1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); this.moveMenuActive(-1); }
      else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this.activateMenuItem(this.menuActive); }
      else if (e.key === 'Escape') { e.preventDefault(); this.closeMenu(); this.focusBackToTree(); }
      else if (e.key === 'Tab') { e.preventDefault(); this.moveMenuActive(e.shiftKey ? -1 : 1); }
    });
    menu.focus();
  }

  private setMenuActive(index: number): void {
    this.menuActive = index;
    if (!this.menu) return;
    const buttons = [...this.menu.querySelectorAll<HTMLButtonElement>('.menu-item')];
    let active: HTMLButtonElement | undefined;
    buttons.forEach((btn, i) => {
      const on = i === index;
      btn.classList.toggle('active', on);
      if (on) active = btn;
    });
    active?.scrollIntoView({ block: 'nearest' });
  }

  private moveMenuActive(delta: number): void {
    const enabled = this.menuItems.map((it, i) => (it.disabled ? -1 : i)).filter(i => i >= 0);
    if (!enabled.length) return;
    const pos = enabled.indexOf(this.menuActive);
    const next = enabled[(pos + delta + enabled.length) % enabled.length];
    if (next !== undefined) this.setMenuActive(next);
  }

  private activateMenuItem(index: number): void {
    const item = this.menuItems[index];
    if (!item || item.disabled) return;
    this.closeMenu();
    item.run();
  }

  private focusBackToTree(): void {
    if (this.treeTab === 'config') {
      this.root.querySelector<HTMLElement>('#tree')?.focus({ preventScroll: true });
    } else if (this.treeTab === 'models') {
      const row = this.root.querySelector<HTMLElement>('.model-node.selected')
        ?? this.root.querySelector<HTMLElement>('.model-node, .model-row');
      row?.focus({ preventScroll: true });
    }
  }

  private async openTreeMenu(x: number, y: number, path: string): Promise<void> {
    const node = this.findNode(this.nodes, path);
    const canAdd = node && ['container', 'list', 'rpc', 'action'].includes(node.kind);
    const hasChildren = (node?.children.length ?? 0) > 0;
    const leaf = node?.kind === 'leaf' || node?.kind === 'leaf-list';
    const pendingLeaf = !!node && leaf && this.isNodePending(node);
    const pendingCount = this.collectPendingPaths().length;
    const items: UiMenuItem[] = [];
    if (pendingLeaf) {
      items.push({ id: 'set', label: '填写值…', run: () => this.startInlineEdit(path) });
    }
    items.push(
      { id: 'add', label: '添加子元素…', disabled: !canAdd, separatorBefore: true, run: () => void this.openChildPicker(path) },
      ...(pendingLeaf ? [] : [{ id: 'set', label: '设置值…', disabled: !leaf, run: () => this.startInlineEdit(path) }]),
      { id: 'remove', label: '移除节点', danger: true, run: () => void this.removeTreeNode(path) },
      { id: 'expand', label: '展开', disabled: !hasChildren, separatorBefore: true, run: () => { this.setTreeExpanded(path, true); this.focusBackToTree(); this.scrollSelectedIntoView(); } },
      { id: 'collapse', label: '折叠', disabled: !hasChildren, run: () => { this.setTreeExpanded(path, false); this.focusBackToTree(); this.scrollSelectedIntoView(); } },
      { id: 'show', label: '查看合法子元素…', disabled: !canAdd, separatorBefore: true, run: () => void this.openChildPicker(path) },
      { id: 'addRoot', label: '添加顶层元素…', run: () => void this.openChildPicker('/') },
      { id: 'order', label: `Order in Tree（${this.orderByName ? '按名称' : '按 schema'}）`, run: () => { this.orderByName = !this.orderByName; this.renderTree(); this.focusBackToTree(); } },
      { id: 'props', label: '节点属性…', run: () => this.openNodePropsModal(path) }
    );
    if (pendingCount > 1) {
      items.push({ id: 'next', label: `下一处待填值（共 ${pendingCount} 处）`, separatorBefore: true, run: () => this.nextPending() });
    }
    const defaultId = pendingLeaf ? 'set' : canAdd ? 'add' : leaf ? 'set' : hasChildren ? 'expand' : undefined;
    this.openUiMenu(items, { x, y, defaultId });
  }

  private closeMenu(): void {
    if (this.menuOutsideHandler) {
      document.removeEventListener('pointerdown', this.menuOutsideHandler, true);
      this.menuOutsideHandler = undefined;
    }
    this.menu?.remove();
    this.menu = undefined;
    this.menuItems = [];
    this.menuActive = -1;
  }

  private async removeTreeNode(path: string): Promise<void> {
    const parent = this.visibleParentPath(path, this.visibleConfigNodes());
    const removed = await this.finishEdit({ op: 'remove', path });
    if (removed === undefined) return;
    if (parent && parent !== path) {
      this.selectTreeNode(parent, { focus: true });
    } else {
      this.selectedPath = undefined;
      this.ensureConfigSelection();
      this.renderConfigTree();
      this.focusConfigTree();
    }
  }

  private async openChildPicker(parentPath: string): Promise<void> {
    this.closeMenu();
    type Child = {
      name: string; kind: string; mandatory: boolean; typeText?: string; description?: string;
      keys?: readonly string[]; allowsEmpty?: boolean; emptyKeys?: readonly string[];
    };
    const res = await this.worker.request<{ children: Child[] }>('children', { path: parentPath });
    if (!res.children.length) return this.toast('当前节点没有可添加的合法子元素');
    const rows = res.children.map(c => {
      const emptyMark = c.kind === 'list' && c.keys?.length
        ? (c.keys.every(k => (c.emptyKeys ?? []).includes(k)) ? '可留空' : (c.emptyKeys?.length ? '部分可留空' : '必填'))
        : c.allowsEmpty ? '可留空' : '';
      return `
      <tr class="picker-row" data-name="${escapeHtml(c.name)}" tabindex="-1" title="点击或 Enter 添加 ${escapeHtml(c.name)}">
        <td><strong>${escapeHtml(c.name)}</strong>${emptyMark ? ` <span class="tree-pending">${emptyMark}</span>` : ''}</td>
        <td>${escapeHtml(c.kind)}</td>
        <td>${c.mandatory ? '<span class="req">必填</span>' : '<span class="dim">—</span>'}</td>
        <td><span class="mono">${escapeHtml(c.typeText ?? '')}</span></td>
        <td class="dim">${escapeHtml(c.description ?? '')}</td>
      </tr>`;
    }).join('');
    this.openModal(`添加子元素 · ${parentPath}`, `
      <div class="picker-toolbar">
        <input id="picker-filter" class="filter" placeholder="过滤合法子元素，↑↓ 选择，Enter 添加..." />
        <span class="dim">共 ${res.children.length} 项</span>
      </div>
      <div class="picker-wrap"><table class="prop-table picker-table">
        <thead><tr><th>元素名</th><th>类型</th><th>必填</th><th>类型定义</th><th>说明</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>`, modal => {
      const filter = modal.querySelector<HTMLInputElement>('#picker-filter')!;
      const allRows = [...modal.querySelectorAll<HTMLElement>('.picker-row')];
      const visibleRows = (): HTMLElement[] => allRows.filter(r => r.style.display !== 'none');
      let activeRow: HTMLElement | undefined;
      const setActive = (row?: HTMLElement): void => {
        allRows.forEach(r => r.classList.toggle('active', r === row));
        activeRow = row;
        row?.scrollIntoView({ block: 'nearest' });
      };
      const moveActive = (delta: number): void => {
        const rowsNow = visibleRows();
        if (!rowsNow.length) return;
        const pos = activeRow ? rowsNow.indexOf(activeRow) : -1;
        const next = rowsNow[(pos + delta + rowsNow.length) % rowsNow.length];
        if (next) setActive(next);
      };
      const pick = (name: string): void => {
        const info = res.children.find(c => c.name === name);
        this.closeModal();
        if (!info) return;
        // Singleton nodes (leaf / container) already present: jump to the existing node
        // instead of creating a duplicate; list / leaf-list allow multiple instances.
        const siblings = parentPath === '/' ? this.nodes : (this.findNode(this.nodes, parentPath)?.children ?? []);
        const existing = siblings.find(c => c.name === name);
        if (existing && info.kind !== 'list' && info.kind !== 'leaf-list') {
          this.focusTreeAt(existing.path);
          this.toast(`${name} 已存在，已定位到该节点`);
          return;
        }
        if (info.kind === 'list') {
          void this.openKeyForm(parentPath, name, info.keys ?? [], info.emptyKeys ?? []);
        } else {
          void this.createChildWithValue(parentPath, info);
        }
      };
      filter.addEventListener('input', () => {
        const q = filter.value.trim().toLowerCase();
        allRows.forEach(row => {
          row.style.display = !q || (row.dataset.name ?? '').toLowerCase().includes(q) ? '' : 'none';
        });
        setActive(visibleRows()[0]);
      });
      filter.addEventListener('keydown', e => {
        if (e.key === 'ArrowDown') { e.preventDefault(); moveActive(1); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); moveActive(-1); }
        else if (e.key === 'Enter') {
          e.preventDefault();
          if (activeRow) pick(activeRow.dataset.name!);
          else {
            const first = visibleRows()[0];
            if (first) pick(first.dataset.name!);
          }
        } else if (e.key === 'Escape') {
          e.preventDefault();
          this.closeModal();
          this.focusBackToTree();
        }
      });
      modal.addEventListener('keydown', e => {
        if (e.target === filter) return;
        if (e.key === 'ArrowDown') { e.preventDefault(); moveActive(1); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); moveActive(-1); }
        else if (e.key === 'Enter') { e.preventDefault(); if (activeRow) pick(activeRow.dataset.name!); }
        else if (e.key === 'Escape') { e.preventDefault(); this.closeModal(); this.focusBackToTree(); }
      });
      filter.focus();
      setActive(visibleRows()[0]);
      allRows.forEach(row => {
        row.addEventListener('mouseenter', () => setActive(row));
        row.addEventListener('click', () => pick(row.dataset.name!));
      });
    }, true, true, () => this.focusBackToTree());
  }

  /** Creates a leaf / container from the child picker; values are filled inline in the config tree. */
  private async createChildWithValue(parentPath: string, child: {
    name: string; kind: string; typeText?: string; allowsEmpty?: boolean;
  }): Promise<void> {
    if (child.kind === 'leaf' || child.kind === 'leaf-list') {
      const edited = await this.finishEdit({ op: 'addChild', parentPath, childName: child.name, keys: { '': '' } });
      if (edited) {
        this.selectTreeNode(edited, { focus: true });
        this.startInlineEdit(edited);
      }
      return;
    }
    const edited = await this.finishEdit({ op: 'addChild', parentPath, childName: child.name });
    if (edited) this.selectTreeNode(edited, { focus: true });
  }

  /** Creates a list entry with empty key placeholders; keys are filled inline in the config tree. */
  private async openKeyForm(parentPath: string, name: string, keys: readonly string[], _emptyKeys: readonly string[] = []): Promise<void> {
    const values: Record<string, string> = {};
    for (const k of keys) values[k] = '';
    const edited = await this.finishEdit({ op: 'addChild', parentPath, childName: name, keys: values });
    if (!edited) return;
    this.treeTab = 'config';
    this.treeTabPinned = true;
    this.selectTreeNode(edited, { focus: true });
    const pendingLeaf = this.firstPendingLeafUnder(edited);
    if (pendingLeaf) {
      this.selectTreeNode(pendingLeaf, { focus: true });
      this.startInlineEdit(pendingLeaf);
      this.toast(`已创建 ${name}，请在配置树中填写 key`);
    }
  }

  /** Edits a leaf / leaf-list value inline inside its tree row (Enter commit, Esc cancel). */
  private startInlineEdit(path: string): void {
    const node = this.findNode(this.nodes, path);
    if (!node || (node.kind !== 'leaf' && node.kind !== 'leaf-list')) return;
    this.closeMenu();
    this.selectedPath = path;
    this.expandTreePath(path);
    this.showNodeInfo(path);
    this.renderConfigTree();
    this.scrollSelectedIntoView();
    const container = this.root.querySelector<HTMLElement>('#tree');
    if (!container) return;
    const row = [...container.querySelectorAll<HTMLElement>('.tree-row')].find(r => r.dataset.path === path);
    if (!row) return;
    if (row.querySelector('.tree-inline-input')) return;
    row.querySelectorAll('.tree-value, .tree-pending').forEach(el => el.remove());
    const input = document.createElement('input');
    input.className = 'tree-inline-input';
    input.value = node.value ?? '';
    input.placeholder = '输入值 · Enter 确认 · Esc 取消';
    input.spellcheck = false;
    row.appendChild(input);
    row.classList.add('editing');
    input.focus();
    input.select();
    let settled = false;
    const done = async (commit: boolean): Promise<void> => {
      if (settled) return;
      settled = true;
      const value = input.value;
      input.remove();
      if (!commit) {
        this.renderConfigTree();
        this.scrollSelectedIntoView();
        this.focusBackToTree();
        return;
      }
      const edited = await this.finishEdit({ op: 'setValue', path, value });
      if (edited) this.selectTreeNode(edited, { focus: true });
    };
    input.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        void done(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        void done(false);
      }
    });
    input.addEventListener('blur', () => { if (!settled) void done(false); });
  }

  /** First pending leaf value/key inside the given subtree (used to focus generated configs). */
  private firstPendingLeafUnder(path: string): string | undefined {
    let found: string | undefined;
    const walk = (list: readonly UiNode[]): void => {
      for (const node of list) {
        if (found) return;
        if ((node.kind === 'leaf' || node.kind === 'leaf-list') && this.isNodePending(node)
          && (node.path === path || node.path.startsWith(`${path}/`))) {
          found = node.path;
          return;
        }
        walk(node.children);
      }
    };
    walk(this.nodes);
    return found;
  }

  /** Kept for compatibility: value editing now happens inline in the config tree. */
  private openValuePromptForNode(node: UiNode): void {
    this.startInlineEdit(node.path);
  }

  /** Applies one tree/model edit, keeps text and both trees in sync, and reports the edited path. */
  private async finishEdit(edit: TreeEditRequest, dirty = true): Promise<string | undefined> {
    this.errorLocatePath = undefined;
    try {
      const res = await this.worker.request<DecodeResult>('edit', edit);
      if (res.text !== null && res.text !== undefined) this.setText(res.text, true);
      this.applyDecode(res);
      if (res.editedPath) this.selectedPath = res.editedPath;
      if (dirty) this.markDirty(true);
      this.renderAll();
      if (res.editedPath) {
        this.revealPathInText(res.editedPath);
        this.log(`配置已更新：${res.editedPath}`);
      }
      return res.editedPath;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.toast(EditorApp.humanizeEditError(message));
      this.log(`配置编辑失败：${message}`);
      return undefined;
    }
  }

  private static humanizeEditError(message: string): string {
    if (message.startsWith('DUPLICATE_LIST_ENTRY:')) return `列表条目已存在（相同的 key）：${message.slice(21).trim()}`;
    if (message.startsWith('MISSING_KEY:')) return `缺少必填 key：${message.slice(12).trim()}`;
    if (message.startsWith('INVALID_KEY')) return `key 值不合法：${message.replace(/^INVALID_KEY\s*/, '')}`;
    if (message.startsWith('INVALID_VALUE:')) return `值不合法：${message.slice(14).trim()}`;
    if (message.startsWith('NODE_NOT_FOUND:')) return `节点不存在：${message.slice(15).trim()}`;
    if (message.startsWith('ILLEGAL_CHILD:')) return `不是合法的子元素：${message.slice(14).trim()}`;
    if (message.startsWith('NOT_A_LEAF:')) return `该节点不是叶子节点：${message.slice(11).trim()}`;
    return message;
  }

  // ── Visual Tree · model browser ────────────────────────────────────────────

  private async refreshModels(): Promise<void> {
    if (!this.hasSchema || !this.workerReady) {
      this.models = [];
      this.selectedModel = undefined;
      return;
    }
    try {
      const res = await this.worker.request<{ modules: ModelFileSummary[] }>('modelList');
      this.models = res.modules ?? [];
    } catch (err) {
      this.models = [];
      this.log(`读取模型列表失败：${err instanceof Error ? err.message : String(err)}`);
    }
    this.modelRoots.clear();
    this.modelChildCache.clear();
    this.modelExpanded.clear();
    this.modelIndex.clear();
    this.modelLoading.clear();
    if (this.selectedModel && !this.models.some(m => m.key === this.selectedModel!.key)) {
      this.selectedModel = undefined;
      this.selectedModelPath = undefined;
    }
    if (!this.treeTabPinned && this.nodes.length === 0 && this.models.length > 0) {
      this.treeTab = 'models';
    }
    this.renderTree();
  }

  private indexModelNodes(nodes: readonly ModelNodeSummary[]): void {
    for (const node of nodes) {
      this.modelIndex.set(node.queryPath, node);
      if (node.augmentNodes?.length) this.indexModelNodes(node.augmentNodes);
    }
  }

  private findModelNode(queryPath: string): ModelNodeSummary | undefined {
    return this.modelIndex.get(queryPath);
  }

  private async loadModelRoots(model: ModelFileSummary): Promise<void> {
    if (this.modelRoots.has(model.key)) return;
    try {
      const res = await this.worker.request<{ nodes: ModelNodeSummary[] }>('modelRoots', {
        module: model.name, revision: model.revision
      });
      this.modelRoots.set(model.key, res.nodes ?? []);
      this.indexModelNodes(res.nodes ?? []);
    } catch (err) {
      this.modelRoots.set(model.key, []);
      this.log(`加载模型 ${model.key} 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async loadModelChildren(queryPath: string): Promise<void> {
    if (this.modelChildCache.has(queryPath) || this.modelLoading.has(queryPath)) return;
    this.modelLoading.add(queryPath);
    try {
      const res = await this.worker.request<{ nodes: ModelNodeSummary[] }>('modelChildren', { path: queryPath });
      this.modelChildCache.set(queryPath, res.nodes ?? []);
      this.indexModelNodes(res.nodes ?? []);
    } catch (err) {
      this.modelChildCache.set(queryPath, []);
      this.log(`加载子节点 ${queryPath} 失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.modelLoading.delete(queryPath);
    }
    if (this.treeTab === 'models') {
      const container = this.root.querySelector<HTMLElement>('#tree');
      const active = document.activeElement as HTMLElement | null;
      const hadFocus = !active || active === document.body || !!(container && (active === container || container.contains(active)));
      this.renderModels();
      // Re-rendering after an async child load drops DOM focus; return it to the tree.
      if (hadFocus && !this.menu && !this.root.querySelector('.modal-mask')) this.focusBackToTree();
    }
  }

  /** Context-menu expand: expands the chosen node's subtree, loading children on demand. */
  private async expandModelSubtree(node: ModelNodeSummary, maxDepth = 4): Promise<void> {
    let queue: Array<{ node: ModelNodeSummary; depth: number }> = [{ node, depth: 0 }];
    let guard = 0;
    for (let level = 0; level < maxDepth && queue.length && guard++ < 20; level++) {
      const current = queue;
      queue = [];
      await Promise.all(current.map(async ({ node: n, depth }) => {
        this.modelExpanded.add(n.queryPath);
        if (n.kind === 'augment') {
          for (const child of n.augmentNodes ?? []) queue.push({ node: child, depth: depth + 1 });
        } else if (n.hasChildren) {
          await this.loadModelChildren(n.queryPath);
          for (const child of this.modelChildCache.get(n.queryPath) ?? []) queue.push({ node: child, depth: depth + 1 });
        }
      }));
    }
    this.renderModels();
    this.focusBackToTree();
  }

  /** Context-menu collapse: collapses the chosen node and its descendants. */
  private collapseModelSubtree(node: ModelNodeSummary): void {
    const walk = (n: ModelNodeSummary): void => {
      this.modelExpanded.delete(n.queryPath);
      if (n.kind === 'augment') (n.augmentNodes ?? []).forEach(walk);
      else (this.modelChildCache.get(n.queryPath) ?? []).forEach(walk);
    };
    walk(node);
    this.renderModels();
    this.focusBackToTree();
  }

  private async pickModel(key: string): Promise<void> {
    const model = this.models.find(m => m.key === key);
    if (!model) return;
    this.selectedModel = model;
    this.selectedModelPath = undefined;
    this.modelExpanded.clear();
    this.closeMenu();
    this.renderTree();
    await this.loadModelRoots(model);
    if (this.selectedModel?.key !== key) return;
    this.renderTree();
    const roots = this.modelRoots.get(model.key) ?? [];
    if (!roots.length) this.toast('该模型未定义数据节点（可能仅包含 typedef / grouping / identity 定义）');
    this.focusModelBrowser();
  }

  private renderModels(): void {
    const container = this.root.querySelector<HTMLElement>('#tree')!;
    const bar = this.root.querySelector<HTMLElement>('#model-bar')!;
    const stats = this.root.querySelector<HTMLElement>('#tree-stats');
    const prevTop = container.scrollTop;
    if (!this.hasSchema) {
      bar.innerHTML = '';
      container.innerHTML = `<div class="model-empty">
        <strong>尚无可用模型</strong>
        <div class="dim">${escapeHtml(this.schemaError ?? '请在全局 / 工作区 / 设备中导入 YANG 模型并等待编译完成')}</div>
        <div class="model-empty-actions">
          <button id="btn-empty-import" class="link-btn">导入本地 YANG</button>
          <button id="btn-empty-download" class="link-btn">下载设备YANG</button>
          <button id="btn-empty-retry" class="link-btn">重试编译</button>
          <button id="btn-empty-logs" class="link-btn">查看日志</button>
        </div>
      </div>`;
      container.querySelector('#btn-empty-import')?.addEventListener('click', () => void this.importModel());
      container.querySelector('#btn-empty-download')?.addEventListener('click', () => void this.openCapabilitiesPage());
      container.querySelector('#btn-empty-retry')?.addEventListener('click', () => void this.retrySchema());
      container.querySelector('#btn-empty-logs')?.addEventListener('click', () => void this.openLogs());
      if (stats) stats.textContent = '0 models';
      return;
    }
    if (!this.models.length) {
      bar.innerHTML = '';
      container.innerHTML = '<div class="dim" style="padding:8px">未读取到模型文件，请在全局 / 工作区 / 设备中导入本地 YANG 模型</div>';
      if (stats) stats.textContent = '0 models';
      return;
    }
    const model = this.selectedModel;
    if (!model) {
      const search = this.modelSearch;
      bar.innerHTML = `<input id="model-search" placeholder="搜索模型文件（名称 / 修订 / 作用域）..." value="${escapeHtml(search)}" />
        <span class="dim" id="model-match-count">${this.models.length} / ${this.models.length}</span>
        <span class="spacer"></span>
        <span class="model-import-shortcuts">
          <button id="btn-model-import" class="link-btn" title="导入本地 YANG 模型（全局 / 工作区 / 设备）">导入本地 YANG</button>
          <button id="btn-model-download" class="link-btn" title="打开设备 Capabilities 页面下载 YANG 模块">下载设备 YANG</button>
        </span>`;
      bar.querySelector('#btn-model-import')?.addEventListener('click', () => void this.importModel());
      bar.querySelector('#btn-model-download')?.addEventListener('click', () => void this.openCapabilitiesPage());
      const input = bar.querySelector<HTMLInputElement>('#model-search')!;
      const q0 = search.trim().toLowerCase();
      const scopeText = (m: ModelFileSummary): string =>
        m.override ? '设备 override 覆盖' : m.scope === 'device' ? '设备'
          : m.scope === 'workspace' ? '工作区' : m.scope === 'global' ? '全局' : '自动来源';
      const scopeClass = (m: ModelFileSummary): string =>
        m.override ? 'device override' : m.scope ?? 'auto';
      const list = this.models.filter(m => !q0 || m.key.toLowerCase().includes(q0) || m.name.toLowerCase().includes(q0)
        || scopeText(m).toLowerCase().includes(q0));
      container.innerHTML = list.map(m => `<div class="model-row" data-mkey="${escapeHtml(m.key)}" data-search="${escapeHtml(`${m.key} ${m.name} ${m.revision ?? ''} ${scopeText(m)}`.toLowerCase())}" tabindex="0">
          <span class="tree-name">${escapeHtml(m.name)}</span>${m.revision ? `<span class="tree-key">@${escapeHtml(m.revision)}</span>` : ''}
          <span class="spacer"></span>
          <span class="model-scope ${escapeHtml(scopeClass(m))}">${escapeHtml(scopeText(m))}</span>
          <span class="tree-type">${escapeHtml(m.format ?? 'yang')}</span>
          <span class="badge">${m.implemented ? `${m.nodeCount} 节点` : '仅定义'}</span>
        </div>`).join('') || '<div class="dim" style="padding:8px">没有匹配的模型文件</div>';
      input.addEventListener('input', () => {
        this.modelSearch = input.value;
        const q = input.value.trim().toLowerCase();
        let shown = 0;
        container.querySelectorAll<HTMLElement>('.model-row').forEach(row => {
          const hit = !q || (row.dataset.search ?? '').includes(q);
          row.hidden = !hit;
          if (hit) shown++;
        });
        const match = bar.querySelector('#model-match-count');
        if (match) match.textContent = `${shown} / ${this.models.length}`;
      });
      container.querySelectorAll<HTMLElement>('.model-row').forEach(row => {
        row.addEventListener('click', () => void this.pickModel(row.dataset.mkey!));
        row.addEventListener('keydown', e => {
          if (e.key === 'Enter') { e.preventDefault(); void this.pickModel(row.dataset.mkey!); }
          else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            const all = [...container.querySelectorAll<HTMLElement>('.model-row')];
            const i = all.indexOf(row);
            const next = all[Math.max(0, Math.min(all.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
            next?.focus({ preventScroll: true });
            next?.scrollIntoView({ block: 'nearest' });
          }
        });
      });
      if (stats) {
        const implemented = this.models.filter(m => m.implemented).length;
        const count = (s: string): number => this.models.filter(m => (m.override ? 'override' : m.scope ?? 'auto') === s).length;
        const breakdown = [
          `全局 ${count('global')}`, `工作区 ${count('workspace')}`,
          `设备 ${count('device') + count('override')}`, `自动 ${count('auto')}`
        ].join(' · ');
        stats.textContent = `${this.models.length} 个可用模型（${breakdown}） · ${implemented} 个定义数据节点 · 先选择模型文件，再选择节点` +
          (count('auto') > 0 ? ' · 自动来源 = 设备 hello / yang-library 通告后经 get-schema 拉取并缓存' : '');
      }
      container.scrollTop = prevTop;
      return;
    }

    bar.innerHTML = `<button id="btn-model-back" class="link-btn" title="返回全部模型文件">← 全部模型</button>
      <span class="model-current" title="${escapeHtml(model.key)}">${escapeHtml(model.key)}</span>
      <span class="spacer"></span>
      <span class="dim">${model.implemented ? `${model.nodeCount} 个顶层节点` : '仅定义（无数据节点）'}</span>
      <span class="model-import-shortcuts">
        <button id="btn-model-import" class="link-btn" title="导入本地 YANG 模型">导入本地 YANG</button>
        <button id="btn-model-download" class="link-btn" title="打开设备 Capabilities 页面下载 YANG 模块">下载设备 YANG</button>
      </span>`;
    bar.querySelector('#btn-model-import')?.addEventListener('click', () => void this.importModel());
    bar.querySelector('#btn-model-download')?.addEventListener('click', () => void this.openCapabilitiesPage());
    bar.querySelector('#btn-model-back')?.addEventListener('click', () => {
      this.selectedModel = undefined;
      this.selectedModelPath = undefined;
      this.modelExpanded.clear();
      this.renderTree();
      this.focusModelBrowser();
    });

    if (!this.modelRoots.has(model.key)) {
      container.innerHTML = '<div class="dim" style="padding:8px">正在加载模型节点…</div>';
      void this.loadModelRoots(model).then(() => {
        if (this.selectedModel?.key === model.key) this.renderTree();
      });
      if (stats) stats.textContent = `${model.key} · 加载中`;
      return;
    }
    const roots = this.modelRoots.get(model.key) ?? [];
    const rows: string[] = [];
    const walk = (node: ModelNodeSummary, depth: number): void => {
      const isAug = node.kind === 'augment';
      const augKids = isAug ? (node.augmentNodes ?? []) : [];
      const cachedKids = this.modelChildCache.get(node.queryPath);
      const hasChildren = isAug ? augKids.length > 0 : node.hasChildren || (cachedKids?.length ?? 0) > 0;
      const expanded = hasChildren && this.modelExpanded.has(node.queryPath);
      const twist = !hasChildren ? ' ' : expanded ? '▾' : '▸';
      const keys = node.keys?.length ? ` <span class="tree-key">[${node.keys.map(k => escapeHtml(k)).join(', ')}]</span>` : '';
      const modTag = node.module !== model.name && !isAug ? `<span class="model-module">${escapeHtml(node.module)}</span>` : '';
      rows.push(`<div class="tree-row model-node${this.selectedModelPath === node.queryPath ? ' selected' : ''}" data-mpath="${escapeHtml(node.queryPath)}" style="padding-left:6px" tabindex="0" role="treeitem" aria-selected="${this.selectedModelPath === node.queryPath}">
        ${this.indentGuides(depth)}<span class="tree-twist${hasChildren ? ' expandable' : ''}" data-mtwist="${escapeHtml(node.queryPath)}">${twist}</span>
        <span class="tree-name">${escapeHtml(node.name)}</span>${node.mandatory ? '<span class="tree-mandatory">*</span>' : ''}${keys}
        <span class="tree-type">${escapeHtml(isAug ? 'augment' : node.kind)}${node.typeText ? ` · ${escapeHtml(node.typeText)}` : ''}</span>
        ${!node.config ? '<span class="tree-tag">state</span>' : ''}${modTag}
        <span class="model-row-actions">
        ${node.config && (isAug || ['container', 'list', 'leaf', 'leaf-list'].includes(node.kind))
          ? '<button class="link-btn model-gen-btn" data-gen="1" title="在此节点直接生成配置">＋ 生成配置</button>' : ''}
        ${!isAug ? '<button class="link-btn model-gen-btn" data-query="1" title="生成并查询该节点（get · subtree filter）">⌕ 查询</button>' : ''}
        ${this.findConfigInstances(node.configPath).length
          ? '<button class="link-btn model-gen-btn" data-locate="1" title="在配置树中定位该节点">定位</button>' : ''}
        </span>
      </div>`);
      if (!expanded) return;
      if (isAug) {
        augKids.forEach(k => walk(k, depth + 1));
      } else if (cachedKids) {
        cachedKids.forEach(k => walk(k, depth + 1));
      } else if (!this.modelLoading.has(node.queryPath)) {
        void this.loadModelChildren(node.queryPath);
      }
    };
    roots.forEach(r => walk(r, 0));
    container.innerHTML = rows.join('') || `<div class="model-empty">
        <strong>${escapeHtml(model.key)} · 仅定义（无数据节点）</strong>
        <div class="dim">该模型未定义可直接生成配置的数据节点，可能仅包含 typedef / grouping / identity / feature 定义，或仅作为依赖被其他模块 import。</div>
        <div class="dim">${model.scope === 'auto'
          ? '来源：自动来源 —— 设备 hello / &lt;yang-library&gt; 通告的模块，经 NETCONF &lt;get-schema&gt;（ietf-netconf-monitoring）拉取并缓存在本地。'
          : `来源：${model.override ? '设备覆盖' : model.scope === 'device' ? '设备' : model.scope === 'workspace' ? '工作区' : model.scope === 'global' ? '全局' : '自动来源'} · ${escapeHtml(model.source ?? '已导入模型')}`}</div>
        <div class="model-empty-actions">
          <button id="btn-nodef-import" class="link-btn">导入本地 YANG</button>
          <button id="btn-nodef-download" class="link-btn">下载设备 YANG</button>
          <button id="btn-nodef-back" class="link-btn">返回全部模型</button>
        </div>
      </div>`;
    container.querySelector('#btn-nodef-import')?.addEventListener('click', () => void this.importModel());
    container.querySelector('#btn-nodef-download')?.addEventListener('click', () => void this.openCapabilitiesPage());
    container.querySelector('#btn-nodef-back')?.addEventListener('click', () => {
      this.selectedModel = undefined;
      this.selectedModelPath = undefined;
      this.renderTree();
      this.focusModelBrowser();
    });
    if (stats) stats.textContent = `${model.key} · ${roots.length} 个顶层节点`;
    container.querySelectorAll<HTMLElement>('.model-node').forEach(row => {
      const qp = row.dataset.mpath!;
      const toggleExpand = (): void => {
        const node = this.findModelNode(qp);
        if (!node) return;
        const hasChildren = node.kind === 'augment'
          ? (node.augmentNodes?.length ?? 0) > 0
          : node.hasChildren || (this.modelChildCache.get(qp)?.length ?? 0) > 0;
        if (!hasChildren) return;
        if (this.modelExpanded.has(qp)) this.modelExpanded.delete(qp);
        else this.modelExpanded.add(qp);
        this.renderModels();
        this.root.querySelector<HTMLElement>('.model-node.selected')?.focus({ preventScroll: true });
      };
      const selectRow = (): ModelNodeSummary | undefined => {
        const node = this.findModelNode(qp);
        if (!node) return undefined;
        this.selectedModelPath = qp;
        this.showModelNodeInfo(node);
        container.querySelectorAll<HTMLElement>('.model-node').forEach(r => r.classList.toggle('selected', r.dataset.mpath === qp));
        return node;
      };
      row.addEventListener('click', e => {
        const node = selectRow();
        if (!node) return;
        const action = (e.target as HTMLElement).closest<HTMLElement>('[data-gen], [data-query], [data-locate]');
        if (action) {
          e.stopPropagation();
          if (action.dataset.gen) void this.addModelNode(node);
          else if (action.dataset.query) void this.openQueryDialog(node);
          else if (action.dataset.locate) this.locateModelInConfig(node);
          return;
        }
        if ((e.target as HTMLElement).dataset.mtwist) {
          toggleExpand();
          return;
        }
        toggleExpand();
      });
      row.addEventListener('contextmenu', e => {
        e.preventDefault();
        const node = selectRow();
        if (node) this.openModelMenu(e.clientX, e.clientY, node);
      });
      row.addEventListener('keydown', e => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          const all = [...container.querySelectorAll<HTMLElement>('.model-node')];
          const i = all.indexOf(row);
          const next = all[Math.max(0, Math.min(all.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
          if (!next) return;
          next.focus({ preventScroll: true });
          this.ensureTreeRowVisible(next);
          const nextNode = this.findModelNode(next.dataset.mpath!);
          if (nextNode) {
            this.selectedModelPath = nextNode.queryPath;
            this.showModelNodeInfo(nextNode);
            all.forEach(r => r.classList.toggle('selected', r === next));
          }
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          const node = selectRow();
          if (!node) return;
          const hasChildren = node.kind === 'augment'
            ? (node.augmentNodes?.length ?? 0) > 0
            : node.hasChildren || (this.modelChildCache.get(qp)?.length ?? 0) > 0;
          if (!hasChildren) return;
          if (!this.modelExpanded.has(qp)) {
            this.modelExpanded.add(qp);
            if (node.kind !== 'augment' && !this.modelChildCache.has(qp)) void this.loadModelChildren(qp);
            else this.renderModels();
            this.root.querySelector<HTMLElement>('.model-node.selected')?.focus({ preventScroll: true });
            this.scrollSelectedIntoView();
            return;
          }
          const all = [...container.querySelectorAll<HTMLElement>('.model-node')];
          const idx = all.findIndex(r => r.dataset.mpath === qp);
          const child = all[idx + 1];
          if (child && (child.dataset.mpath ?? '').startsWith(`${qp}/`)) {
            child.focus({ preventScroll: true });
            this.ensureTreeRowVisible(child);
            const childNode = this.findModelNode(child.dataset.mpath!);
            if (childNode) {
              this.selectedModelPath = childNode.queryPath;
              this.showModelNodeInfo(childNode);
              all.forEach(r => r.classList.toggle('selected', r === child));
            }
          }
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          const node = selectRow();
          if (!node) return;
          const hasChildren = node.kind === 'augment'
            ? (node.augmentNodes?.length ?? 0) > 0
            : node.hasChildren || (this.modelChildCache.get(qp)?.length ?? 0) > 0;
          if (hasChildren && this.modelExpanded.has(qp)) {
            this.modelExpanded.delete(qp);
            this.renderModels();
            this.root.querySelector<HTMLElement>('.model-node.selected')?.focus({ preventScroll: true });
            this.scrollSelectedIntoView();
            return;
          }
          const all = [...container.querySelectorAll<HTMLElement>('.model-node')];
          let parent: HTMLElement | undefined;
          for (const r of all) {
            const p = r.dataset.mpath ?? '';
            if (p !== qp && `${qp}/`.startsWith(`${p}/`)
              && (!parent || p.length > (parent.dataset.mpath ?? '').length)) parent = r;
          }
          if (parent) {
            parent.focus({ preventScroll: true });
            this.ensureTreeRowVisible(parent);
            const parentNode = this.findModelNode(parent.dataset.mpath!);
            if (parentNode) {
              this.selectedModelPath = parentNode.queryPath;
              this.showModelNodeInfo(parentNode);
              all.forEach(r => r.classList.toggle('selected', r === parent));
            }
          }
        } else if (e.key === 'Enter') {
          e.preventDefault();
          const node = selectRow();
          if (node) this.openModelMenuAtRow(node);
        } else if (e.key === ' ') {
          e.preventDefault();
          const node = selectRow();
          if (!node) return;
          if (this.modelExpanded.has(qp)) this.modelExpanded.delete(qp);
          else this.modelExpanded.add(qp);
          this.renderModels();
          this.root.querySelector<HTMLElement>('.model-node.selected')?.focus({ preventScroll: true });
          this.scrollSelectedIntoView();
        }
      });
    });
    container.scrollTop = prevTop;
  }

  private showModelNodeInfo(node: ModelNodeSummary): void {
    const target = this.root.querySelector<HTMLElement>('#node-info')!;
    const isAug = node.kind === 'augment';
    target.innerHTML = `<div><strong>${escapeHtml(node.name)}</strong> <span class="dim">${escapeHtml(isAug ? 'augment' : node.kind)}</span> <span class="dim">${escapeHtml(node.module)}</span></div>
      ${node.typeText ? `<div>type: ${escapeHtml(node.typeText)}</div>` : ''}
      ${node.keys?.length ? `<div>keys: ${escapeHtml(node.keys.join(', '))}</div>` : ''}
      <div>${node.mandatory ? 'mandatory: true · ' : ''}${node.config ? 'config: true' : 'config: false（state，不可写入）'}</div>
      ${node.description ? `<div class="dim">${escapeHtml(node.description)}</div>` : ''}
      <div class="mono dim xpath-row">${escapeHtml(node.queryPath)}<button id="ni-copy" class="link-btn" title="复制 XPath">⧉ 复制</button></div>`;
    target.querySelector('#ni-copy')?.addEventListener('click', () => void this.copyText(node.queryPath));
  }

  private openModelPropsModal(node: ModelNodeSummary): void {
    const instances = this.findConfigInstances(node.configPath);
    const canAdd = node.config && ['container', 'list', 'leaf', 'leaf-list'].includes(node.kind);
    const isAug = node.kind === 'augment';
    const rows: Array<[string, string]> = [
      ['节点名', `<strong>${escapeHtml(node.name)}</strong>`],
      ['模块', `<span class="mono">${escapeHtml(node.module)}</span>`],
      ['节点类型', escapeHtml(isAug ? 'augment' : node.kind)],
      ['YANG 类型', node.typeText ? `<span class="mono">${escapeHtml(node.typeText)}</span>` : ''],
      ['必填', node.mandatory ? '是 (mandatory)' : '否'],
      ['可配置', node.config ? '是 (config true)' : '否（config false / state，不可写入）'],
      ['list keys', node.keys?.length ? `<span class="mono">${escapeHtml(node.keys.join(', '))}</span>` : ''],
      ['查询路径', `<span class="mono">${escapeHtml(node.queryPath)}</span>`],
      ['配置路径', `<span class="mono">${escapeHtml(node.configPath)}</span>`],
      ['当前配置实例', instances.length ? `${instances.length} 个` : '无'],
      ['说明', node.description ? escapeHtml(node.description) : '']
    ];
    this.openModal(`节点属性 · ${node.name}`, EditorApp.propTable(rows) + `
      <div class="actions">
        ${instances.length ? '<button id="mp-locate" class="link-btn">在配置树中定位</button>' : ''}
        ${canAdd ? '<button id="mp-add">生成配置（至当前节点）</button>' : ''}
        <button id="mp-close" class="primary">关闭</button>
      </div>`, modal => {
      modal.querySelector('#mp-locate')?.addEventListener('click', () => { this.closeModal(); this.locateModelInConfig(node); });
      modal.querySelector('#mp-add')?.addEventListener('click', () => { this.closeModal(); void this.addModelNode(node); });
      modal.querySelector('#mp-close')?.addEventListener('click', () => this.closeModal());
    }, true, true);
  }

  /** Normalizes a UI/schema path for matching: drops list predicates and module prefixes. */
  private static basePath(path: string): string {
    return path
      .replace(/\[[^\]]*\]/g, '')
      .split('/')
      .map(seg => {
        const idx = seg.indexOf(':');
        return idx >= 0 ? seg.slice(idx + 1) : seg;
      })
      .join('/');
  }

  private findConfigInstances(configPath: string): UiNode[] {
    const out: UiNode[] = [];
    const walk = (nodes: readonly UiNode[]): void => {
      for (const node of nodes) {
        if (EditorApp.basePath(node.path) === configPath) out.push(node);
        walk(node.children);
      }
    };
    walk(this.nodes);
    return out;
  }

  /** Empty key leaf paths of a generated/reused list instance, so key values are edited first. */
  private missingKeyLeafPaths(listPath: string): string[] {
    const node = this.findNode(this.nodes, listPath);
    if (!node || node.kind !== 'list' || !node.keys) return [];
    return Object.entries(node.keys)
      .filter(([, value]) => value === '')
      .map(([key]) => `${listPath}/${key}`);
  }

  private locateModelInConfig(node: ModelNodeSummary): void {
    const matches = this.findConfigInstances(node.configPath);
    if (!matches.length) return this.toast(`当前配置中没有 ${node.configPath}`);
    this.locateNode(matches[0]!.path);
    this.toast(`已定位到配置节点 ${matches[0]!.path}`);
  }

  private openModelMenu(x: number, y: number, node: ModelNodeSummary): void {
    const canAdd = node.config && (['container', 'list', 'leaf', 'leaf-list'].includes(node.kind) || node.kind === 'augment');
    const canQuery = node.kind !== 'augment' || !!node.queryPath;
    const instances = this.findConfigInstances(node.configPath);
    const hasChildren = node.kind === 'augment'
      ? (node.augmentNodes?.length ?? 0) > 0
      : node.hasChildren || (this.modelChildCache.get(node.queryPath)?.length ?? 0) > 0;
    const items: UiMenuItem[] = [
      { id: 'add', label: '生成配置（至当前节点）', disabled: !canAdd, run: () => void this.addModelNode(node) },
      { id: 'query', label: '生成查询（get · subtree filter）', disabled: !canQuery, run: () => void this.openQueryDialog(node) },
      { id: 'expand', label: '展开', disabled: !hasChildren, separatorBefore: true, run: () => void this.expandModelSubtree(node) },
      { id: 'collapse', label: '折叠', disabled: !hasChildren, run: () => this.collapseModelSubtree(node) },
      { id: 'locate', label: '在配置树中定位', disabled: !instances.length, separatorBefore: true, run: () => this.locateModelInConfig(node) },
      { id: 'props', label: '节点属性…', separatorBefore: true, run: () => this.openModelPropsModal(node) }
    ];
    this.openUiMenu(items, { x, y, defaultId: canAdd ? 'add' : 'expand' });
  }

  private openModelMenuAtRow(node: ModelNodeSummary): void {
    const row = this.root.querySelector<HTMLElement>(`#tree .model-node.selected`);
    const rect = row?.getBoundingClientRect();
    this.openModelMenu(rect ? rect.left + 32 : 60, rect ? rect.bottom : 80, node);
  }

  /**
   * Generates config from any model node without dialogs: missing containers and
   * list instances are created with empty key/value placeholders, then the first
   * pending leaf/key is selected and opened for inline editing in the config tree.
   */
  private async addModelNode(node: ModelNodeSummary): Promise<void> {
    if (!this.hasSchema || !this.workerReady) return this.toast('YANG 引擎未就绪，无法解析模型节点');
    if (!node.config) return this.toast('该节点为 state 数据（config false），不能写入配置');
    if (!['container', 'list', 'leaf', 'leaf-list', 'augment'].includes(node.kind)) return this.toast(`暂不支持添加 ${node.kind} 节点`);
    if (node.kind === 'augment') {
      const child = node.augmentNodes?.find(c => c.config && ['container', 'list', 'leaf', 'leaf-list'].includes(c.kind));
      if (child) return this.addModelNode(child);
      return this.toast(`augment ${node.name} 下没有可生成的配置节点`);
    }
    this.closeMenu();
    let chain: ModelNodeSummary[];
    try {
      // An augment root is a synthetic node representing the augment target; generate that target.
      const res = await this.worker.request<{ nodes: ModelNodeSummary[] }>('modelPath', { path: node.queryPath });
      chain = res.nodes ?? [];
    } catch (err) {
      return this.toast(`解析模型路径失败：${err instanceof Error ? err.message : String(err)}`);
    }
    if (!chain.length) return this.toast(`无法解析模型路径 ${node.queryPath}`);
    this.log(`模型生成配置：从 ${node.queryPath} 开始（${chain.length} 级路径）`);
    for (const item of chain) {
      if (!item.config) return this.toast(`节点 ${item.configPath} 为 state 数据，不能写入配置`);
      if (!['container', 'list', 'leaf', 'leaf-list'].includes(item.kind)) {
        return this.toast(`不支持的节点类型：${item.kind}`);
      }
    }

    // Switch to the config tree first so every generated node is visible as it appears.
    this.treeTab = 'config';
    this.treeTabPinned = true;
    this.renderTree();
    let cursorParent = '/';
    let lastPath = '/';
    let touched = false;
    const pendingKeys: string[] = [];
    for (let i = 0; i < chain.length; i++) {
      const item = chain[i]!;
      const isTarget = i === chain.length - 1;
      const existing = this.findConfigInstances(item.configPath)
        .filter(n => cursorParent === '/' || n.path.startsWith(`${cursorParent}/`));
      if (item.kind === 'container') {
        if (existing.length) {
          cursorParent = existing[0]!.path;
          lastPath = cursorParent;
          continue;
        }
        const path = await this.finishEdit({ op: 'addChild', parentPath: cursorParent, childName: item.name }, false);
        if (!path) return this.abortAddModel(node, touched);
        cursorParent = path;
        lastPath = path;
        touched = true;
        continue;
      }
      if (item.kind === 'list') {
        if (!isTarget && existing.length) {
          cursorParent = existing[0]!.path;
          lastPath = cursorParent;
          pendingKeys.push(...this.missingKeyLeafPaths(cursorParent));
          continue;
        }
        const keys: Record<string, string> = {};
        for (const key of item.keys ?? []) keys[key] = '';
        const path = await this.finishEdit({ op: 'addChild', parentPath: cursorParent, childName: item.name, keys }, false);
        if (!path) return this.abortAddModel(node, touched);
        cursorParent = path;
        lastPath = path;
        pendingKeys.push(...this.missingKeyLeafPaths(path));
        touched = true;
        continue;
      }
      if (item.kind === 'leaf' && existing.length) {
        // Never overwrite an existing leaf; keep its value and just locate it.
        lastPath = existing[0]!.path;
        continue;
      }
      if (item.kind === 'leaf-list' && existing.some(n => this.isNodePending(n))) {
        // Reuse an existing empty placeholder rather than stacking duplicates.
        lastPath = existing.find(n => this.isNodePending(n))!.path;
        continue;
      }
      const path = await this.finishEdit({ op: 'addChild', parentPath: cursorParent, childName: item.name, keys: { '': '' } }, false);
      if (!path) return this.abortAddModel(node, touched);
      lastPath = path;
      touched = true;
    }
    if (touched) this.markDirty(true);
    this.renderAll();
    if (lastPath !== '/') {
      this.expandTreePath(lastPath);
      this.selectTreeNode(lastPath, { focus: true });
      const pendingKey = pendingKeys.find(p => {
        const n = this.findNode(this.nodes, p);
        return !!n && this.isNodePending(n);
      });
      const pendingPath = pendingKey ?? this.firstPendingLeafUnder(lastPath);
      const pending = this.collectPendingPaths().length;
      if (pendingPath) {
        this.selectTreeNode(pendingPath, { focus: true });
        this.startInlineEdit(pendingPath);
        this.toast(pendingKey
          ? `已生成配置：${node.name} · 已自动补齐 key 节点，请先填写（共 ${pending} 处待填值）`
          : `已生成配置：${node.name}${pending ? ` · 共 ${pending} 处待填值，在配置树上填写` : ''}`);
        this.log(`模型生成配置：${lastPath} 已定位待填值 ${pendingPath}`);
      } else if (touched) {
        this.toast(`已生成配置：${node.name}`);
        this.log(`模型生成配置完成：${lastPath}`);
      } else {
        // Existing target leaf: open its inline editor so the user can edit it directly.
        const target = chain[chain.length - 1];
        if (target && (target.kind === 'leaf' || target.kind === 'leaf-list')) {
          this.startInlineEdit(lastPath);
          this.toast(`${node.name} 已在配置中，已定位并进入编辑`);
        } else {
          this.toast(`${node.name} 已在配置中，已定位到 ${lastPath}`);
        }
        this.log(`模型生成配置：节点已存在，定位到 ${lastPath}`);
      }
    }
  }

  /** Model browser "生成查询": preview/edit a generated <get> subtree filter, then run it on the device. */
  private async openQueryDialog(node: ModelNodeSummary): Promise<void> {
    this.closeMenu();
    if (!this.hasSchema || !this.workerReady) return this.toast('YANG 引擎未就绪，无法生成查询');
    let query: { xml: string; path: string };
    try {
      query = await this.worker.request<{ xml: string; path: string }>('queryXml', { path: node.queryPath });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return this.toast(`生成查询失败：${message}`);
    }
    const connectedNote = this.connected
      ? '执行后会通过 NETCONF <get> 查询设备，并在 Response View 展示响应；当前配置草稿不会改变。'
      : '当前设备未连接，仍可复制生成的查询语句；连接设备后可执行查询。';
    this.openModal(`生成查询 · ${node.name}`, `
      <div class="dialog-desc dim">目标节点 <strong>${escapeHtml(node.name)}</strong> <span class="mono">${escapeHtml(query.path)}</span></div>
      <div class="dialog-desc dim">${escapeHtml(connectedNote)}</div>
      <textarea id="query-xml" class="query-xml" spellcheck="false" rows="13">${escapeHtml(query.xml)}</textarea>
      <div class="dialog-hint dim">可直接编辑查询 XML · Ctrl+Enter 执行 · Esc 取消</div>
      <div class="actions">
        <button type="button" id="query-cancel">取消</button>
        <button type="button" id="query-copy" class="link-btn">复制</button>
        <button type="button" id="query-run" class="primary" ${this.connected ? '' : 'disabled'}>执行查询</button>
      </div>`, modal => {
      const ta = modal.querySelector<HTMLTextAreaElement>('#query-xml')!;
      ta.focus({ preventScroll: true });
      ta.setSelectionRange(0, 0);
      modal.querySelector('#query-cancel')?.addEventListener('click', () => this.closeModal());
      modal.querySelector('#query-copy')?.addEventListener('click', () => {
        void navigator.clipboard?.writeText(ta.value);
        this.toast('已复制查询语句');
      });
      ta.addEventListener('keydown', e => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          void this.runQuery(ta.value, node, modal);
        }
      });
      modal.querySelector('#query-run')?.addEventListener('click', () => void this.runQuery(ta.value, node, modal));
    }, true, true, () => this.focusBackToTree());
  }

  private async runQuery(xml: string, node: ModelNodeSummary, modal: HTMLElement): Promise<void> {
    const text = xml.trim();
    if (!text) return this.toast('查询语句为空');
    const runBtn = modal.querySelector<HTMLButtonElement>('#query-run');
    if (runBtn) {
      if (runBtn.disabled) return;
      runBtn.disabled = true;
      runBtn.textContent = '查询中…';
    }
    const res = await hostRequest<{
      entry?: HistoryEntry; failed?: boolean; error?: string;
    }>('runQuery', {
      sessionKey: this.init.sessionKey, path: node.queryPath, xml: text
    }, this.identity(), 90000);
    if (!res.ok) {
      if (runBtn) {
        runBtn.disabled = false;
        runBtn.textContent = '执行查询';
      }
      const raw = res.error?.message ?? '查询失败';
      const message = /DEVICE_NOT_CONNECTED/.test(raw)
        ? '设备未连接，请先连接设备后再查询'
        : /QUERY_UNSUPPORTED/.test(raw) ? '当前传输不支持通用查询' : raw;
      if (/DEVICE_NOT_CONNECTED/.test(raw)) {
        this.connected = false;
        this.renderStatus();
        this.closeModal();
      }
      this.log(`查询失败：${raw}`);
      this.toast(message);
      return;
    }
    const data = res.data;
    this.closeModal();
    if (data?.failed) {
      this.log(`查询返回 rpc-error：${data.error ?? '未知错误'}`);
      this.toast(`查询失败：${data.error ?? 'rpc-error'}`);
    } else {
      const ms = data?.entry?.durationMs ?? 0;
      this.log(`查询 ${node.queryPath} 成功 · ${ms}ms · 已在 Response 页签格式化显示`);
      this.toast(`查询成功（${ms}ms），响应已在 Response 页签格式化显示`);
    }
    void hostRequest('focusPanel', { tab: 'response' }, this.identity());
  }

  private abortAddModel(node: ModelNodeSummary, touched: boolean): void {
    if (!touched) return;
    this.markDirty(true);
    this.renderAll();
    this.log(`模型生成配置中断：${node.name}（已创建的部分节点保留在草稿中）`);
    this.toast(`生成 ${node.name} 中断，已创建的部分节点保留在配置中，可手动移除`);
    const visible = this.visibleConfigNodes();
    if (visible.length) this.focusTreeAt(visible[visible.length - 1]!.path);
  }

  /** Detailed views live in the VS Code bottom panel; keep only compact counters here. */
  private renderDrawer(): void {
    const p = this.root.querySelector('#problems-count');
    const c = this.root.querySelector('#changes-count');
    if (p) p.textContent = String(this.issues.length);
    if (c) c.textContent = this.changeSummary();
  }

  private async openCommitModal(): Promise<void> {
    // A pasted NETCONF RPC / edit-config fragment is sent verbatim via the same 下发 button.
    const rawText = this.text();
    const selectedIndexes = [...this.selected];
    const commitErrors = this.issues.filter(i => i.severity === 'error');
    const pending = this.collectPendingPaths();
    const force = !this.hasSchema
      || (!selectedIndexes.length && rawText.trim().length > 0)
      || ((commitErrors.length > 0 || pending.length > 0) && EditorApp.isXmlDocument(rawText))
      || pending.length > 0;
    let commitText: string;
    if (force) {
      commitText = rawText;
    } else {
      const res = await this.worker.request<{ text: string }>('buildCommitText', {
        selectedIndexes, format: this.format
      });
      commitText = res.text;
    }
    const notices: string[] = [];
    if (!commitText.trim()) notices.push('当前下发内容为空：请先在文本 XML 中粘贴 NETCONF 报文，或在配置树中生成/勾选变更后再下发。');
    else if (force) notices.push('将直接发送文本 XML 中的 NETCONF 报文，跳过 YANG 校验与待填值检查；自动适配 &lt;?xml?&gt;、&lt;rpc&gt;、&lt;edit-config&gt; 及纯配置片段（报文头层级不固定）。');
    if (commitErrors.length) notices.push(`当前文本存在 ${commitErrors.length} 个校验问题：${escapeHtml((commitErrors[0]?.message ?? '').slice(0, 180))}${commitErrors.length > 1 ? ' …' : ''}。仍将按原文下发，请确认设备侧能否接受。`);
    if (pending.length) notices.push(`还有 ${pending.length} 处待填值（如 ${escapeHtml(pending.slice(0, 3).join('、'))}${pending.length > 3 ? ' …' : ''}）。仍将按原文下发，请确认设备侧能否接受。`);
    if (!selectedIndexes.length && !force && commitText.trim()) notices.push('未勾选任何变更项，请确认下发内容。');
    const target = this.datastore;
    const highRisk = !force && (this.changes.some((c, i) => selectedIndexes.includes(i) && c.operation === 'delete') || target === 'startup');
    const adv = (id: string) => this.root.querySelector<HTMLInputElement | HTMLSelectElement>(`#${id}`);
    const chk = (id: string) => this.root.querySelector<HTMLInputElement>(`#${id}`);
    const opt = (id: string, value: string) => Array.from(adv(id)?.querySelectorAll('option') ?? [])
      .forEach(o => o.toggleAttribute('selected', o.value === value));
    const defOp = adv('adv-default')?.value ?? 'merge';
    const testOp = adv('adv-test')?.value ?? 'test-then-set';
    const errOp = adv('adv-error')?.value ?? 'stop-on-error';
    const lock = chk('adv-lock')?.checked ?? true;
    const confirmed = chk('adv-confirmed')?.checked ?? false;
    const timeout = adv('adv-timeout')?.value ?? '600';
    opt('opt-default', defOp); opt('opt-test', testOp); opt('opt-error', errOp);
    const displayCommit = this.format === 'xml' ? formatXml(commitText) : (() => {
      try { return JSON.stringify(JSON.parse(commitText), null, 2); } catch { return commitText; }
    })();
    this.openModal(force ? '确认下发（原始 XML 报文）' : '确认下发', `
      <h3>即将下发到 ${escapeHtml(this.init.sessionKey ?? '')} · ${escapeHtml(target)}</h3>
      ${notices.map(n => `<div class="commit-notice">${n}</div>`).join('')}
      ${!force ? `<div>变更项：+${selectedIndexes.filter(i => this.changes[i]?.operation === 'create').length}
        ~${selectedIndexes.filter(i => this.changes[i]?.operation === 'replace').length}
        -${selectedIndexes.filter(i => this.changes[i]?.operation === 'delete').length}</div>` : ''}
      <div class="summary"><pre class="commit-xml">${escapeHtml(displayCommit || '(空)')}</pre></div>
      ${highRisk ? '<div class="commit-notice">提示：此变更包含删除或写 startup 的高危操作，请确认后再下发。</div>' : ''}
      ${force ? '' : `<details><summary>协议参数（edit-config 高级参数）</summary>
        <label>default-operation: <select id="opt-default"><option>merge</option><option>replace</option><option>none</option></select></label>
        <label>test-option: <select id="opt-test"><option>test-then-set</option><option>set</option><option>test-only</option></select></label>
        <label>error-option: <select id="opt-error"><option>stop-on-error</option><option>continue-on-error</option><option>rollback-on-error</option></select></label>
        <label><input type="checkbox" id="opt-lock" ${lock ? 'checked' : ''} /> 下发前锁定目标 datastore</label>
        <label><input type="checkbox" id="opt-confirmed" ${confirmed ? 'checked' : ''} /> confirmed-commit（超时 <input id="opt-timeout" type="number" value="${escapeHtml(timeout)}" style="width:70px" /> 秒）</label>
      </details>`}
      <div class="actions"><button id="c-cancel">取消</button><button id="c-ok" class="primary">确认下发</button></div>`, modal => {
      const ok = modal.querySelector<HTMLButtonElement>('#c-ok')!;
      modal.querySelector('#c-cancel')?.addEventListener('click', () => this.closeModal());
      ok.addEventListener('click', () => {
        if (!commitText.trim()) {
          this.closeModal();
          this.toast('下发内容为空，未发送任何报文');
          return;
        }
        const isConfirmed = modal.querySelector<HTMLInputElement>('#opt-confirmed')?.checked ?? false;
        const finalDefault = modal.querySelector<HTMLSelectElement>('#opt-default')?.value;
        const finalTest = modal.querySelector<HTMLSelectElement>('#opt-test')?.value;
        const finalError = modal.querySelector<HTMLSelectElement>('#opt-error')?.value;
        const finalLock = modal.querySelector<HTMLInputElement>('#opt-lock')?.checked;
        const finalTimeout = modal.querySelector<HTMLInputElement>('#opt-timeout')?.value;
        if (!force) {
          if (finalDefault) adv('adv-default')!.value = finalDefault;
          if (finalTest) adv('adv-test')!.value = finalTest;
          if (finalError) adv('adv-error')!.value = finalError;
          if (finalLock !== undefined) (adv('adv-lock') as HTMLInputElement).checked = finalLock;
          (adv('adv-confirmed') as HTMLInputElement).checked = isConfirmed;
          if (finalTimeout) adv('adv-timeout')!.value = finalTimeout;
        }
        this.openModal('正在下发', `<div class="dim">正在向 ${escapeHtml(target)} 发送 ${force ? '原始 RPC 报文' : 'edit-config'}，请等待设备响应…</div>
          <div class="actions"><button id="c-progress-close">关闭窗口（后台继续等待结果）</button></div>`, m => {
          m.querySelector('#c-progress-close')?.addEventListener('click', () => this.closeModal());
        });
        void hostRequest('commit', {
          sessionKey: this.init.sessionKey,
          text: commitText,
          force,
          options: {
            target,
            defaultOperation: finalDefault as CommitOptions['defaultOperation'],
            testOption: finalTest as CommitOptions['testOption'],
            errorOption: finalError as CommitOptions['errorOption'],
            lock: finalLock,
            confirmed: isConfirmed,
            confirmTimeout: isConfirmed ? Number(finalTimeout) : undefined,
            highRiskAck: highRisk
          }
        }, this.identity(), 120000).then(res => {
          this.closeModal();
          if (!res.ok) {
            this.toast(res.error?.message ?? '下发失败');
            this.log(`下发请求失败：${res.error?.message ?? ''}`);
          }
        });
      });
    });
  }

  private drawErrorCard(error?: RpcErrorInfo): void {
    if (!error) return;
    const path = error.path
      ? `<button class="link-btn err-path" id="btn-err-path">${escapeHtml(error.path)}</button>`
      : '<span class="dim">-</span>';
    this.openModal('下发被设备拒绝（rpc-error）', `<div class="error-card"><dl>
        <dt>error-type</dt><dd>${escapeHtml(error.type ?? '')}</dd>
        <dt>error-tag</dt><dd>${escapeHtml(error.tag ?? '')}</dd>
        <dt>error-severity</dt><dd>${escapeHtml(error.severity ?? 'error')}</dd>
        <dt>error-app-tag</dt><dd>${escapeHtml(error.appTag ?? '')}</dd>
        <dt>error-path</dt><dd>${path}</dd>
        <dt>error-message</dt><dd>${escapeHtml(error.message ?? '')}</dd>
      </dl></div>
      <div class="actions">
        ${this.lastResponse ? '<button id="btn-err-response" class="link-btn">打开 Response View</button>' : ''}
        <button id="err-close" class="primary">关闭（草稿已保留）</button>
      </div>`, modal => {
      modal.querySelector('#btn-err-path')?.addEventListener('click', () => {
        this.locateNode(error.path!);
        this.closeModal();
        this.toast(`已定位 ${error.path}`);
      });
      modal.querySelector('#btn-err-response')?.addEventListener('click', () =>
        void hostRequest('openResponse', { responseId: this.lastResponse?.responseId }, this.identity()));
      modal.querySelector('#err-close')?.addEventListener('click', () => this.closeModal());
    });
  }

  private openModal(title: string, html: string, bind?: (modal: HTMLElement) => void, dismissible = true, wide = false, onDismiss?: () => void): void {
    const root = this.root.querySelector<HTMLElement>('#modal-root')!;
    root.innerHTML = `<div class="modal-mask"><div class="modal${wide ? ' wide' : ''}" role="dialog" aria-modal="true">
      <div class="modal-head"><h3>${escapeHtml(title)}</h3>${dismissible ? '<button id="modal-close" class="link-btn" title="关闭 (Esc)">✕ 关闭</button>' : ''}</div>
      ${html}</div></div>`;
    this.modalDismiss = onDismiss;
    const mask = root.querySelector<HTMLElement>('.modal-mask')!;
    if (dismissible) {
      root.querySelector('#modal-close')?.addEventListener('click', () => this.closeModal());
      mask.addEventListener('click', e => {
        if (e.target === mask) this.closeModal();
      });
    }
    bind?.(root.querySelector<HTMLElement>('.modal')!);
  }

  private closeModal(): void {
    const dismiss = this.modalDismiss;
    this.modalDismiss = undefined;
    this.root.querySelector<HTMLElement>('#modal-root')!.innerHTML = '';
    dismiss?.();
  }

  /** Shared keyboard-first input dialog: Enter confirms, Esc cancels, Tab/Enter moves between fields. */
  private openInputDialog(opts: InputDialogOptions): Promise<Record<string, string> | null> {
    return new Promise(resolve => {
      let settled = false;
      const finish = (value: Record<string, string> | null): void => {
        if (settled) return;
        settled = true;
        this.modalDismiss = undefined;
        this.root.querySelector<HTMLElement>('#modal-root')!.innerHTML = '';
        resolve(value);
        if (!value) this.focusBackToTree();
      };
      const fields = opts.fields.map((f, i) => `<label class="field">
          <span class="field-label">${escapeHtml(f.label)}${f.required ? ' <span class="req">*</span>' : ' <span class="dim">（可留空，稍后填写）</span>'}</span>
          <input data-field="${escapeHtml(f.key)}" value="${escapeHtml(f.value ?? '')}" placeholder="${escapeHtml(f.placeholder ?? '')}" ${i === 0 ? 'autofocus' : ''} />
          ${f.hint ? `<span class="field-hint">${escapeHtml(f.hint)}</span>` : ''}
        </label>`).join('');
      const html = `<form id="input-form" class="input-dialog">
        ${opts.description ? `<div class="dialog-desc dim">${escapeHtml(opts.description)}</div>` : ''}
        ${fields}
        <div class="dialog-hint dim">Enter 确认 · Tab 切换字段 · Esc 取消</div>
        <div class="actions"><button type="button" id="input-cancel">取消</button><button type="submit" class="primary">${escapeHtml(opts.confirmLabel ?? '确定')}</button></div>
      </form>`;
      this.openModal(opts.title, html, modal => {
        const form = modal.querySelector<HTMLFormElement>('#input-form')!;
        const inputs = [...form.querySelectorAll<HTMLInputElement>('[data-field]')];
        const first = inputs[0];
        first?.focus();
        first?.select();
        inputs.forEach((input, idx) => {
          input.addEventListener('keydown', e => {
            if (e.key === 'Enter' && idx < inputs.length - 1) {
              e.preventDefault();
              inputs[idx + 1]!.focus();
            }
          });
        });
        form.querySelector('#input-cancel')?.addEventListener('click', () => finish(null));
        form.addEventListener('submit', e => {
          e.preventDefault();
          const values: Record<string, string> = {};
          inputs.forEach(inp => { values[inp.dataset.field!] = inp.value; });
          for (const f of opts.fields) {
            if (f.required && !(values[f.key] ?? '').trim()) {
              inputs.find(inp => inp.dataset.field === f.key)?.focus();
              this.toast(`${f.label} 不能为空`);
              return;
            }
          }
          settled = true;
          this.modalDismiss = undefined;
          this.root.querySelector<HTMLElement>('#modal-root')!.innerHTML = '';
          resolve(values);
        });
      }, true, false, () => finish(null));
    });
  }

  private toast(message: string): void {
    const el = this.root.querySelector<HTMLElement>('#toast')!;
    el.textContent = message;
    el.classList.add('show');
    setTimeout(() => el.classList.remove('show'), 3500);
  }
}
