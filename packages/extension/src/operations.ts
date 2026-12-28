import * as vscode from 'vscode';
import type { HistoryEntry } from '@yang-workbench/core/protocol';
import type { ActiveOperation, WorkbenchState } from './state.js';

/** Sidebar webview hosting the Operation Log: running tasks + completed history, filterable. */
export class OperationsView implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private seq = 0;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly state: WorkbenchState,
    private readonly openResponse: (responseId: string) => Promise<void>
  ) {
    state.onDidChangeHistory(() => this.schedulePush());
    state.onDidChangeActiveOps(() => this.schedulePush());
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(vscode.Uri.file(this.ctx.extensionPath), 'dist', 'media')]
    };
    view.webview.html = this.html(view.webview);
    view.onDidDispose(() => { this.view = undefined; });
    view.webview.onDidReceiveMessage(raw => void this.handle(raw as { type?: string; requestId?: string; payload?: { responseId?: string } }));
    this.push();
  }

  private schedulePush(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.push();
    }, 80);
  }

  private push(): void {
    if (!this.view) return;
    const payload: { activeOps: ActiveOperation[]; history: HistoryEntry[] } = {
      activeOps: this.state.operations,
      history: this.state.history
    };
    void this.view.webview.postMessage({ requestId: `ops-host-${++this.seq}`, type: 'operations', payload });
  }

  private async handle(msg: { type?: string; requestId?: string; payload?: { responseId?: string } }): Promise<void> {
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'ready') return this.push();
    if (msg.type === 'openResponse' && msg.payload?.responseId) {
      await this.openResponse(msg.payload.responseId);
    }
  }

  private html(webview: vscode.Webview): string {
    const csp = webview.cspSource;
    const script = webview.asWebviewUri(vscode.Uri.joinPath(vscode.Uri.file(this.ctx.extensionPath), 'dist', 'media', 'operations.js'));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(vscode.Uri.file(this.ctx.extensionPath), 'dist', 'media', 'editor.css'));
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${csp}; style-src ${csp} 'unsafe-inline';" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<link rel="stylesheet" href="${style}" />
</head>
<body><div id="app"></div><script src="${script}"></script></body>
</html>`;
  }
}
