/**
 * NETCONF transport adapter implementing DeviceSession.
 * All data crossing the adapter boundary is serialized XML text.
 */
import {
  connect,
  knownHosts,
  ssh,
  parseXml,
  serializeXml,
  x,
  XmlElement,
  RpcError,
  type ConnectionFactory,
  type HostKeyInfo,
  type NetconfClient,
  type OpsMap,
  type ContentMap
} from '@node-net/netconf';
import { yangLibrary, type YangLibrary } from '@node-net/netconf/operations/yang-library';
import { extractNetconfOperation, operationOfXml } from '@yang-workbench/core';
import type {
  CapabilityInfo,
  CommitOptions,
  DeviceConfig,
  DeviceSession,
  RpcErrorInfo,
  YangModuleSource,
  YangModuleText
} from '@yang-workbench/core/protocol';

export interface NetconfSecrets {
  getPassword?(): Promise<string | undefined>;
  getPrivateKey?(): Promise<string | undefined>;
  getPassphrase?(): Promise<string | undefined>;
}

export interface NetconfSessionOptions {
  readonly device: DeviceConfig;
  readonly secrets: NetconfSecrets;
  /** Extension-layer host-key policy; insecure-accept-any must never be used. */
  readonly verifyHostKey: (info: { host: string; port: number; fingerprint: string }) => Promise<boolean>;
  /** Known-hosts content from the extension trust store (used after first pin). */
  readonly trustedHostsContent?: string;
  /** For in-process tests (FakeServer); bypasses SSH transport. */
  readonly transport?: ConnectionFactory;
  readonly onMessage?: (direction: 'send' | 'receive', xml: string) => void;
  /** Connection lifecycle phases for detailed diagnostics. */
  readonly onPhase?: (phase: string, detail?: string) => void;
  /** Operation timing / outcome for detailed diagnostics. */
  readonly onTiming?: (operation: string, durationMs: number, ok: boolean) => void;
  /** Unexpected SSH/NETCONF session termination (server idle timeout, network drop, EOF). */
  readonly onClosed?: (cause: string, stats: SessionActivityStats) => void;
  /** Non-fatal NETCONF session warnings (rpc-error warning, unmatched reply, stray message). */
  readonly onWarning?: (detail: string) => void;
  /** SSH keepalive interval in ms; 0 disables. Defaults to 0 (disabled). */
  readonly keepaliveIntervalMs?: number;
  /** Unanswered keepalives before declaring the connection dead. Defaults to 3. */
  readonly keepaliveCountMax?: number;
}

export interface SessionActivityStats {
  readonly startedAt: number;
  readonly sent: number;
  readonly received: number;
  readonly lastActivityAt: number;
}

export class CommitFailure extends Error {
  constructor(message: string, readonly error?: RpcErrorInfo, readonly cause?: unknown) {
    super(message);
    this.name = 'CommitFailure';
  }
}

export function rpcErrorToInfo(err: unknown): RpcErrorInfo | undefined {
  if (!(err instanceof RpcError)) return undefined;
  const first = err.first;
  return {
    type: first.type,
    tag: first.tag,
    severity: first.severity,
    appTag: first.appTag,
    path: first.path,
    message: first.message,
    info: first.info ? first.info.children.map(c => (c instanceof XmlElement ? serializeXml(c) : '')).filter(Boolean) : undefined
  };
}

const MONITORING_NS = 'urn:ietf:params:xml:ns:yang:ietf-netconf-monitoring';
const BASE_NS = 'urn:ietf:params:xml:ns:netconf:base:1.0';
type Extensions = readonly [typeof yangLibrary];
type ClientType = NetconfClient<OpsMap<Extensions>, ContentMap<Extensions>>;

export class NetconfSession implements DeviceSession {
  readonly protocol = 'netconf' as const;
  private readonly schemaCache = new Map<string, YangModuleText>();
  private readonly schemaDiagnostics = new Map<string, string>();
  private closed = false;
  private capabilitiesCache?: Promise<CapabilityInfo>;
  private yangLibraryPromise?: Promise<YangLibrary | undefined>;
  private readonly startedAt = Date.now();
  private lastActivityAt = Date.now();
  private sent = 0;
  private received = 0;

