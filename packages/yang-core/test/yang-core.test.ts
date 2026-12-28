import { describe, expect, it, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { YangEngine } from '../src/worker.js';
import {
  ModelCache,
  buildSchemaBundle,
  buildSourceChain,
  extractNetconfOperation,
  operationOfXml,
  parseModuleIdentity,
  precheckModules,
  readModuleDirectory
} from '../src/host.js';
import type { SchemaBundle } from '../src/protocol.js';

const TEST_YANG = `module test-device {
  yang-version 1.1;
  namespace "urn:example:test-device";
  prefix td;

  container system {
    leaf hostname { type string; mandatory true; }
    leaf enabled { type boolean; default true; }
  }

  list interface {
    key name;
    leaf name { type string; }
    leaf mtu { type uint16 { range "68..65535"; } }
    leaf enabled { type boolean; }
  }
}
`;

const bundle: SchemaBundle = {
  modules: { 'test-device': TEST_YANG },
  format: 'xml',
  revision: 'dev1:candidate:test'
};

async function engine(): Promise<YangEngine> {
  const e = new YangEngine();
  await e.loadSchema(bundle);
  return e;
}

describe('YangEngine', () => {
  it('decodes XML, builds a UI snapshot and validates mandatory nodes', async () => {
    const e = await engine();
    const before = e.decode('<system xmlns="urn:example:test-device"/>', 'xml', true);
    const issues = e.validate(before);
    expect(issues.some(i => i.code === 'missing-mandatory')).toBe(true);

    const snap = e.snapshot(before, true);
    expect(snap[0]?.name).toBe('system');
    expect(snap[0]?.line).toBe(1);

    const after = e.decode('<system xmlns="urn:example:test-device"><hostname>sr1</hostname></system>', 'xml', true);
    expect(e.validate(after)).toEqual([]);
  });

  it('applies Visual Tree edits and round-trips through encode/decode', async () => {
    const e = await engine();
    let tree = e.decode('<system xmlns="urn:example:test-device"><hostname>sr1</hostname></system>', 'xml');
    const ifPath = e.applyEdit(tree, { op: 'addChild', parentPath: '/', childName: 'interface', keys: { name: 'eth0' } });
    expect(ifPath).toContain('eth0');
    e.applyEdit(tree, { op: 'setValue', path: `${ifPath}/mtu`, value: '1500' });
    const text = e.encode(tree, 'xml');
    expect(text).toContain('<mtu>1500</mtu>');

    tree = e.decode(text, 'xml');
    expect(e.validate(tree)).toEqual([]);
    e.applyEdit(tree, { op: 'remove', path: ifPath });
    expect(e.encode(tree, 'xml')).not.toContain('eth0');
  });

  it('creates placeholder list entries with an empty string key and flags them as pending', async () => {
    const e = await engine();
    let tree = e.decode('<system xmlns="urn:example:test-device"><hostname>sr1</hostname></system>', 'xml');
    const listPath = e.applyEdit(tree, { op: 'addChild', parentPath: '/', childName: 'interface', keys: { name: '' } });
    expect(listPath).toContain("name=''");
    const text = e.encode(tree, 'xml');
    expect(text).toContain('<name/>');
    tree = e.decode(text, 'xml');
    const list = e.snapshot(tree, true)[1];
    expect(list?.pending).toBe(true);
    expect(list?.keys?.name).toBe('');
    // Filling the empty key turns the entry into a normal, addressed list entry.
    const filled = e.applyEdit(tree, { op: 'setValue', path: `${listPath}/name`, value: 'eth1' });
    expect(filled).toContain("name='eth1'");
    expect(e.snapshot(tree, true)[1]?.pending).toBeFalsy();
    // The same placeholder cannot be created twice.
    expect(() => e.applyEdit(tree, { op: 'addChild', parentPath: '/', childName: 'interface', keys: { name: 'eth1' } }))
      .toThrow(/DUPLICATE_LIST_ENTRY/);
  });

  it('marks empty string leaves as pending and reports type emptiness for model nodes', async () => {
    const e = await engine();
    const tree = e.decode('<system xmlns="urn:example:test-device"><hostname/></system>', 'xml');
    const host = e.snapshot(tree, true)[0]?.children[0];
    expect(host?.value).toBe('');
    expect(host?.pending).toBe(true);
    expect(host?.allowsEmpty).toBe(true);
    expect(e.validate(tree)).toEqual([]);

    const roots = e.modelRoots('test-device');
    const system = roots.find(n => n.name === 'system');
    expect(system?.allowsEmpty).toBe(false);
    const children = e.modelChildren('/test-device:system');
    expect(children.find(n => n.name === 'hostname')?.allowsEmpty).toBe(true);
    expect(children.find(n => n.name === 'enabled')?.allowsEmpty).toBe(true);
    const iface = roots.find(n => n.name === 'interface');
    expect(iface?.emptyKeys).toEqual(['name']);
    const ifaceChildren = e.modelChildren(iface!.queryPath);
    expect(ifaceChildren.find(n => n.name === 'mtu')?.allowsEmpty).toBe(true);
  });

  it('supports empty placeholders for non-string leaf types and fills them in place', async () => {
    const e = await engine();
    const initial = '<system xmlns="urn:example:test-device"><hostname>sr1</hostname></system>';
    let tree = e.decode(initial, 'xml');
    const ifPath = e.applyEdit(tree, { op: 'addChild', parentPath: '/', childName: 'interface', keys: { name: '' } });
    const mtuPath = e.applyEdit(tree, { op: 'addChild', parentPath: ifPath, childName: 'mtu' });
    const enabledPath = e.applyEdit(tree, { op: 'addChild', parentPath: ifPath, childName: 'enabled' });
    const text = e.encode(tree, 'xml');
    expect(text).toContain('<name/>');
    expect(text).toContain('<mtu/>');
    expect(text).toContain('<enabled/>');

    // Empty typed leaves decode back as pending placeholders instead of failing strict typing.
    tree = e.decode(text, 'xml');
    const rows = e.snapshot(tree, true);
    const iface = rows[1];
    expect(iface?.pending).toBe(true);
    expect(iface?.children?.find(n => n.name === 'mtu')?.pending).toBe(true);
    expect(iface?.children?.find(n => n.name === 'enabled')?.pending).toBe(true);
    expect(e.validate(tree).some(i => i.path === mtuPath)).toBe(false);

    const filled = e.applyEdit(tree, { op: 'setValue', path: mtuPath, value: '1500' });
    expect(filled).toBe(mtuPath);
    const enabledFilled = e.applyEdit(tree, { op: 'setValue', path: enabledPath, value: 'true' });
    expect(enabledFilled).toBe(enabledPath);
    const keyFilled = e.applyEdit(tree, { op: 'setValue', path: `${ifPath}/name`, value: 'eth0' });
    expect(keyFilled).toContain("name='eth0'");
    expect(() => e.applyEdit(tree, { op: 'setValue', path: mtuPath, value: 'abc' })).toThrow();
  });

  it('builds a NETCONF <get> subtree filter for any schema node', async () => {
    const e = await engine();
    const root = e.queryFor('/test-device:system');
    expect(root.xml).toContain('<get xmlns="urn:ietf:params:xml:ns:netconf:base:1.0">');
    expect(root.xml).toContain('<filter type="subtree">');
    expect(root.xml).toContain('<system xmlns="urn:example:test-device"/>');
    expect(root.path).toBe('/test-device:system');

    const leaf = e.queryFor('/test-device:interface/mtu');
    expect(leaf.xml).not.toContain('<system');
    expect(leaf.xml).toContain('<interface xmlns="urn:example:test-device">');
    expect(leaf.xml).toMatch(/<mtu xmlns="urn:example:test-device"\/>/);
    expect(leaf.xml).not.toContain('[name=');
    expect(() => e.queryFor('/test-device:missing')).toThrow('NODE_NOT_FOUND');
  });

  it('reports decode errors as serializable issues', async () => {
    const e = await engine();
    expect(() => e.decode('<system xmlns="urn:example:test-device"><unknown>x</unknown></system>', 'xml')).toThrow();
    try {
      e.decode('<system xmlns="urn:example:test-device"><unknown>x</unknown></system>', 'xml');
    } catch (err) {
      const issues = e.decodeIssues(err);
      expect(issues[0]?.code).toBe('unknown-node');
      expect(issues[0]?.message.length).toBeGreaterThan(0);
    }
  });

  it('computes diff and builds NETCONF edit-config text with nc:operation', async () => {
    const e = await engine();
    const before = e.decode('<system xmlns="urn:example:test-device"><hostname>sr1</hostname></system>', 'xml');
    const after = e.decode(`<system xmlns="urn:example:test-device"><hostname>sr2</hostname></system>
      <interface xmlns="urn:example:test-device"><name>eth0</name><mtu>1500</mtu></interface>`, 'xml');
    const changes = e.diff(before, after);
    expect(changes.length).toBeGreaterThanOrEqual(2);

    const all = e.buildCommitText(before, after, changes.map((_, i) => i), 'xml');
    expect(all).toContain('operation="replace"');
    expect(all).toContain('1500');

    const onlyFirst = e.buildCommitText(before, after, [0], 'xml');
    expect(onlyFirst).toContain('sr2');
    expect(onlyFirst).not.toContain('1500');
  });

  it('answers schema children / describe / complete queries', async () => {
    const e = await engine();
    expect(e.children('/').map(c => c.name)).toContain('system');
    expect(e.children('/system')?.map(c => c.name)).toContain('hostname');
    expect(e.describe('/system/hostname')?.mandatory).toBe(true);
    expect(e.complete('/sys').length).toBeGreaterThan(0);
  });

  it('lists every model file and lazily browses model nodes', async () => {
    const e = await engine();
    const models = e.modelList();
    expect(models.map(m => m.name)).toContain('test-device');
    expect(models.find(m => m.name === 'test-device')?.implemented).toBe(true);

    const roots = e.modelRoots('test-device');
    expect(roots.map(r => r.name)).toEqual(expect.arrayContaining(['system', 'interface']));
    const system = roots.find(r => r.name === 'system')!;
    expect(system.configPath).toBe('/system');
    expect(system.queryPath).toContain('test-device:system');
    expect(system.kind).toBe('container');

    const kids = e.modelChildren(system.queryPath);
    const hostname = kids.find(k => k.name === 'hostname')!;
    expect(hostname.kind).toBe('leaf');
    expect(hostname.mandatory).toBe(true);
    expect(hostname.configPath).toBe('/system/hostname');
    expect(hostname.typeText).toContain('string');

    const chain = e.modelPath(hostname.queryPath);
    expect(chain.map(n => n.name)).toEqual(['system', 'hostname']);
    expect(chain.at(-1)?.configPath).toBe('/system/hostname');
  });
});

describe('host schema authority', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true })));
  });

  it('parses module identity and reads module directory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'yw-modules-'));
    dirs.push(dir);
    const { writeFile } = await import('node:fs/promises');
    await writeFile(join(dir, 'test-device.yang'), TEST_YANG);
    expect(parseModuleIdentity(TEST_YANG)).toEqual({ name: 'test-device', revision: undefined, format: 'yang' });
    const mods = await readModuleDirectory(dir, 'workspace');
    expect(mods).toHaveLength(1);
    expect(mods[0]?.name).toBe('test-device');

    const bundleOut = await buildSchemaBundle({
      deviceId: 'd1', target: 'candidate', format: 'xml', modules: mods,
      schemaModules: [{ name: 'test-device' }]
    });
    expect(bundleOut.modules['test-device']).toBe(TEST_YANG);
    expect(bundleOut.revision).toMatch(/^d1:candidate:[0-9a-f]{12}$/);
  });

  it('locks device override chain without falling back to automatic sources', async () => {
    const chain = buildSourceChain({
      deviceManual: [{ name: 'test-device', text: TEST_YANG, source: 'manual.yang', scope: 'device', override: true }],
      deviceOverride: true
    });
    expect(await chain.load('test-device')).toBeDefined();
    expect(await chain.load('nonexistent-module')).toBeUndefined();
  });

  it('prechecks imported modules and reports diagnostics', async () => {
    const result = await precheckModules([{ text: TEST_YANG, source: 'test-device.yang' }]);
    expect(result.modules[0]?.name).toBe('test-device');
    expect(result.diagnostics.filter(d => d.message.includes('error'))).toEqual([]);

    const bad = await precheckModules([{ text: 'module bad { yang-version 1.1; import missing-dep { prefix md; } }', source: 'bad.yang' }]);
    expect(bad.missingDeps.length + bad.diagnostics.length).toBeGreaterThan(0);
  });

  it('classifies precheck diagnostics with severity and extracts missing dependencies', async () => {
    const missing = await precheckModules([{
      text: 'module uses-missing { yang-version 1.1; namespace "urn:x:uses"; prefix x; import nope { prefix n; } leaf a { type string; } }',
      source: 'uses-missing.yang'
    }]);
    expect(missing.modules[0]?.name).toBe('uses-missing');
    expect(missing.missingDeps).toContain('nope');
    // Missing imports can be satisfied by other imported scopes / auto source / builtin models:
    // they are warnings, never a reason to reject the whole YANG file during import.
    expect(missing.diagnostics.some(d => d.severity === 'error')).toBe(false);
    expect(missing.diagnostics.every(d => d.severity === 'warning')).toBe(true);

    const syntax = await precheckModules([{ text: 'module broken { namespace "urn:x:broken"; prefix b; leaf a { type string } }', source: 'broken.yang' }]);
    expect(syntax.diagnostics.every(d => d.severity === 'error')).toBe(true);

    const unparsable = await precheckModules([{ text: 'not a yang file', source: 'junk.yang' }]);
    expect(unparsable.modules).toEqual([]);
    expect(unparsable.diagnostics[0]?.severity).toBe('error');
    expect(unparsable.diagnostics[0]?.file).toBe('junk.yang');
  });

  it('resolves import dependencies from global / workspace context during precheck', async () => {
    const depText = 'module nope { yang-version 1.1; namespace "urn:x:nope"; prefix n; leaf b { type string; } }';
    const incoming = 'module uses-dep { yang-version 1.1; namespace "urn:x:uses"; prefix x; import nope { prefix n; } leaf a { type n:b; } }';
    const ok = await precheckModules([{ text: incoming, source: 'uses-dep.yang' }], {
      context: [{ text: depText, source: 'global/nope.yang' }]
    });
    expect(ok.satisfiedDeps).toContain('nope');
    expect(ok.missingDeps).toEqual([]);
    expect(ok.diagnostics.some(d => d.message.includes('nope'))).toBe(false);

    const missing = await precheckModules([{ text: incoming, source: 'uses-dep.yang' }], {
      context: [{ text: 'module unrelated { namespace "urn:x:u"; prefix u; leaf z { type string; } }', source: 'workspace/unrelated.yang' }]
    });
    expect(missing.missingDeps).toContain('nope');
  });

  it('keeps override lock scoped to overridden modules and their dependencies', async () => {
    const autoSource = {
      async load(name: string) {
        if (name === 'other-auto') return { text: 'module other-auto { namespace "urn:x:auto"; prefix oa; leaf a { type string; } }' };
        if (name === 'fallback-dep') return { text: 'module fallback-dep { namespace "urn:x:dep"; prefix fd; leaf d { type string; } }' };
        return undefined;
      }
    };
    const manual = [{
      name: 'device-mod',
      text: 'module device-mod { yang-version 1.1; namespace "urn:x:device"; prefix dm; import fallback-dep { prefix fd; } leaf a { type string; } }',
      source: 'manual.yang',
      scope: 'device' as const,
      override: true
    }];
    const locked = buildSourceChain({ deviceManual: manual, deviceOverride: true, auto: [autoSource] });
    expect(await locked.load('device-mod')).toBeDefined();
    expect(await locked.load('other-auto')).toBeDefined();
    // A missing dependency of an overridden module must not silently come from auto.
    expect(await locked.load('fallback-dep')).toBeUndefined();

    const unlocked = buildSourceChain({ deviceManual: [{ ...manual[0], override: false }], deviceOverride: false, auto: [autoSource] });
    expect(await unlocked.load('fallback-dep')).toBeDefined();
    expect(await unlocked.load('device-mod')).toBeDefined();
  });

  it('enforces ModelCache size limit', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'yw-cache-'));
    dirs.push(dir);
    const cache = new ModelCache(dir, 0.001);
    await cache.put('a', 'x'.repeat(700));
    await cache.put('b', 'y'.repeat(700));
    expect(await cache.get('a')).toBeUndefined();
    expect(await cache.get('b')).toBe('y'.repeat(700));
  });
});

