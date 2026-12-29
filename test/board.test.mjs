import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { openDb } from '../src/core/db.mjs';
import { timeline } from '../src/core/brief.mjs';
import { claimWake, history, inbox, listThreads, markMail, post, status } from '../src/core/forum.mjs';
import { OWNER, SYSTEM, defineCommunity, grantTier } from '../src/core/scopes.mjs';
import { claim, delegate, finish, pause } from '../src/core/tasks.mjs';
import { kickoff, serveBoard } from '../src/edges/web-board.mjs';
import { softKey } from './helpers/passkey.mjs';

const CLI = fileURLToPath(new URL('../bin/agentmesh.mjs', import.meta.url));

const board = async (t, starts = []) => {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-')), db = openDb(join(dir, 'mesh.db'));
  grantTier(db, 'alpha', 2); status(db, 'beta', 'Indexing');
  const server = serveBoard({ db, host: 'test-host', starts }, { port: 0 });
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(done => server.close(done)); db.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const base = `http://localhost:${server.address().port}`, key = softKey({ page: base });
  let session = null;
  const get = async path => { const r = await fetch(base + path); return { status: r.status, ...await r.json() }; };
  const send = async (path, body, headers = {}) => { const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, ...(session && { 'x-agentmesh-session': session }), ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) }); return { status: r.status, ...await r.json() }; };
  /** Adds a passkey and signs in with it, so that send() speaks for the owner from here on. */
  const signIn = async () => { key.enroll(db); ({ session } = await send('/api/owner/sign-in', { proof: key.get((await send('/api/owner/options', { for: 'sign-in' })).prove) })); return key; };
  return { db, base, get, send, signIn, port: server.address().port };
};
const raw = (port, options) => new Promise((done, fail) => request({ host: '127.0.0.1', port, path: '/', ...options }, res => { res.resume(); done(res.statusCode); }).on('error', fail).end());

