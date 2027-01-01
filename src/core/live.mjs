// An address belongs to one local transport, one room and an explicit list of peers.
// Its public id is not a credential. Never accept the binding from a message.
import { randomUUID } from 'node:crypto';
import { BUSY_TIMEOUT_MS, MeshError, tx } from './db.mjs';
import { MAX_HOPS, claimWake, endWake, hasMailAnswer, markMail, post, register, touch } from './forum.mjs';
import { OWNER, SYSTEM, assertAgent, canSee, requireCommunity, visible } from './scopes.mjs';

const oneShot = kind => kind === 'terminal' || kind === 'receive';
// A one-shot listener renews every second. Leave room for a blocked SQLite
// write before expiring it. Disconnects and explicit cursor holds stay separate.
const lease = kind => oneShot(kind) ? BUSY_TIMEOUT_MS + 3000 : 30_000;
const TURN = 5 * 60_000;
const missing = () => new MeshError('not_found', 'No live question for this session.');
const retired = (db, agent) => db.prepare('SELECT 1 FROM retired WHERE agent=?').get(agent);

function session(db, { me, kind, binding }, id, active = true) {
  const row = db.prepare('SELECT * FROM live_sessions WHERE id=?').get(id);
  // Cleanup can race a sweep of an unused lease. Existing leases always require the original binding.
  if (!active && !row) return;
  if (!row || row.agent !== me || row.kind !== kind || row.binding !== binding) throw missing();
  if (active && (row.closed != null || row.expires <= Date.now() || retired(db, me) || !canSee(db, me, row.community))) throw missing();
  return row;
}

// Reservations make one-shot listeners unavailable even before the first pickup.
const peer = (from, to) => from !== to && ![OWNER, SYSTEM, 'auto'].includes(from);
const offered = `s.community=? AND s.closed IS NULL AND s.expires>?
  AND (s.single_use=0 OR NOT EXISTS (SELECT 1 FROM direct_asks WHERE live_id=s.id))`;
export function liveRoute(db, from, to, community, now) {
  if (!peer(from, to)) return;
  return db.prepare(`SELECT s.id,s.kind FROM live_sessions s WHERE s.agent=? AND ${offered}
    AND EXISTS (SELECT 1 FROM json_each(s.senders) WHERE value IN (?, '*'))`).get(to, community, now, from);
}

// The local board can name a transport, never its session id, binding or list of senders.
// Sender-specific availability still goes through routeFor, including quota and cooldown.
export function activeReceivers(db, community = 'general') {
  const result = new Map();
  const rows = db.prepare(`SELECT s.agent,s.kind,s.senders FROM live_sessions s WHERE ${offered} AND s.kind!='receive-wait'
    AND NOT EXISTS (SELECT 1 FROM retired WHERE agent=s.agent) ORDER BY s.kind`).all(community, Date.now());
  for (const { agent, kind, senders } of rows) {
    if (!canSee(db, agent, community) || !JSON.parse(senders).some(a => a === '*' || (!retired(db, a) && canSee(db, a, community)))) continue;
    const kinds = result.get(agent) ?? [];
    if (!kinds.includes(kind)) kinds.push(kind);
    result.set(agent, kinds);
  }
  return result;
}

export function openLive(db, { me, kind, binding }, { from, community = 'general', once = false }) {
  assertAgent(me);
  if (!['claude-code', 'codex', 'terminal', 'receive', 'mcp-events', 'mcp-webhook', 'grok-webhook'].includes(kind) || typeof binding !== 'string' || !/^[a-f0-9]{64}$/.test(binding))
    throw new MeshError('invalid', 'A live receiver needs its own local session binding.');
  if (from !== '*' && (!Array.isArray(from) || !from.length || from.some(a => !peer(a, me)) || new Set(from).size !== from.length))
    throw new MeshError('invalid', 'Choose distinct sending agents other than this receiver.');
  return tx(db, () => {
    const id = randomUUID(), now = Date.now();
    requireCommunity(db, me, community);
    const senders = from === '*' ? ['*'] : from;
    if (from !== '*') for (const agent of from) requireCommunity(db, assertAgent(agent), community);
    const overlap = from === '*'
      ? db.prepare(`SELECT 1 FROM live_sessions s WHERE s.agent=? AND ${offered}`).get(me, community, now)
      : senders.some(agent => liveRoute(db, agent, me, community, now));
    if (overlap) throw new MeshError('conflict', 'Another session already receives these questions.');
    if (kind === 'grok-webhook') {
      if (me !== 'grok-bot' || retired(db, me)) throw new MeshError('forbidden', 'Connect Grok Bot before enabling this listener.');
      register(db, me);
    } else touch(db, me);
    db.prepare('INSERT INTO live_sessions(id,agent,kind,binding,community,senders,expires,single_use) VALUES(?,?,?,?,?,?,?,?)')
      .run(id, me, kind, binding, community, JSON.stringify(senders), now + lease(kind), Number(oneShot(kind) || once));
    return { id };
  });
}

