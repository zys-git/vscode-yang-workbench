/**
 * Host-side schema authority: module sources, priority chain, compilation,
 * disk cache and SchemaBundle generation. Runs only in the Extension Host.
 */
import { readdir, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { join, extname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import {
  builtinSource,
  chainSources,
  compileSchema,
  compileYangLibrary,
  memorySource,
  parseXml,
  serializeXml,
  parseModuleText,
  type LibraryCompileOptions,
  type ModuleSource,
  type ModuleText,
  type YangLibrary
} from '@node-net/yang/core';
import type { BundleModuleEntry, ImportResult, SchemaBundle, TextFormat } from './protocol.js';

export interface IndexedModule {
  readonly name: string;
  readonly revision?: string;
  readonly text: string;
  readonly source: string;
  readonly format?: 'yang' | 'yin';
  readonly scope: 'device' | 'workspace' | 'global' | 'auto' | 'builtin';
  readonly deviceId?: string;
  readonly override?: boolean;
}

const MODULE_RE = /^\s*\b(module|submodule)\s+([A-Za-z_][\w.-]*)/m;
const REVISION_RE = /^\s*revision\s+["'](\d{4}-\d{2}-\d{2})["']/gm;

export function moduleKey(name: string, revision?: string): string {
  return revision ? `${name}@${revision}` : name;
}

export function parseModuleIdentity(text: string, source?: string): { name?: string; revision?: string; format?: 'yang' | 'yin' } {
  try {
    const parsed = parseModuleText({ text, source, format: text.trimStart().startsWith('<') ? 'yin' : 'yang' });
    const arg = parsed.statement.argument;
    if (!arg) return {};
    let revision: string | undefined;
    for (const child of parsed.statement.substatements ?? []) {
      if (child.keyword === 'revision' && child.argument) {
        if (!revision || child.argument > revision) revision = child.argument;
      }
    }
    return { name: arg, revision, format: text.trimStart().startsWith('<') ? 'yin' : 'yang' };
  } catch {
    const m = MODULE_RE.exec(text);
    if (!m?.[2]) return {};
    const revisions = [...text.matchAll(REVISION_RE)].map(x => x[1]!).sort();
    return { name: m[2], revision: revisions.at(-1), format: text.trimStart().startsWith('<') ? 'yin' : 'yang' };
  }
}

/** A ModuleSource backed by an explicit set of YANG/YIN texts. */
export class IndexedModuleSource implements ModuleSource {
  private readonly byKey = new Map<string, ModuleText>();

  constructor(modules: readonly IndexedModule[]) {
    for (const mod of modules) {
      const entry: ModuleText = { text: mod.text, source: mod.source, format: mod.format };
      this.byKey.set(moduleKey(mod.name, mod.revision), entry);
      // Unrevisioned lookup resolves to the latest revision.
      const existing = this.byKey.get(mod.name);
      if (!existing || (mod.revision ?? '') >= (parseModuleIdentity(String(existing.text)).revision ?? '')) {
        this.byKey.set(mod.name, entry);
      }
    }
  }

  async load(name: string, revision?: string): Promise<ModuleText | undefined> {
    return this.byKey.get(revision ? moduleKey(name, revision) : name);
  }

  get entries(): IterableIterator<[string, ModuleText]> {
    return this.byKey.entries();
  }
}

/** Reads a directory tree of .yang/.yin files once; suitable for workspace/bound model directories. */
export async function readModuleDirectory(dirPath: string, scope: IndexedModule['scope'], deviceId?: string): Promise<IndexedModule[]> {
  const root = resolve(dirPath);
  const files: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && ['.yang', '.yin'].includes(extname(entry.name).toLowerCase())) files.push(full);
    }
  };
  await walk(root);
  const out: IndexedModule[] = [];
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    const ident = parseModuleIdentity(text, file);
    if (!ident.name) continue;
    out.push({
      name: ident.name,
      revision: ident.revision,
      text,
      source: file,
      format: ident.format,
      scope,
      deviceId
    });
  }
  return out;
}

export function composeModuleChain(sources: readonly ModuleSource[]): ModuleSource {
  return chainSources(...sources, builtinSource);
}

export function sourceOfModules(modules: readonly IndexedModule[]): IndexedModuleSource {
  return new IndexedModuleSource(modules);
}

