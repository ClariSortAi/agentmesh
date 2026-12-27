// The collectors for Codex, Claude Code, Hermes and Grok Bot, and what each community gets to see of them.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as zlib from 'node:zlib';
import { agentBrief } from '../src/core/brief.mjs';
import { openDb } from '../src/core/db.mjs';
import { history, inbox, post } from '../src/core/forum.mjs';
import { OWNER, defineCommunity, grantTier } from '../src/core/scopes.mjs';
import { listSessions } from '../src/core/sessions.mjs';
import { startFolderDrop } from '../src/edges/folder-drop.mjs';
import { runCheck } from '../src/sensors/builtins.mjs';
import { projectName, redactor, repositoryOf, samePath } from '../src/sensors/collectors/shared.mjs';
import { alertsOf, observe, parseSensor, record, startSensors } from '../src/sensors/runner.mjs';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const tempDir = (t, ends = []) => { const dir = mkdtempSync(join(tmpdir(), 'mesh-')); t.after(async () => { for (const end of ends) await end(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }); return dir; };
const put = (file, data, age = 0) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, data); const at = new Date(Date.now() - age); utimesSync(file, at, at); return file; };
const lines = (...entries) => `${entries.map(e => JSON.stringify(e)).join('\n')}\n`;
const run = (check, community = 'activity') => runCheck(parseSensor('x', JSON.stringify({ check })).check, undefined, { community });
const routed = (result, community) => result.routes.find(r => r.community === community);
const shared = result => JSON.stringify(result, (key, value) => key === 'private_title' ? undefined : value); // Without what only the owner sees.
const until = async done => { for (let i = 0; i < 200; i++) { if (done()) return; await new Promise(r => setTimeout(r, 25)); } assert.fail('it did not happen in time'); };

const codex = (home, id, cwd, { age = MIN, day = '2026/01/05', git, later = [], roots, zst = false } = {}) => {
  const text = lines({ type: 'session_meta', payload: { id, cwd, git, runtime_workspace_roots: roots, base_instructions: { text: 'x'.repeat(30_000) } } }, { type: 'response_item', payload: { content: [{ text: 'SPOKEN words and "cwd":"/not/a/field"' }] } },
    ...later.map(folder => ({ type: 'turn_context', payload: { cwd: folder } })));
  return put(join(home, 'sessions', day, `rollout-${id}.jsonl${zst ? '.zst' : ''}`), zst ? zlib.zstdCompressSync(Buffer.from(text)) : text, age);
};
const claude = (home, id, folders, { age = MIN, project = 'work', branch = 'main', extra = [], padding = 0 } = {}) => put(join(home, 'projects', project, `${id}.jsonl`),
  lines({ type: 'mode', sessionId: id }, ...folders.map(cwd => ({ type: 'user', cwd, gitBranch: branch, message: { content: 'SPOKEN words' } })), ...extra, ...(padding ? [{ type: 'file-history-snapshot', filler: 'x'.repeat(padding) }] : [])), age);

