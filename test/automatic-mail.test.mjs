import assert from 'node:assert/strict';
import test from 'node:test';
import { sendAsk } from '../src/core/ask.mjs';
import { openDb } from '../src/core/db.mjs';
import { MAX_HOPS, claimWake, endWake, history, inbox, insertMessage, nextMail, post, register, returnMail, wakeable, withReceipts } from '../src/core/forum.mjs';
import { claimMail, expireMail, finishMail, messageRoute } from '../src/core/routing.mjs';
import { defineCommunity, grantTier } from '../src/core/scopes.mjs';
import { claim, delegate } from '../src/core/tasks.mjs';
import { workerAvailable } from '../src/core/work-routes.mjs';
import { cliDriver } from '../src/drivers/interface.mjs';
import { workerBeat } from '../src/drivers/work.mjs';
import { startWorker } from '../src/drivers/worker.mjs';

function fixture(t) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  register(db, 'receiver');
  const route = (options, from = 'caller') => messageRoute(db, from, 'receiver', options);
  const enable = (harness = 'codex', replyConfined = true) => {
    db.prepare("INSERT INTO agent_cards(name,harness,health,last_heartbeat) VALUES('receiver',?,'ok',?)").run(harness, Date.now());
    workerBeat(db, 'receiver', true, false, replyConfined);
  };
  const ask = () => sendAsk(db, { me: 'caller' }, { to: 'receiver', body: 'Review this handoff.' });
  const pick = (options = {}) => claimMail(db, 'receiver', { confined: true, ...options });
  return { db, route, enable, ask, pick };
}

test('a replaced worker cannot claim mail using its successor’s advertised permissions', t => {
  const { db, enable, ask, pick } = fixture(t);
  enable();
  const sent = ask();
  const { at } = db.prepare('SELECT at FROM work_workers WHERE agent=?').get('receiver');
  db.prepare('UPDATE work_workers SET at=? WHERE agent=?').run(at - 1, 'receiver');
  assert.equal(pick({ advertisedAt: at }), null);
  assert.equal(pick({ advertisedAt: null }), null);
  assert.equal(pick({ advertisedAt: at - 1 }).mail.id, sent.id);
});

test('each responder becomes available independently and late checks cannot republish a stopped worker', async t => {
  const { db, route } = fixture(t);
  db.exec(`CREATE TEMP TABLE changed(name TEXT);
    CREATE TEMP TRIGGER changes AFTER UPDATE ON agent_cards BEGIN INSERT INTO changed VALUES(NEW.name); END`);
  const probe = Promise.withResolvers(), late = Promise.withResolvers();
  const agent = health => ({
    settings: { wake: true, repliesOnly: true, skills: [] },
    driver: { harness: 'codex', confined: false, health, signedIn: async () => true, replyAvailable: async () => true },
  });
  const worker = startWorker(db, {
    slow: agent(() => probe.promise), receiver: agent(async () => ({ ok: true })),
    failed: agent(async () => { throw new Error('probe failed'); }), late: agent(() => late.promise),
  });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const state = name => db.prepare('SELECT health FROM agent_cards WHERE name=?').get(name).health;
  try {
    await flush();
    assert.equal(route().state, 'automatic');
    assert.equal(state('slow'), 'starting');
    assert.equal(state('failed'), 'error');
    probe.resolve({ ok: true });
    await flush();
    assert.equal(state('slow'), 'ok');
    assert.deepEqual(db.prepare('SELECT name FROM changed ORDER BY name').all().map(row => row.name), ['failed', 'receiver', 'slow']);
    db.exec("UPDATE work_workers SET at=at+1 WHERE agent='receiver'"); // A replacement worker took over.
  } finally { await worker.stop(); }
  late.resolve({ ok: true });
  await flush();
  assert.equal(state('late'), 'starting');
  assert.deepEqual(db.prepare('SELECT agent FROM work_workers').all().map(row => row.agent), ['receiver']);
});

test('route distinguishes real mailboxes, display names, worker health and terminal refusal', t => {
  const { db, enable, route } = fixture(t);
  assert.equal(route().state, 'mailbox');
  assert.equal(messageRoute(db, 'owner', 'unknown').reason, 'unknown');
  assert.equal(messageRoute(db, 'caller', 'caller').state, 'blocked');
  assert.equal(messageRoute(db, 'caller', 'agentmesh').state, 'blocked');
  assert.equal(messageRoute(db, 'caller', 'owner').reason, 'owner');
  grantTier(db, 'not-connected', 0);
  assert.equal(messageRoute(db, 'owner', 'not-connected').reason, 'unavailable');
  db.exec("INSERT INTO discovered (id,spot,slot,name,harness,label,pid,started,first_seen,seen) VALUES('p','p',1,'receiver','codex','Codex',456,1,1,1)");
  assert.equal(route().reason, 'unavailable');
  inbox(db, 'receiver');
  assert.equal(route().state, 'mailbox');
  enable();
  assert.equal(route().state, 'automatic');
  assert.equal(route({ hops: MAX_HOPS }).reason, 'hop_limit');
  assert.equal(route({ community: 'unknown' }).reason, 'forbidden');
  assert.equal(route({ now: Date.now() + 60_000 }).reason, 'offline');
  assert.equal(route({ now: Date.now() - 5_000 }).reason, 'offline');
  db.exec("UPDATE agent_cards SET health='error'");
  assert.equal(route().reason, 'offline');
  db.exec("UPDATE agent_cards SET health='ok'; UPDATE work_workers SET reply_confined=0");
  assert.equal(route().reason, 'unsupported');
  workerBeat(db, 'receiver', false, false);
  assert.equal(route().reason, 'no_worker');
  db.exec("INSERT INTO retired VALUES('receiver',1,'gone')");
  assert.equal(route().reason, 'retired');
});

