import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { openDb } from '../src/core/db.mjs';
import { MAX_HOPS, nextMail, post } from '../src/core/forum.mjs';
import { defineCommunity, grantTier } from '../src/core/scopes.mjs';
import { noticeText, pushWork } from '../src/core/work-notices.mjs';
import { connection, nativeCaller } from '../src/core/work-routes.mjs';
import { workCall } from '../src/protocols/work.mjs';
import { conversations } from '../src/edges/conversations.mjs';
import { startWorker } from '../src/drivers/worker.mjs';
import { claimCheck, workerBeat } from '../src/drivers/work.mjs';

async function until(fn) {
  const end=Date.now()+5000;
  while (Date.now()<end) { if (fn()) return; await pause(12); }
  assert.fail('Worker did not reach the requested state');
}
const scope = {project:'hidden-label'};
function fixture(t) {
  const db=openDb(':memory:');
  const a={me:'grok',...connection()}, b={me:'codex',...connection()};
  t.after(()=>db.close());
  const call=(who,method,args={})=>workCall(db,who,'work_'+method,args);
  const ask=(more={})=>call(a,'open',{...scope,title:'Do not expose title',question:'Sample question',target:b.me,
    version:'private-version',criterion:'private-criterion',idempotency_key:randomUUID(),mode:'worker',...more}).work;
  const get=id=>call(a,'status',{id}).work;
  return {db,a,b,call,ask,get};
}

test('automatic runs stay separate from manual session delivery, post just one answer and await receipt',async t=>{
  const {db,a,b,call,ask,get}=fixture(t);
  const sent=[];
  const driver={ harness:'mock', confined:true, health:async()=>({ok:true}), async start(task) {
    sent.push(task);
    return { done:Promise.resolve({ok:true,summary:'Pass\nEVIDENCE: report 53'}) };
  }};
  const worker=startWorker(db,{codex:{settings:{skills:[],minutes:1,wake:true},driver}},{pollMs:10});
  try {
    await until(()=>call(a,'routes').agents.find(x=>x.agent==='codex')?.worker);
    const route=call(b,'join',{...scope,label:'private-session'}).route;
    const untouched=ask({mode:'session',route}), w=ask();
    await until(()=>get(w.id).state==='answered');
    assert.equal(get(untouched.id).state,'open');
    assert.equal(sent.length,1);
    assert.equal(sent[0].action_tier,0);
    assert.equal(sent[0].target_mode,'fresh');
    assert.equal(sent[0].prompt.includes('private-session'),false);
    assert.equal(nextMail(db,b.me),undefined);
    const res=get(w.id);
    assert.equal(res.history.at(-1).evidence,'report 53');
    const view=()=>conversations(db).items.find(g=>g.key==='m'+w.id);
    assert.equal(view().state,'ready');
    const seen=call(a,'update',{id:w.id,action:'receive',expected_revision:res.revision,answer:res.answer}).work;
    assert.equal(view().state,'delivered');
    const verified=call(a,'update',{id:w.id,action:'verify',expected_revision:seen.revision,answer:res.answer,note:'Matched the release'}).work;
    assert.equal(view().state,'verified');
    assert.deepEqual(view().events.map(e=>e.kind),['request','accepted','reply','received','verified']);
    assert.equal(view().events[2].from,'codex');
    assert.equal(view().events[2].to,'grok');
    assert.doesNotMatch(JSON.stringify(conversations(db)),/hidden-label|private-|Matched the release|report 53|Sample question|expose title/);
    call(a,'update',{id:w.id,action:'revise',expected_revision:verified.revision,version:'new release'});
    assert.equal(view().state,'pending');
    assert.equal(view().events.at(-1).kind,'revised');
    assert.equal(sent.length,1);
  } finally {await worker.stop();}
});

test('a reserved worker check never restarts after interrupted pickup or late result', t=>{
  const {db,b,ask,get}=fixture(t);
  db.prepare("INSERT INTO agent_cards(name,health,last_heartbeat) VALUES(?,'ok',?)").run(b.me,Date.now());
  workerBeat(db,b.me,true,true);
  const w=ask();
  const {work}=claimCheck(db,b.me,{confined:true});
  assert.equal(work.id,w.id);
  assert.equal(claimCheck(db,b.me,{confined:true}),null);
  db.prepare("UPDATE work SET updated=1 WHERE id=?").run(w.id);
  workerBeat(db,b.me,true,true);
  assert.equal(get(w.id).state,'blocked');
  assert.equal(claimCheck(db,b.me,{confined:true}),null);
});

test('Codex gets one content-free wake for several requests only while the matching session is current',async t=>{
  const {db,b,call,ask,get}=fixture(t), threadId=randomUUID();
  const who={me:b.me,...nativeCaller({meta:{threadId},host:'pc'})};
  const route=call(who,'join',{...scope,label:'private-session',notify:true}).route;
  const a=ask({mode:'session',route}), other=ask({mode:'session',route});
  const sent=[], send=async (...args)=>{sent.push(args)};
  const opts={agent:b.me,host:'pc'};
  assert.equal(pushWork(db,opts,send),undefined);
  const id=createHash('sha256').update(threadId).digest('hex').slice(0,12);
  db.prepare("INSERT INTO sessions(source,id,agent,community,project,state,at,until) VALUES('s',?,?,'general','test','recent',?,?)")
    .run(id,b.me,Date.now(),Date.now()+60000);
  assert.equal(pushWork(db,opts,send),undefined);
  db.prepare("UPDATE sessions SET state='open'").run();
  assert.equal(pushWork(db,{...opts,host:'other'},send),undefined);
  await pushWork(db,opts,send);
  assert.deepEqual(sent,[[threadId,noticeText]]);
  assert.equal(get(a.id).state,'open');
  assert.equal(get(a.id).notice.state,'sent');
  assert.equal(get(other.id).notice.state,'sent');
  assert.equal(pushWork(db,opts,send),undefined);
  assert.equal((await call(who,'inbox')).items.length,2);
  assert.doesNotMatch(JSON.stringify([get(a.id),call(who,'routes'),conversations(db)]),new RegExp(threadId));
});

