// The collectors for Codex, Claude Code, Antigravity, Hermes and Grok Bot, and what each community gets to see of them.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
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
import { projectName, redactor, reportSessions, repositoryOf, samePath, stepOf } from '../src/sensors/collectors/shared.mjs';
import { goalOf } from '../src/sensors/goals.mjs';
import { reportsOf } from '../src/sensors/push.mjs';
import { alertsOf, observe, parseSensor, record, startSensors } from '../src/sensors/runner.mjs';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const tempDir = (t, ends = []) => { const dir = mkdtempSync(join(tmpdir(), 'mesh-')); t.after(async () => { for (const end of ends) await end(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }); return dir; };
const put = (file, data, age = 0) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, data); const at = new Date(Date.now() - age); utimesSync(file, at, at); return file; };
const lines = (...entries) => `${entries.map(e => JSON.stringify(e)).join('\n')}\n`;
const run = (check, community = 'activity', now) => runCheck(parseSensor('x', JSON.stringify({ check })).check, undefined, { community, now });
const routed = (result, community) => result.routes.find(r => r.community === community);
const shared = result => JSON.stringify(result, (key, value) => key.startsWith('private_') ? undefined : value); // Without what only the owner sees.
const until = async done => { for (let i = 0; i < 200; i++) { if (done()) return; await new Promise(r => setTimeout(r, 25)); } assert.fail('it did not happen in time'); };

const codex = (home, id, cwd, { age = MIN, day = '2026/01/05', git, later = [], roots, zst = false } = {}) => {
  const text = lines({ type: 'session_meta', payload: { id, cwd, git, runtime_workspace_roots: roots, base_instructions: { text: 'x'.repeat(30_000) } } }, { type: 'response_item', payload: { content: [{ text: 'SPOKEN words and "cwd":"/not/a/field"' }] } },
    ...later.map(folder => ({ type: 'turn_context', payload: { cwd: folder } })));
  return put(join(home, 'sessions', day, `rollout-${id}.jsonl${zst ? '.zst' : ''}`), zst ? zlib.zstdCompressSync(Buffer.from(text)) : text, age);
};
const claude = (home, id, folders, { age = MIN, project = 'work', branch = 'main', extra = [], padding = 0 } = {}) => put(join(home, 'projects', project, `${id}.jsonl`),
  lines({ type: 'mode', sessionId: id }, ...folders.map(cwd => ({ type: 'user', cwd, gitBranch: branch, message: { content: 'SPOKEN words' } })), ...extra, ...(padding ? [{ type: 'file-history-snapshot', filler: 'x'.repeat(padding) }, { type: 'ai-title', aiTitle: 'Some name' }, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'z', name: 'Bash' }] } }] : [])), age);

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

