// The webhook carries a request number only. A successful POST is never a pickup.
// Grok reads and answers through its existing local AgentMesh connection.
import { lstatSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { MeshError, tx } from '../core/db.mjs';
import { readThread, touch } from '../core/forum.mjs';
import { claimLive, closeLive, failLive, keepLive, openLive, readLive, recordWebhookAcceptance, replyLive } from '../core/live.mjs';

const me = 'grok-bot', kind = 'grok-webhook';
const endpoint = /^https:\/\/api2\.cursor\.sh\/automations\/webhook\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const invalid = () => new MeshError('invalid', 'Check the private Grok Bot webhook file and its permissions.');

function credentials(settings) {
  try {
    const file = settings.webhookFile, info = lstatSync(file);
    if (!info.isFile() || info.nlink !== 1 || info.size > 4096 || (process.platform !== 'win32' && (info.mode & 0o077))) throw invalid();
    const { url, key } = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (typeof url !== 'string' || !endpoint.test(url) || typeof key !== 'string' || !/^[A-Za-z0-9._+/=-]{25,300}$/.test(key)) throw invalid();
    return { url, key };
  } catch { throw invalid(); } // Native parser and HTTP errors may echo input.
}

export function startGrokWebhook(db, settings) {
  const { url, key } = credentials(settings);
  // The lease identifies a local dispatcher, never a particular Grok conversation.
  const who = { me, kind, binding: randomBytes(32).toString('hex') };
  let slot = openLive(db, who, settings).id, renew = Date.now() + 5000;
  let stopped = false, posting = false;
  const poll = setInterval(async () => {
    if (posting || stopped) return;
    if (Date.now() >= renew) {
      try { keepLive(db, who, slot); }
      catch {
        // Renew before polling after sleep. A new lease must not redispatch old requests.
        try { closeLive(db, who, slot); slot = openLive(db, who, settings).id; }
        catch { stop(); console.error('agentmesh: Grok Bot listener lost its lease.'); return; }
      }
      renew = Date.now() + 5000;
    }
    const id = slot;
    let request;
    try {
      const claim = claimLive(db, who, id);
      if (!claim) return;
      posting = true;
      request = claim.mail.id;
      const response = await fetch(url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
        body: JSON.stringify({ event: 'agentmesh.ask', id: request }),
      });
      // The provider defines 200 as accepted and every other code as no run started.
      if (!stopped && response.status === 200) recordWebhookAcceptance(db, who, id, request);
      await response.body?.cancel().catch(() => {});
      if (stopped || response.status === 200) return;
      failLive(db, who, id, request);
      console.error('agentmesh: Grok Bot declined #' + request + ' (HTTP ' + response.status + ').');
      if ([401, 403, 404, 410].includes(response.status)) stop();
    } catch {
      if (stopped) return;
      // A response lost in transit is ambiguous. Preserve the reservation for a possible reply.
      if (request) console.error('agentmesh: No webhook confirmation for #' + request + '. Awaiting the original reply.');
      else { stop(); console.error('agentmesh: Grok Bot listener unavailable.'); }
    } finally { posting = false; }
  }, 500);
  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(poll);
    closeLive(db, who, slot);
  }
  return stop;
}

// This entry point trusts the same local OS account as the CLI. Do not expose it
// over HTTP or MCP. A dashboard view or an inbox scan cannot acknowledge a webhook.
export function grokRequest(db, actor, request, reply) {
  if (actor !== me || !Number.isSafeInteger(request)) return;
  const now = Date.now();
  const row = db.prepare(`SELECT d.live_id, d.sender, s.binding, s.community FROM direct_asks d
    JOIN live_sessions s ON d.live_id=s.id JOIN wakes w ON w.id=d.wake_id
    WHERE d.request=? AND s.agent=? AND s.kind=? AND d.failed_at IS NULL
      AND s.closed IS NULL AND s.expires>? AND d.answer IS NULL
      AND w.ended IS NULL AND w.until>?`).get(request, me, kind, now, now);
  if (!row) return;
  const who = { me, kind, binding: row.binding };
  if (reply) {
    if (reply.artifact || (reply.to && reply.to !== row.sender) || (reply.community && reply.community !== row.community))
      throw new MeshError('forbidden', 'Read the addressed question first and reply to its original sender.');
    return replyLive(db, who, row.live_id, request, reply.body);
  }
  return tx(db, () => {
    readLive(db, who, row.live_id, request);
    touch(db, actor);
    const { thread, messages } = readThread(db, actor, request);
    return { delivery: kind, thread, messages: [messages[0]] };
  });
}
