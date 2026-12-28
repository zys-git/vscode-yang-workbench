/**
 * Webview Worker YANG engine: owns the editable DataTree and every edit-time
 * operation. Only serialized text and plain snapshots cross its boundary.
 */
import {
  ContainerInstance,
  DataTree,
  LeafInstance,
  LeafListEntry,
  ListEntry,
  YangDataError,
  builtinSource,
  chainSources,
  compileSchema,
  decodeJson,
  decodeXml,
  diffTrees,
  dataChildren,
  editFromChanges,
  memorySource,
  parseXml,
  readJsonValue,
  schemaPath,
  toJson,
  toXml,
  validate,
  writeXmlText,
  type DataChange,
  type DataIssue,
  type InnerNode,
  type LeafNode,
  type LeafListNode,
  type InstanceNode,
  type NodeInfo,
  type PathCompletion,
  type PlainElement,
  type Schema,
  type SchemaNode,
  type TypedValue,
  type ValidateOptions,
  type YangType
} from '@node-net/yang/core';
import type {
  ChangeItem,
  ModelFileSummary,
  ModelNodeSummary,
  NodeInfoSummary,
  SchemaBundle,
  TextFormat,
  UiNode,
  ValidationIssue
} from './protocol.js';

const NETCONF_NAMESPACES = { 'urn:ietf:params:xml:ns:netconf:base:1.0': 'ietf-netconf' } as const;

export type TreeEdit =
  | { readonly op: 'addChild'; readonly parentPath: string; readonly childName: string; readonly keys?: Record<string, string> }
  | { readonly op: 'setValue'; readonly path: string; readonly value: string }
  | { readonly op: 'remove'; readonly path: string };

export function toValidationIssues(issues: readonly DataIssue[]): ValidationIssue[] {
  return issues.map(i => ({
    severity: i.severity,
    line: i.position?.line,
    column: i.position?.column,
    path: i.path,
    code: i.code,
    tag: i.appTag,
    message: i.message
  }));
}

/**
 * Empty placeholders are supported for every leaf / leaf-list type: the tree
 * stores a null typed value that encodes as `<leaf/>`, and the worker's decoder
 * restores those empty elements as pending placeholders so the user can fill
 * them in the tree or in the text pane.
 */
function emptyAllowed(_schema: Schema, node: SchemaNode): boolean {
  return node.kind === 'leaf' || node.kind === 'leaf-list';
}

/** Every list key can be left as an empty placeholder until the user fills it in the tree/text. */
function emptyKeyNames(_schema: Schema, node: SchemaNode): string[] {
  if (node.kind !== 'list') return [];
  return node.keys.map(k => k.name);
}

/** A shell TypedValue that encodes as empty text for any YANG type. */
function placeholderValue(_schema: Schema, type: YangType): TypedValue {
  return { type: type, value: null } as unknown as TypedValue;
}

/** Preserves a user-entered value that fails YANG type validation so it is never lost. */
const RAW_STRING_TYPE = { builtin: 'string' } as YangType;
function rawTypedValue(text: string): TypedValue {
  return { type: RAW_STRING_TYPE, value: text } as TypedValue;
}

/** True when the RFC 7951 path points at a `config false` (state) node. */
function isStatePath(schema: Schema, path?: string): boolean {
  if (!path) return false;
  try {
    const info = schema.describe(path.replace(/\[[^\]]*\]/g, ''));
    return info?.node.config === false;
  } catch {
    return false;
  }
}

interface LooseElement {
  readonly name: string;
  readonly ns?: string;
  readonly offset?: number;
  readonly children?: readonly (LooseElement | string)[];
}

/** State data (config false) is read-only: its mandatory leaves are maintained by the device, not the user. */
function filterIgnorableIssues(schema: Schema, issues: readonly ValidationIssue[]): ValidationIssue[] {
  return issues.filter(i => !(i.code === 'missing-mandatory' && isStatePath(schema, i.path)));
}

function keyText(value: TypedValue): string {
  return value.value === null ? '' : String(value.value);
}

function summaryOf(schema: Schema, info: NodeInfo): NodeInfoSummary {
  return {
    name: info.name,
    path: info.path,
    kind: info.kind,
    mandatory: info.mandatory,
    description: info.description,
    typeText: info.type?.text,
    keys: info.keys,
    allowsEmpty: emptyAllowed(schema, info.node),
    emptyKeys: emptyKeyNames(schema, info.node)
  };
}

/** Strips RFC 7951 module prefixes (`/mod:top/mod:leaf` → `/top/leaf`). */
export function configPathOf(queryPath: string): string {
  return queryPath.split('/').map(seg => {
    const idx = seg.indexOf(':');
    return idx >= 0 ? seg.slice(idx + 1) : seg;
  }).join('/');
}