test('the owner sees the latest step and the goal of a session, and nobody else does', async t => {
  const ends = [], home = tempDir(t, ends), db = openDb(join(home, 'mesh.db')), asked = join(home, 'asked.txt'), fake = put(join(home, 'fake.mjs'), `import { appendFileSync } from 'node:fs'; let text = ''; for await (const part of process.stdin) text += part;
    appendFileSync(${JSON.stringify(asked)}, text + '\\n==\\n'); if (text.includes('break it')) { console.log('Broken'); process.exitCode = 3; } else console.log('\\nFixing the cart ' + text.split('==').length + '\\nmore');`);
  ends.push(() => db.close());
  defineCommunity(db, { name: 'work-private', restricted: true, members: ['alpha'] }); defineCommunity(db, { name: 'activity', restricted: false }); grantTier(db, 'alpha', 0); grantTier(db, 'guest', 0);
  const at = new Date(Date.now() - 5 * MIN).toISOString(), call = (id, name, input) => ({ type: 'tool_use', id, name, input }), said = (...content) => ({ type: 'assistant', timestamp: at, message: { role: 'assistant', content } });
  const ask = text => ({ type: 'last-prompt', lastPrompt: text }), shop = (...extra) => claude(home, 'shop', ['/work/shop'], { extra: [ask('Fix the cart'), said({ type: 'text', text: 'SPOKEN' }, call('1', 'Bash', { command: 'SECRET', description: 'Run the shop tests' })), ...extra] });
  const live = (pid, id) => put(join(home, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId: id, status: 'busy' }));
  shop(); claude(home, 'closed-room', ['/work/acme'], { extra: [ask('Send the bill'), said(call('2', 'Edit', { file_path: 'D:\\\\work\\\\acme\\\\bill.txt', new_string: 'SECRET' }))] }); live(process.pid, 'shop'); live(process.ppid, 'closed-room');
  const sensor = parseSensor('claude', JSON.stringify({ agent: 'claude-code', every: '10s', check: { type: 'claude_sessions', home, goals: true, goal_command: [process.execPath, fake], redact_patterns: ['coupon'], scope_rules: [{ match: 'acme', community: 'work-private' }] } }));
  assert.equal(parseSensor('x', JSON.stringify({ check: { type: 'claude_sessions' } })).check.goals, false, 'off unless asked for');
  const cycle = async () => record(db, sensor, await observe(sensor, undefined, db)), seen = (project, me = OWNER) => listSessions(db, me, { agent: 'claude-code' }).find(s => s.project === project), inputs = () => existsSync(asked) ? readFileSync(asked, 'utf8').split('\n==\n').slice(0, -1) : [];
  await cycle();
  assert.deepEqual([seen('shop').step, seen('shop').step_at, seen('shop').goal, seen('acme').step], ['Run the shop tests', at, undefined, 'Editing bill.txt'], 'a check does not wait for the model');
  await until(() => inputs().length === 1); for (let i = 0; i < 80 && !seen('shop').goal; i++) { await cycle(); await new Promise(r => setTimeout(r, 25)); }
  assert.equal(seen('shop').goal, 'Fixing the cart 1');
  assert.deepEqual(inputs(), ['Requests, newest first:\n- Fix the cart\nSteps, newest first:\n- Run the shop tests'], 'asked once, and never about private work');
  for (const me of ['guest', 'alpha']) assert.doesNotMatch(JSON.stringify([listSessions(db, me, {}), agentBrief(db, me), agentBrief(db, me, { agent: 'claude-code' })]), /Run the|bill|Fixing|SECRET|SPOKEN/);
  assert.doesNotMatch(JSON.stringify(reportsOf(sensor, await observe(sensor, undefined, db))), /Run the|bill|Fixing|SECRET|SPOKEN/, 'nor does another machine\'s hub get it');
  assert.equal(routed(await observe(sensor), 'work-private').sessions.length, 1);

  shop(ask('Try the coupon'), { type: 'api-request-blob', message: { role: 'assistant', content: [call('1', 'Bash', { description: 'Run the shop tests' }), call('3', 'mcp__room__read_mail', {})] } }, { type: 'call-started', timestamp: at.replace(/\d{3}Z/, '777Z') });
  await cycle();
  assert.deepEqual([seen('shop').goal, seen('shop').step, seen('shop').step_at], [undefined, 'Using read mail (room)', at.replace(/\d{3}Z/, '777Z')], 'a new request ends the old goal, and a step without a time gets that of the next line');
  await until(() => inputs().length === 2);
  assert.equal(inputs()[1], 'Requests, newest first:\n- Try the (redacted)\n- Fix the cart\nSteps, newest first:\n- Using read mail (room)\n- Run the shop tests');
  shop(ask('Now break it')); await cycle(); await until(() => inputs().length === 3); await new Promise(r => setTimeout(r, 200)); await cycle();
  assert.deepEqual([seen('shop').goal, inputs().length], [undefined, 3], 'a failure is not shown and not tried again at once');
  for (const extra of [[ask('Send it to ACME')], [said(call('9', 'Bash', { description: 'Bill acme' })), ask('Go on')]]) { shop(...extra); await cycle(); }
  assert.equal(seen('shop', 'guest').state, 'working'); await new Promise(r => setTimeout(r, 200));
  assert.equal(inputs().length, 3, 'a private name in a request or a step keeps the rest from the model too');
  claude(home, 'shop', ['/work/shop'], { extra: [{ type: 'custom-title', customTitle: 'Bill acme' }, { type: 'filler', text: 'x'.repeat(200_000) }, { type: 'user', cwd: '/work/shop' }, ...['One', 'Two', 'Three', 'Four'].map(ask), said(call('5', 'Bash', { description: 'Run it' }))] }); await cycle();
  assert.equal(seen('shop', 'guest'), undefined, 'a title further back still decides who may see the session'); await new Promise(r => setTimeout(r, 200));
  assert.equal(inputs().length, 3);
  shop(ask('Later')); rmSync(join(home, 'sessions', `${process.pid}.json`)); await cycle();
  live(process.pid, 'shop'); shop(ask('Last')); await cycle(); await until(() => inputs().some(text => text.includes('- Last')));
  assert.equal(inputs().length, 4, 'only a session at work is worth asking about');
  assert.doesNotMatch(inputs().join('\n'), /bill|acme/i);
  const input = { requests: ['Now break it'], steps: ['Run it'], live: true }, options = { model: 'haiku', command: [process.execPath, fake] }, start = Date.now();
  for (const [i, minutes] of [0, 5, 11].entries()) { assert.equal(goalOf('retried', input, { ...options, now: start + minutes * MIN }), null); await until(() => inputs().length === [5, 5, 6][i]); await new Promise(r => setTimeout(r, 150)); }
});

