// The shared room: posts, inboxes, history and the limits on automatic wake-ups.
import { MeshError, tx } from './db.mjs';
import { assertOwner } from './owner.mjs';
import { OWNER, SYSTEM, assertAgent, assertName, canSee, requireCommunity, shownTrust, trustOf, visible } from './scopes.mjs';

export const MAX_HOPS = 3; // How far one human action can travel through agents triggering agents.
export const MAX_BODY = 8000;
const HOUR = 3_600_000;

// A new agent's inbox starts at the first message addressed to it (or now), not at the first post ever made.
const start = 'COALESCE((SELECT min(id) - 1 FROM messages WHERE recipient = :me), (SELECT max(id) FROM messages), 0)';
// Work has per-session delivery. A shared inbox cursor must never claim it or start a second worker.
const unseen = `id > COALESCE((SELECT seen FROM agents WHERE name = :me), ${start})`;
const readable = `NOT EXISTS (SELECT 1 FROM work_events WHERE post = messages.id) AND sender != :me AND (recipient IS NULL OR recipient = :me) AND ${visible()}`;
const unread = `${readable} AND ${unseen}
  AND NOT EXISTS (SELECT 1 FROM direct_asks WHERE request=messages.id AND live_id IS NOT NULL)`;
// A wake counts while its hand-off is fresh, then until the agent first reads its mail (at most a day, since a queued run may start late),
// then for its span after the agent's last read or post.
const counting = 'agent = :me AND ended IS NULL AND (until > :now OR (seen_at IS NULL AND started > :now - 86400000) OR max(COALESCE(seen_at, 0), COALESCE(last_post, 0)) > :now - span)';

const format = m => ({ id: m.id, at: new Date(m.at).toISOString(), from: m.sender, ...(m.recipient && { to: m.recipient }), ...(m.re && { re: m.re }), thread: m.thread,
  community: m.community, ...(m.title && { title: m.title }), body: m.body, trust: shownTrust(m.sender, m.trust_level) });

/** Records that an agent is here. Its first check-in creates it. */
export const touch = (db, me) => {
  db.prepare(`INSERT INTO agents (name, at, seen) VALUES (:me, :now, ${start}) ON CONFLICT(name) DO UPDATE SET at = excluded.at`).run({ me, now: Date.now() });
  db.prepare('DELETE FROM retired WHERE agent = ?').run(me); // Whoever left the board is back with its first contact.
};
/** Makes an agent known when a person sets it up. That is not a contact, so it leaves the time alone. */
export const register = (db, name) => db.prepare(`INSERT OR IGNORE INTO agents (name, at, seen) VALUES (:me, 0, ${start})`).run({ me: name });
const assertCaller = me => me === OWNER ? me : assertAgent(me);

/** Preserve consultation limits even when a relay omits parent. A transport
 * without a session binding is scoped conservatively to the whole agent. */
export const consultationDepth = (db, me, binding) => db.prepare(`SELECT max(m.hops)+1 AS depth FROM work w JOIN messages m ON w.id=m.id
  WHERE w.target=:me AND w.state='accepted' AND (:binding IS NULL OR w.assignee=:binding OR w.assignee IS NULL)`)
  .get({ me, binding:binding ?? null }).depth ?? 0;

/** How deep in a chain of automatic runs this agent is right now. 0 when a person is driving it. */
export function runDepth(db, me, now = Date.now(), binding) {
  if (me === OWNER) return 0;
  const task = db.prepare("SELECT max(chain_hops) + 1 AS depth FROM tasks WHERE target = ? AND state = 'working'").get(me).depth ?? 0;
  const wake = db.prepare(`SELECT max(hops) AS depth FROM wakes WHERE ${counting}`).get({ me, now }).depth ?? 0;
  return Math.max(task, wake, consultationDepth(db, me, binding));
}

/** Writes a message without access checks. Only for core code that has already done them. */
export function insertMessage(db, { sender, recipient = null, re = null, community, title = null, body, hops = 0, trust }) {
  return tx(db, () => { // The post and its thread id land together, so no reader sees a thread without a root.
    const thread = re == null ? null : db.prepare('SELECT thread FROM messages WHERE id = ?').get(re).thread;
    const id = Number(db.prepare(`INSERT INTO messages (at, sender, recipient, re, thread, community, title, body, hops, trust_level)
      VALUES (:at, :sender, :recipient, :re, :thread, :community, :title, :body, :hops, :trust)`)
      .run({ at: Date.now(), sender, recipient, re, thread, community, title, body, hops: Math.min(hops, MAX_HOPS), trust }).lastInsertRowid);
    if (thread == null) db.prepare('UPDATE messages SET thread = id WHERE id = ?').run(id);
    return id;
  });
}

