import type { Envelope, ResultEnvelope, WorkerRequest, WorkerResponse } from '@yang-workbench/core/protocol';

export interface VsCodeApi {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
}

declare global {
  function acquireVsCodeApi(): VsCodeApi;
}

export const vscode: VsCodeApi = acquireVsCodeApi();

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

let seq = 0;
const pending = new Map<string, { resolve: (r: ResultEnvelope) => void; timer: ReturnType<typeof setTimeout> }>();

export function hostRequest<T = unknown>(type: string, payload: unknown, identity: { sessionKey?: string; responseId?: string }, timeoutMs = 30000): Promise<ResultEnvelope<T>> {
  const requestId = `ui-${++seq}-${Date.now()}`;
  const envelope: Envelope = { requestId, type, ...identity, payload };
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      pending.delete(requestId);
      resolve({ requestId, ok: false, error: { code: 'TIMEOUT', message: `请求 ${type} 超时（${Math.round(timeoutMs / 1000)}s），请检查对话框是否仍打开` } });
    }, timeoutMs);
    pending.set(requestId, { resolve: r => resolve(r as ResultEnvelope<T>), timer });
    vscode.postMessage(envelope);
  });
}

window.addEventListener('message', (event: MessageEvent) => {
  const msg = event.data as Partial<ResultEnvelope> | undefined;
  if (!msg || typeof msg.requestId !== 'string') return;
  const entry = pending.get(msg.requestId);
  if (!entry) return;
  clearTimeout(entry.timer);
  pending.delete(msg.requestId);
  entry.resolve(msg as ResultEnvelope);
});

export class WorkerClient {
  private worker?: Worker;
  private seq = 0;
  private readonly pending = new Map<string, { resolve: (r: WorkerResponse) => void; reject: (e: Error) => void }>();

  async init(workerUri: string): Promise<void> {
    if (this.worker) return;
    const res = await fetch(workerUri);
    if (!res.ok) throw new Error(`Worker fetch failed: ${res.status}`);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const worker = new Worker(url);
    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const msg = event.data;
      const entry = this.pending.get(msg.requestId);
      if (!entry) return;
      this.pending.delete(msg.requestId);
      if (msg.ok) entry.resolve(msg);
      else entry.reject(new Error(msg.error?.message ?? 'Worker error'));
    };
    this.worker = worker;
  }

  request<T = unknown>(type: string, payload?: unknown): Promise<T> {
    if (!this.worker) return Promise.reject(new Error('WORKER_NOT_READY'));
    const requestId = `w-${++this.seq}`;
    const req: WorkerRequest = { requestId, type, payload };
    return new Promise<T>((resolve, reject) => {
      this.pending.set(requestId, {
        resolve: r => resolve(r.data as T),
        reject
      });
      this.worker!.postMessage(req);
    });
  }

  dispose(): void {
    this.worker?.terminate();
    this.worker = undefined;
  }
}