describe('pasted NETCONF RPC normalization', () => {
  const pasted = `<?xml version="1.0" encoding="utf-8"?>
<rpc message-id="101" xmlns="urn:ietf:params:xml:ns:netconf:base:1.0" xmlns:xc="urn:ietf:params:xml:ns:netconf:base:1.0">
  <edit-config>
    <target><running/></target>
    <default-operation>merge</default-operation>
    <config>
      <telemetry-system xmlns="http://openconfig.net/yang/telemetry"><foo>bar</foo></telemetry-system>
    </config>
  </edit-config>
</rpc>`;

  it('strips XML declaration and <rpc> wrapper while preserving namespaces and operation', () => {
    const op = extractNetconfOperation(pasted);
    expect(op.startsWith('<edit-config')).toBe(true);
    expect(op).not.toContain('message-id=');
    expect(op).toContain('xmlns="urn:ietf:params:xml:ns:netconf:base:1.0"');
    expect(op).toContain('<telemetry-system xmlns="http://openconfig.net/yang/telemetry">');
    expect(operationOfXml(pasted)).toBe('edit-config');
  });

  it('accepts bare operation elements and wraps bare config fragments', () => {
    const bare = '<get-config xmlns="urn:ietf:params:xml:ns:netconf:base:1.0"><source><running/></source></get-config>';
    expect(extractNetconfOperation(bare)).toContain('<get-config');
    expect(operationOfXml(bare)).toBe('get-config');
    const fragment = '<telemetry-system xmlns="http://openconfig.net/yang/telemetry"><foo>bar</foo></telemetry-system>';
    const wrapped = extractNetconfOperation(fragment, 'candidate');
    expect(wrapped).toContain('<target><candidate/></target>');
    expect(wrapped).toContain('<config>' + fragment + '</config>');
    expect(operationOfXml(wrapped)).toBe('edit-config');
  });
});

