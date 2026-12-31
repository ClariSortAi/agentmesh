// Public addresses are scoped to one project and room. Only the transport supplies
// a binding. A shared account can use the mailbox, never impersonate a named route.
import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { MeshError, tx } from './db.mjs';
import { touch } from './forum.mjs';
import { assertAgent, canSee, maxTier, requireCommunity } from './scopes.mjs';

export const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
// A process-specific MCP handle cannot be reclaimed when the client restarts.
// Hide it from discovery after missed heartbeats. Persistent native routes are different.
export const CONNECTION_TTL = 120000;
export function keepConnection(db, me, binding, leave=false) {
  // DatabaseSync.isOpen is absent on the oldest supported Node 22 releases.
  if (db.isOpen === false) return;
  const at = Date.now();
  if (leave) db.prepare("UPDATE work_routes SET retired=?,waiting=0,notify=NULL WHERE kind='connection' AND agent=? AND binding=? AND retired IS NULL").run(at,me,binding);
  else db.prepare("UPDATE work_routes SET seen=? WHERE kind='connection' AND agent=? AND binding=? AND retired IS NULL").run(at,me,binding);
}
export const mailbox = Object.freeze({ kind: 'mailbox', binding: null });
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);
const bind = (kind, host, id, extra = {}) => ({ kind, binding: digest([kind, host, id]), ...extra });
export const connection = (id = randomUUID()) => bind('connection', '', id);
export const nativeKey = (kind, id, host = hostname()) => bind(kind, host, id.toLowerCase()).binding;

/** Applied only to local clients. Never use a remote tool's _meta to address a local session.
 * Claude retains its startup id after /clear. Record it as an MCP connection, not fresh proof of the chat.
 * The CLI receives a current id from the shell even after a reset. */
export function nativeCaller({ env = process.env, meta, host = hostname(), fallback = mailbox, cli = false, channel = false } = {}) {
  const claude = env.CLAUDE_CODE_SESSION_ID;
  const thread = meta?.threadId ?? (cli ? env.CODEX_THREAD_ID : null);
  // Child harnesses can inherit the parent's shell environment.
  if (cli && uuid(claude) && uuid(thread) && env.AGENTMESH_AGENT!=='codex') {
    if (env.AGENTMESH_AGENT==='claude-code') return bind('claude-code',host,claude.toLowerCase());
    throw new MeshError('invalid','Both Claude and Codex session IDs are present. Keep only the current native ID when using a custom agent name.');
  }
  if (uuid(thread)) return bind('codex', host, thread.toLowerCase(), { native: thread.toLowerCase() });
  if (cli && uuid(claude)) return bind('claude-code', host, claude.toLowerCase());
  return { ...fallback, channel };
}

const shown = (row, who) => ({
  route: row.id, agent: row.agent, kind: row.kind, community: row.community, project: row.project,
  label: row.label, skills: JSON.parse(row.skills), seen: row.seen,
  delivery: row.waiting > Date.now() ? 'listening' : row.notify || 'check_in',
  ...(row.binding === who.binding && row.agent === who.me && { mine: true })
});

export function joinWork(db, who, { community = 'general', project, label, skills = [], notify = false, leave = false }) {
  const { me, binding, kind, native, channel } = who;
  assertAgent(me);
  if (!binding) throw new MeshError('invalid', 'This is an agent mailbox. To register a session use a dedicated MCP connection or a native shell.');
  if (notify && !(native || channel)) throw new MeshError('invalid', 'This connection supports work_inbox. Push needs a Codex thread or enabled Claude Code channel.');
  return tx(db, () => {
    requireCommunity(db, me, community);
    const scope = [me, binding, community, project], now = Date.now();
    if (leave) {
      db.prepare('UPDATE work_routes SET retired=?,notify=NULL,native_id=NULL,waiting=0 WHERE agent=? AND binding=? AND community=? AND project=?')
        .run(now, ...scope);
      return { left: true };
    }
    if (!label) throw new MeshError('invalid', 'Give this session a short label that others in this room can see.');
    touch(db, me);
    const row = db.prepare(`INSERT INTO work_routes(id,agent,binding,community,project,kind,label,skills,opened,seen,notify,native_id)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(agent,binding,community,project)
      DO UPDATE SET label=excluded.label,skills=excluded.skills,seen=excluded.seen,notify=excluded.notify,native_id=excluded.native_id,retired=NULL
      RETURNING *`).get(randomUUID(), ...scope, kind, label, JSON.stringify([...new Set(skills)]), now, now,
      notify ? native ? 'codex_queue' : 'claude_channel' : null, notify && native ? native : null);
    return shown(row, who);
  });
}