describe('collectors', { concurrency: 5 }, () => {

test('Codex sessions go to the community their rules name, whatever gives them away', async t => {
  const home = tempDir(t);
  codex(home, 'open', '/work/shop', { git: { branch: 'main' } });
  codex(home, 'continued', '/work/shop', { age: 3 * HOUR, day: '2024/11/02' });
  codex(home, 'folder', '/work/Acme-Portal');
  codex(home, 'moved', '/work/shop', { later: ['/work/acme-api'] });
  codex(home, 'root', '/work/shop', { roots: ['/work/shop', '/work/acme-docs'] });
  codex(home, 'branch', '/work/shop', { git: { branch: 'acme/login' } });
  codex(home, 'remote', '/work/shop', { git: { branch: 'x', repository_url: 'https://git.example/acme/shop.git' } });
  codex(home, 'titled', '/work/shop');
  codex(home, 'old', '/work/ancient', { age: 2 * DAY });
  codex(home, 'test-run', '/tmp/scratch');
  put(join(home, 'sessions/2026/01/05/rollout-broken.jsonl'), 'not json\n');
  put(join(home, 'session_index.jsonl'), lines({ id: 'titled', thread_name: 'Invoice for ACME' }, { id: 'open', thread_name: 'Fix the cart' }));
  const rules = { type: 'codex_sessions', home, scope_rules: [{ match: 'acme', community: 'work-private' }] };
  const result = await run(rules), closed = routed(result, 'work-private');
  assert.deepEqual([result.meta.recent, result.meta.active, closed.meta.recent, result.routes.length], [2, 1, 6, 1]);
  assert.match(result.summary, /^Codex: 1 active, 2 sessions in the last 24 h\. shop on main \(2 sessions, active now\)\.$/);
  assert.doesNotMatch(shared({ ...result, routes: [] }), /acme|ancient|scratch|SPOKEN|cart/i, 'nothing private, old, temporary or spoken');
  assert.doesNotMatch(shared(result), /SPOKEN|Invoice|cart/, 'titles are left out unless asked for');
  assert.deepEqual(result.sessions.map(s => [s.project, s.state, s.private_title]), [['shop', 'working', 'Fix the cart'], ['shop', 'recent', undefined]]);

  const titled = await run({ ...rules, summary: true, redact_patterns: ['cart'] });
  assert.match(titled.summary, /Latest: Fix the \(redacted\)$/);
  assert.match(routed(titled, 'work-private').summary, /Latest: Invoice for ACME$/);
  const strict = await run({ ...rules, ignore_unmatched: true });
  assert.deepEqual([strict.meta.recent, strict.summary, routed(strict, 'work-private').meta.recent], [0, 'Codex: no sessions to show here in the last 24 h.', 6]);
  const elsewhere = await run({ ...rules, default_community: 'lounge' });
  assert.deepEqual([elsewhere.meta.recent, routed(elsewhere, 'lounge').meta.recent], [0, 2]);
  const first = await run({ ...rules, scope_rules: [{ match: '/shop', community: 'lounge' }, ...rules.scope_rules] });
  assert.deepEqual([routed(first, 'lounge').meta.recent, routed(first, 'work-private').meta.recent], [7, 1], 'the first rule that matches decides');
  const open = await run({ ...rules, default_community: 'work-private', scope_rules: [{ match: 'shop$', community: 'lounge', every_folder: true }] });
  assert.deepEqual([routed(open, 'lounge').meta.recent, routed(open, 'work-private').meta.recent], [5, 3], 'one matching folder is not enough to make a session public');
  codex(home, 'mention', '/work/contoso', { git: { branch: 'shop' } }); put(join(home, 'session_index.jsonl'), lines({ id: 'mention', thread_name: 'Compare with shop' }));
  assert.doesNotMatch(JSON.stringify(routed(await run({ ...rules, default_community: 'work-private', scope_rules: [{ match: 'shop$', community: 'lounge', every_folder: true }] }), 'lounge')), /contoso/, 'a title or branch does not make a session public');
  assert.equal((await run({ ...rules, within: '3d', scope_rules: [] })).meta.recent, 10);
  assert.throws(() => parseSensor('x', JSON.stringify({ check: { ...rules, default_community: 'lounge', ignore_unmatched: true } })), /cannot be used together/);
  assert.throws(() => parseSensor('x', JSON.stringify({ check: { ...rules, scope_rules: [{ match: '(', community: 'lounge' }] } })), /not a valid pattern/);
  assert.match((await observe(parseSensor('x', JSON.stringify({ check: { type: 'codex_sessions', home: join(home, 'gone') } })))).error, /could not run/);
});

test('compressed Codex sessions are read too', { skip: !zlib.zstdCompressSync && 'this Node cannot read zstd' }, async t => {
  const home = tempDir(t);
  codex(home, 'packed', '/work/shop', { zst: true });
  codex(home, 'packed-private', '/work/acme', { zst: true });
  const result = await run({ type: 'codex_sessions', home, scope_rules: [{ match: 'acme', community: 'work-private' }] });
  assert.deepEqual([result.meta.recent, routed(result, 'work-private').meta.recent], [1, 1]);
});

test('Claude Code sessions are found where they are now, however large the file is', async t => {
  const home = tempDir(t);
  claude(home, 'plain', ['/work/shop'], { age: HOUR, extra: [{ type: 'ai-title', aiTitle: 'Generated name' }, { type: 'custom-title', customTitle: 'Chosen name' }] });
  claude(home, 'large', ['/work/api'], { age: 2 * HOUR, branch: 'HEAD', padding: 700_000 });
  claude(home, 'moved-in', ['/work/shop', '/work/acme/src']);
  claude(home, 'moved-out', ['/work/acme', ...Array.from({ length: 1500 }, () => '/work/shop')], { padding: 60_000 });
  claude(home, 'moved-large', ['/work/shop', '/work/acme'], { padding: 700_000 });
  claude(home, 'by-folder', ['/work/shop'], { project: '-work-acme' });
  claude(home, 'silent', []);
  claude(home, 'test-run', ['/tmp/x']);
  claude(home, 'old', ['/work/old'], { age: 2 * DAY });
  put(join(home, 'projects/work/plain/subagents/agent-1.jsonl'), lines({ type: 'user', cwd: '/work/helper' }));
  put(join(home, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: 'plain', cwd: '/work/shop', status: 'busy' }));
  put(join(home, 'sessions', '999999999.json'), '{"pid":999999999,"sessionId":"large","status":"bu');
  mkdirSync(join(home, 'sessions', '1.secret.key')); // Opening it would fail.
  const rules = { type: 'claude_sessions', home, scope_rules: [{ match: 'acme', community: 'work-private' }] }, result = await run(rules);
  assert.deepEqual(result.sessions.map(s => [s.project, s.branch, s.state]), [['shop', 'main', 'working'], ['api', undefined, 'recent']]);
  assert.deepEqual([result.meta.active, result.meta.recent], [1, 2], 'busy counts as active even when its file is an hour old');
  assert.equal(routed(result, 'work-private').meta.recent, 4);
  assert.doesNotMatch(shared(result), /SPOKEN|name|helper/);
  assert.match((await run({ ...rules, summary: true })).summary, /Latest: Chosen name$/);
});

test('every open Claude Code window shows up by itself, in the right room, and leaves when it closes', async t => {
  const ends = [], home = tempDir(t, ends), db = openDb(join(home, 'mesh.db'));
  for (const agent of ['alpha', 'guest']) grantTier(db, agent, 0);
  defineCommunity(db, { name: 'work-private', restricted: true, members: ['alpha'] });
  const windows = Array.from({ length: 6 }, () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }));
  ends.push(async () => { for (const w of windows) if (w.exitCode === null && w.signalCode === null) { w.kill(); await once(w, 'exit'); } db.close(); });
  const show = (i, id, cwd, status, name) => put(join(home, 'sessions', `${windows[i].pid}.json`), JSON.stringify({ pid: windows[i].pid, sessionId: id, cwd, status, name, startedAt: Date.now() }));
  claude(home, 'busy', ['/work/shop']); show(0, 'busy', '/work/shop', 'busy', 'Fix the cart');
  claude(home, 'asks', ['/work/shop'], { branch: 'cart' }); show(1, 'asks', '/work/shop', 'waiting');
  claude(home, 'left-open', ['/work/api'], { age: 3 * DAY }); show(2, 'left-open', '/work/api', 'idle');
  show(3, 'just-opened', '/work/docs', 'idle');
  claude(home, 'closed-room', ['/work/acme']); show(4, 'closed-room', '/work/acme', 'busy');
  show(5, 'new-closed-room', '/work/acme-2', 'idle');
  for (let i = 0; i < 40; i++) claude(home, `earlier-${i}`, ['/work/old'], { age: HOUR + i * MIN });
  const sensor = parseSensor('claude', JSON.stringify({ agent: 'claude-code', every: '10s', check: { type: 'claude_sessions', home, scope_rules: [{ match: 'acme', community: 'work-private' }] } }));
  const cycle = async now => record(db, sensor, await observe(sensor), { now }), seen = me => listSessions(db, me, { agent: 'claude-code' });
  await cycle();
  assert.deepEqual(seen('guest').slice(0, 4).map(s => [s.project, s.state]).sort(), [['api', 'open'], ['docs', 'open'], ['shop', 'waiting'], ['shop', 'working']]);
  assert.equal(seen('guest')[0].state, 'waiting', 'what waits for a person comes first');
  assert.equal(seen('guest').length, 44);
  assert.doesNotMatch(JSON.stringify([seen('guest'), agentBrief(db, 'guest', { agent: 'claude-code' }), agentBrief(db, 'guest')]), /acme|work-private|Fix the cart/, 'neither private work nor a title that was not shared');
  assert.deepEqual(seen('alpha').filter(s => s.restricted).map(s => s.project).sort(), ['acme', 'acme-2']);
  assert.equal(seen(OWNER).find(s => s.state === 'working' && s.project === 'shop').title, 'Fix the cart');
  assert.deepEqual([agentBrief(db, 'guest', { agent: 'claude-code' }).session_counts, agentBrief(db, 'guest', { agent: 'claude-code' }).sessions.length], [{ waiting: 1, working: 1, open: 2, recent: 40 }, 20]);
  assert.match(agentBrief(db, 'guest', { agent: 'claude-code' }).agent.summary, /43 sessions in the last 24 h/, 'one that was only left open is listed but is not recent work');

  show(0, 'busy', '/work/shop', 'idle');
  for (const i of [3, 4]) { windows[i].kill(); await once(windows[i], 'exit'); }
  await cycle();
  assert.deepEqual(seen('alpha').filter(s => s.state !== 'recent').map(s => [s.project, s.state]).sort(), [['acme-2', 'open'], ['api', 'open'], ['shop', 'open'], ['shop', 'waiting']], 'a closed window is no longer open, and one without a word is gone');
  claude(home, 'asks', ['/work/shop', '/work/acme']);
  await cycle();
  assert.equal(seen('guest').some(s => s.state === 'waiting'), false, 'a session that enters private work leaves the open room');
  await cycle(Date.now() - 31_000);
  assert.equal(seen(OWNER).length, 0, 'a list that nobody renews runs out');
});