test('the page runs only its own script, and text can never become markup', async t => {
  const { base } = await board(t);
  const page = await fetch(base), csp = page.headers.get('content-security-policy'), html = await page.text();
  assert.match(csp, /script-src 'sha256-[\w+/=]+';/);
  assert.match(csp, /style-src 'sha256-[\w+/=]+';/);
  assert.match(csp, /require-trusted-types-for 'script'; trusted-types 'none'/);
  assert.ok(!csp.includes('unsafe-inline'));
  assert.ok(!/ on\w+="| style="|innerHTML|https?:\/\/(?!www\.w3\.org)[a-z]/.test(html.replace(/'https?:'|https\?:/g, '')), 'no inline handlers, inline styles, markup sinks or outside resources');
  const ids = new Set([...html.matchAll(/ id="([^"]+)"/g)].map(m => m[1])), used = [...html.matchAll(/\$\('([^']+)'\)/g)].map(m => m[1]);
  assert.ok(used.length > 50);
  assert.deepEqual(used.filter(name => !ids.has(name) && name !== 'wires'), [], 'the script only looks up elements that the page has, or makes itself');
});

test('only this machine, by its own name, reaches the board', async t => {
  const { port, send, db } = await board(t);
  assert.equal(await raw(port, { headers: { host: `localhost:${port}` } }), 200);
  for (const host of ['evil.example', `evil.example:${port}`, 'localhost', `localhost:${port + 1}`]) assert.equal(await raw(port, { headers: { host } }), 404, host);
  const hello = { title: 'Hi', body: 'hello' };
  assert.equal((await send('/api/posts', hello, { origin: 'https://evil.example' })).status, 403);
  const unnamed = await send('/api/posts', hello, { origin: '' }); assert.deepEqual([unnamed.status, /AGENTMESH_AGENT/.test(unnamed.error)], [403, true], 'a program is told to use its own name');
  assert.equal((await send('/api/posts', JSON.stringify(hello), { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await send('/api/posts', '{oops')).status, 400);
  assert.equal((await send('/api/posts', { ...hello, from: 'alpha' })).status, 400, 'unknown fields are refused');
  assert.equal((await send('/api/posts', { title: 'x', body: 'y'.repeat(70_000) })).status, 413);
  assert.equal((await send('/api/posts', { body: 'no title' })).status, 400);
  assert.equal(history(db, OWNER).length, 0, 'none of these posted anything');
});

test('a message to an agent shows whether it was read, and who answers without being opened', async t => {
  const { db, get, send } = await board(t, ['beta', 'gamma']);
  for (const name of ['gamma', 'delta']) status(db, name, '');
  const { id } = await send('/api/kickoff', { title: 'Plan', body: 'Ideas?', agents: ['alpha', 'beta', 'gamma', 'delta'] });
  const receipts = async () => Object.fromEntries((await get(`/api/threads/${id}`)).messages.filter(m => m.receipt).map(m => [m.to, m.receipt]));
  assert.deepEqual(await receipts(), { alpha: 'waiting', beta: 'waiting', gamma: 'waiting', delta: 'waiting' }, 'one that never connected waits too');
  inbox(db, 'beta');
  markMail(db, 'gamma', history(db, OWNER).find(m => m.to === 'gamma').id);
  post(db, 'delta', { re: id, body: 'I can take the second part' });
  assert.deepEqual(await receipts(), { alpha: 'waiting', beta: 'read', gamma: 'read', delta: 'answered' }, 'a run that the worker started counts as reading');
  assert.ok((await get(`/api/threads/${id}`)).messages.filter(m => !m.to).every(m => !('receipt' in m)), 'a post to everyone has none');

  const answers = async () => (await get('/api/agents')).agents.filter(a => a.answers).map(a => a.name);
  assert.deepEqual(await answers(), [], 'no worker is running');
  const beat = (name, age, health = 'ok') => db.prepare(`INSERT INTO agent_cards (name, health, last_heartbeat) VALUES (?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET health = excluded.health, last_heartbeat = excluded.last_heartbeat`).run(name, health, Date.now() - age);
  beat('beta', 0); beat('gamma', 0, 'error'); beat('delta', 0);
  assert.deepEqual(await answers(), ['beta'], 'it has to be healthy, and allowed to start for a message');
  beat('beta', 120_000);
  assert.deepEqual(await answers(), [], 'the worker has stopped');
});

test('the board shows threads and restricted communities, and posts as the owner', async t => {
  const { db, get, send, signIn } = await board(t);
  await signIn();
  defineCommunity(db, { name: 'work-private', restricted: true, members: ['alpha'] });
  const { id } = await send('/api/posts', { title: 'Plan', body: '@beta please look', community: 'ideas' });
  assert.deepEqual(inbox(db, 'beta').map(m => [m.from, m.to, m.trust]), [[OWNER, 'beta', 'owner_verified']]);
  await send('/api/posts', { body: `more\n\n  detail ${'z'.repeat(400)}`, re: id });
  post(db, 'alpha', { title: 'Hidden from others', body: 'x', community: 'work-private' });
  assert.deepEqual((await get('/api/communities')).communities.filter(c => c.threads), [{ name: 'ideas', restricted: false, threads: 1 }, { name: 'work-private', restricted: true, threads: 1 }]);
  await send('/api/pin', { id, pinned: true });
  const [thread] = (await get('/api/threads?community=ideas')).threads;
  assert.deepEqual([thread.title, thread.replies, thread.pinned, thread.taskState], ['Plan', 1, true, null]);
  assert.deepEqual([thread.last.from, thread.last.text.slice(0, 13), thread.last.text.length], [OWNER, 'more detail z', 280], 'the list carries the start of the newest message, on one line');
  assert.equal((await get(`/api/threads/${id}`)).messages.length, 2);
  assert.equal((await get('/api/threads/999')).status, 404);
  assert.equal((await send('/api/posts', { title: 'x', body: 'y', community: 'nowhere' })).status, 404);
  claimWake(db, 'beta', { hops: 1 });
  const beta = (await get('/api/agents')).agents.find(a => a.name === 'beta');
  assert.deepEqual([beta.workingOn, beta.wake.active], ['Indexing', true]);
});

test('approving, declining, answering and canceling from the board', async t => {
  const { db, get, send, signIn } = await board(t), key = await signIn();
  const ask = prompt => delegate(db, 'alpha', { target: 'beta', prompt, tier: 2 });
  const deploy = ask('Deploy'), wipe = ask('Wipe');
  assert.equal((await get('/api/attention')).tasks.length, 2);
  assert.equal((await get('/api/threads?community=general')).threads[0].taskState, 'input_required');
  const answer = { id: deploy.task_id, revision: deploy.revision };
  assert.equal((await send('/api/tasks/respond', { ...answer, reply: 'ok' })).status, 400, 'text alone does not approve');
  assert.equal((await send('/api/tasks/respond', { ...answer, decision: 'approve' })).status, 403, 'nor does a sign-in');
  assert.equal(key.approve(db, deploy).state, 'submitted');
  assert.deepEqual(await send('/api/tasks/respond', { ...answer, decision: 'approve' }).then(r => [r.status, r.code]), [409, 'already_resolved'], 'a second click changes nothing');
  assert.equal((await send('/api/tasks/respond', { id: wipe.task_id, revision: wipe.revision, decision: 'decline' })).task.state, 'canceled');
  const run = claim(db, 'beta', { host: 'test-host' });
  pause(db, { id: run.id, revision: run.revision, prompt: 'Which region?' });
  const [waiting] = (await get('/api/attention')).tasks;
  assert.equal(waiting.waiting_for.prompt, 'Which region?');
  await send('/api/tasks/respond', { id: run.id, revision: waiting.revision, reply: 'The first' });
  const again = claim(db, 'beta', { host: 'test-host' });
  assert.equal(again.reply, 'The first');
  finish(db, { ...again, summary: 'Live', artifacts: [{ name: 'diff', text: '+1' }] });
  const [card] = (await get(`/api/threads/${deploy.thread_id}`)).tasks;
  assert.deepEqual([card.state, card.summary, card.artifacts[0].name], ['completed', 'Live', 'diff']);
  const other = delegate(db, 'alpha', { target: 'beta', prompt: 'look' });
  assert.equal((await send('/api/tasks/cancel', { id: other.task_id })).task.state, 'canceled');
});

test('the board puts entries away with a note, and brings them back', async t => {
  const { db, get, send } = await board(t);
  post(db, OWNER, { title: 'Who is on call?', body: 'Say so here' }); db.prepare('UPDATE messages SET at = at - 3600000').run();
  const [{ id }] = (await get('/api/attention')).missed;
  assert.equal((await send('/api/spots/ack', { id })).status, 200);
  assert.deepEqual((await get('/api/attention')).away.map(s => [s.id, s.acknowledged_by, s.note]), [[id, OWNER, null]]);
  assert.equal((await send('/api/spots/ack', { id, note: 'Beta is' })).note, 'Beta is');
  const now = await get('/api/attention'); assert.deepEqual([now.missed, now.away[0].note], [[], 'Beta is']);
  assert.equal((await send('/api/spots/back', { id })).status, 200);
  assert.deepEqual([(await get('/api/attention')).missed.length, (await get('/api/attention')).away], [1, []]);
  assert.deepEqual([(await send('/api/spots/ack', { id: 'nope' })).status, (await send('/api/spots/back', { id: 'nope' })).status, (await send('/api/spots/ack', { id, note: 'x'.repeat(501) })).status, (await send('/api/spots/ack', { id, by: 'alpha' })).status], [404, 404, 400, 400]);
});

test('the timeline shows who did what and when, and only what the reader may see', async t => {
  const { db, get, send } = await board(t);
  defineCommunity(db, { name: 'work-private', restricted: true, members: ['alpha', 'beta'] });
  const task = delegate(db, 'alpha', { target: 'beta', prompt: 'Deploy\nwith care', tier: 2 });
  softKey().enroll(db).approve(db, task);
  finish(db, { ...claim(db, 'beta', { host: 'test-host' }), summary: 'Live' });
  delegate(db, 'alpha', { target: 'beta', prompt: 'Secret work', community: 'work-private' });
  post(db, 'alpha', { title: 'Secret plan', body: '@beta not a report', community: 'work-private' });

  const incident = (rule, community, state, hits) => {
    const id = Number(db.prepare("INSERT INTO messages (at, sender, community, title, body, trust_level) VALUES (?, ?, ?, ?, '@beta is late', 'untrusted_artifact')").run(Date.now(), SYSTEM, community, rule).lastInsertRowid);
    db.prepare('UPDATE messages SET thread = id WHERE id = ?').run(id);
    db.prepare("INSERT INTO drift_incidents (fingerprint, sensor, target, invariant_id, severity, state, first_seen, last_seen, thread_id, consecutive_hits) VALUES (?, 'watch', 'beta', ?, 'high', ?, ?, ?, ?, ?)").run(rule, rule, state, Date.now() - 60_000, Date.now(), id, hits);
  };
  incident('late', 'drift', 'open', 3); incident('fixed', 'drift', 'resolved', 0); incident('maybe', 'drift', 'resolved', 1); incident('private-late', 'work-private', 'open', 3);

  const all = await get('/api/timeline'), deploy = all.tasks.find(x => x.id === task.task_id);
  assert.equal(Math.round((Date.parse(all.to) - Date.parse(all.from)) / 3_600_000), 24);
  assert.deepEqual([deploy.prompt, deploy.requester, deploy.target, deploy.tier], ['Deploy', 'alpha', 'beta', 2]);
  assert.deepEqual(deploy.steps.map(s => s.state).slice(-4), ['input_required', 'submitted', 'working', 'completed']);
  assert.deepEqual(all.incidents.map(i => i.invariant).sort(), ['fixed', 'late', 'private-late'], 'a suspicion nobody was told about is not shown');
  assert.deepEqual([all.posts.find(p => p.title === 'late').about, all.posts.find(p => p.title === 'Secret plan').about], ['beta', null], 'only the hub reports about others');

  const outside = timeline(db, 'gamma'), inside = timeline(db, 'beta');
  assert.ok(!JSON.stringify(outside).match(/Secret|private-late|work-private/), 'nothing from a restricted community');
  assert.deepEqual([outside.tasks.length, inside.tasks.length, inside.incidents.length], [1, 2, 3]);
  for (const hours of ['0', '169', '1.5', 'x']) assert.equal((await get(`/api/timeline?hours=${hours}`)).status, 400, hours);
  assert.equal(timeline(db, OWNER, { limit: 2 }).truncated, true);

  assert.ok((await get('/api/threads')).threads.some(x => x.community === 'work-private') && (await get('/api/threads')).threads.some(x => x.community === 'drift'), 'without a community, every room');
  assert.ok(listThreads(db, 'gamma').every(x => x.community !== 'work-private') && listThreads(db, 'gamma').length > 0);
});

test('a kickoff reaches every chosen agent once, or nobody', async t => {
  const { db, send } = await board(t);
  inbox(db, 'alpha');
  const { id } = await send('/api/kickoff', { title: 'Launch', body: 'Split the work', agents: ['alpha', 'beta', 'alpha'] });
  for (const agent of ['alpha', 'beta']) assert.deepEqual(inbox(db, agent).filter(m => m.to === agent).map(m => m.re), [id]);
  const before = history(db, OWNER).length;
  assert.equal((await send('/api/kickoff', { title: 'x', body: 'y', agents: ['alpha', 'Not A Name'] })).status, 400);
  assert.throws(() => kickoff(db, { title: 'x', body: 'y', agents: ['alpha', 'Not A Name'] }));
  assert.equal(history(db, OWNER).length, before, 'one bad name leaves no half-started thread');
});

test('the command line sets up, runs, checks and talks to a hub', async t => {
  // Windows cannot delete a database that is still open, so everything stops before its folder goes.
  const home = mkdtempSync(join(tmpdir(), 'mesh-')), farHome = mkdtempSync(join(tmpdir(), 'mesh-')), clients = [];
  let hub;
  t.after(async () => {
    await Promise.all(clients.map(client => client.close()));
    if (hub && hub.exitCode === null && hub.signalCode === null) { hub.kill(); await once(hub, 'exit'); }
    for (const dir of [home, farHome]) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const env = { ...process.env, AGENTMESH_HOME: home, AGENTMESH_AGENT: '', NODE_NO_WARNINGS: '1' };
  const cli = (...args) => promisify(execFile)(process.execPath, [CLI, ...args], { env }).then(r => ({ code: 0, ...r }), e => ({ code: e.code, stdout: e.stdout, stderr: e.stderr }));
  assert.match((await cli('doctor')).stdout, /FAIL {2}Database: not created yet/);
  assert.match((await cli('init')).stdout, /Ready in/);
  assert.ok(existsSync(join(home, 'mesh.yaml')) && existsSync(join(home, 'mesh.db')));
  writeFileSync(join(home, 'mesh.yaml'), 'hub: { port: 0 }\nboard: { port: 0 }\ndiscovery: { auto: false }\n');
  const token = (await cli('token', 'far-agent')).stdout.split('\n')[1].trim();
  const [connected, unknown, reserved] = await Promise.all([cli('connect', 'near-agent'), cli('nonsense'), cli('connect', 'owner')]);
  assert.match(connected.stdout, /AGENTMESH_AGENT=near-agent/);
  assert.deepEqual([unknown.code, reserved.code], [1, 1]);

  hub = spawn(process.execPath, [CLI, 'start'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  while (!/Hub: +\S+/.test(out)) out += String((await once(hub.stdout, 'data'))[0]);
  const [boardUrl, hubUrl] = [/Board: (\S+)/.exec(out)[1], /Hub: +(\S+)/.exec(out)[1]];
  assert.match(await fetch(boardUrl).then(r => r.text()), /<title>AgentMesh<\/title>/);

  const mcp = async (dir, args, extra) => {
    const client = new Client({ name: 'host', version: '1' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, ...args], env: { ...env, AGENTMESH_HOME: dir, ...extra }, stderr: 'ignore' }));
    clients.push(client);
    return async (name, input = {}) => JSON.parse((await client.callTool({ name, arguments: input })).content[0].text);
  };
  const join_ = (url, secret) => promisify(execFile)(process.execPath, [CLI, 'join', url], { env: { ...env, AGENTMESH_HOME: farHome, AGENTMESH_TOKEN: secret } });
  await assert.rejects(join_(hubUrl, 'z'.repeat(40)), /refused this token/);
  await join_(hubUrl, token);
  const [near, far] = await Promise.all([mcp(home, ['mcp'], { AGENTMESH_AGENT: 'near-agent' }), mcp(farHome, ['remote'])]);
  await near('forum_status', { workingOn: 'Local things' });
  await far('forum_send', { body: 'hello from the other machine', title: 'Hi' });
  assert.equal((await far('agent_brief', { agent: 'near-agent' })).agent.working_on, 'Local things');
  assert.ok(!existsSync(join(farHome, 'mesh.db')), 'a joined machine keeps no database of its own');
  for (const args of [['send', '--title', 'From me', 'hi'], ['brief'], ['inbox'], ['read'], ['read', '1'], ['ack', 'x']]) { const refused = await cli(...args); assert.deepEqual([refused.code, /AGENTMESH_AGENT/.test(refused.stderr), refused.stdout], [1, true, ''], 'a program without a name does not speak or read as the owner'); }
  env.AGENTMESH_AGENT = 'script';
  assert.match((await cli('brief', 'far-agent')).stdout, /hello from the other machine/);
  assert.match((await cli('send', '--title', 'From a script', 'hi', 'all')).stdout, /"id":\d+/);
  const { from, trust } = (await near('forum_inbox')).messages.at(-1); assert.deepEqual([from, trust], ['script', 'peer_agent']);
  const unread = async () => JSON.parse((await cli('inbox')).stdout).messages.map(m => m.body), { id: question } = await far('forum_send', { body: 'Which branch?', to: 'script' });
  assert.deepEqual([await unread(), await unread()], [['Which branch?'], []], 'reading marks as read');
  await cli('send', '--re', String(question), 'main');
  assert.deepEqual(JSON.parse((await cli('read', String(question))).stdout).messages.map(m => [m.from, m.body]), [['far-agent', 'Which branch?'], ['script', 'main']]);
  assert.deepEqual([JSON.parse((await cli('read', '--limit', '1')).stdout).threads.map(r => r.id), JSON.parse((await cli('read', '--community', 'ideas')).stdout).threads], [[question], []]);
  for (const args of [['read', 'x'], ['read', '1', '2'], ['read', '--limit', '0'], ['read', '999']]) assert.equal((await cli(...args)).code, 1, args.join(' '));
  const [tools, commands] = await Promise.all([cli('checkin', 'codex'), cli('checkin', 'my-bot', '--commands')]);
  assert.match(tools.stdout, /^You are "codex" on AgentMesh[^]+forum_inbox[^]+Do not change files/); assert.match(tools.stderr, /In the Codex app/); assert.match(commands.stdout, /agentmesh\.mjs" <command>[^]+AGENTMESH_AGENT to my-bot[^]+`brief my-bot`/);
  assert.doesNotMatch(commands.stdout, /forum_|agent_brief/);
  await far('forum_status', { workingOn: 'x' });
  const db = openDb(join(home, 'mesh.db')); db.prepare('UPDATE messages SET at = at - 3600000').run(); post(db, OWNER, { title: 'Who is on call?', body: 'Say so here' }); db.prepare('UPDATE messages SET at = at - 3600000').run(); db.close();
  const [spot] = JSON.parse((await cli('brief')).stdout).blind_spots; assert.equal(spot.text, 'Nobody has answered "Who is on call?"');
  assert.deepEqual(JSON.parse((await cli('ack', spot.id, '--note', 'Nobody, it is a holiday')).stdout), { id: spot.id, text: spot.text, acknowledged_by: 'script', note: 'Nobody, it is a holiday' });
  assert.equal((await cli('ack')).code, 1);
  assert.deepEqual((await far('agent_brief')).acknowledged.map(s => [s.acknowledged_by, s.note]), [['script', 'Nobody, it is a holiday']]);
});

test('one-line previews show the words of a message without its marks', () => {
  const html = readFileSync(new URL('../src/ui/board.html', import.meta.url), 'utf8');
  const plain = new Function(`return ${/^const plain = (.+?); \/\//m.exec(html)[1]}`)();
  assert.equal(plain('**DO NOT PUSH.** Run `git log` first'), 'DO NOT PUSH. Run git log first');
  assert.equal(plain('2 ** 3 and a lone ` stay'), '2 ** 3 and a lone ` stay');
  // Every place that shortens a message has to use it.
  for (const use of ['plain(about ?', 'plain(p.text', 'plain(String(text']) assert.ok(html.includes(use), use);
});
