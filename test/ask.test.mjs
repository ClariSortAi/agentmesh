import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { nativeKey } from '../src/core/work-routes.mjs';
import { openDb } from '../src/core/db.mjs';
import { answer, ask, hasExchange, routeFor, sendAsk } from '../src/core/ask.mjs';
import { inbox, nextMail, peek, post, register, returnMail, wakeable } from '../src/core/forum.mjs';
import { defineCommunity } from '../src/core/scopes.mjs';
import { claimMail, finishMail } from '../src/core/routing.mjs';
import { waitForQuestion } from '../src/core/receive.mjs';
import { registerConnection } from '../src/core/roster.mjs';
import { screenFrame } from '../src/edges/viewer-frame.mjs';
import { conversations } from '../src/edges/conversations.mjs';
import { coverage, printCoverage } from '../src/edges/coverage.mjs';
import { serveBoard } from '../src/edges/web-board.mjs';
import { addressOf } from './helpers/localhost.mjs';
import { softKey } from './helpers/passkey.mjs';

const alpha = { me:'alpha', kind:'codex', binding:nativeKey('codex', 'session-1') }, question = { to:'beta', body:'Which release?', title:'Release' };
function mesh(t, file = ':memory:') {
  const db = openDb(file);
  t.after(() => db.close());
  for (const name of ['alpha','beta','gamma']) register(db, name);
  return db;
}
function receiver(db, name = 'beta') {
  const now = Date.now();
  db.prepare("INSERT INTO agent_cards(name,harness,health,last_heartbeat) VALUES(?,'codex','ok',?)").run(name, now);
  db.prepare('INSERT INTO work_workers(agent,at,confined,reply_confined) VALUES(?,?,0,1)').run(name, now);
}

test('a six-tool connector needs an eligible listener before a direct question can be saved', async t => {
  const db = mesh(t), caller = { me: 'beta', kind: 'messages-only', binding: nativeKey('codex', 'local') };
  registerConnection(db, 'beta', true);
  const blocked = who => {
    const { status, code } = routeFor(db, who, question);
    assert.deepEqual([status, code], ['blocked', 'listener_required']);
    assert.throws(() => sendAsk(db, who, question), { code: 'forbidden' });
  };
  blocked(alpha);
  assert.match(routeFor(db, { me: 'owner' }, question).reason, /sending agent/);
  const active = waitForQuestion(db, caller, { peer: alpha.me, wait_ms: 300, hold_ms: 60000 });
  assert.equal(routeFor(db, alpha, question).status, 'automatic');
  blocked({ me: 'gamma' });
  assert.equal(routeFor(db, alpha, { ...question, community: 'ops' }).code, 'listener_required');
  const waiting = await active;
  assert.equal(waiting.state, 'waiting');
  assert.equal(routeFor(db, alpha, question).code, 'next_poll');
  const next = { ...question, expected: 'queued', key: 'queued' };
  const first = sendAsk(db, alpha, next);
  assert.equal(first.route.status, 'queued');
  blocked(alpha);
  assert.equal(sendAsk(db, alpha, next).id, first.id, 'retries still identify the original reservation');
  const reserved = await waitForQuestion(db, caller, { peer: alpha.me, wait_ms: 1000, cursor: waiting.cursor });
  assert.equal(reserved.id, first.id);
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 1);
});

test('shared mailboxes can check in after a real inbox read and workers still take priority', async t => {
  const db = mesh(t);
  registerConnection(db, 'beta', true);
  await waitForQuestion(db, { me: 'beta' }, { peer: '*', wait_ms: 1 });
  assert.equal(routeFor(db, alpha, question).code, 'listener_required', 'an expired listener is not an inbox');
  assert.deepEqual(inbox(db, 'beta'), []);
  assert.equal(routeFor(db, alpha, question).status, 'check-in');
  const q = sendAsk(db, alpha, question);
  assert.deepEqual(inbox(db, 'beta').map(row => row.id), [q.id]);
  registerConnection(db, 'gamma', true);
  receiver(db, 'gamma');
  assert.equal(routeFor(db, alpha, { to: 'gamma' }).status, 'automatic');
  assert.equal(routeFor(db, { me: 'owner' }, { to: 'gamma' }).status, 'automatic');
});

