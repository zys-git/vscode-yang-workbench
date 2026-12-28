import * as vscode from 'vscode';
import type { Envelope, PanelState, ResultEnvelope } from '@yang-workbench/core/protocol';

export interface PanelHost {
  handlePanelRequest(msg: Envelope): Promise<unknown>;
}

/** VS Code panel view hosting Problems / Changes / Response / Log / YANG models. */
export class StatusPanel implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private state?: PanelState;
  private host?: PanelHost;
  private seq = 0;
  private pendingTab?: string;
  private readonly logs: string[] = [];
  private logTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly ctx: vscode.ExtensionContext) {}

  attachHost(host: PanelHost): void {
    this.host = host;
  }

  /** Buffered mirror of the YANG Workbench OutputChannel into the panel Log tab. */
  pushLog(line: string): void {
    this.logs.push(line);
    if (this.logs.length > 400) this.logs.splice(0, this.logs.length - 400);
    if (this.logTimer) return;
    this.logTimer = setTimeout(() => {
      this.logTimer = undefined;
      this.post('workbenchLogs', this.logs.slice());
    }, 200);
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(vscode.Uri.file(this.ctx.extensionPath), 'dist', 'media')]
    };
    view.webview.html = this.html(view.webview);
    view.onDidDispose(() => { this.view = undefined; });
    view.webview.onDidReceiveMessage(raw => void this.handle(raw as Envelope));
  }

  update(state: PanelState): void {
    this.state = state;
    this.post('panelState', state);
  }

  async focus(): Promise<void> {
    // The view lives in its own panel-area container so it shows up as a tab
    // next to Problems / Output / Terminal when the panel (Ctrl+J) is open.
    try {
      await vscode.commands.executeCommand('workbench.view.extension.yangWorkbench-panel-container');
    } catch {
      // Container command may be unavailable on older builds; the view focus below still works.
    }
    if (!this.view) await vscode.commands.executeCommand('yangWorkbench.panel.focus');
  }

  async focusTab(tab: string): Promise<void> {
    this.pendingTab = tab;
    await this.focus();
    if (this.view) {
      this.post('focusTab', tab);
      this.pendingTab = undefined;
    }
  }

  private async handle(msg: Envelope | undefined): Promise<void> {
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'ready') {
      if (this.state) this.post('panelState', this.state);
      if (this.pendingTab) {
        this.post('focusTab', this.pendingTab);
        this.pendingTab = undefined;
      }
      return;
    }
    if (typeof msg.requestId !== 'string' || !this.host) return;
    let result: ResultEnvelope;
    try {
      result = { requestId: msg.requestId, ok: true, data: await this.host.handlePanelRequest(msg) };
    } catch (err) {
      result = {
        requestId: msg.requestId, ok: false,
        error: { code: 'HOST_ERROR', message: err instanceof Error ? err.message : String(err) }
      };
    }
    await this.view?.webview.postMessage(result);
  }

  private post(type: string, payload: unknown): void {
    if (!this.view) return;
    void this.view.webview.postMessage({ requestId: `panel-host-${++this.seq}`, type, payload });
  }

  private html(webview: vscode.Webview): string {
    const csp = webview.cspSource;
    const script = webview.asWebviewUri(vscode.Uri.joinPath(vscode.Uri.file(this.ctx.extensionPath), 'dist', 'media', 'panel.js'));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(vscode.Uri.file(this.ctx.extensionPath), 'dist', 'media', 'editor.css'));
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${csp}; worker-src blob:; connect-src ${csp} blob: data:; style-src ${csp} 'unsafe-inline'; img-src ${csp} https:;" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<link rel="stylesheet" href="${style}" />
</head>
<body><div id="app"></div><script src="${script}"></script></body>
</html>`;
  }
}