function modelNodeOfInfo(schema: Schema, info: NodeInfo): ModelNodeSummary {
  return {
    queryPath: info.path,
    configPath: configPathOf(info.path),
    name: info.name,
    module: info.module,
    kind: info.kind,
    config: info.config,
    mandatory: info.mandatory,
    hasChildren: info.hasChildren,
    typeText: info.type?.text,
    description: info.description,
    keys: info.keys,
    allowsEmpty: emptyAllowed(schema, info.node),
    emptyKeys: emptyKeyNames(schema, info.node)
  };
}

function modelNodeOfSchema(schema: Schema, node: SchemaNode): ModelNodeSummary {
  const path = schemaPath(node);
  const info = schema.describe(path);
  if (info) return modelNodeOfInfo(schema, info);
  return {
    queryPath: path,
    configPath: configPathOf(path),
    name: node.name,
    module: node.module.name,
    kind: node.kind,
    config: node.config,
    mandatory: false,
    hasChildren: node.children.length > 0,
    description: node.description,
    allowsEmpty: emptyAllowed(schema, node),
    emptyKeys: emptyKeyNames(schema, node)
  };
}

function findNode(tree: DataTree, path: string): InstanceNode | undefined {
  for (const node of tree.walk()) {
    if (node.path === path) return node;
  }
  return undefined;
}

function parseScalar(value: string): unknown {
  const trimmed = value.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null' || trimmed === '') return trimmed === '' ? '' : null;
  if (/^-?\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isSafeInteger(n)) return n;
  }
  if (/^-?\d+\.\d+$/.test(trimmed)) return Number(trimmed);
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try { return JSON.parse(trimmed); } catch { return value; }
  }
  return value;
}

type TypedValueResult = { value: TypedValue; error?: never } | { error: string; value?: never };

function readTyped(schema: Schema, type: YangType, raw: string, module: InstanceNode['schema']['module']): TypedValueResult {
  const result = readJsonValue(schema, type, parseScalar(raw), module, { lenient: true });
  if (typeof result === 'string') return { error: result };
  return { value: result };
}

/** Collects type-specific candidate texts (enums, ranges, unions, identity bases) before generic fallbacks. */
function placeholderCandidates(type: YangType, depth = 0): string[] {
  const out: string[] = [];
  const push = (value: string | undefined): void => {
    if (value !== undefined && value !== '' && !out.includes(value)) out.push(value);
  };
  if (depth < 4) {
    if (type.enums?.length) push(type.enums[0]!.name);
    if (type.bits?.length) push(type.bits[0]!.name);
    if (type.bases?.length) push(type.bases[0]!.name);
    if (type.types?.length) {
      for (const member of type.types) for (const c of placeholderCandidates(member, depth + 1)) push(c);
    }
    if (type.target) for (const c of placeholderCandidates(type.target.type, depth + 1)) push(c);
    if (type.range?.length) {
      const first = type.range[0]!;
      push(first.min.toString());
      if (first.max > first.min) push((first.min + 1n).toString());
      push(first.max.toString());
      if (type.fractionDigits) push((Number(first.min) / 10 ** type.fractionDigits).toString());
    }
  }
  for (const c of ['0', '1', '68', '1500', '65535', 'false', 'true', 'a', 'default', '2020-01-01', '00:00:00', '192.0.2.1', '00:11:22:33:44:55',
    'urn:example:1', 'http://example.com/1', 'a:0']) push(c);
  return out;
}

/** Finds a type-valid text to decode an empty placeholder element, then restores it as null. */
function placeholderText(schema: Schema, node: SchemaNode): string | undefined {
  if (node.kind !== 'leaf' && node.kind !== 'leaf-list') return undefined;
  for (const candidate of placeholderCandidates(node.type)) {
    if (!readTyped(schema, node.type, candidate, node.module).error) return candidate;
  }
  return undefined;
}

function openTagEnd(text: string, start: number): number {
  let quote: string | undefined;
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function offsetToLineCol(text: string, offset: number): { line: number; column: number } {
  let line = 1;
  let last = -1;
  for (let i = 0; i < offset; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      last = i;
    }
  }
  return { line, column: offset - last };
}

interface EmptyPlaceholderMod {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
  readonly newStart: number;
}

/**
 * Rewrites empty leaf elements that have non-string types (`<mtu/>`, `<enabled/>`)
 * into type-valid text so the strict XANG decoder accepts them; the decoded nodes
 * are then restored to null placeholder values and marked pending by the snapshot.
 */
