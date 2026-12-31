// A native terminal can wait for one direct question without running a
// persistent worker. The second command must own the exact same live slot.
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { MeshError, openDb, tx } from '../core/db.mjs';
import { MAX_BODY } from '../core/forum.mjs';
import { claimLive, closeLive, failLive, keepLive, openLive, pauseLive, readLive, replyLive } from '../core/live.mjs';
import { checkJson } from '../core/refusals.mjs';
import { assertAgent, assertName } from '../core/scopes.mjs';
import { digest } from '../core/work-routes.mjs';

const ticket = z.strictObject({ receipt: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.[A-Za-z0-9_-]{43}$/) });
const response = ticket.extend({ body: z.string().trim().min(1).max(MAX_BODY) });
const terminal = (me, secret) => ({ me, kind: 'terminal', binding: digest(['terminal', me, secret]) });
const invalid = reason => new MeshError('invalid', reason);

async function readInput(method, positionals) {
  const [id, source] = positionals;
  if (positionals.length !== 2 || !/^[1-9][0-9]*$/.test(id) || !Number.isSafeInteger(Number(id)) || source !== '-' || process.stdin.isTTY)
    throw invalid('Usage: agentmesh ' + method + ' <request-id> - with the private receipt in JSON on stdin');
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    if ((size += chunk.length) > 65536) throw invalid('Input exceeds 64 KiB.');
    chunks.push(chunk);
  }
  // Neither malformed input nor an unrecognized property may echo a secret.
  let parsed;
  try { parsed = checkJson(method === 'reply' ? response : ticket, Buffer.concat(chunks).toString('utf8').trim()); }
  catch (error) {
    const fields = method === 'reply' ? 'receipt and a nonempty body of up to ' + MAX_BODY + ' characters' : 'receipt only';
    throw Object.assign(invalid('Supply JSON on stdin with ' + fields + '.'), { claims: error.claims });
  }
  const [slot, secret] = parsed.receipt.split('.');
  return { request: Number(id), slot, secret, body: parsed.body };
}

function write(result) {
  return new Promise((resolve, reject) => {
    // A closed pipe must not leave a request waiting for a receipt nobody got.
    const failed = () => reject(new MeshError('conflict', 'The terminal output closed.'));
    process.stdout.once('error', failed);
    process.stdout.write(JSON.stringify(result) + '\n', error => {
      if (error) return failed();
      process.stdout.off('error', failed);
      resolve();
    });
  });
}

async function receive(me, { from, community = 'general', 'wait-ms': wait = '45000' }) {
  assertAgent(from);
  assertName(community, 'Community');
  if (from === me) throw invalid('Choose a different sending agent.');
  if (!/^[1-9][0-9]*$/.test(wait) || Number(wait) > 120000) throw invalid('Use --wait-ms from 1 to 120000.');
  if (process.stdout.isTTY) throw invalid('Capture the private receipt in your native session. Do not print it to a terminal.');
  const secret = randomBytes(32).toString('base64url');
  const who = terminal(me, secret);
  const db = openDb();
  const controller = new AbortController(), cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  let slot, claimed, delivered = false;
  try {
    slot = openLive(db, who, { from: [from], community }).id;
    const deadline = performance.now() + Number(wait);
    let renew = performance.now() + 1000;
    for (;;) {
      if (controller.signal.aborted) throw new MeshError('conflict', 'Listening canceled.');
      const now = performance.now();
      if (now >= renew) {
        keepLive(db, who, slot);
        renew = now + 1000;
      }
      // A sender can appear between the final poll and timeout. Take that
      // question or retire the address before another sender can target it.
      const found = now < deadline ? claimLive(db, who, slot) : tx(db, () => {
        const last = claimLive(db, who, slot);
        if (!last) closeLive(db, who, slot);
        return last;
      });
      if (!found && now >= deadline) { slot = null; break; }
      if (found) {
        claimed = found.mail.id;
        pauseLive(db, who, slot, claimed);
        const question = readLive(db, who, slot, claimed);
        await write({ state: 'picked', id: claimed, from: question.from, community: question.community,
          title: question.title, body: question.body, trust: question.trust, receipt: slot + '.' + secret });
        delivered = true;
        return;
      }
      await delay(Math.min(500, deadline - now), undefined, { signal: controller.signal }).catch(error => {
        if (!controller.signal.aborted) throw error;
      });
    }
  } finally {
    try {
      if (claimed && !delivered) failLive(db, who, slot, claimed);
      if (slot && !delivered) closeLive(db, who, slot);
    } finally {
      db.close();
      process.off('SIGINT', cancel);
      process.off('SIGTERM', cancel);
    }
  }
  await write({ state: 'timeout' });
}

export async function runTerminal(method, me, { values, positionals }) {
  assertAgent(me);
  if (method === 'receive') return receive(me, values);
  if (!['request', 'reply'].includes(method)) throw invalid('Unknown terminal command.');
  const { request, slot, secret, body } = await readInput(method, positionals);
  const who = terminal(me, secret);
  const db = openDb();
  try {
    const result = method === 'request' ? readLive(db, who, slot, request) : replyLive(db, who, slot, request, body);
    await write(result);
  } finally { db.close(); }
}
