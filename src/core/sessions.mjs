// The sessions that each agent has open, such as ten Claude Code windows. Sensors keep the list, so nobody has to register one.
import { tx } from './db.mjs';
import { OWNER, visible } from './scopes.mjs';

export const STATES = ['waiting', 'working', 'open', 'recent']; // In the order in which they matter to a person.
export const MAX_SESSIONS = 100; // Per report.

/** Replaces what one source reported before. A local sensor speaks for all its communities at once, a report from another machine for one. */
export function saveSessions(db, { source, agent, community = null }, sessions, until) {
  tx(db, () => {
    db.prepare('DELETE FROM sessions WHERE source = :source AND (:community IS NULL OR community = :community)').run({ source, community });
    const add = db.prepare('INSERT OR REPLACE INTO sessions (source, id, agent, community, project, branch, title, private_title, state, at, until, private_step, step_at, private_goal, goal_at, checkout) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const told = line => [line?.text ?? null, line ? Date.parse(line.at) : null];
    for (const s of sessions) add.run(source, s.id, agent, s.community ?? community, s.project, s.branch ?? null, s.title ?? null, s.private_title ?? null, s.state, Date.parse(s.at), until, ...told(s.private_step), ...told(s.private_goal), s.checkout ?? null);
  });
}

/** What only the owner and the agent itself see: the title, the goal and the latest step, the last two with their age. */
const own = s => ({ ...(s.private_title && { title: s.private_title }), ...(s.private_goal && { goal: s.private_goal, goal_at: new Date(s.goal_at).toISOString() }), ...(s.private_step && { step: s.private_step, step_at: new Date(s.step_at).toISOString() }) });

/** What the caller may see. `checkouts` adds a code for the copy of the repository it works in, for use inside the hub only. A list that is no longer renewed runs out, because its machine is off or its sensor is gone. */
export function listSessions(db, me, { agent = null, limit = MAX_SESSIONS, checkouts = false } = {}) {
  return db.prepare(`SELECT s.*, c.restricted FROM sessions s JOIN communities c ON c.name = s.community WHERE s.until > :now AND (:agent IS NULL OR s.agent = :agent) AND ${visible('s')}
    ORDER BY CASE s.state ${STATES.map((state, i) => `WHEN '${state}' THEN ${i}`).join(' ')} END, s.at DESC, s.id LIMIT :limit`).all({ me, agent, now: Date.now(), limit })
    .map(s => ({ id: s.id, agent: s.agent, community: s.community, restricted: Boolean(s.restricted), project: s.project, ...(s.branch && { branch: s.branch }), ...(s.title && { title: s.title }), ...([OWNER, s.agent].includes(me) && own(s)), ...(checkouts && s.checkout && { checkout: s.checkout }), state: s.state, at: new Date(s.at).toISOString() }));
}

/** How many of them are waiting, working, open or recent. */
export const countSessions = sessions => Object.fromEntries(STATES.map(state => [state, sessions.filter(s => s.state === state).length]));
