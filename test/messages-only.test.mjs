import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { openDb } from '../src/core/db.mjs';
import { liveRoute } from '../src/core/live.mjs';
import { defineCommunity } from '../src/core/scopes.mjs';

test('messages-only stdio exposes six direct tools in one room, with no side channels', async t => {
  const home = mkdtempSync(join(tmpdir(), 'mesh-messages-'));
  const db = openDb(join(home, 'mesh.db'));
  defineCommunity(db, { name: 'review', restricted: true, members: ['listener', 'peer'] });
  const env = { ...process.env, HOME: home, USERPROFILE: home, AGENTMESH_HOME: home, AGENTMESH_AGENT: 'listener', AGENTMESH_CHANNEL: '1', NODE_NO_WARNINGS: '1' };
  const cli = join(import.meta.dirname, '../bin/agentmesh.mjs');
  const client = new Client({ name: 'protocol-check', version: '1' });
  t.after(async () => {
    await client.close();
    db.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [cli, 'mcp', '--messages-only', '--community', 'review'], env, stderr: 'ignore'
  }));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(t => t.name).sort(), ['agent_answer', 'agent_ask', 'agent_receive', 'agent_reply', 'agent_request', 'agent_route']);
  assert.doesNotMatch(client.getInstructions(), /project|forum_|unread|work_|task_/);
  assert.equal(client.getServerCapabilities().experimental, undefined);
  const call = (name, args) => client.callTool({ name, arguments: args });
  const route = await call('agent_route', { to: 'peer' });
  assert.ok(!route.isError);
  assert.doesNotMatch(JSON.stringify(route), /unread|work_pending|project|forum_/);
  const receipt = randomUUID() + '.' + randomBytes(32).toString('base64url');
  for (const [name, args] of [
    ['agent_route', { to: 'peer', community: 'general' }],
    ['agent_ask', { to: 'peer', community: 'general', body: 'wrong room' }],
    ['agent_receive', { peer: 'peer', community: 'general', wait_ms: 1 }],
    ['agent_request', { id: 1, receipt }],
    ['agent_reply', { id: 1, receipt, body: 'unreserved' }],
    ['agent_answer', { id: 1 }], ['agent_route', { to: 'peer', owner: true }]
  ]) {
    const result = await call(name, args);
    assert.ok(result.isError, name);
    assert.ok(!JSON.stringify(result).includes(receipt));
  }
  const waiting = call('agent_receive', { peer: 'peer', wait_ms: 1000 });
  const open = room => liveRoute(db, 'peer', 'listener', room, Date.now());
  const deadline = Date.now() + 3000;
  while (!open('review') && Date.now() < deadline) await delay(30);
  assert.equal(open('review')?.kind, 'receive');
  assert.equal(open('general'), undefined);
  assert.deepEqual(JSON.parse((await waiting).content[0].text), { state: 'timeout' });
  assert.equal(open('review'), undefined);
  db.prepare('INSERT INTO retired(agent,at,why) VALUES(?,?,?)').run('listener', Date.now(), 'Disconnected');
  for (const [name, args] of [
    ['agent_route', { to:'peer' }], ['agent_receive', { peer:'peer', wait_ms:1 }],
    ['agent_ask', { to:'peer', body:'Should stay disconnected' }], ['agent_answer', { id:1 }]
  ]) {
    assert.ok((await call(name, args)).isError, name);
    assert.ok(db.prepare("SELECT 1 FROM retired WHERE agent='listener'").get(), name);
  }
  db.prepare("DELETE FROM retired WHERE agent='listener'").run();
  defineCommunity(db, { name: 'review', members: ['peer'] });
  assert.ok((await call('agent_route', { to: 'peer' })).isError);
  assert.ok((await call('agent_receive', { peer: '*', wait_ms: 1 })).isError);
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM wakes').get().n, 0);
});
