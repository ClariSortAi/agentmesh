// The A2A view of the mesh (protocol 0.3, JSON-RPC over HTTP). Each agent has its own endpoint: POST /agents/:name/a2a.
import { hostname } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { listAgents } from '../core/brief.mjs';
import { MeshError } from '../core/db.mjs';
import { touch } from '../core/forum.mjs';
import { reconcile } from '../core/reconciler.mjs';
import { check, claimRefused, claimsIn, refused } from '../core/refusals.mjs';
import { cancel, delegate, getTask, isSettled, respond, waitForTask } from '../core/tasks.mjs';
import { MAX_WAIT_SECONDS, VERSION } from './mcp.mjs';

const RPC = { invalid: -32602, forbidden: -32602, not_found: -32001, conflict: -32002, already_resolved: -32602, loop_limit: -32602 };
class RpcError extends Error { constructor(code, message) { super(message); this.rpc = code; } }

const metadata = z.object({ actionTier: z.number().int().min(0).max(2).optional(), targetMode: z.string().optional(), sessionId: z.string().optional(), workspace: z.string().optional(),
  community: z.string().optional(), skill: z.string().optional(), expectedRevision: z.number().int().optional() });
const message = z.object({
  messageId: z.string().min(1).max(200), role: z.literal('user'), taskId: z.string().optional(), contextId: z.string().max(200).optional(),
  parts: z.array(z.object({ kind: z.string(), text: z.string().optional() })).min(1),
  metadata: metadata.optional(),
});
const sendParams = z.object({ message, configuration: z.object({ blocking: z.boolean().optional() }).optional() });
const taskParams = z.object({ id: z.string() });
const methods = { 'message/send': sendParams, 'message/stream': sendParams, 'tasks/get': taskParams, 'tasks/cancel': taskParams };

const wireState = state => state.replace('_', '-'); // input_required is "input-required" in A2A.
const text = value => [{ kind: 'text', text: value }];

const wireStatus = t => {
  const said = t.waiting_for?.prompt ?? t.summary;
  return { state: wireState(t.state), timestamp: t.updated_at, ...(said && { message: { kind: 'message', role: 'agent', messageId: `${t.task_id}-${t.revision}`, taskId: t.task_id, contextId: t.context_id, parts: text(said) } }) };
};
const wireTask = t => ({ kind: 'task', id: t.task_id, contextId: t.context_id, status: wireStatus(t),
  ...(t.artifacts && { artifacts: t.artifacts.map((a, i) => ({ artifactId: String(i + 1), name: a.name, parts: typeof a.text === 'string' ? text(a.text) : [{ kind: 'data', data: a }] })) }),
  metadata: { revision: t.revision, threadId: t.thread_id, community: t.community, actionTier: t.action_tier, ...(t.waiting_for && { waitingFor: t.waiting_for.kind }) } });

