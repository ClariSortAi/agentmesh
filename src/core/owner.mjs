// Proof that the owner is at the board. Any program under the same account can send the board a request, so a request alone proves nothing.
// A passkey does: its private key stays in Windows Hello, Touch ID or a security key, which asks for a face, a finger or a PIN each time.
// What this cannot stop is a program that edits the database or this code. SECURITY.md says so.
import { createHash, createPublicKey, randomBytes, randomInt, verify } from 'node:crypto';
import { MeshError, tx } from './db.mjs';
import { OWNER, SYSTEM } from './scopes.mjs';

export const RP_ID = 'localhost'; // Browsers allow passkeys on this name without HTTPS, and not on 127.0.0.1.
const CODE_MS = 10 * 60_000, MAX_TRIES = 5, LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // No characters that look alike.
const PRESENT = 1, VERIFIED = 4, ATTESTED = 64;
const KINDS = { [-7]: { type: 'ec', hash: 'sha256' }, [-257]: { type: 'rsa', hash: 'sha256' }, [-8]: { type: 'ed25519', hash: null } }; // The signature types that the check below knows, by their WebAuthn number.
export const ALGORITHMS = Object.keys(KINDS).map(Number).sort((a, b) => b - a);

const sha256 = value => createHash('sha256').update(value).digest();
const bytes = text => Buffer.from(String(text ?? ''), 'base64url');
const refuse = message => { throw new MeshError('forbidden', message); };

export const passkeys = db => db.prepare('SELECT id, label, transports, added_at, used_at FROM passkeys ORDER BY added_at, rowid').all().map(k => ({ ...k, transports: JSON.parse(k.transports) }));
export const hasPasskey = db => Boolean(db.prepare('SELECT 1 FROM passkeys LIMIT 1').get());

/**
 * Lets the owner act, or refuses. Without a passkey there is nothing to check against, so the owner can act, but what they say is not marked as verified.
 * proven: the caller has checked a passkey. Only the board can say so.
 */
export function assertOwner(db, me, proven) {
  if (me === OWNER && !proven && hasPasskey(db)) refuse('Only the board can speak for the owner, after a sign-in with the passkey. A program has to use its own name');
}

/** Everything that the signature on an approval covers. The worker builds it again from the task, so a changed task no longer fits its approval. */
export function approvalText(task, { revision, reason, reply = '', nonce }) {
  return JSON.stringify(['agentmesh approval 1', task.id, revision, task.requester, task.target, task.community, task.action_tier, task.target_mode, task.workspace, task.skill, task.input_prompt, reason, reply, nonce]);
}
export const challengeOf = text => sha256(text).toString('base64url');

/** Reads what the browser says it was asked. */
function clientData(encoded, { type, challenge, origin }) {
  let data;
  try { data = JSON.parse(bytes(encoded).toString('utf8')); } catch (error) { refuse(`The answer of the passkey is not readable (${error.message})`); }
  if (data?.type !== type) refuse('The passkey answered something else');
  if (data.challenge !== challenge) refuse('The passkey signed something else');
  if (data.crossOrigin) refuse('The passkey was used inside another page');
  let from;
  try { from = new URL(data.origin); } catch (error) { refuse(`The passkey was used on an unknown page (${error.message})`); }
  if (from.hostname !== RP_ID || (origin && data.origin !== origin)) refuse('The passkey was used on another page');
}
function authenticatorData(encoded) {
  const data = bytes(encoded);
  if (data.length < 37 || !data.subarray(0, 32).equals(sha256(RP_ID))) refuse('This passkey belongs to another site');
  if ((data[32] & (PRESENT | VERIFIED)) !== (PRESENT | VERIFIED)) refuse('The passkey did not check who used it');
  return { data, flags: data[32], counter: data.readUInt32BE(33) };
}

/** Throws unless `proof` is an answer of one of the owner's passkeys to this challenge. origin: the exact page it must come from. Returns the passkey. */
export function checkProof(db, proof, { challenge, origin = null }) {
  const key = proof && db.prepare('SELECT * FROM passkeys WHERE id = ?').get(String(proof.id));
  if (!key) refuse('This passkey is not one of yours');
  clientData(proof.clientDataJSON, { type: 'webauthn.get', challenge, origin });
  const { data, counter } = authenticatorData(proof.authenticatorData), signed = Buffer.concat([data, sha256(bytes(proof.clientDataJSON))]);
  let good = false;
  try { good = verify(KINDS[key.alg].hash, signed, createPublicKey({ key: Buffer.from(key.public_key, 'base64url'), format: 'der', type: 'spki' }), bytes(proof.signature)); } catch (error) { console.error('agentmesh: a passkey signature could not be read:', error.message); }
  if (!good) refuse('The signature of the passkey is wrong');
  return { ...key, seen: counter };
}