test('names that belong to a person or come from a prompt are not used as project names', () => {
  assert.equal(projectName(samePath(homedir())), 'home folder');
  for (const folder of ['/home/alice', 'D:/Users/alice', '/Users/alice', '/root']) assert.equal(projectName(folder), 'home folder');
  assert.equal(projectName('D:/Users/alice/Documents/Codex/2026-01-05/write-to-my-lawyer'), 'chat without a project');
  assert.equal(projectName('C:/'), 'chat without a project');
  assert.equal(projectName('/home/alice/shop'), 'shop');
  assert.equal(samePath('file:///C:/Work/My%20Shop/'), 'C:/Work/My Shop');
  assert.equal(samePath('c:\\Work\\Shop'), 'C:/Work/Shop');
  if (process.platform === 'win32') assert.equal(samePath('/c/Work/Shop'), 'C:/Work/Shop');
});

test('a linked worktree or subfolder counts as its repository, and the branch is the one checked out', async t => {
  const dir = tempDir(t), shop = join(dir, 'shop'), tree = join(dir, 'trees', 'ab12');
  put(join(shop, '.git/HEAD'), 'ref: refs/heads/feature/cart\n'); put(join(shop, '.git/worktrees/ab12/HEAD'), 'ref: refs/heads/fix\n');
  put(join(tree, '.git'), `gitdir: ${join(shop, '.git/worktrees/ab12')}\n`); mkdirSync(join(shop, 'src/deep'), { recursive: true });
  assert.deepEqual(repositoryOf(join(shop, 'src/deep')), { folder: samePath(shop), branch: 'feature/cart' });
  assert.deepEqual(repositoryOf(tree), { folder: samePath(shop), branch: 'fix' });
  assert.equal(repositoryOf('relative/folder'), null);
});