export function keepLive(db, who, id) {
  return tx(db, () => {
    session(db, who, id);
    db.prepare('UPDATE live_sessions SET expires=max(expires,?) WHERE id=?').run(Date.now() + lease(who.kind), id);
  });
}

// A poll can pause or resume until pickup. Rotate its binding under the same
// lock as the scope check. Only a digest ever reaches the database.
export function rotateReceive(db, who, id, next, { peer, community = 'general', hold_ms }) {
  return tx(db, () => {
    const row = session(db, who, id);
    const pause = row.kind === 'receive' && next.kind === 'receive-wait';
    const resume = row.kind === 'receive-wait' && next.kind === 'receive';
    if ((!pause && !resume) || !row.single_use || next.me !== row.agent
      || row.community !== community || row.senders !== JSON.stringify([peer])) throw missing();
    if (db.prepare('SELECT 1 FROM direct_asks WHERE live_id=? AND (wake_id IS NOT NULL OR failed_at IS NOT NULL)').get(id)) throw missing();
    const expires = Date.now() + (pause ? hold_ms : lease('receive'));
    db.prepare('UPDATE live_sessions SET kind=?, binding=?, expires=? WHERE id=?').run(next.kind, next.binding, expires, id);
    return expires;
  });
}

function eligible(db, listener, mail) {
  return mail && mail.recipient === listener.agent && mail.community === listener.community && peer(mail.sender, listener.agent)
    && JSON.parse(listener.senders).some(a => a === '*' || a === mail.sender)
    && mail.trust_level === 'peer_agent' && mail.hops < MAX_HOPS && !retired(db, mail.sender) && canSee(db, mail.sender, mail.community)
    && !hasMailAnswer(db, listener.agent, mail.id);
}

/** Reserve before notifying. Transport writes never count as the session reading a question. */
export function claimLive(db, who, id, request) {
  // A peer's backlog rejoins at completion, behind peers that arrived while
  // it was running. If the process vanished, use its wake expiry instead.
  const next = (rotate = false) => db.prepare(`SELECT m.* FROM direct_asks d JOIN messages m ON m.id=d.request AND m.sender=d.sender
    ${rotate ? `LEFT JOIN (
      SELECT q.sender,max(coalesce(w.ended,w.until)) AS served FROM direct_asks q JOIN wakes w ON w.id=q.wake_id
      WHERE q.live_id=:id GROUP BY q.sender
    ) recent ON recent.sender=d.sender` : ''}
    WHERE d.live_id=:id AND (:request IS NULL OR d.request=:request) AND d.failed_at IS NULL AND d.wake_id IS NULL
      AND d.answer IS NULL AND m.recipient=:me AND ${visible('m')}
    ORDER BY ${rotate ? 'max(m.at, coalesce(recent.served,0)), recent.served,' : ''} d.request LIMIT 1`)
    .get({ id, request: request ?? null, me: who.me });
  if (!next()) return null;
  return tx(db, () => {
    const row = session(db, who, id), mail = next(who.allPeers && request == null);
    if (!mail) return null;
    if (!eligible(db, row, mail) || mail.at < Date.now() - 86_400_000) {
      db.prepare('UPDATE direct_asks SET failed_at=? WHERE request=?').run(Date.now(), mail.id);
      // An ineligible reservation still consumed this one-shot slot. End the
      // poll now so the client cannot receive another cursor for it.
      if (oneShot(who.kind)) {
        retire(db, row, Date.now());
        return { closed: true };
      }
      return null;
    }
    const wakeId = claimWake(db, who.me, { hops: mail.hops + 1, runMs: TURN });
    if (!wakeId) return null;
    db.prepare('UPDATE direct_asks SET wake_id=? WHERE request=?').run(wakeId, mail.id);
    // A terminal returns the ticket and exits. Its reservation lasts exactly as long as this wake.
    if (oneShot(who.kind))
      db.prepare('UPDATE live_sessions SET expires=(SELECT until FROM wakes WHERE id=?) WHERE id=?').run(wakeId, id);
    return { mail, wakeId };
  });
}

