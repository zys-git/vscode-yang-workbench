import { describe, expect, it, beforeEach, vi } from 'vitest';

const h = vi.hoisted(() => ({
  quickPickQueue: [] as unknown[],
  quickPickCalls: [] as Array<{ items: any[]; options: any }>,
  openDialogQueue: [] as unknown[][],
  openDialogCalls: [] as any[],
  messages: [] as Array<{ level: string; text: string }>,
  warningChoice: undefined as string | undefined,
  textDocumentsOpened: [] as string[],
  files: new Map<string, string>(),
  savedModules: [] as any[],
  createDirectoryCalls: 0,
  logs: [] as string[]
}));

vi.mock('vscode', () => {
  class EventEmitter<T> {
    private readonly listeners: Array<(e: T) => void> = [];
    readonly event = (fn: (e: T) => void) => {
      this.listeners.push(fn);
      return { dispose: () => undefined };
    };
    fire(value: T): void {
      for (const fn of this.listeners) fn(value);
    }
    dispose(): void { /* noop */ }
  }
  class TreeItem {
    description?: string;
    tooltip?: string;
    iconPath?: unknown;
    contextValue?: string;
    constructor(readonly label: string, readonly collapsibleState?: number) {}
  }
  class ThemeIcon {
    constructor(readonly id: string) {}
  }
  const uri = (fsPath: string) => ({ fsPath, scheme: 'file', path: fsPath, toString: () => `file://${fsPath}` });
  return {
    TreeItem,
    ThemeIcon,
    EventEmitter,
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    FileType: { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 },
    QuickPickItemKind: { Separator: -1, Default: 0 },
    Uri: {
      file: uri,
      joinPath: (base: { fsPath: string }, ...parts: string[]) => uri([base.fsPath, ...parts].join('/'))
    },
    window: {
      showQuickPick: async (items: any[], options: any) => {
        h.quickPickCalls.push({ items, options });
        const next = h.quickPickQueue.shift();
        return typeof next === 'function' ? (next as (list: any[]) => any)(items) : next;
      },
      showOpenDialog: async (options: any) => {
        h.openDialogCalls.push(options);
        return h.openDialogQueue.shift() ?? [];
      },
      showInformationMessage: async (text: string) => {
        h.messages.push({ level: 'info', text });
        return undefined;
      },
      showWarningMessage: async (text: string) => {
        h.messages.push({ level: 'warn', text });
        return h.warningChoice;
      },
      showErrorMessage: async (text: string) => {
        h.messages.push({ level: 'error', text });
        return undefined;
      },
      showTextDocument: async (doc: { uri: { fsPath: string } }) => {
        h.textDocumentsOpened.push(doc.uri.fsPath);
        return { selection: undefined, revealRange: () => undefined };
      }
    },
    workspace: {
      fs: {
        stat: async (u: { fsPath: string }) => ({ type: u.fsPath.endsWith('/dir') ? 2 : 1 }),
        readFile: async (u: { fsPath: string }) => Buffer.from(h.files.get(u.fsPath) ?? '', 'utf8'),
        writeFile: async () => undefined,
        createDirectory: async () => { h.createDirectoryCalls++; },
        delete: async () => undefined
      },
      getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }),
      openTextDocument: async (u: { fsPath: string }) => ({ uri: u })
    }
  };
});

import { DeviceManager, classifySessionClose, redact } from '../src/devices.js';
import { SchemaManager, type SchemaScope } from '../src/schemas.js';
import type { ImportOutcome } from '@yang-workbench/core/protocol';

const GOOD_A = `module good-a {
  yang-version 1.1;
  namespace "urn:test:good-a";
  prefix ga;
  revision 2024-01-01;
  container a { leaf x { type string; } }
}
`;

const GOOD_B = `module good-b {
  yang-version 1.1;
  namespace "urn:test:good-b";
  prefix gb;
  revision 2024-01-01;
  container b { leaf y { type string; } }
}
`;

const BROKEN = `module broken {
  yang-version 1.1;
  namespace "urn:test:broken";
  prefix br;
  leaf z { type string }
}
`;

const MISSING_DEP = `module needs-missing {
  yang-version 1.1;
  namespace "urn:test:needs-missing";
  prefix nm;
  import nope { prefix n; }
  leaf z { type string; }
}
`;

