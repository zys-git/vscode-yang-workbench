import type { HistoryEntry, RpcErrorInfo } from '@yang-workbench/core/protocol';
import { escapeHtml, hostRequest } from './rpc.js';
import { formatXml, highlightXmlLine, xmlFoldRanges } from './xml-format.js';

type ResponseView = 'xml' | 'json' | 'compare' | 'diff';

/** Read-only Response View: 4 views, line numbers, structured rpc-error with cross-page locateNode. */
export class ResponseApp {
  private entry?: HistoryEntry;
  private view: ResponseView = 'xml';
  private expandAll = false;
  private formatted = true;
  private query = '';
  private activeLine = 0;
  private foldedLines = new Set<number>();
  private confirmedDeadline?: number;
  private timer?: ReturnType<typeof setInterval>;

  constructor(private readonly root: HTMLElement, private readonly responseId?: string) {}

  start(entry?: HistoryEntry): void {
    this.entry = entry;
    this.renderShell();
    window.addEventListener('message', event => {
      const msg = event.data as { type?: string; payload?: unknown } | undefined;
      if (msg?.type === 'responseRecord') {
        this.entry = msg.payload as HistoryEntry;
        this.renderContent();
      }
    });
  }

  private identity() {
    return { responseId: this.responseId };
  }

  private renderShell(): void {
    this.root.innerHTML = `
      <div class="app">
        <div class="toolbar">
          <strong id="resp-title">响应视图</strong>
          <div class="segmented" id="resp-tabs" role="group" aria-label="响应视图">
            <button data-view="xml" class="active">XML</button>
            <button data-view="json">JSON</button>
            <button data-view="compare">请求 / 响应对照</button>
            <button data-view="diff">对比</button>
          </div>
          <button id="btn-format" title="格式化当前视图">格式化</button>
          <button id="btn-copy">复制</button>
          <button id="btn-save">保存到文件</button>
          <button id="btn-load-state" title="将响应数据合并到设备全局状态树并定位">载入状态树</button>
          <button id="btn-find" title="查找高亮">查找</button>
          <button id="btn-log" title="查看请求日志">日志</button>
          <span class="spacer"></span>
          <span id="resp-ok" class="badge ok">✓ OK</span>
          <span id="resp-msg" class="dim"></span>
          <span id="resp-ms" class="dim"></span>
        </div>
        <div id="resp-findbar" class="findbar" hidden>
          <input id="resp-query" type="search" placeholder="查找响应内容..." />
          <span id="resp-match" class="dim"></span>
          <button id="resp-find-close" class="link-btn">关闭</button>
        </div>
        <div class="response-meta" id="resp-meta"></div>
        <div id="resp-confirm" class="confirmed-bar" hidden></div>
        <div id="resp-error"></div>
        <div class="response-content" id="resp-content"></div>
        <div class="response-footer" id="resp-footer"></div>
        <div class="response-return" id="resp-return"></div>
        <details class="telemetry-placeholder">
          <summary>通知 / 遥测面板（V2 · RFC 5277 notification / gNMI Subscribe）</summary>
          <div class="dim">路径过滤 · 暂停 · 清空 · CSV 导出 · 环形缓冲 — 计划于 V2 实现</div>
        </details>
        <div id="resp-log" class="response-log" hidden></div>
        <div id="modal-root"></div>
        <div id="toast" class="toast"></div>
      </div>`;

    this.root.querySelectorAll<HTMLElement>('#resp-tabs button').forEach(btn => {
      btn.addEventListener('click', () => {
        this.view = btn.dataset.view as ResponseView;
        this.updateTabs();
      });
    });
    this.root.querySelector('#btn-format')!.addEventListener('click', () => {
      this.formatted = !this.formatted;
      this.renderContent();
      this.toast(this.formatted ? '已格式化' : '已恢复原文');
    });
    this.root.querySelector('#btn-copy')!.addEventListener('click', () => {
      void navigator.clipboard?.writeText(this.currentText());
      this.toast('已复制到剪贴板');
    });
    this.root.querySelector('#btn-save')!.addEventListener('click', () => void hostRequest('saveResponse', { responseId: this.responseId }, this.identity()));
    this.root.querySelector('#btn-load-state')!.addEventListener('click', () =>
      void hostRequest('loadResponseIntoState', {
        sessionKey: this.entry?.originSessionKey, responseId: this.responseId
      }, this.identity()).then(res => this.toast(res.ok ? '已载入设备状态树（仅显示已加载模型部分）' : res.error?.message ?? '载入失败')));
    this.root.querySelector('#btn-find')!.addEventListener('click', () => {
      const bar = this.root.querySelector<HTMLElement>('#resp-findbar')!;
      bar.hidden = !bar.hidden;
      if (!bar.hidden) this.root.querySelector<HTMLInputElement>('#resp-query')?.focus();
      else { this.query = ''; this.renderContent(); }
    });
    this.root.querySelector<HTMLInputElement>('#resp-query')?.addEventListener('input', e => {
      this.query = (e.target as HTMLInputElement).value.trim();
      this.renderContent();
    });
    this.root.querySelector('#resp-find-close')!.addEventListener('click', () => {
      this.root.querySelector<HTMLElement>('#resp-findbar')!.hidden = true;
      this.query = '';
      this.renderContent();
    });
    this.root.querySelector('#btn-log')!.addEventListener('click', () => {
      const log = this.root.querySelector<HTMLElement>('#resp-log')!;
      log.hidden = !log.hidden;
      this.renderLog();
    });
    this.root.querySelector('#btn-back')?.addEventListener('click', () => void this.goBack());
    this.renderContent();
  }

