// Local terminals and MCP share the same task contract. Identity, binding,
// repository policy and the worker host always come from the transport.
import { z } from 'zod';
import { MeshError } from '../core/db.mjs';
import { MAX_BODY } from '../core/forum.mjs';
import { reconcile } from '../core/reconciler.mjs';
import { check } from '../core/refusals.mjs';
import { runPreset } from './task-presets.mjs';
import { assertAgent } from '../core/scopes.mjs';
import { cancel, delegate, getTask, listTasks, respond, waitForTask } from '../core/tasks.mjs';

export const MAX_WAIT_SECONDS = 15;
const waitSeconds = z.number().optional();
const name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, 'Names are 1-32 lowercase letters, digits or hyphens');
const id = z.string().min(1).max(200);
const tool = (description, fields, run, annotations = {}) => ({
  description, schema: z.strictObject(fields), run,
  annotations: { readOnlyHint: false, destructiveHint: false, ...annotations },
});
const bounded = seconds => Math.min(Math.max(seconds ?? 0, 0), MAX_WAIT_SECONDS);

export const taskTools = {
  task_delegate: tool('Use target and prompt to give another agent a task, or preset and prompt for a configured worktree. A preset accepts only idempotency_key and wait_seconds as options. Returns a task_id immediately unless wait_seconds is set (up to 15 seconds). The result or a question is posted to thread_id, addressed to you. '
    + 'action_tier: 0 reads only, 1 makes local changes that can be undone, 2 is external or destructive and always waits for the owner. Use the same idempotency_key when retrying a call.',
    { target: name.optional(), preset: name.optional(), prompt: z.string().min(1).max(100_000), skill: z.string().max(64).optional(), context_id: id.optional(), community: name.optional(),
      target_mode: z.enum(['live_only', 'fresh', 'worktree', 'resume_cold_only']).optional(), session_id: id.optional(), workspace: z.string().min(1).max(1000).optional(),
      action_tier: z.number().int().min(0).max(2).optional(), wait_seconds: waitSeconds, idempotency_key: id.optional() },
    async (ctx, a) => {
      const { db, me, binding, repos, surface } = ctx;
      if (!a.preset && !a.target) throw new MeshError('invalid', 'A task needs a target or preset.');
      const task = a.preset ? await runPreset(ctx, a) : delegate(db, me, { binding, target: a.target, prompt: a.prompt, skill: a.skill, contextId: a.context_id, community: a.community,
        targetMode: a.target_mode, sessionId: a.session_id, workspace: a.workspace, tier: a.action_tier, idempotencyKey: a.idempotency_key, repos, surface });
      const seconds = bounded(a.wait_seconds);
      const now = seconds ? await waitForTask(db, me, task.task_id, seconds) : task;
      return { task_id: now.task_id, state: now.state, thread_id: now.thread_id, context_id: now.context_id, revision: now.revision,
        ...(task.duplicate && { duplicate: true }), ...(now.waiting_for && { waiting_for: now.waiting_for }),
        ...(now.summary && { summary: now.summary }), ...(now.artifacts && { artifacts: now.artifacts }) };
    }),
  task_status: tool('Read one task by task_id. Set wait_seconds to wait up to 15 seconds for a result or a question. Omit task_id to list recent tasks by context_id or state.',
    { task_id: id.optional(), context_id: id.optional(), state: z.enum(['submitted', 'working', 'input_required', 'completed', 'failed', 'canceled']).optional(),
      limit: z.number().int().min(1).max(100).optional(), wait_seconds: waitSeconds },
    async ({ db, me }, a) => {
      const seconds = bounded(a.wait_seconds);
      if (a.task_id) return { task: seconds ? await waitForTask(db, me, a.task_id, seconds) : getTask(db, me, a.task_id) };
      if (seconds) throw new MeshError('invalid', 'Waiting for a task needs a task_id');
      return { tasks: listTasks(db, me, { contextId: a.context_id, state: a.state, limit: a.limit }) };
    }, { readOnlyHint: true }),
  task_respond: tool('Answer a task that is waiting for input. Pass the revision you saw as expected_revision. If someone answered first you get already_resolved. Only the owner can approve work.',
    { task_id: id, expected_revision: z.number().int().positive(), reply: z.string().min(1).max(MAX_BODY), surface: z.string().max(64).optional() },
    ({ db, me, surface }, a) => ({ task: respond(db, me, { id: a.task_id, expectedRevision: a.expected_revision, reply: a.reply, surface: a.surface ?? surface }) })),
  task_cancel: tool('Cancel a task you requested or were given. A running process is stopped along with everything it started.',
    { task_id: id, reason: z.string().max(1000).optional() },
    async ({ db, me, host, surface }, a) => {
      const { task, kill } = cancel(db, me, { id: a.task_id, reason: a.reason, surface });
      if (kill?.host === host) await reconcile(db, { host });
      return { task };
    }, { destructiveHint: true }),
};

export function taskCall(context, method, input) {
  assertAgent(context.me);
  if (!Object.hasOwn(taskTools, method)) throw new MeshError('not_found', 'Unknown task operation.');
  const { schema, run } = taskTools[method];
  return run(context, check(schema, input));
}
