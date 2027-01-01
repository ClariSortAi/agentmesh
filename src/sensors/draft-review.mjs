// Only the local hub can start this review. The cache supplies evidence, never a command,
// a Hermes prompt, a job name or authority to publish.
import { spawn } from 'node:child_process';
import { basename } from 'node:path';
import { tx } from '../core/db.mjs';
import { claimWake, endWake } from '../core/forum.mjs';
import { findCommand } from '../core/process.mjs';
import { digest, MINUTE } from './collectors/shared.mjs';

// Grok Bot names blobs with a base32 key. Join replicas to the current owner's
// roster in memory. A stale replica can outlive a sign-out or a removed bot.
function cacheKey(file) {
  let value = 0, bits = 0, key = '';
  for (const c of basename(file, '.blob').toUpperCase()) {
    const n = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c);
    if (n < 0) return;
    value = value << 5 | n;
    bits += 5;
    if (bits >= 8) { bits -= 8; key += String.fromCharCode((value >> bits) & 255); }
  }
  return key;
}

export function draftScan(now) {
  const rosters = [], replicas = new Map();
  return {
    read(file, value) {
      const key = cacheKey(file);
      if (key?.endsWith('.roster.last-roster') && Array.isArray(value?.rows)) {
        const prefix = key.slice(0, -'roster.last-roster'.length);
        rosters.push(value.rows.filter(r => r?.viewerIsOwner === true && r.id).map(r => prefix + 'transcript.replicas.' + r.id));
      }
      if (!key?.includes('.transcript.replicas.') || !Array.isArray(value?.entries)) return;
      const cards = [];
      for (const e of value.entries) {
        const at = e?.timestampMs, items = e?.message?.cards?.items;
        if (e?.kind !== 'send-message' || !e.id || !Array.isArray(items) || !Number.isSafeInteger(at) || at > now || now - at > 10 * MINUTE) continue;
        for (const [index, item] of items.entries()) {
          const card = item?.card, x = card?.x;
          if (card?.kind === 'x' && x?.view === 'draft' && x.state === 'draft' && !x.sentPostId && ['post', 'reply'].includes(x.draft?.type))
            cards.push({ at, key: digest(JSON.stringify([key, e.id, index])) });
        }
      }
      replicas.set(key, cards);
    },
    current() {
      if (rosters.length !== 1) return;
      const available = rosters[0].filter(key => replicas.has(key));
      if (available.length) return available.flatMap(key => replicas.get(key));
    },
  };
}

// Baseline first. Reserve before dispatch so two observers or a restart cannot
// repeat a review. If launch is interrupted the existing scheduled run is the fallback.
export function claimReview(db, job, { cards, enabled, busy }, now = Date.now()) {
  if (!cards) return;
  return tx(db, () => {
    const id = 'x-review:' + job, insert = db.prepare('INSERT OR IGNORE INTO ingested_keys(key,source,at) VALUES(?,?,?)');
    if (insert.run(id, 'baseline', now).changes) return;
    const since = db.prepare('SELECT at FROM ingested_keys WHERE key=?').get(id).at;
    const unseen = db.prepare('SELECT 1 FROM ingested_keys WHERE key=?');
    const fresh = cards.filter(c => c.at > since && !unseen.get(id + ':' + c.key));
    if (!fresh.length || busy) return;
    const wake = enabled && claimWake(db, 'hermes', { hops: 1 });
    if (enabled && !wake) return;
    for (const c of fresh) insert.run(id + ':' + c.key, 'grok-bot', now);
    return wake;
  });
}

export function reviewDrafts(db, job, review, signal) {
  const wake = claimReview(db, job, review);
  if (!wake) return;
  // Hermes owns the running job. Release our slot on shutdown without interrupting a click.
  let released = false;
  function done(code = 0) {
    if (released) return;
    released = true;
    signal.removeEventListener('abort', stop);
    if (code !== 0) console.error('agentmesh: Hermes draft review did not complete. Check the linked job.');
    try { endWake(db, wake); } catch { console.error('agentmesh: could not release the Hermes slot. It will expire.'); }
  }
  const stop = () => done();
  signal.addEventListener('abort', stop, { once: true });
  try {
    const [bin, ...args] = findCommand('hermes');
    const child = spawn(bin, [...args, 'cron', 'run', job], { stdio: 'ignore', windowsHide: true });
    child.once('error', () => done(1)).once('exit', done).unref();
  } catch { done(1); }
}