const device = { id: 'dev1', name: 'dev1' } as never;

async function createManager(options?: {
  modules?: any[];
  session?: unknown;
  files?: Record<string, string>;
}): Promise<SchemaManager> {
  const fakeState = {
    manualDirs: [],
    devices: [{ id: 'dev1', name: 'dev1' }],
    loadManualModules: async () => options?.modules ?? [],
    saveManualModules: async (mods: any[]) => { h.savedModules = mods; },
    addManualDir: async () => undefined,
    setStatus: () => undefined
  } as never;
  const logger = { appendLine: (line: string) => h.logs.push(line) } as never;
  const devices = { getSession: () => options?.session } as never;
  const ctx = { globalStorageUri: { fsPath: '/tmp/yw-test-global' } } as never;
  if (options?.files) {
    for (const [p, text] of Object.entries(options.files)) h.files.set(p, text);
  }
  const manager = new SchemaManager(ctx, fakeState, devices, logger);
  await manager.init();
  return manager;
}

function reset(): void {
  h.quickPickQueue = [];
  h.quickPickCalls = [];
  h.openDialogQueue = [];
  h.openDialogCalls = [];
  h.messages = [];
  h.warningChoice = undefined;
  h.textDocumentsOpened = [];
  h.files = new Map();
  h.savedModules = [];
  h.logs = [];
}

function pickBy(predicate: (item: any) => boolean) {
  return (items: any[]) => items.find(predicate);
}