test('a step says what a tool was for without what was sent to it', () => {
  for (const [name, input, text] of [['Bash', { command: 'SECRET' }, 'Using Bash'], ['Read', { file_path: '/work/a/notes.md' }, 'Reading notes.md'], ['Read', undefined, 'Reading a file'], ['Grep', { pattern: 'SECRET' }, 'Searching the files'], ['run_command', { CommandLine: 'SECRET', toolSummary: '"Run the build"' }, 'Run the build'], ['read_file', { Path: '"D:\\\\work\\\\a.txt"' }, 'Reading a.txt'], ['AskUserQuestion', {}, 'Asking you a question'], ['mcp__my_mail__send_it', { body: 'SECRET' }, 'Using send it (my_mail)']]) assert.equal(stepOf(name, input), text);
});

test('Codex steps come from the kind of work it recorded', async t => {
  const item = value => ({ type: 'event_msg', timestamp: '2026-01-05T10:00:00.000Z', payload: { type: 'item_completed', item: value } }), home = tempDir(t);
  for (const [i, [value, text]] of [[{ type: 'McpToolCall', server: 'room', tool: 'read_mail', arguments: 'SECRET' }, 'Using read mail (room)'], [{ type: 'CommandExecution', command: ['SECRET'], parsed_cmd: [{ type: 'read' }] }, 'Reading files'], [{ type: 'CommandExecution', command: ['SECRET'], parsed_cmd: [{ type: 'unknown' }] }, 'Running a command'],
    [{ type: 'FileChange', changes: { 'D:\\work\\a.mjs': {} } }, 'Editing a.mjs'], [{ type: 'FileChange', changes: { a: {}, b: {} } }, 'Editing 2 files'], [{ type: 'Reasoning', summary_text: ['**Checking the cart**\n\nSPOKEN'] }, 'Checking the cart']].entries()) {
    const file = codex(home, `s${i}`, '/work/shop'); writeFileSync(file, readFileSync(file, 'utf8') + lines(item(value), item({ type: 'AgentMessage', content: [{ text: 'SPOKEN' }] }), item({ type: 'Reasoning', summary_text: [] })));
    const { sessions: [latest] } = await run({ type: 'codex_sessions', home });
    assert.deepEqual(latest.private_step, { text, at: '2026-01-05T10:00:00.000Z' }); rmSync(file);
  }
});

test('Codex says itself when a turn starts and ends', async t => {
  const home = tempDir(t), mark = type => ({ type: 'event_msg', payload: { type } });
  for (const [marks, age, state] of [[['task_started'], 10 * MIN, 'working'], [['task_started', 'task_complete'], 5000, 'open'], [['task_started', 'turn_aborted'], 5000, 'open'], [['task_complete', 'task_started'], 5000, 'working'], [['task_started'], HOUR, 'recent'], [[], 5000, 'working'], [[], 5 * MIN, 'open']]) {
    const file = codex(home, 'one', '/work/shop'); put(file, readFileSync(file, 'utf8') + lines(...marks.map(mark), { type: 'response_item', payload: { type: 'message', content: [{ text: '"type":"task_complete"' }] } }), age);
    assert.equal((await run({ type: 'codex_sessions', home })).sessions[0].state, state, `${marks} ${age}`);
  }
});

