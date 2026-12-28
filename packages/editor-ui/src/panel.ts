import type { PanelState } from '@yang-workbench/core/protocol';
import { escapeHtml, hostRequest } from './rpc.js';
import { formatXml, highlightXmlLine } from './xml-format.js';

type PanelTab = 'problems' | 'changes' | 'response' | 'log';

interface PanelInit {
  readonly state?: PanelState;
  readonly workbenchLogs: string[];
}

const OP_LABEL: Record<string, string> = {
  create: '新增',
  replace: '修改',
  delete: '删除',
  move: '移动',
  origin: '来源'
};

function formatTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** VS Code bottom panel view: 问题 / 变更 / 响应 / 输出日志. */
export class PanelApp {
  private state?: PanelState;
  private workbenchLogs: string[] = [];
  private logFilter = '';
  private tab: PanelTab = 'problems';

  constructor(private readonly root: HTMLElement) {}

  start(): void {
    this.renderShell();
    window.addEventListener('message', event => {
      const msg = event.data as { type?: string; payload?: unknown };
      if (msg?.type === 'panelState' && msg.payload) {
        this.state = msg.payload as PanelState;
        this.render();
      } else if (msg?.type === 'workbenchLogs' && Array.isArray(msg.payload)) {
        this.workbenchLogs = msg.payload as string[];
        if (this.tab === 'log') this.render();
      } else if (msg?.type === 'focusTab' && typeof msg.payload === 'string') {
        this.selectTab(msg.payload as PanelTab);
      }
    });
    void this.load();
  }

  private selectTab(tab: PanelTab): void {
    this.tab = tab === 'changes' || tab === 'response' || tab === 'log' ? tab : 'problems';
    this.root.querySelectorAll<HTMLElement>('#panel-tabs .drawer-tab').forEach(b =>
      b.classList.toggle('active', b.dataset.tab === this.tab));
    this.render();
  }

  private async load(): Promise<void> {
    const res = await hostRequest<PanelInit>('getPanelState', {}, {});
    if (res.ok && res.data) {
      this.state = res.data.state;
      this.workbenchLogs = res.data.workbenchLogs;
    }
    this.render();
  }

  private renderShell(): void {
    this.root.innerHTML = `
      <div class="app yw-panel">
        <div class="drawer-tabs" id="panel-tabs">
          <button class="drawer-tab active" data-tab="problems">问题 (<span id="p-count">0</span>)</button>
          <button class="drawer-tab" data-tab="changes">变更 (<span id="c-count">0</span>)</button>
          <button class="drawer-tab" data-tab="response">响应</button>
          <button class="drawer-tab" data-tab="log">输出 / 日志</button>
          <span class="spacer"></span>
          <button id="panel-refresh" class="link-btn">刷新</button>
        </div>
        <div class="drawer-body" id="panel-body"></div>
      </div>`;
    this.root.querySelectorAll<HTMLElement>('#panel-tabs .drawer-tab').forEach(btn => {
      btn.addEventListener('click', () => this.selectTab(btn.dataset.tab as PanelTab));
    });
    this.root.querySelector('#panel-refresh')?.addEventListener('click', () => void this.load());
  }