describe('SchemaManager import flow', () => {
  beforeEach(reset);

  it('uses a multi-select file dialog (no folder flag) and imports all selected modules as non-override', async () => {
    const manager = await createManager();
    h.files.set('/yang/good-a.yang', GOOD_A);
    h.files.set('/yang/good-b.yang', GOOD_B);
    h.openDialogQueue.push([{ fsPath: '/yang/good-a.yang' }, { fsPath: '/yang/good-b.yang' }].map(p => ({ ...p })));
    h.quickPickQueue.push({ mode: 'files' } as never);
    h.quickPickQueue.push(pickBy(i => i.action === 'confirm'));

    const outcome = await manager.importFiles('device', 'dev1', { quiet: true });
    expect(outcome.status).toBe('imported');
    expect((outcome as ImportOutcome).imported).toBe(2);

    const dialog = h.openDialogCalls[0];
    expect(dialog.canSelectMany).toBe(true);
    expect(dialog.canSelectFiles).toBe(true);
    expect(dialog.canSelectFolders).toBe(false);
    expect(dialog.filters['YANG 模型']).toEqual(['yang', 'yin', 'zip']);

    expect(h.savedModules.map(m => m.name).sort()).toEqual(['good-a', 'good-b']);
    expect(h.savedModules.every(m => m.override === false && m.scope === 'device' && m.deviceId === 'dev1')).toBe(true);
  });

  it('keeps the precheck report open when a non-action row is selected, then imports on confirm', async () => {
    const manager = await createManager();
    h.files.set('/yang/good-a.yang', GOOD_A);
    h.openDialogQueue.push([{ fsPath: '/yang/good-a.yang' }]);
    h.quickPickQueue.push({ mode: 'files' } as never);
    // First click: the informational "可解析模块" row (no action, no file). Must loop, not cancel.
    h.quickPickQueue.push(pickBy(i => typeof i.label === 'string' && i.label.startsWith('$(info)')));
    h.quickPickQueue.push(pickBy(i => i.action === 'confirm'));

    const outcome = await manager.importFiles('device', 'dev1', { quiet: true });
    expect(outcome.status).toBe('imported');
    expect(h.quickPickCalls).toHaveLength(3); // mode picker + 2 report shows
    expect(h.quickPickCalls[2].options.ignoreFocusOut).toBe(true);
    expect(h.savedModules.map(m => m.name)).toEqual(['good-a']);
  });

  it('jumps to the diagnostic source and excludes broken modules from import', async () => {
    const manager = await createManager();
    h.files.set('/yang/good-a.yang', GOOD_A);
    h.files.set('/yang/broken.yang', BROKEN);
    h.openDialogQueue.push([{ fsPath: '/yang/good-a.yang' }, { fsPath: '/yang/broken.yang' }]);
    h.quickPickQueue.push({ mode: 'files' } as never);
    h.quickPickQueue.push(pickBy(i => typeof i.label === 'string' && i.label.includes('syntax-error')));
    h.quickPickQueue.push(pickBy(i => i.action === 'confirm'));

    const outcome = await manager.importFiles('device', 'dev1', { quiet: true });
    expect(outcome.status).toBe('imported');
    expect(outcome.imported).toBe(1);
    expect(h.textDocumentsOpened).toEqual(['/yang/broken.yang']);
    expect(h.savedModules.map(m => m.name)).toEqual(['good-a']);
  });

  it('imports a module with external dependencies and reports them as warnings', async () => {
    const manager = await createManager();
    h.files.set('/yang/needs-missing.yang', MISSING_DEP);
    h.openDialogQueue.push([{ fsPath: '/yang/needs-missing.yang' }]);
    h.quickPickQueue.push({ mode: 'files' } as never);
    h.quickPickQueue.push(pickBy(i => i.action === 'confirm'));

    const outcome = await manager.importFiles('device', 'dev1', { quiet: true });
    expect(outcome.status).toBe('imported');
    expect(outcome.imported).toBe(1);
    expect(outcome.result?.missingDeps.length).toBeGreaterThan(0);
    expect(outcome.result?.diagnostics.every(d => d.severity !== 'error')).toBe(true);
    expect(h.savedModules.map(m => m.name)).toEqual(['needs-missing']);
  });

  it('resolves dependencies from global / workspace modules and prints precheck diagnostics to output', async () => {
    const DEP = `module nope {
      yang-version 1.1;
      namespace "urn:test:nope";
      prefix n;
      leaf b { type string; }
    }`;
    const manager = await createManager({
      modules: [
        { name: 'nope', revision: '2025-01-01', text: DEP, source: '/global/nope.yang', scope: 'global', deviceId: undefined, enabled: true }
      ]
    });
    h.files.set('/yang/needs-missing.yang', MISSING_DEP);
    h.openDialogQueue.push([{ fsPath: '/yang/needs-missing.yang' }]);
    h.quickPickQueue.push({ mode: 'files' } as never);
    h.quickPickQueue.push(pickBy(i => i.action === 'confirm'));

    const outcome = await manager.importFiles('device', 'dev1', { quiet: true });
    expect(outcome.status).toBe('imported');
    expect(outcome.result?.missingDeps ?? []).toEqual([]);
    expect(outcome.result?.satisfiedDeps).toContain('nope');
    expect(h.logs.some(l => l.startsWith('[IMPORT_PRECHECK]') && l.includes('依赖 nope 已由全局'))).toBe(true);
    expect(h.logs.some(l => l.includes('预检完成'))).toBe(true);
  });

  it('prints syntax error diagnostics to the YANG Workbench output channel', async () => {
    const manager = await createManager();
    h.files.set('/yang/broken.yang', 'module broken { namespace "urn:x:broken"; prefix b; leaf a { type string } }');
    h.openDialogQueue.push([{ fsPath: '/yang/broken.yang' }]);
    h.quickPickQueue.push({ mode: 'files' } as never);
    h.quickPickQueue.push(pickBy(i => i.action === 'confirm'));

    const outcome = await manager.importFiles('device', 'dev1', { quiet: true });
    expect(outcome.status).toBe('failed');
    expect(h.logs.some(l => l.startsWith('[IMPORT_PRECHECK] ERROR') && l.includes('broken.yang'))).toBe(true);
    expect(h.logs.some(l => l.startsWith('[IMPORT_FAILED]'))).toBe(true);
  });

  it('returns cancelled with explicit cancel selection and does not persist', async () => {
    const manager = await createManager();
    h.files.set('/yang/good-a.yang', GOOD_A);
    h.openDialogQueue.push([{ fsPath: '/yang/good-a.yang' }]);
    h.quickPickQueue.push({ mode: 'files' } as never);
    h.quickPickQueue.push(pickBy(i => i.action === 'cancel'));

    const outcome = await manager.importFiles('device', 'dev1', { quiet: true });
    expect(outcome.status).toBe('cancelled');
    expect(h.savedModules).toEqual([]);
  });

  it('uses a folder-only dialog in directory mode', async () => {
    const manager = await createManager();
    h.openDialogQueue.push([]);
    h.quickPickQueue.push({ mode: 'dir' } as never);
    await manager.importFiles('workspace', undefined, { quiet: true });
    expect(h.openDialogCalls[0].canSelectFolders).toBe(true);
    expect(h.openDialogCalls[0].canSelectFiles).toBe(false);
  });

  it('rejects device-scoped import without a target device', async () => {
    const manager = await createManager();
    const outcome = await manager.importFiles('device', undefined, { quiet: true });
    expect(outcome.status).toBe('failed');
    expect(outcome.message).toContain('目标设备');
    expect(h.openDialogCalls).toHaveLength(0);
  });
});

