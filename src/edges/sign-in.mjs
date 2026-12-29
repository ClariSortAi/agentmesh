// How the owner proves on the board that it is them. Every question to a passkey is new, works once and expires. Sign-ins are kept in memory
// only, so they end with the hub. The page sends its sign-in as a header: a cookie would also go to every other program that serves a page on localhost.
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { MeshError } from '../core/db.mjs';
import { insertMessage } from '../core/forum.mjs';
import { ALGORITHMS, RP_ID, addPasskey, challengeOf, checkProof, hasPasskey, markUsed, nonce, passkeys, removePasskeys } from '../core/owner.mjs';
import { claimInvalid } from '../core/refusals.mjs';
import { OWNER, SYSTEM } from '../core/scopes.mjs';
import { textToApprove } from '../core/tasks.mjs';

const SESSION_MS = 12 * 3_600_000, ANSWER_MS = 3 * 60_000, MINUTE = 60_000;
export const MAX_QUESTIONS = 30; // In a minute.
const encoded = max => z.string().regex(/^[A-Za-z0-9_-]+$/, 'must be base64url').max(max);
export const proof = z.strictObject({ id: encoded(2000), authenticatorData: encoded(4000), clientDataJSON: encoded(4000), signature: encoded(8000) });
const credential = z.strictObject({ id: encoded(2000), authenticatorData: encoded(8000), clientDataJSON: encoded(4000), publicKey: encoded(4000), publicKeyAlgorithm: z.number().int(), transports: z.array(z.string().max(32)).max(10).optional() });
export const signInInputs = {
  '/api/owner/options': z.discriminatedUnion('for', [z.strictObject({ for: z.literal('sign-in') }), z.strictObject({ for: z.literal('add') }), z.strictObject({ for: z.literal('forget') }),
    z.strictObject({ for: z.literal('approve'), id: z.string().max(64), revision: z.number().int().positive(), reply: z.string().max(8000).optional() })]),
  '/api/owner/sign-in': z.strictObject({ proof }),
  '/api/owner/passkeys': z.strictObject({ code: z.string().max(20).optional(), label: z.string().trim().min(1).max(80).optional(), credential: credential.optional(), proof: proof.optional(), forget: z.literal(true).optional() })
    .refine(({ code, label, credential: added, proof: answer, forget }) => forget ? answer && !added && label === undefined && code === undefined : added && label, 'needs "label", "credential" and "code" to add a passkey, or "forget" and "proof" to forget all of them'),
};

const digest = value => createHash('sha256').update(String(value)).digest('hex');

