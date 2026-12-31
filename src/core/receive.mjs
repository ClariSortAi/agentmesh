// A caller with no push transport can listen for one new question. Its return
// ticket is short-lived, scoped to the authenticated receiver and never stored raw.
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { requireActiveMessenger } from './ask.mjs';
import { MeshError, tx } from './db.mjs';
import { claimLive, closeLive, keepLive, openLive, readLive, replyLive, rotateReceive } from './live.mjs';
import { digest } from './work-routes.mjs';

function listener({ me, kind: role, binding }, kind, secret) {
  const parts = [kind, me, secret];
  // Stateless mailboxes use their identity plus the private ticket. When the
  // transport has a session, require it for the cursor, pickup and reply alike.
  if (role && role !== 'mailbox' && !binding) throw new MeshError('forbidden', 'A private connection is required.');
  if (binding || kind === 'receive-wait') parts.push(role, binding);
  return { me, kind, binding: digest(parts) };
}

export function useTicket(db, caller, { id, receipt, body }, kind = 'receive') {
  const [slot, secret] = receipt.split('.');
  const who = listener(caller, kind, secret);
  return body === undefined ? readLive(db, who, slot, id) : replyLive(db, who, slot, id, body);
}

export async function waitForQuestion(db, caller, input, signal, write) {
  if (signal?.aborted) throw new MeshError('conflict', 'Listening canceled.');
  const { peer, community, wait_ms = 25000, hold_ms, cursor } = input;
  const secret = randomBytes(32).toString('base64url');
  const who = listener(caller, write ? 'terminal' : 'receive', secret);
  let slot;
  if (cursor) {
    const [id, prior] = cursor.split('.');
    rotateReceive(db, listener(caller, 'receive-wait', prior), id, who, input);
    slot = id;
  } else {
    slot = tx(db, () => {
      requireActiveMessenger(db, caller);
      return openLive(db, who, { from: peer === '*' ? '*' : [peer], community, once: true }).id;
    });
  }
  const deadline = performance.now() + wait_ms;
  let renew = performance.now() + 1000, released = false;
  try {
    for (;;) {
      if (signal?.aborted) throw new MeshError('conflict', 'Listening canceled.');
      const now = performance.now();
      if (now >= renew) {
        keepLive(db, who, slot);
        renew = now + 1000;
      }
      // Close or pause atomically with the final claim. A paused slot takes
      // only a new direct question routed to it, never a previous inbox item.
      let waiting;
      const found = now < deadline ? claimLive(db, who, slot) : tx(db, () => {
        const last = claimLive(db, who, slot);
        if (!last && hold_ms) {
          const key = randomBytes(32).toString('base64url');
          const expiresAt = rotateReceive(db, who, slot, listener(caller, 'receive-wait', key), input);
          waiting = { state: 'waiting', cursor: slot + '.' + key, expiresAt };
        } else if (!last) closeLive(db, who, slot);
        return last;
      });
      if (found || now >= deadline) {
        // All clients fetch the body with the receipt. A lost wait response or broken
        // terminal pipe cannot mark a question read or expose it to another session.
        const result = found?.mail
          ? { state: 'reserved', id: found.mail.id, receipt: slot + '.' + secret }
          : waiting ?? { state: 'timeout' };
        if (write) await write(result);
        released = true;
        return result;
      }
      await delay(Math.min(300, deadline - now), undefined, { signal }).catch(error => {
        if (!signal?.aborted) throw error;
      });
    }
  } finally {
    if (!released) closeLive(db, who, slot);
  }
}
