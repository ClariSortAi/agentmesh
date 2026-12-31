// Outbound MCP Events only. Subscription ownership, challenge comparison and
// retries belong to the caller. A 2xx says nothing about the agent's pickup.
import { createHmac } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';

class CallbackError extends Error {
  constructor(reason) {
    super('MCP event callback failed.');
    this.reason = reason;
  }
}

const hostLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const privateSuffix = /\.(?:local|localhost|localdomain|lan|internal|home|arpa|onion|invalid|test|example|alt|corp|private)$/i;
export function checkEndpoint(url, callbackHost) {
  const bad = () => new CallbackError('invalid_url');
  if (typeof callbackHost !== 'string' || callbackHost.length > 253 || !callbackHost.includes('.')
    || !callbackHost.split('.').every(s => hostLabel.test(s)) || privateSuffix.test(callbackHost)
    || isIP(callbackHost) || typeof url !== 'string' || url.length > 4096
    || /[^\x21-\x7e]|[\\#]|%(?![\da-f]{2})|%(?:[01][\da-f]|7f)/i.test(url)) throw bad();
  // Escaped delimiters are ambiguous in the authority or path. Signed query
  // values can contain them and must pass through without decoding or reordering.
  if (/%(?:2f|5c|23|25|3a|3f|40)/i.test(url.split('?', 1)[0])) throw bad();
  // Check the raw authority too. URL parsing normalizes userinfo, escapes and ports.
  const authority = /^https:\/\/([^/?]+)/i.exec(url)?.[1].toLowerCase();
  const host = callbackHost.toLowerCase();
  if (authority !== host && authority !== host + ':443') throw bad();
  const parsed = URL.parse(url);
  if (!parsed || parsed.hostname !== host || parsed.port || parsed.username || parsed.password) throw bad();
  return parsed;
}

export function validateSecret(secret) {
  if (typeof secret !== 'string' || !secret.startsWith('whsec_') || secret.length > 94) throw new CallbackError('invalid_request');
  const key = Buffer.from(secret.slice(6), 'base64');
  if (key.length < 24 || key.length > 64 || key.toString('base64') !== secret.slice(6)) throw new CallbackError('invalid_request');
  return secret;
}

// Exclude special-use addresses, multicast and platform services. Only allocated
// IPv6 global unicast can pass, omitting mapped addresses, NAT64 and 6to4.
// https://www.iana.org/assignments/ipv6-unicast-address-assignments/
const excluded = new BlockList(), unicast6 = new BlockList();
function include(list, ranges) {
  for (const cidr of ranges) {
    const [address, bits] = cidr.split('/');
    list.addSubnet(address, Number(bits), address.includes(':') ? 'ipv6' : 'ipv4');
  }
}
include(unicast6, [
  '2001:200::/23', '2001:400::/22', '2001:800::/21', '2001:1200::/23', '2001:1400::/22',
  '2001:1800::/21', '2001:2000::/19', '2001:4000::/19', '2001:8000::/18', '2003::/18',
  '2400::/11', '2600::/12', '2610::/23', '2620::/23', '2630::/12', '2800::/12', '2a00::/11', '2c00::/12'
]);
include(excluded, [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '168.63.129.16/32', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.31.196.0/24', '192.52.193.0/24',
  '192.88.99.0/24', '192.168.0.0/16', '192.175.48.0/24', '198.18.0.0/15', '198.51.100.0/24',
  '203.0.113.0/24', '224.0.0.0/3', '2001:db8::/32', '2620:4f:8000::/48'
]);

// Pin a single validated address. Keep the original Host and certificate name
// without asking a resolver again or borrowing an earlier socket.
export function eventTarget(url, answers, headers) {
  if (!answers.length) throw new CallbackError('unreachable');
  for (const { address, family } of answers) {
    if ((family !== 4 && family !== 6) || isIP(address) !== family || address.includes('%')
      || (family === 6 && !unicast6.check(address, 'ipv6'))
      || excluded.check(address, family === 4 ? 'ipv4' : 'ipv6')) throw new CallbackError('invalid_url');
  }
  const { address, family } = answers.find(a => a.family === 4) ?? answers[0];
  return {
    method: 'POST', hostname: address, family, port: 443, path: url.pathname + url.search,
    headers: { ...headers, Host: url.hostname }, servername: url.hostname, rejectUnauthorized: true,
    agent: false, maxHeaderSize: 16384
  };
}

const validId = id => typeof id === 'string' && /^[\x21-\x7e]{1,256}$/.test(id);
export function signedEvent({ secrets, subscriptionId, id, payload }, now = Date.now()) {
  const invalid = () => new CallbackError('invalid_request');
  if (!validId(id) || !validId(subscriptionId) || !Array.isArray(secrets) || secrets.length < 1 || secrets.length > 2) throw invalid();
  let body;
  try { body = Buffer.from(JSON.stringify(payload)); } catch { throw invalid(); }
  if (body.length > 256 * 1024) throw invalid();
  const event = JSON.parse(body);
  const verification = event?.type === 'verification';
  if (verification) {
    if (Object.keys(event).length !== 2 || !validId(event.challenge)) throw invalid();
  } else if (event?.eventId !== id || 'type' in event || !validId(event.name) || !event.data || typeof event.data !== 'object'
    || Array.isArray(event.data) || typeof event.timestamp !== 'string'
    || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(event.timestamp)
    || !Number.isFinite(Date.parse(event.timestamp))) throw invalid();
  const timestamp = String(Math.floor(now / 1000));
  const signatures = Array.from(secrets, secret => {
    const key = Buffer.from(validateSecret(secret).slice(6), 'base64');
    return 'v1,' + createHmac('sha256', key).update(id + '.' + timestamp + '.').update(body).digest('base64');
  });
  return { body, verification, headers: {
    'Content-Type': 'application/json', 'Content-Length': body.length, 'X-MCP-Subscription-Id': subscriptionId,
    'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': signatures.join(' ')
  } };
}

async function resolve(host, signal) {
  let abort;
  try {
    signal.throwIfAborted();
    return await Promise.race([lookup(host, { all: true }), new Promise((_, reject) => {
      abort = () => reject(new CallbackError('timeout'));
      signal.addEventListener('abort', abort, { once: true });
    })]);
  } finally { if (abort) signal.removeEventListener('abort', abort); }
}

export async function eventResponse(response, verification) {
  const status = response.statusCode;
  try {
    if (!Number.isInteger(status) || status < 200 || status >= 600) throw new CallbackError('unreachable');
    if (status >= 300 && status < 400) throw new CallbackError('redirect');
    if (!verification || status < 200 || status >= 300) return { status };
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > 4096) throw new CallbackError('challenge_failed');
      chunks.push(chunk);
    }
    let challenge;
    try { challenge = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))).challenge; } catch {}
    if (!validId(challenge)) throw new CallbackError('challenge_failed');
    return { status, challenge };
  } finally { response.destroy(); }
}

export async function postEvent(event) {
  if (!event || (event.signal != null && !(event.signal instanceof AbortSignal))) throw new CallbackError('invalid_request');
  const deadline = AbortSignal.timeout(10000);
  const signal = event.signal ? AbortSignal.any([deadline, event.signal]) : deadline;
  try {
    const url = checkEndpoint(event.url, event.callbackHost);
    const { body, headers, verification } = signedEvent(event);
    const target = eventTarget(url, await resolve(url.hostname, signal), headers);
    signal.throwIfAborted();
    return await new Promise((accept, reject) => {
      const req = request({ ...target, signal }, res => eventResponse(res, verification).then(accept, reject));
      req.on('error', reject);
      req.on('upgrade', (_, socket) => { socket.destroy(); reject(new CallbackError('unreachable')); });
      req.end(body);
    });
  } catch (error) {
    // DNS, TLS, abort and parser errors can include private callback details.
    if (signal.aborted) throw new CallbackError('timeout');
    if (error instanceof CallbackError) throw error;
    throw new CallbackError('unreachable');
  }
}