  constructor(
    private readonly client: ClientType,
    private readonly onMessage?: NetconfSessionOptions['onMessage'],
    private readonly onTiming?: NetconfSessionOptions['onTiming'],
    private readonly onPhase?: NetconfSessionOptions['onPhase'],
    private readonly onClosed?: NetconfSessionOptions['onClosed'],
    private readonly onWarning?: NetconfSessionOptions['onWarning']
  ) {
    client.session.on('message', ({ direction, xml }) => {
      this.lastActivityAt = Date.now();
      if (direction === 'send') this.sent++;
      else this.received++;
      onMessage?.(direction, xml);
    });
    client.session.onClosed(({ cause }) => {
      this.closed = true;
      const reason = cause ? `${cause.name ?? 'Error'}: ${cause.message ?? String(cause)}` : '对端关闭连接或 EOF';
      const stats: SessionActivityStats = {
        startedAt: this.startedAt,
        sent: this.sent,
        received: this.received,
        lastActivityAt: this.lastActivityAt
      };
      this.onPhase?.('SESSION_CLOSED', `${reason} · ${JSON.stringify(stats)}`);
      this.onClosed?.(reason, stats);
    });
    client.session.on('warning', warning => {
      const detail = typeof warning === 'string' ? warning : JSON.stringify(warning);
      this.onWarning?.(detail);
    });
  }

  async capabilities(): Promise<CapabilityInfo> {
    // Cached per session: opening several config views must not re-query yang-library each time.
    if (!this.capabilitiesCache) {
      this.capabilitiesCache = this.loadCapabilities().catch(err => {
        this.capabilitiesCache = undefined;
        throw err;
      });
    }
    return this.capabilitiesCache;
  }

  private async loadCapabilities(): Promise<CapabilityInfo> {
    const capabilities = this.client.session.serverCapabilities.toArray();
    let modules: CapabilityInfo['modules'] = this.client.session.serverCapabilities.helloModules.map(m => ({
      name: m.name,
      revision: m.revision
    }));
    const lib = await this.getYangLibrary();
    if (lib) modules = libraryModules(lib);
    return {
      protocol: 'netconf',
      capabilities,
      datastores: ['running', 'candidate', 'startup'].filter((d, i) => i === 0 || capabilities.some(c => c.includes(`:${d}:`)) || (d === 'candidate' && capabilities.some(c => c.includes(':candidate:')))),
      modules
    };
  }

  async getYangLibrary(): Promise<YangLibrary | undefined> {
    if (!this.yangLibraryPromise) {
      this.yangLibraryPromise = this.client.content.yangLibrary.load().catch(() => undefined);
    }
    return this.yangLibraryPromise;
  }

  getSchemaDiagnostics(): Record<string, string> {
    return Object.fromEntries(this.schemaDiagnostics);
  }

  async getSchemaSource(): Promise<YangModuleSource | undefined> {
    return {
      load: async (name: string, revision?: string): Promise<YangModuleText | undefined> => {
        const key = revision ? `${name}@${revision}` : name;
        const cached = this.schemaCache.get(key);
        if (cached) {
          this.schemaDiagnostics.delete(key);
          return cached;
        }
        try {
          const reply = await this.client.session.rpc(
            x('get-schema', { xmlns: MONITORING_NS },
              x('identifier', {}, name),
              ...(revision ? [x('version', {}, revision)] : []),
              x('format', {}, 'yang'))
          );
          const text = reply.data?.text();
          if (!text) {
            const reason = 'rpc-reply 中无 <data> 或 YANG 源码为空';
            this.schemaDiagnostics.set(key, reason);
            this.onPhase?.('GET_SCHEMA', `${key} · failed · ${reason}`);
            return undefined;
          }
          const entry: YangModuleText = { text, source: `get-schema:${key}`, format: 'yang' };
          this.schemaCache.set(key, entry);
          this.schemaDiagnostics.delete(key);
          this.onPhase?.('GET_SCHEMA', `${key} · ok · ${text.length} chars`);
          return entry;
        } catch (err) {
          const info = rpcErrorToInfo(err);
          const reason = info
            ? `rpc-error ${info.tag ?? 'unknown-tag'} (${info.type ?? 'protocol'}): ${info.message ?? '无错误信息'}${info.path ? ` @ ${info.path}` : ''}`
            : err instanceof Error ? err.message : String(err);
          this.schemaDiagnostics.set(key, reason);
          this.onPhase?.('GET_SCHEMA', `${key} · failed · ${reason}`);
          return undefined;
        }
      }
    };
  }

