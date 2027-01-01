import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { answer, routeFor, sendAsk } from '../src/core/ask.mjs';
import { openDb } from '../src/core/db.mjs';
import { MAX_HOPS, claimWake, nextMail, register } from '../src/core/forum.mjs';
import { activeReceivers, expireLive, openLive } from '../src/core/live.mjs';
import { messageRoute } from '../src/core/routing.mjs';
import { defineCommunity } from '../src/core/scopes.mjs';
import { conversations } from '../src/edges/conversations.mjs';
import { digest } from '../src/core/work-routes.mjs';
import { askCall } from '../src/protocols/ask.mjs';
import { listening, serveHub } from '../src/protocols/http.mjs';
import { checkDelivery } from '../scripts/check-delivery.mjs';

const caller = { me: 'sender' }, client = { me: 'reader' }, third = { me: 'other' };
const question = { to: client.me, body: 'Which methods are allowed?' };
const poll = { peer: '*', wait_ms: 1, hold_ms: 30000 };
function setup(t) {
  const db = openDb(':memory:');
  for (const { me } of [caller, client, third]) register(db, me);
  t.after(() => db.close());
  return db;
}

test('a private HTTP continuation reserves only one new question across calls', async t => {
  const db = setup(t), tokens = { reader: randomBytes(32).toString('hex') };
  const server = serveHub({ db }, { tokens, port: 0 });
  await listening(server);
  t.after(() => { server.closeAllConnections(); return new Promise(done => server.close(done)); });
  async function request(method, data) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/v1/' + method, {
      method: 'POST', body: JSON.stringify(data),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tokens.reader }
    });
    assert.equal(response.status, 200);
    return response.json();
  }
  const earlier = sendAsk(db, caller, question);
  const before = Date.now(), waiting = await request('receive', poll);
  assert.equal(waiting.state, 'waiting');
  assert.ok(waiting.expiresAt >= before + poll.hold_ms && waiting.expiresAt <= Date.now() + poll.hold_ms);
  assert.equal(activeReceivers(db).size, 0);
  assert.throws(() => sendAsk(db, caller, { ...question, expected: 'automatic' }), /queued/);
  const sent = sendAsk(db, third, { ...question, expected: 'queued' });
  assert.equal(sent.route.code, 'next_poll');
  const queued = conversations(db, { includeOwner:true }).items.find(g=>g.key==='m'+sent.id);
  assert.equal(queued.events[0].queued, 'poll');
  assert.equal(queued.events[0].picked, undefined);
  assert.equal(conversations(db).items.find(g=>g.key===queued.key).events[0].queued,undefined);
  assert.equal(sent.route.live.kind, 'receive');
  assert.equal(routeFor(db, caller, question).status, 'check-in');
  assert.equal(db.prepare('SELECT count(*) AS n FROM wakes').get().n, 0);
  assert.equal(nextMail(db, client.me), undefined);
  const stored = db.prepare('SELECT * FROM live_sessions').get();
  assert.ok(!JSON.stringify([sent, stored]).includes(waiting.cursor.split('.')[1]));
  const { state, id, receipt } = await request('receive', { ...poll, cursor: waiting.cursor });
  assert.equal(state, 'reserved');
  assert.equal(id, sent.id);
  assert.notEqual(receipt, waiting.cursor);
  assert.equal((await answer(db, third, { id })).state, 'sent');
  assert.throws(() => askCall(db, client, 'agent_request', { id, receipt: waiting.cursor }), /No live/);
  assert.throws(() => askCall(db, client, 'agent_request', { id: earlier.id, receipt }), /No live/);
  const read = await request('request', { id, receipt });
  assert.equal(read.from, third.me);
  assert.equal(read.body, question.body);
  assert.equal((await answer(db, third, { id })).state, 'picked');
  const reply = await request('reply', { id, receipt, body: 'Only POST.' });
  assert.equal((await answer(db, third, { id, received: reply.id })).state, 'received');
  const [delayed] = checkDelivery(db, { expect:'other,reader' }).rows;
  assert.deepEqual([delayed.status, delayed.delivered], ['queued', true]);
  assert.equal((await answer(db, caller, earlier)).state, 'sent');
  await assert.rejects(askCall(db, client, 'agent_receive', { ...poll, cursor: waiting.cursor }), /No live/);
});

