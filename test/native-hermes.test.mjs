import assert from 'node:assert/strict';
import test from 'node:test';
import { hermesReply, hermesReplyReader } from '../src/drivers/native-hermes.mjs';

const build = 'Hermes Agent v1.0.7+1512.g0d5dd17 (2026.9.24) · stable · local 0d5dd178f2ae';
const status = '  Model:        gpt-test\n  Provider:     ChatGPT or Codex Subscription\n  Providers:    Other\n';
const loggedIn = 'openai-codex: logged in\n';
const reply = { replyOnly: true, action_tier: 0, target_mode: 'fresh', workspace: null, prompt: 'Review this.' };

function client({ settings, version = build, current = status, auth = loggedIn } = {}) {
  return hermesReply({ settings: { tier: 0, repliesOnly: true, ...settings }, probe: async (command, args) => {
    assert.deepEqual(command, ['hermes']);
    if (args[0] === '--version') return version;
    if (args[0] === 'status') return current;
    assert.deepEqual(args, ['auth', 'status', 'openai-codex']);
    return auth;
  } });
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
    [{ ...init, model: 'other' }, result]]) assert.deepEqual(read(rows), { ok: false, text: '' });
  assert.equal(read([init, result], 1).ok, false);
});