/** Notes that a passkey was used. A security key counts its uses, so a number that does not go up means that there is a copy. */
export function markUsed(db, key) {
  if ((key.seen || key.counter) && key.seen <= key.counter) refuse('This passkey may have been copied, because its counter did not go up');
  db.prepare('UPDATE passkeys SET used_at = ?, counter = ? WHERE id = ?').run(Date.now(), key.seen, key.id);
}

/** A code for adding one passkey, for the person at the terminal. Only its hash is kept. A new code replaces the one before it. */
export function newCode(db, now = Date.now()) {
  const code = Array.from({ length: 8 }, () => LETTERS[randomInt(LETTERS.length)]).join('');
  tx(db, () => { db.exec('DELETE FROM passkey_codes'); db.prepare('INSERT INTO passkey_codes (digest, until, tries) VALUES (?, ?, 0)').run(sha256(code).toString('hex'), now + CODE_MS); });
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}
/** True for the right code. Wrong tries are counted, and after a few of them the code is gone. */
export function checkCode(db, code, now = Date.now()) {
  return tx(db, () => {
    const saved = db.prepare('SELECT * FROM passkey_codes WHERE until > ?').get(now);
    if (!saved) return false;
    if (sha256(String(code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')).toString('hex') === saved.digest) return true;
    if (saved.tries + 1 >= MAX_TRIES) db.exec('DELETE FROM passkey_codes'); else db.exec('UPDATE passkey_codes SET tries = tries + 1');
    return false;
  });
}

/** Saves a new passkey, if the code is right. by: the passkey that allowed it, when there already is one. The caller has checked its proof, and its use is noted here, only once nothing else is wrong. */
export function addPasskey(db, answer, { challenge, origin, code, label, by = null }) {
  clientData(answer.clientDataJSON, { type: 'webauthn.create', challenge, origin });
  const { data, flags, counter } = authenticatorData(answer.authenticatorData), size = flags & ATTESTED && data.length > 55 ? data.readUInt16BE(53) : 0, id = data.subarray(55, 55 + size).toString('base64url');
  if (!size || id !== answer.id) refuse('The passkey did not say which one it is');
  const kind = KINDS[answer.publicKeyAlgorithm];
  let key = null;
  try { key = createPublicKey({ key: bytes(answer.publicKey), format: 'der', type: 'spki' }); } catch (error) { console.error('agentmesh: the public key of a passkey could not be read:', error.message); }
  if (!kind || key?.asymmetricKeyType !== kind.type) refuse('This kind of passkey is not supported. Try Windows Hello, Touch ID or a security key');
  if (!checkCode(db, code)) refuse('The code is wrong or has expired. Run "agentmesh passkey" for a new one'); // Outside the transaction, so that a wrong try is counted.
  return tx(db, () => {
    db.exec('DELETE FROM passkey_codes');
    if (db.prepare('SELECT 1 FROM passkeys WHERE id = ?').get(id)) refuse('This passkey has already been added');
    if (by) markUsed(db, by);
    db.prepare('INSERT INTO passkeys (id, public_key, alg, label, transports, counter, added_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, bytes(answer.publicKey).toString('base64url'), answer.publicKeyAlgorithm, label, JSON.stringify(answer.transports ?? []), counter, Date.now());
    return { id, label };
  });
}
/** Forgets every passkey, for an owner who has lost theirs. */
export const removePasskeys = db => tx(db, () => { db.exec('DELETE FROM passkey_codes'); return Number(db.prepare('DELETE FROM passkeys').run().changes); });

/** Who said something, for a prompt. Without the proof it is only somebody at the board. */
export const speaker = (name, proven) => ({ [OWNER]: proven ? 'the owner' : 'the owner\'s board (nobody proved that it was the owner)', [SYSTEM]: 'an automatic check that the owner set up' })[name] ?? `the agent "${name}"`;
export const nonce = () => randomBytes(18).toString('base64url');