describe('SchemaManager scope tree', () => {
  beforeEach(reset);

  it('shows exactly the three scopes (global / workspace / device) without a separate manual group', async () => {
    const manager = await createManager();
    const roots = await manager.getChildren();
    expect(roots.map(r => r.label)).toEqual(['全局', '工作区', '设备']);
    expect(roots.map(r => r.groupId)).toEqual(['global', 'workspace', 'device']);
    expect(roots.map(r => r.contextValue)).toEqual(['scope-global', 'scope-workspace', 'scope-device']);
    expect(roots.some(r => String(r.label).includes('手动'))).toBe(false);
  });

  it('places imported modules under their own scope group', async () => {
    const manager = await createManager({
      modules: [
        { name: 'g-mod', text: GOOD_A, source: '/g/g-mod.yang', format: 'yang', scope: 'global', enabled: true },
        { name: 'w-mod', text: GOOD_B, source: '/w/w-mod.yang', format: 'yang', scope: 'workspace', enabled: true },
        { name: 'd-mod', text: GOOD_A, source: '/d/d-mod.yang', format: 'yang', scope: 'device', deviceId: 'dev1', override: true, enabled: true }
      ]
    });
    const [global, workspace, device] = await manager.getChildren();
    const globalKids = await manager.getChildren(global);
    const workspaceKids = await manager.getChildren(workspace);
    const deviceKids = await manager.getChildren(device);
    expect(globalKids.map(k => k.moduleName)).toEqual(['g-mod']);
    expect(globalKids[0]?.contextValue).toBe('module-global');
    expect(workspaceKids.map(k => k.moduleName)).toEqual(['w-mod']);
    expect(workspaceKids[0]?.contextValue).toBe('module-workspace');
    expect(deviceKids.map(k => k.moduleName)).toEqual(['d-mod']);
    expect(deviceKids[0]?.contextValue).toBe('module-override');
    expect(deviceKids[0]?.description).toContain('OVERRIDE');
  });

  it('builds a compilable bundle from imported models even when the device exposes no schema', async () => {
    const session = {
      getSchemaSource: async () => ({ load: async () => undefined }),
      getYangLibrary: async () => undefined,
      capabilities: async () => ({ protocol: 'netconf', capabilities: [], datastores: ['candidate'], modules: [] })
    };
    const manager = await createManager({
      modules: [
        { name: 'good-a', revision: '2024-01-01', text: GOOD_A, source: '/g/good-a.yang', format: 'yang', scope: 'global', enabled: true },
        { name: 'good-b', revision: '2024-01-01', text: GOOD_B, source: '/w/good-b.yang', format: 'yang', scope: 'workspace', enabled: true }
      ],
      session
    });
    const bundle = await manager.buildBundle('dev1', 'candidate');
    expect(bundle.compile?.sort()).toEqual(['good-a', 'good-b']);
    expect(bundle.modules['good-a@2024-01-01']).toBe(GOOD_A);
    expect(bundle.modules['good-b@2024-01-01']).toBe(GOOD_B);
    expect(bundle.catalog?.map(c => [c.name, c.scope]).sort()).toEqual([['good-a', 'global'], ['good-b', 'workspace']]);
  });

  it('merges device automatic modules and imported models into the effective view', async () => {
    const autoText = { text: GOOD_A, source: 'get-schema:good-a', format: 'yang' as const };
    const session = {
      getSchemaSource: async () => ({ load: async (name: string) => name === 'good-a' ? autoText : undefined }),
      getYangLibrary: async () => undefined,
      capabilities: async () => ({ protocol: 'netconf', capabilities: [], datastores: ['candidate'], modules: [{ name: 'good-a' }] })
    };
    const manager = await createManager({
      modules: [
        { name: 'good-b', revision: '2024-01-01', text: GOOD_B, source: '/w/good-b.yang', format: 'yang', scope: 'workspace', enabled: true }
      ],
      session
    });
    const bundle = await manager.buildBundle('dev1', 'candidate');
    expect(bundle.compile?.sort()).toEqual(['good-a', 'good-b']);
    expect(bundle.modules['good-a@2024-01-01']).toBe(GOOD_A);
    expect(bundle.catalog?.find(c => c.name === 'good-a')?.scope).toBe('auto');
    expect(bundle.catalog?.find(c => c.name === 'good-b')?.scope).toBe('workspace');
    const device = (await manager.getChildren()).find(g => g.groupId === 'device')!;
    const deviceKids = await manager.getChildren(device);
    expect(deviceKids.find(k => k.moduleName === 'good-a')?.contextValue).toBe('module-auto');
  });
});