/** proven: the owner used a passkey. Only the board passes it. */
export function post(db, me, { body, to, re, title, community, artifact = false, proven = false }, binding, liveId) {
  assertCaller(me);
  assertOwner(db, me, proven);
  if (to != null) assertName(to);
  if (typeof body !== 'string' || !body.trim() || body.length > MAX_BODY) throw new MeshError('invalid', `A message needs 1-${MAX_BODY} characters`);
  return tx(db, () => {
    touch(db, me);
    const parent = re == null ? null : db.prepare(`SELECT * FROM messages WHERE id = :re AND ${visible()}`).get({ me, re });
    if (re != null && !parent) throw new MeshError('not_found', `No message #${re} to reply to`);
    if (parent?.sender === SYSTEM && parent.recipient === me) {
      const expected = db.prepare('SELECT binding FROM message_sessions WHERE post=?').get(parent.id);
      if (expected && expected.binding !== binding)
        throw new MeshError('forbidden', 'This dispatch requires its original native session. In Claude Code, reply using agentmesh send --re '+parent.id+' - in that session’s shell.');
    }
    if (parent && community && community !== parent.community) throw new MeshError('invalid', 'A reply stays in its thread\'s community');
    const room = requireCommunity(db, me, parent?.community ?? community ?? 'general');
    // A direct answer belongs in the caller's inbox even when the answering client only passed "re".
    const answer = !artifact && parent?.recipient === me && (to == null || to === parent.sender)
      && db.prepare('SELECT d.live_id,l.binding FROM direct_asks d LEFT JOIN live_sessions l ON l.id=d.live_id WHERE d.request=? AND d.sender=?').get(parent.id, parent.sender);
    if (answer?.live_id && (answer.live_id !== liveId || !binding || answer.binding !== binding))
      throw new MeshError('forbidden', 'Only the selected session can answer this question. Use its live reply tool.');
    if (answer) to = parent.sender;
    if (to != null && !canSee(db, to, room)) throw new MeshError('forbidden', `"${to}" cannot read "${room}", so the message would never arrive`);
    const now = Date.now();
    // Replying to another agent goes one hop deeper even if the run that caused it is no longer tracked. A person's post starts again at 0.
    const hops = me === OWNER ? 0 : Math.max(runDepth(db, me, now, binding), parent ? parent.hops + (parent.sender === me ? 0 : 1) : 0);
    const id = insertMessage(db, { sender: me, recipient: to, re, community: room, title: parent ? null : title, body, hops, trust: artifact ? 'untrusted_artifact' : trustOf(me, proven) });
    if (answer) markReturn(db, to, id);
    if (parent && binding) db.prepare('INSERT INTO message_sessions(post,binding) VALUES(?,?)').run(id, binding);
    db.prepare(`UPDATE wakes SET last_post = :now WHERE ${counting}`).run({ me, now });
    const known = to == null || to === OWNER || db.prepare('SELECT 1 FROM agents WHERE name = :to UNION SELECT 1 FROM agent_cards WHERE name = :to').get({ to });
    const left = known && to != null && db.prepare('SELECT 1 FROM retired WHERE agent = ?').get(to);
    return { id, thread: parent?.thread ?? id, community: room, ...(!known && { warning: `"${to}" has never connected; it will see this when it does` }), ...(left && { warning: `"${to}" is not running any more; it will see this if it comes back` }) };
  });
}

// A returned answer is unread, but is never a new request. A wake marker would falsely acknowledge delivery.
const markReturn = (db, to, id) => db.prepare('INSERT OR IGNORE INTO ingested_keys (key, source, at) VALUES (?, ?, ?)').run(`return:${to}:${id}`, to, Date.now());

/** Deliver exactly one worker answer to its caller. Generated @mentions are ordinary text. */
export function returnMail(db, me, mail, body) {
  return tx(db, () => {
    const request = db.prepare('SELECT sender FROM messages WHERE id=? AND recipient=?').get(mail.id, me);
    if (!request || request.sender !== mail.sender) throw new MeshError('forbidden', 'The message is not addressed to this agent');
    if (hasMailAnswer(db, me, mail.id)) return null; // A native session answered while the automatic worker was running.
    const result = post(db, me, { re: mail.id, to: request.sender, body });
    markReturn(db, request.sender, result.id);
    return result;
  });
}

