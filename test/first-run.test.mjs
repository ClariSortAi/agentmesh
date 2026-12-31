// Setup decisions, persistence and first use. These tests never sign a user in or spend model quota.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TEMPLATE, issueToken, loadConfig, parseConfig } from '../src/core/config.mjs';
import { sensorFor } from '../src/core/setup.mjs';
import { installationTarget, installedCopy } from '../src/discovery/connect.mjs';
import { enableReplies, offerReplies, replyOptions, replySelection } from '../src/discovery/replies.mjs';
import { runCheck } from '../src/sensors/builtins.mjs';
import { parseSensor } from '../src/sensors/runner.mjs';

function settings(t, text = TEMPLATE) {
  const home = mkdtempSync(join(tmpdir(), 'agentmesh-setup-')), file = join(home, 'mesh.yaml');
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  writeFileSync(file, text);
  return { home, file, read: () => readFileSync(file, 'utf8') };
}

test('a persistent install preserves npm links and checks more than the package version before connecting clients', t => {
  const { home } = settings(t), source = join(import.meta.dirname, '..'), name = '@clarisortai/agentmesh';
  assert.throws(() => installationTarget(join(home, '_npx', 'prefix'), name), /persistent npm/);
  const linked = join(home, 'linked'), junction = installationTarget(linked, name), checkout = join(home, 'checkout');
  mkdirSync(join(linked, '@clarisortai'), { recursive: true });
  mkdirSync(checkout);
  symlinkSync(checkout, junction, 'junction');
  assert.throws(() => installationTarget(linked, name), /npm unlink/);
  assert.equal(realpathSync(junction), realpathSync(checkout));
  const target = installationTarget(home, name);
  for (const part of ['package.json', 'src', 'bin']) cpSync(join(source, part), join(target, part), { recursive: true });
  assert.equal(installedCopy(source, target), join(target, 'bin', 'agentmesh.mjs'));
  writeFileSync(join(target, 'src', 'ui', 'board.html'), '');
  assert.throws(() => installedCopy(source, target), /global copy differs/);
});

function ownerTerminal(t) {
  for (const name of ['AGENTMESH_AGENT', 'AGENTMESH_SELF']) {
    const prior = process.env[name];
    delete process.env[name];
    t.after(() => { if (prior === undefined) delete process.env[name]; else process.env[name] = prior; });
  }
}

test('installation consent and a blank answer never enable spending, but an explicit opt-in does', async t => {
  ownerTerminal(t);
  const { home, read } = settings(t);
  const print = () => {}, refuse = () => assert.fail('unexpected prompt or account check');
  await offerReplies(home, { first: true, yes: true, confirm: refuse, inspect: refuse, print });
  await offerReplies(home, { first: true, inspect: refuse, print });
  await offerReplies(home, { first: false, confirm: refuse, inspect: refuse, print });
  const inspect = async () => 'ready';
  let asked = false;
  await offerReplies(home, { first: true, inspect, print, confirm: (question, defaultYes) => {
    assert.match(question, /Claude Code and Codex.*read-only.*model quota/);
    asked = true;
    return defaultYes;
  } });
  assert.ok(asked);
  assert.equal(read(), TEMPLATE);
  await offerReplies(home, { explicit: true, yes: true, confirm: refuse, inspect, print });
  assert.deepEqual(Object.keys(loadConfig(home).agents), ['claude-code', 'codex']);
});

