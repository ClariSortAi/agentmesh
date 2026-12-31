import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseConfig } from '../src/core/config.mjs';
import { openDb } from '../src/core/db.mjs';
import { register } from '../src/core/forum.mjs';
import { messageRoute } from '../src/core/routing.mjs';
import { antigravityReply, antigravityReplyReader } from '../src/drivers/native-antigravity.mjs';
import { Refused } from '../src/drivers/interface.mjs';
import { loadDrivers } from '../src/drivers/worker.mjs';
import { workerBeat } from '../src/drivers/work.mjs';

const model = 'gemini-4-neon-high';
const settings = { driver: 'native-antigravity', tier: 0, repliesOnly: true, wake: true, model };
const config = entry => parseConfig(JSON.stringify({ agents: { reviewer: entry } }));
const mail = { replyOnly: true, target_mode: 'fresh', action_tier: 0, prompt: 'Review the request' };

test('the isolated Antigravity driver cannot be used for project work, resumed sessions or command overrides', async () => {
  const driver = antigravityReply({ settings });
  assert.equal(driver.confined, false);
  assert.equal(await driver.replyAvailable('1.6.8'), false);
  for (const update of [{ replyOnly: false }, { action_tier: 1 }, { target_mode: 'worktree' }, { workspace: '/repo' },
    { session_id: 'prior' }, { reply: 'answer' }, { prompt: '  ' }]) {
    await assert.rejects(driver.start({ ...mail, ...update }), Refused);
  }
  await assert.rejects(driver.resume(mail, 'more'), Refused);
  for (const change of [{ model: undefined }, { model: 'other' }, { tier: 1 }, { repliesOnly: false }, { command: ['other'] }]) {
    const entry = { ...settings, ...change };
    assert.throws(() => config(entry), /agents\.reviewer/);
    await assert.rejects(antigravityReply({ settings: entry }).start(mail), Refused);
  }
});

test('availability requires the requested model, a usable account and remaining capacity in each Gemini window', async () => {
  const check = (fractions, selected = model, status = 'SUCCESS') => antigravityReply({ settings, probe: async (_, args) =>
    args[0] === 'models' ? selected + '\tGemini' : JSON.stringify({ status, command: { name: 'usage', data: { groups: [
      { name: 'Gemini Models', buckets: fractions.map(remaining_fraction => ({ remaining_fraction })) }] } } })
  }).signedIn();
  assert.equal(await check([1, .1]), true);
  for (const buckets of [[], [1, 0], [0, 1], [null], ['1']]) assert.equal(await check(buckets), false);
  assert.equal(await check([1], model + 'x'), false);
  assert.equal(await check([1], model, 'ERROR'), false);
});

test('Antigravity starts probes in separate disposable profiles, including failed checks', async () => {
  const profiles = new Set();
  const driver = antigravityReply({ settings, probe: async (_, flags, { cwd, env }) => {
    assert.equal(env.HOME, env.USERPROFILE);
    assert.equal(env.HOME, join(cwd, 'profile'));
    assert.notEqual(env.HOME, homedir());
    assert.equal(env.XDG_CONFIG_HOME, join(env.HOME, 'config'));
    assert.equal(existsSync(join(env.HOME, '.gemini')), false);
    profiles.add(cwd);
    if (flags[0] === '--version') return '1.6.7';
    throw new Error('no account');
  } });
  assert.equal(await driver.replyAvailable(), true);
  assert.equal(await driver.signedIn(), false);
  assert.equal(profiles.size, 3);
  for (const path of profiles) assert.equal(existsSync(path), false);
});

test('strict single-turn stream only releases the final response in the requested model', () => {
  const init = { event: 'init', init: { model, permission_mode: 'strict' } };
  const step = step_type => ({ event: 'step_update', step_update: { step_type, state: 'DONE' } });
  const question = step('user_input'), response = step('agent_response');
  const result = { event: 'result', result: { status: 'SUCCESS', num_turns: 1, response: 'Final text' } };
  const good = [init, question, response, result];
  const read = (rows, code = 0) => {
    const reader = antigravityReplyReader();
    for (const row of rows) reader.line(typeof row === 'string' ? row : JSON.stringify(row));
    return reader.end(code);
  };
  assert.deepEqual(read(good), { ok: true, text: 'Final text' });
  assert.equal(read(good, 1).ok, false);
  for (const rows of [good.slice(1), good.slice(0, 3), [init, result], [...good, result], [init, question, step('command'), response, result],
    [init, question, { event: 'tool_call' }, response, result], [...good, 'malformed text'], [init, question, question, response, result],
    ...[{ model: 'other' }, { permission_mode: 'auto' }].map(change => [{ ...init, init: { ...init.init, ...change } }, ...good.slice(1)]),
    ...[{ num_turns: 2 }, { status: 'ERROR' }, { response: '' }].map(change => [...good.slice(0, 3), { ...result, result: { ...result.result, ...change } }])]) {
    assert.equal(read(rows).ok, false);
    assert.doesNotMatch(read(rows).text, /Final text/);
  }
});

test('existing agy projects retain their own driver and grants, without a fallback for mail', async t => {
  const home = mkdtempSync(join(tmpdir(), 'agentmesh-driver-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, 'drivers'));
  writeFileSync(join(home, 'drivers', 'agy.yaml'), 'command: [agy]\ntiers: {0: []}\n');
  const entry = { driver: 'agy', replyDriver: 'native-antigravity', wake: true, model };
  for (const change of [{ driver: 'codex' }, { command: ['arbitrary'] }, { repliesOnly: true }]) {
    assert.throws(() => config({ ...entry, ...change }), /replyDriver/);
  }
  const { driver } = loadDrivers(config(entry), { home }).reviewer;
  assert.equal(driver.harness, entry.replyDriver);
  assert.equal(driver.signedIn, undefined, 'reply quota must not mark a separate project driver offline');
  assert.equal(driver.confined, false);
  await assert.rejects(driver.start({ ...mail, replyOnly: false }), Refused);
  for (const [name, harness] of [['native-hermes','hermes'], ['native-pi','pi'], ['native-antigravity','antigravity']]) {
    const item = { ...settings, driver: name, model: name === 'native-pi' ? 'provider/model' : name === 'native-hermes' ? undefined : model };
    assert.equal(loadDrivers(config(item), { home }).reviewer.driver.harness, harness);
    assert.throws(() => config({ ...item, repliesOnly: false }), /repliesOnly/);
  }
});

test('reply-only routes never advertise automatic fallback even to owner, including while a mixed driver stays healthy', t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  for (const [harness, only] of [['pi', true], ['hermes', true], ['antigravity', true], ['native-antigravity', false]]) {
    register(db, harness);
    db.prepare("INSERT INTO agent_cards(name,harness,health,last_heartbeat) VALUES(?,?,'ok',?)").run(harness, harness, Date.now());
    workerBeat(db, harness, true, false, false, only);
    assert.equal(messageRoute(db, 'owner', harness).reason, 'unsupported');
    workerBeat(db, harness, true, false, true, only);
    assert.equal(messageRoute(db, 'caller', harness).state, 'automatic');
  }
});
