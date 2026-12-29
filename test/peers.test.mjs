// Agents on other machines: plain HTTP, reports they push, and the commands that set them up.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { agentBrief, listAgents, openIncidents } from '../src/core/brief.mjs';
import { TEMPLATE, applyConfig, loadConfig, loadTokens, parseConfig } from '../src/core/config.mjs';
import { openDb } from '../src/core/db.mjs';
import { history, post } from '../src/core/forum.mjs';
import { OWNER, SYSTEM } from '../src/core/scopes.mjs';
import { listSessions } from '../src/core/sessions.mjs';
import { HARNESS, addPeer, connectText, peerSetup, sensorFor, withPeer } from '../src/core/setup.mjs';
import { delegate } from '../src/core/tasks.mjs';
import { serveHub } from '../src/protocols/http.mjs';
import { assignSensors, reportsOf, startPushing } from '../src/sensors/push.mjs';
import { parseSensor, receivePulse, retire } from '../src/sensors/runner.mjs';

const TOKENS = Object.fromEntries(['alpha', 'guest', 'laptop'].map(name => [name, `${name}-token-`.repeat(4)])), HOUR = 3_600_000;
const SETTINGS = 'communities:\n  - { name: work-private, restricted: true, members: [alpha, laptop] }\nagents:\n  alpha: { tier: 1 }\n  guest: {}\n  laptop: {}\n';
const tempDir = (t, ends = []) => { const dir = mkdtempSync(join(tmpdir(), 'mesh-')); t.after(async () => { for (const end of ends) await end(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }); return dir; };
const until = async (done, what = 'it') => { for (let i = 0; i < 300; i++) { const value = await done(); if (value) return value; await new Promise(r => setTimeout(r, 30)); } assert.fail(`${what} did not happen in time`); };
const mesh = async t => {
  const ends = [], dir = tempDir(t, ends), db = openDb(join(dir, 'mesh.db'));
  applyConfig(db, parseConfig(SETTINGS));
  const server = serveHub({ db, repos: [] }, { tokens: TOKENS, port: 0 });
  await once(server, 'listening');
  ends.push(() => { server.closeAllConnections(); return new Promise(done => server.close(done)); }, () => db.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = me => async (path, body, method = body === undefined ? 'GET' : 'POST') => { const r = await fetch(base + path, { method, headers: me ? { Authorization: `Bearer ${TOKENS[me]}` } : {}, body: typeof body === 'string' || body === undefined ? body : JSON.stringify(body) }); const text = await r.text(); return { status: r.status, ...(text && JSON.parse(text)) }; };
  return { db, dir, base, ends, call };
};

describe('peers', { concurrency: 5 }, () => {

test('a brief over plain HTTP is the same as over MCP, and as limited', async t => {
  const { db, call } = await mesh(t), guest = call('guest'), alpha = call('alpha');
  post(db, 'laptop', { title: 'Open', body: 'Working on the shop' });
  post(db, 'laptop', { title: 'Closed', body: 'Working on acme', community: 'work-private' });
  delegate(db, 'alpha', { target: 'laptop', prompt: 'Fix acme', community: 'work-private' });
  const { status, unread, toYou, ...brief } = await guest('/v1/brief/laptop?hours=2');
  assert.deepEqual([status, unread, toYou], [200, 0, 0], 'someone who just arrived has no backlog');
  const same = value => JSON.parse(JSON.stringify(value), (key, v) => key === 'last_seen' ? undefined : v);
  assert.deepEqual(same(brief), same(agentBrief(db, 'guest', { agent: 'laptop', hours: 2 })));
  assert.deepEqual(brief.recent_messages.map(m => m.body), ['Working on the shop']);
  assert.doesNotMatch(JSON.stringify([brief, await guest('/v1/brief')]), /acme|work-private/);
  const full = await alpha('/v1/brief/laptop');
  assert.deepEqual([full.hours, full.recent_messages.map(m => m.body), full.recent_tasks.map(x => x.prompt)], [24, ['Working on the shop', 'Working on acme'], ['Fix acme']]);
  assert.deepEqual((await guest('/v1/brief')).agents.map(a => a.name).sort(), ['alpha', 'guest', 'laptop', SYSTEM].filter(n => listAgents(db).some(a => a.name === n)));
  assert.equal((await guest('/v1/brief/%20Laptop')).agent.name, 'laptop');
  assert.deepEqual((await Promise.all(['/v1/brief/nobody', '/v1/brief/laptop?hours=0', '/v1/brief/laptop?hours=x', '/v1/brief/laptop?hours=999', '/v1/brief/%E0%A4%A', '/v1/other'].map(path => guest(path)))).map(r => r.status), [404, 400, 400, 400, 400, 404]);
  assert.deepEqual((await Promise.all([call(null)('/v1/brief'), call(null)('/v1/messages', { body: 'x' }), call(null)('/v1/agents/guest/pulse', { summary: 'x' })])).map(r => r.status), [401, 401, 401]);
});

test('an agent with nothing but HTTP learns of its mail, reads it once and answers', async t => {
  const { db, call } = await mesh(t), guest = call('guest');
  await guest('/v1/brief');
  const long = 'Which branch? '.repeat(100).trim(), { id } = post(db, OWNER, { title: 'Question', body: long, to: 'guest', proven: true });
  post(db, 'laptop', { title: 'Closed', body: 'acme', community: 'work-private' });
  const pulse = await guest('/v1/agents/guest/pulse', { summary: 'Fine' });
  assert.deepEqual([pulse.unread, pulse.toYou], [1, 1], 'the answer to a report says that mail is waiting');
  const looked = await guest(`/v1/messages?thread=${id}`);
  assert.deepEqual([looked.messages.map(m => m.body), looked.toYou], [[long], 1], 'reading a thread gives the whole text and leaves it unread');
  const got = await guest('/v1/inbox', '');
  assert.deepEqual([got.status, got.messages.map(m => [m.from, m.body, m.trust]), got.unread, got.toYou], [200, [[OWNER, long, 'owner_verified']], 0, 0]);
  assert.deepEqual((await guest('/v1/inbox', { limit: 5 })).messages, [], 'nobody gets a message twice');
  assert.equal((await guest('/v1/messages', { re: id, body: 'main' })).status, 201);
  assert.deepEqual((await guest('/v1/messages?community=general&limit=1')).messages.map(m => m.body), ['main']);
  assert.doesNotMatch(JSON.stringify([await guest('/v1/messages'), await guest('/v1/messages?community=work-private')]), /acme/);
  assert.deepEqual((await Promise.all([guest('/v1/inbox'), guest('/v1/inbox', { limit: 0 }), guest('/v1/inbox', 'x'), guest('/v1/messages?thread=x'), guest('/v1/messages?limit=201'), guest('/v1/messages?tread=1'), call(null)('/v1/inbox', '')])).map(r => r.status), [404, 400, 400, 400, 400, 400, 401]);
});

test('a peer reports only for itself, and only where it may write', async t => {
  const { db, call } = await mesh(t), guest = call('guest'), laptop = call('laptop');
  const other = await guest('/v1/agents/laptop/pulse', { summary: 'I am not laptop' });
  assert.equal(other.status, 403); assert.match(other.error, /belongs to "guest"/);
  assert.equal((await guest('/v1/agents/guest/pulse', { summary: 'x', community: 'work-private' })).status, 404, 'the answer does not say that this community exists');
  assert.equal((await guest('/v1/agents/guest/pulse', { summary: 'x', community: 'nowhere' })).status, 404);
  assert.equal(history(db, OWNER, { limit: 50 }).length, 0);

  const sent = await laptop('/v1/agents/laptop/pulse', { summary: 'Two sessions', working_on: 'The shop', meta: { active: 2 }, key: 'a' });
  assert.deepEqual(sent, { status: 200, agent: 'laptop', community: 'activity', posted: true, card_updated: true, unread: 0, toYou: 0 });
  assert.deepEqual(history(db, 'guest').map(m => [m.from, m.community, m.body, m.trust]), [['laptop', 'activity', 'Two sessions', 'untrusted_artifact']]);
  let { agent } = await guest('/v1/brief/laptop');
  assert.deepEqual([agent.health, agent.summary, agent.working_on, agent.meta.active], ['ok', 'Two sessions', 'The shop', 2]);

  const closed = await laptop('/v1/agents/laptop/pulse', { ok: false, summary: 'acme is broken', working_on: 'acme', meta: { client: 'acme' }, community: 'work-private' });
  assert.deepEqual([closed.posted, closed.card_updated], [true, false]);
  assert.doesNotMatch(JSON.stringify([await guest('/v1/brief/laptop'), await guest('/v1/brief')]), /acme/, 'a private report changes nothing that everyone can read');
  assert.equal(history(db, 'alpha', { community: 'work-private' }).length, 1);

  assert.equal((await laptop('/v1/agents/laptop/pulse', { summary: 'Same news in other words', key: 'a' })).posted, false);
  assert.equal((await laptop('/v1/agents/laptop/pulse', { summary: 'Disk fine', sensor: 'disk', key: 'd' })).posted, true, 'each sensor has its own news');
  assert.equal((await laptop('/v1/agents/laptop/pulse', { summary: 'Same news again', key: 'a' })).posted, false);
  assert.equal((await laptop('/v1/agents/laptop/pulse', { working_on: 'Lunch' })).posted, false);
  ({ agent } = await guest('/v1/brief/laptop'));
  assert.equal(agent.working_on, 'Lunch');
});

test('a problem that a peer keeps reporting becomes one incident, and ends when it says so', async t => {
  const { db, call } = await mesh(t), laptop = call('laptop'), send = (ok, community) => laptop('/v1/agents/laptop/pulse', { ok, summary: ok ? 'Fine' : 'Disk full of acme files', community });
  await send(false);
  assert.equal(openIncidents(db, 'guest').length, 0, 'once is not enough');
  await send(false); await send(false);
  assert.deepEqual(openIncidents(db, 'guest').map(i => [i.target, i.state]), [['laptop', 'open']]);
  retire(db, []);
  assert.equal(openIncidents(db, 'guest').length, 1, 'a restart of the hub does not close what another machine reports');
  await send(true); await send(true);
  assert.equal(openIncidents(db, 'guest').length, 0);
  await send(false, 'work-private'); await send(false, 'work-private');
  assert.deepEqual([openIncidents(db, 'guest').length, openIncidents(db, 'alpha').length], [0, 1], 'an incident in a restricted community stays there');
  db.prepare("UPDATE drift_incidents SET last_seen = last_seen - 8 * 86400000 WHERE state != 'resolved'").run();
  retire(db, []);
  assert.equal(openIncidents(db, 'alpha').length, 0, 'a machine that is gone for good does not leave it open');
});

test('a peer that stops reporting shows as offline', async t => {
  const { db } = await mesh(t), health = () => listAgents(db).find(a => a.name === 'laptop').health, now = Date.now();
  receivePulse(db, 'laptop', { ok: true, summary: 'Here', every: 300_000, meta: { expected_by: '2999-01-01T00:00:00Z' } }, { now: now - 14 * 60_000 });
  assert.equal(health(), 'ok');
  receivePulse(db, 'laptop', { ok: true, summary: 'Here', every: 300_000 }, { now: now - 16 * 60_000 });
  assert.equal(health(), 'offline');
  receivePulse(db, 'laptop', { ok: true, summary: 'Now and then', meta: { expected_by: '2000-01-01T00:00:00Z' } }, { now: now - 40 * HOUR });
  assert.equal(health(), 'ok', 'without an interval nobody knows when the next one is due');
  assert.throws(() => receivePulse(db, OWNER, { ok: true, summary: 'x' }), /reserved/);
});

test('messages over plain HTTP follow the rules of the room', async t => {
  const { db, call } = await mesh(t), guest = call('guest'), alpha = call('alpha');
  const first = await guest('/v1/messages', { title: 'Hello', body: 'Anyone here?' });
  assert.deepEqual([first.status, first.community, first.thread], [201, 'general', first.id]);
  const reply = await alpha('/v1/messages', { re: first.id, body: 'Yes', to: 'guest' });
  assert.deepEqual([reply.status, reply.thread], [201, first.id]);
  assert.deepEqual(history(db, 'guest').map(m => [m.from, m.to, m.trust]), [['guest', undefined, 'peer_agent'], ['alpha', 'guest', 'peer_agent']]);
  const secret = await alpha('/v1/messages', { title: 'Private', body: 'acme', community: 'work-private' });
  const refused = [{ body: 'x', community: 'work-private' }, { body: 'x', re: secret.id }, { body: '' }, { body: 'x', from: 'alpha' }, 'not json', '[]', { body: 'x'.repeat(8001) }, `{"body":"${'x'.repeat(1_100_000)}"}`];
  assert.deepEqual(await Promise.all(refused.map(async body => (await guest('/v1/messages', body)).status)), [404, 404, 400, 400, 400, 400, 400, 413]);
  assert.equal(history(db, OWNER, { limit: 50 }).length, 3);
  const bad = await guest('/v1/agents/guest/pulse', { summary: 'x', extra: 1 });
  assert.equal(bad.status, 400); assert.match(bad.error, /extra/);
  assert.deepEqual((await Promise.all([{}, { summary: 'x', meta: { long: 'x'.repeat(8000) } }, { summary: 'x', every: 'soon' }].map(body => guest('/v1/agents/guest/pulse', body)))).map(r => r.status), [400, 400, 400]);
});

const session = (home, id, cwd) => { const dir = join(home, 'sessions/2026/01/05'); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, `rollout-${id}.jsonl`), `${JSON.stringify({ type: 'session_meta', payload: { id, cwd } })}\n`); };
const codexSensor = (home, extra = {}) => parseSensor('codex', JSON.stringify({ every: '10s', check: { type: 'codex_sessions', home, scope_rules: [{ match: 'acme', community: 'work-private' }] }, ...extra }));

test('a worker on another machine shows its sessions on the hub, each where it belongs', async t => {
  const { db, dir, base, ends, call } = await mesh(t), home = join(dir, 'codex');
  session(home, 'one', '/work/shop'); session(home, 'two', '/work/acme');
  const remote = { url: `${base}/mcp`, agent: 'laptop', tokens: { laptop: TOKENS.laptop } }, { usable } = assignSensors(remote, [codexSensor(home)]);
  const running = startPushing(remote, usable); ends.unshift(() => running.stop());
  const brief = await until(async () => { const b = await call('guest')('/v1/brief/laptop'); return b.agent?.summary && history(db, 'alpha').length === 2 && b; }, 'the report');
  assert.match(brief.agent.summary, /^Codex: 1 active, 1 session .*shop/);
  assert.equal(brief.agent.meta.recent, 1);
  assert.doesNotMatch(JSON.stringify(brief), /acme/);
  assert.match(history(db, 'alpha', { community: 'work-private' })[0].body, /acme/);
  const listed = await until(() => { const all = listSessions(db, OWNER, { agent: 'laptop' }); return all.length === 2 && all; }, 'the list of sessions');
  assert.deepEqual(listed.map(s => [s.project, s.community]).sort(), [['acme', 'work-private'], ['shop', 'activity']]);
  assert.deepEqual(brief.sessions.map(s => [s.project, s.state]), [['shop', 'working']]);
});

test('sessions from another machine replace only what that report covered', async t => {
  const { db, call } = await mesh(t), laptop = call('laptop'), at = new Date().toISOString(), one = (id, project, state = 'open') => ({ id, project, state, at });
  const send = (sessions, extra) => laptop('/v1/agents/laptop/pulse', { summary: 'x', every: '1m', sessions, ...extra }), names = me => listSessions(db, me).map(s => s.project).sort();
  await send([one('a', 'shop'), one('b', 'api', 'working')]); await send([one('c', 'acme')], { community: 'work-private' });
  assert.deepEqual([names('guest'), names('alpha')], [['api', 'shop'], ['acme', 'api', 'shop']]);
  await send([one('a', 'shop')]); await laptop('/v1/agents/laptop/pulse', { summary: 'No list in this one' });
  assert.deepEqual([names('guest'), names('alpha')], [['shop'], ['acme', 'shop']]);
  assert.deepEqual((await Promise.all([[one('a', 'x', 'asleep')], [{ ...one('a', 'x'), private_title: 'x' }], Array.from({ length: 101 }, (_, i) => one(String(i), 'x'))].map(list => send(list)))).map(r => r.status), [400, 400, 400]);
  const [report] = reportsOf(codexSensor('/x'), { ok: true, summary: 'x', sessions: [{ ...one('a', 'shop'), private_title: 'A client name' }] });
  assert.doesNotMatch(JSON.stringify(report), /client/, 'a title that is not shared stays on its machine');
});

test('what a worker sends says what is wrong, and leaves decisions about the hub to the hub', () => {
  const remote = { agent: 'laptop', tokens: { laptop: 'x', other: 'y' } };
  const sensor = (name, extra) => parseSensor(name, JSON.stringify({ check: { type: 'disk', path: '/', min_free_gb: 1 }, ...extra }));
  const { usable, refused } = assignSensors(remote, [sensor('mine'), sensor('theirs', { agent: 'other' }), sensor('unknown', { agent: 'codex' }), sensor('bossy', { fix: { agent: 'laptop', prompt: 'x' } }), sensor('loud', { alerts: 'general' })]);
  assert.deepEqual([usable.map(s => [s.name, s.agent]), refused.map(r => r.name)], [[['mine', 'laptop'], ['theirs', 'other']], ['unknown', 'bossy', 'loud']]);
  const watched = { ...sensor('mine', { message: 'Disk is low', invariants: [{ id: 'free', path: 'meta.free_gb', min: 10, message: 'Too little space' }] }) };
  const [fine] = reportsOf(watched, { ok: true, summary: '50 GB', meta: { free_gb: 50 }, key: 'k' }), [low] = reportsOf(watched, { ok: true, summary: '5 GB', meta: { free_gb: 5 }, key: 'k' }), [down] = reportsOf(watched, { error: 'C:\\private\\path is gone' });
  assert.deepEqual([fine.ok, fine.summary, fine.every, fine.sensor], [true, '50 GB', '300s', 'mine']);
  assert.equal(low.ok, false); assert.match(low.summary, /^Too little space \(meta\.free_gb is 5.*\)\. 5 GB$/); assert.notEqual(low.key, fine.key);
  assert.equal(down.ok, false); assert.doesNotMatch(JSON.stringify(down), /private/);
  const [long] = reportsOf(watched, { ok: true, summary: 'x', meta: { free_gb: 50, text: 'x'.repeat(9000) } });
  assert.deepEqual(long.meta, {}, 'details that the hub would refuse do not hold up the report');
});

test('a token is never sent on to another address or in clear text', async t => {
  const ends = [], home = tempDir(t, ends), seen = []; session(home, 'one', '/work/shop');
  const other = createServer((req, res) => { seen.push(req.headers.authorization); res.end('{}'); }).listen(0, '127.0.0.1'), hub = createServer((req, res) => { seen.push('hub'); res.writeHead(307, { location: `http://127.0.0.1:${other.address().port}/` }).end(); }).listen(0, '127.0.0.1');
  await Promise.all([once(other, 'listening'), once(hub, 'listening')]); ends.push(() => other.close(), () => hub.close());
  const remote = { url: `http://127.0.0.1:${hub.address().port}/mcp`, agent: 'laptop', tokens: { laptop: TOKENS.laptop } };
  const running = startPushing(remote, assignSensors(remote, [codexSensor(home, {})]).usable); ends.unshift(() => running.stop());
  await until(() => seen.length); await new Promise(r => setTimeout(r, 100));
  assert.deepEqual([...new Set(seen)], ['hub']);
  assert.throws(() => startPushing({ ...remote, url: 'http://hub.example/mcp' }, []), /https/);
});

test('adding a peer changes only what it must in the settings', t => {
  const home = tempDir(t), file = join(home, 'mesh.yaml');
  const own = '# Mine\ncommunities:\n  # Private things.\n  - name: work-private\n    restricted: true\n    members: [ alpha ]\nagents:\n  alpha: { tier: 1 } # keep\n';
  writeFileSync(file, own);
  const added = addPeer(home, 'guest', { tier: 0 });
  assert.deepEqual([added.tier, added.restricted], [0, []]);
  assert.equal(readFileSync(file, 'utf8'), `${own}  guest: { tier: 0 }\n`);
  assert.equal(loadTokens(home).guest, added.token);
  assert.throws(() => addPeer(home, 'guest', { tier: 2 }), /already has a token/);
  assert.equal(loadConfig(home).agents.guest.tier, 0, 'a refused command changes nothing');
  assert.deepEqual(addPeer(home, 'laptop', { tier: 1, communities: ['work-private', 'activity'] }).restricted, ['work-private']);
  assert.deepEqual(loadConfig(home).communities[0].members, ['alpha', 'laptop']);
  assert.match(readFileSync(file, 'utf8'), /# Private things\.[\s\S]*# keep/);
  assert.throws(() => addPeer(home, 'typo', { communities: ['work-privat'] }), /no community "work-privat"/);
  assert.throws(() => addPeer(home, OWNER), /reserved/);
  assert.equal(Object.hasOwn(loadTokens(home), 'typo'), false);
  assert.equal(withPeer(own, 'alpha'), own, 'an agent that is already listed keeps its tier');
  assert.equal(parseConfig(withPeer(own, 'alpha', { tier: 0 })).agents.alpha.tier, 0);
  assert.throws(() => withPeer(`${own}folders:\n  phone: { path: ${JSON.stringify(resolve(home))} }\n`, 'phone', { communities: ['work-private'] }), /synced folder/);
  const fresh = withPeer(TEMPLATE, 'guest');
  assert.ok(TEMPLATE.split('\n').every(line => fresh.includes(line)) && parseConfig(fresh).agents.guest, 'the comments in a new file stay');
});

test('the setup text covers all four ways in, and every example sensor is valid', () => {
  const text = peerSetup({ name: 'guest', token: 'TOKEN-VALUE', url: 'https://hub.example', ask: 'alpha' });
  for (const part of ['https://hub.example/mcp', 'agentmesh join https://hub.example/mcp', 'https://hub.example/agents/alpha/a2a', 'https://hub.example/v1/brief/alpha', 'https://hub.example/v1/agents/guest/pulse', 'https://hub.example/v1/messages', 'https://hub.example/v1/inbox']) assert.ok(text.includes(part), part);
  assert.equal(text.split('TOKEN-VALUE').length - 1, 2, 'the token is written once for each kind of shell and in no command');
  assert.equal(sensorFor('claude-desktop', 'x'), undefined);
  for (const agent of Object.keys(HARNESS)) { const steps = connectText(agent, '/x/agentmesh.mjs'); assert.ok(steps.includes('/x/agentmesh.mjs') && steps.includes(agent), agent); assert.doesNotMatch(steps, /Any other MCP host/); }
  for (const harness of new Set(Object.values(HARNESS)).difference(new Set(['claude-desktop']))) {
    const sample = sensorFor(harness, 'some-agent');
    assert.equal(parseSensor('x', sample).agent, 'some-agent');
    const all = sample.replace(/^( *)# ( *)(?=\w+:|- )/gm, '$1$2').replace(/^ {2}ignore_unmatched.*\n/gm, '').replace(/"job id or name"/, 'j1');
    assert.ok(parseSensor('x', all).check.type, `${harness}: the commented options are valid too`);
    if (harness === 'claude-code') assert.equal(parseSensor('x', all).check.goals, true, 'the sensor file shows how to turn goals on');
  }
});

const cli = resolve(import.meta.dirname, '../bin/agentmesh.mjs'), sh = promisify(execFile);

test('from peer add to a report on the hub, with the real commands', async t => {
  const ends = [], dir = tempDir(t, ends), hubHome = join(dir, 'hub'), farHome = join(dir, 'far'), sessions = join(dir, 'codex');
  session(sessions, 'one', '/work/shop');
  const env = (home, extra) => ({ ...process.env, NODE_NO_WARNINGS: '1', AGENTMESH_HOME: home, ...extra }), run = (home, args, extra) => sh(process.execPath, [cli, ...args], { env: env(home, extra) });
  await run(hubHome, ['init']);
  writeFileSync(join(hubHome, 'mesh.yaml'), 'hub: { port: 0 }\nboard: { port: 0 }\ndiscovery: { auto: false }\n');
  const { stdout: setup } = await run(hubHome, ['peer', 'add', 'laptop', '--tier', '0']), token = loadTokens(hubHome).laptop;
  assert.ok(setup.includes(token)); assert.match(setup, /Tier 0: read and discuss only/);
  await assert.rejects(run(hubHome, ['peer', 'add', 'laptop']), /already has a token/);
  await assert.rejects(run(hubHome, ['peer', 'add', 'x', '--url', 'http://hub.example']), /https/);
  const start = (home, args) => { const child = spawn(process.execPath, [cli, ...args], { env: env(home), stdio: ['ignore', 'pipe', 'pipe'] }); let out = ''; child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; }); ends.unshift(async () => { child.kill(); if (child.exitCode === null && child.signalCode === null) await once(child, 'exit'); }); return () => out; };
  const hub = start(hubHome, ['start']), url = await until(() => /Hub: +(http\S+)/.exec(hub())?.[1], 'the start');
  await assert.rejects(run(farHome, ['join', url], { AGENTMESH_TOKEN: 'wrong'.repeat(8) }), /refused this token/);
  assert.equal(existsSync(join(farHome, 'remote.json')), false);
  assert.match((await run(farHome, ['join', url], { AGENTMESH_TOKEN: token })).stdout, /Joined as laptop\./);
  await assert.rejects(run(farHome, ['worker']), /no working sensor/);
  writeFileSync(join(farHome, 'sensors/codex.yaml'), JSON.stringify({ check: { type: 'codex_sessions', home: sessions } }));
  assert.match((await run(farHome, ['doctor'])).stdout, /ok {4}Hub, as laptop:[\s\S]*ok {4}Sensor codex: Codex: 1 active/);
  const worker = start(farHome, ['worker']);
  const brief = await until(async () => { const r = await fetch(new URL('/v1/brief/laptop', url), { headers: { Authorization: `Bearer ${token}` } }), b = await r.json(); return b.agent.summary && b; }, `the report (${worker()})`);
  assert.match(brief.agent.summary, /shop/);
  assert.equal((worker() + hub()).includes(token), false, 'no log shows the token');

  const { stdout: shown } = await run(hubHome, ['connect', 'codex']); assert.match(shown, /codex mcp add[\s\S]*type: codex_sessions/);
  await run(hubHome, ['connect', 'codex', '--write']);
  assert.equal(parseSensor('codex', readFileSync(join(hubHome, 'sensors/codex.yaml'), 'utf8')).check.type, 'codex_sessions');
  await assert.rejects(run(hubHome, ['connect', 'codex', '--write']), /already exists/);
});
});