describe('Capabilities module download', () => {
  const DEP = `module ietf-yang-types {
    yang-version 1.1;
    namespace "urn:ietf:params:xml:ns:yang:ietf-yang-types";
    prefix y;
    revision 2013-07-15;
    typedef counter32 { type uint32; }
  }`;
  const MAIN = `module app-mod {
    yang-version 1.1;
    namespace "urn:test:app";
    prefix am;
    import ietf-yang-types { prefix y; }
    container stats { leaf count { type y:counter32; } }
  }`;
  const session = {
    capabilities: async () => ({
      protocol: 'netconf',
      capabilities: ['urn:ietf:params:xml:ns:yang:ietf-netconf-monitoring', 'urn:ietf:params:netconf:capability:get-schema:1.0'],
      datastores: ['running'],
      modules: [{ name: 'app-mod', revision: '2025-03-31' }]
    }),
    getSchemaSource: async () => ({
      load: async (name: string) => {
        if (name === 'app-mod') return { text: MAIN, source: 'get-schema:app-mod' };
        if (name === 'ietf-yang-types') return { text: DEP, source: 'get-schema:ietf-yang-types' };
        return undefined;
      }
    })
  } as never;

  it('downloads import dependencies automatically into the default device scope', async () => {
    const manager = await createManager({ session });
    const result = await manager.downloadFromDevice('dev1', 'device', [{ name: 'app-mod' }]);
    expect(result.downloaded.map(m => m.name).sort()).toEqual(['app-mod', 'ietf-yang-types']);
    expect(result.downloaded.find(m => m.name === 'ietf-yang-types')?.dependency).toBe(true);
    expect(result.missing).toEqual([]);
    expect(h.savedModules.map(m => m.scope)).toEqual(['device', 'device']);
    expect(h.savedModules.every(m => m.deviceId === 'dev1')).toBe(true);
    expect(manager.getModelStatus()['app-mod']).toBe('device');
  });

  it('supports workspace and global save scopes', async () => {
    const manager = await createManager({ session });
    const ws = await manager.downloadFromDevice('dev1', 'workspace', [{ name: 'app-mod' }]);
    expect(ws.scope).toBe('workspace');
    expect(h.savedModules.every(m => m.scope === 'workspace' && !m.deviceId)).toBe(true);
    const global = await manager.downloadFromDevice('dev1', 'global', [{ name: 'app-mod' }]);
    expect(global.scope).toBe('global');
    expect(h.savedModules.some(m => m.scope === 'global')).toBe(true);
    // Effective priority: device > auto > workspace > global.
    expect(manager.getModelStatus()['app-mod']).toBe('workspace');
  });

  it('reports missing modules without failing the whole download', async () => {
    const manager = await createManager({ session });
    const result = await manager.downloadFromDevice('dev1', 'device', [{ name: 'app-mod' }, { name: 'does-not-exist' }]);
    expect(result.missing).toContain('does-not-exist');
    expect(result.downloaded.map(m => m.name)).toContain('app-mod');
  });

  it('rejects download with an actionable message when get-schema is not advertised', async () => {
    const noMonitoring = {
      ...session,
      capabilities: async () => ({
        protocol: 'netconf', capabilities: ['urn:ietf:params:netconf:base:1.0'], datastores: ['running'], modules: [{ name: 'app-mod' }]
      })
    } as never;
    const manager = await createManager({ session: noMonitoring });
    await expect(manager.downloadFromDevice('dev1', 'device', [{ name: 'app-mod' }]))
      .rejects.toThrow('设备未通告 ietf-netconf-monitoring / get-schema 能力');
  });

  it('includes per-module rpc-error reasons when no schema source is returned', async () => {
    const broken = {
      capabilities: session.capabilities,
      getSchemaSource: async () => ({ load: async () => undefined }),
      getSchemaDiagnostics: () => ({
        'zxr10-of-config@2025-03-31': 'rpc-error unknown-element (protocol): unexpected element <get-schema>'
      })
    } as never;
    const manager = await createManager({ session: broken });
    await expect(manager.downloadFromDevice('dev1', 'device', [{ name: 'zxr10-of-config', revision: '2025-03-31' }]))
      .rejects.toThrow(/尝试 1 个.*unknown-element.*排查步骤/s);
  });
});