test('Antigravity conversations are listed from its index, busy ones first, and nothing said is read', async t => {
  const home = tempDir(t), db = new DatabaseSync(join(home, 'conversation_summaries.db'));
  db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, last_modified_time TEXT, workspace_uris TEXT, status TEXT, nesting_depth INT, parent_conversation_id TEXT, killed INT)');
  const add = (id, folder, age, { status = 'IDLE', title = 'Client plan', depth = 0, parent = '', killed = 0, log } = {}) => {
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(id, title, 'SPOKEN', age === null ? '0001-01-01 00:00:00+00:00' : new Date(Date.now() - age).toISOString().replace('T', ' ').replace('Z', '4567+00:00'), folder && JSON.stringify([folder]), `CASCADE_RUN_STATUS_${status}`, depth, parent, killed);
    if (log !== undefined) { const file = put(join(home, 'brain', id, '.system_generated/logs/transcript.jsonl'), 'SPOKEN'), at = (Date.now() - log) / 1000; utimesSync(file, at, at); }
  };
  add('busy', 'file:///d%3A/work/shop', 4 * MIN, { status: 'RUNNING' }); add('writing', 'file:///D:/work/api', 20 * MIN, { log: 5000 }); add('done', 'file:///D:/work/docs', 3 * MIN, { log: 3 * MIN }); add('chat', '', 5 * HOUR);
  add('crashed', 'file:///D:/work/old', 6 * HOUR, { status: 'BUSY' }); add('secret', 'file:///D:/work/acme', MIN, { status: 'RUNNING' });
  add('helper', 'file:///D:/work/helper', MIN, { status: 'RUNNING', depth: 1, parent: 'busy' }); add('stopped', 'file:///D:/work/stopped', MIN, { killed: 1 }); add('never', 'file:///D:/work/never', null); add('ancient', 'file:///D:/work/ancient', 3 * DAY);
  const say = (id, age, ...calls) => { const file = put(join(home, 'brain', id, '.system_generated/logs/transcript.jsonl'), lines(...calls.map(([name, args]) => ({ type: 'PLANNER_RESPONSE', created_at: '2026-01-05T10:00:00Z', content: 'SPOKEN', tool_calls: [{ name, args }] })))), at = (Date.now() - age) / 1000; utimesSync(file, at, at); };
  add('asks', 'file:///D:/work/shop-2', 2 * MIN); say('asks', 2 * MIN, ['update_focus', { focus: '"Checking the cart"' }], ['run_command', { toolSummary: '"Run the build"' }], ['ask_question', { questions: '"SPOKEN"' }]);
  db.close();
  const result = await run({ type: 'antigravity', home, scope_rules: [{ match: 'acme', community: 'work-private' }] });
  assert.deepEqual(result.sessions.map(s => [s.project, s.state]), [['shop-2', 'waiting'], ['api', 'working'], ['shop', 'working'], ['docs', 'open'], ['chat without a project', 'recent'], ['old', 'recent']]);
  assert.deepEqual([result.sessions[0].private_goal, result.sessions[0].private_step], [{ text: 'Checking the cart', at: '2026-01-05T10:00:00.000Z' }, { text: 'Asking you a question', at: '2026-01-05T10:00:00.000Z' }]);
  assert.deepEqual(routed(result, 'work-private').sessions.map(s => [s.project, s.state]), [['acme', 'working']]);
  assert.doesNotMatch(shared(result), /SPOKEN|Client plan|helper|stopped|never|ancient/);
  assert.doesNotMatch(shared({ ...result, routes: [] }), /acme/);
  const again = new DatabaseSync(join(home, 'conversation_summaries.db'));
  for (const [id, value] of [['done', '{}'], ['busy', '"text"'], ['writing', 'not json'], ['crashed', '[5, null]']]) again.prepare('UPDATE conversation_summaries SET workspace_uris = ? WHERE conversation_id = ?').run(value, id);
  again.close(); say('asks', 2 * MIN, ['run_command', { toolSummary: '"Run the build"' }]); writeFileSync(join(home, 'brain/asks/.system_generated/logs/transcript.jsonl'), '5\n{"tool_calls":[null]}\n{"tool_calls":{}}\n');
  assert.deepEqual((await run({ type: 'antigravity', home })).sessions.map(s => s.project).sort(), ['acme', 'chat without a project', 'shop-2'], 'one whose folders cannot be read stays out, and does not hide the others');
  await assert.rejects(run({ type: 'antigravity', home: join(home, 'none') }), /no Antigravity conversation index/);
});

