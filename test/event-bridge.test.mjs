// Exercise the real loopback transport and subscription policy without a
// provider account. No callback is contacted and no agent traffic is posted.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openDb } from '../src/core/db.mjs';
import { openEventBridge } from '../src/drivers/event-bridge.mjs';
import { eventReceiver, filterSubscription, retryStatus, subscriptionFile, verifyCallback } from '../src/drivers/event-receiver.mjs';
import { digest } from '../src/core/work-routes.mjs';

const callbackHost = 'receiver.example.com';
const token = () => randomBytes(32).toString('base64url');
const config = () => ({ me:'cloud', community:'general', callbackHost, allowed:['codex','muse'], principal:digest([token()]) });
const target = () => ({
  name:'agentmesh.ask', arguments:{from:'codex'},
  delivery:{mode:'webhook',url:'https://' + callbackHost + '/events/private',secret:'whsec_' + randomBytes(32).toString('base64')},
  cursor:null
});
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(),'agentmesh-events-'));
  const db = openDb(':memory:');
  t.after(() => { db.close(); rmSync(home,{recursive:true,force:true}); });
  return {home,db};
}
async function endpoint(t, from = 'codex,muse', hostname = callbackHost) {
  const {db,home} = fixture(t);
  const key = token();
  const bridge = await openEventBridge(db,{home,token:key,me:'cloud',from,port:0,callbackHost:hostname});
  // Close before removing the private directory and SQLite handle.
  const base = 'http://127.0.0.1:' + bridge.port;
  const post = (method, params, { path='/mcp',headers={},...options } = {}) => fetch(base + path,{
    method:'POST', headers:{'content-type':'application/json',accept:'application/json, text/event-stream',authorization:'Bearer '+key,...headers},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}), ...options
  });
  const rpc = async (method, params={}) => {
    const r = await post(method,params);
    assert.equal(r.status,200);
    const result = await r.json();
    assert.equal(JSON.stringify(result).includes(key),false);
    return result;
  };
  return {post,rpc,db,home,close:bridge.close};
}

test('a dedicated credential, explicit identity and exact callback host are mandatory', async t => {
  const {db,home} = fixture(t);
  const opts = {home,me:'cloud',port:0,from:'*',callbackHost,token:token()};
  const claimed = token(), peering = token();
  writeFileSync(join(home,'secrets.json'),JSON.stringify({local:claimed}));
  writeFileSync(join(home,'peers.json'),JSON.stringify({elsewhere:peering}));
  for (const change of [
    {me:'owner'}, {me:'auto'}, {me:'agentmesh'}, {from:'cloud'}, {from:undefined}, {from:'owner'},
    {community:'unknown'}, {port:-3}, {callbackHost:''}, {callbackHost:'localhost'}, {callbackHost:'*.example.com'},
    {token:undefined}, {token:'short'}, {token:peering}, {token:claimed}
  ]) await assert.rejects(openEventBridge(db,{...opts,...change}));
  assert.equal(db.prepare('SELECT count(*) AS n FROM live_sessions').get().n,0);
});

test('MCP initialization, signed event discovery and five messaging tools cannot open an inbox', async t => {
  const {post,rpc,db,home,close} = await endpoint(t);
  try {
    const init = await rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'check',version:'1'}});
    assert.deepEqual(init.result.capabilities.events,{});
    assert.equal(init.result.protocolVersion,'2025-03-26');
    const list = (await rpc('tools/list')).result.tools;
    assert.deepEqual(list.map(t=>t.name).sort(),['agent_answer','agent_ask','agent_reply','agent_request','agent_route']);
    assert.ok(list.find(t=>t.name==='agent_answer').inputSchema.required.includes('receipt'));
    const events = (await rpc('events/list')).result.events;
    assert.equal(events.length,1);
    assert.equal(events[0].name,'agentmesh.ask');
    assert.deepEqual(events[0].delivery,['webhook']);
    assert.deepEqual(Object.keys(events[0].payloadSchema.properties),['id']);
    assert.deepEqual((await post('events/list',{}, { headers:{authorization:'Bearer '+token()} })).status,401);
    assert.equal((await post('events/list',{}, { headers:{origin:'https://example.com'} })).status,403);
    assert.equal((await post('tools/list',{}, { headers:{'x-owner':'yes'} })).status,400);
    assert.equal((await post('tools/list',{}, { method:'GET',body:undefined })).status,405);
    for (const path of ['/','/board','/api/agents','/v1/inbox','/mcp?from=owner'])
      assert.equal((await post('tools/list',{},{path})).status,404);
    assert.equal((await post('tools/call',{name:'agent_ask',arguments:{to:'codex',owner_verified:true}})).status,403);
    assert.equal((await post('tools/list',{}, { body:'x'.repeat(131073) })).status,413);
    assert.equal(db.prepare('SELECT count(*) AS n FROM live_sessions').get().n,0);
    assert.deepEqual(readdirSync(home),[]);
  } finally { await close(); }
});