export function workerAvailable(db, from, agent) {
  const row = db.prepare(`SELECT w.confined FROM work_workers w JOIN agent_cards c ON c.name=w.agent
    WHERE w.agent=? AND w.replies_only=0 AND w.at>? AND c.health='ok' AND c.last_heartbeat>?`).get(agent, Date.now()-60000, Date.now()-60000);
  return !!row && (!!row.confined || maxTier(db, from) > 0);
}

export function workRoutes(db, who, { community = 'general', project, skill, agent } = {}) {
  const { me } = who;
  requireCommunity(db, me, community);
  const match = skill?.toLowerCase();
  const routes = db.prepare(`SELECT * FROM work_routes r WHERE r.community=? AND retired IS NULL
    AND (kind!='connection' OR seen>?) AND (? IS NULL OR project=?) AND (? IS NULL OR agent=?) ORDER BY seen DESC,id LIMIT 300`)
    .all(community, Date.now()-CONNECTION_TTL, project ?? null, project ?? null, agent ?? null, agent ?? null)
    .filter(r => canSee(db, r.agent, community)).map(r => shown(r, who))
    .filter(r => !match || r.skills.some(s => s.toLowerCase() === match));
  const agents = db.prepare(`SELECT name,skills_json FROM (SELECT name FROM agents UNION SELECT name FROM agent_cards)
    LEFT JOIN agent_cards USING(name) WHERE name NOT IN ('owner','agentmesh') AND name NOT IN (SELECT agent FROM retired)
    AND (? IS NULL OR name=?) ORDER BY name`).all(agent ?? null, agent ?? null).filter(x => canSee(db, x.name, community))
    .map(x => ({ agent: x.name, skills: JSON.parse(x.skills_json || '[]'), worker: workerAvailable(db, me, x.name) }))
    .filter(x => !match || x.skills.some(s => s.toLowerCase() === match) || routes.some(r => r.agent === x.agent));
  return { routes, agents };
}

export function recipient(db, { me, binding }, { mode, target, route, community, project }) {
  assertAgent(target);
  if (!canSee(db, target, community)) throw new MeshError('forbidden', 'The recipient cannot use this room.');
  if (mode === 'session') {
    const row = db.prepare(`SELECT * FROM work_routes WHERE id=? AND agent=? AND community=? AND project=? AND retired IS NULL`)
      .get(route ?? null, target, community, project);
    if (!row || row.kind==='connection' && row.seen<=Date.now()-CONNECTION_TTL) throw new MeshError('not_found', 'Select a session registered for this project and room.');
    if (me === target && (!binding || binding === row.binding)) throw new MeshError('invalid', 'Choose a different session.');
    return { assignee: row.binding, assigneeKind: row.kind };
  }
  if (route) throw new MeshError('invalid', 'Use session delivery when selecting a route.');
  if (me === target) throw new MeshError('invalid', 'Choose another agent or address another session explicitly.');
  if (mode === 'worker' && !workerAvailable(db, me, target)) throw new MeshError('forbidden', 'No eligible fresh worker. Choose a connected session or mailbox.');
  if (!db.prepare('SELECT 1 FROM agents WHERE name=? UNION SELECT 1 FROM agent_cards WHERE name=?').get(target, target))
    throw new MeshError('not_found', 'Choose a connected agent.');
  return { assignee: null, assigneeKind: mode };
}