test('--reply-with grants only named native responders, with no fallback, task rights or cutoff reset', async t => {
  ownerTerminal(t);
  const { home, read } = settings(t), before = Date.now(), checked = [], messages = [];
  const selected = replySelection(['hermes,antigravity,pi=provider/team/model-1']);
  const inspect = ({ command, driver }) => {
    checked.push([command, driver.harness]);
    if (command === 'hermes') Object.defineProperties(driver, {
      replyProfile: { value: 'reviewer' }, replyModel: { value: 'gpt-test' },
    });
    return 'ready';
  };
  const options = { selected, inspect, yes: true, print: message => messages.push(message) };
  const refuse = () => assert.fail('unexpected probe');
  process.env.AGENTMESH_AGENT = 'other';
  await offerReplies(home, { ...options, inspect: refuse });
  assert.equal(read(), TEMPLATE);
  delete process.env.AGENTMESH_AGENT;
  await offerReplies(home, options);
  assert.deepEqual(checked, [['hermes', 'hermes'], ['agy', 'antigravity'], ['pi', 'pi']]);
  const { agents } = loadConfig(home), saved = read();
  assert.deepEqual(Object.keys(agents), ['hermes', 'antigravity', 'pi']);
  for (const [agent, entry] of Object.entries(agents)) {
    assert.deepEqual([entry.driver, entry.tier, entry.wake, entry.repliesOnly, entry.minutes], ['native-' + agent, 0, true, true, 5]);
    assert.ok(entry.wakeSince >= before && entry.wakeSince <= Date.now());
  }
  assert.equal(agents.pi.model, 'provider/team/model-1');
  assert.equal(agents.hermes.model, 'gpt-test');
  assert.equal(agents.hermes.profile, 'reviewer');
  assert.equal(agents.antigravity.model, 'gemini-4-neon-high');
  await offerReplies(home, { ...options, selected: replySelection(['hermes,pi=other/model']), inspect: refuse });
  assert.match(messages.at(-1), /Left pi unchanged/);
  assert.equal(read(), saved);
});

test('--reply-with checks only unreserved names and skips unsupported and signed-out recipients', async t => {
  const { home } = settings(t, 'discovery: { ignore: [hermes-cli] }\nagents: { claude-code: { tier: 1, wake: false } }\n');
  const selected = replySelection(['codex,claude-code,hermes,pi=provider/model,antigravity']);
  const checked = [];
  const { ready, notes } = await replyOptions(home, ({ command }) => {
    checked.push(command);
    return { codex: 'ready', pi: 'unsigned', agy: 'unsupported' }[command];
  }, selected);
  assert.deepEqual(checked, ['codex', 'pi', 'agy']);
  assert.deepEqual(ready.map(r => r.agent), ['codex']);
  assert.match(notes.join(' '), /Pi sign-in.*Antigravity/);
  assert.throws(() => enableReplies(home, [...ready, ...ready]), /settings changed/);
  enableReplies(home, ready);
  assert.deepEqual(Object.keys(loadConfig(home).agents), ['claude-code', 'codex']);
});

test('--reply-with refuses ambiguous names and model arguments', () => {
  assert.throws(() => replySelection(['codex', 'claude-code']), /once/);
  for (const name of ['', 'unknown', 'codex,', ',hermes', 'constructor']) assert.throws(() => replySelection([name]), /list one or more/);
  for (const pi of ['pi', 'pi=', 'pi=model', 'pi=p/*', 'pi=p/--other', 'pi=p/m=other']) assert.throws(() => replySelection([pi]), /pi=provider\/model/);
  assert.throws(() => replySelection(['pi=p/one,pi=p/two']), /pi only once/);
  assert.throws(() => replySelection(['hermes=p/model']), /without a model/);
});