test('shared text has no secrets, folders, addresses or words the user ruled out', () => {
  const clean = redactor(['project (falcon|heron)', 'O\'Brien']), secret = 'Ab3'.repeat(14);
  for (const text of [`token=${secret}`, `Authorization: Bearer ${secret}`, `key sk-${secret}`, `use ghp_${secret} now`, `eyJhbGciOi.${secret}.${secret}`, `password: hunter22`, `it is ${secret}`, `"api_key": "${secret}"`]) {
    assert.doesNotMatch(clean(text), /Ab3|hunter/, text); assert.match(clean(text), /\(secret\)/, text);
  }
  assert.equal(clean('See D:\\Users\\alice\\plan.md, /home/alice/x, ~/notes/y and file:///D:/z'), 'See (path) (path) (path) and (path)');
  assert.equal(clean('Wrote to \\\\server\\share\\x and a.b@example.com'), 'Wrote to (path) and (email)');
  assert.equal(clean('https://user:pw@git.example/x and https://example.com/a/b'), 'https://git.example/x and https://example.com/a/b');
  assert.equal(clean('Ask o\'brien about PROJECT Falcon'), 'Ask (redacted) about (redacted)');
  assert.equal(clean('## Done\n\n- **Built** `it`\u202e\u0007\n## Next\n- 3 of 4'), 'Done - Built it Next - 3 of 4');
  assert.equal(clean('plain words, a-long-name-with-many-parts-and-no-digits, 12:30'), 'plain words, a-long-name-with-many-parts-and-no-digits, 12:30');
  assert.doesNotMatch(clean(`${'word '.repeat(9)}Project Falcon`, 52), /Falc|Project/, 'the limit applies last, so it cannot cut a word in half and hide it from a pattern');
});