describe('Device link-down switch and log redaction', () => {
  it('blocks connections while link-down is enabled and persists the switch', async () => {
    let dev: any = { id: 'd1', name: 'sr1', protocol: 'netconf', host: '127.0.0.1', port: 830, username: 'admin', auth: 'password' };
    const state = {
      get devices() { return [dev]; },
      addDevice: async (d: any) => { dev = d; },
      getSecret: async () => 'secret',
      setStatus: () => undefined
    } as never;
    const logger = { appendLine: () => undefined, warn: () => undefined, info: () => undefined, disconnect: () => undefined, linkSwitch: () => undefined } as never;
    const manager = new DeviceManager({ extensionPath: '/ext' } as never, state, logger);
    expect(manager.isLinkDown('d1')).toBe(false);
    expect(await manager.toggleLinkDown('d1')).toBe(true);
    expect(dev.linkDown).toBe(true);
    expect(manager.getStatus('d1')).toBe('disabled');
    await expect(manager.connect('d1')).rejects.toThrow('已断链');
    expect(await manager.toggleLinkDown('d1')).toBe(false);
    expect(dev.linkDown).toBe(false);
    expect(manager.getStatus('d1')).toBe('disconnected');
  });

  it('redacts credentials in RPC logs', () => {
    expect(redact('<rpc><password>s3cr3t</password></rpc>')).toContain('***');
    expect(redact('<rpc><password>s3cr3t</password></rpc>')).not.toContain('s3cr3t');
  });

  it('attributes "The server closed the connection" to the peer, not local keepalive', () => {
    const server = classifySessionClose('SessionClosedError: The server closed the connection', 0, 3);
    expect(server.event).toContain('对端关闭连接');
    expect(server.summary).toContain('非本端保活失败');
    expect(server.hint).toContain('idle-timeout');
    const keepalive = classifySessionClose('TransportError: SSH keepalive unanswered', 15, 3);
    expect(keepalive.event).toContain('本端保活失败');
    const net = classifySessionClose('TransportError: read ECONNRESET', 0, 3);
    expect(net.event).toContain('网络/传输中断');
  });
});

void device;
void (undefined as unknown as SchemaScope);

describe('device state tree merge', () => {
  it('extracts <data> children and merges top-level elements by namespace and name', async () => {
    const { WorkbenchState } = await import('../src/state.js');
    const state = new WorkbenchState({ globalStorageUri: { fsPath: '/tmp/yw-test-global' } } as never);
    const reply = (data: string) =>
      `<rpc-reply xmlns="urn:ietf:params:xml:ns:netconf:base:1.0"><data>${data}</data></rpc-reply>`;
    const first = await state.mergeStateTree('dev-state', reply('<cfg xmlns="urn:test:lenient"><count>1</count></cfg>'));
    expect(first).toContain('<count>1</count>');
    const second = await state.mergeStateTree('dev-state', reply(
      '<cfg xmlns="urn:test:lenient"><count>2</count></cfg><stats xmlns="urn:test:lenient"><total>7</total></stats>'
    ));
    expect(second).toContain('<count>2</count>');
    expect(second).not.toContain('<count>1</count>');
    expect(second).toContain('<total>7</total>');
  });
});

