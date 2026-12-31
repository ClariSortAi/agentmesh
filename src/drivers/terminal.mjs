// A native terminal can wait for one direct question without running a
// persistent worker. The second command must own the exact same live slot.
import { MeshError, openDb } from '../core/db.mjs';
import { MAX_BODY } from '../core/forum.mjs';
import { waitForQuestion, useTicket } from '../core/receive.mjs';
import { checkJson } from '../core/refusals.mjs';
import { assertAgent, assertName } from '../core/scopes.mjs';
import { response, ticket } from '../protocols/ask.mjs';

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
  return { id: Number(id), ...parsed };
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
  if (from !== '*') assertAgent(from);
  assertName(community, 'Community');
  if (from === me) throw invalid('Choose a different sending agent.');
  if (!/^[1-9][0-9]*$/.test(wait) || Number(wait) > 120000) throw invalid('Use --wait-ms from 1 to 120000.');
  if (process.stdout.isTTY) throw invalid('Capture the private receipt in your native session. Do not print it to a terminal.');
  const db = openDb();
  const controller = new AbortController(), cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  try {
    await waitForQuestion(db, { me }, { peer: from, community, wait_ms: Number(wait) }, controller.signal, write);
  } finally {
    db.close();
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}

export async function runTerminal(method, me, { values, positionals }) {
  assertAgent(me);
  if (method === 'receive') return receive(me, values);
  if (!['request', 'reply'].includes(method)) throw invalid('Unknown terminal command.');
  const input = await readInput(method, positionals);
  const db = openDb();
  try { await write(useTicket(db, { me }, input, 'terminal')); }
  finally { db.close(); }
}
