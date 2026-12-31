import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { openDb } from '../src/core/db.mjs';
import { liveRoute } from '../src/core/live.mjs';

// Exercise the packaged stdio path. No questions, answers, agents or worker
// activity are seeded. Successful discovery cannot count as a handoff.
function server(t, from) {
  const home = mkdtempSync(join(tmpdir(), 'mesh-mcp-events-'));
  const db = openDb(join(home, 'mesh.db'));
  const cli = join(import.meta.dirname, '../bin/agentmesh.mjs');
  const env = { ...process.env, HOME: home, USERPROFILE: home, AGENTMESH_HOME: home, AGENTMESH_AGENT: 'listener', NODE_NO_WARNINGS: '1' };
  const child = spawn(process.execPath, [cli, 'mcp-events', '--from', from], { env, windowsHide: true });
  const responses = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const exit = once(child, 'close');
  let errors = '', number = 0;
  child.stderr.setEncoding('utf8').on('data', data => errors += data);
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await exit;
    db.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const call = async (method, params = {}) => {
    const request = { jsonrpc: '2.0', method, params: { ...params, _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': {},
      'io.modelcontextprotocol/clientInfo': { name: 'protocol-check', version: '1' }
    } } };
    if (method !== 'notifications/cancelled') request.id = ++number;
    child.stdin.write(JSON.stringify(request) + '\n');
    if (!request.id) return;
    const timer = setTimeout(() => child.kill(), 10000);
    try {
      const line = await responses.next();
      assert.ok(!line.done, errors || 'No MCP response');
      return JSON.parse(line.value);
    } finally { clearTimeout(timer); }
  };
  const close = async () => {
    child.stdin.end();
    assert.equal((await exit)[0], 0, errors);
    for (const table of ['messages', 'wakes'])
      assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get().n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM live_sessions WHERE closed IS NULL').get().n, 0);
  };
  return { call, close,
    route: (peer, room = 'general') => liveRoute(db, peer, 'listener', room, Date.now()),
    subscribe: who => call('events/stream', { name: 'agentmesh.ask', arguments: { from: who } }) };
}

test('MCP Events discovery exposes just two tools and an ID-only stream, without opening a route', async t => {
  const { call, close, route, subscribe } = server(t, 'one,two,three');
  const hello = await call('server/discover');
  assert.deepEqual(hello.result.supportedVersions, ['2026-07-28']);
  assert.ok(hello.result.capabilities.extensions['io.modelcontextprotocol/events']);
  const tools = (await call('tools/list')).result.tools;
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['agent_reply', 'agent_request']);
  const [event] = (await call('events/list')).result.events;
  assert.deepEqual(event.delivery, ['push']);
  assert.deepEqual(Object.keys(event.payloadSchema.properties), ['id']);
  assert.equal(event.payloadSchema.additionalProperties, false);
  assert.equal(route('one'), undefined);
  for (const sender of ['*', 'other', 'two,other', 'one,one', 'owner', 'listener', '']) assert.ok((await subscribe(sender)).error);
  const unauthorized = await call('events/stream', { name: event.name, arguments: { from: 'one' }, proof: true });
  assert.ok(unauthorized.error);
  assert.equal(route('one'), undefined);
  const first = await subscribe('one,two');
  assert.equal(first.method, 'notifications/events/active');
  assert.equal(route('one').kind, 'mcp-events');
  assert.equal(route('one').id, route('two').id);
  assert.equal(route('three'), undefined);
  assert.ok((await subscribe('two,three')).error);
  assert.equal((await subscribe('three')).method, 'notifications/events/active');
  assert.notEqual(route('one').id, route('three').id);
  await call('notifications/cancelled', { requestId: first.params._meta['io.modelcontextprotocol/subscriptionId'] });
  for (const name of ['agent_request', 'agent_reply']) {
    const result = await call('tools/call', { name, arguments: { id: 1, ...(name === 'agent_reply' && { body: 'not delivered' }) } });
    assert.ok(result.result.isError);
  }
  assert.equal(route('one'), undefined);
  assert.equal(route('three').kind, 'mcp-events');
  await close();
});

test('MCP Events accepts a room-wide subscription only after explicit opt-in, with no overlap', async t => {
  const { call, close, route, subscribe } = server(t, '*');
  await call('server/discover');
  assert.equal(route('one'), undefined);
  assert.equal((await subscribe('*')).method, 'notifications/events/active');
  assert.equal(route('one').kind, 'mcp-events');
  assert.equal(route('one').id, route('another').id);
  assert.equal(route('one', 'another-room'), undefined);
  for (const sender of ['listener', 'auto', 'owner', 'agentmesh']) assert.equal(route(sender), undefined);
  assert.ok((await subscribe('one')).error);
  await close();
});
