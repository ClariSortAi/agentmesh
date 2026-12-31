// These tests validate the CLI boundary without starting a model or inspecting the user's profile.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Refused } from '../src/drivers/interface.mjs';
import { piReply, piReplyReader } from '../src/drivers/native-pi.mjs';

const settings = { driver: 'native-pi', tier: 0, repliesOnly: true, model: 'provider/model' };
const mail = { replyOnly: true, prompt: 'AgentMesh review', target_mode: 'fresh', action_tier: 0 };

test('Pi rejects tasks, resumed sessions and workspaces before starting a CLI', async () => {
  const driver = piReply({ settings });
  assert.equal(driver.harness, 'pi');
  assert.equal(driver.confined, false);
  assert.equal(await driver.replyAvailable('1.4.9'), false);
  assert.equal(await driver.replyAvailable('2.0.0'), false);
  for (const change of [{ replyOnly: false }, { replyOnly: 'true' }, { action_tier: 1 }, { target_mode: 'worktree' }, { workspace: '/repo' }, { session_id: 'saved' }, { reply: 'more' }, { prompt: ' ' }]) {
    await assert.rejects(driver.start({ ...mail, ...change }), Refused);
  }
  await assert.rejects(driver.resume(mail, 'continue'), Refused);
});

test('Pi has no default account, arbitrary command or fuzzy provider shortcut', async () => {
  for (const change of [{ model: 'model' }, { model: 'provider/*' }, { model: 'provider/--other' }, { model: undefined }, { tier: 1 }, { repliesOnly: false }, { command: ['other'] }]) {
    const driver = piReply({ settings: { ...settings, ...change } });
    assert.equal(await driver.signedIn(), false);
    assert.equal(await driver.replyAvailable(), false);
    await assert.rejects(driver.start(mail), Refused);
  }
});

test('Pi emits only a finished text reply from the exact provider and model, even when the process exits 0', () => {
  const message = { role: 'assistant', provider: 'provider', model: 'model', stopReason: 'stop', content: [{ type: 'thinking', thinking: 'private' }, { type: 'text', text: 'Answer' }] };
  const parse = ({ changes, start, end = true, code = 0 } = {}) => {
    const reader = piReplyReader(settings.model);
    if (start) reader.line(start);
    reader.line(JSON.stringify({ type: 'message_end', message: { ...message, ...changes } }));
    if (end) reader.line(JSON.stringify({ type: 'agent_end', willRetry: false }));
    return reader.end(code);
  };
  assert.deepEqual(parse(), { ok: true, text: 'Answer' });
  for (const broken of [
    { changes: { model: 'fallback' } }, { changes: { provider: 'other' } }, { changes: { stopReason: 'error', errorMessage: 'private' } },
    { changes: { content: [{ type: 'toolCall' }] } }, { start: '{"type":"tool_execution_start"}' }, { start: 'malformed' }, { end: false }, { code: 1 },
  ]) {
    const result = parse(broken);
    assert.equal(result.ok, false);
    assert.doesNotMatch(result.text, /Answer|private/);
  }
});