test('Antigravity: its list of steps gives the goal, its own plan notes are not steps, and a stalled command outside the sandbox waits for you', async t => {
  const home = tempDir(t), db = new DatabaseSync(join(home, 'conversation_summaries.db')), started = Date.now(), file = join(home, 'brain/one/.system_generated/logs/transcript.jsonl');
  db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, last_modified_time TEXT, workspace_uris TEXT, status TEXT, nesting_depth INT, parent_conversation_id TEXT, killed INT)');
  db.prepare("INSERT INTO conversation_summaries VALUES ('one', 'x', ?, ?, 'CASCADE_RUN_STATUS_RUNNING', 0, '', 0)").run(new Date(started).toISOString(), '["file:///D:/work/shop"]'); db.close();
  const list = (...items) => ['update_steps', { steps: JSON.stringify(items.map(([status, title]) => ({ status, title }))) }], result = { type: 'GENERIC', status: 'DONE', content: 'SPOKEN' };
  const latest = async (age, ...entries) => {
    put(file, lines(...entries.map(entry => Array.isArray(entry) ? { type: 'PLANNER_RESPONSE', created_at: new Date(started - age).toISOString(), tool_calls: [{ name: entry[0], args: entry[1] }] } : entry)));
    // Commands are aged against the same clock used to write them, even on a slow filesystem.
    const { sessions: [s] } = await run({ type: 'antigravity', home }, 'activity', started); return [s.state, s.private_goal?.text, s.private_step?.text];
  };
  const build = ['run_command', { toolSummary: '"Run the build"', WaitMsBeforeAsync: '500' }], outside = ['run_command', { toolSummary: '"Run the build"', BypassSandbox: 'true', WaitMsBeforeAsync: '10000' }];
  assert.deepEqual(await latest(0, ['update_focus', { focus: '"Old focus"' }], build, list(['done', 'Read the code'], ['in_progress', 'Fix the cart'], ['pending', 'Test it']), ['exit_plan_mode', {}]), ['working', 'Fix the cart', 'Run the build']);
  assert.deepEqual(await latest(0, list(['in_progress', 'Fix the cart']), ['update_focus', { focus: '"Checking the cart"' }]), ['working', 'Checking the cart', undefined], 'the newer of the two counts');
  assert.deepEqual(await latest(0, list(['in_progress', 'Fix the cart']), build, list(['done', 'Fix the cart'])), ['working', undefined, 'Run the build'], 'a finished list has no goal, and neither has an older one');
  assert.deepEqual((await latest(0, build, ['update_steps', { steps: 'not json' }], ['update_steps', {}])), ['working', undefined, 'Run the build']);
  const asks = 'Probably waiting for you to allow a command';
  assert.deepEqual(await latest(55_000, outside), ['working', undefined, 'Run the build']);
  assert.deepEqual(await latest(55_001, outside), ['waiting', undefined, asks]);
  assert.deepEqual(await latest(MIN, outside), ['waiting', undefined, asks]);
  for (const [age, ...entries] of [[50_000, outside], [MIN, outside, result], [MIN, build], [MIN, ['run_command', { ...outside[1], BypassSandbox: 'false' }]]]) assert.deepEqual(await latest(age, ...entries), ['working', undefined, 'Run the build'], 'still within its limit, answered, or inside the sandbox');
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
  const { check } = parseSensor('x', JSON.stringify({ check: { type: 'claude_sessions' } })), code = folder => reportSessions('X', [{ id: 'a', at: Date.now(), state: 'working', folders: [folder], project: 'shop', checkout: repositoryOf(folder)?.folder }], check).sessions[0].checkout;
  assert.match(code(shop), /^[0-9a-f]{12}$/); assert.equal(code(join(shop, 'src/deep')), code(shop)); assert.equal(code('/work/loose'), undefined);
  put(join(dir, 'other/shop/.git/HEAD'), 'ref: refs/heads/feature/cart\n'); assert.notEqual(code(join(dir, 'other/shop')), code(shop), 'two repositories with one name are told apart');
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
  const home = hermesHome(tempDir(t), { jobs: [{ id: 'a1', name: 'daily report', enabled: true }, { id: 'b2', name: 'paused job', enabled: false, paused_at: new Date(Date.now() - 3 * HOUR).toISOString() }, { id: 'c3', name: 'new job', enabled: true }],
    runs: [['a1', 'failed', 5 * HOUR], ['a1', 'completed', HOUR], ['b2', 'failed', HOUR]], incidents: [['a1', 'closed'], ['b2']], answers: { a1: 'All good for bob@example.com', b2: '[CRON_FAILURE]' } });
  hermesHome(home, { profile: 'social', jobs: [{ id: 'd4', name: 'daily report', enabled: true }], runs: [['d4', 'completed', 2 * HOUR]] });
  const digest = () => createHash('sha256').update(readFileSync(join(home, 'cron/executions.db'))).digest('hex'), before = digest(), files = readdirSync(join(home, 'cron')).join();
  const result = await run({ type: 'hermes', home, fail_patterns: ['not logged in'] });
  assert.equal(result.ok, true, result.summary);
  assert.equal(result.summary, 'Gateway running. 3 jobs on: daily report completed 1.0 h ago; new job never ran; social/daily report completed 2.0 h ago. 1 switched off: paused job 3.0 h ago');
  assert.deepEqual([result.meta.now.state, result.meta.now.doing, Math.round((Date.now() - Date.parse(result.meta.now.at)) / MIN)], ['idle', 'Last ran daily report (completed)', 60]);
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
  const polled = await run({ type: 'hermes', home }, 'activity', Date.now() + MIN);
  assert.deepEqual(polled.meta.now, result.meta.now, 'a poll cannot move the start time forward');
  assert.doesNotMatch(JSON.stringify(result), /SPOKEN/);
  assert.equal((await run({ type: 'hermes', home, fail_patterns: ['not logged in'] })).key, result.key, 'the same state is not news');
  const stopped = hermesHome(tempDir(t), { gateway: { gateway_state: 'stopped' } });
  assert.match((await run({ type: 'hermes', home: stopped })).summary, /the gateway is stopped.*No scheduled jobs/);
  const older = tempDir(t); put(join(older, 'cron/jobs.json'), JSON.stringify({ jobs: [{ id: 'a', name: 'a', last_status: 'error', last_run_at: new Date().toISOString() }, { id: 'b', name: 'b', last_status: 'ok', last_run_at: new Date().toISOString() }] }));
  assert.match((await run({ type: 'hermes', home: older })).summary, /^Gateway not started yet\. Problems: a failed\./, 'without a run history, the job list decides');
});