function prepareXmlPlaceholders(schema: Schema, text: string): { text: string; emptyPositions: Set<string> } | undefined {
  if (!/<[A-Za-z_][^>]*\/>|<[A-Za-z_][^>]*>\s*<\/[A-Za-z_]/.test(text)) return undefined;
  let roots: PlainElement[];
  try {
    roots = parseXml(text, { positions: true });
  } catch {
    return undefined;
  }
  const replacements: Array<{ start: number; end: number; replacement: string }> = [];
  const walk = (elements: PlainElement[], nodes: readonly SchemaNode[]): void => {
    for (const el of elements) {
      const node = nodes.find(n => n.name === el.name && n.module.namespace === el.ns);
      if (!node) continue;
      if (node.kind === 'leaf' || node.kind === 'leaf-list') {
        const children = el.children ?? [];
        if (children.some(c => typeof c !== 'string')) continue;
        if (children.join('').trim() !== '') continue;
        const value = placeholderText(schema, node);
        if (value === undefined || value === '') continue;
        const start = el.offset;
        if (start === undefined) continue;
        const end = openTagEnd(text, start);
        if (end < 0) continue;
        let before = end - 1;
        while (before > start && /\s/.test(text[before] ?? '')) before--;
        const selfClosing = text[before] === '/';
        if (selfClosing) {
          const tag = /^<\s*([^\s/>]+)/.exec(text.slice(start, end + 1))?.[1];
          if (!tag) continue;
          const open = text.slice(start, end + 1).replace(/\/\s*>$/, '>');
          replacements.push({ start, end: end + 1, replacement: `${open}${value}</${tag}>` });
        } else {
          const insertAt = end + 1;
          replacements.push({ start: insertAt, end: insertAt, replacement: value });
        }
        continue;
      }
      if (node.kind === 'container' || node.kind === 'list') {
        const childEls = (el.children ?? []).filter((c): c is PlainElement => typeof c !== 'string');
        walk(childEls, dataChildren(node));
      }
    }
  };
  walk(roots, schema.dataNodes as unknown as readonly SchemaNode[]);
  if (!replacements.length) return undefined;
  replacements.sort((a, b) => a.start - b.start);
  let out = '';
  let cursor = 0;
  let delta = 0;
  const emptyPositions = new Set<string>();
  const modified: EmptyPlaceholderMod[] = [];
  for (const mod of replacements) {
    out += text.slice(cursor, mod.start);
    const newStart = mod.start + delta;
    out += mod.replacement;
    cursor = mod.end;
    delta += mod.replacement.length - (mod.end - mod.start);
    modified.push({ ...mod, newStart });
  }
  out += text.slice(cursor);
  for (const mod of modified) {
    const pos = offsetToLineCol(out, mod.newStart);
    emptyPositions.add(`${pos.line}:${pos.column}`);
  }
  return { text: out, emptyPositions };
}

/**
 * Recursively fills mandatory config children (including sibling mandatory leaves
 * of a generated node) with default values or empty pending placeholders.
 * Without this, generating `/capable-switch/enabled` from a model node leaves
 * its mandatory sibling `/capable-switch/id` missing and the config invalid.
 */
function fillMandatoryChildren(schema: Schema, parent: InnerNode, depth = 0): void {
  if (depth > 8) return;
  const parentPath = 'path' in parent ? parent.path : '/';
  const infos = schema.children(parentPath, { config: true }) ?? [];
  for (const info of infos) {
    const sn = info.node;
    if (!info.mandatory || sn.config === false) continue;
    if (parent.children.some(c => c.schema === sn)) continue;
    let created: InstanceNode | undefined;
    if (sn.kind === 'container') {
      created = new ContainerInstance(sn);
    } else if (sn.kind === 'list') {
      const entry = new ListEntry(sn);
      for (const key of sn.keys) entry.append(new LeafInstance(key, placeholderValue(schema, key.type)));
      created = entry;
    } else if (sn.kind === 'leaf') {
      created = new LeafInstance(sn, sn.defaultValue ?? placeholderValue(schema, sn.type));
    } else if (sn.kind === 'leaf-list') {
      created = new LeafListEntry(sn, placeholderValue(schema, sn.type));
    }
    if (!created) continue;
    parent.append(created);
    if (sn.kind === 'container' || sn.kind === 'list') fillMandatoryChildren(schema, created as InnerNode, depth + 1);
  }
}

export class YangEngine {
  private schema?: Schema;
  private bundle?: SchemaBundle;
  private moduleTexts: string[] = [];
  private diagnostics: string[] = [];
  /** Issues emitted by the most recent applyEdit (e.g. an invalid but preserved value). */
  lastEditIssues: ValidationIssue[] = [];
  private readonly lenientPositions = new WeakMap<InstanceNode, { line: number; column: number }>();

  get ready(): boolean {
    return !!this.schema;
  }

  getSchemaDiagnostics(): string[] {
    return [...this.diagnostics];
  }