test('opt-in adds only supported signed-in clients and keeps the activation cutoff on restart', async t => {
  const { home, read } = settings(t), before = Date.now();
  const { ready, notes } = await replyOptions(home, async ({ command }) => command === 'claude' ? 'ready' : 'unsigned');
  assert.deepEqual(ready, [{ agent: 'claude-code', label: 'Claude Code' }]);
  assert.match(notes.join(' '), /codex login/);
  assert.equal(read(), TEMPLATE, 'an offer changes nothing before consent');
  enableReplies(home, ready);
  const { agents } = loadConfig(home), entry = agents['claude-code'], saved = read();
  assert.deepEqual(Object.keys(agents), ['claude-code']);
  assert.deepEqual([entry.driver, entry.wake, entry.repliesOnly, entry.tier, entry.minutes], ['claude-code', true, true, 0, 5]);
  assert.ok(entry.wakeSince >= before && entry.wakeSince <= Date.now());
  assert.match(saved, /# AgentMesh settings/);
  const again = await replyOptions(home, async () => 'unsupported');
  assert.match(again.notes.join(' '), /Codex/);
  assert.deepEqual(again.ready, []);
  enableReplies(home, again.ready);
  assert.equal(read(), saved);
  assert.throws(() => parseConfig('agents: { codex: { wakeSince: -1 } }'), /wakeSince/);
});

test('enabling another worker preserves explicit settings, custom commands, comments and the first cutoff', async t => {
  const { home, read } = settings(t, '# my board\nboard: { port: 9123 }\nagents:\n  claude-code: { tier: 2, driver: claude-code, command: [my-claude], wake: false } # manual\n');
  const previous = loadConfig(home);
  const { ready } = await replyOptions(home, async () => 'ready');
  assert.deepEqual(ready.map(r => r.agent), ['codex']);
  enableReplies(home, ready);
  assert.match(read(), /# my board/);
  assert.match(read(), /# manual/);
  const next = loadConfig(home);
  assert.deepEqual(next.agents['claude-code'], previous.agents['claude-code']);
  assert.deepEqual(next.board, previous.board);
  assert.equal(next.agents.codex.driver, 'codex');
  const saved = read();
  assert.throws(() => enableReplies(home, ready), /settings changed/);
  assert.equal(read(), saved);
});

test('setup leaves remote identities, private members, ignored clients and concurrent edits alone', async t => {
  const { home, read, file } = settings(t);
  const { ready } = await replyOptions(home, async () => 'ready');
  issueToken('claude-code', home);
  writeFileSync(file, 'communities: [{ name: private, members: [codex] }]\n');
  const untouched = read(), inspect = () => assert.fail('a reserved identity was probed');
  assert.deepEqual((await replyOptions(home, inspect)).ready, []);
  assert.throws(() => enableReplies(home, ready), /settings changed/);
  assert.equal(read(), untouched);
  writeFileSync(file, 'discovery: { ignore: [codex-cli] }\n');
  assert.deepEqual((await replyOptions(home, inspect)).ready, []);
  writeFileSync(file, TEMPLATE);
  writeFileSync(join(home, 'remote.json'), '{}');
  assert.deepEqual((await replyOptions(home, inspect)).ready, []);
  assert.throws(() => enableReplies(home, [{ agent: 'codex' }]), /settings changed/);
  assert.equal(read(), TEMPLATE);
});

test('an unattended init without native CLIs leaves automatic replies disabled', t => {
  const { home, read } = settings(t, 'board: { port: 0 }\n'), cli = join(import.meta.dirname, '..', 'bin', 'agentmesh.mjs');
  const env = { ...process.env, AGENTMESH_HOME: home, USERPROFILE: home, HOME: home, PATH: home };
  for (const key of Object.keys(env)) if (/^AGENTMESH_(?:AGENT|SELF)$/i.test(key) || (/^PATH$/i.test(key) && key !== 'PATH')) delete env[key];
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: home, env, encoding: 'utf8', timeout: 15_000 });
  assert.match(run('up', '--yes', '--reply-with', 'hermes,hermes').stderr, /hermes only once/);
  assert.match(run('init', '--auto-reply', '--reply-with', 'codex').stderr, /either --auto-reply or --reply-with/);
  assert.equal(existsSync(join(home, 'mesh.db')), false);
  const selected = run('init', '--reply-with', 'hermes,pi=provider/model');
  assert.equal(selected.status, 0, selected.stderr);
  assert.match(selected.stdout, /Install Hermes.*Install Pi/);
  assert.doesNotMatch(selected.stdout, /Claude Code|Codex|--auto-reply/);
  const result = run('init', '--auto-reply');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Automatic replies are off/);
  assert.equal(read(), 'board: { port: 0 }\n');
});

test('fresh session sensors are idle until first use while explicit bad paths still fail', async t => {
  const { home } = settings(t);
  for (const variable of ['HOME', 'USERPROFILE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR']) {
    const original = process.env[variable];
    process.env[variable] = home;
    t.after(() => { if (original === undefined) delete process.env[variable]; else process.env[variable] = original; });
  }
  for (const agent of ['codex', 'claude-code', 'antigravity']) {
    const { check } = parseSensor(agent, sensorFor(agent, agent)), result = await runCheck(check);
    assert.equal(result.ok, true);
    assert.equal(result.meta.active, 0);
    assert.deepEqual(result.sessions, []);
    await assert.rejects(runCheck({ ...check, home: join(home, 'typo') }), /There is no/);
  }
  mkdirSync(join(home, 'projects'));
  mkdirSync(join(home, 'sessions'));
  for (const agent of ['codex', 'claude-code']) {
    const { check } = parseSensor(agent, sensorFor(agent, agent));
    assert.equal((await runCheck(check)).ok, true);
  }
});