  async read(target: string, encoding: 'xml' | 'json_ietf' = 'xml'): Promise<{ text: string; format: 'xml' | 'json' }> {
    const started = Date.now();
    const datastore = normalizeTarget(target);
    try {
      const reply = await this.client.ops.getConfig({ source: datastore });
      this.onTiming?.(`get-config:${datastore}`, Date.now() - started, true);
      if (!(reply instanceof XmlElement)) return { text: JSON.stringify(reply), format: 'json' };
      // getConfig returns the <data> element; Content Editor expects its children only.
      const children = Array.isArray(reply.children)
        ? reply.children.filter(c => c instanceof XmlElement)
        : [];
      return {
        text: children.map(c => serializeXml(c)).join('\n'),
        format: 'xml'
      };
    } catch (err) {
      this.onTiming?.(`get-config:${datastore}`, Date.now() - started, false);
      throw err;
    }
  }

  /** Runs an arbitrary RPC operation element (e.g. <get> with a subtree filter). */
  async query(rpcXml: string): Promise<{ text: string }> {
    const started = Date.now();
    const xml = rpcXml.trim();
    if (!xml) throw new Error('查询语句为空');
    if (/^<rpc[\s>]/i.test(xml)) throw new Error('请传入 <get>/<get-config> 等操作元素，而不是 <rpc> 外层封装');
    try {
      const reply = await this.client.session.rpc(xml);
      this.onTiming?.('rpc:query', Date.now() - started, true);
      return { text: serializeXml(reply.element) };
    } catch (err) {
      this.onTiming?.('rpc:query', Date.now() - started, false);
      throw err;
    }
  }

  async commit(text: string, options?: CommitOptions): Promise<void> {
    const started = Date.now();
    const datastore = normalizeTarget(options?.target ?? 'candidate');
    const detail = rpcErrorToInfo;
    let locked = false;
    try {
      if (options?.lock !== false) {
        await this.client.ops.lock(datastore);
        locked = true;
      }
      const wrapped = parseXml(`<config xmlns="urn:ietf:params:xml:ns:netconf:base:1.0">${text}</config>`);
      const config = wrapped.children.filter(c => c instanceof XmlElement) as XmlElement[];
      await this.client.ops.editConfig({
        target: datastore,
        config,
        ...(options?.defaultOperation ? { defaultOperation: options.defaultOperation } : {}),
        ...(options?.testOption ? { testOption: options.testOption } : {}),
        ...(options?.errorOption ? { errorOption: options.errorOption } : {})
      });
      if (this.client.session.serverCapabilities.has(':validate')) {
        await this.client.ops.validate(datastore);
      }
      if (datastore === 'candidate') {
        await this.client.ops.commit({
          ...(options?.confirmed ? { confirmed: true, confirmTimeout: options.confirmTimeout, persist: options.persist } : {})
        });
      }
      this.onTiming?.(`edit-config:${datastore}`, Date.now() - started, true);
    } catch (err) {
      this.onTiming?.(`edit-config:${datastore}`, Date.now() - started, false);
      throw new CommitFailure(err instanceof Error ? err.message : String(err), detail(err), err);
    } finally {
      if (locked) {
        try {
          await this.client.ops.unlock(datastore);
        } catch {
          // Preserve the primary error; unlock failure is reported via session close.
        }
      }
    }
  }

  /** Force-sends a pasted NETCONF RPC/edit-config verbatim, without lock/validate/commit wrapping. */
  async commitRaw(xml: string, options?: CommitOptions): Promise<{ text: string }> {
    const started = Date.now();
    const operation = extractNetconfOperation(xml, options?.target === 'candidate' ? 'candidate' : 'running');
    const opName = operationOfXml(operation) ?? 'raw';
    try {
      const reply = await this.client.session.rpc(operation);
      this.onTiming?.(`rpc:${opName}`, Date.now() - started, true);
      return { text: serializeXml(reply.element) };
    } catch (err) {
      this.onTiming?.(`rpc:${opName}`, Date.now() - started, false);
      throw new CommitFailure(err instanceof Error ? err.message : String(err), rpcErrorToInfo(err), err);
    }
  }