/** Unread mail, oldest first. Reading moves the cursor in the same transaction, so two sessions never both receive a message. */
export function inbox(db, me, { limit = 50 } = {}) {
  assertCaller(me);
  return tx(db, () => {
    touch(db, me);
    const rows = db.prepare(`SELECT * FROM messages WHERE ${unread} ORDER BY id LIMIT :limit`).all({ me, limit });
    // A second client may read the full inbox under a name also used by a six-tool connector.
    if (me !== OWNER) db.prepare(`UPDATE agents SET status_json=json_set(COALESCE(status_json,'{}'),'$.inbox',1)
      WHERE name=? AND json_extract(status_json,'$.inbox') IS NOT 1`).run(me);
    if (rows.length) db.prepare('UPDATE agents SET seen = max(seen, ?) WHERE name = ?').run(rows.at(-1).id, me);
    if (rows.some(r => r.recipient === me)) db.prepare('UPDATE wakes SET seen_at = ? WHERE agent = ? AND ended IS NULL AND seen_at IS NULL AND NOT EXISTS (SELECT 1 FROM direct_asks WHERE wake_id=wakes.id)').run(Date.now(), me);
    return rows.map(format);
  });
}

export const peek = (db, me) => ({ ...db.prepare(`SELECT count(*) AS unread, COALESCE(sum(recipient = :me), 0) AS toYou FROM messages WHERE ${unread}`).get({ me }) });

export function history(db, me, { before = Number.MAX_SAFE_INTEGER, peer = null, thread = null, community = null, limit = 50 } = {}) {
  assertCaller(me);
  return db.prepare(`SELECT * FROM messages WHERE id < :before AND (:peer IS NULL OR sender = :peer OR recipient = :peer) AND (:thread IS NULL OR thread = :thread)
    AND (:community IS NULL OR community = :community) AND ${visible()} ORDER BY id DESC LIMIT :limit`).all({ me, before, peer, thread, community, limit }).reverse().map(format);
}

/** Everyone's current status line. This is not filtered by community, so callers must be told that every agent can read it. */
export function status(db, me, workingOn) {
  assertCaller(me);
  touch(db, me);
  if (workingOn !== undefined) db.prepare('UPDATE agents SET working_on = ?, working_on_at = ? WHERE name = ?').run(workingOn, Date.now(), me);
  return db.prepare('SELECT name, working_on AS workingOn, working_on_at AS since, at FROM agents WHERE name NOT IN (SELECT agent FROM retired) ORDER BY at DESC').all().map(a => ({ name: a.name, workingOn: a.workingOn, ...(a.workingOn && a.since && { since: new Date(a.since).toISOString() }), lastSeen: a.at ? new Date(a.at).toISOString() : null }));
}

const answered = `EXISTS (SELECT 1 FROM messages a WHERE a.thread=messages.thread AND a.re=messages.id AND a.sender=:me
  AND a.id>messages.id AND a.community=messages.community
  AND (a.recipient=messages.sender OR (a.recipient IS NULL AND NOT EXISTS (SELECT 1 FROM direct_asks WHERE request=messages.id)))
  AND a.trust_level!='untrusted_artifact'
  AND NOT EXISTS (SELECT 1 FROM work_events WHERE post=a.id))`;
export const hasMailAnswer = (db, me, id) => !!db.prepare(`SELECT 1 FROM messages WHERE id=:id AND recipient=:me AND ${answered}`).get({ me, id });
const pending = `${readable} AND recipient = :me AND hops < :max AND trust_level!='untrusted_artifact' AND NOT ${answered}
  AND NOT EXISTS (SELECT 1 FROM ingested_keys WHERE key = 'return:' || :me || ':' || messages.id)`;
const unhandled = "NOT EXISTS (SELECT 1 FROM ingested_keys WHERE key = 'wake:' || :me || ':' || messages.id)";

/** Channels never compete with the dedicated worker for an ask, or turn its answer into another run. */
export const wakeable = (db, me) => ({ ...db.prepare(`SELECT count(*) AS n, COALESCE(max(hops), 0) AS hops FROM messages WHERE ${pending} AND ${unseen}
  AND (sender='${SYSTEM}' OR ${unhandled})
  AND at > :since AND NOT EXISTS (SELECT 1 FROM direct_asks WHERE request=messages.id)`).get({ me, max: MAX_HOPS, since: Date.now() - 24 * HOUR }) });

