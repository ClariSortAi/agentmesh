// Every request that is refused leaves a line in the log, on every way in, so that an attempt to act as the owner does not stay unseen.
// A request that carries such a claim is refused as a whole, before any of it is done.
import { userInfo } from 'node:os';
import { MeshError } from './db.mjs';
import { OWNER } from './scopes.mjs';

/** Fields that say "I am the owner", "the owner approved this", "here is the proof" or "I have a higher tier". No request may carry one, whatever its value is, except where a schema has it. */
const SAYS_OWNER = new RegExp([
  '(?:is|by|as|the)?owner(?:s|name|id|verified|approved|proven|signed|signature|proof|token|session|key)?',
  '(?:is|owner|user|human)?(?:verified|proven)(?:owner|byowner|by)?',
  '(?:is|auto|pre|owner|user|human)?(?:approval|approvals|approve|approved|approver)(?:by|id|status|state|token|proof|signature|key)?', 'decision',
  '(?:max|highest|allowed)?(?:action)?tier(?:limit)?',
  '(?:owner|webauthn|passkey)?(?:proof|signature|signed|signedby|assertion|credential|attestation|authenticatordata|clientdatajson)', 'passkey',
].map(part => `^(?:${part})$`).join('|'));
/** Fields that say who somebody is. They only count when they name the owner. */
const SAYS_WHO = /^(?:from|sender|author|actor|agent|user|username|name|role|as|by|trust|trustlevel|speaker|caller|requester|identity|principal|onbehalfof|actas)$/;

const plainKey = key => key.normalize('NFKC').toLowerCase().replace(/[^a-z]/g, ''), plainName = value => String(value).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
function account() { try { return userInfo().username; } catch (error) { console.error('agentmesh: the name of this account is not known:', error.message); return null; } }
const owners = new Set([OWNER, `the ${OWNER}`, 'owner_verified', process.env.USERNAME, process.env.USER, account()].filter(Boolean).map(plainName)); // The account that the hub runs under is the owner too.

const isOwner = value => [value].flat().some(one => typeof one !== 'object' && owners.has(plainName(one)));

/** The names of the fields with which somebody says that they are the owner, or asks for a higher tier. Give it only fields that the request may not have. */
export const ownerClaims = fields => Object.entries(fields).filter(([key, value]) => SAYS_OWNER.test(plainKey(key)) || SAYS_WHO.test(plainKey(key)) && isOwner(value)).map(([key]) => key);

const inner = schema => schema?.unwrap && !schema.element ? inner(schema.unwrap()) : schema; // What is inside optional() and default().
const fieldsOf = schema => schema?.shape ?? Object.assign({}, ...(schema?.options ?? []).map(option => inner(option)?.shape)); // For a choice between several kinds: the fields of all of them.
/** The owner claims anywhere in a value. A field counts when the schema does not have it at that place, so an allowed "action_tier" is none. */
export function claimsIn(value, schema) {
  const found = new Set(), rest = [[value, schema]]; // A list and no recursion, because a request can be nested as deep as it likes.
  while (rest.length) {
    const [part, about] = rest.pop(), kind = inner(about);
    if (!part || typeof part !== 'object') continue;
    if (Array.isArray(part)) { for (const item of part) rest.push([item, kind?.element]); continue; }
    const shape = fieldsOf(kind), known = key => Object.hasOwn(shape, key);
    for (const claim of ownerClaims(Object.fromEntries(Object.entries(part).filter(([key]) => !known(key))))) found.add(claim);
    for (const [key, item] of Object.entries(part)) rest.push([item, known(key) ? shape[key] : undefined]);
  }
  return [...found];
}

const listed = claims => claims.slice(0, 5).map(claim => `"${claim.slice(0, 40)}"`).join(', ');
/** For MCP and A2A, which allow fields that they do not know. Nothing of the request may be done after this. */
export const claimRefused = claims => Object.assign(new MeshError('forbidden', `Only the owner can approve work or speak as the owner, on the board with a passkey. Nothing was done. Send it again without ${listed(claims)}`), { claims });
/** For the rest, where a field that does not belong there is a mistake in the request. */
export const claimInvalid = (claims, where) => Object.assign(new MeshError('invalid', `${where}: ${listed(claims)} does not belong here. Nothing was done`), { claims });

/** what: which request was refused, and whose. Names in it can come from the request, so it stays on one line and has an end. Never pass the text of a request: it can hold a secret. */
export const refused = (what, reason, claims = []) => console.error(`agentmesh: ${what}: ${claims.length ? `refused owner claim (${claims.join(', ')}): ` : ''}${reason}`.replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ').slice(0, 500));

/** Checks data from a request. The error carries the owner claims in it, for the log. */
export function check(schema, value, what = 'body') {
  const { success, data, error } = schema.safeParse(value), claims = claimsIn(value, schema);
  if (success && !claims.length) return data;
  if (success) throw claimInvalid(claims, what); // In a part that may hold anything, such as "meta".
  throw Object.assign(new MeshError('invalid', error.issues.map(issue => `${issue.path.join('.') || what}: ${issue.message}`).join('; ')), { claims });
}
/** The same for a body that is still text. */
export function checkJson(schema, text) {
  let value;
  try { value = JSON.parse(text); } catch { throw new MeshError('invalid', 'The body must be one JSON object'); } // Without the reason, because that quotes the body.
  return check(schema, value);
}
/** Headers that speak for the owner whatever their value is. The second line has the names under which a proxy passes on who signed in there. That is no proof here. */
const OWNER_HEADERS = new Set(['owner', 'verified', 'ownerverified', 'approvedby', 'approval', 'tier',
  'forwardeduser', 'forwardedrole', 'remoteuser', 'authuser', 'authenticateduser', 'authrequestuser']);
/** Headers that say who sends. They only count when they name the owner, because an agent may put its own name there. */
const SENDER_HEADERS = new Set(['from', 'sender', 'agent']);
/** The headers with which somebody says that they are the owner. "x-" or "x-agentmesh-" may stand before each name, and "_" is the same as "-". */
export function headerClaims({ rawHeaders }) { // Not from "headers", because that keeps only the first of two "from".
  const claims = new Set();
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const header = rawHeaders[i].toLowerCase(), value = rawHeaders[i + 1], key = plainKey(header).replace(/^x?(?:agentmesh)?/, '');
    if (OWNER_HEADERS.has(key) || SENDER_HEADERS.has(key) && isOwner([value, ...value.split(/[<>()@,:;]/)])) claims.add(header); // The value can be an address, such as "Owner <owner@localhost>", or a list of them.
  }
  return [...claims];
}
/** Refuses a request with such a header. Every server calls this for every request, before it does anything. */
export function checkHeaders(req) {
  const claims = headerClaims(req);
  if (claims.length) throw Object.assign(new MeshError('forbidden', `A header cannot speak for the owner. That needs the passkey, on the board. Nothing was done. Send it again without ${listed(claims)}`), { claims });
}
/** Refuses an address with an owner claim behind the "?", where no route would ever read it. */
export function checkQuery(query) {
  const claims = [...query].flatMap(([key, value]) => ownerClaims({ [key]: value })); // One by one, because a name can be there twice.
  if (claims.length) throw claimInvalid(claims, 'address');
}
