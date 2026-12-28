/** Operation records sidebar webview: running tasks + completed history, filterable list. */
interface ActiveOp {
  readonly id: string;
  readonly label: string;
  readonly deviceName?: string;
  readonly target?: string;
  readonly detail?: string;
  readonly startedAt: number;
}

interface HistoryOp {
  readonly responseId: string;
  readonly deviceName: string;
  readonly operation: string;
  readonly status: 'ok' | 'rpc-error' | string;
  readonly startedAt: number;
  readonly durationMs?: number;
  readonly error?: { readonly message?: string };
}

interface OpsPayload {
  readonly activeOps?: ActiveOp[];
  readonly history?: HistoryOp[];
}

const vscode = window.acquireVsCodeApi();
let active: ActiveOp[] = [];
let records: HistoryOp[] = [];
let filterText = '';
let statusFilter: 'all' | 'running' | 'ok' | 'error' = 'all';

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function elapsed(ts: number): string {
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  return sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m${sec % 60}s`;
}

function shell(): void {
  const root = document.getElementById('app');
  if (!root) return;
  root.innerHTML = `<div class="ops-app">
    <div class="ops-toolbar">
      <input id="ops-filter" type="search" placeholder="过滤操作 / 设备 / 错误..." value="${escapeHtml(filterText)}" />
      <select id="ops-status" title="状态过滤">
        <option value="all">全部</option>
        <option value="running">进行中</option>
        <option value="ok">成功</option>
        <option value="error">失败</option>
      </select>
    </div>
    <div class="ops-summary" id="ops-summary"></div>
    <div class="ops-list" id="ops-list"></div>
  </div>`;
  const input = root.querySelector<HTMLInputElement>('#ops-filter')!;
  const select = root.querySelector<HTMLSelectElement>('#ops-status')!;
  select.value = statusFilter;
  input.addEventListener('input', () => { filterText = input.value.trim().toLowerCase(); render(); });
  select.addEventListener('change', () => { statusFilter = select.value as typeof statusFilter; render(); });
}

function render(): void {
  const list = document.getElementById('ops-list');
  const summary = document.getElementById('ops-summary');
  if (!list || !summary) return;
  const rows: string[] = [];
  const match = (text: string): boolean => !filterText || text.toLowerCase().includes(filterText);

  const running = active.filter(op => (statusFilter === 'all' || statusFilter === 'running')
    && match(`${op.label} ${op.deviceName ?? ''} ${op.target ?? ''} ${op.detail ?? ''} 进行中 running`));
  for (const op of running) {
    rows.push(`<div class="ops-row running" title="${escapeHtml(op.detail ?? op.label)}">
      <div class="ops-time">${formatTime(op.startedAt)}</div>
      <div class="ops-main"><span class="ops-icon">⏳</span><span class="ops-label">${escapeHtml(op.label)}</span>
        <span class="ops-device">${escapeHtml(op.deviceName ?? '')}${op.target ? ` · ${escapeHtml(op.target)}` : ''}</span></div>
      <div class="ops-elapsed" data-started="${op.startedAt}">进行中 · ${elapsed(op.startedAt)}</div>
    </div>`);
  }

  const done = records.filter(op => {
    const ok = op.status === 'ok';
    if (statusFilter === 'running') return false;
    if (statusFilter === 'ok' && !ok) return false;
    if (statusFilter === 'error' && ok) return false;
    return match(`${op.operation} ${op.deviceName} ${ok ? 'ok 成功' : 'error 失败'} ${op.error?.message ?? ''}`);
  });
  for (const op of done) {
    const ok = op.status === 'ok';
    rows.push(`<div class="ops-row ${ok ? 'ok' : 'error'}" data-response="${escapeHtml(op.responseId)}" title="${escapeHtml(op.error?.message ?? '点击打开响应视图')}">
      <div class="ops-time">${formatTime(op.startedAt)}</div>
      <div class="ops-main"><span class="ops-icon">${ok ? '✓' : '✕'}</span><span class="ops-label">${escapeHtml(op.operation)}</span>
        <span class="ops-device">${escapeHtml(op.deviceName)}</span></div>
      <div class="ops-elapsed">${op.durationMs ?? 0}ms</div>
    </div>`);
  }
  summary.textContent = `进行中 ${active.length} · 已记录 ${records.length} · 显示 ${rows.length}`;
  list.innerHTML = rows.join('') || '<div class="ops-empty">暂无匹配的操作记录</div>';
  list.querySelectorAll<HTMLElement>('.ops-row[data-response]').forEach(row => {
    row.addEventListener('click', () => {
      const responseId = row.dataset.response;
      if (responseId) vscode.postMessage({ requestId: `ops-${Date.now()}`, type: 'openResponse', payload: { responseId } });
    });
  });
}

window.addEventListener('message', event => {
  const msg = event.data as { type?: string; payload?: OpsPayload } | undefined;
  if (msg?.type === 'operations' && msg.payload) {
    active = msg.payload.activeOps ?? [];
    records = msg.payload.history ?? [];
    render();
  }
});

setInterval(() => {
  document.querySelectorAll<HTMLElement>('.ops-elapsed[data-started]').forEach(el => {
    const started = Number(el.dataset.started);
    if (started) el.textContent = `进行中 · ${elapsed(started)}`;
  });
}, 1000);

const boot = (): void => {
  shell();
  render();
  vscode.postMessage({ requestId: 'ops-ready', type: 'ready', payload: {} });
};
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();