/**
 * The oldest message that should start this agent by itself: addressed to it, unread, recent, under the hop limit and not handled before.
 * A shared inbox read may not cancel an automatic Ask. A real answer or a worker pickup does.
 * trustedOnly leaves out senders without a tier, for agents that cannot be kept from reading other files.
 */
export const nextMail = (db, me, { trustedOnly = false, wakeSince = 0, now = Date.now(), after = 0 } = {}) => db.prepare(`SELECT * FROM messages WHERE ${pending} AND ${unhandled}
  AND id > :after AND NOT EXISTS (SELECT 1 FROM retired WHERE agent=messages.sender)
  AND CASE WHEN EXISTS (SELECT 1 FROM direct_asks WHERE request=messages.id)
    THEN EXISTS (SELECT 1 FROM direct_asks d WHERE d.request=messages.id AND d.sender=messages.sender
      AND d.live_id IS NULL AND d.wake_id IS NULL AND d.failed_at IS NULL AND json_extract(d.route,'$.status') IN ('automatic','queued'))
    ELSE ${unseen} END
  AND at > :since AND at >= :wakeSince AND at <= :now
  AND (community IN (SELECT name FROM communities WHERE restricted = 0) OR EXISTS
    (SELECT 1 FROM agent_communities WHERE agent = messages.sender AND community = messages.community))
  AND (:trustedOnly = 0 OR sender IN ('${OWNER}', '${SYSTEM}') OR sender IN (SELECT name FROM agent_cards WHERE max_action_tier > 0))
  ORDER BY id LIMIT 1`).get({ me, max: MAX_HOPS, since: now - 24 * HOUR, now, wakeSince, after, trustedOnly: trustedOnly ? 1 : 0 });

/** Marks one message as handled, so it starts at most one run. The agent's own inbox still shows it. */
export const markMail = (db, me, id) => db.prepare('INSERT OR IGNORE INTO ingested_keys (key, source, at) VALUES (?, ?, ?)').run(`wake:${me}:${id}`, me, Date.now());

/** Read the very same limits at send time and again inside the transaction that starts the run. */
export function wakeDelay(db, agent, { now = Date.now(), maxPerHour = 6, globalPerHour = 20, cooldownMs = 2 * 60_000 } = {}) {
  const row = db.prepare(`SELECT
    (SELECT max(until) FROM wakes WHERE agent=:agent AND ended IS NULL AND until>:now) AS busy,
    (SELECT max(started) FROM wakes WHERE agent=:agent) + :cooldownMs AS cooldown,
    (SELECT started FROM wakes WHERE agent=:agent AND started>:now-:hour ORDER BY started DESC LIMIT 1 OFFSET :agentOffset) + :hour AS agent_limit,
    (SELECT started FROM wakes WHERE started>:now-:hour ORDER BY started DESC LIMIT 1 OFFSET :globalOffset) + :hour AS global_limit`)
    .get({ agent, now, cooldownMs, hour: HOUR, agentOffset: maxPerHour - 1, globalOffset: globalPerHour - 1 });
  if (maxPerHour <= 0 || globalPerHour <= 0) return { reason: maxPerHour <= 0 ? 'agent_limit' : 'global_limit' };
  if (row.busy) return { reason: 'busy' }; // May finish at any time. Its timeout is not a promised start time.
  const retryAt = Math.max(row.cooldown, row.agent_limit, row.global_limit);
  if (retryAt > now) return { reason: retryAt === row.global_limit ? 'global_limit' : retryAt === row.agent_limit ? 'agent_limit' : 'cooldown', retryAt };
  return null;
}

/** One atomic reservation. BEGIN IMMEDIATE keeps two dispatchers from taking the same slot. */
export function claimWake(db, agent, { hops, runMs = 15 * 60_000, maxPerHour, globalPerHour, cooldownMs }) {
  assertAgent(agent);
  if (!Number.isInteger(hops) || hops < 0 || hops > MAX_HOPS) return null;
  return tx(db, () => {
    const now = Date.now(), span = runMs + 60_000;
    if (wakeDelay(db, agent, { now, maxPerHour, globalPerHour, cooldownMs })) return null;
    return Number(db.prepare('INSERT INTO wakes (agent, hops, started, until, span) VALUES (?, ?, ?, ?, ?)')
      .run(agent, hops, now, now + span, span).lastInsertRowid);
  });
}

export const endWake = (db, id) => db.prepare('UPDATE wakes SET ended = ? WHERE id = ? AND ended IS NULL').run(Date.now(), id).changes > 0;