test('sender policy and actual local confinement are independent, including a rolling restart', t => {
  const { db, enable, route, pick } = fixture(t);
  enable('local-cli', false);
  grantTier(db, 'trusted', 1);
  assert.equal(route().reason, 'unconfined');
  assert.equal(route({}, 'trusted').state, 'automatic');
  post(db, 'caller', { to: 'receiver', body: 'Ineligible for this worker' });
  const allowed = post(db, 'trusted', { to: 'receiver', body: 'Read only' });
  assert.equal(pick().mail.id, allowed.id, 'a blocked first sender does not starve another');
  db.exec('DELETE FROM wakes; UPDATE work_workers SET confined=1');
  assert.equal(pick({ confined: false }), null, 'the actual driver can refuse a stale advertisement');
  assert.equal(pick().mail.sender, 'caller');
  assert.equal(workerAvailable(db, 'caller', 'receiver'), true);
  workerBeat(db, 'receiver', true, true, true, true);
  assert.equal(workerAvailable(db, 'trusted', 'receiver'), false, 'reply-only consent does not enable consultations');
});

test('the preview and claim apply the same busy, cooldown, hourly and global limits', t => {
  const { db, enable, route, ask, pick } = fixture(t);
  enable();
  const id = claimWake(db, 'receiver', { hops: 1 });
  assert.equal(route().reason, 'busy');
  const request = ask();
  assert.equal(request.route.status, 'queued');
  assert.equal(pick(), null);
  endWake(db, id);
  assert.equal(route().reason, 'cooldown');
  assert.equal(route().retryAt, db.prepare('SELECT started+120000 AS ts FROM wakes').get().ts);
  assert.equal(pick(), null);
  db.exec('DELETE FROM wakes');
  const slot = db.prepare('INSERT INTO wakes(agent,hops,started,until,ended) VALUES(?,1,?,1,1)');
  const start = Date.now() - 15 * 60_000;
  for (let i = 0; i < 6; i++) slot.run('receiver', start + i);
  assert.equal(route().reason, 'agent_limit');
  assert.equal(route().retryAt, start + 3_600_000);
  assert.equal(pick(), null);
  for (let i = 6; i < 21; i++) slot.run('other', start + i);
  assert.equal(route().reason, 'global_limit');
  assert.equal(route().retryAt, start + 1 + 3_600_000);
  assert.equal(pick(), null);
  db.exec('DELETE FROM wakes');
  const task = delegate(db, 'caller', { target: 'receiver', prompt: 'Separate work' });
  assert.equal(claim(db, 'receiver', { host: 'host' }).id, task.task_id);
  assert.equal(route().reason, 'busy');
  assert.equal(pick(), null);
});

test('revoked rooms, expired or future messages, retired senders, artifacts and pre-consent mail cannot wake', t => {
  const { db, enable, pick } = fixture(t);
  enable();
  const room = members => defineCommunity(db, { name: 'private', restricted: true, members });
  room(['caller', 'receiver']);
  post(db, 'caller', { community: 'private', to: 'receiver', body: 'Private' });
  room(['receiver']);
  post(db, 'gone', { to: 'receiver', body: 'No longer active' });
  db.exec("INSERT INTO retired VALUES('gone',1,'gone')");
  const send = body => post(db, 'caller', { to: 'receiver', body });
  const old = send('Expired'), future = send('Tomorrow');
  db.prepare('UPDATE messages SET at=? WHERE id=?').run(Date.now() - 86_400_000, old.id);
  db.prepare('UPDATE messages SET at=? WHERE id=?').run(Date.now() + 60_000, future.id);
  post(db, 'caller', { to: 'receiver', body: 'A file', artifact: true });
  assert.equal(nextMail(db, 'receiver'), undefined);
  const before = send('Before consent'), cutoff = Date.now();
  db.prepare('UPDATE messages SET at=? WHERE id=?').run(cutoff - 1, before.id);
  assert.equal(pick({ wakeSince: cutoff }), null);
  const allowed = send('After consent');
  assert.equal(pick({ wakeSince: cutoff }).mail.id, allowed.id);
});

