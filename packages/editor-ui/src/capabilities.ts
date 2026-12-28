import type { CapabilityInfo, ModelScope } from '@yang-workbench/core/protocol';
import { escapeHtml, hostRequest } from './rpc.js';

type SaveScope = 'device' | 'workspace' | 'global';

interface DownloadResult {
  readonly downloaded: Array<{ name: string; revision?: string; dependency: boolean }>;
  readonly missing: string[];
  readonly skipped: string[];
  readonly scope: SaveScope;
  readonly message: string;
}

const SCOPE_LABEL: Record<ModelScope, string> = {
  device: '设备', workspace: '工作区', global: '全局', auto: '自动来源'
};

const DATASTORE_HINT: Record<string, string> = {
  running: '当前生效配置（RFC 6241 必须支持）',
  candidate: '候选配置，edit-config 后需 commit 才生效',
  startup: '设备启动加载的配置（需 :startup 能力）'
};

/** Capabilities view: detailed hello datastores/capabilities + module selection and download. */
export class CapabilitiesApp {
  private caps?: CapabilityInfo;
  private modelStatus: Record<string, ModelScope> = {};
  private query = '';
  private filter: 'all' | 'saved' | 'unsaved' = 'all';
  private readonly selected = new Set<string>();
  private scope: SaveScope = 'device';
  private includeDeps = true;
  private downloading = false;
  private notice = '';

  constructor(private readonly root: HTMLElement, private readonly deviceId?: string, initial?: CapabilityInfo) {
    this.caps = initial;
  }

  start(): void {
    this.renderShell();
    void this.refresh();
  }

  private async refresh(): Promise<void> {
    const [capsRes, statusRes] = await Promise.all([
      hostRequest<CapabilityInfo>('getCapabilities', { deviceId: this.deviceId }, {}),
      hostRequest<Record<string, ModelScope>>('getModelStatus', { deviceId: this.deviceId }, {})
    ]);
    if (capsRes.ok && capsRes.data) this.caps = capsRes.data;
    else if (!capsRes.ok) this.notice = capsRes.error?.message ?? '读取能力失败';
    if (statusRes.ok && statusRes.data) this.modelStatus = statusRes.data;
    this.renderContent();
  }

  private static key(m: { name: string; revision?: string }): string {
    return m.revision ? `${m.name}@${m.revision}` : m.name;
  }

  private renderShell(): void {
    this.root.innerHTML = `
      <div class="app cap-app">
        <div class="toolbar">
          <strong>Capabilities</strong>
          <input id="cap-query" type="search" placeholder="过滤模块 / 能力..." style="min-width:200px" />
          <span class="spacer"></span>
          <label class="cap-inline" title="下载的模型默认保存到设备级作用域">保存到
            <select id="cap-scope">
              <option value="device" selected>设备（默认）</option>
              <option value="workspace">工作区</option>
              <option value="global">全局</option>
            </select>
          </label>
          <label class="cap-inline"><input type="checkbox" id="cap-deps" checked /> 自动下载依赖</label>
          <button id="cap-download" class="primary">下载选中 (0)</button>
          <button id="cap-refresh">刷新</button>
        </div>
        <div class="cap-notice" id="cap-notice" hidden></div>
        <div class="response-content" id="cap-content"></div>
      </div>`;
    this.root.querySelector<HTMLInputElement>('#cap-query')!.addEventListener('input', e => {
      this.query = (e.target as HTMLInputElement).value.trim().toLowerCase();
      this.renderContent();
    });
    this.root.querySelector<HTMLSelectElement>('#cap-scope')!.addEventListener('change', e => {
      this.scope = (e.target as HTMLSelectElement).value as SaveScope;
    });
    this.root.querySelector<HTMLInputElement>('#cap-deps')!.addEventListener('change', e => {
      this.includeDeps = (e.target as HTMLInputElement).checked;
    });
    this.root.querySelector('#cap-download')!.addEventListener('click', () => void this.download());
    this.root.querySelector('#cap-refresh')!.addEventListener('click', () => {
      this.notice = '';
      void this.refresh();
    });
    this.renderContent();
  }

  private visibleModules(): CapabilityInfo['modules'] {
    if (!this.caps) return [];
    return this.caps.modules.filter(m => {
      const key = CapabilitiesApp.key(m);
      const hit = !this.query || `${key} ${(m.features ?? []).join(' ')}`.toLowerCase().includes(this.query);
      if (!hit) return false;
      const status = this.modelStatus[m.name];
      if (this.filter === 'saved') return !!status;
      if (this.filter === 'unsaved') return !status;
      return true;
    });
  }