describe('mandatory sibling generation', () => {
  const YANG = `module zxr10-of-config {
    yang-version 1.1;
    namespace "urn:zxr10:of-config";
    prefix oc;
    container configuration {
      container capable-switch {
        leaf id {
          type string { pattern "[a-z][a-z0-9+.-]*:.*"; length "1..63"; }
          mandatory true;
        }
        leaf enabled { type boolean; }
      }
    }
  }`;
  const myBundle: SchemaBundle = { modules: { 'zxr10-of-config': YANG }, format: 'xml', revision: 'mandatory-test' };

  it('fills mandatory sibling leaves when generating a child node', async () => {
    const e = new YangEngine();
    await e.loadSchema(myBundle);
    const tree = e.decode('', 'xml');
    const cfg = e.applyEdit(tree, { op: 'addChild', parentPath: '/', childName: 'configuration' });
    const sw = e.applyEdit(tree, { op: 'addChild', parentPath: cfg, childName: 'capable-switch' });
    const enabled = e.applyEdit(tree, { op: 'addChild', parentPath: sw, childName: 'enabled', keys: { '': '' } });
    const text = e.encode(tree, 'xml');
    expect(text).toContain('<id/>');
    expect(text).toContain('<enabled/>');
    expect(enabled).toContain('/enabled');
    const snap = e.snapshot(tree, false);
    expect(snap[0]?.children[0]?.children.map(c => c.name).sort()).toEqual(['enabled', 'id']);
    // Empty URI placeholders stay decodable so text↔tree line links remain accurate.
    const decoded = e.decode(text, 'xml', true);
    expect(e.snapshot(decoded, true)[0]?.children[0]?.children.map(c => c.name).sort()).toEqual(['enabled', 'id']);
  });
});

