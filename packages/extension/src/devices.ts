import * as vscode from 'vscode';
import { join } from 'node:path';
import type { AuthKind, DeviceConfig, DeviceSession, ProtocolKind } from '@yang-workbench/core/protocol';
import { WorkbenchLogger, redact } from './logger.js';
import { WorkbenchState } from './state.js';

export { redact };

// Keep native dynamic import() intact in the CJS extension host bundle (lazy adapter loading).
const dynamicImport = new Function('specifier', 'return import(specifier)') as (specifier: string) => Promise<Record<string, unknown>>;

export type DeviceStatus = 'connected' | 'disconnected' | 'connecting' | 'failed' | 'disabled';

/**
 * `SessionClosedError: The server closed the connection` is raised by the framed
 * transport's `end` event (EOF from the peer), not by local SSH keepalive failure.
 * Only classify as local keepalive failure when the cause explicitly says so.
 */
export function classifySessionClose(reason: string, keepaliveSec: number, keepaliveCountMax: number): {
  event: string; summary: string; hint: string;
} {
  const lower = reason.toLowerCase();
  const serverClosed = /the server closed the connection|server closed|connection closed by peer|end of file|\beof\b|远程主机关闭|对端关闭/i.test(reason);
  const keepaliveFailed = /keepalive|heartbeat|unanswered|保活/i.test(lower) && !serverClosed;
  const networkFailed = /etimedout|econnreset|socket hang up|transport error|network|broken pipe|epipe/i.test(lower);
  if (keepaliveFailed) {
    return {
      event: 'SESSION_CLOSED (本端保活失败)',
      summary: '本端 SSH 保活连续无响应，主动判定断链',
      hint: `保活设置 ${keepaliveSec}s×${keepaliveCountMax}；请检查设备是否响应 SSH keepalive、网络丢包或设备 CPU 负载`
    };
  }
  if (serverClosed) {
    return {
      event: 'SESSION_CLOSED (对端关闭连接)',
      summary: '对端服务器 / SSH 服务主动关闭连接（非本端保活失败）',
      hint: keepaliveSec > 0
        ? `保活设置 ${keepaliveSec}s×${keepaliveCountMax}；请检查设备空闲超时（idle-timeout）、SSH 服务日志与网络`
        : '本端保活已禁用（0s）；请检查设备空闲超时（idle-timeout）、SSH 服务日志与网络，必要时设置 yangWorkbench.keepaliveIntervalSec 为 15~30 秒'
    };
  }
  if (networkFailed) {
    return {
      event: 'SESSION_CLOSED (网络/传输中断)',
      summary: '网络或传输层异常导致连接中断',
      hint: `保活设置 ${keepaliveSec > 0 ? `${keepaliveSec}s×${keepaliveCountMax}` : '0s（已禁用）'}；请检查 TCP 连通性、防火墙与设备 SSH 服务日志`
    };
  }
  return {
    event: 'SESSION_CLOSED (会话终止)',
    summary: 'SSH/NETCONF 会话意外终止',
    hint: `保活设置 ${keepaliveSec > 0 ? `${keepaliveSec}s×${keepaliveCountMax}` : '0s（已禁用）'}；请检查设备空闲超时、网络与 SSH 服务日志`
  };
}

export class DeviceTreeItem extends vscode.TreeItem {
  constructor(
    readonly kind: 'device' | 'datastore' | 'capabilities',
    readonly deviceId: string,
    label: string,
    collapsible: vscode.TreeItemCollapsibleState,
    readonly target?: string
  ) {
    super(label, collapsible);
    this.contextValue = kind;
    if (kind === 'device')     this.iconPath = new vscode.ThemeIcon('server');
    else if (kind === 'datastore') this.iconPath = new vscode.ThemeIcon('file-code');
    else this.iconPath = new vscode.ThemeIcon('list-unordered');
  }
}