  private renderContent(): void {
    const el = this.root.querySelector<HTMLElement>('#cap-content');
    const btn = this.root.querySelector<HTMLButtonElement>('#cap-download');
    const notice = this.root.querySelector<HTMLElement>('#cap-notice');
    if (!el) return;
    if (notice) {
      notice.textContent = this.notice;
      notice.hidden = !this.notice;
      notice.className = `cap-notice ${this.notice.includes('失败') || this.notice.includes('未获取') ? 'warn' : 'ok'}`;
    }
    const c = this.caps;
    if (!c) {
      el.innerHTML = `<div class="dim" style="padding:12px">${escapeHtml(this.notice || '暂无能力信息')}</div>`;
      if (btn) btn.disabled = true;
      return;
    }
    const caps = c.capabilities.filter(x => !this.query || x.toLowerCase().includes(this.query));
    const mods = this.visibleModules();
    const saved = c.modules.filter(m => !!this.modelStatus[m.name]).length;
    if (btn) {
      btn.textContent = `下载选中 (${this.selected.size})`;
      btn.disabled = this.downloading || !this.selected.size;
    }
    el.innerHTML = `
      <div class="cap-cards">
        <div class="cap-card"><span class="dim">协议</span><strong>${escapeHtml(c.protocol.toUpperCase())}</strong></div>
        <div class="cap-card"><span class="dim">Datastores</span><strong>${c.datastores.length}</strong></div>
        <div class="cap-card"><span class="dim">Capabilities</span><strong>${c.capabilities.length}</strong></div>
        <div class="cap-card"><span class="dim">YANG Modules</span><strong>${c.modules.length}</strong></div>
        <div class="cap-card"><span class="dim">已保存模型</span><strong>${saved}</strong></div>
      </div>
      <div class="cap-datastores">${c.datastores.map(d =>
        `<span class="badge ok" title="${escapeHtml(DATASTORE_HINT[d] ?? d)}">${escapeHtml(d)}</span>`).join('') || '<span class="dim">无</span>'}
        <span class="dim" style="margin-left:8px">${escapeHtml(Object.values(DATASTORE_HINT).join(' ｜ '))}</span>
      </div>
      <div class="cap-section-head">
        <h4>YANG Modules（选中下载并保存至${escapeHtml(SCOPE_LABEL[this.scope])}作用域）</h4>
        <span class="spacer"></span>
        <div class="segmented" id="cap-filter">
          <button data-filter="all" class="${this.filter === 'all' ? 'active' : ''}">全部</button>
          <button data-filter="unsaved" class="${this.filter === 'unsaved' ? 'active' : ''}">未保存</button>
          <button data-filter="saved" class="${this.filter === 'saved' ? 'active' : ''}">已保存</button>
        </div>
        <button id="cap-select-all" class="link-btn">全选当前 (${mods.length})</button>
        <button id="cap-clear-sel" class="link-btn">清空</button>
      </div>
      <div class="cap-table">
        <div class="cap-row cap-head">
          <input type="checkbox" id="cap-check-all" aria-label="全选" />
          <span>模块</span><span>修订</span><span>状态</span><span>特性 / 说明</span>
        </div>
        ${mods.map(m => {
          const key = CapabilitiesApp.key(m);
          const status = this.modelStatus[m.name];
          const label = status ? SCOPE_LABEL[status] : '未保存';
          return `<div class="cap-row" data-key="${escapeHtml(key)}">
            <input type="checkbox" class="cap-check" data-key="${escapeHtml(key)}" ${this.selected.has(key) ? 'checked' : ''} />
            <span class="mono">${escapeHtml(m.name)}</span>
            <span class="dim mono">${escapeHtml(m.revision ?? '-')}</span>
            <span class="model-scope ${escapeHtml(status ?? 'auto')}">${escapeHtml(label)}</span>
            <span class="dim cap-features" title="${escapeHtml((m.features ?? []).join(', '))}">${escapeHtml(
              m.implemented === false ? '仅 import-only'
                : (m.features ?? []).length ? `features: ${m.features!.join(', ')}` : (m.organization ?? ''))}</span>
          </div>`;
        }).join('') || '<div class="dim" style="padding:8px">无匹配模块</div>'}
      </div>
      <details class="cap-caps">
        <summary>hello / capabilities（${caps.length}）</summary>
        <div class="code-block">${caps.map(x => `<div class="code-line"><span class="code">${escapeHtml(x)}</span></div>`).join('') || '<div class="dim">无匹配项</div>'}</div>
      </details>`;

    el.querySelector<HTMLInputElement>('#cap-check-all')?.addEventListener('change', e => {
      const checked = (e.target as HTMLInputElement).checked;
      mods.forEach(m => checked ? this.selected.add(CapabilitiesApp.key(m)) : this.selected.delete(CapabilitiesApp.key(m)));
      this.renderContent();
    });
    el.querySelectorAll<HTMLInputElement>('.cap-check').forEach(box => {
      box.addEventListener('change', () => {
        const key = box.dataset.key!;
        if (box.checked) this.selected.add(key);
        else this.selected.delete(key);
        this.renderContent();
      });
    });
    el.querySelector('#cap-select-all')?.addEventListener('click', () => {
      mods.forEach(m => this.selected.add(CapabilitiesApp.key(m)));
      this.renderContent();
    });
    el.querySelector('#cap-clear-sel')?.addEventListener('click', () => {
      this.selected.clear();
      this.renderContent();
    });
    el.querySelectorAll<HTMLElement>('#cap-filter button').forEach(btn => {
      btn.addEventListener('click', () => {
        this.filter = btn.dataset.filter as typeof this.filter;
        this.renderContent();
      });
    });
  }

  private async download(): Promise<void> {
    if (this.downloading || !this.selected.size) return;
    const modules = [...this.selected].map(key => {
      const at = key.indexOf('@');
      return at < 0 ? { name: key } : { name: key.slice(0, at), revision: key.slice(at + 1) };
    });
    this.downloading = true;
    this.notice = `正在从设备下载 ${modules.length} 个模块${this.includeDeps ? '及其依赖' : ''}…`;
    this.renderContent();
    try {
      const res = await hostRequest<DownloadResult>('downloadCapabilitiesModules', {
        deviceId: this.deviceId, scope: this.scope, modules, includeDeps: this.includeDeps
      }, {}, 120000);
      this.notice = res.ok && res.data
        ? res.data.message
        : `下载失败：${res.error?.message ?? '未知错误'}`;
      if (res.ok) this.selected.clear();
    } finally {
      this.downloading = false;
      await this.refresh();
    }
  }
}