  async loadSchema(bundle: SchemaBundle): Promise<void> {
    if (bundle.revision === this.bundle?.revision && this.schema) return;
    const names = bundle.compile?.length
      ? [...new Set(bundle.compile)]
      : Object.keys(bundle.modules).map(n => n.includes('@') ? n.slice(0, n.indexOf('@')) : n);
    const importedNames = [...new Set((bundle.catalog ?? [])
      .filter(e => e.scope !== 'auto')
      .map(e => e.name))];
    const allNames = [...new Set(Object.keys(bundle.modules).map(n => n.includes('@') ? n.slice(0, n.indexOf('@')) : n))];
    const attempts = [names, importedNames, allNames].filter((list, i, arr) =>
      list.length && arr.findIndex(other => other.join(',') === list.join(',')) === i);
    this.moduleTexts = Object.values(bundle.modules);
    const source = chainSources(memorySource(this.moduleTexts), builtinSource);
    const failures: string[] = [];
    for (const candidate of attempts) {
      try {
        const schema = await compileSchema({ modules: candidate, source });
        this.schema = schema;
        this.bundle = bundle;
        this.diagnostics = schema.diagnostics.filter(d => d.severity === 'error').map(d => `${d.code}: ${d.message}`);
        return;
      } catch (err) {
        failures.push(err instanceof Error ? err.message : String(err));
      }
    }
    throw new Error(`模型编译失败：${failures[0] ?? '无可用模块源码'}`);
  }

  getSchema(): Schema {
    if (!this.schema) throw new Error('SCHEMA_NOT_LOADED');
    return this.schema;
  }

  decode(text: string, format: TextFormat, positions = false): DataTree {
    const schema = this.getSchema();
    if (format !== 'xml') return decodeJson(schema, text, { positions, namespaces: NETCONF_NAMESPACES });
    const prepared = prepareXmlPlaceholders(schema, text);
    if (!prepared) return decodeXml(schema, text, { positions, namespaces: NETCONF_NAMESPACES });
    const tree = decodeXml(schema, prepared.text, { positions: true, namespaces: NETCONF_NAMESPACES });
    for (const node of tree.walk()) {
      if (node.kind !== 'leaf' && node.kind !== 'leaf-list') continue;
      const pos = tree.position(node);
      if (!pos || !prepared.emptyPositions.has(`${pos.line}:${pos.column}`)) continue;
      (node as LeafInstance | LeafListEntry).value = placeholderValue(schema, (node.schema as LeafNode | LeafListNode).type);
    }
    return tree;
  }

  encode(tree: DataTree, format: TextFormat): string {
    return format === 'xml'
      ? toXml(tree, { namespaces: NETCONF_NAMESPACES, indent: 2 })
      : toJson(tree);
  }

  validate(tree: DataTree, options?: ValidateOptions): ValidationIssue[] {
    return filterIgnorableIssues(this.getSchema(), toValidationIssues(validate(tree, options)));
  }

  /**
   * Decodes XML/JSON into a tree even when individual leaf values fail type
   * validation: offending values are kept verbatim and reported as issues, so
   * the config tree always mirrors the text and the user's input is not lost.
   */
  decodeWithIssues(text: string, format: TextFormat, positions = false): { tree: DataTree; issues: ValidationIssue[] } {
    const schema = this.getSchema();
    try {
      const tree = this.decode(text, format, positions);
      return { tree, issues: this.validate(tree, { partial: false }) };
    } catch (err) {
      const lenient = this.decodeLenient(text, format, positions);
      const fallback: ValidationIssue[] = err instanceof YangDataError
        ? filterIgnorableIssues(schema, toValidationIssues(err.issues))
        : [{ severity: 'error', message: err instanceof Error ? err.message : String(err) }];
      const seen = new Set(lenient.issues.map(i => `${i.path ?? ''}|${i.message}`));
      return { tree: lenient.tree, issues: [...lenient.issues, ...fallback.filter(i => !seen.has(`${i.path ?? ''}|${i.message}`))] };
    }
  }