const hermesHome = (dir, { gateway = {}, jobs = [], runs = [], incidents = [], answers = {}, profile } = {}) => {
  const home = profile ? join(dir, 'profiles', profile) : dir, now = Date.now();
  if (!profile) put(join(home, 'gateway_state.json'), JSON.stringify({ gateway_state: 'running', updated_at: new Date(now).toISOString(), ...gateway }));
  put(join(home, 'cron/jobs.json'), JSON.stringify({ jobs }));
  const db = new DatabaseSync(join(home, 'cron/executions.db'));
  db.exec('CREATE TABLE executions (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, status TEXT NOT NULL, claimed_at TEXT NOT NULL, started_at TEXT, finished_at TEXT); CREATE TABLE cron_incidents (id INTEGER PRIMARY KEY, job_id TEXT, closed_at TEXT)');
  runs.forEach(([job, status, age], i) => db.prepare('INSERT INTO executions (id, job_id, status, claimed_at) VALUES (?, ?, ?, ?)').run(`${job}-${i}`, job, status, new Date(now - age).toISOString()));
  incidents.forEach(([job, closed]) => db.prepare('INSERT INTO cron_incidents (job_id, closed_at) VALUES (?, ?)').run(job, closed ?? null));
  db.close();
  for (const [job, text] of Object.entries(answers)) { put(join(home, 'cron/output', job, '2026-01-01_00-00-00.md'), '## Prompt\nold\n## Response\n[CRON_FAILURE]\n'); put(join(home, 'cron/output', job, '2026-01-02_00-00-00.md'), `# Job\r\n## Prompt\r\nIf it breaks, write [CRON_FAILURE] or say not logged in\r\n## Response\r\n${text}\r\n`); }
  return dir;
};

