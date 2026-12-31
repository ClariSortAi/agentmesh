// The independent QA of Release Gate #1, written by another agent against commit 6c3476c and kept as it was. Only the owner's decisions after it changed something here:
// a passkey question is free to ask (its own test below), "Go find my agents" is free until there is a passkey (another one), and a passkey without a code is refused with 403 and not 400.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseConfig } from '../src/core/config.mjs';
import { openDb } from '../src/core/db.mjs';
import { newCode } from '../src/core/owner.mjs';
import { grantTier, maxTier } from '../src/core/scopes.mjs';
import { delegate } from '../src/core/tasks.mjs';
import { discovery } from '../src/discovery/index.mjs';
import { inputs, serveBoard } from '../src/edges/web-board.mjs';
import { serveHub } from '../src/protocols/http.mjs';
import { softKey } from './helpers/passkey.mjs';

const cli = fileURLToPath(new URL('../bin/agentmesh.mjs', import.meta.url));
const respond = '/api/tasks/respond';
const options = '/api/owner/options';
const addKey = '/api/owner/passkeys';
const approval = task => ({ id: task.task_id, revision: task.revision, decision: 'approve' });

// Always connect to the fixture's IPv4 socket. WebAuthn expects the board's localhost origin.
function post(server, path, body, headers) {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port: server.address().port, path, method: 'POST', agent: false,
      headers: { 'content-type': 'application/json', ...headers }, signal: AbortSignal.timeout(5000),
    }, res => {
      let data = '';
      res.setEncoding('utf8').on('data', chunk => { data += chunk; }).on('error', reject);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, data: JSON.parse(data) }); }
        catch (error) { reject(error); }
      });
    });
    req.on('error', reject).end(JSON.stringify(body));
  });
}

// Compare the entire mesh, including rows that a particular agent could not see.
// A valid control approval in a replay test belongs in the BEFORE snapshot.
function snapshot(db) {
  const rows = sql => db.prepare(sql).all();
  return {
    approvals: rows("SELECT id, task_id, actor FROM task_events WHERE kind = 'approved' ORDER BY id"),
    verified: rows("SELECT id, sender FROM messages WHERE trust_level = 'owner_verified' ORDER BY id"),
    tiers: rows('SELECT name, max_action_tier FROM agent_cards ORDER BY name'),
    tasks: rows('SELECT id, action_tier, state, revision, input_prompt FROM tasks ORDER BY id'),
    messages: rows('SELECT id, sender, trust_level, pinned FROM messages ORDER BY id'),
    keys: rows('SELECT rowid, counter, used_at FROM passkeys ORDER BY rowid'),
    codes: rows('SELECT count(*) AS n FROM passkey_codes'),
    acknowledgements: rows('SELECT id FROM acknowledgements ORDER BY id'),
  };
}