test('Claude channel wake is bound to one connection and a failed nudge preserves the question',async t=>{
  const {db,b,call,ask,get}=fixture(t);
  const route=call({...b,channel:true},'join',{...scope,notify:true,label:'Claude channel'}).route;
  const w=ask({mode:'session',route});
  const options={agent:b.me,channel:true};
  assert.equal(pushWork(db,{...options,...connection()},()=>assert.fail()),undefined);
  await pushWork(db,{...options,binding:b.binding},async()=>{throw Error('no channel')});
  assert.equal(get(w.id).notice.state,'failed');
  assert.equal(get(w.id).state,'open');
  assert.equal((await call(b,'inbox')).items.length,1);
});

test('a restricted check never appears on the public map and no wake follows revoked access',t=>{
  const {db,a,b,call,ask}=fixture(t);
  const community='private';
  defineCommunity(db,{name:community,members:[a.me,b.me],restricted:true});
  const route=call({...b,channel:true},'join',{...scope,community,label:'private',notify:true}).route;
  ask({community,mode:'session',route});
  assert.equal(conversations(db).items.length,0);
  defineCommunity(db,{name:community,members:[a.me],restricted:true});
  assert.equal(pushWork(db,{agent:b.me,binding:b.binding,channel:true},()=>assert.fail()),undefined);
});

test('driver trust and hop caps are rechecked when a worker claims a request',t=>{
  const {db,a,b,ask}=fixture(t);
  db.prepare("INSERT INTO agent_cards(name,health,last_heartbeat) VALUES(?,'ok',?)").run(b.me,Date.now());
  workerBeat(db,b.me,true,false);
  assert.throws(()=>ask(),/eligible/);
  grantTier(db,a.me,1);
  const w=ask();
  grantTier(db,a.me,0);
  assert.equal(claimCheck(db,b.me,{confined:false}),null);
  grantTier(db,a.me,1);
  db.prepare('UPDATE messages SET hops=? WHERE id=?').run(MAX_HOPS,w.id);
  assert.equal(claimCheck(db,b.me,{confined:false}),null);
  post(db,b.me,{re:w.id,body:'accidental reply'});
  assert.equal(conversations(db).items.find(row=>row.thread===w.id).state,'pending');
});

test('a single session gets a single notification across all opted-in projects', async t=>{
  const {db,b,call,ask,get}=fixture(t);
  const checks=['first','second','manual'].map(project=>{
    const route=call({...b,channel:true},'join',{project,label:'Same channel',notify:project!=='manual'}).route;
    return ask({mode:'session',route,project});
  });
  const sent=[], options={agent:b.me,channel:true,binding:b.binding};
  await pushWork(db,options,async (...args)=>sent.push(args));
  assert.deepEqual(checks.map(w=>get(w.id).notice?.state),['sent','sent',undefined]);
  db.exec('UPDATE wakes SET ended=1, started=1, until=1');
  assert.equal(pushWork(db,options,()=>assert.fail()),undefined);
  assert.equal(sent.length,1);
  assert.equal((await call(b,'inbox')).items.length,3);
});

test('an exhausted message cannot prevent pickup or notification of unrelated work', async t=>{
  const {db,b,call,ask,get}=fixture(t);
  db.prepare("INSERT INTO agent_cards(name,health,last_heartbeat) VALUES(?,'ok',?)").run(b.me,Date.now());
  workerBeat(db,b.me,true,true);
  const route=call({...b,channel:true},'join',{...scope,label:'Test',notify:true}).route;
  const noPing=ask({mode:'session',route}), noPickup=ask();
  const ping=ask({mode:'session',route}), pickup=ask();
  // openWork already rejects over-depth requests. Exercise the reader independently.
  db.prepare('UPDATE messages SET hops=? WHERE id IN (?,?)').run(MAX_HOPS,noPing.id,noPickup.id);
  assert.equal(claimCheck(db,b.me,{confined:true})?.work.id,pickup.id);
  db.exec('UPDATE wakes SET ended=1, started=1, until=1');
  await pushWork(db,{agent:b.me,channel:true,binding:b.binding},async()=>{});
  assert.equal(get(noPing.id).notice,undefined);
  assert.equal(get(ping.id).notice.state,'sent');
  assert.equal(get(noPickup.id).state,'open');
});

test('a cancellation that wins the recovery lock is respected',t=>{
  const {db,b,ask,get}=fixture(t);
  db.prepare("INSERT INTO agent_cards(name,health,last_heartbeat) VALUES(?,'ok',?)").run(b.me,Date.now());
  workerBeat(db,b.me,true,true);
  const w=ask();
  claimCheck(db,b.me,{confined:true});
  db.exec('UPDATE work SET updated=1');
  const exec=db.exec.bind(db);
  // Interleave another writer exactly as recovery acquires the write lock.
  db.exec=sql=>{
    if (sql==='BEGIN IMMEDIATE'){
      db.exec=exec;
      exec("UPDATE work SET state='canceled',revision=revision+1");
    }
    return exec(sql);
  };
  workerBeat(db,b.me,true,true);
  assert.equal(get(w.id).state,'canceled');
});