test('a paused listener cannot override worker isolation or strand a question', async t => {
  const db = mesh(t);
  registerConnection(db, 'beta', true);
  receiver(db);
  db.exec("UPDATE agent_cards SET health='offline' WHERE name='beta'");
  assert.equal(routeFor(db, alpha, question).code, 'listener_required');
  db.exec("UPDATE agent_cards SET health='ok'; UPDATE work_workers SET reply_confined=0");
  assert.equal(routeFor(db, alpha, question).code, 'listener_required');
  db.exec("UPDATE agent_cards SET harness='other'");
  assert.equal(routeFor(db, alpha, question).code, 'listener_required');
  await waitForQuestion(db, { me: 'beta' }, { peer: 'alpha', wait_ms: 1, hold_ms: 60000 });
  assert.equal(routeFor(db, alpha, question).code, 'listener_required');
  db.exec("UPDATE agent_cards SET harness='codex'");
  assert.equal(routeFor(db, alpha, question).code, 'listener_required');
  assert.throws(() => sendAsk(db, alpha, question), { code: 'forbidden' });
  db.exec("UPDATE agent_cards SET health='offline'");
  assert.equal(routeFor(db, alpha, question).code, 'next_poll');
  inbox(db, 'gamma');
  registerConnection(db, 'gamma', true);
  assert.equal(routeFor(db, alpha, { to: 'gamma' }).status, 'check-in', 'a full reader can predate scoped setup');
});

test('a missing or malformed native session cannot silently become a shared mailbox', t => {
  const db = mesh(t);
  for (const binding of [null, undefined, '', 'session-1']) {
    assert.throws(() => sendAsk(db, { ...alpha, binding }, question), /original AgentMesh connection/);
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 0);
});

test('one directed ask, stable retries, scoped answers, and an explicit receipt without losing other mail', async t => {
  const db = mesh(t), input = { ...question, key:'release-1', wait_ms:0 };
  assert.throws(() => sendAsk(db, alpha, { ...input, key:'' }), /nonempty request key/);
  assert.throws(() => sendAsk(db, alpha, { ...input, to:'missing' }), /registered/);
  assert.throws(() => sendAsk(db, alpha, { ...input, to:'alpha' }), /yourself/);
  assert.throws(() => sendAsk(db, alpha, { ...input, expected:'automatic' }), /changed/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 0);
  const q = await ask(db, alpha, input);
  assert.equal(q.route.status, 'check-in');
  assert.equal(q.state, 'sent');
  receiver(db);
  assert.equal((await ask(db, alpha, input)).id, q.id);
  assert.throws(() => sendAsk(db, alpha, { ...input, body:'Different' }), /different/);
  assert.throws(() => sendAsk(db, { ...alpha, binding:nativeKey('codex', 'session-2') }, input), /session/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 1);
  const wrong = post(db, 'gamma', { re:q.id, to:'alpha', body:'Another observer' });
  post(db, 'beta', { re:q.id, to:'gamma', body:'A different recipient' });
  post(db, 'beta', { re:q.id, to:'alpha', artifact:true, body:'A file' });
  assert.equal((await answer(db, alpha, q)).state, 'sent');
  assert.equal(hasExchange(db), false);
  assert.equal(coverage(conversations(db)).total.answered, 0);
  const waiting = answer(db, alpha, { id:q.id, wait_ms:2000 });
  const reply = post(db, 'beta', { re:q.id, body:'Use the tagged archive' });
  const got = await waiting;
  assert.equal(hasExchange(db), true);
  assert.equal(got.reply.id, reply.id);
  assert.equal(got.reply.to, 'alpha');
  assert.equal(got.state, 'answered');
  await assert.rejects(answer(db, { me:'gamma' }, q), /No question/);
  await assert.rejects(answer(db, { ...alpha, binding:nativeKey('codex', 'session-2') }, q), /No question/);
  await assert.rejects(answer(db, alpha, { id:q.id, received:wrong.id }), /not the reply/);
  const before = peek(db, 'alpha');
  const read = () => answer(db, alpha, { id:q.id, received:reply.id });
  const receipt = await read();
  assert.equal(receipt.state, 'received');
  assert.equal((await read()).receivedAt, receipt.receivedAt);
  const checkin = coverage(conversations(db, {includeRegistered:true}), {expect:'alpha,beta'});
  assert.equal(checkin.delivery.confirmed, 0, 'a check-in reply with a receipt is not an automatic pickup');
  assert.deepEqual(peek(db, 'alpha'), before);
  assert.ok(inbox(db, 'alpha').some(m => m.id === wrong.id));
});