  /** Best-effort structural decode: builds the tree from XML elements, preserving invalid leaf text. */
  private decodeLenient(text: string, format: TextFormat, positions: boolean): { tree: DataTree; issues: ValidationIssue[] } {
    const schema = this.getSchema();
    const issues: ValidationIssue[] = [];
    const tree = new DataTree(schema, 'data');
    if (format !== 'xml' || !text.trim()) {
      if (text.trim()) issues.push({ severity: 'error', message: '文本无法解析，配置树已保留为空' });
      return { tree, issues };
    }
    let roots: PlainElement[];
    try {
      roots = parseXml(text, { positions: true });
    } catch (err) {
      return { tree, issues: [{ severity: 'error', message: err instanceof Error ? err.message : String(err) }] };
    }
    const at = (el: LooseElement): { line: number; column: number } | undefined =>
      positions && el.offset !== undefined ? offsetToLineCol(text, el.offset) : undefined;
    const place = <T extends InstanceNode>(node: T, el: LooseElement): T => {
      const pos = at(el);
      if (pos) this.lenientPositions.set(node, pos);
      return node;
    };

    const build = (elements: readonly (LooseElement | string)[], parent: InnerNode | DataTree): void => {
      const parentPath = parent instanceof DataTree ? '/' : parent.path;
      const candidates = parent instanceof DataTree
        ? schema.dataNodes as unknown as readonly SchemaNode[]
        : dataChildren(parent.schema);
      for (const el of elements) {
        if (typeof el === 'string') continue;
        const ns = el.ns ?? '';
        const sn = candidates.find(n => n.name === el.name && n.module.namespace === ns);
        if (!sn) {
          issues.push({ severity: 'error', ...(at(el) ?? {}), path: `${parentPath}/${el.name}`,
            message: `模型未定义节点 ${el.name}${ns ? ` (${ns})` : ''}` });
          continue;
        }
        const kids = el.children ?? [];
        const raw = kids.filter((c): c is string => typeof c === 'string').join('').trim();
        if (sn.kind === 'container') {
          const inst = place(new ContainerInstance(sn), el);
          parent.append(inst);
          build(kids, inst);
        } else if (sn.kind === 'list') {
          const entry = place(new ListEntry(sn), el);
          parent.append(entry);
          const childEls = kids.filter((c): c is LooseElement => typeof c !== 'string');
          for (const key of sn.keys) {
            const keyEl = childEls.find(c => c.name === key.name && (c.ns ?? ns) === key.module.namespace);
            const keyRaw = keyEl ? keyEl.children?.filter((c): c is string => typeof c === 'string').join('').trim() ?? '' : '';
            const typed = keyRaw ? readTyped(schema, key.type, keyRaw, sn.module) : { error: '空占位' };
            if (typed.error) {
              issues.push({ severity: 'error', ...((keyEl ? at(keyEl) : at(el)) ?? {}), path: `${entry.path}/${key.name}`,
                message: `key ${key.name} 值不合法：${typed.error}` });
              entry.append(place(new LeafInstance(key, keyRaw ? rawTypedValue(keyRaw) : placeholderValue(schema, key.type)), keyEl ?? el));
            } else {
              entry.append(place(new LeafInstance(key, typed.value!), keyEl ?? el));
            }
          }
          build(kids.filter(c => typeof c === 'string' || !sn.keys.some(k => k.name === (c as LooseElement).name)), entry);
        } else if (sn.kind === 'leaf' || sn.kind === 'leaf-list') {
          const typed = raw ? readTyped(schema, sn.type, raw, sn.module) : { error: '空占位' };
          if (typed.error) {
            issues.push({ severity: 'error', ...(at(el) ?? {}), path: `${parentPath}/${sn.name}`,
              message: raw ? `值不合法：${typed.error}` : '空待填值' });
            const value = raw ? rawTypedValue(raw) : placeholderValue(schema, sn.type);
            parent.append(place(sn.kind === 'leaf' ? new LeafInstance(sn, value) : new LeafListEntry(sn, value), el));
          } else {
            parent.append(place(sn.kind === 'leaf' ? new LeafInstance(sn, typed.value!) : new LeafListEntry(sn, typed.value!), el));
          }
        }
      }
    };
    build(roots, tree);
    return { tree, issues: [...issues, ...this.validate(tree, { partial: true, semantics: 'warning' })] };
  }

  children(path = '/', options?: { config?: boolean }): NodeInfoSummary[] {
    const schema = this.getSchema();
    const list = schema.children(path, options) ?? [];
    return list.map(info => summaryOf(schema, info));
  }

  describe(path: string): NodeInfoSummary | undefined {
    const schema = this.getSchema();
    const info = schema.describe(path);
    return info ? summaryOf(schema, info) : undefined;
  }

  /** All available YANG model files compiled into the current schema view, tagged with scope. */
  modelList(): ModelFileSummary[] {
    const schema = this.getSchema();
    const catalog = this.bundle?.catalog ?? [];
    const byKey = new Map<string, (typeof catalog)[number]>();
    const byName = new Map<string, (typeof catalog)[number]>();
    for (const entry of catalog) {
      byKey.set(entry.key, entry);
      if (!byName.has(entry.name)) byName.set(entry.name, entry);
    }
    const order: Record<string, number> = { device: 0, auto: 1, workspace: 2, global: 3 };
    const seen = new Map<string, ModelFileSummary>();
    for (const mod of schema.allModules) {
      const key = mod.revision ? `${mod.name}@${mod.revision}` : mod.name;
      if (seen.has(key)) continue;
      const source = this.bundle?.modules[key];
      const entry = byKey.get(key) ?? byName.get(mod.name);
      seen.set(key, {
        key,
        name: mod.name,
        revision: mod.revision,
        implemented: mod.implemented || mod.dataNodes.length > 0 || mod.augments.length > 0,
        nodeCount: mod.dataNodes.length + mod.augments.length,
        format: source ? (source.trimStart().startsWith('<') ? 'yin' : 'yang') : undefined,
        scope: entry?.scope,
        override: entry?.override,
        source: entry?.source
      });
    }
    return [...seen.values()].sort((a, b) =>
      (order[a.scope ?? 'auto'] ?? 9) - (order[b.scope ?? 'auto'] ?? 9)
      || a.name.localeCompare(b.name)
      || (a.revision ?? '').localeCompare(b.revision ?? ''));
  }