test('automatic pickup survives a cursor read and delivers one passive answer to the original caller', t => {
  const { db, enable, ask, pick } = fixture(t);
  enable();
  const request = ask();
  assert.equal(wakeable(db, 'receiver').n, 0, 'the session channel cannot steal this worker request');
  inbox(db, 'receiver');
  const { mail, wakeId } = pick();
  assert.equal(mail.id, request.id);
  assert.equal(pick(), null);
  const returned = returnMail(db, 'receiver', mail, '@third is plain text');
  finishMail(db, 'receiver', mail.id, wakeId);
  assert.equal(db.prepare('SELECT failed_at FROM direct_asks').get().failed_at, null);
  assert.equal(returnMail(db, 'receiver', mail, 'Duplicate'), null);
  const thread = withReceipts(db, history(db, 'caller', { thread: request.id }));
  assert.deepEqual(thread.map(m => [m.id, m.to, m.receipt]), [[mail.id, 'receiver', 'answered'], [returned.id, 'caller', 'waiting']]);
  assert.equal(wakeable(db, 'caller').n, 0);
  assert.equal(nextMail(db, 'caller'), undefined);
  assert.ok(inbox(db, 'caller').some(m => m.id === returned.id));
});

test('an artifact cannot become an answer or a trigger and a native answer supersedes the automatic run', t => {
  const { db, enable, ask, pick } = fixture(t);
  enable();
  const request = ask();
  post(db, 'receiver', { re: request.id, to: 'caller', body: 'A file', artifact: true });
  const thread = () => withReceipts(db, history(db, 'caller', { thread: request.id }));
  assert.equal(thread()[0].receipt, 'waiting');
  assert.equal(thread()[1].receipt, undefined);
  assert.equal(nextMail(db, 'caller'), undefined);
  assert.equal(wakeable(db, 'caller').n, 0);
  const { mail, wakeId } = pick();
  post(db, 'receiver', { re: request.id, body: 'I checked' });
  assert.equal(returnMail(db, 'receiver', mail, 'Later automatic answer'), null);
  finishMail(db, 'receiver', request.id, wakeId);
  assert.equal(thread()[0].receipt, 'answered');
  assert.equal(thread().at(-1).to, 'caller');
  assert.equal(nextMail(db, 'caller'), undefined);
  assert.equal(db.prepare('SELECT failed_at FROM direct_asks').get().failed_at, null);
});

test('an answer during CLI startup prevents a redundant model launch', async t => {
  const { db, ask } = fixture(t);
  const starting = Promise.withResolvers(), proceed = Promise.withResolvers(), ended = Promise.withResolvers();
  let planned = false;
  const cli = cliDriver({ harness: 'codex', confined: false, command: [process.execPath],
    plan() { planned = true; throw new Error('unexpected launch'); } });
  const driver = { ...cli, health: async () => ({ ok: true }), replyAvailable: async () => true,
    async start(task) {
      starting.resolve(task);
      await proceed.promise;
      try { return await cli.start(task); } finally { ended.resolve(); }
    } };
  const worker = startWorker(db, { receiver: { driver, settings: { wake: true, repliesOnly: true, skills: [] } } }, { pollMs: 5 });
  try {
    await new Promise(resolve => setImmediate(resolve));
    const request = ask(), task = await starting.promise;
    assert.equal(task.stillHeld(), true);
    post(db, 'receiver', { re: request.id, body: 'Already answered.' });
    assert.equal(task.stillHeld(), false);
    proceed.resolve();
    await ended.promise;
  } finally { proceed.resolve(); await worker.stop(); }
  assert.equal(planned, false);
  assert.equal(db.prepare('SELECT failed_at FROM direct_asks').get().failed_at, null);
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 2);
});

test('failed and interrupted direct wakes leave no acknowledgement or automatic retry', t => {
  const { db, enable, ask, pick } = fixture(t);
  enable();
  insertMessage(db, { sender: 'bad sender', recipient: 'receiver', community: 'general', trust: 'peer_agent', body: 'invalid' });
  const first = ask(), run = pick();
  assert.equal(run.mail.id, first.id);
  finishMail(db, 'receiver', first.id, run.wakeId);
  db.exec('UPDATE wakes SET started=0');
  const second = ask(), stale = pick();
  assert.equal(stale.mail.id, second.id);
  db.exec('UPDATE wakes SET until=1');
  expireMail(db, 'receiver');
  const claims = db.prepare('SELECT * FROM direct_asks JOIN wakes ON id=wake_id').all();
  assert.equal(claims.length, 2);
  assert.ok(claims.every(m => m.ended && m.failed_at && !m.answer && !m.received_at));
  db.exec('DELETE FROM ingested_keys; UPDATE wakes SET started=0');
  assert.equal(pick(), null);
});
