// Protocol vectors only. These checks never send an event to a callback.
import assert from 'node:assert/strict';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import test from 'node:test';
import { checkEndpoint, eventResponse, eventTarget, postEvent, signedEvent, validateSecret } from '../src/drivers/event-webhook.mjs';

const callbackHost = 'receiver.example.com';
const url = 'https://' + callbackHost + '/mcp/events?token=redacted';
const key = n => 'whsec_' + Buffer.from(Array.from({ length: n }, (_, i) => i)).toString('base64');
const event = {
  url, callbackHost, secrets: [key(32)], subscriptionId: 'sub_123', id: 'evt_456',
  payload: { eventId: 'evt_456', name: 'agentmesh.ask', timestamp: '2026-10-01T12:05:00Z', data: { id: 42, label: 'λ' }, cursor: null }
};
const reason = code => error => {
  assert.equal(error.reason, code);
  assert.doesNotMatch(String(error) + JSON.stringify(error), /whsec_|redacted|receiver\.example|challenge-value/);
  return true;
};

test('callback authority is the configured DNS host over standard HTTPS', () => {
  assert.equal(checkEndpoint(url, callbackHost).href, url);
  assert.equal(checkEndpoint('https://RECEIVER.example.com:443/path', callbackHost).host, callbackHost);
  for (const target of [
    'http://' + callbackHost, 'https://elsewhere.example.com', 'https://sub.' + callbackHost,
    'https://user:redacted@' + callbackHost, 'https://@' + callbackHost, 'https://' + callbackHost + '@other.com',
    'https://%72eceiver.example.com', 'https://receiver.example.com.', 'https://' + callbackHost + ':8443',
    url + '#', url + '\\', url + '\n', url + '%00', url + '%0D', url + '%0a', url + '%7F', url + '%', url + '%fg'
  ]) assert.throws(() => checkEndpoint(target, callbackHost), reason('invalid_url'));
  for (const delimiter of ['%2f', '%5C', '%23', '%25', '%3a', '%3F', '%40', '%252f']) {
    for (const prefix of ['https://' + callbackHost, 'https://' + callbackHost + '/events/']) {
      assert.throws(() => checkEndpoint(prefix + delimiter + 'other.com?key=redacted', callbackHost), reason('invalid_url'));
    }
  }
  for (const host of ['localhost','local','app.local','x.localhost','x.home.arpa','x.lan','x.internal',
    '127.0.0.1','127.1','[::1]','10.0.0.4','*.example.com','redacted@host.net','host.example.com:443']) {
    assert.throws(() => checkEndpoint('https://' + host + '/', host), reason('invalid_url'));
  }
});

test('a signed query keeps its encoded delimiters, case, order and duplicate fields', () => {
  const query = '?sig=a%2Fb%40c%25%3D+%3d&at=12%3a00&key=%23%5c%3F&key=%252f&value=&key=last';
  const path = '/mcp/events' + query;
  const endpoint = checkEndpoint('https://' + callbackHost + path, callbackHost);
  const target = eventTarget(endpoint, [{ address: '1.1.1.1', family: 4 }], {});
  assert.equal(target.path, path);
  assert.equal(target.headers.Host, callbackHost);
  assert.equal(target.servername, callbackHost);
});

test('each DNS answer must be public, even when the first is usable', () => {
  const addr = address => ({ address, family: isIP(address) });
  const v4 = addr('1.1.1.1'), v6 = addr('2606:4700:4700::1111');
  const target = answers => eventTarget(checkEndpoint(url, callbackHost), answers, { 'webhook-id': event.id });
  assert.deepEqual(target([v6]), {
    method: 'POST', hostname: v6.address, family: 6, port: 443, path: '/mcp/events?token=redacted',
    headers: { Host: callbackHost, 'webhook-id': event.id }, servername: callbackHost,
    rejectUnauthorized: true, agent: false, maxHeaderSize: 16384
  });
  for (const ip of ['2001:4860:4860::8888', '2a06:98c0::1', '2620:fe::9']) assert.equal(target([addr(ip)]).hostname, ip);
  assert.equal(target([v6, v4]).hostname, v4.address);
  assert.throws(() => target([]), reason('unreachable'));
  assert.throws(() => target([{ ...v4, family: 6 }]), reason('invalid_url'));
  for (const ip of [
    'bad', '0.1.2.3', '10.1.2.3', '100.100.100.100', '127.1.2.3', '168.63.129.16', '169.254.169.254',
    '172.31.254.3', '192.0.0.1', '192.0.2.3', '192.168.0.1', '198.19.1.2', '198.51.100.3', '203.0.113.1',
    '224.0.0.4', '240.0.0.3', '255.255.255.255', '::', '::1', '::ffff:127.0.0.1', '::ffff:1.1.1.1',
    '64:ff9b::101:101', 'fc00::a', 'fe80::1%en0', 'ff02::1', '2001::1', '2001:db8::a', '2001:1000::1',
    '2002::1', '2620:4f:8000::9', '2d00::1', '3000::1', '3ffe::1', '3fff::8'
  ]) assert.throws(() => target([v4, addr(ip)]), reason('invalid_url'));
});