  /** Top-level data nodes (plus augment roots) defined by one module, for the model browser. */
  modelRoots(moduleName: string, revision?: string): ModelNodeSummary[] {
    const schema = this.getSchema();
    const matches = schema.allModules.filter(m => m.name === moduleName);
    const mod = (revision ? matches.find(m => m.revision === revision) : undefined)
      ?? matches.find(m => m.implemented)
      ?? matches[0]
      ?? schema.modules.get(moduleName);
    if (!mod) return [];
    const roots: ModelNodeSummary[] = mod.dataNodes.map(node => modelNodeOfSchema(schema, node));
    for (const aug of mod.augments) {
      const targetPath = schemaPath(aug.target);
      roots.push({
        queryPath: targetPath,
        configPath: configPathOf(targetPath),
        name: aug.target.name,
        module: aug.target.module.name,
        kind: 'augment',
        config: aug.target.config,
        mandatory: false,
        hasChildren: aug.nodes.length > 0,
        description: `augment ${aug.path}（${aug.nodes.length} 个节点）`,
        augmentFrom: mod.name,
        augmentNodes: aug.nodes.map(node => modelNodeOfSchema(schema, node))
      });
    }
    return roots;
  }

  /** Children of any schema node path (RFC 7951 tolerated), lazily loaded by the model browser. */
  modelChildren(path: string): ModelNodeSummary[] {
    const schema = this.getSchema();
    const list = schema.children(path, { operations: false }) ?? [];
    return list.map(info => modelNodeOfInfo(schema, info));
  }

  /**
   * Builds a NETCONF <get> request with an RFC 6241 subtree filter that selects
   * the given schema node and its whole subtree. Used by the model browser's
   * "生成查询" action; list nodes match every entry because no keys are given.
   */
  queryFor(path: string): { xml: string; path: string } {
    const schema = this.getSchema();
    const target = schema.find(path) ?? schema.find(configPathOf(path));
    if (!target) throw new Error(`NODE_NOT_FOUND: ${path}`);
    const chain: SchemaNode[] = [];
    let cursor: SchemaNode | undefined = target;
    while (cursor) {
      if (cursor.kind !== 'choice' && cursor.kind !== 'case' && cursor.kind !== 'input' && cursor.kind !== 'output') {
        chain.unshift(cursor);
      }
      cursor = cursor.parent;
    }
    const esc = (value: string): string => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
    const indentOf = (index: number): string => '  '.repeat(2 + index);
    const lines: string[] = [
      '<get xmlns="urn:ietf:params:xml:ns:netconf:base:1.0">',
      '  <filter type="subtree">'
    ];
    chain.forEach((node, i) => {
      const tag = `<${node.name} xmlns="${esc(node.module.namespace)}"`;
      if (i === chain.length - 1) lines.push(`${indentOf(i)}${tag}/>`);
      else lines.push(`${indentOf(i)}${tag}>`);
    });
    for (let i = chain.length - 2; i >= 0; i--) {
      lines.push(`${indentOf(i)}</${chain[i]!.name}>`);
    }
    lines.push('  </filter>', '</get>');
    return { xml: lines.join('\n'), path: schemaPath(target) };
  }

  /** Ancestor chain (root → node) for a schema path; used to create missing parent containers. */
  modelPath(path: string): ModelNodeSummary[] {
    const schema = this.getSchema();
    const target = schema.find(path) ?? schema.find(configPathOf(path));
    if (!target) return [];
    const chain: SchemaNode[] = [];
    let cursor: SchemaNode | undefined = target;
    while (cursor) {
      if (cursor.kind !== 'choice' && cursor.kind !== 'case' && cursor.kind !== 'input' && cursor.kind !== 'output') {
        chain.unshift(cursor);
      }
      cursor = cursor.parent;
    }
    return chain.map(node => modelNodeOfSchema(schema, node));
  }

  /** True when pasted XML's root element belongs to a top-level node of the compiled schema. */
  hasRootElement(text: string, format: TextFormat): boolean {
    if (format !== 'xml') return true;
    const roots = parseXml(text);
    const root = roots.find(c => typeof c !== 'string');
    if (!root) return false;
    const schema = this.getSchema();
    const match = (nodes: readonly SchemaNode[]): boolean =>
      nodes.some(n => n.name === root.name && n.module.namespace === root.ns);
    return match(schema.dataNodes as unknown as readonly SchemaNode[])
      || schema.allModules.some(m => match(m.dataNodes as unknown as readonly SchemaNode[]));
  }