test('webhook tool calls require the right peers, room, private receipt and live permission', async t => {
  const {post,rpc,db,close} = await endpoint(t);
  try {
    const call = async (name,args) => (await rpc('tools/call',{name,arguments:args})).result;
    const route = await call('agent_route',{to:'codex'});
    const {from,to,community} = JSON.parse(route.content[0].text);
    assert.deepEqual([from,to,community],['cloud','codex','general']);
    assert.match(JSON.parse(route.content[0].text).key,/^[0-9a-f-]{36}$/);
    for (const [name,args] of [
      ['agent_route',{to:'code'}],['agent_ask',{to:'codex',body:'',community:'other'}],
      ['agent_request',{id:1}],['agent_request',{id:randomUUID()}],['agent_reply',{id:randomUUID(),body:'unavailable'}],
      ['agent_answer',{id:1}],['agent_answer',{id:1,receipt:randomUUID()}]
    ]) assert.equal((await call(name,args)).isError,true,name);
    const invalid = target();
    invalid.arguments.from = '*';
    const error = (await rpc('events/subscribe',invalid)).error;
    assert.equal(error.code,-32602);
    assert.doesNotMatch(JSON.stringify(error),/private|whsec_|receiver\.example/);
    const remove = target();
    delete remove.delivery.secret;
    for (let i=0;i<2;i++) assert.deepEqual((await rpc('events/unsubscribe',remove)).result,{});
    db.prepare('INSERT INTO retired VALUES(?,?,?)').run('cloud',Date.now(),'revoked');
    assert.equal((await post('tools/list',{})).status,403);
    assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n,0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM live_sessions').get().n,0);
  } finally { await close(); }
});

test('IDs follow the principal, room, permitted peers and subscription filter across refreshes', () => {
  const cfg = config(), input = target();
  const first = filterSubscription(input,cfg);
  assert.equal(first.ttl,86400000);
  const updated = { ...input, ttlMs:1234, delivery:{...input.delivery,secret:target().delivery.secret} };
  assert.equal(filterSubscription(updated,cfg).ttl,1234);
  assert.equal(filterSubscription(updated,cfg).id,first.id);
  assert.equal(filterSubscription({...input,ttlMs:null},cfg).ttl,86400000);
  assert.equal(filterSubscription({...input,ttlMs:86400001},cfg).ttl,86400000);
  for (const change of [{me:'other'},{community:'other'},{principal:token()},{allowed:'*'}])
    assert.notEqual(filterSubscription(input,{...cfg,...change}).id,first.id);
  assert.notEqual(filterSubscription({...input,arguments:{from:'muse'}},cfg).id,first.id);
  for (const change of [{name:'other'},{arguments:{from:'code'}},{arguments:{from:'codex',room:'private'}},
    {delivery:{...input.delivery,secret:'redacted'}},{cursor:'old'},{ttlMs:-1}])
    assert.throws(()=>filterSubscription({...input,...change},cfg),{code:-32602});
});

test('private settings survive restart but expire and cannot move to a different credential', t => {
  const {home} = fixture(t);
  const cfg = config(), store = subscriptionFile(home,cfg);
  const row = { ...filterSubscription(target(),cfg), verified:Date.now(), until:Date.now()+60000 };
  store.save(row);
  const files = readdirSync(home);
  assert.equal(files.length,1);
  const file = join(home,files[0]);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777,0o600);
  assert.equal(readFileSync(file,'utf8').includes(cfg.principal),false);
  assert.equal(subscriptionFile(home,cfg).read().id,row.id);
  assert.equal(subscriptionFile(home,{...cfg,principal:token()}).read(),undefined);
  store.save({...row,until:Date.now()-1});
  assert.equal(store.read(),undefined);
  store.save(null);
  assert.deepEqual(readdirSync(home),[]);
});

test('a valid challenge needs an exact echo and success status; only transient failures retry', () => {
  const challenge = token();
  for (const reply of [{status:202},{status:403,challenge},{status:200,challenge:token()},{status:200,challenge:challenge+'x'}])
    assert.throws(()=>verifyCallback(challenge,reply),{code:-32015});
  verifyCallback(challenge,{status:200,challenge});
  for (const status of [200,202,204,299]) assert.equal(retryStatus(status),'accepted');
  for (const status of [408,429,500,502,503]) assert.equal(retryStatus(status),'retry');
  for (const status of [302,400,403,404,413]) assert.equal(retryStatus(status),'failed');
  assert.equal(retryStatus(410),'gone');
});

