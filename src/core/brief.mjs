// Answers "what has X been up to?" in one call, from what the caller may see.
import { spots } from './blindspots.mjs';
import { MeshError } from './db.mjs';
import { history } from './forum.mjs';
import { agentNow } from './now.mjs';
import { HEARTBEAT_MS } from './reconciler.mjs';
import { active, independentNames } from './roster.mjs';
import { OWNER, SYSTEM, visible } from './scopes.mjs';
import { countSessions, listSessions } from './sessions.mjs';
import { listTasks } from './tasks.mjs';

const iso = ms => ms == null ? null : new Date(ms).toISOString();
const json = text => text == null ? null : JSON.parse(text);
const clip = (text, max) => text.length > max ? `${text.slice(0, max)}...` : text;

/** Every agent on the board with its status and card. Not filtered by community: names, status lines and cards are public to all agents. `left` adds those that have left. */
export function listAgents(db, { skill, host, onlineOnly = false, left = false } = {}) {
  const now = Date.now(), independent = independentNames(db, now);
  // Reports come from the agent's own worker, from a sensor, or both. It is offline when none of them arrives any more.
  const late = r => { const due = Date.parse(json(r.meta_json)?.expected_by); return !(r.last_heartbeat > now - HEARTBEAT_MS) && !(due > now) && (due <= now || r.last_heartbeat !== null); };
  return db.prepare(`SELECT n.name, a.working_on, a.working_on_at, a.at, c.host, c.harness, c.skills_json, c.health, c.last_heartbeat, c.summary, d.gone, c.meta_json, COALESCE(c.max_action_tier, 0) AS tier, r.at AS left_at, r.why
    FROM (SELECT name FROM agents UNION SELECT name FROM agent_cards) n LEFT JOIN agents a ON a.name = n.name LEFT JOIN agent_cards c ON c.name = n.name LEFT JOIN discovered d ON d.name=n.name LEFT JOIN retired r ON r.agent = n.name
    WHERE n.name != ?${left ? '' : ` AND ${active('n.name')}`} ORDER BY max(COALESCE(a.at, 0), COALESCE(c.last_heartbeat, 0)) DESC, n.name`).all(OWNER).map(r => {
    // Do not wait for the next scan to forget an obsolete process report.
    if (r.gone != null && independent.has(r.name) && json(r.meta_json)?.watched) {
      r.meta_json = r.summary = null;
      if (r.last_heartbeat == null) r.health = r.host = r.harness = null;
    }
    return {
      name: r.name, health: late(r) ? 'offline' : r.health ?? 'unknown', working_on: r.working_on ?? '', working_on_since: r.working_on ? iso(r.working_on_at) : null, last_seen: iso(r.at || null),
      host: r.host, harness: r.harness, skills: json(r.skills_json) ?? [], max_action_tier: r.tier, last_heartbeat: iso(r.last_heartbeat), summary: r.summary, meta: json(r.meta_json), ...(r.left_at && { left_board: { at: iso(r.left_at), why: r.why } }),
    };
  }).filter(a => (!skill || a.skills.includes(skill)) && (!host || a.host === host) && (!onlineOnly || a.health === 'ok'));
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
    const { missed, away } = spots(db, me);
    return { hours, blind_spots: missed, acknowledged: away, agents: agents.map(a => {
      const tasks = listTasks(db, me, { agent: a.name, limit: 100 }), sessions = listSessions(db, me, { agent: a.name });
      return { name: a.name, now: agentNow(db, me, a), health: a.health, working_on: a.working_on, last_seen: a.last_seen, summary: a.summary,
        tasks: { recent: tasks.filter(t => t.updated_at >= since).length, working: tasks.filter(t => t.state === 'working').length, waiting_for_input: tasks.filter(t => t.state === 'input_required').length },
        ...(sessions.length && { sessions: countSessions(sessions) }), open_incidents: openIncidents(db, me, a.name).length };
    }) };
  }
  const name = agent.trim().toLowerCase().replace(/^@/, '').replace(/[\s_]+/g, '-'); // People say "Build Bot"; the agent is build-bot.
  const card = agents.find(a => a.name === name) ?? listAgents(db, { left: true }).find(a => a.name === name); // What an agent did can still be read after it has left.
  if (!card) throw new MeshError('not_found', `No agent named "${name}". Known agents: ${agents.map(a => a.name).join(', ') || 'none yet'}`);
  const mentions = new RegExp(`(?<![\\w@./-])@${card.name}(?![a-z0-9-])`, 'i');
  const messages = history(db, me, { limit: 500 }).filter(m => m.at >= since && (m.from === name || m.to === name || mentions.test(m.body)));
  const sessions = listSessions(db, me, { agent: name });
  return { hours, now: agentNow(db, me, card), agent: card, ...(sessions.length && { session_counts: countSessions(sessions), sessions: sessions.slice(0, 20).map(({ agent: _, restricted, ...s }) => ({ ...s, ...(restricted && { restricted }) })) }), recent_messages: messages.slice(-15).map(m => ({ ...m, body: clip(m.body, 500) })),
    recent_tasks: listTasks(db, me, { agent: name, limit: 20 }).filter(t => t.updated_at >= since || !['completed', 'failed', 'canceled'].includes(t.state)).map(shortTask),
    open_incidents: openIncidents(db, me, name) };
}

