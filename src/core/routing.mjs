// Direct mail has a separate, narrower execution path than tasks and consultations.
// A worker able to answer in isolation does not thereby gain access to a project.
import { MeshError, tx } from './db.mjs';
import { MAX_HOPS, claimWake, endWake, hasMailAnswer, markMail, nextMail, runDepth, wakeDelay } from './forum.mjs';
import { liveRoute } from './live.mjs';
import { HEARTBEAT_MS } from './reconciler.mjs';
import { OWNER, SYSTEM, assertAgent, assertName, canSee, maxTier } from './scopes.mjs';

const blocked = (reason, message) => ({ state: 'blocked', reason, message });
const mailbox = (reason, message) => ({ state: 'mailbox', reason, message });
const queue = {
  busy: 'The agent is working. Your question will wait for a free slot.',
  cooldown: 'The agent will pick this up after its cooldown.',
  agent_limit: 'The agent has reached its hourly limit.',
  global_limit: 'The hub has reached its hourly limit.',
};

const fresh = (at, now) => at > now - HEARTBEAT_MS && at <= now;

/** A prediction, never permission to execute. The worker checks again when claiming this message. */
export function messageRoute(db, from, to, { community = 'general', hops, binding, direct = false, now = Date.now() } = {}) {
  try {
    if (from !== OWNER && from !== SYSTEM) assertAgent(from);
    assertName(to);
  } catch (error) {
    if (!(error instanceof MeshError)) throw error;
    return blocked('invalid', error.message);
  }
  if (from === to || to === SYSTEM) return blocked('invalid', 'Choose another agent.');
  if (!canSee(db, from, community) || !canSee(db, to, community)) return blocked('forbidden', 'Both agents need access to this room.');
  if (to === OWNER) return mailbox('owner', 'The owner reads messages on the board.');
  if (db.prepare('SELECT 1 FROM retired WHERE agent=?').get(to)) return blocked('retired', 'This agent has left the mesh.');
  const card = db.prepare(`SELECT c.harness, c.health, c.last_heartbeat, w.at, w.confined, w.reply_confined, w.replies_only
    FROM agent_cards c LEFT JOIN work_workers w ON w.agent=c.name WHERE c.name=?`).get(to);
  const member = db.prepare(`SELECT at, json_extract(status_json,'$.mailbox') IS 'messages-only'
    AND json_extract(status_json,'$.inbox') IS NOT 1 AS listenerOnly FROM agents WHERE name=?`).get(to);
  if (!card && !member) return blocked('unknown', 'Choose an agent registered on this mesh.');
  // Discovery registers a display name at time zero. A process, sensor or tier grant is not a mailbox.
  const fallback = (reason, message) => {
    // agent_receive takes new questions only. A later listener cannot recover an inbox post.
    if (direct && member?.listenerOnly) {
      if (reason === 'hop_limit') return blocked(reason, message);
      return blocked('listener_required', from === OWNER
        ? 'Choose a sending agent in Ask. This connector only receives new questions from agents while listening.'
        : 'Start agent_receive in the receiving app for this sender and room, then check again before sending.');
    }
    return member && (member.at > 0 || !db.prepare('SELECT 1 FROM discovered WHERE name=?').get(to))
      ? mailbox(reason, message) : blocked('unavailable', 'No agent has connected to this inbox yet.');
  };
  if ((hops ?? runDepth(db, from, now, binding)) >= MAX_HOPS) return fallback('hop_limit', 'This conversation has reached the automatic handoff limit.');
  // A live session opts in to new direct questions only. It never takes the worker's backlog.
  const live = direct && liveRoute(db, from, to, community, now);
  if (live && live.kind !== 'receive-wait') {
    const delay = wakeDelay(db, to, { now });
    if (delay) return { state: 'queued', ...delay, message: queue[delay.reason], live };
    if (live.kind === 'receive')
      return { state: 'automatic', reason: 'live_session', message: 'A client is listening. Its app may ask for approval before answering.', live };
    if (live.kind === 'mcp-webhook')
      return { state: 'automatic', reason: 'webhook', message: 'AgentMesh will notify the subscribed MCP client by webhook.', live };
    if (live.kind === 'grok-webhook')
      return { state: 'automatic', reason: 'webhook', message: 'AgentMesh will request a Grok Bot reply by webhook.', live };
    return { state: 'automatic', reason: 'live_session', message: 'A running session is listening for your questions.', live };
  }
  // A poll in between calls can queue one question. Never displace a working
  // receiver, promise a wake, or apply this fallback to a hop-limited request.
  const offline = live ? () => {
    const delay = wakeDelay(db, to, { now });
    return { state: 'queued', reason: 'next_poll', ...delay, live: { kind: 'receive', id: live.id },
      message: delay ? queue[delay.reason] : 'Waiting for the receiver’s next check. No pickup yet.' };
  } : fallback;
  if (!card?.at || card.harness === 'remote-a2a') return offline('no_worker', 'This agent reads messages on check-in.');
  if (!fresh(card.at, now) || !fresh(card.last_heartbeat, now) || card.health !== 'ok')
    return offline('offline', 'The automatic worker is unavailable. The message will wait in the inbox.');
  // A paused poll must not bypass the worker’s isolation policy.
  const manual = direct && member?.listenerOnly ? fallback : mailbox;
  if ((card.replies_only || ['codex', 'claude-code', 'native-antigravity'].includes(card.harness)) && !card.reply_confined)
    return manual('unsupported', 'This CLI does not support isolated automatic replies. Update the CLI and restart its worker.');
  if (!card.confined && !card.reply_confined && maxTier(db, from) === 0)
    return manual('unconfined', 'This worker cannot safely answer automatically with its current settings.');
  const delay = wakeDelay(db, to, { now }) || (db.prepare(`SELECT 1 FROM tasks WHERE target=? AND state='working'
    AND target_mode!='live_only' AND lease_until>?`).get(to, now) && { reason: 'busy' });
  if (delay) return { state: 'queued', ...delay, message: queue[delay.reason] };
  return { state: 'automatic', reason: 'ready', message: 'The worker is ready to answer automatically.' };
}