test('only the original room, peer and connection can resume or rotate a cursor', async t => {
  const db = setup(t), me = { ...client, kind: 'messages-only', binding: digest('first') };
  const args = { ...poll, peer: caller.me, community: 'ops' };
  const receive = (who, extra) => askCall(db, who, 'agent_receive', { ...args, ...extra });
  const { cursor } = await receive(me);
  assert.equal(routeFor(db, third, { ...question, community: 'ops' }).status, 'check-in');
  assert.equal(routeFor(db, caller, question).status, 'check-in');
  await assert.rejects(receive(third, { cursor }), /No live/);
  await assert.rejects(receive({ ...me, kind: 'connection', binding: null }, { cursor }), /private connection/);
  await assert.rejects(receive({ ...me, binding: digest('next') }, { cursor }), /No live/);
  await assert.rejects(receive({ ...me, kind: 'connection' }, { cursor }), /No live/);
  await assert.rejects(receive(me, { cursor, peer: '*' }), /No live/);
  await assert.rejects(receive(me, { cursor, community: 'general' }), /No live/);
  const next = await receive(me, { cursor });
  assert.notEqual(next.cursor, cursor);
  await assert.rejects(receive(me, { cursor }), /No live/);
  defineCommunity(db, { name: 'ops', restricted: true, members: [caller.me] });
  await assert.rejects(receive(me, { cursor: next.cursor }), /No live/);
});

test('lost and expired continuations cannot take another listener’s delivery', async t => {
  const db = setup(t);
  const receive = cursor => askCall(db, client, 'agent_receive', { ...poll, cursor });
  const first = await receive(), sent = sendAsk(db, caller, question);
  const other = await receive(), next = sendAsk(db, third, question);
  db.prepare('UPDATE live_sessions SET expires=1 WHERE id=?').run(sent.route.live.id);
  await assert.rejects(receive(first.cursor), /No live/);
  expireLive(db);
  assert.equal((await answer(db, caller, sent)).state, 'failed');
  assert.equal((await receive(other.cursor)).id, next.id);
  assert.equal(nextMail(db, client.me), undefined);
});

test('a polling gap respects wake limits, hop limits and an available worker', async t => {
  const db = setup(t), now = Date.now();
  const receive = cursor => askCall(db, client, 'agent_receive', { ...poll, cursor });
  const first = await receive();
  const route = () => routeFor(db, caller, question);
  assert.equal(route().code, 'next_poll');
  assert.equal(messageRoute(db, caller.me, client.me, { direct: true, hops: MAX_HOPS }).reason, 'hop_limit');
  assert.equal(messageRoute(db, caller.me, client.me).state, 'mailbox');
  db.prepare("INSERT INTO agent_cards(name,harness,health,last_heartbeat) VALUES(?,'codex','ok',?)").run(client.me, now);
  db.prepare('INSERT INTO work_workers(agent,at,confined,reply_confined) VALUES(?,?,0,1)').run(client.me, now);
  assert.equal(route().code, 'ready');
  const slot = claimWake(db, client.me, { hops: 1 });
  assert.equal(route().code, 'busy');
  db.prepare('DELETE FROM work_workers WHERE agent=?').run(client.me);
  const sent = sendAsk(db, caller, question);
  assert.equal(sent.route.code, 'busy');
  assert.equal(sent.route.live.kind, 'receive');
  const next = await receive(first.cursor);
  assert.equal(next.state, 'waiting');
  assert.equal((await answer(db, caller, sent)).state, 'sent');
  db.prepare('UPDATE wakes SET started=started-180000, ended=? WHERE id=?').run(Date.now(), slot);
  assert.equal((await receive(next.cursor)).id, sent.id);
});

