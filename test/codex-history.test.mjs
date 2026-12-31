import assert from 'node:assert/strict';
import test from 'node:test';
import { codexPlan } from '../src/drivers/codex.mjs';
import { Refused, inheritEnv } from '../src/drivers/interface.mjs';
import { consultationTask } from '../src/drivers/work.mjs';

// Inspect the real plans before process creation. No accounts, shells or persisted conversations are involved.
const question = { requester: 'alpha', target: 'codex', question: 'Review this change.', community: 'general' };
const check = consultationTask('codex', question, 1);
const fresh = { action_tier: 0, target_mode: 'fresh', workspace: null, prompt: question.question };
const mail = { ...fresh, replyOnly: true };

test('standalone Codex checks and automatic replies disable both rollout and prompt history', () => {
  for (const task of [check, mail]) {
    const { args, reader } = codexPlan({}, task);
    assert.equal(args[0], 'exec');
    assert.equal(args.at(-1), '-');
    assert.ok(!args.includes('resume'));
    for (const option of ['--ephemeral', '--ignore-user-config', 'history.persistence="none"'])
      assert.equal(args.filter(arg => arg === option).length, 1, option);
    assert.equal(args[args.indexOf('memories') - 1], '--disable');
    assert.equal(args[args.indexOf('history.persistence="none"') - 1], '--config');
    reader.line('{"type":"thread.started","thread_id":"transient"}');
    assert.equal(reader.end(0).sessionId, undefined);
  }
});

test('a consultation keeps its read-only scope and direct mail keeps the stricter reply profile', () => {
  const { args, input } = codexPlan({}, check);
  assert.match(input, /This is a consultation/);
  assert.ok(args.includes('sandbox_mode="read-only"'));
  assert.ok(!args.includes('--ignore-rules'), 'checks still honor command execution policies');
  assert.ok(!args.includes('sandbox_mode="workspace-write"'));
  const reply = codexPlan({}, mail).args;
  assert.ok(reply.includes('permissions.agentmesh.network.enabled=false'));
  assert.ok(reply.includes('permissions.agentmesh.filesystem={":workspace_roots"="read"}'));
  assert.equal(reply[reply.indexOf('shell_tool') - 1], '--disable');
  assert.ok(!reply.some(arg => arg.startsWith('sandbox_mode=')));
  assert.equal(consultationTask('other', question, 2).ephemeral, undefined);
});

test('temporary turns reject resumption, custom switches, workspaces and elevated tiers', () => {
  for (const task of [check, mail]) {
    for (const edit of [{ workspace: 'project' }, { session_id: 'existing' }, { target_mode: 'worktree' },
      { action_tier: 1 }, { action_tier: 2 }, { reply: 'more' }])
      assert.throws(() => codexPlan({}, { ...task, ...edit }), Refused);
    assert.throws(() => codexPlan({}, task, 'existing'), Refused);
    assert.throws(() => codexPlan({}, task, null, 'more'), Refused);
    assert.throws(() => codexPlan({ command: ['codex', '--profile', 'custom'] }, task), Refused);
  }
  assert.throws(() => codexPlan({}, { ...mail, replyOnly: false }), Refused);
});

test('ordinary fresh tasks, project edits and explicit resumptions keep their existing settings', () => {
  const project = { ...fresh, action_tier: 1, target_mode: 'worktree', workspace: 'project' };
  for (const task of [fresh, project, { ...project, action_tier: 2 }]) {
    const { args, reader } = codexPlan({}, task);
    assert.ok(!args.includes('--ephemeral') && !args.includes('--ignore-rules'));
    assert.ok(!args.some(arg => arg.startsWith('history.persistence=')));
    reader.line('{"type":"thread.started","thread_id":"owned"}');
    assert.equal(reader.end(0).sessionId, 'owned');
  }
  const { args } = codexPlan({ model: 'configured' }, project, 'owned');
  assert.deepEqual(args.slice(0, 2), ['exec', 'resume']);
  assert.deepEqual(args.slice(-2), ['owned', '-']);
  assert.ok(args.includes('sandbox_mode="workspace-write"'));
  assert.equal(args[args.indexOf('--model') + 1], 'configured');
  assert.ok(!args.includes('--ephemeral'));
});

test('temporary child environments preserve storage roots and remove inherited session bindings', () => {
  for (const key of ['CODEX_HOME', 'CODEX_SQLITE_HOME', 'Codex_Sqlite_Home', 'PATH'])
    assert.equal(inheritEnv(key, true), true, key);
  for (const key of ['CODEX_HOME_EXTRA', 'CODEX_SQLITE_HOME_OTHER', 'CODEX_THREAD_ID', 'CODEX_APP_TOOLS_PIPE_PATH',
    'CODEX_MCP_PARENT_BINDING', 'MCP_CONNECTION', 'AGENTMESH_TOKEN', 'CLAUDE_CODE_SESSION_ID'])
    assert.equal(inheritEnv(key, true), false, key);
  assert.equal(inheritEnv('CODEX_THREAD_ID', false), true);
  assert.equal(inheritEnv('AGENTMESH_TOKEN', false), false);
});
