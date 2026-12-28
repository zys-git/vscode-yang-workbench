import * as vscode from 'vscode';
import { DeviceManager } from './devices.js';
import { WorkbenchLogger } from './logger.js';
import { OperationsView } from './operations.js';
import { StatusPanel } from './panel.js';
import { SchemaManager } from './schemas.js';
import { WorkbenchState } from './state.js';
import { WebviewHost } from './webviews.js';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const channel = new WorkbenchLogger(context);

  const state = new WorkbenchState(context);
  const devices = new DeviceManager(context, state, channel);
  const schemas = new SchemaManager(context, state, devices, channel);
  await schemas.init();
  const panel = new StatusPanel(context);
  const webviews = new WebviewHost(context, state, devices, schemas, channel, panel);
  const operations = new OperationsView(context, state, id => webviews.openResponse(id));
  panel.attachHost(webviews);
  context.subscriptions.push(
    channel.onLine(line => panel.pushLog(line)),
    devices.onDidChangeConnection(e => webviews.notifyDeviceConnection(e.deviceId, e.connected, e.reason)),
    vscode.window.registerWebviewViewProvider('yangWorkbench.panel', panel),
    vscode.window.registerWebviewViewProvider('yangWorkbench.history', operations)
  );
  webviews.registerSerializers();

  // YANG Models tree: TreeItem.command fires for both clicks of a double-click, so detect
  // double click by timestamp instead of onDidChangeSelection (which does not re-fire on the same item).
  const schemaView = vscode.window.createTreeView('yangWorkbench.schemas', { treeDataProvider: schemas });
  let lastModuleClick: { key: string; at: number } | undefined;
  context.subscriptions.push(
    schemaView,
    vscode.commands.registerCommand('yangWorkbench.onModuleClick', async (arg?: {
      deviceId?: string; moduleName?: string; moduleRevision?: string
    }) => {
      if (!arg?.moduleName) return;
      const key = `${arg.deviceId ?? ''}:${arg.moduleName}@${arg.moduleRevision ?? ''}`;
      const now = Date.now();
      if (lastModuleClick && lastModuleClick.key === key && now - lastModuleClick.at < 700) {
        lastModuleClick = undefined;
        await schemas.viewYangSource(arg);
        return;
      }
      lastModuleClick = { key, at: now };
    })
  );

  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('yangWorkbench.devices', devices)
  );

  const cmd = (name: string, fn: (...args: any[]) => unknown) => {
    context.subscriptions.push(vscode.commands.registerCommand(name, async (...args: any[]) => {
      channel.appendLine(`command ${name}`);
      await vscode.commands.executeCommand('setContext', 'yangWorkbench.active', true);
      try {
        return await fn(...args);
      } catch (err) {
        channel.appendLine(`ERROR ${name}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
        vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
        return undefined;
      }
    }));
  };

  const pickDevice = async (): Promise<string | undefined> => {
    const list = state.devices;
    if (!list.length) {
      await devices.createDevice();
      return state.devices.at(-1)?.id;
    }
    const picked = await vscode.window.showQuickPick(list.map(d => ({ label: d.name, description: d.protocol, id: d.id })), { placeHolder: '选择设备' });
    return picked?.id;
  };

  cmd('yangWorkbench.newDevice', () => devices.createDevice());
  cmd('yangWorkbench.connect', async (item?: { deviceId?: string }) => {
    const id = item?.deviceId ?? await pickDevice();
    if (!id) return;
    const name = state.devices.find(d => d.id === id)?.name ?? id;
    if (devices.isLinkDown(id)) {
      await vscode.window.showWarningMessage(`设备 ${name} 已断链，请再次点击「断链」恢复建链`);
      return;
    }
    const opId = state.beginOperation({ label: '建链 · NETCONF', deviceId: id, deviceName: name, record: true });
    let ok = false;
    try {
      await devices.connect(id);
      ok = true;
      vscode.window.showInformationMessage(`已建链 ${name}`);
    } finally {
      state.endOperation(opId, {
        status: ok ? 'ok' : 'rpc-error',
        responseText: ok ? `已建链 ${name}（NETCONF）` : `建链失败 ${name}`
      });
    }
  });
  cmd('yangWorkbench.disconnect', async (item?: { deviceId?: string }) => {
    const id = item?.deviceId ?? await pickDevice();
    if (!id) return;
    const name = state.devices.find(d => d.id === id)?.name ?? id;
    const opId = state.beginOperation({ label: '断链 · NETCONF', deviceId: id, deviceName: name, record: true });
    try {
      await devices.disconnect(id);
    } finally {
      state.endOperation(opId, { responseText: `已断链 ${name}（NETCONF）` });
    }
  });
  cmd('yangWorkbench.toggleLinkDown', async (item?: { deviceId?: string }) => {
    const id = item?.deviceId ?? await pickDevice();
    if (!id) return;
    const name = state.devices.find(d => d.id === id)?.name ?? id;
    const opId = state.beginOperation({ label: '断链开关切换', deviceId: id, deviceName: name, record: true });
    try {
      const down = await devices.toggleLinkDown(id);
      const msg = `${name}：${down ? '已断链（离线模式，阻止建链）' : '已恢复建链'}`;
      vscode.window.showInformationMessage(msg);
      state.endOperation(opId, { responseText: msg });
    } catch (err) {
      state.endOperation(opId, { status: 'rpc-error', responseText: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  });
  cmd('yangWorkbench.editDevice', async (item?: { deviceId?: string }) => devices.editDevice(item?.deviceId ?? await pickDevice() ?? ''));
  cmd('yangWorkbench.deleteDevice', async (item?: { deviceId?: string }) => devices.deleteDevice(item?.deviceId ?? await pickDevice() ?? ''));
  cmd('yangWorkbench.refreshDevices', () => devices.refresh());

  cmd('yangWorkbench.openEditor', async (item?: { deviceId?: string; target?: string; kind?: string }) => {
    if (item?.kind === 'models') {
      const deviceId = item.deviceId ?? await pickDevice();
      if (deviceId) await webviews.openModelBrowser(deviceId);
      return;
    }
    const deviceId = item?.deviceId ?? await pickDevice();
    if (!deviceId) return;
    const device = state.devices.find(d => d.id === deviceId);
    // Open directly with a sensible default target: running for NETCONF, CONFIG for gNMI.
    const target = item?.target || (device?.protocol === 'gnmi' ? 'CONFIG' : 'running');
    await webviews.openEditor(deviceId, target);
  });

  cmd('yangWorkbench.read', () => webviews.sendToActiveEditor('read'));
  cmd('yangWorkbench.validate', () => webviews.sendToActiveEditor('validate'));
  cmd('yangWorkbench.showDiff', () => webviews.sendToActiveEditor('showDiff'));
  cmd('yangWorkbench.commit', () => webviews.sendToActiveEditor('commit'));
  cmd('yangWorkbench.saveDraft', () => webviews.sendToActiveEditor('saveDraft'));
  cmd('yangWorkbench.switchPane', () => webviews.switchPane());

  const scopeMeta = [
    { label: '设备', description: '仅当前设备生效，可 OVERRIDE 自动来源', scope: 'device' as const },
    { label: '工作区', description: '当前工作区内的设备共享', scope: 'workspace' as const },
    { label: '全局', description: '所有工作区与设备共享', scope: 'global' as const }
  ];
  const resolveScope = async (item: unknown, placeHolder: string): Promise<'device' | 'workspace' | 'global' | undefined> => {
    const fromItem = item && typeof item === 'object' && 'groupId' in item
      ? (item as { groupId?: 'device' | 'workspace' | 'global' }).groupId
      : undefined;
    if (fromItem) return fromItem;
    const picked = await vscode.window.showQuickPick(scopeMeta, { placeHolder });
    return picked?.scope;
  };
  const resolveDeviceId = async (scope: 'device' | 'workspace' | 'global'): Promise<string | undefined> => {
    if (scope !== 'device') return undefined;
    const preferred = schemas.activeDevice;
    if (preferred && state.devices.some(d => d.id === preferred)) return preferred;
    return pickDevice();
  };

  cmd('yangWorkbench.importYang', async (item?: unknown) => {
    if (item && typeof item === 'object' && 'moduleName' in item && (item as { moduleName?: string }).moduleName) {
      await schemas.viewYangSource(item as never);
      return;
    }
    if (schemas.isImporting) {
      await vscode.window.showInformationMessage('导入进行中，请先完成当前预检对话框');
      return;
    }
    const scope = await resolveScope(item, '选择导入作用域（全局 / 工作区 / 设备）');
    if (!scope) return;
    const deviceId = await resolveDeviceId(scope);
    if (scope === 'device' && !deviceId) {
      await vscode.window.showWarningMessage('请先在 DEVICES 视图中添加并选择设备');
      return;
    }
    const outcome = await schemas.importFiles(scope, deviceId);
    if (outcome.status === 'imported') await webviews.rebuildSchemas(scope === 'device' ? deviceId : undefined);
  });
  cmd('yangWorkbench.bindModelDir', async (item?: unknown) => {
    if (schemas.isImporting) {
      await vscode.window.showInformationMessage('导入进行中，请先完成当前预检对话框');
      return;
    }
    const scope = await resolveScope(item, '选择目录绑定作用域（全局 / 工作区 / 设备）');
    if (!scope) return;
    const deviceId = await resolveDeviceId(scope);
    if (scope === 'device' && !deviceId) {
      await vscode.window.showWarningMessage('请先在 DEVICES 视图中添加并选择设备');
      return;
    }
    await schemas.bindModelDir(scope, deviceId);
    await webviews.rebuildSchemas(scope === 'device' ? deviceId : undefined);
  });
  cmd('yangWorkbench.setDeviceOverride', async (item?: never) => {
    await schemas.setDeviceOverride(item);
    await webviews.rebuildSchemas();
  });
  cmd('yangWorkbench.clearDeviceOverride', async (item?: never) => {
    await schemas.clearDeviceOverride(item);
    await webviews.rebuildSchemas();
  });
  cmd('yangWorkbench.viewYangSource', (item?: never) => schemas.viewYangSource(item));
  cmd('yangWorkbench.removeManualSource', async (item?: never) => {
    await schemas.removeManualSource(item);
    await webviews.rebuildSchemas();
  });
  cmd('yangWorkbench.rescanModelDir', async (item?: never) => {
    await schemas.rescanModelDir(item);
    await webviews.rebuildSchemas();
  });
  cmd('yangWorkbench.openResponse', async (arg?: string | { entry?: { responseId: string } }) => {
    const responseId = typeof arg === 'string' ? arg : arg?.entry?.responseId ?? state.history.at(0)?.responseId;
    if (responseId) await webviews.openResponse(responseId);
  });
  cmd('yangWorkbench.clearModelCache', () => schemas.clearModelCache());
  cmd('yangWorkbench.openCapabilities', async (item?: { deviceId?: string }) => {
    const id = item?.deviceId ?? await pickDevice();
    if (id) await webviews.openCapabilities(id);
  });
  cmd('yangWorkbench.clearHistory', async () => {
    const choice = await vscode.window.showWarningMessage('清空操作记录？', { modal: true }, '清空');
    if (choice === '清空') await state.clearHistory();
  });
  cmd('yangWorkbench.openLogs', () => channel.show(true));
  cmd('yangWorkbench.focusPanel', () => panel.focus());
  cmd('yangWorkbench.openLogFile', async () => {
    try {
      const doc = await vscode.workspace.openTextDocument(channel.logFileUri);
      await vscode.window.showTextDocument(doc, { preview: true });
    } catch {
      channel.show(true);
    }
  });
}

export async function deactivate(): Promise<void> {
  // Sessions are closed by VS Code when the extension host exits; explicit cleanup is safe.
}
