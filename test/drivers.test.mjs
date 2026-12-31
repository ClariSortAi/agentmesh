import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { applyConfig, parseConfig } from '../src/core/config.mjs';
import { sendAsk } from '../src/core/ask.mjs';
import { openDb } from '../src/core/db.mjs';
import { history, inbox, markMail, nextMail, post } from '../src/core/forum.mjs';
import { findCommand, isAlive } from '../src/core/process.mjs';
import { messageRoute } from '../src/core/routing.mjs';
import { OWNER, SYSTEM } from '../src/core/scopes.mjs';
import { cancel, delegate, getTask, respond } from '../src/core/tasks.mjs';
import { parseDriver } from '../src/drivers/generic-cli.mjs';
import { codexReplyAvailable } from '../src/drivers/codex.mjs';
import { readAnswer } from '../src/drivers/interface.mjs';
import { loadDrivers, startWorker } from '../src/drivers/worker.mjs';
import { listening, serveHub } from '../src/protocols/http.mjs';
import { meshServer } from '../src/protocols/mcp.mjs';
import { softKey } from './helpers/passkey.mjs';

// These must never reach an agent. Set once, because the tests run side by side.
process.env.CLAUDE_CODE_MESSAGING_TOKEN = 'private'; process.env.AGENTMESH_TOKEN = 'private';

// One stand-in for every command-line agent. It records how it was started, then does what the request says.
const FAKE = `
import { randomUUID } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2), harness = args.shift();
if (args.includes('--version')) { console.log(harness === 'codex-ready' ? 'codex-cli 0.165.0' : harness + ' 1.2.3'); process.exit(0); }
if (args.includes('--help')) { console.log('--restricted --strict-mcp-config --tools --permission-mode --disable-slash-commands --no-session-persistence'); process.exit(0); }
if (args[0] === 'login') { console.error('Logged in using ChatGPT'); process.exit(0); }
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: harness !== 'signed-out' })); process.exit(0); }
let input = ''; for await (const chunk of process.stdin) input += chunk;
const all = input + ' ' + args.join(' ');
appendFileSync(new URL('./runs.jsonl', import.meta.url), JSON.stringify({ harness, args, input, cwd: process.cwd(), pid: process.pid, env: Object.keys(process.env) }) + '\\n');
if (all.includes('WRITE_FILE')) writeFileSync('made.txt', 'hello');
if (all.includes('HANG')) await new Promise(() => setInterval(() => {}, 1000));
const text = all.includes('id="') && /<answer/.test(all) ? 'Resumed and done' : all.includes('ASK_ME') ? 'Looked around.\\nNEEDS_INPUT: Which one?' : all.includes('STAY_QUIET') ? 'NO_REPLY' : 'All done';
const session = args[args.indexOf('--session-id') + 1] || 'x', resumed = args[args.indexOf('--resume') + 1];
if (all.includes('CRASH')) { console.error('secret local detail'); process.exit(3); }
if (harness === 'claude') { console.log('{"type":"system"}'); console.log(JSON.stringify({ type: 'result', is_error: false, result: text, session_id: args.includes('--resume') ? resumed : session })); }
else if (harness === 'codex' || harness === 'codex-ready') { console.log(JSON.stringify({ type: 'thread.started', thread_id: randomUUID() })); console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } })); console.log(JSON.stringify({ type: 'turn.completed' })); }
else if (harness === 'json') console.log(JSON.stringify({ answer: { parts: [{ text }] }, sid: randomUUID() }));
else console.log(text);
`;

