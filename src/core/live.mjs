// An address belongs to one local transport, one room and an explicit list of peers.
// Its public id is not a credential. Never accept the binding from a message.
import { randomUUID } from 'node:crypto';
import { MeshError, tx } from './db.mjs';
import { MAX_HOPS, claimWake, endWake, hasMailAnswer, markMail, post, touch } from './forum.mjs';
import { assertAgent, canSee, requireCommunity, visible } from './scopes.mjs';

const lease = kind => kind === 'terminal' ? 3000 : 30_000;
const TURN = 5 * 60_000;
const missing = () => new MeshError('not_found', 'No live question for this session.');
const retired = (db, agent) => db.prepare('SELECT 1 FROM retired WHERE agent=?').get(agent);

function session(db, { me, kind, binding }, id, active = true) {
  const row = db.prepare('SELECT * FROM live_sessions WHERE id=? AND agent=? AND kind=? AND binding=?').get(id, me, kind, binding);
  if (!row || (active && (row.closed != null || row.expires <= Date.now() || retired(db, me) || !canSee(db, me, row.community)))) throw missing();
  return row;
}

/** Terminal listeners accept a single question, even between the send and pickup transactions. */
export function liveRoute(db, from, to, community, now) {
  return db.prepare(`SELECT s.id,s.kind FROM live_sessions s WHERE s.agent=? AND s.community=? AND s.closed IS NULL AND s.expires>?
    AND EXISTS (SELECT 1 FROM json_each(s.senders) WHERE value=?)
    AND (s.kind!='terminal' OR NOT EXISTS (SELECT 1 FROM direct_asks WHERE live_id=s.id))`).get(to, community, now, from);
}

export function openLive(db, { me, kind, binding }, { from, community = 'general' }) {
  assertAgent(me);
  if (!['claude-code', 'codex', 'terminal'].includes(kind) || typeof binding !== 'string' || !/^[a-f0-9]{64}$/.test(binding))
    throw new MeshError('invalid', 'A live receiver needs its own local session binding.');
  if (!Array.isArray(from) || !from.length || from.includes(me) || new Set(from).size !== from.length)
    throw new MeshError('invalid', 'Choose distinct sending agents other than this receiver.');
  return tx(db, () => {
    const id = randomUUID(), now = Date.now();
    requireCommunity(db, me, community);
    for (const agent of from) {
      assertAgent(agent);
      requireCommunity(db, agent, community);
      if (liveRoute(db, agent, me, community, now)) throw new MeshError('conflict', 'Another session already receives these questions.');
    }
    touch(db, me);
    db.prepare('INSERT INTO live_sessions(id,agent,kind,binding,community,senders,expires) VALUES(?,?,?,?,?,?,?)')
      .run(id, me, kind, binding, community, JSON.stringify(from), now + lease(kind));
    return { id };
  });
}

export function keepLive(db, who, id) {
  return tx(db, () => {
    session(db, who, id);
    db.prepare('UPDATE live_sessions SET expires=max(expires,?) WHERE id=?').run(Date.now() + lease(who.kind), id);
  });
}

function eligible(db, listener, mail) {
  return mail && mail.recipient === listener.agent && mail.community === listener.community && JSON.parse(listener.senders).includes(mail.sender)
    && mail.trust_level === 'peer_agent' && mail.hops < MAX_HOPS && !retired(db, mail.sender) && canSee(db, mail.sender, mail.community)
    && !hasMailAnswer(db, listener.agent, mail.id);
}

/** Reserve before notifying. Transport writes never count as the session reading a question. */
export function claimLive(db, who, id, request) {
  const next = () => db.prepare(`SELECT m.* FROM direct_asks d JOIN messages m ON m.id=d.request AND m.sender=d.sender
    WHERE d.live_id=:id AND (:request IS NULL OR d.request=:request) AND d.failed_at IS NULL AND d.wake_id IS NULL
      AND d.answer IS NULL AND m.recipient=:me AND ${visible('m')} ORDER BY d.request LIMIT 1`)
    .get({ id, request: request ?? null, me: who.me });
  if (!next()) return null;
  return tx(db, () => {
    const row = session(db, who, id), mail = next();
    if (!mail) return null;
    if (!eligible(db, row, mail) || mail.at < Date.now() - 86_400_000) {
      db.prepare('UPDATE direct_asks SET failed_at=? WHERE request=?').run(Date.now(), mail.id);
      return null;
    }
    const wakeId = claimWake(db, who.me, { hops: mail.hops + 1, runMs: TURN });
    if (!wakeId) return null;
    db.prepare('UPDATE direct_asks SET wake_id=? WHERE request=?').run(wakeId, mail.id);
    return { mail, wakeId };
  });
}

function claimed(db, who, id, request) {
  const row = session(db, who, id);
  const mail = db.prepare(`SELECT m.*,w.id AS wake,w.until FROM direct_asks d JOIN messages m ON m.id=d.request AND m.sender=d.sender
    JOIN wakes w ON w.id=d.wake_id AND w.agent=m.recipient
    WHERE d.live_id=:id AND d.request=:request AND d.failed_at IS NULL AND d.answer IS NULL
      AND w.ended IS NULL AND w.until>:now AND m.recipient=:me AND ${visible('m')}`).get({ id, request, me: who.me, now: Date.now() });
  if (!eligible(db, row, mail)) throw missing();
  return mail;
}

/** A one-shot terminal can exit after pickup. Its return ticket expires with this wake. */
export function pauseLive(db, who, id, request) {
  return tx(db, () => {
    if (who.kind !== 'terminal') throw missing();
    const mail = claimed(db, who, id, request);
    db.prepare('UPDATE live_sessions SET expires=? WHERE id=?').run(mail.until, id);
  });
}

export function readLive(db, who, id, request) {
  return tx(db, () => {
    const mail = claimed(db, who, id, request);
    markMail(db, who.me, request);
    db.prepare('UPDATE wakes SET seen_at=coalesce(seen_at,?) WHERE id=?').run(Date.now(), mail.wake);
    return { id: request, from: mail.sender, community: mail.community, title: mail.title, body: mail.body, trust: mail.trust_level };
  });
}

export function replyLive(db, who, id, request, body) {
  return tx(db, () => {
    const mail = claimed(db, who, id, request);
    const sent = post(db, who.me, { re: request, to: mail.sender, body }, who.binding, id);
    markMail(db, who.me, request);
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
  return tx(db, () => fail(db, session(db, who, id, false), request, Date.now()));
}

function retire(db, row, now) {
  db.prepare('UPDATE live_sessions SET closed=? WHERE id=?').run(now, row.id);
  for (const { request } of db.prepare('SELECT request FROM direct_asks WHERE live_id=? AND failed_at IS NULL AND answer IS NULL').all(row.id))
    fail(db, row, request, now);
}

export function closeLive(db, who, id) {
  return tx(db, () => {
    const row = session(db, who, id, false);
    if (row.closed == null) retire(db, row, Date.now());
  });
}

export function expireLive(db) {
  const now = Date.now();
  tx(db, () => {
    for (const row of db.prepare('SELECT id,agent FROM live_sessions WHERE closed IS NULL AND expires<=?').all(now)) retire(db, row, now);
    db.prepare('DELETE FROM live_sessions WHERE closed IS NOT NULL AND NOT EXISTS (SELECT 1 FROM direct_asks WHERE live_id=live_sessions.id)').run();
  });
}
