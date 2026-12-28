/** Shared protocol types across host, transport adapters and Webview UI. */

export type ProtocolKind = 'netconf' | 'gnmi';
export type TextFormat = 'xml' | 'json';
export type AuthKind = 'password' | 'privateKey' | 'keyboardInteractive' | 'mtls';

export interface DeviceConfig {
  readonly id: string;
  readonly name: string;
  readonly group?: string;
  readonly protocol: ProtocolKind;
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly auth: AuthKind;
  readonly privateKeyPath?: string;
  readonly caCertPath?: string;
  readonly clientCertPath?: string;
  readonly clientKeyPath?: string;
  readonly modelDir?: string;
  readonly rpcTimeoutMs?: number;
  /** Manual link-down / offline switch; blocks all connection attempts until turned off. */
  readonly linkDown?: boolean;
}

export interface CapabilityModule {
  readonly name: string;
  readonly revision?: string;
  readonly organization?: string;
  readonly version?: string;
  readonly features?: readonly string[];
  readonly implemented?: boolean;
}

export interface CapabilityInfo {
  readonly protocol: ProtocolKind;
  readonly capabilities: string[];
  readonly datastores: string[];
  readonly modules: CapabilityModule[];
  readonly hello?: string;
}

/** Origin of an available model file in the three-level scope model (plus device auto source). */
export type ModelScope = 'global' | 'workspace' | 'device' | 'auto';

export interface BundleModuleEntry {
  readonly key: string;
  readonly name: string;
  readonly revision?: string;
  readonly scope: ModelScope;
  readonly override?: boolean;
  readonly source?: string;
  readonly format?: 'yang' | 'yin';
}

export interface SchemaBundle {
  /** `module@revision` → YANG/YIN source text; includes dependency closure. */
  readonly modules: Record<string, string>;
  readonly format: TextFormat;
  /** `deviceId:target:<hash of module set>`; used as Worker cache key. */
  readonly revision: string;
  readonly diagnostics?: string[];
  /** Module names compiled as top-level roots; defaults to every key in `modules`. */
  readonly compile?: readonly string[];
  /** Every available model file (global / workspace / device imports + device auto source). */
  readonly catalog?: readonly BundleModuleEntry[];
}

export interface Envelope<T = unknown> {
  readonly requestId: string;
  readonly type: string;
  /** Content Editor identity, injected by host and strictly checked on inbound messages. */
  readonly sessionKey?: string;
  /** Response View identity, injected by host and strictly checked on inbound messages. */
  readonly responseId?: string;
  readonly payload: T;
}

export interface ResultEnvelope<T = unknown> {
  readonly requestId: string;
  readonly ok: boolean;
  readonly data?: T;
  readonly error?: { readonly code: string; readonly message: string };
}

export interface RpcErrorInfo {
  readonly type?: string;
  readonly tag?: string;
  readonly severity?: string;
  readonly appTag?: string;
  readonly path?: string;
  readonly message?: string;
  readonly info?: string[];
}

export interface HistoryEntry {
  readonly responseId: string;
  readonly originSessionKey?: string;
  readonly messageId?: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly operation: string;
  readonly status: 'ok' | 'rpc-error' | 'timeout';
  readonly startedAt: number;
  readonly durationMs: number;
  readonly requestText: string;
  readonly responseText: string;
  readonly error?: RpcErrorInfo;
}

export interface CommitOptions {
  readonly target: string;
  readonly defaultOperation?: 'merge' | 'replace' | 'none';
  readonly testOption?: 'test-then-set' | 'set' | 'test-only';
  readonly errorOption?: 'stop-on-error' | 'continue-on-error' | 'rollback-on-error';
  readonly lock?: boolean;
  readonly confirmed?: boolean;
  readonly confirmTimeout?: number;
  readonly persist?: string;
  readonly highRiskAck?: boolean;
}

export interface YangModuleText {
  readonly text: string;
  readonly source?: string;
  readonly format?: 'yang' | 'yin';
}

export interface YangModuleSource {
  load(name: string, revision?: string): Promise<YangModuleText | undefined>;
}

/** Protocol-agnostic device session; every boundary carries serialized text only. */
export interface DeviceSession {
  readonly protocol: ProtocolKind;
  capabilities(): Promise<CapabilityInfo>;
  getYangLibrary(): Promise<unknown | undefined>;
  getSchemaSource(): Promise<YangModuleSource | undefined>;
  /** Per-module get-schema failure reasons for actionable diagnostics. */
  getSchemaDiagnostics?(): Record<string, string>;
  read(target: string, encoding?: 'xml' | 'json_ietf'): Promise<{ text: string; format: TextFormat }>;
  /** Sends an arbitrary NETCONF RPC operation (for example a <get> subtree query). */
  query?(rpcXml: string): Promise<{ text: string }>;
  commit(text: string, options?: CommitOptions): Promise<void>;
  /** Sends a pasted NETCONF RPC / edit-config verbatim (force commit, bypassing schema checks). */
  commitRaw?(xml: string, options?: CommitOptions): Promise<{ text: string }>;
  /** NETCONF confirmed-commit follow-up actions (optional for transports that support them). */
  confirmCommit?(): Promise<void>;
  cancelCommit?(): Promise<void>;
  close(): Promise<void>;
}

