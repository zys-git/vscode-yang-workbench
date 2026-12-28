import { describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({
  ViewColumn: { One: 1, Two: 2 },
  Uri: { file: (p: string) => ({ fsPath: p }) }
}));

import { WebviewHost } from '../src/webviews.js';

function setup(commitImpl: (text: string, options?: unknown) => Promise<void>) {
  const posted: any[] = [];
  const panel: any = { webview: { postMessage: (m: any) => { posted.push(m); } } };
  const state: any = {
    devices: { find: () => ({ id: 'dev', name: 'Dev' }) },
    addHistory: async (entry: any) => entry,
    dataElements: () => [],
    mergeStateTree: async () => '',
    deviceLabel: () => 'Dev',
    setStatus: () => undefined,
    beginOperation: () => 'op-1',
    endOperation: () => undefined
  };
  const devices: any = { getSession: () => ({ commit: commitImpl }) };
  const schemas: any = { buildBundle: async () => ({ revision: 'r1', modules: {} }) };
  const logger: any = { appendLine: () => undefined, warn: () => undefined };
  const host = new WebviewHost({ subscriptions: [] } as any, state, devices, schemas, logger);
  (host as any).editors.set('dev:running', panel);
  (host as any).meta.set(panel, {
    role: 'editor',
    sessionKey: 'dev:running',
    init: { deviceId: 'dev', schemaBundle: { revision: 'r1', modules: {} } },
    ready: true,
    queue: []
  });
  return { host, panel, posted };
}

const envelope = (type: string, payload: unknown) => ({
  requestId: 'req-1', type, sessionKey: 'dev:running', payload
} as any);

describe('post-commit state tree update', () => {
  it('broadcasts stateRefreshRequest after a successful commit', async () => {
    const { host, panel, posted } = setup(async () => undefined);
    await (host as any).handleMessage(panel, envelope('commit', { text: '<system/>' }));
    const result = posted.find(m => m.requestId === 'req-1');
    expect(result).toMatchObject({ ok: true, data: { ok: true, message: '已下发' } });
    const types = posted.map(m => m.type);
    expect(types).toContain('responseRecord');
    expect(types).toContain('commitResult');
    expect(types).toContain('stateRefreshRequest');
    expect(posted.find(m => m.type === 'commitResult').payload.ok).toBe(true);
    expect(posted.find(m => m.type === 'stateRefreshRequest').payload.reason).toBe('commit');
    expect(types.indexOf('stateRefreshRequest')).toBeGreaterThan(types.indexOf('commitResult'));
  });

  it('does not trigger stateRefreshRequest when commit fails', async () => {
    const { host, panel, posted } = setup(async () => { throw new Error('rpc-error'); });
    await (host as any).handleMessage(panel, envelope('commit', { text: '<system/>' }));
    expect(posted.find(m => m.requestId === 'req-1')).toMatchObject({ ok: false });
    expect(posted.map(m => m.type)).not.toContain('stateRefreshRequest');
  });
});