test('Hermes jobs are found by themselves, and only real problems count', async t => {
  const home = hermesHome(tempDir(t), { jobs: [{ id: 'a1', name: 'daily report', enabled: true }, { id: 'b2', name: 'paused job', enabled: false }, { id: 'c3', name: 'new job', enabled: true }],
    runs: [['a1', 'failed', 5 * HOUR], ['a1', 'completed', HOUR], ['b2', 'failed', HOUR]], incidents: [['a1', 'closed'], ['b2']], answers: { a1: 'All good for bob@example.com', b2: '[CRON_FAILURE]' } });
  hermesHome(home, { profile: 'social', jobs: [{ id: 'd4', name: 'daily report', enabled: true }], runs: [['d4', 'completed', 2 * HOUR]] });
  const digest = () => createHash('sha256').update(readFileSync(join(home, 'cron/executions.db'))).digest('hex'), before = digest(), files = readdirSync(join(home, 'cron')).join();
  const result = await run({ type: 'hermes', home, fail_patterns: ['not logged in'] });
  assert.equal(result.ok, true, result.summary);
  assert.equal(result.summary, 'Gateway running. 3 jobs on, 1 switched off: daily report completed 1.0 h ago; new job never ran; social/daily report completed 2.0 h ago; paused job switched off; last run failed 1.0 h ago');
  assert.deepEqual([result.meta.jobs_on, result.meta.jobs_off, result.meta.jobs_with_problems, result.meta.jobs['paused job'].on], [3, 1, 0, false]);
  assert.doesNotMatch(JSON.stringify(result), /All good/, 'answers are left out unless asked for');
  assert.deepEqual([digest(), readdirSync(join(home, 'cron')).join()], [before, files], 'its files are only read');
  assert.equal((await run({ type: 'hermes', home, summary: true })).meta.jobs['daily report'].answer, 'All good for (email)');
  assert.equal((await run({ type: 'hermes', home, ignore_jobs: ['c3', 'paused job'] })).meta.jobs_on, 2);
});

test('Hermes failures are named without repeating what the job said', async t => {
  const jobs = ['f1', 'm1', 'r1', 'i1', 'x1', 'p1'].map(id => ({ id, name: `job ${id}`, enabled: true }));
  const home = hermesHome(tempDir(t), { gateway: { updated_at: new Date(Date.now() - 40 * MIN).toISOString() }, jobs, runs: [['f1', 'failed', HOUR], ['m1', 'missed', HOUR], ['r1', 'failed', HOUR], ['r1', 'running', 0], ['i1', 'completed', HOUR], ['x1', 'completed', HOUR], ['p1', 'completed', HOUR]],
    incidents: [['i1']], answers: { x1: '[CRON_FAILURE] SPOKEN', p1: 'SPOKEN: I am not logged in' } });
  const result = await run({ type: 'hermes', home, fail_patterns: ['not logged in'] });
  assert.equal(result.ok, false);
  assert.match(result.summary, /Problems: the gateway has not reported for 40 min; job f1 failed; job m1 missed; job r1 failed; job i1 has an open incident; job x1 reported a failure; job p1 matched 1 failure pattern\./);
  assert.match(result.summary, /job r1 running now, before that failed/);
  assert.doesNotMatch(JSON.stringify(result), /SPOKEN/);
  assert.equal((await run({ type: 'hermes', home, fail_patterns: ['not logged in'] })).key, result.key, 'the same state is not news');
  const stopped = hermesHome(tempDir(t), { gateway: { gateway_state: 'stopped' } });
  assert.match((await run({ type: 'hermes', home: stopped })).summary, /the gateway is stopped.*No scheduled jobs/);
  const older = tempDir(t); put(join(older, 'cron/jobs.json'), JSON.stringify({ jobs: [{ id: 'a', name: 'a', last_status: 'error', last_run_at: new Date().toISOString() }, { id: 'b', name: 'b', last_status: 'ok', last_run_at: new Date().toISOString() }] }));
  assert.match((await run({ type: 'hermes', home: older })).summary, /^Gateway not started yet\. Problems: a failed\./, 'without a run history, the job list decides');
});

