import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { openDb } from '../src/core/db.mjs';
import { claimWake, history, inbox, post, status } from '../src/core/forum.mjs';
import { OWNER, defineCommunity, grantTier } from '../src/core/scopes.mjs';
import { claim, delegate, finish, pause } from '../src/core/tasks.mjs';
import { kickoff, serveBoard } from '../src/edges/web-board.mjs';

const CLI = fileURLToPath(new URL('../bin/agentmesh.mjs', import.meta.url));

const board = async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-')), db = openDb(join(dir, 'mesh.db'));
  grantTier(db, 'alpha', 2); status(db, 'beta', 'Indexing');
  const server = serveBoard({ db, host: 'test-host' }, { port: 0 });
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(done => server.close(done)); db.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const base = `http://localhost:${server.address().port}`;
  const get = async path => { const r = await fetch(base + path); return { status: r.status, ...await r.json() }; };
  const send = async (path, body, headers = {}) => { const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) }); return { status: r.status, ...await r.json() }; };
  return { db, base, get, send, port: server.address().port };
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
});

test('only this machine, by its own name, reaches the board', async t => {
  const { port, send, db } = await board(t);
  assert.equal(await raw(port, { headers: { host: `localhost:${port}` } }), 200);
  for (const host of ['evil.example', `evil.example:${port}`, 'localhost', `localhost:${port + 1}`]) assert.equal(await raw(port, { headers: { host } }), 404, host);
  const hello = { title: 'Hi', body: 'hello' };
  assert.equal((await send('/api/posts', hello, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await send('/api/posts', JSON.stringify(hello), { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await send('/api/posts', '{oops')).status, 400);
  assert.equal((await send('/api/posts', { ...hello, from: 'alpha' })).status, 400, 'unknown fields are refused');
  assert.equal((await send('/api/posts', { title: 'x', body: 'y'.repeat(70_000) })).status, 413);
  assert.equal((await send('/api/posts', { body: 'no title' })).status, 400);
  assert.equal(history(db, OWNER).length, 0, 'none of these posted anything');
});

test('the board shows threads and restricted communities, and posts as the owner', async t => {
  const { db, get, send } = await board(t);
  defineCommunity(db, { name: 'work-private', restricted: true, members: ['alpha'] });
  const { id } = await send('/api/posts', { title: 'Plan', body: '@beta please look', community: 'ideas' });
  assert.deepEqual(inbox(db, 'beta').map(m => [m.from, m.to, m.trust]), [[OWNER, 'beta', 'owner_verified']]);
  await send('/api/posts', { body: 'more detail', re: id });
  post(db, 'alpha', { title: 'Hidden from others', body: 'x', community: 'work-private' });
  assert.deepEqual((await get('/api/communities')).communities.filter(c => c.threads), [{ name: 'ideas', restricted: false, threads: 1 }, { name: 'work-private', restricted: true, threads: 1 }]);
  await send('/api/pin', { id, pinned: true });
  const [thread] = (await get('/api/threads?community=ideas')).threads;
  assert.deepEqual([thread.title, thread.replies, thread.pinned, thread.taskState], ['Plan', 1, true, null]);
  assert.equal((await get(`/api/threads/${id}`)).messages.length, 2);
  assert.equal((await get('/api/threads/999')).status, 404);
  assert.equal((await send('/api/posts', { title: 'x', body: 'y', community: 'nowhere' })).status, 404);
  claimWake(db, 'beta', { hops: 1 });
  const beta = (await get('/api/agents')).agents.find(a => a.name === 'beta');
  assert.deepEqual([beta.workingOn, beta.wake.active], ['Indexing', true]);
});

test('approving, declining, answering and canceling from the board', async t => {
  const { db, get, send } = await board(t);
  const ask = prompt => delegate(db, 'alpha', { target: 'beta', prompt, tier: 2 });
  const deploy = ask('Deploy'), wipe = ask('Wipe');
  assert.equal((await get('/api/attention')).tasks.length, 2);
  assert.equal((await get('/api/threads?community=general')).threads[0].taskState, 'input_required');
  const answer = { id: deploy.task_id, revision: deploy.revision };
  assert.equal((await send('/api/tasks/respond', { ...answer, reply: 'ok' })).status, 400, 'text alone does not approve');
  assert.equal((await send('/api/tasks/respond', { ...answer, decision: 'approve' })).task.state, 'submitted');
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
  writeFileSync(join(home, 'mesh.yaml'), 'hub: { port: 0 }\nboard: { port: 0 }\n');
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
  assert.match((await cli('brief', 'far-agent')).stdout, /hello from the other machine/);
  assert.match((await cli('send', '--title', 'From me', 'hi', 'all')).stdout, /"id":\d+/);
  assert.equal((await near('forum_inbox')).messages.at(-1).trust, 'owner_verified');
});