const firstLine = text => clip(text.trim().split('\n', 1)[0], 160);
const STATE_AFTER = { created: 'submitted', approved: 'submitted', replied: 'submitted', retried: 'submitted', claimed: 'working', started: 'working', input_required: 'input_required', completed: 'completed', failed: 'failed', declined: 'canceled', canceled: 'canceled' };

/** What happened in the last hours, for drawing: posts, the states each task went through, and incidents. Newest posts win if there are more than `limit`. */
export function timeline(db, me, { hours = 24, limit = 1000 } = {}) {
  const now = Date.now(), from = now - hours * 3_600_000;
  const posts = db.prepare(`SELECT m.id, m.thread, m.at, m.sender, m.recipient, m.community, m.body, r.title, parent.sender AS reply_to
    FROM messages m JOIN messages r ON r.id = m.thread AND r.community = m.community
    LEFT JOIN messages parent ON parent.id = m.re AND parent.thread = m.thread AND parent.community = m.community
      AND parent.sender != m.sender AND (m.recipient IS NULL OR m.recipient = parent.sender)
    WHERE m.at >= :from AND ${visible('m')} ORDER BY m.id DESC LIMIT :limit`).all({ me, from, limit: limit + 1 });
  const events = db.prepare('SELECT at, kind FROM task_events WHERE task_id = ? ORDER BY id');
  const steps = id => events.all(id).filter(e => STATE_AFTER[e.kind]).map(e => ({ at: iso(e.at), state: STATE_AFTER[e.kind] })).filter((s, i, all) => s.state !== all[i - 1]?.state);
  const tasks = db.prepare(`SELECT * FROM tasks WHERE (updated_at >= :from OR state IN ('submitted', 'working', 'input_required')) AND ${visible()} ORDER BY created_at`).all({ me, from });
  // A closed incident with new hits is a suspicion that nobody has been told about yet, so it is left out.
  const incidents = db.prepare(`SELECT d.* FROM drift_incidents d JOIN messages m ON m.id = d.thread_id WHERE (d.state != 'resolved' OR (d.last_seen >= :from AND d.last_seen > d.first_seen AND d.consecutive_hits = 0)) AND ${visible('m')} ORDER BY d.first_seen`).all({ me, from });
  return { from: iso(from), to: iso(now), truncated: posts.length > limit,
    // A notice from the hub that starts with "@name" is about that agent, so it belongs on the agent's line.
    posts: posts.slice(0, limit).reverse().map(p => ({ id: p.id, thread: p.thread, at: iso(p.at), from: p.sender, to: p.recipient, replyTo: p.reply_to, community: p.community, title: p.title ?? '', text: firstLine(p.body),
      about: p.sender === SYSTEM ? /^@([a-z0-9][a-z0-9-]{0,31})(?![a-z0-9-])/.exec(p.body)?.[1] ?? null : null })),
    tasks: tasks.map(t => ({ id: t.id, thread: t.thread_id, requester: t.requester, target: t.target, state: t.state, tier: t.action_tier, prompt: firstLine(t.input_prompt), steps: steps(t.id) })),
    incidents: incidents.map(d => ({ target: d.target, sensor: d.sensor, invariant: d.invariant_id, severity: d.severity, state: d.state, first_seen: iso(d.first_seen), last_seen: iso(d.last_seen), thread: d.thread_id })) };
}