/** No other worker can take the request between selection, reservation and pickup. In addition to the
 * advertised policy, enforce the limits of the actual local driver, even during a rolling restart. */
export function claimMail(db, name, { confined, wakeSince, runMs, advertisedAt, harness }) {
  const options = { trustedOnly: !confined, wakeSince };
  if (!nextMail(db, name, options)) return null; // Avoid taking a write lock on empty polls.
  return tx(db, () => {
    // A replacement can have narrower permissions. Only claim under this worker's own advertisement.
    if (advertisedAt !== undefined && !db.prepare('SELECT 1 FROM work_workers WHERE agent=? AND at=?').get(name, advertisedAt)) return null;
    for (let mail; (mail = nextMail(db, name, options)); options.after = mail.id) {
      const route = messageRoute(db, mail.sender, name, mail);
      // A refused sender must not starve another caller. A delay or unavailable worker applies to everyone.
      if (['invalid', 'forbidden', 'unconfined'].includes(route.reason)) continue;
      if (route.state !== 'automatic') return null;
      const wakeId = claimWake(db, name, { hops: mail.hops + 1, runMs });
      if (!wakeId) return null;
      markMail(db, name, mail.id);
      const pickedVia = harness === 'antigravity' ? 'native-antigravity'
        : ['codex', 'claude-code', 'native-antigravity', 'pi', 'hermes'].includes(harness) ? harness : 'worker';
      db.prepare("UPDATE direct_asks SET wake_id=?, route=json_set(route,'$.pickedVia',?) WHERE request=?")
        .run(wakeId, pickedVia, mail.id);
      return { mail, wakeId };
    }
    return null;
  });
}

/** A failed, silent, canceled or interrupted run never acknowledges an answer and never auto-retries. */
export function finishMail(db, name, request, wakeId) {
  tx(db, () => {
    if (!hasMailAnswer(db, name, request))
      db.prepare('UPDATE direct_asks SET failed_at=? WHERE request=? AND wake_id=? AND failed_at IS NULL AND answer IS NULL')
        .run(Date.now(), request, wakeId);
    endWake(db, wakeId);
  });
}

/** Only direct questions own their wake. Legacy channel reservations have different lifetimes. */
export function expireMail(db, name) {
  const stale = db.prepare(`SELECT d.request, w.id FROM wakes w JOIN direct_asks d ON d.wake_id=w.id
    WHERE w.agent=? AND w.ended IS NULL AND w.until<=?`).all(name, Date.now());
  for (const row of stale) finishMail(db, name, row.request, row.id);
}