  async confirmCommit(): Promise<void> {
    await this.client.session.rpc(x('confirm', { xmlns: BASE_NS }));
  }

  async cancelCommit(): Promise<void> {
    await this.client.session.rpc(x('cancel-commit', { xmlns: BASE_NS }));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    // RFC 6241 <close-session> can wait forever on a dead peer; never block disconnect on it.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.client.close().catch(() => undefined),
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, 1500);
          (timer as { unref?: () => void }).unref?.();
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

function normalizeTarget(target: string): 'running' | 'candidate' {
  const name = target.includes(':') ? target.slice(target.lastIndexOf(':') + 1) : target;
  if (name === 'running' || name === 'candidate') return name;
  // NETCONF edit-config targets running|candidate; startup writes use copy-config (V1).
  return 'running';
}

function libraryModules(lib: YangLibrary): CapabilityInfo['modules'] {
  const result = new Map<string, CapabilityInfo['modules'][number]>();
  for (const set of lib.moduleSets) {
    for (const m of set.importOnlyModules ?? []) {
      const key = `${m.name}@${m.revision ?? ''}`;
      if (!result.has(key)) result.set(key, { name: m.name, revision: m.revision || undefined, implemented: false });
    }
    for (const m of set.modules) {
      result.set(`${m.name}@${m.revision ?? ''}`, {
        name: m.name,
        revision: m.revision,
        features: m.features?.length ? [...m.features] : undefined,
        implemented: true
      });
    }
  }
  return [...result.values()].sort((a, b) => a.name.localeCompare(b.name) || (a.revision ?? '').localeCompare(b.revision ?? ''));
}

export async function createNetconfSession(options: NetconfSessionOptions): Promise<NetconfSession> {
  const { device, secrets } = options;
  const keepaliveInterval = options.keepaliveIntervalMs ?? 0;
  const keepaliveCountMax = options.keepaliveCountMax ?? 3;
  const transport = options.transport ?? ssh({
    host: device.host,
    port: device.port || 830,
    username: device.username,
    keepaliveInterval,
    keepaliveCountMax,
    ...(device.auth === 'password' ? { password: async () => (await secrets.getPassword?.()) ?? '' } : {}),
    ...(device.auth === 'privateKey' ? {
      privateKey: async () => (await secrets.getPrivateKey?.()) ?? '',
      ...(secrets.getPassphrase ? { passphrase: async () => (await secrets.getPassphrase?.()) ?? '' } : {})
    } : {}),
    ...(options.trustedHostsContent
      ? { hostKey: knownHosts(options.trustedHostsContent) }
      : { hostKey: async (info: HostKeyInfo) => options.verifyHostKey(info) })
  });

  options.onPhase?.('TRANSPORT_READY',
    `${device.host}:${device.port || 830} auth=${device.auth} keepalive=${keepaliveInterval ? `${keepaliveInterval / 1000}s×${keepaliveCountMax}` : '0s（已禁用）'} rpcTimeout=${device.rpcTimeoutMs ?? 30000}ms`);
  options.onPhase?.('TCP_SSH_CONNECT_START', `正在建立 TCP/SSH 连接并交换 NETCONF hello…`);
  const client = await connect({
    transport,
    extensions: [yangLibrary] as const,
    timeouts: { rpc: device.rpcTimeoutMs ?? 30000 }
  });
  const caps = client.session.serverCapabilities.toArray();
  options.onPhase?.('HELLO', `${caps.length} capabilities · ${client.session.serverCapabilities.helloModules.length} hello modules`);
  options.onPhase?.('HELLO_CAPABILITIES', caps.join(' | '));
  options.onPhase?.('SSH_ESTABLISHED', `host=${device.host}:${device.port || 830} sessionId=${client.session.sessionId ?? '-'}`);
  return new NetconfSession(
    client as unknown as ClientType, options.onMessage, options.onTiming,
    options.onPhase, options.onClosed, options.onWarning
  );
}