  private updateTabs(): void {
    this.root.querySelectorAll<HTMLElement>('#resp-tabs button').forEach(b => b.classList.toggle('active', b.dataset.view === this.view));
    this.renderContent();
  }

  private currentText(): string {
    return this.entry?.responseText ?? '';
  }

  private async goBack(): Promise<void> {
    await hostRequest('backToEditor', { sessionKey: this.entry?.originSessionKey }, this.identity());
  }

  private async locateNode(path?: string): Promise<void> {
    if (!path) return;
    const res = await hostRequest('locateNode', {
      sessionKey: this.entry?.originSessionKey,
      path,
      messageId: this.entry?.messageId,
      allowState: true
    }, this.identity());
    this.toast(res.ok ? `已定位 ${path}` : res.error?.message ?? '定位失败');
    if (res.ok) await this.goBack();
  }

  private async confirmedAction(action: 'confirm' | 'cancel'): Promise<void> {
    const res = await hostRequest('confirmedCommitAction', {
      deviceId: this.entry?.deviceId,
      action
    }, this.identity());
    if (!res.ok) return this.toast(res.error?.message ?? '操作失败');
    this.toast(action === 'confirm' ? '已确认提交' : '已取消 confirmed-commit');
    this.confirmedDeadline = undefined;
    clearInterval(this.timer);
    this.root.querySelector<HTMLElement>('#resp-confirm')!.hidden = true;
  }