describe('operation record persistence and state subtree refresh', () => {
  it('persists a completed connect operation into history', async () => {
    const { WorkbenchState } = await import('../src/state.js');
    const store = new Map<string, unknown>();
    const state = new WorkbenchState({
      globalStorageUri: { fsPath: '/tmp/yw-test-global' },
      globalState: {
        get: (k: string, d: unknown) => store.get(k) ?? d,
        update: async (k: string, v: unknown) => { store.set(k, v); }
      }
    } as never);
    const id = state.beginOperation({ label: '建链 · NETCONF', deviceId: 'd1', deviceName: 'R1', record: true });
    expect(state.operations.length).toBe(1);
    state.endOperation(id, { status: 'ok', responseText: '已建链 R1（NETCONF）' });
    expect(state.operations.length).toBe(0);
    const entry = state.history.find(h => h.responseId === `op:${id}`);
    expect(entry?.operation).toBe('建链 · NETCONF');
    expect(entry?.deviceName).toBe('R1');
    expect(entry?.status).toBe('ok');
    expect(entry?.startedAt).toBeGreaterThan(0);
  });

  it('recursively merges partial state replies without losing untracked leaves', async () => {
    const { WorkbenchState } = await import('../src/state.js');
    const state = new WorkbenchState({ globalStorageUri: { fsPath: '/tmp/yw-test-global' } } as never);
    const reply = (data: string) =>
      `<rpc-reply xmlns="urn:ietf:params:xml:ns:netconf:base:1.0"><data>${data}</data></rpc-reply>`;
    await state.mergeStateTree('dev-merge', reply('<stats xmlns="urn:test:state"><total>7</total><denied-operations>1</denied-operations></stats>'));
    const merged = await state.mergeStateTree('dev-merge', reply('<stats xmlns="urn:test:state"><total>42</total></stats>'));
    expect(merged).toContain('<total>42</total>');
    expect(merged).toContain('<denied-operations>1</denied-operations>');
    expect(merged).not.toContain('<total>7</total>');
  });

  it('builds a subtree filter that only requests tracked state paths', async () => {
    const { buildSubtreeFilterXml } = await import('../src/webviews.js');
    const xml = buildSubtreeFilterXml(
      ['/ietf-netconf-acm:nacm/denied-operations', '/ietf-netconf-acm:nacm/denied-data-writes'],
      new Map([['ietf-netconf-acm', 'urn:ietf:params:xml:ns:yang:ietf-netconf-acm']])
    );
    expect(xml).toContain('<filter type="subtree">');
    expect(xml).toContain('<nacm xmlns="urn:ietf:params:xml:ns:yang:ietf-netconf-acm">');
    expect(xml).toContain('<denied-operations/>');
    expect(xml).toContain('<denied-data-writes/>');
    expect(xml).not.toContain('module-set-id');
  });
});

describe('YANG model tree double-click command', () => {
  it('attaches a module-click command carrying the module identity', async () => {
    const { SchemaTreeItem } = await import('../src/schemas.js');
    const item = new SchemaTreeItem('module', 'good-a@2024-01-01', '设备', {
      deviceId: 'd1', moduleName: 'good-a', moduleRevision: '2024-01-01'
    });
    expect(item.command?.command).toBe('yangWorkbench.onModuleClick');
    expect(item.command?.arguments?.[0]).toEqual({
      deviceId: 'd1', moduleName: 'good-a', moduleRevision: '2024-01-01'
    });
    const group = new SchemaTreeItem('group', '设备');
    expect(group.command).toBeUndefined();
  });

  it('opens YANG source from a plain click argument', async () => {
    const manager = await createManager({ files: { '/tmp/custom.yang': GOOD_A } });
    h.openDialogQueue.push(['/tmp/custom.yang']);
    await manager.importFiles('global', undefined, { quiet: true });
    h.textDocumentsOpened = [];
    await manager.viewYangSource({ moduleName: 'good-a', moduleRevision: '2024-01-01' });
    expect(h.textDocumentsOpened.length).toBe(1);
  });
});
