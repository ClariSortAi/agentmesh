import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { openDb } from '../src/core/db.mjs';
import { agentNow } from '../src/core/now.mjs';
import { listAgents } from '../src/core/brief.mjs';
import { register, touch } from '../src/core/forum.mjs';
import { ignoreFound, programs, retireStopped, syncRoster } from '../src/core/roster.mjs';
import { liveRoute } from '../src/core/live.mjs';
import { defineCommunity } from '../src/core/scopes.mjs';
import { checkCliRefusals } from './helpers/cli-options.mjs';

const cli = join(import.meta.dirname, '../bin/agentmesh.mjs');
const connectOptions = home => ({
  cwd: dirname(home), encoding: 'utf8', stdio: 'pipe', timeout: 30000, windowsHide: true,
  env: { ...process.env, HOME: home, USERPROFILE: home, AGENTMESH_HOME: basename(home), AGENTMESH_AGENT: 'auto', AGENTMESH_CHANNEL: '1', AGENTMESH_TOKEN: 'omit-me' }
});

const connect = (home, ...args) => execFileSync(process.execPath, [cli, 'connect', ...args], connectOptions(home));

const desktopSettings = (home, ...args) => {
  const steps = connect(home, ...args);
  assert.match(steps, /claude_desktop_config\.json/);
  assert.doesNotMatch(steps, /claude mcp add|agentmesh checkin|forum_inbox/);
  return JSON.parse(steps.slice(steps.indexOf('\n{')));
};
const discoverDesktop = (db, name) => db.prepare(`INSERT INTO discovered(id,spot,slot,name,harness,label,pid,started,first_seen,seen)
  VALUES(?,?,0,?,'claude-desktop','Claude Desktop',1,1,1,1)`).run(name, name, name);

test('connect defaults Claude Desktop to the same six-tool config as explicit messages-only', t => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'mesh desktop '));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  writeFileSync(join(home, 'mesh.db'), ''); // No discovery table before the first migration.
  const manual = desktopSettings(home, 'claude-desktop');
  const settings = JSON.parse(connect(home, 'claude-desktop', '--messages-only'));
  assert.deepEqual(settings, { mcpServers: { agentmesh: {
    command: process.execPath, args: [cli, 'mcp', '--messages-only', '--community', 'general'],
    env: { AGENTMESH_AGENT: 'claude-desktop', AGENTMESH_HOME: home }
  } } });
  assert.deepEqual(manual, settings);
  const db = openDb(join(home, 'mesh.db'));
  try { assert.deepEqual(db.prepare('SELECT name FROM agents').all().map(row => row.name), ['claude-desktop']); }
  finally { db.close(); }
  assert.equal(existsSync(join(home, 'sensors')), false);
  const code = connect(home, 'claude-code');
  assert.match(code, /claude mcp add --scope user agentmesh -e AGENTMESH_AGENT=auto/);
  assert.doesNotMatch(code, /--messages-only|claude_desktop_config/);
});

