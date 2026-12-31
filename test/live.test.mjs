// Exercise the real hub and its session constraints without a model account or a user's settings.
import test from 'node:test';
import assert from 'node:assert/strict';
import { answer, routeFor, sendAsk } from '../src/core/ask.mjs';
import { openDb } from '../src/core/db.mjs';
import { inbox, nextMail, post, register } from '../src/core/forum.mjs';
import { activeReceivers, claimLive, claimedMail, closeLive, expireLive, failLive, keepLive, openLive, readLive, replyLive } from '../src/core/live.mjs';
import { claimMail } from '../src/core/routing.mjs';
import { defineCommunity } from '../src/core/scopes.mjs';
import { digest } from '../src/core/work-routes.mjs';

const sender = { me: 'codex', kind: 'codex', binding: digest('first') };
const receiver = { me: 'claude-code', kind: 'claude-code', binding: digest('second') };
const other = { ...receiver, binding: digest('other') };
const question = { to: receiver.me, body: 'Which input is missing?' };
const allow = { from: [sender.me] };
function hub(t) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  for (const name of [sender.me, receiver.me, 'third']) register(db, name);
  return db;
}

test('a listener can close after its unused lease was collected, without touching another session', t => {
  const db = hub(t), first = openLive(db, receiver, allow);
  assert.throws(() => closeLive(db, other, first.id), /No live/);
  db.prepare('UPDATE live_sessions SET expires=0 WHERE id=?').run(first.id);
  expireLive(db);
  const second = openLive(db, other, allow);
  closeLive(db, receiver, first.id);
  failLive(db, receiver, first.id, 1);
  assert.equal(routeFor(db, sender, question).live.id, second.id);
});

test('the board sees offered transports without private ids, peer names or consumed tickets', t => {
  const db = hub(t);
  openLive(db, receiver, { ...allow, once: true });
  openLive(db, receiver, { from: '*', community: 'ops' });
  assert.deepEqual([...activeReceivers(db)], [[receiver.me, ['claude-code']]]);
  assert.equal(routeFor(db, { me: 'owner' }, question).status, 'check-in');
  sendAsk(db, sender, question);
  assert.equal(activeReceivers(db).size, 0);
  assert.equal(activeReceivers(db, 'ops').size, 1);
  db.prepare('UPDATE live_sessions SET expires=0').run();
  assert.equal(activeReceivers(db, 'ops').size, 0);
});

test('live requests stay with one listener and one caller, including receipt and retry', async t => {
  const db = hub(t), route = openLive(db, receiver, allow);
  assert.throws(() => openLive(db, other, allow), /already receives/);
  const input = { ...question, key: 'one' };
  const { id, route: delivery } = sendAsk(db, sender, input);
  assert.equal(delivery.status, 'automatic');
  assert.equal(delivery.live.id, route.id);
  assert.equal(delivery.live.kind, 'claude-code');
  assert.equal(routeFor(db, { me: 'third' }, question).status, 'check-in');
  assert.equal(routeFor(db, sender, { ...question, community: 'ops' }).status, 'check-in');
  assert.throws(() => claimLive(db, other, route.id), /No live/);
  assert.throws(() => post(db, receiver.me, { re: id, body: 'Other session' }, other.binding), /selected session/);
  assert.throws(() => readLive(db, receiver, route.id, id), /No live/);
  inbox(db, receiver.me);
  assert.equal(claimLive(db, receiver, route.id, id + 1), null);
  assert.equal(claimLive(db, receiver, route.id, id).mail.id, id);
  assert.equal(claimLive(db, receiver, route.id), null);
  assert.equal((await answer(db, sender, { id })).state, 'sent');
  assert.equal(readLive(db, receiver, route.id, id).body, question.body);
  assert.equal((await answer(db, sender, { id })).state, 'picked');
  assert.throws(() => replyLive(db, other, route.id, id, 'Wrong session'), /No live/);
  const reply = replyLive(db, receiver, route.id, id, 'The id of the question.');
  assert.throws(() => replyLive(db, receiver, route.id, id, 'Again'), /No live/);
  closeLive(db, receiver, route.id);
  assert.equal(sendAsk(db, sender, input).id, id);
  assert.equal((await answer(db, sender, { id })).state, 'answered');
  await assert.rejects(answer(db, { ...sender, binding: other.binding }, { id, received: reply.id }), /No question/);
  assert.equal((await answer(db, sender, { id, received: reply.id })).state, 'received');
  assert.equal(db.prepare('SELECT binding FROM message_sessions WHERE post=?').get(reply.id).binding, receiver.binding);
  assert.equal(nextMail(db, sender.me), undefined);
});

test('a live listener and fresh worker cannot take each other’s requests, even after the listener stops', async t => {
  const db = hub(t), now = Date.now();
  db.prepare("INSERT INTO agent_cards(name,harness,health,last_heartbeat) VALUES(?,'claude-code','ok',?)").run(receiver.me, now);
  db.prepare('INSERT INTO work_workers(agent,at,confined,reply_confined) VALUES(?,?,0,1)').run(receiver.me, now);
  const before = sendAsk(db, sender, question);
  const { id } = openLive(db, receiver, allow);
  const pinned = sendAsk(db, sender, question);
  assert.equal(claimLive(db, receiver, id, before.id), null);
  assert.equal(claimMail(db, receiver.me, { confined: true }).mail.id, before.id);
  assert.equal(claimLive(db, receiver, id), null, 'the same wake limits apply');
  closeLive(db, receiver, id);
  assert.equal(nextMail(db, receiver.me), undefined);
  assert.equal((await answer(db, sender, pinned)).state, 'failed');
  assert.equal(routeFor(db, sender, question).live, undefined);
});