  private render(): void {
    const s = this.state;
    const body = this.root.querySelector<HTMLElement>('#panel-body');
    if (!body) return;
    const pCount = this.root.querySelector('#p-count');
    if (pCount) pCount.textContent = String(s?.problems.length ?? 0);
    const cCount = this.root.querySelector('#c-count');
    if (cCount) cCount.textContent = String(s?.selectedCount ?? 0);

    if (this.tab === 'problems') {
      const problems = s?.problems ?? [];
      body.innerHTML = problems.length
        ? problems.map(p => `<div class="issue-row" data-path="${escapeHtml(p.path ?? '')}">
            <span class="badge ${p.severity === 'error' ? 'err' : 'warn'}">${escapeHtml(p.severity ?? 'info')}</span>
            <span class="path">${escapeHtml(p.path || '(全局)')}</span>
            <span class="dim">:${p.line}</span> ${escapeHtml(p.message)}
          </div>`).join('')
        : '<div class="dim" style="padding:8px">无校验问题</div>';
      body.querySelectorAll<HTMLElement>('.issue-row[data-path]').forEach(row => {
        row.addEventListener('click', () => {
          const path = row.dataset.path;
          if (path) void hostRequest('panelLocateNode', { sessionKey: s?.sessionKey, path }, {});
        });
      });
    } else if (this.tab === 'changes') {
      const changes = s?.changes ?? [];
      const counts = {
        create: changes.filter(c => c.operation === 'create').length,
        replace: changes.filter(c => c.operation === 'replace').length,
        delete: changes.filter(c => c.operation === 'delete').length
      };
      body.innerHTML = `<div class="diff-header">
          <span class="diff-stat add">+${counts.create} 新增</span>
          <span class="diff-stat mod">~${counts.replace} 修改</span>
          <span class="diff-stat del">-${counts.delete} 删除</span>
          <span class="dim">已勾选 ${s?.selectedCount ?? 0} / ${changes.length} 项（勾选决定下发内容）</span>
          <span class="spacer"></span>
          <button id="panel-diff" class="link-btn">在编辑器中查看变更</button>
        </div>` + (changes.length
        ? `<div class="diff-table">
            <div class="diff-row diff-head"><span>状态</span><span>路径</span><span>变更前</span><span>变更后</span></div>
            ${changes.map(c => `<div class="diff-row diff-${escapeHtml(c.operation)}">
              <span><span class="diff-mark">${c.selected ? '☑' : '☐'}</span><span class="badge ${c.operation === 'delete' ? 'err' : c.operation === 'create' ? 'ok' : 'warn'}">${OP_LABEL[c.operation] ?? escapeHtml(c.operation)}</span></span>
              <span class="mono diff-path" title="${escapeHtml(c.path)}">${escapeHtml(c.path)}</span>
              <span class="mono diff-before">${c.before !== undefined ? escapeHtml(c.before) : '<span class="dim">—</span>'}</span>
              <span class="mono diff-after">${c.after !== undefined ? escapeHtml(c.after) : '<span class="dim">—</span>'}</span>
            </div>`).join('')}
          </div>`
        : '<div class="dim" style="padding:8px">暂无变更 · 编辑文本 XML 或配置树后会在此显示逐节点差异</div>');
      body.querySelector('#panel-diff')?.addEventListener('click', () =>
        void hostRequest('panelCommand', { sessionKey: s?.sessionKey, command: 'showDiff' }, {}));
    } else if (this.tab === 'response') {
      const r = s?.lastResponse;
      const shown = r ? formatXml(r.responseText.slice(0, 20000)) : '';
      const errorPaths = r ? PanelApp.errorPaths(r.responseText) : [];
      const highlighted = shown.split('\n').map(line => {
        const m = /^(\s*)<([\w:.-]*error-path)>([^<]+)<\/\2>(\s*)$/.exec(line);
        if (!m) return highlightXmlLine(line);
        const tag = escapeHtml(m[2]!);
        const path = m[3]!.trim();
        return `${m[1]!}<span class="tok-punct">&lt;</span><span class="tok-tag">${tag}</span><span class="tok-punct">&gt;</span><button class="err-path-link" data-path="${escapeHtml(path)}" title="点击在配置树与 XML 中定位">${escapeHtml(path)}</button><span class="tok-punct">&lt;/</span><span class="tok-tag">${tag}</span><span class="tok-punct">&gt;</span>`;
      }).join('\n');
      body.innerHTML = r
        ? `<div class="response-meta">
            <span class="badge ${r.status === 'ok' ? 'ok' : 'err'}">${escapeHtml(r.status)}</span>
            <span>${escapeHtml(r.operation)} · ${escapeHtml(r.deviceName)} · ${typeof r.startedAt === 'number' && r.startedAt > 0 ? formatTime(r.startedAt) : escapeHtml(r.messageId ?? '')}</span>
            <span class="dim">${r.durationMs ?? 0}ms</span>
            <span class="spacer"></span>
            <span id="panel-locate-hint" class="dim"></span>
            <span id="panel-load-hint" class="dim"></span>
            <button id="panel-load-editor" class="link-btn">载入到配置编辑器</button>
            <button id="panel-load-state" class="link-btn">载入到状态树</button>
            <button id="panel-open-response" class="link-btn">打开响应视图</button>
          </div>
          ${errorPaths.length ? `<div class="response-errors"><span class="badge err">rpc-error</span>${errorPaths.map(p => `<button class="err-path-link" data-path="${escapeHtml(p)}" title="点击在配置树与 XML 中定位">${escapeHtml(p)}</button>`).join('')}<span class="dim">点击定位到配置树与 XML</span></div>` : ''}
          <pre class="code-block xml-highlight" style="padding:8px;overflow:auto;max-height:260px">${highlighted}</pre>`
        : '<div class="dim" style="padding:8px">暂无响应记录</div>';
      body.querySelectorAll<HTMLElement>('.err-path-link').forEach(btn => {
        btn.addEventListener('click', () => {
          const path = btn.dataset.path;
          if (!path) return;
          void hostRequest('panelLocateNode', { sessionKey: s?.sessionKey, path }, {});
          const hint = body.querySelector<HTMLElement>('#panel-locate-hint');
          if (hint) hint.textContent = `✓ 已定位 ${path}`;
        });
      });
      body.querySelector('#panel-load-state')?.addEventListener('click', () => {
        void hostRequest('panelLoadState', { sessionKey: s?.sessionKey, responseId: r?.responseId }, {}).then(res => {
          const hint = body.querySelector<HTMLElement>('#panel-load-hint');
          if (hint) hint.textContent = res.ok ? '✓ 已载入设备状态树' : '载入失败：未找到配置编辑器';
        });
      });
      body.querySelector('#panel-open-response')?.addEventListener('click', () =>
        void hostRequest('openResponse', { responseId: r?.responseId }, {}));
      body.querySelector('#panel-load-editor')?.addEventListener('click', () => {
        void hostRequest('panelLoadResponse', { sessionKey: s?.sessionKey, responseId: r?.responseId }, {}).then(res => {
          const hint = body.querySelector<HTMLElement>('#panel-load-hint');
          if (hint) hint.textContent = res.ok ? '✓ 已载入配置草稿' : '载入失败：未找到配置编辑器';
        });
      });
    } else {
      const lines = [...this.workbenchLogs, ...(s?.logs ?? [])];
      body.innerHTML = `<div class="response-meta">
          <span>输出 → YANG Workbench · ${lines.length} 条</span>
          <input id="panel-log-filter" type="search" placeholder="过滤日志（GET_SCHEMA / SESSION_CLOSED …）" value="${escapeHtml(this.logFilter)}" style="max-width:260px" />
          <span class="spacer"></span>
          <button id="panel-open-log" class="link-btn">打开日志文件</button>
        </div>
        <div class="code-block" id="panel-log-list" style="padding:6px 8px;overflow:auto;max-height:400px"></div>`;
      const renderLines = () => {
        const q = this.logFilter.trim().toLowerCase();
        const filtered = q ? lines.filter(l => l.toLowerCase().includes(q)) : lines;
        const list = body.querySelector<HTMLElement>('#panel-log-list')!;
        list.innerHTML = filtered.map(l => `<div class="code-line"><span class="code">${escapeHtml(l)}</span></div>`).join('')
          || '<div class="dim">暂无日志</div>';
        list.scrollTop = list.scrollHeight;
      };
      renderLines();
      body.querySelector<HTMLInputElement>('#panel-log-filter')?.addEventListener('input', e => {
        this.logFilter = (e.target as HTMLInputElement).value;
        renderLines();
      });
      body.querySelector('#panel-open-log')?.addEventListener('click', () => void hostRequest('openLogs', {}, {}));
    }
  }

  /** Extracts <error-path> values from NETCONF <rpc-error> replies for cross-page locate. */
  private static errorPaths(xml: string): string[] {
    try {
      const doc = new DOMParser().parseFromString(xml, 'application/xml');
      if (doc.querySelector('parsererror')) return [];
      return [...doc.getElementsByTagNameNS('*', 'error-path')]
        .map(el => (el.textContent ?? '').trim())
        .filter(path => path && path !== '/');
    } catch {
      return [];
    }
  }
}

const boot = () => {
  const root = document.getElementById('app');
  if (root) void new PanelApp(root).start();
};
if (document.getElementById('app')) boot();
else if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();
