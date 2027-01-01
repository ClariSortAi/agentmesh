import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { answer, routeFor, sendAsk } from '../src/core/ask.mjs';
import { openDb } from '../src/core/db.mjs';
import { conversations } from '../src/edges/conversations.mjs';
import { coverage, printCoverage } from '../src/edges/coverage.mjs';
import { inspectConversation } from '../src/edges/inspect.mjs';
import { claimWake, endWake, register, returnMail } from '../src/core/forum.mjs';
import { claimLive, openLive } from '../src/core/live.mjs';
import { claimMail } from '../src/core/routing.mjs';
import { digest } from '../src/core/work-routes.mjs';
import { workerBeat } from '../src/drivers/work.mjs';
import { serveBoard } from '../src/edges/web-board.mjs';
import { meshServer } from '../src/protocols/mcp.mjs';
import { rest } from '../src/protocols/rest.mjs';
import { addressOf } from './helpers/localhost.mjs';
import { checkDelivery } from '../scripts/check-delivery.mjs';

const input = { to: 'reviewer', body: 'Which version is supported?' };
const forged = { sentVia: 'codex-app', pickedVia: 'hermes' };
const stored = (db, id) => JSON.parse(db.prepare('SELECT route FROM direct_asks WHERE request=?').get(id).route);
function mesh(t, home) {
  const db = openDb(home ? join(home, 'mesh.db') : ':memory:');
  t.after(() => { db.close(); if (home) rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
  register(db, 'codex');
  register(db, input.to);
  return db;
}
function worker(t) {
  const db = mesh(t), at = Date.now() - 1;
  db.prepare("INSERT INTO agent_cards(name,harness,health,last_heartbeat) VALUES(?,'codex','ok',?)").run(input.to, at);
  db.prepare('INSERT INTO work_workers(agent,at,confined,reply_confined) VALUES(?,?,0,1)').run(input.to, at);
  return { db, at };
}

test('CLI, REST and board record the bridge even when a native session ID is present', async t => {
  const home = mkdtempSync(join(tmpdir(), 'mesh-delivery-')), db = mesh(t, home);
  const thread = randomUUID();
  const cli = JSON.parse(execFileSync(process.execPath, [join(import.meta.dirname, '../bin/agentmesh.mjs'), 'ask', input.to, input.body], {
    env: { ...process.env, HOME: home, USERPROFILE: home, AGENTMESH_HOME: home, AGENTMESH_AGENT: 'codex',
      CODEX_THREAD_ID: thread, CLAUDE_CODE_SESSION_ID: '', NODE_NO_WARNINGS: '1' }, encoding: 'utf8'
  }));
  assert.deepEqual(stored(db, cli.id), { ...cli.route, sentVia: 'cli' });
  assert.ok(!JSON.stringify(stored(db, cli.id)).includes(thread));
  const request = data => rest({ db }, 'codex', { method: 'POST', path: '/v1/ask', body: async () => JSON.stringify(data) });
  await assert.rejects(request({ ...input, ...forged }), /Unrecognized keys/);
  const { data } = await request(input);
  assert.deepEqual(stored(db, data.id), { ...data.route, sentVia: 'rest' });
  const server = serveBoard({ db }, { port: 0 }), base = await addressOf(server);
  t.after(async () => { server.closeAllConnections(); await new Promise(done => server.close(done)); });
  const send = fields => fetch(base + '/api/ask', { method: 'POST', headers: { origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ ...input, expected: 'check-in', ...fields }) });
  assert.equal((await send(forged)).status, 400);
  const board = await (await send()).json();
  assert.deepEqual(stored(db, board.id), { ...board.route, sentVia: 'board' });
});

test('a prepared question on stdin preserves data and the retry key, without accepting caller or receipt fields', t => {
  const home = mkdtempSync(join(tmpdir(), 'mesh-json-')), db = mesh(t, home);
  const send = (value, flags = [], agent = 'codex') => spawnSync(process.execPath,
    [join(import.meta.dirname, '../bin/agentmesh.mjs'), 'ask', '-', ...flags], {
      input: typeof value === 'string' ? value : JSON.stringify(value), encoding: 'utf8',
      env: { ...process.env, HOME: home, USERPROFILE: home, AGENTMESH_HOME: home, AGENTMESH_AGENT: agent,
        CODEX_THREAD_ID: '', CLAUDE_CODE_SESSION_ID: '', NODE_NO_WARNINGS: '1' }
    });
  const draft = { to: input.to, expected: 'check-in', key: randomUUID(), title: '€49 “quote”',
    body: 'Read the literal fields:\n--to other | "$HOME" && \u0060pwd\u0060' };
  const first = send(draft);
  assert.equal(first.status, 0, first.stderr);
  const sent = JSON.parse(first.stdout), retry = JSON.parse(send(draft).stdout);
  assert.equal(sent.route.status, draft.expected);
  assert.equal(retry.reused, true);
  assert.equal(retry.id, sent.id);
  assert.equal(stored(db, sent.id).sentVia, 'cli');
  assert.equal(send({ ...draft, key: 'changed', expected: 'automatic' }).status, 1);
  assert.equal(send({ ...draft, from: 'owner', received: 3, ...forged }).status, 1);
  assert.equal(send(draft, ['--key', 'another']).status, 1);
  assert.equal(send(draft, [], '').status, 1);
  const malformed = send('{"body":"private value');
  assert.equal(malformed.status, 1);
  assert.doesNotMatch(malformed.stderr, /private value/);
  const rows = db.prepare('SELECT m.sender,m.recipient,m.title,m.body,d.received_at FROM messages m JOIN direct_asks d ON d.request=m.id').all();
  assert.deepEqual(rows.map(r => [r.sender,r.recipient,r.title,r.body,r.received_at]), [['codex',draft.to,draft.title,draft.body,null]]);
});

test('MCP and messages-only MCP identify their own bridge independently of client metadata', async t => {
  const db = mesh(t);
  for (const messagesOnly of [false, true]) {
    const client = new Client({ name: 'codex', version: '1' }), [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([meshServer({ db, messagesOnly }, 'codex').connect(a), client.connect(b)]);
    t.after(() => client.close());
    const call = fields => client.callTool({ name: 'agent_ask', arguments: { ...input, ...fields }, _meta: { threadId: randomUUID(), ...forged } });
    assert.ok((await call(forged)).isError);
    const sent = JSON.parse((await call()).content[0].text);
    assert.deepEqual(stored(db, sent.id), { ...sent.route, sentVia: messagesOnly ? 'mcp-messages' : 'mcp' });
  }
});

test('a queued question records only the replacement worker that actually claims it', t => {
  const { db, at } = worker(t), busy = claimWake(db, input.to, { hops: 1 });
  const { id, route } = sendAsk(db, { me: 'codex', sentVia: 'cli' }, { ...input, expected: 'queued' });
  const pick = (advertisedAt, harness) => claimMail(db, input.to, { advertisedAt, harness, confined: true });
  assert.equal(pick(at, 'codex'), null);
  endWake(db, busy);
  db.prepare('UPDATE wakes SET started=0 WHERE id=?').run(busy);
  const replacement = workerBeat(db, input.to, true, false, true);
  assert.equal(pick(at, 'codex'), null);
  assert.deepEqual(stored(db, id), { ...route, sentVia: 'cli' });
  assert.equal(pick(replacement, 'hermes').mail.id, id);
  assert.deepEqual(stored(db, id), { ...route, sentVia: 'cli', pickedVia: 'hermes' });
});

test('only a committed pickup records the actual driver and retries keep the original transport', async t => {
  const { db, at } = worker(t), who = { me: 'codex', sentVia: 'claude-sdk' };
  const question = { ...input, key: 'review', ...forged }, route = routeFor(db, who, input);
  const { id } = sendAsk(db, who, question);
  const pickup = () => claimMail(db, input.to, { advertisedAt: at, harness: 'antigravity', confined: true });
  assert.deepEqual(stored(db, id), { ...route, sentVia: 'claude-sdk' });
  db.exec("CREATE TRIGGER refuse BEFORE UPDATE OF route ON direct_asks BEGIN SELECT RAISE(ABORT,'refused'); END");
  assert.throws(pickup, /refused/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM wakes').get().n, 0);
  db.exec('DROP TRIGGER refuse');
  assert.equal(pickup().mail.id, id);
  const retry = sendAsk(db, { ...who, sentVia: 'cli' }, question);
  assert.equal(retry.id, id);
  assert.deepEqual(retry.route, route);
  assert.deepEqual((await answer(db, who, { id })).route, route);
  assert.deepEqual(stored(db, id), { ...route, sentVia: 'claude-sdk', pickedVia: 'native-antigravity' });
});

test('round trip uses the actual worker and bridge from the receipt, including after reconfiguration', async t => {
  const { db } = worker(t), who = { me:'codex', sentVia:'rest' };
  const { id } = sendAsk(db, who, input);
  const { mail } = claimMail(db, input.to, { confined:true, harness:'hermes' });
  const reply = returnMail(db, input.to, mail, 'Check the release.');
  const report = () => coverage(conversations(db, { includeRegistered:true }));
  const acceptance = options => checkDelivery(db, { expect:'codex,reviewer', ...options }).rows;
  assert.deepEqual(acceptance().map(r => r.status), ['unconfirmed', 'no request']);
  assert.equal(report().routes[0].roundTrip, undefined);
  await answer(db, who, { id, received:reply.id });
  db.prepare("UPDATE agent_cards SET harness='pi' WHERE name=?").run(input.to);
  const label = 'REST → Hermes chat --oneshot';
  assert.equal(report().routes[0].roundTrip.transport, label);
  assert.deepEqual(acceptance().map(r => r.status), ['automatic', 'no request']);
  const after = Date.now() + 1;
  assert.equal(acceptance({ since:after, now:after })[0].status, 'no request');
  assert.throws(() => acceptance({ since:after, hours:'24' }), /--hours/);
  assert.doesNotMatch(JSON.stringify(acceptance()), /Check the release|Which version/);
  assert.ok(printCoverage(report(), {roundTrips:true}).includes(label));
  assert.equal(inspectConversation(db, {key:'m'+id}).route.transport, label);
  assert.doesNotMatch(JSON.stringify(conversations(db)), /transport|sentVia|pickedVia|Hermes chat/);
  db.exec('SAVEPOINT delivery_checks');
  db.prepare('UPDATE messages SET body=? WHERE id=?').run(' \n\t\u00a0', reply.id);
  assert.equal(acceptance()[0].delivered, false, 'whitespace is not an answer');
  db.exec('ROLLBACK TO delivery_checks');
  for (const field of ['sentVia', 'pickedVia']) {
    db.prepare("UPDATE direct_asks SET route=json_remove(route, ?) WHERE request=?").run('$.' + field, id);
    assert.equal(acceptance()[0].status, 'incomplete transport', field);
    db.exec('ROLLBACK TO delivery_checks');
  }
  db.exec('RELEASE delivery_checks');
  db.prepare("UPDATE direct_asks SET route=json_set(route,'$.sentVia','raw-bridge','$.pickedVia','raw-worker') WHERE request=?").run(id);
  assert.equal(report().routes[0].roundTrip.transport, 'Automatic worker');
  assert.doesNotMatch(JSON.stringify(report()), /raw-bridge|raw-worker/);
  assert.equal(acceptance()[0].status, 'incomplete transport');
  const next = sendAsk(db, who, input);
  assert.equal(report().routes[0].roundTrip.request, id, 'history retains the previous success');
  assert.equal(acceptance()[0].request, next.id);
  assert.equal(acceptance()[0].status, 'unconfirmed', 'an older return cannot confirm a newer attempt');
});

test('unknown values and identity alone cannot supply transport labels', t => {
  for (const harness of ['codex', 'claude-code', 'pi', 'hermes', 'native-antigravity', 'custom-command', undefined]) {
    const { db } = worker(t);
    const { id, route } = sendAsk(db, { me: 'codex', kind: 'codex', binding: digest('sender'), sentVia: 'custom-command' }, input);
    assert.equal(claimMail(db, input.to, { harness, confined: true }).mail.id, id);
    assert.deepEqual(stored(db, id), { ...route, pickedVia: !harness || harness === 'custom-command' ? 'worker' : harness });
  }
});

test('live sessions retain their own transport and cannot gain a worker pickup', t => {
  const db = mesh(t), listener = { me: input.to, kind: 'claude-code', binding: digest('listener') };
  const live = openLive(db, listener, { from: ['codex'] });
  const { id } = sendAsk(db, { me: 'codex', sentVia: 'codex-app' }, input);
  assert.equal(claimMail(db, input.to, { harness: 'pi', confined: true }), null);
  assert.equal(claimLive(db, listener, live.id).mail.id, id);
  const route = stored(db, id);
  assert.equal(route.sentVia, 'codex-app');
  assert.equal(route.live.kind, listener.kind);
  assert.equal(route.pickedVia, undefined);
});