export class DeviceManager implements vscode.TreeDataProvider<DeviceTreeItem> {
  private readonly changed = new vscode.EventEmitter<DeviceTreeItem | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly connectionChanged = new vscode.EventEmitter<{ deviceId: string; connected: boolean; reason?: string }>();
  readonly onDidChangeConnection = this.connectionChanged.event;
  private readonly sessions = new Map<string, DeviceSession>();
  private readonly statuses = new Map<string, DeviceStatus>();
  private readonly heartbeats = new Map<string, ReturnType<typeof setInterval>>();

  constructor(private readonly ctx: vscode.ExtensionContext, private readonly state: WorkbenchState, private readonly logger: WorkbenchLogger) {
    ctx.subscriptions?.push(this.connectionChanged);
  }

  getSession(deviceId: string): DeviceSession | undefined {
    return this.sessions.get(deviceId);
  }

  getStatus(deviceId: string): DeviceStatus {
    if (this.isLinkDown(deviceId)) return 'disabled';
    return this.statuses.get(deviceId) ?? 'disconnected';
  }

  isLinkDown(deviceId: string): boolean {
    return !!this.state.devices.find(d => d.id === deviceId)?.linkDown;
  }

  getTreeItem(element: DeviceTreeItem): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: DeviceTreeItem): Promise<DeviceTreeItem[]> {
    if (!element) {
      return this.state.devices.map(d => {
        const status = this.getStatus(d.id);
        const icon = { connected: '●', disconnected: '○', connecting: '◐', failed: '✕', disabled: '⊘' }[status];
        const badge = d.protocol === 'netconf' ? 'NC' : 'gNMI';
        const item = new DeviceTreeItem('device', d.id, `${icon} ${d.name} [${badge}${status === 'disabled' ? ' · 断链' : ''}]`,
          status === 'disabled' ? vscode.TreeItemCollapsibleState.None : vscode.TreeItemCollapsibleState.Collapsed);
        item.tooltip = status === 'disabled'
          ? `${d.name} (${d.host}:${d.port}) 已断链（离线模式，阻止连接）；再次点击「断链」可恢复连接`
          : `${d.name} (${d.host}:${d.port}) · 状态 ${status}`;
        return item;
      });
    }
    if (element.kind !== 'device') return [];
    if (this.getStatus(element.deviceId) !== 'connected') return [];
    const device = this.state.devices.find(d => d.id === element.deviceId);
    if (!device) return [];
    const configView = new DeviceTreeItem('datastore', element.deviceId, '配置视图', vscode.TreeItemCollapsibleState.None, '');
    configView.tooltip = device.protocol === 'netconf'
      ? '单击打开配置视图 · NETCONF datastore 合一入口：按设备能力选择 candidate / running / startup（协议 RPC 仍按各自目标下发）'
      : '单击打开配置视图 · gNMI 视图合一入口：CONFIG / STATE / OPERATIONAL';
    configView.command = { command: 'yangWorkbench.openEditor', title: '打开配置视图', arguments: [configView] };
    const caps = new DeviceTreeItem('capabilities', element.deviceId, 'Capabilities', vscode.TreeItemCollapsibleState.None);
    caps.tooltip = '单击打开 Capabilities · 查看设备 hello 能力、支持的 datastore 与 YANG 模块，并可勾选下载模型到指定作用域';
    caps.command = { command: 'yangWorkbench.openCapabilities', title: '打开 Capabilities', arguments: [caps] };
    return [configView, caps];
  }

  refresh(): void {
    this.changed.fire(undefined);
  }

  async connect(deviceId: string): Promise<DeviceSession> {
    const existing = this.sessions.get(deviceId);
    if (existing) return existing;
    const device = this.state.devices.find(d => d.id === deviceId);
    if (!device) throw new Error(`Device not found: ${deviceId}`);
    if (this.isLinkDown(deviceId)) {
      this.logger.warn(device.name, 'CONNECT_BLOCKED', '设备已断链（离线模式），请再次点击「断链」恢复连接');
      throw new Error(`设备 ${device.name} 已断链，请再次点击「断链」恢复连接`);
    }
    if (device.protocol !== 'netconf') throw new Error('gNMI transport is scheduled for V1');
    const started = Date.now();
    const cfg = vscode.workspace.getConfiguration('yangWorkbench');
    const keepaliveIntervalSec = Math.max(0, Number(cfg.get<number>('keepaliveIntervalSec', 0)) || 0);
    const keepaliveIntervalMs = Math.round(keepaliveIntervalSec * 1000);
    const keepaliveCountMax = Math.max(1, Number(cfg.get<number>('keepaliveCountMax', 3)) || 3);
    const keepaliveText = keepaliveIntervalSec > 0
      ? `${keepaliveIntervalSec}s×${keepaliveCountMax}`
      : '0s（已禁用）';
    this.logger.connectStart(device);
    this.logger.connectPhase(device.name, 'KEEPALIVE_CONFIG', `keepalive=${keepaliveText} · 如需保活请将 yangWorkbench.keepaliveIntervalSec 设为大于 0 的秒数`);
    this.statuses.set(deviceId, 'connecting');
    this.refresh();
    try {
      const adapterPath = join(this.ctx.extensionPath, 'dist', 'transport-netconf.cjs');
      this.logger.connectPhase(device.name, 'ADAPTER_LOAD', adapterPath);
      const adapter = await dynamicImport(adapterPath);
      this.logger.connectPhase(device.name, 'ADAPTER_READY', `${Date.now() - started}ms`);
      const createNetconfSession = adapter.createNetconfSession as (opts: unknown) => Promise<DeviceSession>;
      const session = await createNetconfSession({
        device,
        secrets: {
          getPassword: () => this.state.getSecret(deviceId, 'password'),
          getPrivateKey: () => this.state.getSecret(deviceId, 'privateKey'),
          getPassphrase: () => this.state.getSecret(deviceId, 'passphrase')
        },
        verifyHostKey: (info: { host: string; port: number; fingerprint: string }) => this.verifyHostKey(device, info),
        onMessage: (direction: 'send' | 'receive', xml: string) => {
          this.logger.rpc(device.name, direction === 'send' ? 'SEND' : 'RECV', xml);
        },
        onPhase: (phase: string, detail?: string) => this.logger.connectPhase(device.name, phase, detail),
        onTiming: (operation: string, durationMs: number, ok: boolean) =>
          this.logger.info(device.name, `RPC_${operation.toUpperCase()}`, `${durationMs}ms · ${ok ? 'ok' : 'failed'}`),
        onWarning: (detail: string) => this.logger.warn(device.name, 'SESSION_WARNING', detail),
        onClosed: (reason: string, stats?: { startedAt?: number; sent?: number; received?: number; lastActivityAt?: number }) => {
          // Intentional disconnect removes the session before close(), so this is unexpected.
          if (this.sessions.get(deviceId) !== session) return;
          this.stopHeartbeat(deviceId);
          this.sessions.delete(deviceId);
          this.statuses.set(deviceId, this.isLinkDown(deviceId) ? 'disabled' : 'disconnected');
          if (this.sessions.size === 0) this.state.setStatus({ connected: false, modules: undefined });
          const closedAt = Date.now();
          const uptime = Math.round((closedAt - (stats?.startedAt ?? started)) / 1000);
          const idle = stats?.lastActivityAt ? Math.round((closedAt - stats.lastActivityAt) / 1000) : undefined;
          const classify = classifySessionClose(reason, keepaliveIntervalSec, keepaliveCountMax);
          const detail = `${classify.summary} · 原始原因：${reason} · 已连接 ${uptime}s` +
            (idle !== undefined ? ` · 最后收发在 ${idle}s 前（发送 ${stats?.sent ?? 0} / 接收 ${stats?.received ?? 0} 条）` : '') +
            ` · keepalive=${keepaliveText} · ${classify.hint}`;
          this.logger.error(device.name, classify.event, detail);
          void vscode.window.showWarningMessage(
            `设备 ${device.name} 的 SSH/NETCONF 会话断开：${classify.summary}。详情见「输出 → YANG Workbench」`
          );
          this.connectionChanged.fire({ deviceId, connected: false, reason: `${classify.summary}：${reason}` });
          this.refresh();
        },
        keepaliveIntervalMs,
        keepaliveCountMax
      });
      this.sessions.set(deviceId, session);
      this.statuses.set(deviceId, 'connected');
      this.state.setStatus({ connected: true, protocol: device.protocol });
      this.refresh();
      this.connectionChanged.fire({ deviceId, connected: true });
      this.logger.connectSuccess(device.name, Date.now() - started,
        `SSH/TCP established · NETCONF hello & host key verified · keepalive=${keepaliveText}`);
      const timer = setInterval(() => {
        if (this.sessions.get(deviceId) !== session) { this.stopHeartbeat(deviceId); return; }
        this.logger.info(device.name, 'SESSION_ALIVE',
          `uptime=${Math.round((Date.now() - started) / 1000)}s · keepalive=${keepaliveText}`);
      }, 60_000);
      this.heartbeats.set(deviceId, timer);
      void session.capabilities().then(caps => {
        this.logger.connectPhase(device.name, 'CAPABILITIES',
          `${caps.capabilities.length} capabilities · ${caps.datastores.join('/') || '-'} · ${caps.modules.length} modules`);
      }).catch(err => this.logger.warn(device.name, 'CAPABILITIES_UNAVAILABLE', String(err)));
      return session;
    } catch (err) {
      this.statuses.set(deviceId, 'failed');
      this.logger.connectError(device.name, Date.now() - started, err);
      this.connectionChanged.fire({ deviceId, connected: false, reason: err instanceof Error ? err.message : String(err) });
      this.refresh();
      throw err;
    }
  }

  /** Native modal host-key confirmation; no "ignore verification" escape hatch. */
  private async verifyHostKey(device: DeviceConfig, info: { host: string; port: number; fingerprint: string }): Promise<boolean> {
    const trusted = this.state.findTrusted(info.host, info.port);
    if (trusted) {
      if (trusted.fingerprint === info.fingerprint) {
        this.logger.connectPhase(device.name, 'HOST_KEY_VERIFIED', `${info.fingerprint} (pinned)`);
        return true;
      }
      this.logger.error(device.name, 'HOST_KEY_MISMATCH', `pinned=${trusted.fingerprint} received=${info.fingerprint}`);
      await vscode.window.showErrorMessage(
        `主机密钥不匹配：${device.name} (${info.host}:${info.port})。已固定 ${trusted.fingerprint}，本次为 ${info.fingerprint}。连接已拒绝。`,
        { modal: true }
      );
      return false;
    }
    const choice = await vscode.window.showWarningMessage(
      `首次连接 ${device.name} (${info.host}:${info.port})\nSSH host key fingerprint (${info.fingerprint})\n请核对指纹后决定是否信任并固定此密钥。`,
      { modal: true },
      '信任并固定此密钥',
      '取消'
    );
    if (choice !== '信任并固定此密钥') {
      this.logger.warn(device.name, 'HOST_KEY_REJECTED', info.fingerprint);
      return false;
    }
    await this.state.trustHost(info.host, info.port, info.fingerprint);
    this.logger.connectPhase(device.name, 'HOST_KEY_PINNED', info.fingerprint);
    return true;
  }

  private stopHeartbeat(deviceId: string): void {
    const timer = this.heartbeats.get(deviceId);
    if (timer) {
      clearInterval(timer);
      this.heartbeats.delete(deviceId);
    }
  }

  async disconnect(deviceId: string, reason = '手动断开'): Promise<void> {
    const device = this.state.devices.find(d => d.id === deviceId);
    const started = Date.now();
    const session = this.sessions.get(deviceId);
    this.stopHeartbeat(deviceId);
    // Update state and notify UIs before closing: <close-session> can hang on a dead peer,
    // and the connection indicator must flip to Disconnected immediately.
    this.sessions.delete(deviceId);
    this.statuses.set(deviceId, this.isLinkDown(deviceId) ? 'disabled' : 'disconnected');
    if (this.sessions.size === 0) this.state.setStatus({ connected: false, modules: undefined });
    this.logger.disconnect(device?.name ?? deviceId, `${reason} · ${Date.now() - started}ms`);
    this.connectionChanged.fire({ deviceId, connected: false, reason });
    this.refresh();
    if (session) {
      try {
        await session.close();
      } catch (err) {
        this.logger.error(device?.name ?? deviceId, 'CLOSE_FAILED', err);
      }
      this.logger.info(device?.name ?? deviceId, 'SESSION_CLOSE_DONE', `${reason} · ${Date.now() - started}ms`);
    }
  }

  /** Manual link-down/offline switch: persists across reloads and blocks reconnection. */
  async toggleLinkDown(deviceId: string): Promise<boolean> {
    const device = this.state.devices.find(d => d.id === deviceId);
    if (!device) return false;
    const next = !device.linkDown;
    if (next) await this.disconnect(deviceId, '手动断链');
    await this.state.addDevice({ ...device, linkDown: next });
    this.logger.linkSwitch(device, next);
    this.statuses.set(deviceId, next ? 'disabled' : 'disconnected');
    if (next) this.connectionChanged.fire({ deviceId, connected: false, reason: '手动断链' });
    this.refresh();
    return next;
  }

  async disconnectAll(): Promise<void> {
    for (const id of [...this.sessions.keys()]) await this.disconnect(id);
  }

  async createDevice(): Promise<void> {
    const name = await vscode.window.showInputBox({ prompt: '设备名称', placeHolder: 'sr1' });
    if (!name) return;
    const protocol: ProtocolKind = 'netconf'; // 当前版本仅支持 NETCONF
    const host = await vscode.window.showInputBox({ prompt: '主机地址', value: '127.0.0.1' });
    if (!host) return;
    const portStr = await vscode.window.showInputBox({ prompt: '端口（NETCONF 默认 830）', value: '830' });
    if (!portStr) return;
    const username = await vscode.window.showInputBox({ prompt: '用户名', value: 'admin' });
    if (!username) return;
    const auth = (await vscode.window.showQuickPick(['password', 'privateKey'], { placeHolder: '认证方式' })) as AuthKind | undefined;
    if (!auth) return;
    const secretField = auth === 'password' ? '密码' : '私钥内容（PEM）';
    const secret = await vscode.window.showInputBox({ prompt: `输入${secretField}（仅存 SecretStorage）`, password: true });
    if (secret === undefined) return;

    const id = `${name}-${Date.now().toString(36)}`;
    const device: DeviceConfig = {
      id, name, protocol, host, port: Number(portStr) || 830, username, auth
    };
    await this.state.addDevice(device);
    await this.state.setSecret(id, auth === 'password' ? 'password' : 'privateKey', secret);
    this.refresh();
    vscode.window.showInformationMessage(`已创建设备 ${name}（凭据仅存 SecretStorage）`);
  }

  async editDevice(deviceId: string): Promise<void> {
    const device = this.state.devices.find(d => d.id === deviceId);
    if (!device) return;
    const host = await vscode.window.showInputBox({ prompt: '主机地址', value: device.host });
    if (!host) return;
    const portStr = await vscode.window.showInputBox({ prompt: '端口', value: String(device.port) });
    if (!portStr) return;
    const username = await vscode.window.showInputBox({ prompt: '用户名', value: device.username });
    if (!username) return;
    const secret = await vscode.window.showInputBox({ prompt: '新密码/私钥（留空保持不变，仅存 SecretStorage）', password: true });
    await this.state.addDevice({ ...device, host, port: Number(portStr) || device.port, username });
    if (secret) await this.state.setSecret(deviceId, device.auth === 'password' ? 'password' : 'privateKey', secret);
    this.refresh();
  }

  async deleteDevice(deviceId: string): Promise<void> {
    const device = this.state.devices.find(d => d.id === deviceId);
    if (!device) return;
    const choice = await vscode.window.showWarningMessage(`删除设备 ${device.name}？`, { modal: true }, '删除');
    if (choice !== '删除') return;
    await this.disconnect(deviceId);
    await this.state.removeDevice(deviceId);
    this.refresh();
  }
}