/** Collects import/include targets of the given modules (with manual-provided deps resolved). */
function collectImportClosure(modules: readonly IndexedModule[]): Set<string> {
  const byName = new Map<string, IndexedModule>();
  for (const m of modules) byName.set(m.name, m);
  const locked = new Set<string>();
  const queue = [...modules];
  const depNames = (text: string): string[] => {
    const names = new Set<string>();
    for (const m of text.matchAll(/(?<!<)\bimport\s+["']?([A-Za-z_][\w.-]*)["']?/g)) names.add(m[1]!);
    for (const m of text.matchAll(/(?<!<)\binclude\s+["']?([A-Za-z_][\w.-]*)["']?/g)) names.add(m[1]!);
    for (const m of text.matchAll(/<import\b[^>]*\bmodule=["']([^"']+)["']/g)) names.add(m[1]!);
    for (const m of text.matchAll(/<include\b[^>]*\bmodule=["']([^"']+)["']/g)) names.add(m[1]!);
    return [...names];
  };
  while (queue.length) {
    const mod = queue.pop()!;
    if (locked.has(mod.name)) continue;
    locked.add(mod.name);
    for (const dep of depNames(mod.text)) {
      const next = byName.get(dep);
      if (next) {
        if (!locked.has(next.name)) queue.push(next);
      } else {
        // Missing dependency stays locked: never silently served by an automatic source.
        locked.add(dep);
      }
    }
  }
  return locked;
}

/**
 * Applies the §6.3 priority chain for a device + datastore view.
 * OVERRIDE locks the hit modules: their imports/includes resolve only from the
 * device-level manual set (missing deps report an error), while unrelated
 * modules keep falling back to automatic sources.
 */
export function buildSourceChain(options: {
  readonly deviceManual?: readonly IndexedModule[];
  readonly deviceOverride?: boolean;
  readonly auto?: readonly ModuleSource[];
  readonly workspaceManual?: readonly IndexedModule[];
  readonly globalManual?: readonly IndexedModule[];
}): ModuleSource {
  const manual = options.deviceManual ?? [];
  const manualSource = manual.length ? sourceOfModules(manual) : undefined;
  const fallbackParts: ModuleSource[] = [];
  for (const auto of options.auto ?? []) fallbackParts.push(auto);
  if (options.workspaceManual?.length) fallbackParts.push(sourceOfModules(options.workspaceManual));
  if (options.globalManual?.length) fallbackParts.push(sourceOfModules(options.globalManual));
  const fallback = composeModuleChain(fallbackParts);

  if (options.deviceOverride && manualSource) {
    const locked = collectImportClosure(manual.filter(m => m.override));
    return {
      async load(name, revision) {
        if (locked.has(name)) return manualSource.load(name, revision);
        return (await manualSource.load(name, revision)) ?? fallback.load(name, revision);
      }
    };
  }
  const parts: ModuleSource[] = [];
  if (manualSource) parts.push(manualSource);
  parts.push(...fallbackParts);
  return composeModuleChain(parts);
}

export async function compileFromYangLibrary(library: YangLibrary, source: ModuleSource, only?: readonly string[]) {
  const opts: LibraryCompileOptions = { source, ...(only ? { only } : {}) };
  return compileYangLibrary(library, opts);
}

export async function compileFromModuleNames(modules: readonly string[], source: ModuleSource) {
  return compileSchema({ modules, source });
}

const NETCONF_BASE_NS = 'urn:ietf:params:xml:ns:netconf:base:1.0';

/**
 * Normalizes pasted NETCONF XML into a single operation element accepted by
 * `session.rpc`: strips `<?xml ...?>` and `<rpc>` wrappers, preserves inherited
 * namespaces (including `xc:`), or wraps a bare config fragment in `<edit-config>`.
 */
export function extractNetconfOperation(xml: string, target: 'running' | 'candidate' = 'running'): string {
  const trimmed = xml.replace(/^\s*<\?xml[^?]*\?>\s*/i, '').trim();
  if (!trimmed) throw new Error('下发内容为空');
  let roots;
  try {
    roots = parseXml(trimmed);
  } catch (err) {
    throw new Error(`XML 解析失败：${err instanceof Error ? err.message : String(err)}`);
  }
  const root = roots.find(c => typeof c !== 'string');
  if (!root) throw new Error('未找到 XML 根元素');
  if (root.name === 'rpc') {
    const op = (root.children ?? []).find(c => typeof c !== 'string');
    if (!op) throw new Error('<rpc> 报文中没有操作元素');
    return serializeXml(op);
  }
  if (root.name === 'config' || root.ns !== NETCONF_BASE_NS) {
    return `<edit-config xmlns="${NETCONF_BASE_NS}"><target><${target}/></target><config>${trimmed}</config></edit-config>`;
  }
  return serializeXml(root);
}

/** Returns the NETCONF operation name (e.g. `get-config`, `edit-config`) from an XML request. */
export function operationOfXml(xml: string): string | undefined {
  const trimmed = xml.replace(/^\s*<\?xml[^?]*\?>\s*/i, '').trim();
  try {
    const root = parseXml(trimmed).find(c => typeof c !== 'string');
    if (!root) return undefined;
    const el = root.name === 'rpc'
      ? (root.children ?? []).find(c => typeof c !== 'string')
      : root;
    return el ? el.name.split(':').at(-1) : undefined;
  } catch {
    return undefined;
  }
}

/** Collects import/include target names declared in a YANG or YIN text. */
export function declaredDeps(text: string): string[] {
  const names = new Set<string>();
  for (const m of text.matchAll(/(?<!<)\bimport\s+["']?([A-Za-z_][\w.-]*)["']?/g)) names.add(m[1]!);
  for (const m of text.matchAll(/(?<!<)\binclude\s+["']?([A-Za-z_][\w.-]*)["']?/g)) names.add(m[1]!);
  for (const m of text.matchAll(/<import\b[^>]*\bmodule=["']([^"']+)["']/g)) names.add(m[1]!);
  for (const m of text.matchAll(/<include\b[^>]*\bmodule=["']([^"']+)["']/g)) names.add(m[1]!);
  return [...names];
}

/** Collects the minimal YANG source set needed by the Worker to compile one datastore view. */
export async function buildSchemaBundle(options: {
  readonly deviceId: string;
  readonly target: string;
  readonly format: TextFormat;
  readonly modules: readonly IndexedModule[];
  readonly schemaModules: ReadonlyArray<{ name: string; revision?: string }>;
  readonly catalog?: readonly BundleModuleEntry[];
}): Promise<SchemaBundle> {
  const bundleModules: Record<string, string> = {};
  const index = new IndexedModuleSource(options.modules);
  const resolveText = async (name: string, revision?: string): Promise<string | undefined> => {
    const found = (await index.load(name, revision)) ?? (await index.load(name))
      ?? (await builtinSource.load(name, revision)) ?? (await builtinSource.load(name));
    if (!found) return undefined;
    return typeof found.text === 'string' ? found.text : Buffer.from(found.text).toString('utf8');
  };

  const compile: string[] = [];
  const seen = new Set<string>();
  const queue: Array<{ name: string; revision?: string }> = [...options.schemaModules];
  while (queue.length) {
    const mod = queue.shift()!;
    const key = moduleKey(mod.name, mod.revision);
    if (seen.has(key)) continue;
    seen.add(key);
    const text = await resolveText(mod.name, mod.revision);
    if (!text) continue;
    // Key module texts by the revision declared in the source when the caller only knows the name.
    const actualRevision = mod.revision ?? parseModuleIdentity(text).revision;
    bundleModules[moduleKey(mod.name, actualRevision)] = text;
    if (!compile.includes(mod.name)) compile.push(mod.name);
    // Pull in imported/included dependencies so the Worker can resolve them from module texts.
    for (const dep of declaredDeps(text)) {
      if (!seen.has(dep) && !compile.includes(dep)) queue.push({ name: dep });
    }
  }

  const keys = Object.keys(bundleModules).sort();
  const hash = createHash('sha256').update([keys.join(','), JSON.stringify(options.catalog ?? [])].join('|')).digest('hex').slice(0, 12);
  const catalog: BundleModuleEntry[] = options.catalog?.length
    ? [...options.catalog]
    : options.schemaModules.map(mod => ({
        key: moduleKey(mod.name, mod.revision), name: mod.name, revision: mod.revision, scope: 'auto' as const
      }));
  return {
    modules: bundleModules,
    format: options.format,
    revision: `${options.deviceId}:${options.target}:${hash}`,
    compile,
    catalog
  };
}

/** Pre-checks imported YANG/YIN texts before admitting them as a model source. */
export async function precheckModules(
  texts: readonly { text: string; source: string }[],
  options?: { readonly context?: readonly { text: string; source: string }[] }
): Promise<ImportResult> {
  const modules: IndexedModule[] = [];
  const diagnostics: ImportResult['diagnostics'] = [];
  const conflicts: ImportResult['conflicts'] = [];
  const seen = new Map<string, string>();
  const byName = new Map<string, string[]>();
  const contextModules: IndexedModule[] = (options?.context ?? []).flatMap(c => {
    const ident = parseModuleIdentity(c.text, c.source);
    return ident.name ? [{ ...ident, name: ident.name, text: c.text, source: c.source, scope: 'workspace' as const }] : [];
  });

  for (const item of texts) {
    const ident = parseModuleIdentity(item.text, item.source);
    if (!ident.name) {
      diagnostics.push({ file: item.source, line: 1, message: 'Cannot identify module or submodule name', severity: 'error' });
      continue;
    }
    const key = moduleKey(ident.name, ident.revision);
    if (seen.has(key)) {
      conflicts.push({ name: key, existing: seen.get(key)!, incoming: item.source });
    } else if (byName.has(ident.name)) {
      diagnostics.push({
        file: item.source,
        line: 1,
        message: `同一模块存在多个修订本：${[...byName.get(ident.name)!, key].join(', ')}（解析时优先最新修订本）`,
        severity: 'warning'
      });
    }
    seen.set(key, item.source);
    byName.set(ident.name, [...(byName.get(ident.name) ?? []), key]);
    modules.push({ ...ident, name: ident.name, text: item.text, source: item.source, scope: 'workspace' });
  }

  const incomingNames = new Set(modules.map(m => m.name));
  const contextNames = new Set(contextModules.map(m => m.name).filter(n => !incomingNames.has(n)));
  const source = composeModuleChain(contextModules.length
    ? [sourceOfModules(modules), sourceOfModules(contextModules)]
    : [sourceOfModules(modules)]);
  const names = modules.filter(m => !m.text.trimStart().startsWith('submodule')).map(m => m.name);
  const missingDeps = new Set<string>();
  const satisfiedDeps = new Set<string>();
  if (names.length) {
    try {
      const schema = await compileSchema({ modules: names, source });
      for (const d of schema.diagnostics) {
        // Missing imports are resolvable by global / workspace / device auto / builtin sources:
        // never reject a valid YANG file just because a dependency was not selected together.
        const missing = d.code === 'missing-module' || d.code === 'module-not-found';
        if (missing) {
          const m = /(?:module|submodule)\s+['"]?([^'"\s]+)['"]?\s+(?:was not found|not found)/i.exec(d.message)
            ?? /['"]([^'"]+)['"]/.exec(d.message);
          const dep = m?.[1];
          if (dep) {
            if (contextNames.has(dep)) {
              satisfiedDeps.add(dep);
              continue; // Resolved from global / workspace / device auto context.
            }
            missingDeps.add(dep);
          }
        }
        diagnostics.push({
          file: d.location.source ?? '',
          line: d.location.line,
          message: `${d.code}: ${d.message}`,
          severity: missing ? 'warning' : d.severity
        });
      }
    } catch (err) {
      diagnostics.push({ file: '', line: 1, message: err instanceof Error ? err.message : String(err), severity: 'error' });
    }
  }
  for (const text of texts) {
    for (const dep of declaredDeps(text.text)) {
      if (contextNames.has(dep) && !incomingNames.has(dep)) satisfiedDeps.add(dep);
    }
  }

  return {
    modules: modules.map(m => ({ name: m.name, revision: m.revision, source: m.source })),
    missingDeps: [...new Set([...missingDeps].filter(d => !satisfiedDeps.has(d)))],
    satisfiedDeps: [...satisfiedDeps],
    conflicts,
    diagnostics
  };
}

/** Disk cache for YANG source texts; bounded by maxMb (§7.2). */
export class ModelCache {
  constructor(private readonly root: string, private readonly maxMb = 200) {}

  private pathForKey(key: string): string {
    return join(this.root, `${key.replace(/[^A-Za-z0-9@._-]/g, '_')}.yang`);
  }

  async get(key: string): Promise<string | undefined> {
    try {
      return await readFile(this.pathForKey(key), 'utf8');
    } catch {
      return undefined;
    }
  }

  async put(key: string, text: string): Promise<void> {
    await mkdir(this.root, { recursive: true });
    await writeFile(this.pathForKey(key), text, 'utf8');
    await this.enforceLimit();
  }

  async clear(): Promise<void> {
    await rm(this.root, { recursive: true, force: true });
  }

  private async enforceLimit(): Promise<void> {
    let entries;
    try {
      entries = await readdir(this.root, { withFileTypes: true });
    } catch {
      return;
    }
    const files = await Promise.all(entries.filter(e => e.isFile()).map(async e => {
      const full = join(this.root, e.name);
      const { size } = await readFile(full).then(b => ({ size: b.length }), () => ({ size: 0 }));
      return { full, size, mtime: e.name };
    }));
    let total = files.reduce((sum, f) => sum + f.size, 0);
    const limit = this.maxMb * 1024 * 1024;
    if (total <= limit) return;
    files.sort((a, b) => a.mtime.localeCompare(b.mtime));
    for (const f of files) {
      if (total <= limit) break;
      await rm(f.full, { force: true });
      total -= f.size;
    }
  }
}
