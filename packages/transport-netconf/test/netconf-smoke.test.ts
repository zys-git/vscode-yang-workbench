import { describe, expect, it } from 'vitest';
import { FakeServer } from '@node-net/netconf/testing';
import { x } from '@node-net/netconf';
import { buildSchemaBundle, buildSourceChain, compileFromModuleNames } from '@yang-workbench/core';
import type { DeviceConfig, YangModuleSource } from '@yang-workbench/core/protocol';
import { YangEngine } from '@yang-workbench/core/worker';
import { CommitFailure, createNetconfSession } from '@yang-workbench/transport-netconf';

const TEST_YANG = `module test-device {
  yang-version 1.1;
  namespace "urn:example:test-device";
  prefix td;
  container system {
    leaf hostname { type string; mandatory true; }
  }
  list interface {
    key name;
    leaf name { type string; }
    leaf mtu { type uint16 { range "68..65535"; } }
  }
}`;

const IF_NS = 'urn:example:test-device';
const device: DeviceConfig = {
  id: 'sr1', name: 'sr1', protocol: 'netconf', host: '127.0.0.1', port: 830, username: 'admin', auth: 'password'
};

function makeServer(failCommit = false): FakeServer {
  return new FakeServer({
    capabilities: [
      'urn:ietf:params:netconf:base:1.0',
      'urn:ietf:params:netconf:base:1.1',
      'urn:ietf:params:netconf:capability:candidate:1.0',
      'urn:ietf:params:netconf:capability:validate:1.1',
      'urn:ietf:params:netconf:capability:confirmed-commit:1.1'
    ],
    handler: (rpc, ctx) => {
      const op = ctx.operation?.name;
      if (op === 'get-schema') {
        const identifier = ctx.operation?.elements.find(e => e.name === 'identifier')?.text() ?? '';
        return { body: [x('data', { xmlns: 'urn:ietf:params:xml:ns:netconf:base:1.0' }, identifier === 'test-device' ? TEST_YANG : '')] };
      }
      if (op === 'get-config' || op === 'get') {
        return { data: x('system', { xmlns: IF_NS }, x('hostname', {}, 'sr1')) };
      }
      if (op === 'edit-config' && failCommit) {
        return { errors: [{ type: 'application', tag: 'operation-failed', path: '/td:system/td:hostname', message: 'rejected by device' }] };
      }
      return 'ok';
    }
  });
}

describe('NETCONF no-UI smoke (§9 开工第一步)', () => {
  it('connect → get-schema → compile → SchemaBundle → decode → buildCommitText → edit-config → read-back', async () => {
    const server = makeServer();
    const session = await createNetconfSession({
      device,
      secrets: {},
      verifyHostKey: async () => true,
      transport: server.transport()
    });

    const caps = await session.capabilities();
    expect(caps.protocol).toBe('netconf');
    expect(caps.datastores).toContain('candidate');

    const autoSource = await session.getSchemaSource();
    expect(autoSource).toBeDefined();
    const fetched = await autoSource!.load('test-device');
    expect(fetched?.text).toContain('module test-device');
    expect(await autoSource!.load('zxr10-of-config', '2025-03-31')).toBeUndefined();
    expect(session.getSchemaDiagnostics()['zxr10-of-config@2025-03-31']).toContain('rpc-reply 中无 <data>');

    const source = buildSourceChain({ auto: [autoSource as YangModuleSource] });
    const schema = await compileFromModuleNames(['test-device'], source);
    expect(schema.errors).toEqual([]);

    const bundle = await buildSchemaBundle({
      deviceId: device.id,
      target: 'candidate',
      format: 'xml',
      modules: [{ name: 'test-device', revision: fetched?.revision, text: fetched!.text, source: 'get-schema', scope: 'auto' }],
      schemaModules: schema.allModules.map(m => ({ name: m.name, revision: m.revision }))
    });

    const engine = new YangEngine();
    await engine.loadSchema(bundle);
    const read = await session.read('candidate');
    expect(read.format).toBe('xml');
    const before = engine.decode(read.text, 'xml');
    expect(engine.validate(before)).toEqual([]);

    const after = engine.decode(
      `<system xmlns="urn:example:test-device"><hostname>sr2</hostname></system>
       <interface xmlns="urn:example:test-device"><name>eth0</name><mtu>1500</mtu></interface>`,
      'xml'
    );
    const changes = engine.diff(before, after);
    const commitText = engine.buildCommitText(before, after, changes.map((_, i) => i), 'xml');
    expect(commitText).toContain('operation="replace"');
    expect(commitText).toContain('1500');

    await session.commit(commitText, { target: 'candidate', lock: true });
    const editReq = server.requests.find(r => r.child('edit-config') !== undefined);
    expect(editReq).toBeDefined();
    const serialized = editReq ? editReq.toString() : '';
    expect(serialized).toContain('sr2');
    expect(serialized).toContain('1500');

    const back = await session.read('candidate');
    expect(back.text).toContain('sr1');
    expect(server.problems).toEqual([]);
    await session.close();
  });

  it('runs a generic <get> query and returns the rpc-reply XML', async () => {
    const server = makeServer();
    const session = await createNetconfSession({
      device, secrets: {}, verifyHostKey: async () => true, transport: server.transport()
    });
    const result = await session.query(`<get xmlns="urn:ietf:params:xml:ns:netconf:base:1.0">
      <filter type="subtree"><system xmlns="urn:example:test-device"/></filter>
    </get>`);
    expect(result.text).toContain('<rpc-reply');
    expect(result.text).toContain('sr1');
    const req = server.requests.find(r => r.child('get') !== undefined);
    expect(req).toBeDefined();
    expect(req!.toString()).toContain('filter');
    await expect(session.query('<rpc message-id="1"><get/></rpc>')).rejects.toThrow('而不是 <rpc>');
    await expect(session.query('   ')).rejects.toThrow('查询语句为空');
    await session.close();
  });

  it('surfaces structured RpcError on failed commit', async () => {
    const server = makeServer(true);
    const session = await createNetconfSession({
      device, secrets: {}, verifyHostKey: async () => true, transport: server.transport()
    });
    await expect(session.commit('<system xmlns="urn:example:test-device"><hostname>bad</hostname></system>', { target: 'candidate' }))
      .rejects.toMatchObject({
        name: 'CommitFailure',
        error: { tag: 'operation-failed', path: '/td:system/td:hostname', message: 'rejected by device' }
      });
    await session.close();
  });

  it('reports unexpected server-side session close with a reason', async () => {
    const server = new FakeServer({
      capabilities: ['urn:ietf:params:netconf:base:1.1'],
      handler: (_rpc, ctx) => {
        if (ctx.operation?.name === 'get-config') ctx.server.end();
        return undefined;
      }
    });
    const phases: string[] = [];
    let closedReason = '';
    const session = await createNetconfSession({
      device, secrets: {}, verifyHostKey: async () => true, transport: server.transport(),
      onPhase: (phase, detail) => phases.push(`${phase}:${detail ?? ''}`),
      onClosed: reason => { closedReason = reason; }
    });
    await expect(session.read('running')).rejects.toThrow();
    expect(phases.some(p => p.startsWith('TRANSPORT_READY:') && p.includes('keepalive=0s（已禁用）'))).toBe(true);
    expect(phases.some(p => p.startsWith('TCP_SSH_CONNECT_START:'))).toBe(true);
    expect(phases.some(p => p.startsWith('SESSION_CLOSED:'))).toBe(true);
    expect(closedReason).toContain('SessionClosedError: The server closed the connection');
  });
});