  complete(partialPath: string): PathCompletion[] {
    return this.getSchema().complete(partialPath);
  }

  /** Converts a DataIssue from a failed decode into a serializable diagnostic list. */
  decodeIssues(err: unknown): ValidationIssue[] {
    if (err instanceof YangDataError) return toValidationIssues(err.issues);
    return [{ severity: 'error', message: err instanceof Error ? err.message : String(err) }];
  }

  snapshot(tree: DataTree, withPositions = false): UiNode[] {
    const schema = this.getSchema();
    const convert = (node: InstanceNode): UiNode => {
      const pos = withPositions ? (tree.position(node) ?? this.lenientPositions.get(node)) : undefined;
      const info = schema.describe(node.path);
      const keys: Record<string, string> | undefined = node.kind === 'list'
        ? Object.fromEntries((node as ListEntry).keys.map(k => [k.schema.name, keyText(k.value)]))
        : undefined;
      let value: string | undefined;
      if (node.kind === 'leaf' || node.kind === 'leaf-list') {
        value = writeXmlText(node.value, m => m.prefix, schema);
      }
      const pending = node.kind === 'leaf' || node.kind === 'leaf-list'
        ? value === ''
        : node.kind === 'list'
          ? Object.values(keys ?? {}).some(v => v === '')
          : false;
      return {
        path: node.path,
        name: node.schema.name,
        kind: node.kind,
        value,
        keys,
        mandatory: info?.mandatory,
        config: node.schema.config,
        typeText: info?.type?.text,
        description: node.schema.description,
        line: pos?.line,
        column: pos?.column,
        pending: pending || undefined,
        allowsEmpty: emptyAllowed(schema, node.schema) || undefined,
        emptyKeys: node.kind === 'list' ? emptyKeyNames(schema, node.schema) : undefined,
        children: 'children' in node ? node.children.map(convert) : []
      };
    };
    return tree.children.map(convert);
  }