test('discovery rejects sign-up, discloses only the hostname locally and never opens a listener', async t => {
  const {rpc,db,home,close} = await endpoint(t,'codex','discover');
  const logs = [];
  t.mock.method(console,'error',line=>logs.push(line));
  try {
    const input = target();
    const result = await rpc('events/subscribe',input);
    assert.equal(result.error.code,-32015);
    assert.equal(logs.length,1);
    assert.ok(logs[0].includes(callbackHost));
    assert.doesNotMatch(logs[0],/private|https:|whsec_/);
    assert.doesNotMatch(JSON.stringify(result),/private|receiver\.example|whsec_/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM live_sessions').get().n,0);
    assert.deepEqual(readdirSync(home),[]);
  } finally { await close(); }
});

test('filter equivalence preserves the HTTPS query and ignores only sender order and default port', () => {
  const input = target(), cfg = config();
  input.arguments.from = 'muse, codex';
  input.delivery.url += '?key=a%2Fb&x=1&x=2';
  const first = filterSubscription(input,cfg);
  input.arguments.from = 'codex,muse';
  input.delivery.url = input.delivery.url.replace(callbackHost, callbackHost.toUpperCase()+':443');
  assert.equal(first.id,filterSubscription(input,cfg).id);
  delete input.delivery.secret;
  assert.equal(first.id,filterSubscription(input,cfg,true).id);
  input.delivery.url = input.delivery.url.replace('x=1&x=2','x=2&x=1');
  assert.notEqual(first.id,filterSubscription(input,cfg,true).id);
});

test('stale settings, damaged metadata and expired rotation windows cannot extend verification', t => {
  const {home} = fixture(t), cfg = config(), store = subscriptionFile(home,cfg);
  const row = { ...filterSubscription(target(),cfg), verified:Date.now(), until:Date.now()+60000 };
  store.save({...row,until:Date.now()-1});
  assert.equal(store.read(),undefined);
  assert.deepEqual(readdirSync(home),[]);
  for (const bad of [{verified:'today'}, {verified:Date.now()+100000}, {previous:row.secret},
    {previous:target().delivery.secret, rotateUntil:Date.now()+100000}]) {
    store.save({...row,...bad});
    assert.throws(()=>store.read(),/private event settings/);
  }
  store.save(row);
  const path = join(home,readdirSync(home)[0]);
  const disk = JSON.parse(readFileSync(path,'utf8'));
  disk.row.secret = target().delivery.secret;
  writeFileSync(path,JSON.stringify(disk));
  assert.equal(store.read(),undefined);
});

test('renewals reuse a verified slot, cap the lease, and keep serving a permitted peer after a sibling loses access', async t => {
  const {db,home} = fixture(t), cfg = config(), store = subscriptionFile(home,cfg);
  const input = target();
  input.arguments.from = 'muse,codex';
  const row = { ...filterSubscription(input,cfg), verified:Date.now(), until:Date.now()+20000 };
  store.save(row);
  const receiver = eventReceiver(db,cfg,store);
  try {
    const slots = () => db.prepare('SELECT id,expires FROM live_sessions WHERE closed IS NULL').all();
    assert.equal(slots().length,1);
    const slot = slots()[0];
    assert.ok(slot.expires<=row.until);
    const renew = await receiver.subscribe({...input,ttlMs:12000});
    assert.equal(row.id,renew.id);
    assert.equal(slots()[0].id,slot.id);
    assert.equal(slots()[0].expires,Date.parse(renew.refreshBefore));
    db.prepare('INSERT INTO retired VALUES(?,?,?)').run('muse',Date.now(),'revoked');
    assert.throws(()=>receiver.request(randomUUID()));
    assert.equal(slots().length,1);
    assert.throws(()=>receiver.reply(randomUUID(),'unavailable'));
    assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n,0);
    delete input.delivery.secret;
    receiver.unsubscribe(input);
    receiver.unsubscribe(input);
    assert.equal(slots().length,0);
    assert.equal(store.read(),undefined);
  } finally { receiver.stop(); }
});

test('an immediate refresh after lease loss acquires one working slot and cancels recovery', async t => {
  const {db,home} = fixture(t), cfg = config(), store = subscriptionFile(home,cfg);
  const input = target();
  const row = { ...filterSubscription(input,cfg), verified:Date.now(), until:Date.now()+20000 };
  store.save(row);
  const receiver = eventReceiver(db,cfg,store);
  try {
    const slots = () => db.prepare('SELECT id,expires FROM live_sessions WHERE closed IS NULL').all();
    const original = slots()[0];
    db.prepare('UPDATE live_sessions SET expires=0 WHERE id=?').run(original.id);
    assert.equal((await receiver.subscribe(input)).id,row.id);
    const [renewed] = slots();
    assert.ok(renewed.expires>Date.now());
    assert.notEqual(renewed.id,original.id);
    assert.equal((await receiver.subscribe(input)).id,row.id);
    assert.deepEqual(slots().map(s=>s.id),[renewed.id]);
  } finally { receiver.stop(); }
});

test('a leftover lease delays restart without stealing the old slot or disabling the new one', async t => {
  const {db,home} = fixture(t), cfg = config(), store = subscriptionFile(home,cfg);
  const row = { ...filterSubscription(target(),cfg),verified:Date.now(),until:Date.now()+30000 };
  store.save(row);
  const old = eventReceiver(db,cfg,store);
  const replacement = eventReceiver(db,cfg,store);
  try {
    const lease = () => db.prepare('SELECT id FROM live_sessions WHERE closed IS NULL').get()?.id;
    const original = lease();
    assert.ok(original);
    old.stop();
    assert.equal(lease(),undefined);
    const until = Date.now()+9000;
    while (!lease() && Date.now()<until) await delay(150);
    assert.ok(lease());
    assert.notEqual(lease(),original);
    assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n,0);
  } finally { replacement.stop(); old.stop(); }
});