export interface ImportDiagnostic {
  readonly file: string;
  readonly line: number;
  readonly message: string;
  readonly severity?: 'error' | 'warning';
}

export interface ImportResult {
  readonly modules: Array<{ name: string; revision?: string; source: string }>;
  readonly missingDeps: string[];
  readonly satisfiedDeps?: string[];
  readonly conflicts: Array<{ name: string; existing: string; incoming: string }>;
  readonly diagnostics: ImportDiagnostic[];
}

export interface ImportOutcome {
  readonly status: 'imported' | 'cancelled' | 'busy' | 'failed';
  readonly imported?: number;
  readonly message?: string;
  readonly result?: ImportResult;
}

/** UI-renderable node snapshot; DataTree itself never crosses the Worker boundary. */
export interface UiNode {
  readonly path: string;
  readonly name: string;
  readonly kind: string;
  readonly value?: string;
  readonly keys?: Record<string, string>;
  readonly mandatory?: boolean;
  readonly config?: boolean;
  readonly typeText?: string;
  readonly description?: string;
  readonly line?: number;
  readonly column?: number;
  /** True when a leaf has an empty placeholder value or a list key is still empty. */
  readonly pending?: boolean;
  /** leaf/leaf-list: the type accepts an empty placeholder; list: keys that accept one. */
  readonly allowsEmpty?: boolean;
  readonly emptyKeys?: readonly string[];
  readonly children: UiNode[];
}

/** One available YANG model file for the Visual Tree model browser. */
export interface ModelFileSummary {
  readonly key: string;
  readonly name: string;
  readonly revision?: string;
  readonly implemented: boolean;
  readonly nodeCount: number;
  readonly format?: 'yang' | 'yin';
  /** Where this model file comes from: global / workspace / device import, or device auto source. */
  readonly scope?: ModelScope;
  readonly override?: boolean;
  readonly source?: string;
}

/** One schema node in the model browser; queryPath is RFC 7951 (may carry module prefixes). */
export interface ModelNodeSummary {
  readonly queryPath: string;
  /** Data-tree path without module prefixes, used to match configuration instances. */
  readonly configPath: string;
  readonly name: string;
  readonly module: string;
  readonly kind: string;
  readonly config: boolean;
  readonly mandatory: boolean;
  readonly hasChildren: boolean;
  readonly typeText?: string;
  readonly description?: string;
  readonly keys?: readonly string[];
  /** leaf/leaf-list: an empty placeholder value is accepted by the type (string-like). */
  readonly allowsEmpty?: boolean;
  /** list: keys whose type accepts an empty placeholder value. */
  readonly emptyKeys?: readonly string[];
  /** Synthetic root representing an augment target; holds the nodes this module adds. */
  readonly augmentFrom?: string;
  readonly augmentNodes?: ModelNodeSummary[];
}

export interface ValidationIssue {
  readonly severity: 'error' | 'warning';
  readonly line?: number;
  readonly column?: number;
  readonly path?: string;
  readonly code?: string;
  readonly tag?: string;
  readonly message: string;
}

export interface ChangeItem {
  readonly operation: 'create' | 'delete' | 'replace' | 'move' | 'origin';
  readonly path: string;
  readonly before?: string;
  readonly after?: string;
  readonly selected: boolean;
}

export interface NodeInfoSummary {
  readonly name: string;
  readonly path: string;
  readonly kind: string;
  readonly mandatory: boolean;
  readonly description?: string;
  readonly typeText?: string;
  readonly keys?: readonly string[];
  readonly allowsEmpty?: boolean;
  readonly emptyKeys?: readonly string[];
}

export interface WorkerRequest<T = unknown> {
  readonly requestId: string;
  readonly type: string;
  readonly payload: T;
}

export interface WorkerResponse<T = unknown> {
  readonly requestId: string;
  readonly ok: boolean;
  readonly data?: T;
  readonly error?: { readonly code: string; readonly message: string; readonly issues?: ValidationIssue[] };
}

/** Envelope payload types UI → Host (MVP). */
export interface SessionPayload { readonly sessionKey: string }
export interface ReadRequestPayload extends SessionPayload {}
export interface CommitRequestPayload extends SessionPayload {
  readonly text: string;
  readonly options?: CommitOptions;
}
export interface ConnectRequestPayload { readonly deviceId: string }
export interface ImportRequestPayload {
  readonly scope: 'device' | 'workspace';
  readonly deviceId?: string;
  readonly uris?: string[];
  readonly dirPath?: string;
  readonly override?: boolean;
}

/** Live editor status mirrored into the VS Code panel view. */
export interface PanelState {
  readonly sessionKey?: string;
  readonly deviceName?: string;
  readonly datastore?: string;
  readonly problems: ValidationIssue[];
  readonly changes: ChangeItem[];
  readonly selectedCount: number;
  readonly lastResponse?: HistoryEntry;
  readonly logs: string[];
  readonly models: ModelFileSummary[];
  readonly hasSchema: boolean;
  readonly schemaError?: string;
}
