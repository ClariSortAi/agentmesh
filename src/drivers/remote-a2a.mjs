// Hands tasks to an agent on another hub over A2A, and brings back its result or question. The other hub's own limits still apply there.
import { setTimeout as sleep } from 'node:timers/promises';
import { checkHubUrl } from '../protocols/remote.mjs';
import { Refused } from './interface.mjs';

const SETTLED = ['completed', 'failed', 'canceled', 'rejected', 'input-required'];
const said = message => (message?.parts ?? []).filter(p => p.kind === 'text').map(p => p.text).join('\n\n');

export function remoteA2a({ name, settings, url, token, isRestricted = () => true, pollMs = 3000, giveUpAfter = 20 }) {
  const base = checkHubUrl(url, '/');
  if (typeof token !== 'string' || !/^\S{32,}$/.test(token)) throw new Error(`peers.json has no usable token for "${settings.peer}"`);
  const endpoint = new URL(`/agents/${settings.remote_agent ?? name}/a2a`, base), running = new Map();

  const call = async (method, params) => {
    const response = await fetch(endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000), headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    if (response.status === 401) throw new Refused('The other hub refused this hub\'s token');
    if (!response.ok) throw new Error(`The other hub answered ${response.status}`);
    const { result, error } = await response.json();
    if (error) throw new Refused(`The other hub refused: ${String(error.message).slice(0, 500)}`);
    return result;
  };
  /** A lost connection is retried. Sending twice is safe, because the other hub returns the same task for the same message id. */
  const insist = async (method, params, abort) => {
    for (let failures = 1; ; failures++) {
      try { return await call(method, params); } catch (error) {
        if (error instanceof Refused) throw error;
        if (failures >= giveUpAfter || abort.signal.aborted) throw new Refused(`${settings.peer} could not be reached`);
        console.error(`agentmesh: ${settings.peer} is not reachable (${error.cause?.code ?? error.message}); trying again`);
        await sleep(pollMs);
      }
    }
  };
  const message = (id, text, extra = {}) => ({ message: { kind: 'message', role: 'user', messageId: id, parts: [{ kind: 'text', text }], ...extra } });

  const follow = async (remote, abort) => {
    while (!SETTLED.includes(remote.status.state)) {
      if (abort.signal.aborted) return { ok: false, summary: 'Stopped' };
      await sleep(pollMs);
      remote = await insist('tasks/get', { id: remote.id }, abort);
    }
    const text = said(remote.status.message), sessionId = remote.id;
    if (remote.status.state === 'input-required') {
      return remote.metadata?.waitingFor === 'approval'
        ? { question: `This now waits for the owner of the other hub (${settings.peer}) to approve it there. Answer here once that is done.`, kind: 'blocked', sessionId }
        : { question: text || 'The other agent needs more information.', sessionId };
    }
    const artifacts = (remote.artifacts ?? []).map(a => ({ name: String(a.name ?? 'result').slice(0, 200), text: a.parts.map(p => p.text ?? JSON.stringify(p.data ?? null)).join('\n').slice(0, 200_000) }));
    return { ok: remote.status.state === 'completed', summary: text, artifacts: artifacts.length ? artifacts : undefined, sessionId };
  };
  const begin = (task, first) => {
    const abort = new AbortController();
    running.set(task.id, { abort, remote: task.session_id });
    const done = (async () => {
      try {
        const remote = await first(abort);
        running.set(task.id, { abort, remote: remote.id });
        return await follow(remote, abort);
      } finally { running.delete(task.id); }
    })();
    return { pid: null, done };
  };

  return {
    harness: 'remote-a2a', confined: true, // The other machine decides what its agent may read for this hub's token.
    async health() {
      try {
        const response = await fetch(new URL(`/agents/${settings.remote_agent ?? name}/.well-known/agent-card.json`, base), { redirect: 'error', signal: AbortSignal.timeout(10_000), headers: { authorization: `Bearer ${token}` } });
        if (!response.ok) throw new Error(`it answered ${response.status}`);
        await response.json();
        return { ok: true, detail: `reachable through ${settings.peer}`, activeSessions: null };
      } catch (error) { console.error(`agentmesh: ${settings.peer} is not usable: ${error.cause?.code ?? error.message}`); return { ok: false, detail: `${settings.peer} does not answer`, activeSessions: null }; }
    },
    async start(task) {
      if (task.target_mode === 'resume_cold_only') throw new Refused('A session on another hub can only be continued from there');
      // Without a named community the task would land in the other hub's open room, where all of its agents can read it.
      if (isRestricted(task.community) && !settings.remote_community) throw new Refused(`"${task.community}" is restricted. Set remote_community for ${name} to say which community on ${settings.peer} may see its tasks`);
      return begin(task, abort => insist('message/send', message(task.id, task.input_prompt, { metadata: { actionTier: task.action_tier, targetMode: task.target_mode, ...(task.workspace && { workspace: task.workspace }), ...(settings.remote_community && { community: settings.remote_community }), ...(task.skill && { skill: task.skill }) } }), abort));
    },
    resume: async (task, reply) => begin(task, async abort => {
      const remote = await insist('tasks/get', { id: task.session_id }, abort);
      if (remote.status.state !== 'input-required' || remote.metadata?.waitingFor === 'approval') return remote;
      return insist('message/send', message(`${task.id}-${task.revision}`, reply, { taskId: remote.id, metadata: { expectedRevision: remote.metadata.revision } }), abort);
    }),
    async cancel(task) {
      const run = running.get(task.id);
      if (!run) return { killed: true };
      run.abort.abort();
      try { if (run.remote) await call('tasks/cancel', { id: run.remote }); return { killed: true }; } catch (error) { console.error(`agentmesh: could not cancel task ${task.id} on ${settings.peer}: ${error.message}`); return { killed: false }; }
    },
  };
}