test('Hermes owns the live run and keeps its previous result separate from Grok Bot', async t => {
  const dir = tempDir(t), log = put(join(dir, 'daemon.log'), 'connected after 1 ms');
  const home = hermesHome(dir, { jobs: [{ id: 'a', name: 'publish' }, { id: 'b', name: 'review' }],
    runs: [['a', 'completed', MIN], ['a', 'running', 30000], ['b', 'claimed', 10000]], answers: { a: 'Previous result' } });
  const check = { type: 'grok_bot', log, transcripts: false, hermes_home: home, outputs: [{ name: 'publish', hermes_job: 'a' }], summary: true };
  const grok = await run(check), active = await run({ type: 'hermes', home, summary: true });
  assert.equal(grok.meta.now.state, 'idle');
  assert.doesNotMatch(JSON.stringify(grok), /Previous result/);
  assert.doesNotMatch(JSON.stringify(active), /Previous result/);
  assert.equal(active.meta.now.doing, 'Running publish', 'a new claim cannot hide a running job');
  const db = new DatabaseSync(join(home, 'cron/executions.db')), start = new Date().toISOString();
  let waiting;
  try {
    db.exec("UPDATE executions SET status = 'completed' WHERE status = 'running'");
    waiting = await run({ type: 'hermes', home });
    assert.equal(waiting.meta.now.state, 'waiting');
    assert.match(waiting.meta.now.doing, /review/);
    db.prepare("UPDATE executions SET status = 'running', started_at = ? WHERE job_id = 'b'").run(start);
  } finally { db.close(); }
  const running = await run({ type: 'hermes', home });
  assert.deepEqual(running.meta.now, { state: 'working', doing: 'Running review', at: start });
  assert.notEqual(running.key, waiting.key);
  put(join(home, 'cron/output/a/2026-01-02_00-00-00.md'), '## Job\n## Response\nOld answer', HOUR);
  assert.doesNotMatch(JSON.stringify(await run(check)), /Old answer/, 'a silent run cannot inherit an older result');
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
  assert.match(full.summary, /Latest answer from review: All reviewed$/, 'the latest output wins regardless of configuration order');
  put(join(cache, 'fresh.blob'), JSON.stringify({ value: { entries: [{ timestampMs: now, message: { content: 'SPOKEN'.repeat(16) } }] } }));
  const fresh = await run(check);
  assert.deepEqual(fresh.meta.now, { state: 'idle', doing: 'Last message', at: new Date(now).toISOString() });
  const path = put(join(dir, 'done.md'), 'Completed');
  const done = await run({ ...check, transcripts: false, outputs: [{ name: 'last', path }] });
  assert.equal(done.meta.now.state, 'idle', 'a recent result does not mean a task is running');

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
