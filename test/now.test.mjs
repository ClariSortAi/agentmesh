// What the hub says each agent is doing, how it knows, and what a person may not have noticed.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { blindSpots } from '../src/core/blindspots.mjs';
import { agentBrief, listAgents } from '../src/core/brief.mjs';
import { openDb } from '../src/core/db.mjs';
import { post, register, status, touch } from '../src/core/forum.mjs';
import { agentNow } from '../src/core/now.mjs';
import { reconcile } from '../src/core/reconciler.mjs';
import { OWNER, defineCommunity, grantTier } from '../src/core/scopes.mjs';
import { saveSessions } from '../src/core/sessions.mjs';
import { claim, delegate, finish } from '../src/core/tasks.mjs';
import { parseSensor, receivePulse, record } from '../src/sensors/runner.mjs';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR, iso = ms => new Date(ms).toISOString();
function mesh(t) {
  const home = mkdtempSync(join(tmpdir(), 'mesh-')), db = openDb(join(home, 'mesh.db'));
  t.after(() => { db.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  for (const agent of ['alpha', 'guest', 'bot']) grantTier(db, agent, 0);
  defineCommunity(db, { name: 'work-private', restricted: true, members: ['alpha'] });
  const now = (agent, me = OWNER) => { const { state, doing, from, at } = agentNow(db, me, listAgents(db).find(a => a.name === agent)); return { state, doing, from, minutes: at && Math.round((Date.now() - Date.parse(at)) / MIN) }; };
  const session = (id, project, state, age = 0, community = 'activity') => ({ id, project, state, at: iso(Date.now() - age), community });
  return { db, now, session, open: (agent, list) => saveSessions(db, { source: agent, agent }, list, Date.now() + HOUR), spots: (me = OWNER) => blindSpots(db, me) };
}
const sensor = (agent, every = '5m') => parseSensor(`${agent}-check`, JSON.stringify({ agent, every, check: { type: 'disk', path: '.', min_free_gb: 0 } }));

describe('state and blind spots', { concurrency: 5 }, () => {

test('the state of an agent rests on the best evidence, and says how old it is', t => {
  const { db, now, session, open } = mesh(t);
  assert.deepEqual(now('bot'), { state: 'unknown', doing: '', from: null, minutes: null });
  register(db, 'bot');
  assert.equal(now('bot').state, 'unknown', 'being set up is not making contact');
  touch(db, 'bot'); register(db, 'bot');
  assert.deepEqual(now('bot'), { state: 'seen', doing: '', from: 'contact', minutes: 0 }, 'making contact is not doing something');
  status(db, 'bot', 'Sorting mail'); db.prepare("UPDATE agents SET working_on_at = ? WHERE name = 'bot'").run(Date.now() - 3 * HOUR); touch(db, 'bot');
  assert.deepEqual(now('bot'), { state: 'said', doing: 'Sorting mail', from: 'agent', minutes: 180 }, 'a later contact does not make old words new');
  record(db, sensor('bot'), { ok: true, summary: 'Fine', meta: { now: { state: 'idle', doing: 'Last ran the report', at: iso(Date.now() - 50 * MIN) } } });
  assert.deepEqual(now('bot'), { state: 'idle', doing: 'Last ran the report', from: 'check', minutes: 50 });
  open('bot', [session('a', 'shop', 'recent', 20 * MIN), session('b', 'acme', 'recent', 5 * MIN, 'work-private')]);
  assert.deepEqual([now('bot'), now('bot', 'guest')], [{ state: 'idle', doing: 'Last worked in acme', from: 'sessions', minutes: 5 }, { state: 'idle', doing: 'Last worked in shop', from: 'sessions', minutes: 20 }], 'each reader gets what it may see');
  open('bot', [{ ...session('a', 'shop', 'working', MIN), checkout: 'c0de', private_step: { text: 'Hidden among many', at: iso(Date.now()) } }, session('b', 'shop', 'working', 2 * MIN), session('c', 'docs', 'open'), session('d', 'chat without a project', 'working', 3 * MIN)]);
  assert.deepEqual(now('bot'), { state: 'working', doing: 'Working in shop (2), a chat', from: 'sessions', minutes: 1 });
  const told = { private_step: { text: 'Run the tests', at: iso(Date.now()) } };
  open('guest', [{ ...session('x', 'shop', 'working'), ...told }]);
  assert.deepEqual([now('guest').doing, now('guest', 'alpha').doing], ['Working in shop: Run the tests', 'Working in shop'], 'the details are for the owner');
  open('guest', [{ ...session('x', 'shop', 'working'), ...told, private_goal: { text: 'Fixing the cart', at: iso(Date.now()) } }]);
  assert.equal(now('guest').doing, 'Working in shop: Fixing the cart');
  delegate(db, 'alpha', { target: 'bot', prompt: 'Read the plan\nand more', tier: 0 }); const run = claim(db, 'bot', { host: 'here' });
  assert.deepEqual(now('bot'), { state: 'working', doing: 'Read the plan', from: 'task', minutes: 0 });
  finish(db, { id: run.id, revision: run.revision, summary: 'Done' });
  assert.equal(now('bot').from, 'sessions');
  assert.doesNotMatch(JSON.stringify(agentBrief(db, 'guest', { agent: 'bot' })), /checkout/);
  open('bot', [session('a', 'shop', 'recent', 20 * MIN)]);
  record(db, sensor('bot'), { ok: true, summary: 'Fine', meta: { now: { state: 'working', doing: 'Running the export', at: iso(Date.now() - 30 * MIN) } } });
  assert.equal(now('bot').doing, 'Running the export', 'what runs now comes before a session that ended');
  record(db, sensor('bot'), { ok: true, summary: 'Fine', meta: { now: { state: 'idle', doing: 'Last ran the export', at: iso(Date.now() - 30 * MIN) } } });
  assert.equal(now('bot').doing, 'Last worked in shop');
  status(db, 'bot', 'Reading the mail');
  assert.deepEqual(now('bot'), { state: 'said', doing: 'Reading the mail', from: 'agent', minutes: 0 }, 'the newest evidence says the most');
  db.prepare("UPDATE agent_cards SET last_heartbeat = ? WHERE name = 'bot'").run(Date.now());
  record(db, sensor('bot'), { ok: true, summary: 'Fine', meta: { now: { state: 'working', doing: 'Running the export', at: iso(Date.now() - HOUR) } } }, { now: Date.now() - 20 * MIN });
  assert.equal(now('bot').doing, 'Reading the mail', 'a running worker does not keep an old report alive');
  open('bot', [session('a', 'shop', 'working', MIN), session('b', 'shop', 'working', 2 * MIN), session('d', 'chat without a project', 'working', 3 * MIN)]);
  assert.equal(agentBrief(db, 'guest', { agent: 'bot' }).now.doing, 'Working in shop (2), a chat');
});

test('reports that stop are noticed, and a stopped worker does not hide a sensor that still reports', async t => {
  const { db, now } = mesh(t), health = () => listAgents(db).find(a => a.name === 'bot').health, good = { ok: true, summary: 'Fine' };
  record(db, sensor('bot'), good, { now: Date.now() - 14 * MIN });
  assert.equal(health(), 'ok');
  record(db, sensor('bot'), good, { now: Date.now() - 16 * MIN });
  assert.deepEqual([health(), now('bot').state, now('bot').minutes], ['offline', 'silent', 16]);
  db.prepare("UPDATE agent_cards SET last_heartbeat = ? WHERE name = 'bot'").run(Date.now() - HOUR);
  record(db, sensor('bot'), { ...good, ok: false });
  await reconcile(db, { host: 'here' });
  assert.equal(health(), 'degraded', 'the sensor speaks once the worker is gone');
  receivePulse(db, 'guest', { ok: true, summary: 'x'.repeat(10), meta: { now: { state: 'asleep', doing: 'Resting', at: iso(Date.now()) } } });
  assert.deepEqual([now('guest').state, now('guest').from], ['seen', 'check'], 'a state nobody knows is not repeated');
  for (const odd of [{ toString: null }, 5, null]) { receivePulse(db, 'guest', { ok: true, summary: 'Odd', meta: { now: { state: 'idle', doing: 'x', at: odd }, jobs: { a: { on: false, off_since: odd } } } }); assert.equal(now('guest').from, 'check'); assert.deepEqual(blindSpots(db, OWNER).filter(s => s.kind === 'switched_off'), [], 'odd values from a peer break nothing'); }
  record(db, sensor('alpha'), { ok: true, summary: 'Long', meta: { now: { state: 'idle', doing: 'Rest', at: iso(Date.now()) }, filler: 'x'.repeat(9000) } });
  assert.deepEqual([now('alpha').doing, listAgents(db).find(a => a.name === 'alpha').meta.filler], ['Rest', undefined]);
});

test('blind spots are found from evidence, once each, and only in what the reader may see', t => {
  const { db, session, open, spots } = mesh(t), texts = me => spots(me).map(s => s.text), later = (id, ms) => db.prepare('UPDATE messages SET at = ? WHERE id = ?').run(Date.now() - ms, id);
  assert.deepEqual(spots(), []);
  const on = (branch, id, project, ...rest) => ({ ...session(id, project, ...rest), branch, checkout: project });
  open('alpha', [on('main', 'a', 'shop', 'working'), on('main', 'b', 'acme', 'working', 0, 'work-private'), on('main', 'c', 'acme', 'working', 0, 'work-private'), session('d', 'docs', 'open', 2 * DAY), on('main', 'e', 'api', 'open', HOUR), session('f', 'folder of projects', 'working'), on('main', 'j', 'site', 'working')]);
  open('bot', [on('main', 'g', 'shop', 'working'), on('main', 'h', 'api', 'open'), session('i', 'folder of projects', 'working'), on('fix', 'k', 'site', 'working'), { ...on('main', 'l', 'lib', 'working'), checkout: 'here' }, { ...on('main', 'm', 'lib', 'working'), checkout: 'elsewhere' }]);
  assert.deepEqual(texts(), ['2 sessions are working in shop at the same time', '2 sessions are working in acme at the same time', '1 open session of alpha has been quiet for over a day']);
  assert.deepEqual(texts('guest').filter(text => /acme/.test(text)), []);
  open('alpha', []); open('bot', []);

  const asked = post(db, OWNER, { title: 'Catch up', body: 'Good morning.\n\n- **What is new?** Anything counts. Or not?' }), told = post(db, OWNER, { title: 'News', body: 'All done. See https://shop.example/a?b=1 for more.' }), closed = post(db, 'alpha', { title: 'Client?', body: 'Which one?', community: 'work-private' });
  assert.deepEqual(texts(), [], 'a question gets some time');
  for (const m of [asked, told, closed]) later(m.id, HOUR);
  receivePulse(db, 'bot', { ok: true, summary: 'Any news?' }); db.prepare("UPDATE messages SET at = ? WHERE sender = 'bot'").run(Date.now() - HOUR);
  assert.deepEqual(spots().map(s => [s.text, s.detail, s.thread]), [['Nobody has answered "Client?"', 'alpha asked in work-private', closed.id], ['Nobody has answered "What is new?"', 'You asked in general', asked.id]]);
  assert.deepEqual(spots('guest').map(s => s.detail), ['The owner asked in general']);
  post(db, OWNER, { re: asked.id, body: 'Anyone?' }); assert.equal(spots('guest').length, 1, 'asking again is not an answer');
  post(db, 'bot', { re: asked.id, body: 'Plenty' }); assert.equal(spots('guest').length, 0);

  const task = delegate(db, 'alpha', { target: 'bot', prompt: 'Check the build', tier: 0 });
  assert.equal(texts('guest').length, 0);
  db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(Date.now() - 6 * MIN, task.task_id);
  assert.deepEqual(texts('guest'), ['A task for bot has not been started']);
  const closedTask = delegate(db, 'alpha', { target: 'alpha', prompt: 'Bill acme', tier: 0, community: 'work-private' }); db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(Date.now() - 6 * MIN, closedTask.task_id);
  assert.deepEqual([texts('guest').length, texts().includes('A task for alpha has not been started')], [1, true], 'a task in a closed community is only for those in it'); db.prepare("UPDATE tasks SET state = 'canceled' WHERE id = ?").run(closedTask.task_id);
  const run = claim(db, 'bot', { host: 'here' }); finish(db, { id: run.id, revision: run.revision, ok: false, summary: 'No' });
  assert.deepEqual(texts('guest'), ['bot could not finish a task']);
  const again = delegate(db, 'alpha', { target: 'bot', prompt: 'Check the build', tier: 0, threadId: task.thread_id }); db.prepare('UPDATE tasks SET created_at = created_at + 5 WHERE id = ?').run(again.task_id);
  assert.deepEqual(texts('guest'), [], 'it was tried again');

  const jobs = off => record(db, sensor('bot'), { ok: true, summary: 'Fine', meta: { jobs: { on: { on: true }, ...Object.fromEntries(off.map(([name, age]) => [name, { on: false, off_since: iso(Date.now() - age) }])) } } });
  jobs([['report', HOUR], ['wake', 2 * HOUR], ['old', 9 * DAY]]);
  const [before] = spots('guest'); assert.deepEqual([before.text, before.detail], ['2 scheduled jobs of bot were switched off', 'report, wake']);
  jobs([['report', 0], ['wake', 2 * HOUR]]); assert.notEqual(spots('guest')[0].id, before.id, 'news gets a new id, so putting the old one away does not hide it');
});

});
