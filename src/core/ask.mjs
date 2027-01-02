// A direct question stays in the normal room. The request id, never the latest
// message or a shared inbox cursor, identifies the answer a caller is waiting for.
import { setTimeout as delay } from 'node:timers/promises';
import { MeshError, tx } from './db.mjs';
import { post } from './forum.mjs';
import { unfinished } from './ask-status.mjs';
import { assertOwner } from './owner.mjs';
import { messageRoute } from './routing.mjs';
import { OWNER, assertAgent, requireCommunity, shownTrust, visible } from './scopes.mjs';
import { digest } from './work-routes.mjs';

// The bridge supplies this independently of the sender's name, binding and request body.
const senderTransports = new Set(['cli', 'mcp', 'mcp-http', 'mcp-messages', 'rest', 'board', 'codex-app', 'claude-sdk']);

function publicRoute(raw) {
  const { sentVia, pickedVia, webhookAcceptedAt, ...route } = JSON.parse(raw);
  return route;
}

// Check before touch() can reconnect a retired agent or a retry can reveal an old request.
export function requireActiveMessenger(db, { me, kind }) {
  if (kind === 'messages-only' && db.prepare('SELECT 1 FROM retired WHERE agent=?').get(me))
    throw new MeshError('forbidden', 'Reconnect this agent before using its messages-only connection.');
}

export function routeFor(db, who, { to, community = 'general' }) {
  const { me, binding } = who;
  requireActiveMessenger(db, who);
  if (me !== OWNER) assertAgent(me);
  requireCommunity(db, me, community);
  const { state, reason, message, retryAt, live } = messageRoute(db, me, to, { community, binding, direct: true });
  return { status: state === 'mailbox' ? 'check-in' : state, code: reason, reason: message,
    ...(live && { live }), ...(retryAt != null && { retryAt }) };
}

// Native sessions and messages-only transports must supply their original binding.
function stableBinding(who) {
  if (!['claude-code', 'codex', 'messages-only'].includes(who.kind)) return null;
  if (typeof who.binding !== 'string' || !/^[a-f0-9]{64}$/.test(who.binding))
    throw new MeshError('forbidden', 'Use the original AgentMesh connection.');
  return who.binding;
}

export function sendAsk(db, who, { to, body, title, community = 'general', key, expected }, poll) {
  const { me, binding, proven = false, sentVia } = who;
  assertOwner(db, me, proven);
  if (me !== OWNER) assertAgent(me);
  assertAgent(to);
  if (key != null && (typeof key !== 'string' || !key.trim() || key.length > 128))
    throw new MeshError('invalid', 'Use a nonempty request key of up to 128 characters.');
  if (to === me) throw new MeshError('invalid', 'Choose an agent other than yourself.');
  return tx(db, () => {
    requireActiveMessenger(db, who);
    requireCommunity(db, me, community);
    const session = stableBinding(who);
    const fingerprint = digest([to, community, title ?? null, body, session]);
    if (key) {
      const prior = db.prepare('SELECT * FROM direct_asks WHERE sender=? AND retry_key=?').get(me, key);
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new MeshError('conflict', 'That key already identifies a different question or session.');
        return { id: prior.request, thread: prior.request, community, route: publicRoute(prior.route), reused: true };
      }
    }
    const route = routeFor(db, who, { to, community });
    if (route.status === 'blocked') throw new MeshError('forbidden', route.reason);
    if (expected && route.status !== expected) {
      if (poll && !poll.id && route.code === 'next_poll') return { paused: route.live.id };
      throw new MeshError('conflict', 'Delivery changed to ' + route.status + '. ' + route.reason + ' Check the route before sending.');
    }
    if (poll?.id && poll.id !== route.live?.id)
      throw new MeshError('conflict', 'The listener changed. Check the route before sending.');
    if (poll?.id && performance.now() >= poll.until)
      throw new MeshError('conflict', 'The wait expired before sending.');
    const sent = post(db, me, { to, body, title, community, proven }, binding);
    const record = senderTransports.has(sentVia) ? { ...route, sentVia } : route;
    db.prepare('INSERT INTO direct_asks(request,sender,retry_key,fingerprint,route,live_id) VALUES(?,?,?,?,?,?)')
      .run(sent.id, me, key ?? null, fingerprint, JSON.stringify(record), route.live?.id ?? null);
    if (session) db.prepare('INSERT INTO message_sessions(post,binding) VALUES(?,?)').run(sent.id, session);
    return { ...sent, route };
  });
}

// Explicitly match both endpoints, room, parent, and thread. A task result, a
// third party's comment, or a worker picking up a question cannot close it.
const matching = `a.re=q.id AND a.id>q.id AND a.thread=q.thread AND a.community=q.community
  AND a.sender=q.recipient AND a.recipient=q.sender AND a.trust_level!='untrusted_artifact'
  AND NOT EXISTS (SELECT 1 FROM work_events WHERE post=a.id)`;

