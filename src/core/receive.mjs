// A caller with no push transport can listen for one new question. Its return
// ticket is short-lived, scoped to the authenticated receiver and never stored raw.
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { MeshError, tx } from './db.mjs';
import { claimLive, closeLive, keepLive, openLive, readLive, replyLive } from './live.mjs';
import { digest } from './work-routes.mjs';

function listener({ me, kind: role, binding }, kind, secret) {
  const parts = [kind, me, secret];
  if (role === 'messages-only') {
    if (!binding) throw new MeshError('forbidden', 'A private connection is required.');
    parts.push(binding);
  }
  return { me, kind, binding: digest(parts) };
}

export function useTicket(db, caller, { id, receipt, body }, kind = 'receive') {
  const [slot, secret] = receipt.split('.');
  const who = listener(caller, kind, secret);
  return body === undefined ? readLive(db, who, slot, id) : replyLive(db, who, slot, id, body);
}

export async function waitForQuestion(db, caller, { peer, community, wait_ms = 25000 }, signal, write) {
  if (signal?.aborted) throw new MeshError('conflict', 'Listening canceled.');
  const secret = randomBytes(32).toString('base64url');
  const who = listener(caller, write ? 'terminal' : 'receive', secret);
  const { id: slot } = openLive(db, who, { from: peer === '*' ? '*' : [peer], community, once: true });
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
      // At timeout, close in the same transaction as the final claim.
      const found = now < deadline ? claimLive(db, who, slot) : tx(db, () => {
        const last = claimLive(db, who, slot);
        if (!last) closeLive(db, who, slot);
        return last;
      });
      if (found) {
        const { id, sender, community: room, title, body, trust_level: trust } = found.mail;
        const ticket = { id, receipt: slot + '.' + secret };
        if (write) {
          await write({ state: 'picked', ...ticket, from: sender, community: room, title, body, trust });
          readLive(db, who, slot, id);
        }
        // Network clients fetch the question in a second authenticated call. A lost
        // response to this wait must not leave a record that they read anything.
        released = true;
        return { state: 'reserved', ...ticket };
      }
      if (now >= deadline) {
        released = true;
        const result = { state: 'timeout' };
        return write ? await write(result) : result;
      }
      await delay(Math.min(300, deadline - now), undefined, { signal }).catch(error => {
        if (!signal?.aborted) throw error;
      });
    }
  } finally {
    if (!released) closeLive(db, who, slot);
  }
}