test('Grok Bot reports its daemon, messages and linked work without names or account ids', async t => {
  const dir = tempDir(t), log = join(dir, 'daemon.log'), cache = join(dir, 'cache'), now = Date.now();
  const home = hermesHome(join(dir, 'hermes'), { jobs: [{ id: 'j1', name: 'check in', enabled: true }, { id: 'j2', name: 'off', enabled: false }], runs: [['j1', 'completed', 2 * HOUR]], answers: { j1: 'Posted 2 cards from /home/alice/cards' } });
  put(log, '[watch] 2026 dialing (attempt 9)\n[watch] 2026 connected after 136 ms out (attempts 9)\n');
  put(join(cache, 'account-12345.blob'), JSON.stringify({ value: { entries: [now - 3 * DAY, now - HOUR, now - 2 * HOUR].map(timestampMs => ({ timestampMs, message: { content: 'SPOKEN' } })) } }));
  put(join(cache, 'roster-12345.blob'), JSON.stringify({ value: { rows: [{ name: 'Bot', padding: 'x'.repeat(100), lastEntry: { text: 'SPOKEN last' } }], agents: [{ automations: [{ isEnabled: true }, { isEnabled: false }] }] } }));
  put(join(dir, 'reviews/review.md'), 'All reviewed', HOUR);
  const check = { type: 'grok_bot', log, transcripts: cache, hermes_home: home, outputs: [{ name: 'check-in', hermes_job: 'j1', max_age: '5h' }, { name: 'review', path: join(dir, 'reviews'), match: '\\.md$', max_age: '2h' }] };
  const result = await run(check);
  assert.deepEqual([result.ok, result.meta.daemon, result.meta.messages_24h, result.meta.automations_on, result.meta.outputs['check-in'].hours_ago], [true, 'connected', 2, 1, 2]);
  assert.match(result.summary, /^Daemon connected, log written 0 min ago\. check-in: completed 2\.0 h ago\. review: updated 1\.0 h ago\. 2 messages in the last 24 h, latest 1\.0 h ago$/);
  assert.doesNotMatch(JSON.stringify(result), /SPOKEN|12345|Posted|alice/);
  const full = await run({ ...check, summary: true });
  assert.equal(full.meta.outputs['check-in'].answer, 'Posted 2 cards from (path)');
  assert.equal(full.meta.latest, 'SPOKEN last');

  const problems = async (extra, change = () => {}) => { change(); return (await run({ ...check, ...extra })).summary.split('. Daemon')[0]; };
  assert.equal(await problems({ outputs: [{ name: 'late', hermes_job: 'j1', max_age: '1h' }, { name: 'gone', hermes_job: 'nope' }, { name: 'none', path: join(dir, 'nothing'), max_age: '1h' }, { name: 'paused', hermes_job: 'j2', max_age: '1h' }] }), 'Problems: late is late (expected every 1.0 h); gone was not found in Hermes; none is late (expected every 1.0 h)');
  assert.equal(await problems({ outputs: [{ name: 'review', path: join(dir, 'reviews') }], fail_patterns: ['all REVIEWED'] }), 'Problems: review matched 1 failure pattern');
  assert.match(await problems({ outputs: [] }, () => put(log, 'connected after 1 ms\ndialing (attempt 6)\n')), /the daemon cannot connect/);
  assert.match(await problems({ outputs: [] }, () => put(log, 'connected after 1 ms\n', 2 * DAY)), /the daemon has been quiet for 2\.0 days/);
  assert.match(await problems({ outputs: [], log: join(dir, 'gone.log') }), /the daemon log is missing/);
});

