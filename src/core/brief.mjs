// Answers "what has X been up to?" in one call, from what the caller may see.
import { MeshError } from './db.mjs';
import { history } from './forum.mjs';
import { HEARTBEAT_MS } from './reconciler.mjs';
import { OWNER, visible } from './scopes.mjs';
import { listTasks } from './tasks.mjs';

const iso = ms => ms == null ? null : new Date(ms).toISOString();
const json = text => text == null ? null : JSON.parse(text);
const clip = (text, max) => text.length > max ? `${text.slice(0, max)}...` : text;

/** Every known agent with its status and card. Not filtered by community: names, status lines and cards are public to all agents. */
export function listAgents(db, { skill, host, onlineOnly = false } = {}) {
  const now = Date.now();
  return db.prepare(`SELECT n.name, a.working_on, a.at, c.host, c.harness, c.skills_json, c.health, c.last_heartbeat, c.summary, c.meta_json, COALESCE(c.max_action_tier, 0) AS tier
    FROM (SELECT name FROM agents UNION SELECT name FROM agent_cards) n LEFT JOIN agents a ON a.name = n.name LEFT JOIN agent_cards c ON c.name = n.name
    WHERE n.name != ? ORDER BY max(COALESCE(a.at, 0), COALESCE(c.last_heartbeat, 0)) DESC, n.name`).all(OWNER).map(r => ({
    name: r.name, health: r.last_heartbeat && r.last_heartbeat <= now - HEARTBEAT_MS ? 'offline' : r.health ?? 'unknown', working_on: r.working_on ?? '', last_seen: iso(r.at),
    host: r.host, harness: r.harness, skills: json(r.skills_json) ?? [], max_action_tier: r.tier, last_heartbeat: iso(r.last_heartbeat), summary: r.summary, meta: json(r.meta_json),
  })).filter(a => (!skill || a.skills.includes(skill)) && (!host || a.host === host) && (!onlineOnly || a.health === 'ok'));
}

/** Open incidents whose thread the caller can read. One without a thread yet is shown to the owner only. */
export function openIncidents(db, me, target = null) {
  return db.prepare(`SELECT d.* FROM drift_incidents d LEFT JOIN messages m ON m.id = d.thread_id WHERE d.state != 'resolved' AND (:target IS NULL OR d.target = :target)
    AND (${visible('m')} OR (:me = '${OWNER}' AND m.id IS NULL)) ORDER BY d.last_seen DESC`).all({ me, target })
    .map(d => ({ target: d.target, invariant: d.invariant_id, severity: d.severity, state: d.state, first_seen: iso(d.first_seen), last_seen: iso(d.last_seen), thread_id: d.thread_id, task_id: d.task_id }));
}

const shortTask = t => ({ task_id: t.task_id, state: t.state, requester: t.requester, target: t.target, prompt: clip(t.prompt, 200), ...(t.summary && { summary: clip(t.summary, 400) }), ...(t.waiting_for && { waiting_for: t.waiting_for }), updated_at: t.updated_at, thread_id: t.thread_id });

export function agentBrief(db, me, { agent, hours = 24 } = {}) {
  const agents = listAgents(db), since = iso(Date.now() - hours * 3_600_000);
  if (!agent) {
    return { hours, agents: agents.map(a => {
      const tasks = listTasks(db, me, { agent: a.name, limit: 100 });
      return { name: a.name, health: a.health, working_on: a.working_on, last_seen: a.last_seen, summary: a.summary,
        tasks: { recent: tasks.filter(t => t.updated_at >= since).length, working: tasks.filter(t => t.state === 'working').length, waiting_for_input: tasks.filter(t => t.state === 'input_required').length },
        open_incidents: openIncidents(db, me, a.name).length };
    }) };
  }
  const name = agent.trim().toLowerCase().replace(/^@/, '').replace(/[\s_]+/g, '-'); // People say "Build Bot"; the agent is build-bot.
  const card = agents.find(a => a.name === name);
  if (!card) throw new MeshError('not_found', `No agent named "${name}". Known agents: ${agents.map(a => a.name).join(', ') || 'none yet'}`);
  const mentions = new RegExp(`(?<![\\w@./-])@${name}(?![a-z0-9-])`, 'i');
  const messages = history(db, me, { limit: 500 }).filter(m => m.at >= since && (m.from === name || m.to === name || mentions.test(m.body)));
  return { hours, agent: card, recent_messages: messages.slice(-15).map(m => ({ ...m, body: clip(m.body, 500) })),
    recent_tasks: listTasks(db, me, { agent: name, limit: 20 }).filter(t => t.updated_at >= since || !['completed', 'failed', 'canceled'].includes(t.state)).map(shortTask),
    open_incidents: openIncidents(db, me, name) };
}
