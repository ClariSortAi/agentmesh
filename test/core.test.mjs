import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { openDb, tx } from '../src/core/db.mjs';
import { MAX_HOPS, claimWake, endWake, history, inbox, peek, post, register, status, wakeable } from '../src/core/forum.mjs';
import { contains, evaluate, workspaceKey } from '../src/core/policy.mjs';
import { isAlive, killTree, processStamp, spawnTree } from '../src/core/process.mjs';
import { reconcile } from '../src/core/reconciler.mjs';
import { OWNER, defineCommunity, grantTier } from '../src/core/scopes.mjs';
import { attachWorker, cancel, claim, delegate, finish, getTask, listTasks, pause, processEnded, renewLease, respond } from '../src/core/tasks.mjs';
import { softKey } from './helpers/passkey.mjs';

const HOST = 'test-host';
const code = expected => error => { assert.equal(error.code, expected, `${error.code}: ${error.message}`); return true; };
const tempDir = t => { const dir = mkdtempSync(join(tmpdir(), 'mesh-')); t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 })); return dir; };

// n connections to one fresh file, like n processes sharing it. Agents: alpha and beta are trusted; guest is a tier 0 outsider.
const mesh = (t, n = 1) => {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-'));
  const dbs = Array.from({ length: n }, () => openDb(join(dir, 'mesh.db')));
  t.after(() => { dbs.forEach(db => db.close()); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  grantTier(dbs[0], 'alpha', 2); grantTier(dbs[0], 'beta', 1); grantTier(dbs[0], 'guest', 0);
  defineCommunity(dbs[0], { name: 'work-private', restricted: true, members: ['alpha', 'beta'] });
  return dbs;
};
const repo = t => { const path = join(tempDir(t), 'repo'); mkdirSync(join(path, 'sub'), { recursive: true }); return path; };
const count = (db, table) => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
const expireLease = (db, id) => { db.prepare('UPDATE tasks SET lease_until = 1 WHERE id = ?').run(id); db.prepare('UPDATE workspace_locks SET lease_until = 1 WHERE task_id = ?').run(id); };

test('processes starting together on a new database all succeed and migrate it once', async t => {
  const file = join(tempDir(t), 'mesh.db');
  const script = `import { openDb } from ${JSON.stringify(new URL('../src/core/db.mjs', import.meta.url).href)}; const db = openDb(process.argv[1]); console.log(db.prepare('SELECT count(*) AS n FROM communities').get().n); db.close();`;
  const results = await Promise.all(Array.from({ length: 5 }, async () => {
    const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', script, file], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
    const [exit] = await once(child, 'close');
    return [exit, out.trim().split('\n').at(-1)];
  }));
  assert.deepEqual(results, Array(5).fill([0, '6']));
});

test('only the account that made it can read a new database', t => {
  const home = join(tempDir(t), 'home'), file = join(home, 'mesh.db'), db = openDb(file);
  post(db, 'alpha', { body: 'private' });
  const found = [home, file, `${file}-wal`].map(path => (statSync(path).mode & 0o777).toString(8));
  db.close();
  if (process.platform !== 'win32') assert.deepEqual(found, ['700', '600', '600']); // Windows has no such modes; there the account's own folder keeps others out.
});

test('a failed transaction leaves nothing behind, including nested work', t => {
  const [db] = mesh(t);
  assert.throws(() => tx(db, () => { post(db, 'alpha', { body: 'half done' }); throw new Error('stop'); }), /stop/);
  assert.equal(count(db, 'messages'), 0);
  post(db, 'alpha', { body: 'still works' });
  assert.equal(count(db, 'messages'), 1);
});

test('restricted communities are invisible to outsiders on every read and write path', t => {
  const [db] = mesh(t);
  status(db, 'guest'); status(db, 'beta');
  const secret = post(db, 'alpha', { body: 'the secret plan', title: 'Secret', community: 'work-private' });
  const open = post(db, 'alpha', { body: 'hello all' });
  const task = delegate(db, 'alpha', { target: 'beta', prompt: 'secret work', community: 'work-private', contextId: 'ctx-secret' });

  assert.deepEqual(history(db, 'guest').map(m => m.id), [open.id]);
  assert.deepEqual(history(db, 'guest', { community: 'work-private' }), []);
  assert.deepEqual(history(db, 'guest', { thread: secret.id }), []);
  assert.deepEqual(history(db, 'guest', { peer: 'alpha' }).map(m => m.id), [open.id]);
  assert.deepEqual(peek(db, 'guest'), { unread: 1, toYou: 0 }, 'even the unread count leaves out hidden posts');
  assert.deepEqual(inbox(db, 'guest').map(m => m.id), [open.id]);
  assert.deepEqual(listTasks(db, 'guest'), []);
  assert.deepEqual(listTasks(db, 'guest', { contextId: 'ctx-secret' }), []);
  assert.throws(() => getTask(db, 'guest', task.task_id), code('not_found'));
  assert.throws(() => cancel(db, 'guest', { id: task.task_id }), code('not_found'));
  assert.throws(() => respond(db, 'guest', { id: task.task_id, expectedRevision: 1, reply: 'x' }), code('not_found'));
  assert.throws(() => post(db, 'guest', { body: 'x', re: secret.id }), code('not_found'));
  assert.throws(() => delegate(db, 'guest', { target: 'beta', prompt: 'x', contextId: 'ctx-secret' }), error => code('not_found')(error) && !error.message.includes('work-private'), 'the refusal does not name the community');

  const message = community => { try { post(db, 'guest', { body: 'x', community }); } catch (error) { return error.message.replace(community, 'NAME'); } };
  assert.equal(message('work-private'), message('no-such-place'), 'a refusal does not reveal that the community exists');

  assert.throws(() => post(db, 'alpha', { body: 'psst', to: 'guest', community: 'work-private' }), code('forbidden'));
  assert.throws(() => delegate(db, 'alpha', { target: 'guest', prompt: 'x', community: 'work-private' }), code('forbidden'), 'work is not handed to an agent that may not read it');
  assert.ok(history(db, 'beta', { community: 'work-private' }).some(m => m.body === 'the secret plan'));
  assert.ok(history(db, OWNER, { community: 'work-private' }).length, 'the owner sees restricted communities');
});

test('an incomplete config never opens a restricted community, and open ones stay open', t => {
  const [db] = mesh(t);
  assert.equal(defineCommunity(db, { name: 'work-private' }).restricted, true);
  assert.equal(defineCommunity(db, { name: 'general' }).restricted, false);
  assert.equal(defineCommunity(db, { name: 'client-x', members: ['alpha'] }).restricted, true, 'listing members makes a new community restricted');
  assert.throws(() => post(db, 'beta', { body: 'x', community: 'client-x' }), code('not_found'));
  defineCommunity(db, { name: 'work-private', members: ['alpha'] });
  assert.throws(() => post(db, 'beta', { body: 'x', community: 'work-private' }), code('not_found'), 'removing a member takes effect at once');
});

test('registering an existing address preserves mail sent before setup and never resets a read cursor', t => {
  const [db] = mesh(t, 1);
  post(db, 'sender', { body: 'Earlier public post' });
  const early = post(db, 'sender', { to:'new-agent', body:'First addressed message' });
  register(db, 'new-agent');
  assert.deepEqual(inbox(db, 'new-agent').map(m => m.id), [early.id]);
  register(db, 'new-agent');
  assert.deepEqual(inbox(db, 'new-agent'), []);
});

test('an inbox delivers each message once across sessions, and reserved names are refused', t => {
  const [a, b] = mesh(t, 2);
  post(a, 'alpha', { body: 'old news' });
  post(a, 'alpha', { body: 'for beta', to: 'beta' });
  post(a, 'alpha', { body: 'for everyone' });
  post(a, 'alpha', { body: 'for guest', to: 'guest' });
  assert.deepEqual(inbox(b, 'beta', { limit: 1 }).map(m => m.body), ['for beta'], 'a new agent starts at the first message addressed to it');
  assert.deepEqual(inbox(a, 'beta').map(m => m.body), ['for everyone']);
  assert.deepEqual(inbox(b, 'beta'), []);
  assert.throws(() => delegate(a, 'alpha', { target: OWNER, prompt: 'x' }), code('invalid'));
  assert.throws(() => status(a, 'agentmesh'), code('invalid'));
  assert.throws(() => post(a, 'Bad Name', { body: 'x' }), code('invalid'));
  assert.equal(history(a, OWNER)[0].trust, 'peer_agent');
  post(a, OWNER, { body: 'from the board' });
  assert.equal(history(a, 'alpha').at(-1).trust, 'owner_unverified', 'the name alone is no proof');
  post(a, OWNER, { body: 'from the owner', proven: true });
  assert.equal(history(a, 'alpha').at(-1).trust, 'owner_verified');
});

test('a task runs from request to result, and only one answer to a question is accepted', t => {
  const [a, b] = mesh(t, 2);
  const task = delegate(a, 'alpha', { target: 'beta', prompt: 'Summarize the logs' });
  assert.equal(task.state, 'submitted');
  assert.equal(claim(a, 'guest', { host: HOST }), null, 'only the target can take it');
  const run = claim(a, 'beta', { host: HOST });
  assert.equal(claim(b, 'beta', { host: HOST }), null, 'a task is taken once');
  pause(a, { id: run.id, revision: run.revision, prompt: 'Which day?' });
  assert.deepEqual(inbox(a, 'alpha').map(m => [m.body, m.to]), [['Which day?', 'alpha']]);

  const { revision, waiting_for } = getTask(a, 'alpha', run.id);
  assert.deepEqual(waiting_for, { kind: 'question', prompt: 'Which day?' });
  assert.throws(() => respond(a, 'guest', { id: run.id, expectedRevision: revision, reply: 'x' }), code('forbidden'));
  respond(a, 'alpha', { id: run.id, expectedRevision: revision, reply: 'Monday' });
  assert.throws(() => respond(b, OWNER, { id: run.id, expectedRevision: revision, reply: 'Tuesday' }), error => code('already_resolved')(error) && error.status === 409);
  assert.equal(wakeable(a, 'beta').n, 0, 'the queue delivers the answer, so the thread must not start a second run');

  const second = claim(b, 'beta', { host: HOST });
  assert.equal(second.reply, 'Monday');
  assert.throws(() => finish(a, { id: run.id, revision: run.revision, summary: 'late' }), code('conflict'), 'the earlier run lost its claim');
  pause(b, { id: run.id, revision: second.revision, prompt: 'Delete the old ones?' });
  assert.throws(() => respond(a, 'alpha', { id: run.id, expectedRevision: revision, reply: 'Monday' }), code('already_resolved'), 'an answer to the first question cannot land on the second');
  respond(a, 'alpha', { id: run.id, expectedRevision: getTask(a, 'alpha', run.id).revision, reply: 'No' });
  const third = claim(b, 'beta', { host: HOST });
  assert.equal(third.reply, 'No');
  assert.equal(finish(b, { id: run.id, revision: third.revision, summary: 'All quiet', artifacts: [{ name: 'report', text: 'ok' }] }).state, 'completed');
  const done = getTask(a, 'alpha', run.id);
  assert.deepEqual(done.artifacts, [{ name: 'report', text: 'ok' }]);
  assert.equal(history(a, 'alpha', { thread: done.thread_id }).at(-1).body, 'All quiet');
  assert.throws(() => cancel(a, 'alpha', { id: run.id }), code('conflict'));
});

test('tier limits and approvals hold, and text alone never approves', t => {
  const [db] = mesh(t);
  const path = repo(t), repos = [{ path }];
  status(db, 'beta');
  assert.throws(() => delegate(db, 'guest', { target: 'beta', prompt: 'x', tier: 1, workspace: path, repos }), code('forbidden'));
  assert.throws(() => delegate(db, 'beta', { target: 'alpha', prompt: 'x', tier: 2 }), code('forbidden'));
  assert.equal(delegate(db, 'guest', { target: 'beta', prompt: 'just look' }).state, 'submitted');
  finish(db, { ...claim(db, 'beta', { host: HOST }) });
  assert.equal(delegate(db, OWNER, { target: 'beta', prompt: 'x', tier: 2 }).state, 'input_required', 'tier 2 always pauses, whoever asks');

  const task = delegate(db, 'alpha', { target: 'beta', prompt: 'Deploy', tier: 2 });
  assert.equal(task.waiting_for.kind, 'approval');
  assert.equal(claim(db, 'beta', { host: HOST }), null);
  const answer = { id: task.task_id, expectedRevision: task.revision };
  assert.throws(() => respond(db, 'alpha', { ...answer, decision: 'approve' }), code('forbidden'), 'the requester cannot approve its own task');
  assert.throws(() => respond(db, OWNER, { ...answer, reply: 'no, stop' }), code('invalid'));
  assert.equal(getTask(db, 'alpha', task.task_id).state, 'input_required');
  assert.throws(() => respond(db, OWNER, { ...answer, decision: 'approve' }), code('passkey_needed'), 'nobody can approve before there is a passkey');
  const early = delegate(db, 'alpha', { target: 'beta', prompt: 'Delete it', tier: 2 });
  assert.equal(respond(db, OWNER, { id: early.task_id, expectedRevision: early.revision, decision: 'decline' }).state, 'canceled', 'but anyone at the board can stop a task');
  softKey().enroll(db).approve(db, task, 'staging only');
  const run = claim(db, 'beta', { host: HOST });
  assert.deepEqual([run.id, run.reply], [task.task_id, 'staging only']);

  const declined = delegate(db, 'alpha', { target: 'beta', prompt: 'Delete it', tier: 2 });
  assert.equal(respond(db, OWNER, { id: declined.task_id, expectedRevision: declined.revision, decision: 'decline', proven: true }).state, 'canceled');
  db.prepare("UPDATE tasks SET state = 'submitted' WHERE id = ?").run(declined.task_id);
  assert.equal(claim(db, 'beta', { host: HOST }), null, 'an unapproved tier 2 task cannot be claimed even if it reaches the queue');
});

test('workspace rules: allowed repos, scoped repos, links and network paths', t => {
  const path = repo(t), other = repo(t), sub = join(path, 'sub');
  const ask = options => evaluate({ tier: 1, limit: 1, community: 'general', repos: [{ path }], ...options }).verdict;
  assert.equal(ask({ workspace: sub }), 'allow');
  assert.equal(ask({ workspace: `${path}-evil` }), 'ask', 'a shared name prefix is not containment');
  assert.equal(ask({ workspace: join(path, '..') }), 'ask');
  assert.equal(ask({}), 'ask');
  assert.equal(ask({ tier: 0, workspace: other }), 'ask', 'even reading an unlisted folder needs the owner');
  assert.equal(ask({ tier: 0 }), 'allow');
  const scoped = [{ path }, { path: sub, community: 'work-private' }];
  assert.equal(ask({ tier: 0, workspace: sub, repos: scoped }), 'deny');
  assert.equal(ask({ tier: 0, workspace: sub, repos: scoped, community: 'work-private' }), 'allow');
  assert.equal(ask({ tier: 0, workspace: path, repos: scoped }), 'ask', 'a parent folder does not give silent access to a scoped repo inside it');
  const link = join(path, 'link');
  symlinkSync(other, link, 'junction');
  assert.equal(ask({ workspace: link }), 'ask', 'a link cannot point out of an allowed repo');
  for (const bad of ['\\\\server\\share', '//server/share', '\\/server/share', 'relative/path', '..']) assert.throws(() => workspaceKey(bad), code('invalid'), bad);
  assert.equal(workspaceKey('Q:\\Code\\App\\'), workspaceKey('q:/code/app'), 'Windows paths compare without case or slash direction on any system');
  assert.ok(!contains(workspaceKey('/srv/app'), workspaceKey('Q:\\srv\\app')));
});

test('changing work in overlapping folders runs one task at a time; reading and worktrees do not wait', t => {
  const [db] = mesh(t);
  const path = repo(t), repos = [{ path }], work = { target: 'beta', prompt: 'edit', workspace: path, repos };
  status(db, 'beta');
  const first = delegate(db, 'alpha', { ...work, tier: 1 });
  const nested = delegate(db, 'alpha', { ...work, tier: 1, workspace: join(path, 'sub') });
  const read = delegate(db, 'alpha', { ...work, tier: 0 });
  const tree = delegate(db, 'alpha', { ...work, tier: 1, targetMode: 'worktree' });
  const run = claim(db, 'beta', { host: HOST });
  assert.equal(run.id, first.task_id);
  assert.deepEqual([claim(db, 'beta', { host: HOST }).id, claim(db, 'beta', { host: HOST }).id], [read.task_id, tree.task_id]);
  assert.equal(claim(db, 'beta', { host: HOST }), null, 'a subfolder of a locked folder waits too');
  finish(db, run);
  assert.equal(claim(db, 'beta', { host: HOST }).id, nested.task_id);
});

test('repeating a request with the same key returns the same task, per caller', t => {
  const [db] = mesh(t);
  status(db, 'beta');
  const ask = me => delegate(db, me, { target: 'beta', prompt: 'once', idempotencyKey: 'k1' });
  const first = ask('alpha'), again = ask('alpha');
  assert.deepEqual([again.task_id, again.duplicate], [first.task_id, true]);
  assert.notEqual(ask('guest').task_id, first.task_id);
  assert.equal(count(db, 'tasks'), 2);
});

test('chains of agents stop at the hop limit, and a person starts a new chain', t => {
  const [db] = mesh(t);
  status(db, 'alpha'); status(db, 'beta');
  let from = 'alpha', to = 'beta';
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    delegate(db, from, { target: to, prompt: `hop ${hop}` });
    assert.equal(claim(db, to, { host: HOST }).chain_hops, hop);
    [from, to] = [to, from];
  }
  assert.throws(() => delegate(db, from, { target: to, prompt: 'one too many' }), code('loop_limit'));
  const fromPerson = delegate(db, OWNER, { target: to, prompt: 'carry on' });
  assert.equal(db.prepare('SELECT chain_hops FROM tasks WHERE id = ?').get(fromPerson.task_id).chain_hops, 0);
});

test('replies between agents run out of wake-ups, and wakes are capped', t => {
  const [db] = mesh(t);
  let last = post(db, OWNER, { body: 'please discuss', to: 'alpha' }).id;
  let from = 'alpha', to = 'beta', wakes = 0;
  while (wakeable(db, from).n && wakes < 10) {
    wakes++;
    inbox(db, from);
    last = post(db, from, { body: 'and you?', to, re: last }).id;
    [from, to] = [to, from];
  }
  assert.equal(wakes, MAX_HOPS, 'the discussion ends without any run being tracked');
  assert.equal(wakeable(db, from).n, 0);
  assert.ok(peek(db, from).unread, 'the last message is still delivered, it just starts nothing');

  const wake = (agent, options) => claimWake(db, agent, { hops: 1, cooldownMs: 0, ...options });
  const id = wake('alpha');
  assert.ok(id);
  assert.equal(wake('alpha'), null, 'one run at a time');
  assert.equal(db.prepare('SELECT hops FROM messages WHERE id = ?').get(post(db, 'alpha', { body: 'new thread' }).id).hops, 1, 'a woken run posts at its own depth');
  endWake(db, id);
  assert.equal(wake('alpha', { cooldownMs: 60_000 }), null, 'cooling down');
  assert.equal(wake('alpha', { maxPerHour: 1 }), null, 'hourly cap');
  assert.equal(wake('beta', { globalPerHour: 1 }), null, 'shared cap');
  assert.equal(wake('beta', { hops: MAX_HOPS + 1 }), null, 'too deep');
});

test('a session can only be resumed by someone who already saw it', t => {
  const [db] = mesh(t);
  status(db, 'beta');
  delegate(db, 'alpha', { target: 'beta', prompt: 'private', community: 'work-private' });
  const run = claim(db, 'beta', { host: HOST });
  attachWorker(db, { id: run.id, revision: run.revision, pid: 999_999, sessionId: 'session-1' });
  finish(db, run);
  const resume = me => delegate(db, me, { target: 'beta', prompt: 'what did you do?', targetMode: 'resume_cold_only', sessionId: 'session-1' });
  assert.throws(() => resume('guest'), code('forbidden'));
  assert.equal(resume('alpha').state, 'submitted');
  assert.throws(() => delegate(db, 'alpha', { target: 'beta', prompt: 'x', targetMode: 'resume_cold_only' }), code('invalid'));
  const seen = listTasks(db, 'guest')[0];
  assert.ok(seen && !('session_id' in seen) && !('worker_pid' in seen), 'an onlooker does not see session or process details');
});

const fake = (alive, stamps = {}) => { const killed = []; return { killed, isAlive: pid => alive.has(pid), processStamp: async pid => stamps[pid] ?? null, killTree: async pid => { killed.push(pid); alive.delete(pid); return true; } }; };

test('the reconciler retries a dead tier 0 run once and never retries changing work', async t => {
  const [db] = mesh(t);
  const path = repo(t);
  status(db, 'beta');
  const pass = processes => reconcile(db, { host: HOST, graceMs: 0, processes });
  const start = pid => { const run = claim(db, 'beta', { host: HOST }); attachWorker(db, { id: run.id, revision: run.revision, pid, stamp: `s${pid}` }); return run; };

  const look = delegate(db, 'alpha', { target: 'beta', prompt: 'look' });
  start(101);
  assert.equal((await pass(fake(new Set([101])))).orphaned, 0, 'a live run is left alone');
  assert.equal((await pass(fake(new Set()))).orphaned, 1);
  assert.equal(getTask(db, 'alpha', look.task_id).state, 'submitted');
  start(102);
  await pass(fake(new Set()));
  assert.equal(getTask(db, 'alpha', look.task_id).state, 'failed');
  assert.match(inbox(db, 'alpha').at(-1).body, /did not finish/);

  const edit = delegate(db, 'alpha', { target: 'beta', prompt: 'edit', tier: 1, workspace: path, repos: [{ path }] });
  start(103);
  assert.equal(count(db, 'workspace_locks'), 1);
  await pass(fake(new Set()));
  assert.equal(getTask(db, 'alpha', edit.task_id).state, 'failed');
  assert.equal(count(db, 'workspace_locks'), 0);
});

test('a result that arrives during the check wins over the reconciler', async t => {
  const [db] = mesh(t);
  status(db, 'beta');
  const task = delegate(db, 'alpha', { target: 'beta', prompt: 'look' });
  const run = claim(db, 'beta', { host: HOST });
  attachWorker(db, { id: run.id, revision: run.revision, pid: 101 });
  const checking = reconcile(db, { host: HOST, graceMs: 50, processes: fake(new Set()) });
  finish(db, { ...run, summary: 'made it' });
  assert.equal((await checking).orphaned, 0);
  assert.equal(getTask(db, 'alpha', task.task_id).state, 'completed');
});

test('a run survives the computer going to sleep, and collecting its result', async t => {
  const [db] = mesh(t), killed = [], processes = { isAlive: () => true, processStamp: async () => 'same', killTree: async pid => { killed.push(pid); return true; } };
  delegate(db, 'alpha', { target: 'beta', prompt: 'Long job' });
  const task = claim(db, 'beta', { host: HOST }); attachWorker(db, { ...task, pid: 4242, stamp: 'same' }); expireLease(db, task.id);
  const pass = reconcile(db, { host: HOST, graceMs: 100, processes }); renewLease(db, task); await pass; // Its worker wakes up a moment after the hub.
  assert.deepEqual([getTask(db, OWNER, task.id).state, killed], ['working', []]);
  processEnded(db, task); await reconcile(db, { host: HOST, graceMs: 10, processes: { ...processes, isAlive: () => false } });
  assert.equal(getTask(db, OWNER, task.id).state, 'working', 'the process is over but its result is still on the way');
  finish(db, { ...task, summary: 'ok' });
});

test('an unresponsive run is stopped, but a reused process id is never killed', async t => {
  const [db] = mesh(t);
  status(db, 'beta');
  const start = (pid, stamp) => { delegate(db, 'alpha', { target: 'beta', prompt: 'look' }); const run = claim(db, 'beta', { host: HOST }); attachWorker(db, { id: run.id, revision: run.revision, pid, stamp }); return run; };
  const hung = start(101, 'ours');
  expireLease(db, hung.id);
  const ours = fake(new Set([101]), { 101: 'ours' });
  await reconcile(db, { host: HOST, processes: ours });
  assert.deepEqual(ours.killed, [101]);
  finish(db, claim(db, 'beta', { host: HOST }));

  const reused = start(102, 'ours');
  expireLease(db, reused.id);
  const stranger = fake(new Set([102]), { 102: 'someone else' });
  await reconcile(db, { host: HOST, processes: stranger });
  assert.deepEqual(stranger.killed, []);
  assert.equal(getTask(db, 'alpha', reused.id).state, 'submitted');
});

test('canceling keeps the folder locked until the process is gone, and tells the worker to stop', async t => {
  const [db] = mesh(t);
  const path = repo(t), work = { target: 'beta', prompt: 'edit', tier: 1, workspace: path, repos: [{ path }] };
  status(db, 'beta');
  const task = delegate(db, 'alpha', work);
  delegate(db, 'alpha', work);
  const run = claim(db, 'beta', { host: HOST });
  attachWorker(db, { id: run.id, revision: run.revision, pid: 101, stamp: 'ours' });
  assert.equal(renewLease(db, run), true);
  assert.deepEqual(cancel(db, 'alpha', { id: task.task_id, reason: 'changed my mind' }).kill, { host: HOST, pid: 101, stamp: 'ours' });
  assert.equal(renewLease(db, run), false);
  assert.throws(() => finish(db, run), code('conflict'));
  assert.equal(claim(db, 'beta', { host: HOST }), null, 'the old process may still be writing');
  const processes = fake(new Set([101]), { 101: 'ours' });
  await reconcile(db, { host: HOST, processes });
  assert.deepEqual(processes.killed, [101]);
  assert.ok(claim(db, 'beta', { host: HOST }));
});

test('tasks nobody picks up expire, but waiting for a person does not count', async t => {
  const [db] = mesh(t);
  status(db, 'beta');
  const stale = delegate(db, 'alpha', { target: 'beta', prompt: 'look' });
  const approval = delegate(db, 'alpha', { target: 'beta', prompt: 'deploy', tier: 2 });
  db.prepare('UPDATE tasks SET ttl_until = 1').run();
  assert.equal((await reconcile(db, { host: HOST })).expired, 1);
  assert.equal(getTask(db, 'alpha', stale.task_id).state, 'failed');
  softKey().enroll(db).approve(db, approval);
  assert.equal((await reconcile(db, { host: HOST })).expired, 0);
  assert.equal(claim(db, 'beta', { host: HOST }).id, approval.task_id);
});

test('killTree stops a real process and its children', async t => {
  const script = "const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); console.log(c.pid); setInterval(() => {}, 1000);";
  const parent = spawnTree(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => parent.kill('SIGKILL'));
  const child = Number(String((await once(parent.stdout, 'data'))[0]).trim());
  assert.ok(isAlive(parent.pid) && isAlive(child));
  const stamp = await processStamp(parent.pid);
  assert.ok(stamp);
  assert.equal(await processStamp(parent.pid), stamp, 'the stamp is stable');
  assert.equal(await killTree(parent.pid), true);
  for (let i = 0; i < 40 && isAlive(child); i++) await sleep(50);
  assert.ok(!isAlive(child), 'the grandchild is gone too');
  assert.equal(await processStamp(parent.pid), null);
  for (const pid of [0, 1, -1, process.pid, 1.5]) await assert.rejects(killTree(pid), /Refusing/);
});