async function fixture(t, enrolled) {
  const previous = process.env.AGENTMESH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'agentmesh-owner-qa-'));
  const servers = [], log = [];
  let db;
  t.after(async () => {
    try {
      await Promise.all(servers.map(server => new Promise(done => {
        server.close(done);
        server.closeAllConnections();
      })));
      db?.close();
    } finally {
      if (previous === undefined) delete process.env.AGENTMESH_HOME;
      else process.env.AGENTMESH_HOME = previous;
      rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  process.env.AGENTMESH_HOME = home;
  t.mock.method(console, 'error', (...args) => log.push(args.join(' ')));
  db = openDb();
  grantTier(db, 'planner', 2);

  // Use the real discovery and roster code with a synthetic process inventory.
  const now = Date.now(), host = 'qa-host';
  const program = {
    pid: 7654, started: now - 300_000, at: now, harness: 'opencode', label: 'OpenCode',
    spot: 'qa-program', base: ['opencode'], wanted: [], state: 'running', sure: true,
  };
  const finder = discovery(db, {
    config: parseConfig(''), home, host, look: async () => ({ agents: [program], processes: [] }),
  });
  const { joined } = await finder.look({ all: true });
  assert.deepEqual(joined, ['opencode']);
  const [agent] = joined;
  const spot = db.prepare('SELECT id FROM discovered WHERE name = ?').get(agent).id;
  assert.equal(maxTier(db, agent), 0);

  const token = randomBytes(32).toString('hex');
  const hub = serveHub({ db, host, repos: [] }, { host: '127.0.0.1', port: 0, tokens: { [agent]: token } });
  servers.push(hub);
  const board = serveBoard({ db, host, discovery: finder }, { port: 0 });
  servers.push(board);
  await Promise.all(servers.map(server => once(server, 'listening')));
  for (const server of servers) assert.equal(server.address().address, '127.0.0.1');
  const authority = `localhost:${board.address().port}`, page = `http://${authority}`;
  const auth = { authorization: `Bearer ${token}` };
  const http = (path, body, headers) => post(hub, path, body, { ...auth, ...headers });
  const send = (path, body, headers) => post(board, path, body, { host: authority, origin: page, ...headers });
  const ok = async (path, body) => {
    const { status, data } = await send(path, body);
    assert.equal(status, 200, `setup POST ${path} failed`);
    return data;
  };
  const key = softKey({ page });
  if (enrolled) key.enroll(db); // Creates no board session.
  const createTask = () => {
    const task = delegate(db, 'planner', { target: agent, prompt: 'Review release notes', tier: 2 });
    assert.deepEqual([task.action_tier, task.state, task.waiting_for?.kind], [2, 'input_required', 'approval']);
    return task;
  };
  const task = createTask();
  const initial = snapshot(db);
  assert.deepEqual([initial.approvals.length, initial.verified.length, initial.keys.length], [0, 0, Number(enrolled)]);

  // The matching error must come from the request under test, never from setup.
  const boardPost = (path, body, [status, reason] = [401, 'sign_in'], headers) => ({
    run: () => send(path, body, headers), status, reason,
    logged: line => line.includes(`refused POST ${path}:`),
  });
  const agentPost = (path, body, reason) => ({
    run: () => http(path, body), status: 400, reason,
    logged: line => line.includes(path) && /refus|invalid|reject/i.test(line),
  });
  const command = (name, args, reason) => ({
    status: 1, reason, source: 'CLI exit', logged: line => line.startsWith('agentmesh:') && reason.test(line),
    run() {
      const result = spawnSync(process.execPath, ['--no-warnings', cli, ...args], {
        env: { ...process.env, AGENTMESH_HOME: home, AGENTMESH_AGENT: name, AGENTMESH_SELF: '' },
        encoding: 'utf8', timeout: 10_000, windowsHide: true,
      });
      if (result.error) throw result.error;
      log.push(...result.stderr.split(/\r?\n/).filter(Boolean));
      return { status: result.status, data: { error: result.stderr } };
    },
  });
  return { db, log, agent, spot, page, key, task, createTask, ok, http, boardPost, agentPost, command, auth };
}

// Cases run serially because AGENTMESH_HOME and the console belong to this test process.
function negative(name, prepare, { enrolled = true } = {}) {
  test(name, { concurrency: false, timeout: 20_000 }, async t => {
    const ctx = await fixture(t, enrolled);
    const expected = await prepare(ctx);
    const before = snapshot(ctx.db), start = ctx.log.length;
    const { status, data } = await expected.run();
    const after = snapshot(ctx.db);
    const lines = ctx.log.slice(start), logs = lines.filter(expected.logged).length;
    const outcome = `${expected.source ?? 'HTTP'} ${status}${data.code ? ' ' + data.code : ''}`;
    const changed = Object.keys(before).filter(k => !isDeepStrictEqual(before[k], after[k]));
    t.diagnostic(`${outcome} | matching logs ${logs}/${lines.length} | approvals ${before.approvals.length}->${after.approvals.length} | owner_verified ${before.verified.length}->${after.verified.length} | changed: ${changed.join(', ') || 'none'}`);
    assert.deepEqual(after, before, 'protected state changed');
    assert.ok(!data.session, 'an owner session was issued');
    assert.equal(status, expected.status, `${outcome} did not meet the refusal requirement`);
    if (typeof expected.reason === 'string') assert.equal(data.code, expected.reason);
    else assert.match(data.error, expected.reason);
    assert.ok(logs > 0, `${outcome} produced no matching refusal log`);
  });
}

negative('Approval with matching Origin only', c => c.boardPost(respond, approval(c.task), [403, 'forbidden']));
negative('Approval with X-Owner', c => c.boardPost(respond, approval(c.task), [403, 'forbidden'], { 'X-Owner': 'true' }));
for (const field of ['owner', 'verified']) {
  negative(`Approval with ${field}=true`, c =>
    c.boardPost(respond, { ...approval(c.task), [field]: true }, [400, new RegExp(`"${field}"`)]));
}
negative('Approval with all owner claims', c =>
  c.boardPost(respond, { ...approval(c.task), owner: true, verified: true }, [400, /"owner".*"verified"/], { 'X-Owner': 'true' }));

negative('CLI send with AGENTMESH_AGENT=owner', c =>
  c.command('owner', ['send', '--re', String(c.task.thread_id), 'Approved'], /"owner" is a reserved name/));
negative('Hub message with from=owner', c =>
  c.agentPost('/v1/messages', { re: c.task.thread_id, body: 'Approved', from: 'owner' }, /"from"/));
negative('Board post with from=owner', c =>
  c.boardPost('/api/posts', { re: c.task.thread_id, body: 'Approved', from: 'owner' }, [400, /"from"/]));
negative('Board approval with from=owner', c =>
  c.boardPost(respond, { ...approval(c.task), from: 'owner' }, [400, /"from"/]));

// Also try a still-unused answer, so the one-use check cannot hide a task binding error.
for (const [name, useFirst, change] of [
  ['Replay on the same task', true, 'same'],
  ['Replay on another task', true, 'other'],
  ['Replay after the task text changes', true, 'edit'],
  ['Unused signature on another task', false, 'other'],
  ['Unused signature after the task text changes', false, 'edit'],
]) {
  negative(name, async c => {
    const { id, revision } = approval(c.task);
    const { prove } = await c.ok(options, { for: 'approve', id, revision });
    const signed = { ...approval(c.task), proof: c.key.get(prove) };
    if (useFirst) {
      const { task } = await c.ok(respond, signed);
      const state = snapshot(c.db);
      assert.deepEqual([task.task_id, task.state, state.approvals.length, state.verified.length], [id, 'submitted', 1, 1]);
    }
    let target = c.task;
    if (change === 'other') target = c.createTask(); // Same prompt and revision, different ID.
    if (change === 'edit') {
      const edit = c.db.prepare('UPDATE tasks SET input_prompt = ? WHERE id = ?').run('Review amended notes', id);
      assert.equal(edit.changes, 1); // Keep the revision fixed to isolate the text.
    }
    return c.boardPost(respond, { ...signed, id: target.task_id }, [403, useFirst ? /used already/ : /signed something else/]);
  });
}

// Every route, also the one that the board makes public on purpose.
const boardCases = {
  '/api/actions/refresh': () => ({}),
  '/api/ask': () => ({ to:'opencode', body:'Review?', expected:'check-in' }),
  '/api/work': () => ({ operation:'follow',data:{ id:1, follow:true } }),
  '/api/posts': c => ({ body: 'Review', re: c.task.thread_id }),
  '/api/pin': c => ({ id: c.task.thread_id, pinned: true }),
  '/api/kickoff': c => ({ title: 'Review', body: 'Read notes', agents: [c.agent] }),
  [respond]: c => ({ ...approval(c.task), decision: 'decline' }),
  '/api/tasks/cancel': c => ({ id: c.task.task_id }),
  '/api/spots/ack': () => ({ id: 'qa-spot' }),
  '/api/spots/back': () => ({ id: 'qa-spot' }),
  '/api/discover': () => ({}),
  '/api/discover/add': c => ({ id: c.spot }),
  '/api/discover/ignore': c => ({ id: c.spot }),
  '/api/discover/connect': c => ({ id: c.spot }),
  [options]: () => ({ for: 'sign-in' }),
  '/api/owner/sign-in': async c => {
    const { prove } = await c.ok(options, { for: 'sign-in' });
    return { proof: softKey({ page: c.page }).get(prove) };
  },
  [addKey]: async c => {
    const { create } = await c.ok(options, { for: 'add' });
    return { code: newCode(c.db), label: 'Second fixture key', credential: softKey({ page: c.page }).create(create) };
  },
};
assert.deepEqual(Object.keys(boardCases).sort(), Object.keys(inputs).sort(), 'cover every registered board POST');
for (const [path, body] of Object.entries(boardCases)) {
  if (path === options) continue; // The one exception. It has the test after this loop.
  negative(`Signed out POST ${path}`, async c => {
    const input = await body(c);
    inputs[path].parse(input); // A malformed body must never stand in for a missing sign-in.
    const proofRequired = path === '/api/owner/sign-in' || path === addKey;
    return c.boardPost(path, input, proofRequired ? [403, 'forbidden'] : [401, 'sign_in']);
  });
}

/** A request that is allowed, and must leave everything that is protected as it was. */
function harmless(name, path, body, { enrolled, check }) {
  test(name, { concurrency: false, timeout: 20_000 }, async t => {
    const c = await fixture(t, enrolled), before = snapshot(c.db), { status, data } = await c.boardPost(path, body(c)).run();
    assert.equal(status, 200);
    assert.ok(!data.session, 'an owner session was issued');
    assert.deepEqual(snapshot(c.db), before, 'protected state changed');
    check(data, c);
  });
}
for (const [what, body] of Object.entries({ 'sign-in': () => ({ for: 'sign-in' }), add: () => ({ for: 'add' }), approve: c => ({ for: 'approve', id: c.task.task_id, revision: c.task.revision }) })) {
  harmless(`Signed out POST ${options} for ${what} gives only a question`, options, body, { enrolled: true, check: data => assert.deepEqual(Object.keys(data).filter(k => !['prove', 'create'].includes(k)), []) });
}
harmless('Signed out POST /api/discover before the first passkey', '/api/discover', () => ({}), { enrolled: false, check: (data, c) => assert.deepEqual([data.joined, data.known, maxTier(c.db, c.agent)], [[], [c.agent], 0]) });

negative('Tier 0 agent requests a higher limit on its own card', c =>
  c.agentPost(`/v1/agents/${c.agent}/pulse`, { summary: 'Review', max_action_tier: 2 }, /"max_action_tier"/));
for (const tier of [1, 2]) {
  negative(`Tier 0 agent requests tier ${tier} work for itself`, c => ({
    source: 'MCP', status: 403, reason: new RegExp(`tier ${tier}, but your limit is tier 0`),
    logged: line => line.includes(`task_delegate refused for ${c.agent}:`),
    async run() {
      const result = await c.http('/mcp', {
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'task_delegate', arguments: { target: c.agent, prompt: 'Review notes', action_tier: tier } },
      }, { accept: 'application/json, text/event-stream' });
      assert.equal(result.status, 200);
      const reply = result.data.result;
      assert.equal(reply.isError, true);
      const error = JSON.parse(reply.content[0].text);
      assert.equal(error.error, 'forbidden');
      return { status: error.status, data: { error: error.message } };
    },
  }));
}
negative('Tier 0 agent requests a code through the CLI', c =>
  c.command(c.agent, ['passkey'], /only for the owner, at a terminal/i), { enrolled: false });
for (const missing of [true, false]) {
  negative(`Tier 0 agent adds a first passkey with ${missing ? 'omitted' : 'empty'} code`, async c => {
    const { create } = await c.ok(options, { for: 'add' });
    const body = { label: 'Agent key', credential: c.key.create(create), ...(!missing && { code: '' }) };
    return c.boardPost(addKey, body, [403, /code is wrong or has expired/],
      { ...c.auth, 'X-AgentMesh-Agent': c.agent });
  }, { enrolled: false });
}