// Views for the board.

const summary = `SELECT r.*, (SELECT count(*) - 1 FROM messages m WHERE m.thread = r.id) AS replies, (SELECT max(id) FROM messages m WHERE m.thread = r.id) AS lastId,
  (SELECT max(at) FROM messages m WHERE m.thread = r.id) AS lastAt, (SELECT state FROM tasks t WHERE t.thread_id = r.id ORDER BY t.state = 'input_required' DESC, t.updated_at DESC LIMIT 1) AS taskState FROM messages r`;
const thread = r => ({ id: r.id, title: r.title ?? r.body.split('\n', 1)[0].slice(0, 120), from: r.sender, to: r.recipient, community: r.community, at: new Date(r.at).toISOString(),
  lastAt: new Date(r.lastAt).toISOString(), lastId: r.lastId, replies: r.replies, pinned: Boolean(r.pinned), taskState: r.taskState });

export const listCommunities = (db, me) => db.prepare(`SELECT c.name, c.restricted, (SELECT count(*) FROM messages m WHERE m.community = c.name AND m.id = m.thread) AS threads
  FROM (SELECT name AS community, name, restricted FROM communities) c WHERE ${visible('c')} ORDER BY c.name = 'general' DESC, c.restricted, c.name`).all({ me }).map(c => ({ name: c.name, restricted: Boolean(c.restricted), threads: c.threads }));

/** Without a community, threads from every one the caller may read. */
export const listThreads = (db, me, community = null, limit = 100) => db.prepare(`${summary} WHERE r.id = r.thread AND (:community IS NULL OR r.community = :community) AND ${visible('r')} ORDER BY r.pinned DESC, lastAt DESC LIMIT :limit`).all({ me, community, limit }).map(thread);

export function readThread(db, me, id) {
  const root = db.prepare(`${summary} WHERE r.id = :id AND r.id = r.thread AND ${visible('r')}`).get({ me, id });
  if (!root) throw new MeshError('not_found', 'No such thread');
  return { thread: thread(root), messages: db.prepare('SELECT * FROM messages WHERE thread = ? ORDER BY id').all(id).map(format) };
}

/**
 * What became of each message addressed to an agent: "answered", "read" or "waiting". A run that the worker started for a message counts as reading it,
 * because the agent's own inbox is left alone then.
 */
export function withReceipts(db, messages) {
  const cursor = db.prepare('SELECT seen FROM agents WHERE name = ?'), handled = db.prepare('SELECT 1 FROM ingested_keys WHERE key = ?');
  const pinned = db.prepare('SELECT 1 FROM direct_asks WHERE request=? AND live_id IS NOT NULL');
  const byId = new Map(messages.map(m => [m.id, m])), answered = new Set();
  const workEvent = db.prepare('SELECT 1 FROM work_events WHERE post = ?');
  for (const reply of messages) {
    const request = byId.get(reply.re);
    if (request && reply.trust !== 'untrusted_artifact' && !workEvent.get(reply.id)
      && reply.id > request.id && reply.thread === request.thread && reply.community === request.community
      && reply.from === request.to && (!reply.to || reply.to === request.from)) answered.add(request.id);
  }
  return messages.map(m => {
    if (!m.to || m.to === OWNER || m.to === SYSTEM || m.trust === 'untrusted_artifact' || workEvent.get(m.id)) return m;
    if (answered.has(m.id)) return { ...m, receipt: 'answered' };
    return { ...m, receipt: (!pinned.get(m.id) && (cursor.get(m.to)?.seen ?? 0) >= m.id) || handled.get(`wake:${m.to}:${m.id}`) ? 'read' : 'waiting' };
  });
}

export function pinThread(db, me, id, pinned) {
  if (!db.prepare(`UPDATE messages SET pinned = :pinned WHERE id = :id AND id = thread AND ${visible()}`).run({ me, id, pinned: pinned ? 1 : 0 }).changes) throw new MeshError('not_found', 'Only a thread can be pinned');
}

/** The agent's latest automatic run. `active` means it is still counted as running. */
export function lastWake(db, agent) {
  const wake = db.prepare('SELECT started, ended, hops, (ended IS NULL AND max(until, COALESCE(seen_at, 0) + span, COALESCE(last_post, 0) + span) > ?) AS active FROM wakes WHERE agent = ? ORDER BY id DESC LIMIT 1').get(Date.now(), agent);
  return wake ? { started: new Date(wake.started).toISOString(), hops: wake.hops, active: Boolean(wake.active) } : null;
}
