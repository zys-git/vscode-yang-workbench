import * as vscode from 'vscode';
import type { DeviceConfig } from '@yang-workbench/core/protocol';

export type LogLevel = 'INFO' | 'WARN' | 'ERROR' | 'SEND' | 'RECV';

/** Minimal sink shared by DeviceManager, SchemaManager and WebviewHost. */
export interface LogSink {
  appendLine(line: string): void;
}

/** Redacts credentials from any XML/text before it reaches a log sink. */
export function redact(xml: string): string {
  return xml
    .replace(/(<password>|<privateKey>|<passphrase>)[^<]*(<\/password>|<\/privateKey>|<\/passphrase>)/gi, '$1***$2')
    .replace(/(password\s*[:=]\s*["']?)[^"'\s,}]+/gi, '$1***');
}

function stamp(): string {
  const now = new Date();
  const pad = (n: number, width = 2) => String(n).padStart(width, '0');
  return `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)}`;
}

function dayKey(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

/**
 * Structured workbench log: OutputChannel + daily rolling file in globalStorage,
 * plus an in-memory ring buffer for the VS Code panel view.
 */
export class WorkbenchLogger {
  private readonly channel: vscode.OutputChannel;
  private readonly logDir: vscode.Uri;
  private readonly recent: string[] = [];
  private readonly buffer: string[] = [];
  private pending: Promise<void> = Promise.resolve();
  private timer?: ReturnType<typeof setTimeout>;
  private readonly maxRecent = 400;
  private readonly listeners = new Set<(line: string) => void>();

  constructor(ctx: vscode.ExtensionContext) {
    this.channel = vscode.window.createOutputChannel('YANG Workbench');
    this.logDir = vscode.Uri.joinPath(ctx.globalStorageUri, 'logs');
    ctx.subscriptions.push(this.channel);
  }

  /** Mirrors every OutputChannel line into the VS Code panel view in real time. */
  onLine(listener: (line: string) => void): vscode.Disposable {
    this.listeners.add(listener);
    return new vscode.Disposable(() => this.listeners.delete(listener));
  }

  /** Compatible with the vscode.OutputChannel call sites across managers. */
  appendLine(line: string): void {
    this.write('INFO', line);
  }

  show(preserveFocus = false): void {
    this.channel.show(preserveFocus);
  }

  get logFileUri(): vscode.Uri {
    return vscode.Uri.joinPath(this.logDir, `yang-workbench-${dayKey()}.log`);
  }

  getRecent(limit = 100): string[] {
    return this.recent.slice(-limit);
  }

  info(device: string | undefined, event: string, detail = ''): void {
    this.write('INFO', `[${device ?? 'workbench'}] ${event}${detail ? ` · ${detail}` : ''}`);
  }

  warn(device: string | undefined, event: string, detail = ''): void {
    this.write('WARN', `[${device ?? 'workbench'}] ${event}${detail ? ` · ${detail}` : ''}`);
  }

  error(device: string | undefined, event: string, err: unknown): void {
    const text = err instanceof Error ? `${err.message}${err.stack ? ` | ${err.stack.split('\n').slice(0, 3).join(' ')}` : ''}` : String(err);
    this.write('ERROR', `[${device ?? 'workbench'}] ${event} · ${text}`);
  }

  connectStart(device: DeviceConfig): void {
    this.info(device.name, 'CONNECT_START',
      `protocol=${device.protocol} target=${device.host}:${device.port} username=${device.username} auth=${device.auth} timeout=${device.rpcTimeoutMs ?? 30000}ms`);
  }

  connectPhase(device: string, phase: string, detail = ''): void {
    this.info(device, `CONNECT_${phase}`, detail);
  }

  connectSuccess(device: string, durationMs: number, detail: string): void {
    this.info(device, 'CONNECT_OK', `${durationMs}ms · ${detail}`);
  }

  connectError(device: string, durationMs: number, err: unknown): void {
    this.error(device, `CONNECT_FAILED (${durationMs}ms)`, err);
  }

  disconnect(device: string, reason: string): void {
    this.info(device, 'DISCONNECT', reason);
  }

  linkSwitch(device: DeviceConfig, linkDown: boolean): void {
    this.info(device.name, linkDown ? 'LINK_DOWN' : 'LINK_UP',
      `手动${linkDown ? '断开链路（离线模式，阻止自动重连）' : '恢复链路'} · ${device.host}:${device.port}`);
  }

  rpc(device: string, direction: 'SEND' | 'RECV', xml: string): void {
    const cleaned = redact(xml).replace(/\s+/g, ' ').trim();
    const id = /message-id=["']([^"']+)["']/.exec(cleaned)?.[1];
    const snippet = cleaned.length > 4000 ? `${cleaned.slice(0, 4000)}…(truncated ${cleaned.length} chars)` : cleaned;
    this.write(direction, `[${device}] ${direction}${id ? ` message-id=${id}` : ''} (${cleaned.length} chars) ${snippet}`);
  }

  private write(level: LogLevel, message: string): void {
    const line = `${stamp()} [${level}] ${message}`;
    this.recent.push(line);
    if (this.recent.length > this.maxRecent) this.recent.splice(0, this.recent.length - this.maxRecent);
    this.channel.appendLine(line);
    for (const listener of this.listeners) listener(line);
    this.buffer.push(line);
    if (this.buffer.length >= 10) this.flush();
    else if (!this.timer) this.timer = setTimeout(() => this.flush(), 500);
  }

  private flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const chunk = this.buffer.splice(0);
    if (!chunk.length) return;
    const uri = this.logFileUri;
    this.pending = this.pending.then(async () => {
      await vscode.workspace.fs.createDirectory(this.logDir);
      let previous = '';
      try {
        previous = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
      } catch {
        // File does not exist yet.
      }
      await vscode.workspace.fs.writeFile(uri, Buffer.from(previous + chunk.join('\n') + '\n', 'utf8'));
    }).catch(() => undefined);
  }
}