test('an automatic question and its return cannot start an echo, including after an inbox poll', async t => {
  const db = mesh(t);
  receiver(db); receiver(db, 'alpha');
  const q = sendAsk(db, alpha, { ...question, expected:'automatic' });
  assert.equal(routeFor(db, alpha, question).status, 'automatic');
  inbox(db, 'beta');
  const { mail } = claimMail(db, 'beta', { confined:true, runMs:1000 });
  assert.equal(mail.id, q.id);
  assert.equal((await answer(db, alpha, q)).state, 'picked');
  assert.equal(nextMail(db, 'beta'), undefined);
  const sent = returnMail(db, 'beta', mail, 'Use the tagged release.');
  assert.equal(wakeable(db, 'alpha').n, 0);
  assert.equal(nextMail(db, 'alpha'), undefined);
  const local = () => conversations(db, { includeRegistered:true });
  const totals = () => coverage(local()).total;
  const directions = () => coverage(local(), { expect:'alpha,beta' });
  assert.equal(directions().delivery.confirmed, 0, 'a reply alone does not confirm the round trip');
  assert.deepEqual(totals(), { requests:1, answered:1, sourced:0, received:0, verified:0 });
  await answer(db, alpha, { id:q.id, received:sent.id });
  assert.deepEqual(totals(), { requests:1, answered:1, sourced:0, received:1, verified:0 });
  const report = directions(), trip = report.routes[0].roundTrip;
  assert.deepEqual(report.delivery, { required:2, confirmed:1, missing:[{from:'beta',to:'alpha'}] });
  assert.equal(report.expect.verified, 0, 'delivery does not prove answer quality');
  assert.equal(trip.request, q.id);
  assert.equal(trip.answer, sent.id);
  assert.equal(trip.transport, 'Automatic worker');
  assert.equal(screenFrame(local()).items[0].events[0].transport, undefined);
  assert.equal(conversations(db).items[0].events[0].transport, undefined);
  assert.ok(0 <= trip.wakeMs && trip.wakeMs <= trip.pickupMs && trip.pickupMs <= trip.answerMs && trip.answerMs <= trip.confirmedMs);
  assert.match(printCoverage(report, {roundTrips:true}), /No confirmed round trip for beta → alpha/);
  assert.equal(screenFrame(local()).items[0].events[0].dispatched, undefined);
  assert.equal(local().items[0].state, 'delivered');
  assert.equal(screenFrame(conversations(db)).items[0].state, 'delivered');
  assert.doesNotMatch(JSON.stringify(conversations(db)), /tagged release|Which release|session-1/);
});

test('a failed pickup and a missed deadline are distinct from a confirmed return', async t => {
  const db = mesh(t);
  receiver(db);
  const q = sendAsk(db, alpha, { ...question, expected:'automatic' });
  const { mail, wakeId } = claimMail(db, 'beta', { confined:true, runMs:60000 });
  const current = () => screenFrame(conversations(db)).items[0];
  assert.equal(current().state, 'picked');
  const expired = screenFrame(conversations(db, { now:Date.now() + 120000 })).items[0];
  assert.equal(expired.state, 'unconfirmed');
  finishMail(db, 'beta', mail.id, wakeId);
  const outcome = await answer(db, alpha, { id:q.id, wait_ms:5000 });
  assert.equal(outcome.state, 'failed');
  assert.ok(outcome.stoppedAt);
  assert.equal(current().state, 'failed');
  assert.equal(current().events.at(-1).parent, 'm' + q.id);
  assert.equal(coverage(conversations(db)).total.answered, 0);
  post(db,'beta',{ re:q.id, body:'A later answer in the same room' });
  assert.equal(current().state, 'answered');
  assert.equal((await answer(db, alpha, q)).state, 'answered');
});

test('an answer is unavailable when the original caller loses access to the room', async t => {
  const db = mesh(t), room = members => defineCommunity(db, { name:'private', members, restricted:true });
  room(['alpha','beta']);
  const q = sendAsk(db, alpha, { ...question, community:'private', key:'private-1' });
  post(db,'beta',{ re:q.id, body:'private answer' });
  room(['beta']);
  await assert.rejects(answer(db, alpha, q), /No question/);
  assert.throws(() => sendAsk(db, alpha, { ...question, community:'private', key:'private-1' }), /No community/);
  assert.equal(conversations(db).items.length, 0);
});

