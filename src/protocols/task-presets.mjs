// A preset is a local, exact grant for a new Git worktree. It never changes
// the general repository list, the caller's tier or the driver's permissions.
import { execFile } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { parse } from 'yaml';
import { z } from 'zod';
import { loadConfig } from '../core/config.mjs';
import { MeshError, meshHome, tx } from '../core/db.mjs';
import { evaluate, workspaceKey } from '../core/policy.mjs';
import { assertAgent, canSee, maxTier } from '../core/scopes.mjs';
import { addEvent, delegate, getTask, KEY_TTL_MS } from '../core/tasks.mjs';
import { digest } from '../core/work-routes.mjs';

const name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);
const agent = name.refine(value => !['owner', 'agentmesh', 'auto'].includes(value));
const schema = z.record(name, z.strictObject({
  callers: z.array(agent).min(1), target: agent, community: name,
  workspace: z.string().min(1), action_tier: z.union([z.literal(0), z.literal(1)]),
  instructions: z.string().trim().min(1).max(2000).optional(),
}));
const git = promisify(execFile);
const retryMs = 5 * 60_000;

function presets() {
  try {
    const text = readFileSync(join(meshHome(), 'task-presets.yaml'), 'utf8');
    return schema.parse(parse(text) ?? {});
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new MeshError('invalid', 'Check the names and fields in task-presets.yaml.');
  }
}

function permitted({ db, me, repos }, route, current) {
  if (!route.callers.includes(me) || !canSee(db, me, route.community) || !canSee(db, route.target, route.community)) return false;
  const limit = Math.min(maxTier(db, me), current.agents[me]?.tier ?? 0);
  const limits = { limit, tier: route.action_tier, community: route.community, workspace: route.workspace };
  // Check the pre-existing policy first. Adding a more specific grant alone
  // could mask a restricted parent. A restricted child must still block it.
  // A long-lived client may have opened before the settings last changed.
  return [repos, current.repos].every(list => evaluate({ ...limits, repos: list }).verdict !== 'deny' &&
    evaluate({ ...limits, repos: grant(list, route) }).verdict === 'allow');
}

const grant = (repos, route) => [...repos, { path: route.workspace, community: route.community }];

function ready({ db, host }, { target, action_tier }, current) {
  const now = Date.now();
  const row = db.prepare("SELECT c.harness FROM agent_cards c JOIN work_workers w ON w.agent=c.name WHERE c.name=? AND c.host=? AND c.health='ok' AND w.confined=1 AND w.replies_only=0 AND c.last_heartbeat BETWEEN ? AND ? AND w.at BETWEEN ? AND ?")
    .get(target, host, now - 60000, now, now - 60000, now);
  if (!row || row.harness === 'remote-a2a') return false;
  const settings = current.agents[target];
  return !!settings?.wake && (settings.replyDriver ?? settings.driver) === row.harness && !settings.command && (!action_tier || !settings.allow.length);
}

async function checkFolder(folder) {
  try {
    if (!isAbsolute(folder) || /^[\\/]{2}/.test(folder) || relative(folder, realpathSync.native(folder)) || !statSync(folder).isDirectory()) throw new Error();
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
    const { stdout } = await git('git', ['--no-optional-locks', '-C', folder, 'rev-parse', '--is-inside-work-tree', '--verify', 'HEAD:./'],
      { env, windowsHide: true, timeout: 5000, maxBuffer: 4096 });
    if (!/^true\r?\n[0-9a-f]{40,64}$/.test(stdout.trim())) throw new Error();
  } catch {
    throw new MeshError('invalid', 'The preset needs an existing canonical local folder tracked in Git at HEAD.');
  }
}

export function listPresets(ctx) {
  assertAgent(ctx.me);
  const current = loadConfig();
  return Object.entries(presets()).filter(([, route]) => permitted(ctx, route, current)).map(([name, route]) => ({
    name, target: route.target, community: route.community, action_tier: route.action_tier, target_mode: 'worktree', worker_ready: ready(ctx, route, current),
  }));
}

export async function runPreset(ctx, args) {
  const { db, me, binding, repos, surface } = ctx;
  assertAgent(me);
  if (Object.keys(args).some(key => !['preset', 'prompt', 'idempotency_key', 'wait_seconds'].includes(key)))
    throw new MeshError('invalid', 'Use a preset with just a prompt and optional idempotency_key or wait_seconds.');
  const { preset, idempotency_key: key } = args;
  const all = presets(), route = Object.hasOwn(all, preset) && all[preset];
  if (!route || !permitted(ctx, route, loadConfig())) throw new MeshError('forbidden', 'No matching task preset is available to this agent.');
  const { target, community, workspace, action_tier: tier, instructions } = route;
  const request = args.prompt.trim().replaceAll('\r\n', '\n');
  if (!request || key !== undefined && !key.trim()) throw new MeshError('invalid', 'Use a nonempty request and retry key.');
  const prompt = instructions ? 'Project context\n' + instructions + '\n\nRequest\n' + request : request;
  if (prompt.length > 100000) throw new MeshError('invalid', 'The combined task prompt exceeds 100000 characters.');
  await checkFolder(workspace);
  // A rolling retry window avoids duplicate launches on either side of a
  // clock boundary. Hold the same write lock for lookup, dispatch and receipt.
  const receipt = 'preset:' + digest([me, preset, key ? ['key', key] : ['request', request]]);
  return tx(db, () => {
    const current = loadConfig();
    if (JSON.stringify(presets()[preset]) !== JSON.stringify(route) || !permitted(ctx, route, current))
      throw new MeshError('forbidden', 'Task preset permission changed.');
    const now = Date.now();
    // A delayed mobile retry must not relaunch a task that is still running
    // or waiting on the owner, even after the ordinary deduplication window.
    const old = db.prepare(`SELECT k.task_id FROM ingested_keys k JOIN tasks t ON t.id=k.task_id
      WHERE k.key=? AND (k.at>? OR t.state IN ('submitted','working','input_required')
        OR t.updated_at>?)`).get(receipt, now - (key ? KEY_TTL_MS : retryMs), now - retryMs);
    if (old) {
      const task = getTask(db, me, old.task_id);
      if (task.requester !== me || task.target !== target || task.community !== community || task.action_tier !== tier ||
          task.workspace !== workspaceKey(workspace) || task.target_mode !== 'worktree' || task.prompt !== prompt)
        throw new MeshError('conflict', 'This retry matches a different request or preset configuration. Check its task before continuing.');
      return { ...task, duplicate: true };
    }
    if (!ready(ctx, route, current)) throw new MeshError('conflict', 'The preset needs a healthy confined local worker with a recent heartbeat.');
    const task = delegate(db, me, { binding, target, community, workspace, tier, targetMode: 'worktree', prompt, repos: grant(repos, route), surface });
    // A retry key expires and can be reused. Keep the origin with the task
    // so a later inspection never mistakes a newer request for this one.
    addEvent(db, task.task_id, 'preset', me, {
      name:preset, request:digest([me, preset, request]), prompt:digest([me, preset, prompt])
    }, surface);
    db.prepare('INSERT OR REPLACE INTO ingested_keys(key,source,task_id,at) VALUES(?,?,?,?)').run(receipt, 'preset', task.task_id, now);
    return task;
  });
}