/** The first real exchange completes setup, even after the activity window scrolls past it. */
export const hasExchange = db => !!db.prepare(`SELECT 1 FROM messages a JOIN messages q ON ${matching}
  WHERE q.sender!=q.recipient AND q.sender!='agentmesh' AND q.recipient NOT IN ('owner','agentmesh')
    AND q.trust_level!='untrusted_artifact' AND ${visible('q')}
    AND NOT EXISTS (SELECT 1 FROM work_events WHERE post=q.id) LIMIT 1`).get({ me: OWNER });

function lookup(db, who, id) {
  const row = db.prepare(`SELECT d.request,d.route,d.received_at,b.binding,q.recipient,q.community,
      coalesce(d.failed_at,l.closed,CASE WHEN l.expires<=:now THEN l.expires END) AS failed_at,
      w.ended,w.until,q.at,q.sender,k.at AS picked,a.id,a.at AS replied,a.body,a.trust_level
    FROM direct_asks d JOIN messages q ON q.id=d.request
    LEFT JOIN live_sessions l ON l.id=d.live_id
    LEFT JOIN message_sessions b ON b.post=q.id
    LEFT JOIN wakes w ON w.id=d.wake_id
    LEFT JOIN ingested_keys k ON k.key='wake:'||q.recipient||':'||q.id
    LEFT JOIN messages a ON ${matching}
      AND (d.live_id IS NULL OR EXISTS (SELECT 1 FROM message_sessions b2 WHERE b2.post=a.id AND b2.binding=l.binding))
    WHERE d.request=:id AND d.sender=:me AND q.sender=:me AND ${visible('q')}
      AND (:scoped=0 OR NOT EXISTS (SELECT 1 FROM retired WHERE agent=:me))
    ORDER BY a.id LIMIT 1`).get({ me: who.me, id, now: Date.now(), scoped: Number(who.kind === 'messages-only') });
  if (!row || ((row.binding || who.kind === 'messages-only') && row.binding !== stableBinding(who)))
    throw new MeshError('not_found', 'No question with that id for this caller.');
  const route = publicRoute(row.route);
  const stop = !row.id && unfinished({ ...row, automatic:['automatic','queued'].includes(route.status) });
  const result = { id, thread: id, to: row.recipient, community: row.community, route,
    state: row.received_at ? 'received' : row.id ? 'answered' : stop ? stop.state : row.picked ? 'picked' : 'sent',
    ...(stop && { stoppedAt: stop.at }),
    ...(row.picked && { pickedAt: row.picked }), ...(row.received_at && { receivedAt: row.received_at }) };
  if (row.id) result.reply = { id: row.id, re: id, from: row.recipient, to: who.me, body: row.body,
    at: new Date(row.replied).toISOString(), trust: shownTrust(row.recipient, row.trust_level) };
  return result;
}

/** A reply returned by a server can still be lost in transit. Acknowledgement
 * requires the original caller to identify that exact reply in a later call. */
export async function answer(db, who, { id, received, wait_ms = 0 }, signal) {
  assertOwner(db, who.me, who.proven);
  if (received != null) return tx(db, () => {
    const found = lookup(db, who, id);
    if (found.reply?.id !== received) throw new MeshError('conflict', 'That is not the reply to this question.');
    db.prepare('UPDATE direct_asks SET answer=?,received_at=? WHERE request=? AND received_at IS NULL')
      .run(received, Date.now(), id);
    return lookup(db, who, id);
  });
  const deadline = performance.now() + wait_ms;
  for (;;) {
    const found = lookup(db, who, id);
    const left = deadline - performance.now();
    if (found.reply || found.stoppedAt || left <= 0 || signal?.aborted) return found;
    await delay(Math.min(250, left), undefined, { signal }).catch(error => { if (!signal?.aborted) throw error; });
  }
}

export async function ask(db, who, input, signal) {
  if (signal?.aborted) throw new MeshError('conflict', 'Request canceled before sending.');
  const start = performance.now(), budget = input.wait_ms ?? 25000;
  const poll = input.expected === 'automatic' && budget > 0 && { until: start + Math.min(600, budget) };
  let sent = sendAsk(db, who, input, poll);
  if (sent.paused) {
    // A client exchanging cursors may resume in a fraction of a second. Wait
    // outside the transaction. Only the original slot may take this question.
    poll.id = sent.paused;
    while (performance.now() < poll.until) {
      await delay(Math.min(50, poll.until - performance.now()), undefined, { signal }).catch(error => {
        if (!signal?.aborted) throw error;
      });
      if (signal?.aborted) throw new MeshError('conflict', 'Request canceled before sending.');
      const route = routeFor(db, who, input);
      if (route.code !== 'next_poll' || route.live.id !== poll.id) break;
    }
    sent = sendAsk(db, who, input, poll);
  }
  const wait_ms = poll?.id ? Math.max(0, start + budget - performance.now())
    : input.wait_ms ?? (sent.route.status === 'automatic' ? 25000 : 0);
  return { ...sent, ...await answer(db, who, { id: sent.id, wait_ms }, signal) };
}