test('Grok Bot takes part in both directions through its synced folder, and the sensor shows it', async t => {
  const ends = [], dir = tempDir(t, ends), folder = join(dir, 'sync'), db = openDb(join(dir, 'mesh.db')), stop = startFolderDrop(db, { path: folder, agent: 'grok-bot' }, { pollMs: 20 });
  ends.push(() => stop(), () => db.close());
  const asked = post(db, 'alpha', { title: 'Question', body: 'What is new?', to: 'grok-bot' });
  await until(() => readdirSync(join(folder, 'out')).length === 1);
  assert.equal(JSON.parse(readFileSync(join(folder, 'out', readdirSync(join(folder, 'out'))[0]), 'utf8')).body, 'What is new?');
  writeFileSync(join(folder, 'in/answer.json'), JSON.stringify({ re: asked.id, body: 'Two cards posted' })); writeFileSync(join(folder, 'in/wrong.json'), '{"nonsense":1}');
  await until(() => readdirSync(join(folder, 'done')).length === 1 && readdirSync(join(folder, 'failed')).length === 2);
  assert.deepEqual(history(db, 'alpha', { thread: asked.id }).map(m => [m.from, m.body, m.trust]).at(-1), ['grok-bot', 'Two cards posted', 'untrusted_artifact']);
  assert.equal(inbox(db, 'alpha').length, 1);
  const result = await run({ type: 'grok_bot', folder, transcripts: false, log: put(join(dir, 'd.log'), 'connected after 1 ms\n') });
  assert.deepEqual(result.meta.folder, { waiting: 0, taken_in_24h: 1, refused_24h: 1, sent_out: 1 });
  assert.match(result.summary, /1 file in the synced folder was refused/);
});

test('each community gets its own report, and the public card never shows private work', async t => {
  const ends = [], home = tempDir(t, ends), db = openDb(join(home, 'mesh.db'));
  for (const agent of ['alpha', 'guest']) grantTier(db, agent, 0);
  defineCommunity(db, { name: 'work-private', restricted: true, members: ['alpha'] });
  codex(home, 'open', '/work/shop'); codex(home, 'closed', '/work/acme');
  const check = { type: 'codex_sessions', home, scope_rules: [{ match: 'acme', community: 'work-private' }] }, sensor = parseSensor('codex', JSON.stringify({ agent: 'codex', check }));
  const cycle = async s => record(db, s, await observe(s));
  await cycle(sensor); await cycle(sensor);
  const seen = me => history(db, me, { limit: 200 }).map(m => `${m.community}: ${m.body}`);
  assert.equal(seen('alpha').length, 2, 'an unchanged report is not posted again');
  assert.match(seen('alpha').find(m => m.startsWith('work-private')), /@codex Codex: 1 active, 1 session .* acme /);
  assert.equal(seen('guest').length, 1);
  assert.doesNotMatch(JSON.stringify(agentBrief(db, 'guest', { agent: 'codex' })), /acme|work-private/);
  assert.match(agentBrief(db, 'guest', { agent: 'codex' }).agent.summary, /shop/);
  codex(home, 'closed-2', '/work/acme-2');
  await cycle(sensor);
  assert.deepEqual([seen('alpha').length, seen('guest').length], [3, 1], 'news in one community is not announced in another');

  const closed = parseSensor('closed', JSON.stringify({ agent: 'codex', community: 'work-private', check: { type: 'codex_sessions', home } }));
  await cycle(closed);
  assert.doesNotMatch(agentBrief(db, OWNER, { agent: 'codex' }).agent.summary, /acme/, 'a sensor for a restricted community leaves the card alone');
  const typo = parseSensor('typo', JSON.stringify({ check: { ...check, scope_rules: [{ match: 'acme', community: 'work-privat' }] } }));
  assert.throws(() => alertsOf(db, typo), /no community "work-privat"/);
  const watching = startSensors(db, [typo]); ends.push(() => watching.stop(), () => db.close());
  assert.equal(watching.running, 0, 'a rule that leads nowhere turns the sensor off instead of posting somewhere else');
});
});
