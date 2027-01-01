// One answer to "what is this agent doing?", from the best evidence there is, with the time it was last known to be true.
import { listSessions } from './sessions.mjs';
import { listTasks } from './tasks.mjs';

const line = (text, max = 200) => { const first = String(text).trim().split('\n', 1)[0]; return first.length > max ? `${first.slice(0, max)}...` : first; };
const placeOf = s => s.project === 'chat without a project' ? 'a chat' : s.project;
/** "shop (2), api" */
function projectsOf(sessions) {
  const counts = new Map();
  for (const project of sessions.map(placeOf)) counts.set(project, (counts.get(project) ?? 0) + 1);
  return [...counts].map(([project, n]) => n > 1 ? `${project} (${n})` : project).join(', ');
}
const SESSION = { waiting: 'Waiting for an answer in', working: 'Working in', open: 'Open in' };

/**
 * card is one row of listAgents. Returns { state, doing, at, from }.
 * state: working, waiting, open or idle when something shows it; "running" when its program is there and nothing says more, "ended" when that was closed; "said" when there are only the agent's own words; "seen" when it only made contact
 * or was checked; "silent" when its reports stopped; "unknown" when there is nothing. from: task, sessions, check, agent or contact.
 */
export function agentNow(db, me, card, { once = false } = {}) {
  const task = listTasks(db, me, { agent: card.name, state: 'working', limit: 100 }).find(t => t.target === card.name);
  if (task) return { state: 'working', doing: line(task.prompt), at: task.updated_at, from: 'task' };
  const sessions = listSessions(db, me, { agent: card.name, once }), top = sessions[0];
  const checked = card.meta?.checked_at ?? null, now = card.meta?.now, silent = card.health === 'offline';
  const found = ['working', 'idle', 'waiting', 'running', 'ended', 'seen'].includes(now?.state) && [now.doing, now.at].every(value => typeof value === 'string') && !Number.isNaN(Date.parse(now.at)) && !(['working', 'waiting'].includes(now.state) && Date.parse(card.meta.expected_by) <= Date.now()) ? { state: now.state, doing: line(now.doing), at: now.at, from: 'check' } : null;
  if (found?.state === 'working' && !silent && !['waiting', 'working'].includes(top?.state)) return found;
  if (top && top.state !== 'recent') {
    const same = sessions.filter(s => s.state === top.state), detail = same.length === 1 && top.state === 'working' ? top.goal ?? top.step : null; // Only the owner gets these.
    return { state: top.state, doing: line(`${SESSION[top.state]} ${projectsOf(same)}${detail ? `: ${detail}` : ''}`), at: top.at, from: 'sessions' };
  }
  if (['waiting', 'running', 'ended'].includes(found?.state) && !silent) return found;
  if (silent) return { state: 'silent', doing: 'Its reports stopped', at: [card.last_heartbeat, checked].filter(Boolean).sort().at(-1) ?? null, from: 'check' };
  // Nothing is going on now, so the newest of these says the most.
  const past = [top && { state: 'idle', doing: `Last worked in ${placeOf(top)}`, at: top.at, from: 'sessions' }, found, card.working_on && { state: 'said', doing: line(card.working_on), at: card.working_on_since, from: 'agent' }].filter(Boolean);
  if (past.length) return past.sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0))[0];
  if (checked) return { state: 'seen', doing: line(card.summary ?? ''), at: checked, from: 'check' };
  return card.last_seen ? { state: 'seen', doing: '', at: card.last_seen, from: 'contact' } : { state: 'unknown', doing: '', at: null, from: null };
}