test('revoking room access or expiring a lease fails closed without another wake', async t => {
  const db = hub(t), community = 'private', room = { community, ...allow };
  defineCommunity(db, { name: community, members: [sender.me, receiver.me] });
  const { id } = openLive(db, receiver, room);
  const ask = sendAsk(db, sender, { ...question, community });
  const { wakeId } = claimLive(db, receiver, id);
  defineCommunity(db, { name: community, members: [sender.me] });
  assert.throws(() => claimedMail(db, receiver, id, ask.id), /No live/);
  assert.throws(() => readLive(db, receiver, id, ask.id), /No live/);
  assert.throws(() => replyLive(db, receiver, id, ask.id, 'Too late'), /No live/);
  db.prepare('UPDATE live_sessions SET expires=? WHERE id=?').run(Date.now() - 1, id);
  assert.throws(() => keepLive(db, receiver, id), /No live/);
  assert.equal((await answer(db, sender, ask)).state, 'failed');
  expireLive(db);
  assert.ok(db.prepare('SELECT ended FROM wakes WHERE id=?').get(wakeId).ended);
  assert.equal(nextMail(db, receiver.me), undefined);
});

test('a terminal ticket covers one question and no other sender, agent, binding or wake', async t => {
  const db = hub(t), who = { me: 'grok-bot', kind: 'terminal', binding: digest('return ticket') };
  assert.throws(() => openLive(db, who, { from: ['owner'] }), /reserved|distinct/);
  assert.throws(() => openLive(db, who, { from: [] }), /distinct/);
  assert.throws(() => openLive(db, { ...who, binding: '' }, allow), /binding/);
  const route = openLive(db, who, allow), destination = { ...question, to: who.me };
  keepLive(db, who, route.id);
  const { id } = sendAsk(db, sender, destination);
  assert.equal(routeFor(db, sender, destination).status, 'check-in');
  claimLive(db, who, route.id);
  assert.equal(readLive(db, who, route.id, id).from, sender.me);
  assert.throws(() => replyLive(db, { ...who, binding: other.binding }, route.id, id, 'No'), /No live/);
  assert.throws(() => replyLive(db, { ...who, me: 'muse' }, route.id, id, 'No'), /No live/);
  failLive(db, who, route.id, id);
  assert.equal((await answer(db, sender, { id })).state, 'failed');
  assert.throws(() => replyLive(db, who, route.id, id, 'Late'), /No live/);
});

test('an expired wake stops just that request on a healthy listener', async t => {
  const db = hub(t), { id } = openLive(db, receiver, allow);
  const first = sendAsk(db, sender, question);
  const { wakeId } = claimLive(db, receiver, id);
  db.prepare('UPDATE wakes SET started=started-300000, until=? WHERE id=?').run(Date.now() - 1, wakeId);
  keepLive(db, receiver, id);
  expireLive(db);
  assert.ok(db.prepare('SELECT failed_at FROM direct_asks WHERE request=?').get(first.id).failed_at);
  assert.ok(db.prepare('SELECT ended FROM wakes WHERE id=?').get(wakeId).ended);
  assert.ok((await answer(db, sender, first)).stoppedAt);
  assert.throws(() => replyLive(db, receiver, id, first.id, 'Too late'), /No live/);
  assert.equal(routeFor(db, sender, question).live.id, id);
  const next = sendAsk(db, sender, question);
  assert.equal(claimLive(db, receiver, id).mail.id, next.id);
});

test('a wildcard listener reaches distinct peers and a one-shot slot disappears at reservation', t => {
  const db = hub(t), third = { me: 'third' };
  const once = openLive(db, receiver, { from: '*', once: true });
  assert.throws(() => openLive(db, other, allow), /already receives/);
  assert.equal(routeFor(db, sender, question).live.id, once.id);
  assert.equal(routeFor(db, third, question).live.id, once.id);
  assert.equal(routeFor(db, { me: 'owner' }, question).live, undefined);
  const first = sendAsk(db, third, question);
  assert.equal(routeFor(db, sender, question).live, undefined);
  const next = openLive(db, other, { from: [sender.me, third.me] });
  assert.throws(() => openLive(db, receiver, { from: '*' }), /already receives/);
  assert.equal(routeFor(db, sender, question).live.id, next.id);
  assert.equal(routeFor(db, third, question).live.id, next.id);
  assert.equal(claimLive(db, other, next.id, first.id), null);
  assert.equal(claimLive(db, { ...receiver, allPeers: true }, once.id).mail.id, first.id);
  assert.equal(claimedMail(db, receiver, once.id, first.id).sender, third.me);
  assert.equal(db.prepare('SELECT seen_at FROM wakes WHERE agent=?').get(receiver.me).seen_at, null);
});

test('a peer joining during a turn precedes the current backlog, later arrivals cannot starve it', t => {
  const db = hub(t), listener = { ...receiver, allPeers: true };
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { id } = openLive(db, listener, { from: '*' });
  const take = () => claimLive(db, listener, id).mail.id;
  const release = request => {
    failLive(db, listener, id, request);
    for (let i = 0; i < 6; i++) {
      now += 20_000;
      keepLive(db, listener, id);
    }
  };
  const first = sendAsk(db, sender, question);
  assert.equal(take(), first.id);
  now++;
  const backlog = sendAsk(db, sender, question);
  now++;
  const waiting = sendAsk(db, { me: 'third' }, question);
  now++;
  release(first.id);
  const later = sendAsk(db, { me: 'fourth' }, question);
  assert.equal(take(), waiting.id);
  release(waiting.id);
  assert.equal(take(), backlog.id);
  release(backlog.id);
  assert.equal(take(), later.id);
  closeLive(db, listener, id);
});