/** origin(): the address of the board, which only the running server knows. */
export function signIn(db, origin) {
  const waiting = new Map(), sessions = new Map(), asked = { in: [], out: [] };
  const tidy = map => { for (const [key, { until }] of map) if (until <= Date.now()) map.delete(key); };

  /** Anybody may ask for a question, because that is how a sign-in begins. So there is a limit, and one of its own for whoever is signed in, which no other program can use up. */
  const limit = who => {
    const now = Date.now(), recent = asked[who].filter(at => Math.abs(now - at) < MINUTE); // The clock can be set back.
    if (recent.length >= MAX_QUESTIONS) throw new MeshError('rate_limited', 'The board was asked for too many passkey questions. Wait a minute and try again');
    asked[who] = [...recent, now];
  };
  const ask = (purpose, text, mark) => {
    tidy(waiting);
    const challenge = challengeOf(text);
    waiting.set(challenge, { purpose, nonce: mark, until: Date.now() + ANSWER_MS });
    return challenge;
  };
  /** The question that an answer belongs to. It is gone after this, whatever comes of it. */
  const take = (answer, purpose) => {
    let challenge = null;
    try { ({ challenge } = JSON.parse(Buffer.from(answer?.clientDataJSON ?? '', 'base64url').toString('utf8'))); } catch (error) { console.error('agentmesh: the answer of a passkey could not be read:', error.message); }
    tidy(waiting);
    const question = waiting.get(challenge);
    waiting.delete(challenge);
    if (question?.purpose !== purpose) throw new MeshError('forbidden', 'This passkey answer was used already, came too late or belongs to something else. Try again');
    return { challenge, nonce: question.nonce };
  };
  /** The passkey that gave this answer. Its use still has to be noted, by whatever the answer is for. */
  const prove = (answer, purpose) => { const { challenge } = take(answer, purpose); return checkProof(db, answer, { challenge, origin: origin() }); };
  const open = () => {
    tidy(sessions);
    const session = randomBytes(32).toString('base64url'), until = Date.now() + SESSION_MS;
    sessions.set(digest(session), { until });
    return { session, until: new Date(until).toISOString() };
  };
  const request = challenge => ({ challenge, rpId: RP_ID, userVerification: 'required', timeout: ANSWER_MS, allowCredentials: passkeys(db).map(({ id, transports }) => ({ type: 'public-key', id, transports })) });

  return {
    has: session => { tidy(sessions); return Boolean(session) && sessions.has(digest(session)); },
    view: session => ({ signed_in: Boolean(session) && sessions.has(digest(session)), address: origin(), passkeys: passkeys(db).map(k => ({ label: k.label, added: new Date(k.added_at).toISOString(), used: k.used_at && new Date(k.used_at).toISOString() })) }),
    /** The proof that belongs to an approval, with the mark that makes it unique. The task core checks the signature. */
    approval: answer => ({ ...answer, nonce: take(answer, 'approve').nonce }),
    act(path, input, signedIn) {
      if (path === '/api/owner/sign-in') { markUsed(db, prove(input.proof, 'sign-in')); return open(); }
      if (path === '/api/owner/passkeys') {
        if (input.forget) {
          markUsed(db, prove(input.proof, 'forget')); // Otherwise a program could clear the way for a passkey of its own.
          const forgot = removePasskeys(db);
          sessions.clear(); waiting.clear();
          insertMessage(db, { sender: SYSTEM, recipient: OWNER, community: 'general', title: 'The passkeys were forgotten', body: 'Somebody signed for it on the board with one of them. Until you add a passkey again, nothing can be approved: agentmesh passkey', trust: 'peer_agent' });
          return { forgot };
        }
        if (input.proof && !hasPasskey(db)) throw claimInvalid(['proof'], 'There is no passkey yet, so nothing can have signed this');
        const { challenge } = take(input.credential, 'add');
        const by = hasPasskey(db) ? prove(input.proof, 'allow') : null; // Otherwise a program could add a passkey of its own next to the owner's.
        const { label } = addPasskey(db, input.credential, { challenge, origin: origin(), code: input.code, label: input.label, by });
        insertMessage(db, { sender: SYSTEM, recipient: OWNER, community: 'general', title: 'A passkey was added', body: `"${label}" can now approve work on this board. If that was not you, choose "Forget all passkeys" on the page "Your passkey" and find out which program did it.`, trust: 'peer_agent' });
        return open();
      }
      limit(signedIn ? 'in' : 'out');
      const mark = nonce();
      if (input.for === 'add') {
        const create = { challenge: ask('add', JSON.stringify(['agentmesh new passkey 1', mark]), mark), rp: { id: RP_ID, name: 'AgentMesh' }, user: { id: randomBytes(16).toString('base64url'), name: 'owner', displayName: 'AgentMesh owner' }, timeout: ANSWER_MS, attestation: 'none',
          pubKeyCredParams: ALGORITHMS.map(alg => ({ type: 'public-key', alg })), excludeCredentials: passkeys(db).map(({ id, transports }) => ({ type: 'public-key', id, transports })), authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' } };
        return { create, ...(hasPasskey(db) && { prove: request(ask('allow', JSON.stringify(['agentmesh allow passkey 1', mark]), mark)) }) };
      }
      if (!hasPasskey(db)) throw new MeshError('passkey_needed', 'Add a passkey first. It is what proves that an approval comes from you');
      const text = input.for === 'approve' ? textToApprove(db, { ...input, nonce: mark }) : JSON.stringify([input.for === 'forget' ? 'agentmesh forget passkeys 1' : 'agentmesh sign-in 1', mark]);
      return { prove: request(ask(input.for, text, mark)) };
    },
  };
}
