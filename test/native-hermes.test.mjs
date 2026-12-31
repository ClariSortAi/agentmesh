import assert from 'node:assert/strict';
import test from 'node:test';
import { hermesReply, hermesReplyReader } from '../src/drivers/native-hermes.mjs';

const build = 'Hermes Agent v1.0.7+1512.g0d5dd17 (2026.9.24) · stable · local 0d5dd178f2ae';
const status = '  Model:        gpt-test\n  Provider:     ChatGPT or Codex Subscription\n  Providers:    Other\n';
const loggedIn = 'openai-codex: logged in\n';
const profile = 'Active profile: default\nPath:           ~/.hermes\n';
const reply = { replyOnly: true, action_tier: 0, target_mode: 'fresh', workspace: null, prompt: 'Review this.' };

function client(options = {}) {
  return hermesReply({
    settings: { tier: 0, repliesOnly: true, ...options.settings },
    build: ({ harness, confined, plan }) => ({
      harness, confined,
      start(task) { options.started?.push(task); return plan(task); },
      cancel(task) { return task; },
    }),
    probe: async (command, args) => {
      options.probes?.push(args);
      assert.deepEqual(command, ['hermes']);
      if (args[0] === '--version') return options.version ?? build;
      if (args[0] === 'profile') return options.active ?? profile;
      assert.deepEqual(args.slice(0, 2), ['-p', options.id ?? 'default']);
      if (args[2] === 'status') return options.current ?? status;
      assert.deepEqual(args.slice(2), ['auth', 'status', 'openai-codex']);
      return options.auth ?? loggedIn;
    },
  });
}

test('Hermes accepts only the verified native CLI and a signed-in, explicitly selected model', async () => {
  const driver = client();
  assert.equal(driver.harness, 'hermes');
  assert.equal(driver.confined, false);
  assert.equal(await driver.replyAvailable(), true);
  assert.equal(await driver.signedIn(), true);
  assert.equal(await driver.replyAvailable(build.replace('1512', '1513')), false);
  assert.equal(await driver.replyAvailable(build.replace('0d5dd178f2ae', 'unknown')), false);
  assert.equal(await client({ settings: { model: 'other' } }).signedIn(), false);
  assert.equal(await client({ current: status.replace('gpt-test', 'auto') }).signedIn(), false);
  assert.equal(await client({ current: status + status }).signedIn(), false);
  assert.equal(await client({ current: status + '  Model: (not set)' }).signedIn(), false);
  assert.equal(await client({ current: status.replace('ChatGPT or Codex Subscription', 'Custom') }).signedIn(), false);
  assert.equal(await client({ auth: 'openai-codex: logged out' }).signedIn(), false);
});

test('Hermes requires explicit tier-zero reply settings and the native command', async () => {
  for (const settings of [{ command: ['hermes', '--profile', 'another'] }, { command: ['other'] }, { tier: 1 },
    { tier: undefined }, { repliesOnly: false }, { repliesOnly: undefined }]) {
    const driver = client({ settings });
    assert.equal(await driver.replyAvailable(), false);
    assert.equal(await driver.signedIn(), false);
    await assert.rejects(driver.start(reply), /reply-only/);
  }
});

test('profile and model must match the selected account before any launch', async () => {
  for (const invalid of ['other', '../default', '-p', 'custom', 'BASE', 'a'.repeat(65), '']) {
    const probes = [], driver = client({ settings: { profile: invalid }, probes });
    assert.equal(await driver.signedIn(), false);
    assert.equal(driver.replyModel, undefined);
    assert.equal(driver.replyProfile, undefined);
    assert.ok(probes.every(args => args[0] === 'profile'), 'an override cannot select a different profile');
  }
  for (const active of [profile + profile, profile.replace('default', '-p'), profile.replace('default', 'custom'), 'Active profile: default']) {
    assert.equal(await client({ active }).signedIn(), false);
  }
  const id = 'ops-1', active = 'Active profile: My team (ops-1)\nPath: ~/.hermes/profiles/ops-1\n';
  const driver = client({ id, active, settings: { profile: id, model: 'gpt-test' } });
  assert.equal(await driver.signedIn(), true);
  assert.equal(driver.replyProfile, id);
  assert.equal(driver.replyModel, 'gpt-test');
  const { args, input } = await driver.start(reply);
  assert.deepEqual(args.slice(0, 3), ['-p', id, 'chat']);
  assert.equal(args[args.indexOf('--provider') + 1], 'openai-codex');
  assert.equal(args[args.indexOf('--model') + 1], 'gpt-test');
  assert.equal(input, reply.prompt);
});