// Opening a native provider can take time. Recheck the reservation and room
// before handing over any text. Only readLive records an actual pickup.
export function claimedMail(db, who, id, request) {
  const row = session(db, who, id);
  const mail = db.prepare(`SELECT m.*,w.id AS wake,w.until FROM direct_asks d JOIN messages m ON m.id=d.request AND m.sender=d.sender
    JOIN wakes w ON w.id=d.wake_id AND w.agent=m.recipient
    WHERE d.live_id=:id AND d.request=:request AND d.failed_at IS NULL AND d.answer IS NULL
      AND w.ended IS NULL AND w.until>:now AND m.recipient=:me AND ${visible('m')}`).get({ id, request, me: who.me, now: Date.now() });
  if (!eligible(db, row, mail)) throw missing();
  return mail;
}

// Record the first confirmed HTTP response while the matching webhook still
// awaits pickup. A delayed response must never be backdated ahead of a read.
export function recordWebhookAcceptance(db, who, slot, request) {
  if (!['grok-webhook', 'mcp-webhook'].includes(who.kind) || !Number.isSafeInteger(request)) return false;
  const at = Date.now();
  try {
    return tx(db, () => {
      const mail = claimedMail(db, who, slot, request);
      if (mail.at > at) return false;
      return db.prepare(`UPDATE direct_asks SET route=json_set(route,'$.webhookAcceptedAt',:at)
        WHERE request=:request AND live_id=:slot AND json_type(route,'$.webhookAcceptedAt') IS NULL
          AND EXISTS (SELECT 1 FROM wakes WHERE id=:wake AND started<=:at AND seen_at IS NULL)`)
        .run({ request, slot, wake:mail.wake, at }).changes === 1;
    });
  } catch (error) {
    // An optional receipt must never end delivery or retry a successful POST.
    if (!(error instanceof MeshError && error.code === 'not_found'))
      console.error('agentmesh: Could not save the webhook acceptance time.');
    return false;
  }
}

export function readLive(db, who, id, request) {
  return tx(db, () => {
    const mail = claimedMail(db, who, id, request);
    markMail(db, who.me, request);
    db.prepare('UPDATE wakes SET seen_at=coalesce(seen_at,?) WHERE id=?').run(Date.now(), mail.wake);
    return { id: request, from: mail.sender, community: mail.community, title: mail.title, body: mail.body, trust: mail.trust_level };
  });
}

export function replyLive(db, who, id, request, body) {
  return tx(db, () => {
    const mail = claimedMail(db, who, id, request);
    if (!db.prepare('SELECT 1 FROM ingested_keys WHERE key=?').get('wake:' + who.me + ':' + request)) throw missing();
    const sent = post(db, who.me, { re: request, to: mail.sender, body }, who.binding, id);
    endWake(db, mail.wake);
    return sent;
  });
}

function fail(db, row, request, now) {
  const pending = db.prepare('SELECT wake_id FROM direct_asks WHERE live_id=? AND request=? AND failed_at IS NULL AND answer IS NULL').get(row.id, request);
  if (!pending || hasMailAnswer(db, row.agent, request)) return;
  db.prepare('UPDATE direct_asks SET failed_at=? WHERE request=?').run(now, request);
  if (pending.wake_id) endWake(db, pending.wake_id);
}

export function failLive(db, who, id, request) {
  return tx(db, () => {
    const row = session(db, who, id, false);
    if (row) fail(db, row, request, Date.now());
  });
}

function retire(db, row, now) {
  db.prepare('UPDATE live_sessions SET closed=? WHERE id=?').run(now, row.id);
  for (const { request } of db.prepare('SELECT request FROM direct_asks WHERE live_id=? AND failed_at IS NULL AND answer IS NULL').all(row.id))
    fail(db, row, request, now);
}

export function closeLive(db, who, id) {
  return tx(db, () => {
    const row = session(db, who, id, false);
    if (row && row.closed == null) retire(db, row, Date.now());
  });
}

export function expireLive(db) {
  const now = Date.now();
  tx(db, () => {
    // A healthy listener can outlive a failed request. End only the expired reservation.
    for (const row of db.prepare(`SELECT s.id,s.agent,d.request FROM direct_asks d
      JOIN live_sessions s ON s.id=d.live_id JOIN wakes w ON w.id=d.wake_id
      WHERE w.ended IS NULL AND w.until<=? AND d.failed_at IS NULL`).all(now)) fail(db, row, row.request, now);
    for (const row of db.prepare('SELECT id,agent FROM live_sessions WHERE closed IS NULL AND expires<=?').all(now)) retire(db, row, now);
    db.prepare('DELETE FROM live_sessions WHERE closed IS NOT NULL AND NOT EXISTS (SELECT 1 FROM direct_asks WHERE live_id=live_sessions.id)').run();
  });
}