const card = (base, fields) => ({ protocolVersion: '0.3.0', version: VERSION, preferredTransport: 'JSONRPC', capabilities: { streaming: true, pushNotifications: false, stateTransitionHistory: false },
  defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain', 'application/json'], securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } }, security: [{ bearer: [] }], url: base, ...fields });

/** The public card says only that a hub is here. Agent names need a token. */
export const hubCard = base => card(`${base}/`, { name: 'AgentMesh hub', description: 'Routes tasks to the agents on this mesh. Each agent has its own card at /agents/{name}/.well-known/agent-card.json.', skills: [] });

export function agentCard(db, base, name) {
  const agent = listAgents(db).find(a => a.name === name);
  if (!agent) throw new MeshError('not_found', `No agent named "${name}"`);
  const skills = agent.skills.length ? agent.skills : ['general'];
  return card(`${base}/agents/${name}/a2a`, { name, description: agent.summary || `${name} on this mesh`, skills: skills.map(s => ({ id: s, name: s, description: s, tags: [s] })) });
}

function submit({ db, repos }, me, target, params) {
  const { message: m } = params, meta = m.metadata ?? {};
  if (m.parts.some(p => p.kind !== 'text' || !p.text)) throw new RpcError(-32005, 'Only text parts are supported');
  const body = m.parts.map(p => p.text).join('\n\n');
  if (m.taskId) {
    const task = taskFor(db, me, target, m.taskId);
    return respond(db, me, { id: m.taskId, expectedRevision: meta.expectedRevision ?? task.revision, reply: body, surface: 'a2a' });
  }
  return delegate(db, me, { target, prompt: body, contextId: m.contextId, tier: meta.actionTier, targetMode: meta.targetMode, sessionId: meta.sessionId, workspace: meta.workspace, community: meta.community,
    skill: meta.skill, idempotencyKey: `a2a:${m.messageId}`, repos, surface: 'a2a' }); // A client that resends a message gets the task it already made.
}

function taskFor(db, me, target, id) {
  const task = getTask(db, me, id);
  if (target && task.target !== target) throw new MeshError('not_found', `No task "${id}" that you can see`);
  return task;
}

export async function cancelTask({ db, host = hostname() }, me, target, id) {
  taskFor(db, me, target, id);
  const { kill } = cancel(db, me, { id, surface: 'a2a' });
  if (kill?.host === host) await reconcile(db, { host });
  return wireTask(getTask(db, me, id));
}

export const readTask = ({ db }, me, target, id) => wireTask(taskFor(db, me, target, id));

/** The answer to a request that did not work, after a line in the log. */
function rpcError(error, me, method) {
  if (error instanceof RpcError || error instanceof MeshError) refused(`A2A ${method} refused for ${me}`, error.message);
  if (error instanceof RpcError) return { code: error.rpc, message: error.message };
  if (error instanceof MeshError) return { code: RPC[error.code] ?? -32603, message: error.message, data: { error: error.code, status: error.status } };
  console.error('agentmesh: A2A %s failed for %s:', method, me, error);
  return { code: -32603, message: 'Internal error' };
}

async function stream({ db }, me, res, rpcId, first) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
  const send = payload => res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: rpcId, ...payload })}\n\n`);
  const update = t => send({ result: { kind: 'status-update', taskId: t.task_id, contextId: t.context_id, status: wireStatus(t), final: isSettled(t.state) } });
  let task = first, quiet = Date.now();
  send({ result: wireTask(task) });
  if (isSettled(task.state)) update(task);
  try {
    while (!res.destroyed && !isSettled(task.state)) {
      await sleep(200);
      const now = getTask(db, me, task.task_id);
      if (now.revision !== task.revision) {
        for (const artifact of wireTask(now).artifacts ?? []) send({ result: { kind: 'artifact-update', taskId: now.task_id, contextId: now.context_id, artifact, lastChunk: true } });
        update(now); quiet = Date.now();
      } else if (Date.now() - quiet > 15_000) { res.write(': still here\n\n'); quiet = Date.now(); }
      task = now;
    }
  } catch (error) { send({ error: rpcError(error, me, 'message/stream') }); }
  res.end();
}

/** Handles one JSON-RPC body for an agent and writes the answer to res. */
export async function handleRpc(ctx, me, target, body, res) {
  const answer = payload => res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify({ jsonrpc: '2.0', ...payload }));
  const refuse = (id, error, method) => answer({ id, error: rpcError(error, me, method) });
  let request;
  try { request = JSON.parse(body); } catch { return refuse(null, new RpcError(-32700, 'The request is not valid JSON'), 'request'); } // Without the reason, because that quotes the body.
  const method = String(request?.method), claims = claimsIn(request, { shape: { jsonrpc: null, id: null, method: null, params: Object.hasOwn(methods, method) ? methods[method] : null } });
  const rpcId = ['string', 'number'].includes(typeof request?.id) ? request.id : null;
  if (claims.length) { // A2A allows more fields than these. One that speaks for the owner stops the request before it does anything.
    const error = claimRefused(claims);
    refused(`A2A ${method} from ${me}`, 'nothing of it was done', claims);
    return refuse(rpcId, error, method);
  }
  if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string' || rpcId === null) return refuse(rpcId, new RpcError(-32600, 'Send one JSON-RPC 2.0 request with an id'), 'request');
  const { params } = request;
  try {
    touch(ctx.db, me);
    agentCard(ctx.db, '', target); // Refuses an unknown agent before anything else.
    if (request.method === 'message/send') {
      const wanted = check(sendParams, params, 'params'), task = submit(ctx, me, target, wanted);
      return answer({ id: rpcId, result: wireTask(wanted.configuration?.blocking ? await waitForTask(ctx.db, me, task.task_id, MAX_WAIT_SECONDS) : task) });
    }
    if (request.method === 'message/stream') return await stream(ctx, me, res, rpcId, submit(ctx, me, target, check(sendParams, params, 'params')));
    if (request.method === 'tasks/get') return answer({ id: rpcId, result: readTask(ctx, me, target, check(taskParams, params, 'params').id) });
    if (request.method === 'tasks/cancel') return answer({ id: rpcId, result: await cancelTask(ctx, me, target, check(taskParams, params, 'params').id) });
    throw new RpcError(-32601, `Unknown method ${request.method}`);
  } catch (error) { return refuse(rpcId, error, request.method); }
}