  private renderContent(): void {
    const e = this.entry;
    const title = this.root.querySelector<HTMLElement>('#resp-title')!;
    const meta = this.root.querySelector<HTMLElement>('#resp-meta')!;
    const errorBox = this.root.querySelector<HTMLElement>('#resp-error')!;
    const content = this.root.querySelector<HTMLElement>('#resp-content')!;
    const footer = this.root.querySelector<HTMLElement>('#resp-footer')!;
    const ret = this.root.querySelector<HTMLElement>('#resp-return')!;
    const okBadge = this.root.querySelector<HTMLElement>('#resp-ok')!;
    const msgSpan = this.root.querySelector<HTMLElement>('#resp-msg')!;
    const msSpan = this.root.querySelector<HTMLElement>('#resp-ms')!;
    if (!e) {
      title.textContent = '响应视图';
      meta.textContent = '暂无响应记录';
      content.innerHTML = '';
      errorBox.innerHTML = '';
      footer.innerHTML = '';
      ret.innerHTML = '';
      return;
    }

    title.textContent = `${e.deviceName} · <${e.operation}> · 响应`;
    const ok = e.status === 'ok' && !e.error;
    okBadge.textContent = ok ? '✓ OK' : `✕ ${e.status.toUpperCase()}`;
    okBadge.className = `badge ${ok ? 'ok' : 'error'}`;
    msgSpan.textContent = `message-id=${e.messageId ?? '-'}`;
    msSpan.textContent = `${e.durationMs} ms`;
    meta.innerHTML = `<span class="mono">${escapeHtml(e.responseId)}</span>
      <span class="dim">· originSessionKey = ${escapeHtml(e.originSessionKey ?? '-')}</span>
      <span class="dim">· ${new Date(e.startedAt).toLocaleString()}</span>`;

    errorBox.innerHTML = e.error ? this.errorCard(e.error, e) : '';
    errorBox.querySelector<HTMLElement>('.err-path')?.addEventListener('click', () => void this.locateNode(e.error?.path));
    this.renderConfirmedBar(e);

    const formattedResponse = this.formatted && this.view !== 'json' ? formatXml(e.responseText) : e.responseText;
    const lines = formattedResponse.split('\n');
    const big = formattedResponse.length > 1_000_000 || lines.length > 10_000;
    const shown = big && !this.expandAll ? lines.slice(0, 500).join('\n') : formattedResponse;
    const notice = big && !this.expandAll
      ? `<div class="banner warn">响应较大（${lines.length} 行 / ${Math.round(formattedResponse.length / 1024)} KB），默认仅渲染前 500 行
           <button id="btn-expand">展开全部</button> <button id="btn-save-inline">保存到工作区</button></div>`
      : '';

    let body = '';
    if (this.view === 'xml') body = this.codeBlock(shown, 'xml', true);
    else if (this.view === 'json') body = this.codeBlock(this.asJson(e.responseText), 'json');
    else if (this.view === 'compare') {
      const req = this.formatted ? formatXml(e.requestText) : e.requestText;
      body = `<div class="response-split">
        <div><h4>请求 · &lt;rpc message-id="${escapeHtml(e.messageId ?? '')}"&gt;</h4>${this.codeBlock(req || '(无请求原文)', 'xml')}</div>
        <div><h4>响应 · &lt;rpc-reply&gt;</h4>${this.codeBlock(shown || '(空响应)', 'xml')}</div>
      </div>`;
    } else body = this.diffBlock(this.formatted ? formatXml(e.requestText) : e.requestText, shown);

    content.innerHTML = notice + body;
    content.querySelector('#btn-expand')?.addEventListener('click', () => { this.expandAll = true; this.renderContent(); });
    content.querySelector('#btn-save-inline')?.addEventListener('click', () => void hostRequest('saveResponse', { responseId: this.responseId }, this.identity()));
    content.querySelectorAll<HTMLElement>('.code-line').forEach(line => {
      line.addEventListener('click', () => {
        this.activeLine = Number(line.dataset.line ?? 0);
        content.querySelectorAll('.code-line').forEach(l => l.classList.remove('active'));
        line.classList.add('active');
      });
    });
    content.querySelectorAll<HTMLButtonElement>('.fold-toggle').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        const start = Number(btn.dataset.foldStart);
        if (this.foldedLines.has(start)) this.foldedLines.delete(start);
        else this.foldedLines.add(start);
        this.renderContent();
      });
    });

    const nodes = (e.responseText.match(/<([A-Za-z_][\w:.-]*)/g) ?? []).length;
    footer.innerHTML = `${ok
      ? `<span class="ok-text">✓ 无 rpc-error</span>`
      : `<span class="err-text">✕ 含 rpc-error（点击 error-path 可在配置页定位）</span>`}
      · ${nodes} 节点 · 已脱敏 · 响应视图（只读）`;

    const origin = e.originSessionKey;
    ret.innerHTML = `<button id="btn-back">← 返回 ${escapeHtml(origin ?? '配置页')}</button>
      <button id="btn-open-in-editor" ${origin ? '' : 'disabled'}>在配置页打开</button>
      <span class="dim">保存到文件显式落地；关闭标签不触发 Save As · 只读、无草稿、无需 Serializer</span>`;
    ret.querySelector('#btn-back')?.addEventListener('click', () => void this.goBack());
    ret.querySelector('#btn-open-in-editor')?.addEventListener('click', () => void this.goBack());
    this.renderLog();
  }

  private renderConfirmedBar(e: HistoryEntry): void {
    const bar = this.root.querySelector<HTMLElement>('#resp-confirm')!;
    clearInterval(this.timer);
    const isConfirmed = /confirmed-commit/i.test(e.requestText) && e.status === 'ok';
    if (!isConfirmed) {
      bar.hidden = true;
      this.confirmedDeadline = undefined;
      return;
    }
    this.confirmedDeadline = e.startedAt + 600_000;
    bar.hidden = false;
    const tick = () => {
      const left = Math.max(0, Math.floor(((this.confirmedDeadline ?? 0) - Date.now()) / 1000));
      const el = bar.querySelector<HTMLElement>('#confirm-countdown');
      if (el) el.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
      if (left <= 0) clearInterval(this.timer);
    };
    bar.innerHTML = `<span>confirmed-commit 进行中 · 剩余 <strong id="confirm-countdown">10:00</strong></span>
      <button id="btn-confirm-ok" class="primary">确认提交</button>
      <button id="btn-confirm-cancel">回滚</button>`;
    bar.querySelector('#btn-confirm-ok')?.addEventListener('click', () => void this.confirmedAction('confirm'));
    bar.querySelector('#btn-confirm-cancel')?.addEventListener('click', () => void this.confirmedAction('cancel'));
    tick();
    this.timer = setInterval(tick, 1000);
  }

  private codeBlock(text: string, lang: 'xml' | 'json', foldable = false): string {
    const lines = text.split('\n');
    const q = this.query.toLowerCase();
    const folds = foldable && lang === 'xml' ? xmlFoldRanges(text) : new Map<number, number>();
    let matches = 0;
    const html = lines.map((line, idx) => {
      const lineNo = idx + 1;
      const highlighted = lang === 'xml' ? highlightXmlLine(line) : this.colorizeJson(line);
      const hit = q ? highlighted.toLowerCase().includes(q) : false;
      if (hit) matches++;
      const stop = folds.get(lineNo);
      const isFolded = stop !== undefined && this.foldedLines.has(lineNo);
      const hidden = [...this.foldedLines].some(start => {
        const end = folds.get(start);
        return end !== undefined && lineNo > start && lineNo <= end;
      });
      const toggle = stop !== undefined
        ? `<button class="fold-toggle" data-fold-start="${lineNo}" title="${isFolded ? '展开节点' : '折叠节点'}">${isFolded ? '▸' : '▾'}</button>`
        : '<span class="fold-spacer"></span>';
      const ellipsis = isFolded ? `<span class="fold-ellipsis"> … ${stop - lineNo} 行</span>` : '';
      return `<div class="code-line${hit ? ' hit' : ''}${this.activeLine === lineNo ? ' active' : ''}${hidden ? ' folded-hidden' : ''}" data-line="${lineNo}">${toggle}<span class="ln">${lineNo}</span><span class="code">${highlighted || ' '}${ellipsis}</span></div>`;
    }).join('');
    const matchEl = this.root.querySelector<HTMLElement>('#resp-match');
    if (matchEl) matchEl.textContent = q ? `${matches} 处匹配` : '';
    return `<div class="code-block${foldable ? ' foldable' : ''}">${html}</div>`;
  }

  private diffBlock(request: string, response: string): string {
    const a = request.split('\n');
    const b = response.split('\n');
    const bSet = new Set(b);
    const aSet = new Set(a);
    const rows = [
      ...a.filter(l => !bSet.has(l)).map(l => `<div class="diff-row del"><span class="ln">-</span><span class="code">${highlightXmlLine(l)}</span></div>`),
      ...b.filter(l => !aSet.has(l)).map(l => `<div class="diff-row add"><span class="ln">+</span><span class="code">${highlightXmlLine(l)}</span></div>`),
      ...a.filter(l => bSet.has(l)).map(l => `<div class="diff-row same"><span class="ln"> </span><span class="code">${highlightXmlLine(l)}</span></div>`)
    ];
    return `<div class="code-block">${rows.join('') || '<div class="dim">无差异</div>'}</div>`;
  }

  private colorizeJson(line: string): string {
    const escaped = escapeHtml(line);
    return escaped.replace(/(&quot;[^&]*?&quot;)(\s*:)?/g, (_m, str: string, colon?: string) =>
      `<span class="${colon ? 'tok-key' : 'tok-str'}">${str}</span>${colon ?? ''}`);
  }

  private asJson(text: string): string {
    if (this.formatted) {
      try { return JSON.stringify(JSON.parse(text), null, 2); } catch { /* fall through */ }
    }
    try {
      const doc = new DOMParser().parseFromString(text, 'application/xml');
      if (doc.querySelector('parsererror')) return text;
      const convert = (el: Element): unknown => {
        const children = [...el.children];
        if (!children.length) return el.textContent ?? '';
        const obj: Record<string, unknown> = {};
        for (const c of children) {
          const val = convert(c);
          if (c.tagName in obj) {
            obj[c.tagName] = Array.isArray(obj[c.tagName]) ? [...(obj[c.tagName] as unknown[]), val] : [obj[c.tagName], val];
          } else obj[c.tagName] = val;
        }
        return obj;
      };
      const result: Record<string, unknown> = {};
      for (const c of [...doc.documentElement?.children ?? []]) result[c.tagName] = convert(c);
      return JSON.stringify(result, null, 2);
    } catch {
      return text;
    }
  }

  private errorCard(error: RpcErrorInfo, e: HistoryEntry): string {
    const path = error.path
      ? `<button class="link-btn err-path" data-path="${escapeHtml(error.path)}">${escapeHtml(error.path)}</button>`
      : '<span class="dim">-</span>';
    return `<div style="padding:8px 12px"><div class="error-card"><strong>✕ &lt;rpc-error&gt;（下发被设备拒绝）</strong>
      <dl>
        <dt>error-type</dt><dd>${escapeHtml(error.type ?? '')}</dd>
        <dt>error-tag</dt><dd>${escapeHtml(error.tag ?? '')}</dd>
        <dt>error-severity</dt><dd>${escapeHtml(error.severity ?? 'error')}</dd>
        <dt>error-app-tag</dt><dd>${escapeHtml(error.appTag ?? '')}</dd>
        <dt>error-path</dt><dd>${path}</dd>
        <dt>error-message</dt><dd>${escapeHtml(error.message ?? '')}</dd>
      </dl>
      ${error.path ? `<div class="dim" style="margin-top:6px">点击 error-path → 在 Content Editor 中定位并高亮错误节点，草稿完整保留</div>` : ''}
      </div></div>`;
  }

  private renderLog(): void {
    const log = this.root.querySelector<HTMLElement>('#resp-log');
    if (!log || log.hidden) return;
    const e = this.entry;
    log.innerHTML = e
      ? `<strong>请求日志</strong>
         <div class="dim">${new Date(e.startedAt).toLocaleString()} · ${escapeHtml(e.deviceName)} · ${escapeHtml(e.operation)} · message-id=${escapeHtml(e.messageId ?? '-')} · ${e.status} · ${e.durationMs}ms</div>
         <pre>${escapeHtml(e.requestText || '(无请求原文)')}</pre>`
      : '暂无日志';
  }

  private toast(message: string): void {
    const el = this.root.querySelector<HTMLElement>('#toast')!;
    el.textContent = message;
    el.classList.add('show');
    setTimeout(() => el.classList.remove('show'), 3500);
  }
}
