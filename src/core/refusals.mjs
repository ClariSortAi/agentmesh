// Every request that is refused leaves a line in the log, on every way in, so that an attempt to act as the owner does not stay unseen.
import { MeshError } from './db.mjs';
import { OWNER } from './scopes.mjs';

const SAYS_OWNER = /^(is)?(owner|verified|ownerverified|proven)$|^(max)?(action)?tier$/, SAYS_WHO = /^(from|sender|author|actor|agent|user|name|role|as|trust|trustlevel)$/;
const owners = new Set([OWNER, 'owner_verified', process.env.USERNAME, process.env.USER].filter(Boolean).map(name => name.toLowerCase())); // The account that the hub runs under is the owner too.

/** The names of the fields with which somebody says that they are the owner, or asks for a higher tier. Give it only fields that the request may not have. */
export const ownerClaims = fields => Object.entries(fields).filter(([key, value]) => {
  const plain = key.toLowerCase().replace(/[^a-z]/g, '');
  return SAYS_OWNER.test(plain) ? Boolean(value) : SAYS_WHO.test(plain) && owners.has(String(value).toLowerCase());
}).map(([key]) => key);
/** The fields of a value that a zod shape does not have. */
export const unknownFields = (value, shape) => Object.fromEntries(Object.entries(Object(value)).filter(([key]) => !Object.hasOwn(shape, key)));

/** what: which request was refused, and whose. Names in it can come from the request, so it stays on one line and has an end. Never pass the text of a request: it can hold a secret. */
export const refused = (what, reason, claims = []) => console.error(`agentmesh: ${what}: ${claims.length ? `refused owner claim (${claims.join(', ')}): ` : ''}${reason}`.replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ').slice(0, 500));

/** Checks data from a request. The error carries the owner claims in it, for the log. */
export function check(schema, value, what = 'body') {
  const { success, data, error } = schema.safeParse(value);
  if (success) return data;
  const claims = error.issues.filter(issue => issue.code === 'unrecognized_keys').flatMap(({ keys, path }) => { const at = path.reduce((part, key) => part[key], value); return ownerClaims(Object.fromEntries(keys.map(key => [key, at[key]]))); });
  throw Object.assign(new MeshError('invalid', error.issues.map(issue => `${issue.path.join('.') || what}: ${issue.message}`).join('; ')), { claims });
}
/** The same for a body that is still text. */
export function checkJson(schema, text) {
  let value;
  try { value = JSON.parse(text); } catch { throw new MeshError('invalid', 'The body must be one JSON object'); } // Without the reason, because that quotes the body.
  return check(schema, value);
}