test('explicit messaging setup recovers a stale process without faking contact or overriding removal', t => {
  const home = mkdtempSync(join(tmpdir(), 'mesh-reconnect-')), db = openDb(join(home, 'mesh.db'));
  t.after(() => { db.close(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
  const day = 86400000, now = Date.now(), name = 'claude-desktop';
  discoverDesktop(db, name);
  register(db, name);
  syncRoster(db, [], { now: now - day });
  assert.deepEqual(retireStopped(db, { now }), [name]);
  desktopSettings(home, name);
  const card = () => listAgents(db).find(a => a.name === name);
  assert.deepEqual([card().last_seen, card().health, card().meta, card().summary], [null, 'unknown', null, null]);
  assert.equal(programs(db).has(name), false);
  assert.equal(agentNow(db, 'owner', card()).state, 'unknown');
  touch(db, name);
  const seen = card().last_seen;
  syncRoster(db, [], { now: now + day });
  assert.deepEqual(retireStopped(db, { now: now + 8 * day }), []);
  assert.equal(card().last_seen, seen);
  assert.equal(db.prepare('SELECT meta_json FROM agent_cards WHERE name=?').get(name).meta_json, null);
  assert.equal(agentNow(db, 'owner', card()).from, 'contact');
  // The owner can ignore a process even after automatic retirement, without replacing the old reason.
  discoverDesktop(db, 'other');
  register(db, 'other');
  syncRoster(db, [], { now: now - day });
  assert.deepEqual(retireStopped(db, { now }), ['other']);
  ignoreFound(db, 'other');
  assert.throws(() => connect(home, 'other', '--messages-only'), /disconnected/);
  db.prepare('INSERT INTO retired(agent,at,why) VALUES(?,?,?)').run(name, now, 'Disconnected');
  assert.throws(() => connect(home, name), /disconnected/);
  assert.deepEqual(listAgents(db), []);
});

test('a scoped mailbox can return after quiet retirement and revert to normal cleanup', t => {
  const home = mkdtempSync(join(tmpdir(), 'mesh-quiet-')), db = openDb(join(home, 'mesh.db'));
  t.after(() => { db.close(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
  const name = 'desk', day = 86400000;
  touch(db, name);
  const later = { now: Date.now() + 15 * day, quiet: 14 * day };
  assert.deepEqual(retireStopped(db, later), [name]);
  connect(home, name, '--messages-only');
  assert.deepEqual(listAgents(db).map(a => a.name), [name]);
  assert.deepEqual(retireStopped(db, later), []);
  connect(home, name);
  assert.deepEqual(retireStopped(db, later), [name]);
});

test('connect refuses ambiguous scopes and unavailable rooms before creating a hub or registering an agent', t => {
  const root = mkdtempSync(join(tmpdir(), 'mesh-connect-')), home = join(root, 'hub');
  let db;
  t.after(() => { db?.close(); rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });
  const refuse = (args, reason) => assert.throws(() => connect(home, ...args), error =>
    error.status === 1 && !error.stdout && reason.test(error.stderr), args.join(' '));
  checkCliRefusals([
    ...['auto', 'agentmesh', 'owner', 'bad.name'].map(name =>
      [['connect', name, '--messages-only'], /explicit|reserved|lowercase/]),
    [['connect', 'client', '--community', 'general'], /requires --messages-only/],
    [['connect', 'client', '--messages-only', '--write'], /--write/],
    [['connect', 'client', '--messages-only', '--community', '*'], /Community names/],
    ...[['client', '--messages-only'], ['claude-desktop']].flatMap(args => [
      [['connect', ...args, '--community', 'unknown'], /No community/],
      [['connect', ...args, '--community', 'a', '--community=general'], /only one/],
    ]),
  ], connectOptions(home));
  assert.equal(existsSync(home), false);
  db = openDb(join(home, 'mesh.db'));
  defineCommunity(db, { name: 'review', members: ['peer'] });
  discoverDesktop(db, 'claude');
  const version = () => db.prepare('PRAGMA data_version').get().data_version, before = version();
  refuse(['client', '--messages-only', '--community', 'review'], /No community/);
  refuse(['claude', '--community', 'review'], /No community/);
  writeFileSync(join(home, 'remote.json'), '{}');
  refuse(['client', '--messages-only'], /hub machine/);
  refuse(['claude-desktop'], /hub machine/);
  refuse(['claude', '--write'], /hub machine/);
  assert.equal(version(), before);
  assert.equal(db.prepare('SELECT count(*) AS n FROM agents').get().n, 0);
});

test('a renamed Claude Desktop launches six direct tools in one room, with no side channels', async t => {
  const home = mkdtempSync(join(tmpdir(), 'mesh messages '));
  const db = openDb(join(home, 'mesh.db'));
  defineCommunity(db, { name: 'review', restricted: true, members: ['listener', 'peer'] });
  discoverDesktop(db, 'listener');
  const client = new Client({ name: 'protocol-check', version: '1' });
  t.after(async () => {
    await client.close();
    db.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const settings = desktopSettings(home, 'listener', '--community', 'review');
  assert.deepEqual(settings, JSON.parse(connect(home, 'listener', '--messages-only', '--community', 'review')));
  const { agentmesh } = settings.mcpServers;
  await client.connect(new StdioClientTransport({ ...agentmesh, env: { ...agentmesh.env, AGENTMESH_CHANNEL: '1' }, stderr: 'ignore' }));
  assert.match(client.getInstructions(), /You are listener in review/);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(t => t.name).sort(), ['agent_answer', 'agent_ask', 'agent_receive', 'agent_reply', 'agent_request', 'agent_route']);
  assert.doesNotMatch(client.getInstructions(), /project|forum_|unread|work_|task_/);
  assert.equal(client.getServerCapabilities().experimental, undefined);
  const call = (name, args) => client.callTool({ name, arguments: args });
  const route = await call('agent_route', { to: 'peer' });
  assert.ok(!route.isError);
  assert.ok(tools.every(t => t.description.startsWith('You are listener in review.')));
  const {from,to,community} = JSON.parse(route.content[0].text);
  assert.deepEqual([from,to,community],['listener','peer','review']);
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