/** A hub with a running worker. \`agents\` is the agents part of mesh.yaml, with \`fake\` naming the stand-in to use. */
function mesh(t, agents, { yaml = {}, drivers = {}, tokens, start = true, options = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'mesh-')), fake = join(home, 'fake.mjs'), log = join(home, 'runs.jsonl'), repo = join(home, 'repo'), repo2 = join(home, 'open-repo');
  for (const folder of ['drivers', 'claude/sessions', 'repo', 'open-repo']) mkdirSync(join(home, folder), { recursive: true });
  writeFileSync(fake, FAKE); writeFileSync(log, '');
  for (const [name, text] of Object.entries(drivers)) writeFileSync(join(home, 'drivers', `${name}.yaml`), text.replaceAll('NODE', JSON.stringify(process.execPath)).replaceAll('FAKE', JSON.stringify(fake)));
  const config = parseConfig(JSON.stringify({ communities: [{ name: 'work-private', restricted: true, members: ['alpha', 'cl'] }], repos: [{ path: repo2 }], ...yaml,
    agents: { alpha: { tier: 2 }, guest: {}, ...Object.fromEntries(Object.entries(agents).map(([name, { fake: harness, ...rest }]) => [name, { ...rest, ...(harness && { command: [process.execPath, fake, harness] }) }])) } }));
  const db = openDb(join(home, 'mesh.db'));
  applyConfig(db, config);
  const loaded = loadDrivers(config, { home, tokens, isRestricted: name => name === 'work-private', configDir: join(home, 'claude') });
  let worker = null;
  const begin = () => { worker = startWorker(db, loaded, { host: 'test-host', pollMs: 40, ...options }); };
  if (start) begin();
  t.after(async () => {
    await worker?.stop(); db.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const runs = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const ask = (target, prompt, more = {}, me = 'alpha') => delegate(db, me, { target, prompt, repos: config.repos, ...more });
  return { db, home, repo, repo2, runs, ask, begin, loaded, config, state: id => getTask(db, OWNER, id) };
}
async function until(check, what, ms = 15_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) { const found = await check(); if (found) return found; }
  assert.fail(`timed out waiting for ${what}`);
}
const reached = (m, task, state) => until(() => { const now = m.state(task.task_id); if (now.state !== state && ['completed', 'failed', 'canceled'].includes(now.state)) assert.fail(`${now.state}: ${now.summary}`); return now.state === state && now; }, `${state} (now ${m.state(task.task_id).state}: ${m.state(task.task_id).summary})`);
const has = (args, ...wanted) => wanted.every((w, i) => args[args.indexOf(wanted[0]) + i] === w);