describe('lenient value preservation and state mandatory filtering', () => {
  const YANG = `module test-lenient {
    yang-version 1.1;
    namespace "urn:test:lenient";
    prefix tl;
    container cfg {
      leaf count { type uint16; }
      leaf name { type string; }
    }
    container stats {
      config false;
      leaf denied-operations { type uint32; mandatory true; }
      leaf total { type uint32; }
    }
  }`;
  const bundle: SchemaBundle = { modules: { 'test-lenient': YANG }, format: 'xml', revision: 'lenient-test' };

  it('syncs the tree even when a leaf value fails type validation', async () => {
    const e = new YangEngine();
    await e.loadSchema(bundle);
    const xml = '<cfg xmlns="urn:test:lenient"><count>abc</count><name>ok</name></cfg>';
    const { tree, issues } = e.decodeWithIssues(xml, 'xml', true);
    const snap = e.snapshot(tree, true);
    expect(snap[0]?.children.map(c => c.name).sort()).toEqual(['count', 'name']);
    expect(snap[0]?.children.find(c => c.name === 'count')?.value).toBe('abc');
    expect(e.encode(tree, 'xml')).toContain('<count>abc</count>');
    expect(issues.some(i => i.path?.includes('/count') && /值不合法/.test(i.message))).toBe(true);
    expect(issues[0]?.line).toBeGreaterThan(0);
  });

  it('saves an invalid value entered via the config tree and reports an issue', async () => {
    const e = new YangEngine();
    await e.loadSchema(bundle);
    const tree = e.decode('', 'xml');
    e.applyEdit(tree, { op: 'addChild', parentPath: '/', childName: 'cfg' });
    const res = e.applyEdit(tree, { op: 'setValue', path: '/test-lenient:cfg/count', value: '99999' });
    expect(res).toContain('/count');
    expect(e.lastEditIssues.length).toBe(1);
    expect(e.encode(tree, 'xml')).toContain('<count>99999</count>');
    expect(e.snapshot(tree, false)[0]?.children[0]?.value).toBe('99999');
  });

  it('does not flag mandatory leaves of config false state nodes', async () => {
    const e = new YangEngine();
    await e.loadSchema(bundle);
    const tree = e.decode('<stats xmlns="urn:test:lenient"><total>7</total></stats>', 'xml', false);
    const issues = e.validate(tree, { partial: false });
    expect(issues.some(i => /mandatory/.test(i.message))).toBe(false);
  });
});