  /** Applies one Visual Tree operation to the in-memory DataTree, returning the affected path. */
  applyEdit(tree: DataTree, edit: TreeEdit): string {
    const schema = this.getSchema();
    this.lastEditIssues = [];
    if (edit.op === 'addChild') {
      const node = edit.parentPath === '/' ? undefined : findNode(tree, edit.parentPath);
      if (edit.parentPath !== '/' && !node) throw new Error(`NODE_NOT_FOUND: ${edit.parentPath}`);
      const parent = (node ?? tree) as InnerNode;
      const info = schema.children(edit.parentPath, { config: true })?.find(c => c.name === edit.childName);
      if (!info) throw new Error(`ILLEGAL_CHILD: ${edit.childName} at ${edit.parentPath}`);
      const sn = info.node;
      let created: InstanceNode;
      if (sn.kind === 'container') {
        created = new ContainerInstance(sn);
      } else if (sn.kind === 'list') {
        const entry = new ListEntry(sn);
        // Every key can be left empty as a pending placeholder; the UI fills it in the tree/text.
        const provided = sn.keys.map(key => {
          const raw = edit.keys?.[key.name];
          if (raw === undefined || raw === '') {
            return { key, value: placeholderValue(schema, key.type), text: '' };
          }
          const typed = readTyped(schema, key.type, raw, sn.module);
          if (typed.error) {
            this.lastEditIssues.push({ severity: 'error', path: `${edit.parentPath === '/' ? '' : edit.parentPath}/${sn.name}`,
              message: `key ${key.name} 值不合法：${typed.error}` });
            return { key, value: rawTypedValue(raw), text: raw };
          }
          return { key, value: typed.value!, text: raw };
        });
        const duplicate = parent.children.some(c => {
          if (c.kind !== 'list' || c.schema !== sn) return false;
          const existing = (c as ListEntry).keys;
          return existing.length === provided.length
            && provided.every((p, i) => keyText(existing[i]!.value) === keyText(p.value));
        });
        if (duplicate) {
          throw new Error(`DUPLICATE_LIST_ENTRY: ${provided.map(p => `${p.key.name}=${p.text || '""'}`).join(', ')}`);
        }
        for (const p of provided) entry.append(new LeafInstance(p.key, p.value));
        created = entry;
      } else if (sn.kind === 'leaf') {
        const raw = edit.keys?.[''] ?? '';
        if (raw === '') {
          created = new LeafInstance(sn, placeholderValue(schema, sn.type));
        } else {
          const typed = readTyped(schema, sn.type, raw, sn.module);
          if (typed.error) {
            this.lastEditIssues.push({ severity: 'error', path: `${edit.parentPath === '/' ? '' : edit.parentPath}/${sn.name}`,
              message: `值不合法：${typed.error}` });
            created = new LeafInstance(sn, rawTypedValue(raw));
          } else {
            created = new LeafInstance(sn, typed.value!);
          }
        }
      } else if (sn.kind === 'leaf-list') {
        const raw = edit.keys?.[''] ?? '';
        if (raw === '') {
          created = new LeafListEntry(sn, placeholderValue(schema, sn.type));
        } else {
          const typed = readTyped(schema, sn.type, raw, sn.module);
          if (typed.error) {
            this.lastEditIssues.push({ severity: 'error', path: `${edit.parentPath === '/' ? '' : edit.parentPath}/${sn.name}`,
              message: `值不合法：${typed.error}` });
            created = new LeafListEntry(sn, rawTypedValue(raw));
          } else {
            created = new LeafListEntry(sn, typed.value!);
          }
        }
      } else {
        throw new Error(`UNSUPPORTED_NODE_KIND: ${sn.kind}`);
      }
      parent.append(created);
      if (sn.kind === 'container' || sn.kind === 'list') fillMandatoryChildren(schema, created as InnerNode);
      return created.path;
    }
    if (edit.op === 'setValue') {
      let node = findNode(tree, edit.path);
      if (!node) {
        // Setting a leaf that does not exist yet creates it through the same schema-checked path.
        const slash = edit.path.lastIndexOf('/');
        if (slash < 0) throw new Error(`NODE_NOT_FOUND: ${edit.path}`);
        const parentPath = slash === 0 ? '/' : edit.path.slice(0, slash);
        const leafName = edit.path.slice(slash + 1).replace(/\[.*$/, '');
        this.applyEdit(tree, { op: 'addChild', parentPath, childName: leafName, keys: { '': edit.value } });
        node = findNode(tree, edit.path);
        if (!node) throw new Error(`NODE_NOT_FOUND: ${edit.path}`);
      }
      if (node.kind !== 'leaf' && node.kind !== 'leaf-list') throw new Error(`NOT_A_LEAF: ${edit.path}`);
      if (edit.value === '') {
        node.value = placeholderValue(schema, node.schema.type);
        return node.path;
      }
      const typed = readTyped(schema, node.schema.type, edit.value, node.schema.module);
      if (typed.error) {
        this.lastEditIssues = [{ severity: 'error', path: node.path, message: `值不合法：${typed.error}` }];
        node.value = rawTypedValue(edit.value);
        return node.path;
      }
      node.value = typed.value!;
      return node.path;
    }
    const node = findNode(tree, edit.path);
    if (!node) throw new Error(`NODE_NOT_FOUND: ${edit.path}`);
    if (node.parent) node.parent.remove(node);
    else tree.remove(node);
    return edit.path;
  }

  diff(before: DataTree, after: DataTree): ChangeItem[] {
    return diffTrees(before, after).map(c => ({
      operation: c.operation,
      path: c.path,
      before: c.previous ? this.encodeOne(c.previous) : undefined,
      after: c.operation === 'delete' ? undefined : this.encodeOne(c.node),
      selected: true
    }));
  }

  private encodeOne(node: InstanceNode): string {
    return toXml(node, { namespaces: NETCONF_NAMESPACES });
  }

  /** Builds final commit text from the user's selected changes (§4.4 step 7). */
  buildCommitText(before: DataTree, after: DataTree, selectedIndexes: readonly number[], format: TextFormat): string {
    const changes: DataChange[] = diffTrees(before, after);
    const picked = changes.filter((_, i) => selectedIndexes.includes(i));
    if (!picked.length) return '';
    if (format === 'xml') {
      const editTree = editFromChanges(after, picked);
      return toXml(editTree, { namespaces: NETCONF_NAMESPACES, indent: 2 });
    }
    // gNMI (RFC 7951 JSON_IETF): delete → replace → update, built independently of nc:operation.
    const result: Record<string, unknown> = {};
    const order: Record<string, number> = { delete: 0, replace: 1, create: 2, move: 2, origin: 2 };
    const sorted = [...picked].sort((a, b) => (order[a.operation] ?? 9) - (order[b.operation] ?? 9));
    for (const c of sorted) {
      const parts = c.path.split('/').filter(Boolean);
      let cursor = result;
      for (let i = 0; i < parts.length - 1; i++) {
        const key = parts[i].replace(/\[.*$/, '');
        if (typeof cursor[key] !== 'object' || cursor[key] === null) cursor[key] = {};
        cursor = cursor[key] as Record<string, unknown>;
      }
      const leaf = parts.at(-1)!.replace(/\[.*$/, '');
      const encoded = JSON.parse(toJson(c.node)) as Record<string, unknown>;
      cursor[leaf] = c.operation === 'delete' ? null : Object.values(encoded)[0];
    }
    return JSON.stringify(result);
  }
}