describe('drivers and the worker', { concurrency: 5 }, () => {

test('Claude Code runs with the limits of each tier, and its answer becomes the result', async t => {
  const m = mesh(t, { cl: { driver: 'claude-code', fake: 'claude', tier: 1, model: 'small', allow: ['Bash(npm test *)'], skills: ['review'] } });
  const read = m.ask('cl', 'Look at "this" & that'), done = await reached(m, read, 'completed');
  assert.equal(done.summary, 'All done');
  const edit = m.ask('cl', 'Fix it', { tier: 1, workspace: m.repo2 }); await reached(m, edit, 'completed');
  const ship = m.ask('cl', 'Ship it', { tier: 2, workspace: m.repo2 });
  await sleep(200); assert.equal(m.runs().length, 2, 'tier 2 waits for the owner');
  softKey().enroll(m.db).approve(m.db, m.state(ship.task_id), 'Only to staging'); await reached(m, ship, 'completed');

  const [first, second, third] = m.runs();
  assert.ok(has(first.args, '--permission-mode', 'dontAsk') && has(first.args, '--tools', 'Read,Grep,Glob') && first.args.includes('--restricted') && first.args.includes('--strict-mcp-config') && has(first.args, '--model', 'small'));
  assert.ok(!first.args.some(a => a.includes('Bash') || a.includes('Look at')), 'the prompt never becomes an argument');
  assert.ok(first.input.includes('Look at "this" & that') && first.input.includes('the agent "alpha"') && first.input.includes('Tier 0'));
  assert.ok(first.cwd.toLowerCase().endsWith(join('work', 'cl')), 'without a workspace it gets an empty folder of its own');
  assert.deepEqual(first.env.filter(key => /^(AGENTMESH_|CLAUDE_CODE_MESSAGING)/i.test(key)), ['AGENTMESH_SELF'], 'its own name reaches the agent, and no tokens do');
  assert.ok(has(second.args, '--permission-mode', 'acceptEdits') && has(second.args, '--tools', 'Read,Grep,Glob,Edit,Write,Bash') && has(second.args, '--allowedTools', 'Bash(npm test *)') && second.args.includes('--restricted'));
  assert.equal(second.cwd, realpathSync.native(m.repo2), 'the folder keeps its real spelling');
  assert.ok(!third.args.includes('--restricted') && third.input.includes('Only to staging'));
  const card = m.db.prepare("SELECT * FROM agent_cards WHERE name = 'cl'").get();
  assert.deepEqual([card.health, card.harness, card.host, card.skills_json, card.max_action_tier], ['ok', 'claude-code', 'test-host', '["review"]', 1]);
});

test('a question pauses the task, and the answer continues the same session', async t => {
  const m = mesh(t, { cl: { driver: 'claude-code', fake: 'claude' }, cx: { driver: 'codex', fake: 'codex' } });
  for (const [name, flag] of [['cl', '--resume'], ['cx', 'resume']]) {
    const task = m.ask(name, 'ASK_ME'), paused = await reached(m, task, 'input_required');
    assert.deepEqual(paused.waiting_for, { kind: 'question', prompt: 'Looked around.\n\nWhich one?' });
    assert.ok(paused.session_id);
    respond(m.db, 'alpha', { id: task.task_id, expectedRevision: paused.revision, reply: 'The second' });
    assert.equal((await reached(m, task, 'completed')).summary, 'Resumed and done');
    const last = m.runs().at(-1);
    assert.ok(last.args.includes(flag) && last.args.includes(paused.session_id) && last.input.includes('The second'));
  }
  const codexRun = m.runs().find(r => r.harness === 'codex');
  assert.ok(codexRun.args.includes('sandbox_mode="read-only"') && codexRun.args.includes('--ignore-user-config') && codexRun.args.includes('windows.sandbox="unelevated"') === (process.platform === 'win32') && codexRun.args.at(-1) === '-');
  assert.deepEqual(readAnswer('NEEDS_INPUT: a?'), { question: 'a?' });
  assert.deepEqual(readAnswer('I never print NEEDS_INPUT: here'), { summary: 'I never print NEEDS_INPUT: here' });
});

test('a session that is open somewhere is never continued', async t => {
  const m = mesh(t, { cl: { driver: 'claude-code', fake: 'claude' } }), session = randomUUID(), records = join(m.home, 'claude', 'sessions'), record = join(records, `${process.pid}.json`);
  writeFileSync(record, JSON.stringify({ pid: process.pid, sessionId: session }));
  const task = delegate(m.db, OWNER, { target: 'cl', prompt: 'Carry on', targetMode: 'resume_cold_only', sessionId: session }), retry = async () => {
    const paused = await reached(m, task, 'input_required');
    respond(m.db, OWNER, { id: task.task_id, expectedRevision: paused.revision, reply: 'Try now' });
    return paused;
  };
  assert.match((await retry()).waiting_for.prompt, /session_open_interactive/);
  writeFileSync(record, '{"pid":1,"sessionId":"half-writ');
  await until(() => m.state(task.task_id).waiting_for?.prompt.includes('could not be identified'), 'an unreadable record to count as open');
  rmSync(record); writeFileSync(join(records, '999999999.json'), JSON.stringify({ sessionId: session })); // Left behind by a process that is gone.
  assert.equal(m.runs().length, 0);
  await retry(); await reached(m, task, 'completed');
  assert.ok(has(m.runs()[0].args, '--resume', session) && m.runs()[0].input.includes('Carry on') && !m.runs()[0].input.includes('Try now'), 'the original request is still what runs');

  const shared = randomUUID(), holder = delegate(m.db, OWNER, { target: 'cl', prompt: 'HANG', targetMode: 'resume_cold_only', sessionId: shared });
  await until(() => m.runs().length === 2, 'the holder to start');
  await assert.rejects(m.loaded.cl.driver.start({ id: 'other', target: 'cl', requester: OWNER, target_mode: 'resume_cold_only', session_id: shared, action_tier: 0, input_prompt: 'x' }), /open in another window/);
  await assert.rejects(m.loaded.cl.driver.start({ id: 'other', target: 'cl', requester: OWNER, target_mode: 'resume_cold_only', session_id: '--dangerous', action_tier: 0, input_prompt: 'x' }), /not a usable session id/);
  cancel(m.db, OWNER, { id: holder.task_id });
});

test('canceling and running out of time stop the process, and a crash keeps its details private', async t => {
  const m = mesh(t, { cl: { driver: 'claude-code', fake: 'claude' } });
  const task = m.ask('cl', 'HANG'); await until(() => m.runs().length === 1 && m.state(task.task_id).worker_pid, 'the run to be recorded');
  const { pid } = m.runs()[0]; assert.ok(isAlive(pid));
  cancel(m.db, 'alpha', { id: task.task_id });
  await until(() => !isAlive(pid), 'the process to stop', 7000); await until(() => m.state(task.task_id).worker_pid === null, 'the task to be cleaned up');
  const crash = m.ask('cl', 'CRASH'), failed = await until(() => { const now = m.state(crash.task_id); return now.state === 'failed' && now; }, 'the crash');
  assert.match(failed.summary, /exit code 3/); assert.ok(!failed.summary.includes('secret local detail'));
  m.loaded.cl.settings.minutes = 0.002;
  const slow = m.ask('cl', 'HANG'), late = await until(() => { const now = m.state(slow.task_id); return now.state === 'failed' && now; }, 'the time limit', 7000);
  assert.match(late.summary, /took longer/); assert.ok(!isAlive(m.runs().at(-1).pid));
});

test('a canceled task frees its folder only once its process is confirmed gone', async t => {
  for (const killed of [true, false]) {
    const m = mesh(t, { stub: { tier: 1 } }, { start: false });
    let end;
    const driver = { harness: 'stub', confined: true, health: async () => ({ ok: true }), start: async () => ({ pid: null, done: new Promise(done => { end = done; }) }), cancel: async () => { end({ ok: false, summary: 'ended' }); await sleep(150); return { killed }; } };
    const worker = startWorker(m.db, { stub: { driver, settings: { minutes: 5, skills: [] } } }, { host: 'test-host', pollMs: 20 }), locks = () => m.db.prepare('SELECT count(*) AS n FROM workspace_locks').get().n;
    const task = m.ask('stub', 'Edit', { tier: 1, workspace: m.repo2 }); await until(() => end, 'the start');
    assert.equal(locks(), 1); cancel(m.db, 'alpha', { id: task.task_id });
    await sleep(100); assert.equal(locks(), 1, 'still being stopped');
    await worker.stop(); assert.equal(locks(), killed ? 0 : 1);
  }
});

test('worktree tasks leave the folder alone and return a diff', async t => {
  const m = mesh(t, { cl: { driver: 'claude-code', fake: 'claude', tier: 1 } }), git = (...args) => execFileSync('git', ['-C', m.repo2, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { encoding: 'utf8' });
  git('init', '-q'); writeFileSync(join(m.repo2, 'a.txt'), 'a'); git('add', '.'); git('commit', '-qm', 'first');
  const changed = await reached(m, m.ask('cl', 'WRITE_FILE', { tier: 1, workspace: m.repo2, targetMode: 'worktree' }), 'completed');
  assert.match(changed.artifacts[0].text, /\+hello/); assert.match(changed.summary, /branch agentmesh\/[0-9a-f]{8}, not merged/);
  assert.ok(!changed.summary.includes(m.home), 'local paths stay out of the thread');
  assert.ok(!existsSync(join(m.repo2, 'made.txt')));
  const same = await reached(m, m.ask('cl', 'Only look', { tier: 1, workspace: m.repo2, targetMode: 'worktree' }), 'completed');
  assert.equal(same.artifacts, null);
  assert.equal(git('worktree', 'list').trim().split('\n').length, 2, 'the unchanged worktree is gone');
  const plain = m.ask('cl', 'Only look', { tier: 1, workspace: m.repo2, targetMode: 'worktree' }); rmSync(join(m.repo2, '.git'), { recursive: true, force: true, maxRetries: 5 });
  await until(() => ['failed', 'completed'].includes(m.state(plain.task_id).state), 'the run without git');
});

test('an agent that can read the whole machine needs approval for a request from a tier 0 agent', async t => {
  const m = mesh(t, { cx: { driver: 'codex', fake: 'codex', wake: true }, cl: { driver: 'claude-code', fake: 'claude' } });
  const asked = m.ask('cx', 'Read some file', {}, 'guest'), waiting = await reached(m, asked, 'input_required');
  assert.equal(waiting.waiting_for.kind, 'approval'); assert.equal(m.runs().length, 0);
  assert.throws(() => respond(m.db, 'guest', { id: asked.task_id, expectedRevision: waiting.revision, reply: 'yes', decision: 'approve' }), /Only the owner/);
  softKey().enroll(m.db).approve(m.db, waiting);
  await reached(m, asked, 'completed'); assert.equal(m.runs().length, 1, 'approved once, then it runs');
  await reached(m, m.ask('cx', 'From someone trusted'), 'completed');
  await reached(m, m.ask('cl', 'A confined agent just runs', {}, 'guest'), 'completed');
  const before = m.runs().length;
  post(m.db, 'guest', { to: 'cx', title: 'Hi', body: 'What is in that file?' }); await sleep(400);
  assert.equal(m.runs().length, before, 'mail from a tier 0 agent does not start it either');
  assert.equal(m.db.prepare('SELECT count(*) AS n FROM wakes').get().n, 0, 'nor reserve a run');
});

test('mail starts an agent only if it opted in, once per message, with that thread only', async t => {
  const m = mesh(t, { cl: { driver: 'claude-code', fake: 'claude', wake: true }, quiet: { driver: 'claude-code', fake: 'claude' } }, { start: false });
  post(m.db, 'alpha', { title: 'Elsewhere', body: 'PRIVATE-ELSEWHERE', community: 'work-private' });
  const root = post(m.db, 'alpha', { title: 'Topic', body: 'Background' }), mail = post(m.db, OWNER, { re: root.id, to: 'cl', body: 'What do you think?' });
  post(m.db, OWNER, { re: root.id, to: 'quiet', body: 'And you?' });
  m.begin();
  const answer = await until(() => history(m.db, OWNER, { thread: root.id }).find(x => x.from === 'cl'), 'the reply');
  assert.deepEqual([answer.re, answer.body], [mail.id, 'All done']);
  await sleep(300);
  assert.equal(m.runs().length, 1);
  assert.ok(m.runs()[0].input.includes('Background') && m.runs()[0].input.includes('What do you think?') && !m.runs()[0].input.includes('PRIVATE-ELSEWHERE'));
  assert.ok(m.runs()[0].args.includes('--restricted'), 'mail runs at tier 0');
  assert.deepEqual({ ...m.db.prepare('SELECT count(*) AS runs, count(ended) AS ended FROM wakes').get() }, { runs: 1, ended: 1 });
  assert.equal(nextMail(m.db, 'cl'), undefined, 'the message is handled');
  assert.ok(inbox(m.db, 'cl').some(x => x.id === mail.id), 'an open session still sees the message');
  post(m.db, OWNER, { to: 'cl', body: 'STAY_QUIET' }); const last = nextMail(m.db, 'cl'); assert.ok(last); markMail(m.db, 'cl', last.id); assert.equal(nextMail(m.db, 'cl'), undefined);
});

test('reply-only workers answer across harnesses in fresh folders and leave tasks queued', async t => {
  const reply = { wake: true, repliesOnly: true, wakeSince: Date.now() };
  const m = mesh(t, { cl: { driver: 'claude-code', fake: 'claude', ...reply }, cx: { driver: 'codex', fake: 'codex-ready', ...reply } });
  const task = m.ask('cx', 'This job requires separate permission');
  const routes = () => ['cl', 'cx'].map(to => messageRoute(m.db, 'guest', to).state);
  await until(() => routes().every(state => state === 'automatic'), 'healthy reply workers');
  const questions = [['cl', 'cx'], ['cx', 'cl']].map(([me, to]) => sendAsk(m.db, { me }, { to, body: 'Review this' }));
  inbox(m.db, 'cx');
  inbox(m.db, 'cl');
  await until(() => m.db.prepare('SELECT count(*) AS n FROM wakes WHERE ended IS NOT NULL').get().n === 2, 'both final replies');
  assert.equal(m.state(task.task_id).state, 'submitted');
  for (const { id } of questions) {
    const [request, answer] = history(m.db, OWNER, { thread: id });
    assert.deepEqual([answer.re, answer.from, answer.to], [id, request.to, request.from]);
    assert.equal(nextMail(m.db, request.from), undefined);
  }
  const runs = m.runs();
  assert.equal(runs.length, 2);
  for (const run of runs) {
    assert.ok(!existsSync(run.cwd), 'each isolated folder is removed');
    assert.ok(!run.env.some(key => /^(AGENTMESH_TOKEN|CODEX_(THREAD_ID|APP_TOOLS_PIPE_PATH|MCP_PARENT_BINDING))$/.test(key)));
  }
  const codex = runs.find(r => r.harness === 'codex-ready').args;
  for (const arg of ['--ephemeral', '--strict-config', '--ignore-user-config', '--ignore-rules',
    'permissions.agentmesh.filesystem={":workspace_roots"="read"}', 'permissions.agentmesh.network.enabled=false',
    'approval_policy="never"', 'web_search="disabled"', 'skills.include_instructions=false']) assert.ok(codex.includes(arg), arg);
  assert.ok(!codex.some(arg => /sandbox_mode|--sandbox/.test(arg)), 'legacy sandbox options would supersede the narrow profile');
  for (const name of ['shell_tool', 'view_image', 'apps', 'plugins', 'hooks', 'memories', 'unified_exec'])
    assert.equal(codex[codex.indexOf(name) - 1], '--disable');
  const claude = runs.find(r => r.harness === 'claude').args;
  assert.ok(has(claude, '--tools', '') && has(claude, '--permission-mode', 'dontAsk'));
  for (const arg of ['--restricted', '--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands']) assert.ok(claude.includes(arg), arg);
  assert.equal(m.db.prepare("SELECT confined FROM work_workers WHERE agent='cx'").get().confined, 0, 'file-capable task runs retain their original policy');
});

test('old, signed-out and task-only clients never advertise automatic replies', async t => {
  assert.equal(await codexReplyAvailable(['codex'], 'codex-cli 0.164.0'), false);
  assert.equal(await codexReplyAvailable(['codex', '--config', 'x=y'], 'codex-cli 0.169.0'), false);
  const m = mesh(t, { old: { driver: 'codex', fake: 'codex', wake: true },
    out: { driver: 'claude-code', fake: 'signed-out', wake: true }, tasks: { driver: 'claude-code', fake: 'claude', wake: false } });
  await until(() => m.db.prepare("SELECT count(*) AS n FROM agent_cards WHERE health IN ('ok','error')").get().n === 3, 'all client health checks');
  for (const to of ['old', 'out', 'tasks']) {
    assert.ok(['blocked', 'mailbox'].includes(messageRoute(m.db, 'guest', to).state));
    post(m.db, 'guest', { to, body: 'Do not launch' });
  }
  assert.equal(m.db.prepare("SELECT health FROM agent_cards WHERE name='out'").get().health, 'error');
  assert.equal(m.db.prepare("SELECT 1 FROM work_workers WHERE agent='tasks'").get(), undefined);
  await sleep(120);
  assert.equal(m.runs().length, 0);
});

test('a silent result or a crashed CLI never fabricates an answer', async t => {
  const m = mesh(t, { cl: { driver: 'claude-code', fake: 'claude', wake: true }, cx: { driver: 'codex', fake: 'codex-ready', wake: true } });
  await until(() => ['cl', 'cx'].every(to => messageRoute(m.db, 'guest', to).state === 'automatic'), 'available workers');
  sendAsk(m.db, { me: 'guest' }, { to: 'cl', body: 'STAY_QUIET' });
  sendAsk(m.db, { me: 'guest' }, { to: 'cx', body: 'CRASH' });
  await until(() => m.db.prepare('SELECT count(*) AS n FROM direct_asks WHERE failed_at IS NOT NULL').get().n === 2, 'recorded failures');
  assert.equal(history(m.db, OWNER).length, 2);
  assert.equal(m.db.prepare('SELECT count(*) AS n FROM wakes WHERE ended IS NOT NULL').get().n, 2);
});

test('a live task goes to the open session and takes its reply as the result', async t => {
  const m = mesh(t, { cl: { driver: 'claude-code', fake: 'claude', wake: true } });
  const server = meshServer({ db: m.db, channel: true, pollMs: 40 }, 'cl'), client = new Client({ name: 'session', version: '1' }), [a, b] = InMemoryTransport.createLinkedPair(), pushed = [];
  client.fallbackNotificationHandler = async n => { pushed.push(n); };
  await Promise.all([server.connect(a), client.connect(b)]); t.after(() => client.close());
  const task = m.ask('cl', 'Tell me what you are doing', { targetMode: 'live_only' }), request = await until(() => history(m.db, OWNER, { thread: task.thread_id }).find(x => x.from === SYSTEM && x.to === 'cl'), 'the request');
  assert.equal(nextMail(m.db, 'cl'), undefined, 'the request cannot start a separate run');
  await until(() => pushed.length, 'the push'); assert.equal(pushed[0].method, 'notifications/claude/channel');
  assert.ok(!JSON.stringify(pushed).includes('Tell me what'), 'a push carries no message text');
  const other = m.ask('cl', 'Meanwhile'); await reached(m, other, 'completed');
  await client.callTool({ name: 'forum_send', arguments: { re: request.id, body: 'Working on the parser' } });
  assert.equal((await reached(m, task, 'completed')).summary, 'Working on the parser');
  assert.equal(m.runs().length, 1, 'only the other task started a process');
});

test('any command-line agent works from a YAML file', async t => {
  const m = mesh(t, { js: { driver: 'json-agent', tier: 2 }, plain: { driver: 'plain-agent', tier: 1 } }, { drivers: {
    'json-agent': 'command: [NODE, FAKE, json]\ntiers: { 0: [--safe], 1: [--edit, "{workspace}"] }\nresume: [--session, "{session_id}"]\nresult: answer.parts.0.text\nsession: sid\nconfined: true\n',
    'plain-agent': 'command: [NODE, FAKE, plain, --ask, "{prompt}"]\ntiers: { 0: [] }\nfail_on: "all done"\nconfined: true\n' } });
  const task = m.ask('js', 'ASK_ME'), paused = await reached(m, task, 'input_required'); assert.match(paused.session_id, /^[0-9a-f-]{36}$/);
  respond(m.db, 'alpha', { id: task.task_id, expectedRevision: paused.revision, reply: 'It' }); assert.equal((await reached(m, task, 'completed')).summary, 'Resumed and done');
  assert.ok(has(m.runs()[1].args, '--session', paused.session_id, '--safe'));
  await reached(m, m.ask('js', 'Edit', { tier: 1, workspace: m.repo2 }), 'completed'); assert.ok(m.runs()[2].args.some(a => a.toLowerCase() === realpathSync.native(m.repo2).toLowerCase()));
  const refused = m.ask('plain', 'Edit', { tier: 1, workspace: m.repo2 }); await until(() => m.state(refused.task_id).state === 'failed', 'the refusal');
  assert.match(m.state(refused.task_id).summary, /does not allow tier 1/);
  const tricky = m.ask('plain', 'say "hi" & del * ; $(x) {session_id}'); await until(() => m.state(tricky.task_id).state === 'failed', 'fail_on');
  const run = m.runs().at(-1); assert.ok(run.args[1].includes('say "hi" & del * ; $(x) {session_id}'), 'the prompt arrives unchanged, with no shell in between'); assert.equal(run.input, '');
  assert.throws(() => parseDriver('command: [x]\ntiers: {}\nsheell: true', 'x.yaml'), /sheell/);
  assert.throws(() => loadDrivers(parseConfig('agents: { a: { driver: nope } }'), { home: m.home }), /no driver "nope"/);
  assert.throws(() => parseConfig('agents: { a: { driver: remote-a2a, peer: nowhere } }'), /peers/);
});

test('tasks can run on another hub, without leaking restricted ones', async t => {
  const far = mesh(t, { helper: { driver: 'claude-code', fake: 'claude' } }), token = 'p'.repeat(40);
  applyConfig(far.db, parseConfig(JSON.stringify({ agents: { helper: { driver: 'claude-code' }, 'near-hub': {} } })));
  const server = serveHub({ db: far.db, host: 'test-host' }, { tokens: { 'near-hub': token }, port: 0 }); await listening(server);
  t.after(() => { server.close(); server.closeAllConnections(); });
  const near = mesh(t, { away: { driver: 'remote-a2a', peer: 'office', remote_agent: 'helper' } }, { yaml: { peers: { office: { url: `http://127.0.0.1:${server.address().port}` } }, communities: [{ name: 'work-private', restricted: true, members: ['alpha', 'away'] }] }, tokens: { office: token } });
  const task = near.ask('away', 'ASK_ME'), paused = await reached(near, task, 'input_required'); assert.match(paused.waiting_for.prompt, /Which one\?/);
  respond(near.db, 'alpha', { id: task.task_id, expectedRevision: paused.revision, reply: 'That one' });
  assert.equal((await reached(near, task, 'completed')).summary, 'Resumed and done');
  const secret = near.ask('away', 'Private thing', { community: 'work-private' }); await until(() => near.state(secret.task_id).state === 'failed', 'the refusal');
  assert.match(near.state(secret.task_id).summary, /remote_community/); assert.ok(!history(far.db, OWNER, {}).some(x => x.body.includes('Private thing')));
  const slow = near.ask('away', 'HANG'), there = await until(() => far.db.prepare("SELECT * FROM tasks WHERE input_prompt = 'HANG' AND worker_pid IS NOT NULL").get(), 'the far run');
  cancel(near.db, 'alpha', { id: slow.task_id });
  await until(() => far.state(there.id).state === 'canceled', 'the far cancel', 7000);
  await until(() => !isAlive(there.worker_pid), 'the far process to stop', 7000);
  // Process exit can precede the tasks/cancel response. Keep both hubs open
  // until the near worker confirms cancellation and releases its lease.
  await until(() => near.db.prepare('SELECT lease_until FROM tasks WHERE id = ?').get(slow.task_id).lease_until === null, 'the near worker to confirm the far cancel');
  assert.equal(far.state(there.id).worker_pid, null);
  assert.throws(() => loadDrivers(parseConfig('agents: { a: { driver: remote-a2a, peer: p } }\npeers: { p: { url: "http://example.com" } }'), { home: near.home, tokens: { p: token } }), /https/);
});

test('npm commands on Windows start without a shell', { skip: process.platform !== 'win32' }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'tool.cmd'), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\tool\\cli.js" %*\r\n'); writeFileSync(join(dir, 'odd.cmd'), 'echo %*');
  assert.deepEqual(findCommand('tool', { path: dir }), [process.execPath, join(dir, 'node_modules\\tool\\cli.js')]);
  writeFileSync(join(dir, 'native.cmd'), '@ECHO off\r\nGOTO start\r\n:start\r\n"%dp0%\\node_modules\\native\\bin\\native.exe"   %*\r\n');
  assert.deepEqual(findCommand('native', { path: dir }), [join(dir, 'node_modules\\native\\bin\\native.exe')], 'a package that brings its own program');
  assert.throws(() => findCommand('odd', { path: dir }), /batch file/); assert.throws(() => findCommand('missing', { path: dir }), /Cannot find/);
  assert.equal(readdirSync(dir).length, 3);
});
});