test('holding a slot is bounded, optional on every call, and cancellation ends the wait', async t => {
  const db = setup(t), receive = (options, signal) => askCall(db, client, 'agent_receive', options, signal);
  for (const hold_ms of [0, 999, 60001, 1500.5]) assert.throws(() => receive({ ...poll, hold_ms }), /hold_ms/);
  const { cursor } = await receive(poll);
  assert.deepEqual(await receive({ peer: '*', wait_ms: 1, cursor }), { state: 'timeout' });
  assert.equal(routeFor(db, caller, question).status, 'check-in');
  const held = await receive(poll), controller = new AbortController();
  const before = Date.now(), busy = db.prepare('PRAGMA busy_timeout').get().timeout;
  const waiting = receive({ ...poll, cursor: held.cursor, wait_ms: 20000 }, controller.signal);
  const { expires } = db.prepare('SELECT expires FROM live_sessions WHERE id=?').get(held.cursor.split('.')[0]);
  assert.equal(routeFor(db, caller, question).status, 'automatic');
  assert.deepEqual(activeReceivers(db).get(client.me), ['receive']);
  controller.abort();
  await assert.rejects(waiting, /canceled/);
  assert.ok(expires >= before + 1000 + 300 + busy, 'a renewal can miss one poll and wait for SQLite');
  assert.ok(expires < held.expiresAt, 'resuming replaces the longer cursor hold with an active lease');
  assert.equal(routeFor(db, caller, question).status, 'check-in');
});

test('duplicate holds cannot accumulate and a reserved slot never shadows another listener', async t => {
  const db = setup(t), receive = () => askCall(db, client, 'agent_receive', { ...poll, peer: caller.me });
  const first = await receive();
  await assert.rejects(receive(), /already receives/);
  await assert.rejects(askCall(db, client, 'agent_receive', poll), /already receives/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM live_sessions').get().n, 1);
  const native = { ...client, kind: 'codex', binding: digest('active') };
  assert.throws(() => openLive(db, native, { from: '*' }), /already receives/);
  const other = openLive(db, native, { from: [third.me] });
  assert.equal(routeFor(db, third, question).live.id, other.id);
  const held = sendAsk(db, caller, question);
  const active = openLive(db, native, { from: [caller.me] });
  const now = sendAsk(db, caller, { ...question, expected: 'automatic' });
  assert.equal(now.route.live.id, active.id);
  const reserved = await askCall(db, client, 'agent_receive', { ...poll, cursor: first.cursor, peer: caller.me });
  assert.equal(reserved.id, held.id);
  assert.equal(routeFor(db, caller, question).live.id, active.id);
});

test('a revoked sender consumes the held slot without a pickup or another cursor', async t => {
  const db = setup(t), room = members => defineCommunity(db, { name: 'review', restricted: true, members });
  const receive = cursor => askCall(db, client, 'agent_receive', { ...poll, community: 'review', cursor });
  room([caller.me, client.me]);
  const { cursor } = await receive(), sent = sendAsk(db, caller, { ...question, community: 'review' });
  room([client.me]);
  assert.deepEqual(await receive(cursor), { state: 'timeout' });
  const row = db.prepare('SELECT d.failed_at,d.wake_id,s.closed FROM direct_asks d JOIN live_sessions s ON s.id=d.live_id WHERE d.request=?').get(sent.id);
  assert.ok(row.failed_at && row.closed);
  assert.equal(row.wake_id, null);
  room([caller.me, client.me]);
  await assert.rejects(receive(cursor), /No live/);
  assert.equal((await answer(db, caller, sent)).state, 'failed');
  assert.equal((await receive()).state, 'waiting');
});

test('a paused poll cannot override an unsupported or unconfined worker policy', async t => {
  const db = setup(t), now = Date.now();
  const { cursor } = await askCall(db, client, 'agent_receive', poll);
  db.prepare("INSERT INTO agent_cards(name,harness,health,last_heartbeat) VALUES(?,'codex','ok',?)").run(client.me, now);
  db.prepare('INSERT INTO work_workers(agent,at,confined,reply_confined) VALUES(?,?,0,0)').run(client.me, now);
  assert.equal(messageRoute(db, caller.me, client.me).reason, 'unsupported');
  assert.equal(routeFor(db, caller, question).code, 'unsupported');
  db.prepare("UPDATE agent_cards SET harness='custom' WHERE name=?").run(client.me);
  assert.equal(messageRoute(db, caller.me, client.me).reason, 'unconfined');
  assert.equal(routeFor(db, caller, question).code, 'unconfined');
  sendAsk(db, caller, { ...question, expected: 'check-in' });
  assert.equal(nextMail(db, client.me), undefined);
  assert.equal((await askCall(db, client, 'agent_receive', { ...poll, cursor })).state, 'waiting');
});