test('a launch rechecks sign-in and refuses a changed profile, path, model or provider without adopting it', async () => {
  for (const change of [
    { auth: 'openai-codex: logged out' }, { auth: loggedIn + 'openai-codex: logged out' },
    { active: profile.replace('default', 'other') }, { active: profile.replace('~/.hermes', '~/other') },
    { current: status.replace('gpt-test', 'replacement') },
    { current: status.replace('ChatGPT or Codex Subscription', 'Custom') },
  ]) {
    const options = { started: [] }, driver = client(options);
    assert.equal(await driver.signedIn(), true);
    Object.assign(options, change);
    await assert.rejects(driver.start(reply), /reply-only/);
    assert.equal(await driver.signedIn(), false);
    assert.equal(driver.replyModel, 'gpt-test');
    assert.equal(driver.replyProfile, 'default');
    assert.equal(options.started.length, 0);
  }
});

test('a concurrent health check cannot erase an in-flight launch or detach its original task', async () => {
  const options = { started: [], probes: [] }, driver = client(options);
  assert.equal(await driver.signedIn(), true);
  options.probes.length = 0;
  const version = Promise.withResolvers(), health = Promise.withResolvers();
  const task = { ...reply, stillHeld: () => true };
  options.version = version.promise;
  const launch = driver.start(task);
  assert.deepEqual(options.probes, [['--version'], ['profile'], ['-p', 'default', 'status'], ['-p', 'default', 'auth', 'status', 'openai-codex']]);
  options.active = health.promise;
  const checking = driver.signedIn();
  version.resolve(build);
  const spec = await launch;
  assert.equal(spec.args[spec.args.indexOf('--model') + 1], 'gpt-test');
  assert.equal(options.started[0], task);
  assert.equal(driver.cancel(task), task);
  health.resolve(profile);
  assert.equal(await checking, true);
});

test('a task, resume, unauthenticated launch or unrecognized upgrade cannot start Hermes', async () => {
  const driver = client();
  await assert.rejects(driver.start(reply), /reply-only/);
  await driver.signedIn();
  for (const invalid of [{ replyOnly: false }, { target_mode: 'worktree' }, { action_tier: 1 }, { workspace: '.' }, { session_id: 'old' },
    { reply: 'more' }, { prompt: ' ' }, { prompt: undefined }])
    await assert.rejects(driver.start({ ...reply, ...invalid }), /reply-only/);
  await assert.rejects(driver.resume(reply, 'new'), /reply-only/);
  const upgraded = client({ version: 'Hermes Agent v2' });
  assert.equal(await upgraded.signedIn(), true);
  await assert.rejects(upgraded.start(reply), /reply-only/);
});

test('Hermes returns only an uninterrupted, tool-free final answer from the requested model', () => {
  const init = { type: 'system', subtype: 'init', model: 'gpt-test' }, delta = { type: 'text', text: 'Partial' };
  const result = { type: 'result', text: 'Review complete', exit_code: 0 };
  const read = (events, code = 0) => {
    const reader = hermesReplyReader('gpt-test');
    events.forEach(event => reader.line(JSON.stringify(event)));
    return reader.end(code);
  };
  assert.deepEqual(read([init, delta, result]), { ok: true, text: 'Review complete' });
  for (const rows of [[delta, result], [init, delta], [init, { type: 'tool_use' }, result], [init, result, result],
    [init, { ...result, error: 'local diagnostic' }], [init, { ...result, replay_gap: true }], [init, { ...result, exit_code: 1 }],
    [{ ...init, model: 'other' }, result], [{ ...init, provider: 'other' }, result]]) assert.deepEqual(read(rows), { ok: false, text: '' });
  assert.equal(read([init, result], 1).ok, false);
});
