// A passkey in software. It answers like Windows Hello or a security key does, but asks nobody, so that the tests can approve things and try forgeries.
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { RP_ID, addPasskey, challengeOf, newCode, nonce } from '../../src/core/owner.mjs';
import { OWNER } from '../../src/core/scopes.mjs';
import { respond, textToApprove } from '../../src/core/tasks.mjs';

const sha256 = value => createHash('sha256').update(value).digest();
const KINDS = { [-7]: ['ec', { namedCurve: 'P-256' }, 'sha256'], [-257]: ['rsa', { modulusLength: 2048 }, 'sha256'], [-8]: ['ed25519', {}, null] };

export function softKey({ alg = -7, page = 'http://localhost:8787' } = {}) {
  const [type, settings, hash] = KINDS[alg], { publicKey, privateKey } = generateKeyPairSync(type, settings), raw = randomBytes(16), id = raw.toString('base64url');
  let uses = 0;
  const client = (kind, challenge, more) => Buffer.from(JSON.stringify({ type: kind, challenge, origin: page, crossOrigin: false, ...more }));
  /** site, flags and data let a test answer wrongly. */
  const head = ({ site = RP_ID, flags, counter = ++uses }) => { const count = Buffer.alloc(4); count.writeUInt32BE(counter); return Buffer.concat([sha256(site), Buffer.from([flags]), count]); };
  const key = {
    id,
    create({ challenge }, { data = {}, flags = 0x45, ...more } = {}) {
      const size = Buffer.alloc(2); size.writeUInt16BE(raw.length);
      return { id, clientDataJSON: client('webauthn.create', challenge, data).toString('base64url'), authenticatorData: Buffer.concat([head({ flags, ...more }), Buffer.alloc(16), size, raw]).toString('base64url'),
        publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'), publicKeyAlgorithm: alg, transports: ['internal'] };
    },
    get({ challenge }, { data = {}, flags = 5, ...more } = {}) {
      const said = client('webauthn.get', challenge, data), auth = head({ flags, ...more });
      return { id, clientDataJSON: said.toString('base64url'), authenticatorData: auth.toString('base64url'), signature: sign(hash, Buffer.concat([auth, sha256(said)]), privateKey).toString('base64url') };
    },
    /** Adds it the way the board does, with a code from the terminal. */
    enroll(db, label = 'Test key') { const challenge = challengeOf(nonce()); addPasskey(db, key.create({ challenge }), { challenge, code: newCode(db), label }); return key; },
    /** Approves a waiting task as the owner. */
    approve(db, { task_id: taskId, revision }, reply = '') {
      const mark = nonce(), challenge = challengeOf(textToApprove(db, { id: taskId, revision, reply, nonce: mark }));
      return respond(db, OWNER, { id: taskId, expectedRevision: revision, decision: 'approve', reply, surface: 'board', proof: { ...key.get({ challenge }), nonce: mark } });
    },
  };
  return key;
}