test('only canonical whsec_ keys of 24 through 64 bytes are valid', () => {
  for (const n of [24, 25, 32, 63, 64]) assert.equal(validateSecret(key(n)), key(n));
  for (const value of [undefined, 42, '', key(23), key(65), key(32).slice(6), key(24) + '=', key(32) + '\n',
    'whsec_' + '-'.repeat(32), key(32).slice(0, -1)]) {
    assert.throws(() => validateSecret(value), reason('invalid_request'));
  }
});

test('Standard Webhooks signs the exact UTF-8 body once per key and keeps one event ID', () => {
  // Independent Python hmac.digest vectors for the fixed inputs below.
  const at = 1790000000999;
  const current = 'v1,R502dm0HJDxNxXgKdNLkJlv+oLHHa9pxcN4hf6Mjxa4=';
  const previous = 'v1,azDhuChiM/6SlOKlkLQQcPkxwpXU5uUrBRxhjAWPmmA=';
  const { body, headers, verification } = signedEvent({ ...event, secrets: [key(32), key(24)] }, at);
  assert.equal(verification, false);
  assert.equal(body.length, 123);
  assert.equal(body.toString(), JSON.stringify(event.payload));
  assert.deepEqual(headers, {
    'Content-Type': 'application/json', 'Content-Length': 123, 'X-MCP-Subscription-Id': 'sub_123',
    'webhook-id': 'evt_456', 'webhook-timestamp': '1790000000', 'webhook-signature': current + ' ' + previous
  });
  assert.equal(signedEvent(event, at).headers['webhook-signature'], current);
  const retry = signedEvent(event, at + 1000);
  assert.deepEqual(retry.body, body);
  assert.notEqual(retry.headers['webhook-signature'], current);
  const check = signedEvent({ ...event, id: 'msg_verify', payload: { type: 'verification', challenge: 'one-use-random-string' } }, at);
  assert.ok(check.verification);
  assert.equal(check.headers['webhook-signature'], 'v1,m/0s0jSpS7UbD0GE2+aEmWvBX8EIEFyEwy/62q+ohj0=');
});

test('an invalid envelope fails before connecting and abort errors stay private', async () => {
  const payload = event.payload;
  for (const bad of [
    { secrets: [] }, { secrets: [key(24), key(32), key(32)] }, { id: 'different' }, { subscriptionId: 'x\r\nredacted' },
    { payload: null }, { payload: { ...payload, data: [] } }, { payload: { ...payload, timestamp: '2026-10-01' } },
    { payload: { ...payload, type: 'verification', challenge: 'challenge-value' } },
    { payload: { ...payload, data: { text: 'λ'.repeat(131072) } } }
  ]) assert.throws(() => signedEvent({ ...event, ...bad }), reason('invalid_request'));
  await assert.rejects(postEvent({ ...event, signal: AbortSignal.abort(new Error('redacted')) }), reason('timeout'));
});

test('only a bounded verification body can supply a challenge, and redirect responses are refused', async () => {
  const bytes = (statusCode, ...chunks) => Object.assign(Readable.from(chunks.map(s => Buffer.from(s))), { statusCode });
  assert.deepEqual(await eventResponse(bytes(200, '{"challenge":', '"echo"}'), true), { status: 200, challenge: 'echo' });
  for (const status of [202, 410, 413, 429, 503]) {
    const response = bytes(status, '{"challenge":"echo"}');
    assert.deepEqual(await eventResponse(response, false), { status });
    assert.ok(response.destroyed);
  }
  for (const status of [301, 302, 307, 308]) await assert.rejects(eventResponse(bytes(status), true), reason('redirect'));
  for (const body of ['', 'redacted', '{}', '{"challenge":7}', '{"challenge":"echo"}' + ' '.repeat(4096)]) {
    await assert.rejects(eventResponse(bytes(200, body), true), reason('challenge_failed'));
  }
});