test('retiring a messages-only sender stops pending reads, receipts, retries and new posts', async t => {
  const db = mesh(t), caller = { ...alpha, kind:'messages-only', sentVia:'mcp-http' };
  const input = { ...question, key:'existing' };
  const { id } = sendAsk(db, caller, input);
  const waiting = answer(db, caller, { id, wait_ms:2000 });
  db.prepare('INSERT INTO retired(agent,at,why) VALUES(?,?,?)').run(caller.me, Date.now(), 'Disconnected');
  const reply = post(db, 'beta', { re:id, body:'Use the tagged release' });
  await assert.rejects(waiting, { code:'not_found' });
  await assert.rejects(answer(db, caller, { id, received:reply.id }), { code:'not_found' });
  assert.equal(db.prepare('SELECT received_at FROM direct_asks WHERE request=?').get(id).received_at, null);
  assert.throws(() => routeFor(db, caller, question), { code:'forbidden' });
  await assert.rejects(waitForQuestion(db, caller, { peer:'beta', wait_ms:1 }), { code:'forbidden' });
  assert.throws(() => sendAsk(db, caller, input), { code:'forbidden' });
  assert.throws(() => sendAsk(db, caller, question), { code:'forbidden' });
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 2);
  assert.ok(db.prepare('SELECT 1 FROM retired WHERE agent=?').get(caller.me));
  // Normal native sign-in is still allowed to reconnect this agent.
  assert.ok(sendAsk(db, alpha, question).id);
  assert.equal(db.prepare('SELECT 1 FROM retired WHERE agent=?').get(caller.me), undefined);
});

test('board preview does not impersonate a native caller or send after delivery changes', async t => {
  const db = mesh(t), server = serveBoard({ db }, { port:0 }), base = await addressOf(server);
  t.after(async () => { server.closeAllConnections(); await new Promise(done => server.close(done)); });
  const query = url => fetch(base + url).then(r => r.json());
  const send = body => fetch(base + '/api/ask', { method:'POST', headers:{ origin:base,'content-type':'application/json' }, body:JSON.stringify(body) });
  assert.deepEqual((await query('/api/agents')).setup, { answered:false, connected:0, auto:false });
  const { status: expected } = await query('/api/route?source=alpha&to=beta');
  assert.equal(expected, 'check-in');
  receiver(db);
  assert.equal((await send({ ...question, expected })).status, 409);
  assert.equal((await send({ ...question, expected:'automatic', from:'alpha' })).status, 400);
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 0);
  const input = { ...question, expected:'automatic', key:'owner-1' };
  const sent = await (await send(input)).json();
  assert.equal((await (await send(input)).json()).id, sent.id);
  assert.equal(db.prepare('SELECT sender FROM messages WHERE id=?').get(sent.id).sender, 'owner');
  assert.equal((await query('/api/agents')).setup.answered, false);
  post(db, 'beta', { re:sent.id, body:'A real response' });
  assert.equal((await query('/api/agents')).setup.answered, true);
  softKey({ page:base }).enroll(db);
  assert.equal((await send(input)).status, 401);
});

test('CLI checks the route, sends from stdin and retrieves the reply after a restart', t => {
  const home = mkdtempSync(join(tmpdir(),'agentmesh-ask-'));
  const db = mesh(t, join(home,'mesh.db'));
  t.after(() => rmSync(home, { recursive:true, force:true, maxRetries:5 }));
  const cli = (...args) => JSON.parse(execFileSync(process.execPath,
    ['--no-warnings', fileURLToPath(new URL('../bin/agentmesh.mjs', import.meta.url)), ...args], {
      env:{ ...process.env, AGENTMESH_HOME:home, AGENTMESH_AGENT:'alpha', CODEX_THREAD_ID:'', CLAUDE_CODE_SESSION_ID:'' },
      encoding:'utf8', input:'Which release?'
    }));
  assert.equal(cli('route','beta').status, 'check-in');
  const sent = cli('ask','beta','-','--key','q1');
  assert.equal(cli('ask','--to','beta','Which release?','--key','q1').id, sent.id);
  const reply = post(db, 'beta', { re:sent.id, body:'The latest tag' });
  assert.equal(cli('answer',String(sent.id)).reply.id, reply.id);
  assert.equal(cli('answer',String(sent.id),'--received',String(reply.id)).state, 'received');
});
