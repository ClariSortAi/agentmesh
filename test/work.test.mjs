import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openDb } from '../src/core/db.mjs';
import { delegate } from '../src/core/tasks.mjs';
import { updateWork, workOverview } from '../src/core/work.mjs';
import { consultationDepth } from '../src/core/forum.mjs';
import { defineCommunity, grantTier } from '../src/core/scopes.mjs';
import { inbox, nextMail, post, register, wakeable } from '../src/core/forum.mjs';
import { connection, mailbox, nativeCaller } from '../src/core/work-routes.mjs';
import { workCall } from '../src/protocols/work.mjs';

const person = me => ({ me, ...connection() });
const setup = t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const a=person('grok'), b=person('claude-code'), c=person('codex'), d=person('muse');
  const run=(who, method, args={})=>workCall(db, who, 'work_'+method, args);
  const project='Launch';
  const join = (who, label, more={}) => run(who,'join',{ project, label, skills:['install'], ...more }).route;
  const dest = join(b,'Build session');
  const ask = (who=a, more={}) => run(who,'open',{ project, target:b.me, route:dest, mode:'session',
    question:'Does a clean install pass?', criterion:'Install result for this build', title:'Ready?', capability:'install', version:'48',
    idempotency_key:randomUUID(), ...more }).work;
  const set = (who,w,action,more={}) => run(who,'update',{id:w.id,expected_revision:w.revision,action,...more}).work;
  const answer=(who,w,more={})=>set(who,w,'answer',{note:'Pass',evidence:'Run 92',...more});
  const finish=(x,y,w)=>{
    const res=answer(y,set(y,w,'accept'));
    const seen=set(x,res,'receive',{answer:res.answer});
    return set(x,seen,'verify',{answer:seen.answer,note:'Checked the test report'});
  };
  return {db,a,b,c,d,run,join,ask,set,answer,finish,project,dest};
};

test('a request belongs to one session, survives cursors, and returns to one origin',async t=>{
  const {db,a,b,c,run,join,ask,set,answer,dest}=setup(t);
  const other=person(b.me), otherOrigin=person(a.me);
  join(other,'Other build session');
  const w=ask();
  assert.deepEqual(inbox(db,b.me),[]);
  assert.equal(wakeable(db,b.me).n,0);
  assert.equal(nextMail(db,b.me),undefined);
  assert.equal((await run(other,'inbox')).items.length,0);
  assert.equal((await run(b,'inbox')).items[0].next,'accept');
  assert.throws(()=>set(other,w,'accept'),/another/);
  assert.throws(()=>set(c,w,'accept'),/another/);
  const accepted=set(b,w,'accept');
  assert.throws(()=>set(b,w,'accept'),/changed/);
  post(db,b.me,{re:w.id,body:'Incorrect forum response'});
  assert.throws(()=>answer(other,accepted),/another/);
  const result=answer(b,accepted);
  assert.equal(result.state,'answered');
  assert.equal((await run(otherOrigin,'inbox')).items.length,0);
  assert.throws(()=>set(otherOrigin,result,'receive',{answer:result.answer}),/another/);
  assert.throws(()=>set(a,result,'receive',{answer:w.id}),/exact/);
  assert.throws(()=>set(a,result,'verify',{answer:result.answer,note:'skipped'}),/another/);
  const done=set(a,result,'receive',{answer:result.answer});
  assert.equal(done.state,'received');
  assert.equal((await run(a,'inbox')).items[0].next,'verify');
  assert.throws(()=>set(a,done,'verify',{answer:done.answer}),/checked/);
  const checked=set(a,done,'verify',{answer:done.answer,note:'Test matches'});
  assert.deepEqual(checked.history.map(h=>h.kind),['open','accept','answer','receive','verify']);
  assert.equal((await run(a,'inbox')).items.length,0);
  assert.equal(run(c,'status',{search:'Run 92'}).items[0].id,w.id);
  assert.equal(run(c,'routes',{skill:'install'}).routes.length,2);
  assert.equal(run(c,'routes',{skill:'install'}).routes.some(r=>r.route===dest),true);
  assert.equal(JSON.stringify([checked,run(c,'routes')]).includes(b.binding),false);
});

test('retries, changed input, route retirement and no downgrade to a fresh worker', async t=>{
  const {db,a,b,c,run,ask,set,dest,project,join}=setup(t);
  const first=ask(a,{idempotency_key:'same'});
  assert.equal(ask(a,{idempotency_key:'same'}).id,first.id);
  assert.throws(()=>ask(a,{idempotency_key:'same',question:'Different'}),/retry/);
  assert.throws(()=>ask(a,{target:c.me}),/Select/);
  assert.throws(()=>ask(a,{mode:'worker'}),/session/);
  assert.throws(()=>ask(a,{project:'elsewhere'}),/Select/);
  assert.throws(()=>ask(a,{mode:'worker',route:undefined}),/eligible/);
  run(b,'join',{project,leave:true});
  assert.equal(run(a,'routes').routes.length,0);
  assert.equal((await run(b,'inbox')).items.length,0);
  assert.throws(()=>set(b,first,'accept'),/another/);
  assert.throws(()=>ask(),/Select/);
  assert.equal(db.prepare('SELECT count(*) n FROM work').get().n,1);
  assert.equal(join(b,'Back again'),dest);
  assert.equal((await run(b,'inbox')).items[0].id,first.id);
});

test('project knowledge, followers and downstream checks exclude stale answers and private work',async t=>{
  const {db,a,b,c,d,run,ask,set,join,finish,answer,project}=setup(t);
  const community='restricted';
  const setRoom=members=>defineCommunity(db,{name:community,restricted:true,members});
  setRoom([a.me,b.me,c.me]);
  const request=ask(a,{community,route:join(b,'Private',{community})});
  const w=set(b,request,'accept');
  const observe={id:w.id};
  run(c,'follow',{...observe,follow:true});
  const child=ask(b,{community,target:c.me,route:join(c,'Private C',{community}),parent:w.id,parent_revision:w.revision});
  assert.throws(()=>answer(b,w),/linked/);
  assert.throws(()=>ask(b,{parent:w.id,parent_revision:w.revision,target:c.me,route:join(c,'Open')}),/room/);
  const checked=finish(b,c,child);
  assert.equal(checked.state,'verified');
  const res=answer(b,w);
  const seen=set(a,res,'receive',{answer:res.answer});
  const verified=set(a,seen,'verify',{answer:res.answer,note:'Checked release output'});
  assert.equal(run(c,'checks',{community,project}).checks.length,2);
  assert.equal((await run(c,'inbox')).items[0].id,w.id);
  assert.throws(()=>run(c,'follow',{...observe,through:child.event}),/event/);
  run(c,'follow',{...observe,through:verified.event});
  assert.equal((await run(c,'inbox')).items.length,0);
  const updated=set(a,verified,'revise',{version:'49'});
  assert.equal(updated.state,'open');
  assert.equal(updated.answer,null);
  assert.equal(run(c,'status',{id:child.id}).work.state,'stale');
  assert.equal(run(c,'checks',{community,project}).checks.length,0);
  assert.throws(()=>answer(b,w),/changed/);
  assert.equal((await run(c,'inbox')).items.length,1);
  assert.equal(run(d,'status',{}).items.length,0);
  assert.equal(JSON.stringify(run(d,'routes')).includes('Private'),false);
  for (const method of ['status','follow']) assert.throws(()=>run(d,method,observe),/No such/);
  assert.throws(()=>run(d,'checks',{community,project}),/No community/);
  setRoom([a.me,b.me]);
  assert.equal((await run(c,'inbox')).items.length,0);
  assert.throws(()=>run(c,'status',observe),/No such/);
});

test('mailbox assignment binds on acceptance, multiple numbered items need independent findings',async t=>{
  const {db,a,b,ask,set,answer,run}=setup(t);
  register(db,b.me);
  const mail={...mailbox,me:'chatgpt'};
  const w=ask(mail,{mode:'mailbox',route:undefined,checklist:['MSI','Upgrade']});
  assert.equal(w.origin_kind,'mailbox');
  const accepted=set(b,w,'accept');
  assert.throws(()=>answer(person(b.me),accepted),/another/);
  assert.throws(()=>answer(b,accepted),/every checklist/);
  assert.throws(()=>answer(b,accepted,{findings:[{item:1,note:'A'},{item:1,note:'B'}]}),/every checklist/);
  const res=answer(b,accepted,{findings:[{item:1,note:'A'},{item:2,note:'B',blocked:true}]});
  const receipt=set(mail,res,'receive',{answer:res.answer});
  assert.throws(()=>set(mail,receipt,'verify',{answer:res.answer,note:'OK'}),/blocked/);
  assert.throws(()=>run(mail,'join',{project:'X',label:'X'}),/mailbox/);
  assert.throws(()=>run(a,'update',{action:'accept',expected_revision:1,id:1,binding:'fake'}),/binding/);
  assert.throws(()=>run(a,'update',{action:'approve',expected_revision:1,id:1}),/action/);
});

test('Codex metadata remains stable across connections, native ids never reach the room',t=>{
  const {a,ask,join,run,set}=setup(t);
  const threadId=randomUUID(), env={};
  const b={me:'claude-code',...nativeCaller({meta:{threadId},env})};
  const target=join(b,'Real worker');
  const w=ask(a,{route:target});
  assert.equal(JSON.stringify(run(a,'routes')).includes(threadId),false);
  const restored={me:b.me,...nativeCaller({cli:true,env:{CODEX_THREAD_ID:threadId}})};
  assert.equal(set(restored,w,'accept').state,'accepted');
});

test('a stale channel environment cannot bind a new session and retries do not transfer ownership',t=>{
  const {db,a,ask,run}=setup(t);
  const env={CLAUDE_CODE_SESSION_ID:randomUUID()}, meta={threadId:randomUUID()}, socket=connection();
  assert.equal(nativeCaller({env,channel:true,fallback:socket}).binding,socket.binding);
  assert.equal(nativeCaller({env,channel:true,meta,fallback:socket}).kind,'codex');
  assert.equal(nativeCaller({env,cli:true}).kind,'claude-code');
  const one=ask(a,{ idempotency_key:'recover' }), other=person(a.me);
  const retry=ask(other,{ idempotency_key:'recover',community:'general',checklist:[] });
  assert.equal(retry.id,one.id);
  assert.equal(db.prepare('SELECT count(*) n FROM work').get().n,1);
  assert.deepEqual(run(other,'status',{id:one.id}).work.actions,[]);
});

test('an unbound mailbox cannot self-confirm a named target or hand its accepted check to a different window',async t=>{
  const {a,b,ask,answer,run,set}=setup(t);
  const shared={ me:b.me,...mailbox };
  assert.throws(()=>ask(shared),/different session/);
  const w=ask(a,{mode:'mailbox',route:undefined});
  const accepted=set(shared,w,'accept');
  assert.equal((await run(b,'inbox')).items.length,0);
  assert.throws(()=>answer(b,accepted),/another/);
  assert.equal(answer(shared,accepted).state,'answered');
});

test('read-only checks keep their relay limit and cannot borrow authority',t=>{
  const {db,a,b,c,d,ask,set,join}=setup(t);
  grantTier(db,b.me,2);
  const task=set(b,ask(a),'accept');
  assert.throws(()=>delegate(db,b.me,{target:a.me,prompt:'ship',tier:2,binding:b.binding}),/authority/);
  assert.equal(consultationDepth(db,b.me,person(b.me).binding),0);
  const second=set(c,ask(b,{target:c.me,route:join(c,'QA'),parent:task.id,parent_revision:task.revision}),'accept');
  set(d,ask(c,{target:d.me,route:join(d,'Research'),parent:second.id,parent_revision:second.revision}),'accept');
  assert.equal(consultationDepth(db,d.me,d.binding),3);
  assert.throws(()=>ask(d),e=>e.code==='loop_limit');
  const msg=post(db,d.me,{to:a.me,body:'Relay'});
  assert.equal(db.prepare('SELECT hops FROM messages WHERE id=?').get(msg.id).hops,3);
});

test('internal failure needs no text and a peer cannot supply a worker failure',t=>{
  const {db,a,b,ask,run}=setup(t);
  db.prepare("INSERT INTO agent_cards(name,health,last_heartbeat) VALUES(?,'ok',?)").run(b.me, Date.now());
  db.prepare('INSERT INTO work_workers(agent,at,confined) VALUES(?,?,1)').run(b.me, Date.now());
  const w=ask(a,{mode:'worker',route:undefined});
  const worker={me:b.me,worker:w.id,kind:'worker'};
  const current=updateWork(db,worker,{id:w.id,action:'accept',expected_revision:1}).work;
  assert.throws(()=>run(b,'update',{id:w.id,action:'fail',expected_revision:current.revision}),/action/);
  assert.equal(updateWork(db,worker,{id:w.id,action:'fail',expected_revision:current.revision}).work.state,'blocked');
});

test('a closed route still allows verification, never a resend', t=>{
  const {a,b,ask,set,answer,db,dest,run}=setup(t);
  const res=answer(b,set(b,ask(),'accept'));
  const seen=set(a,res,'receive',{answer:res.answer});
  db.prepare('UPDATE work_routes SET seen=0 WHERE id=?').run(dest);
  const expired=run(a,'status').items[0];
  assert.ok(expired.disconnected);
  assert.deepEqual(expired.actions,['verify','cancel']);
  db.prepare('UPDATE work_routes SET retired=? WHERE id=?').run(Date.now(),dest);
  assert.deepEqual(run(a,'status',{id:seen.id}).work.actions,['verify','cancel']);
  assert.equal(set(a,seen,'verify',{answer:seen.answer,note:'Read signed build report'}).state,'verified');
});

test('a missing source can be requested again on the same version. Prior answers stay historical',async t=>{
  const {a,b,run,ask,set,answer,finish}=setup(t);
  const res=answer(b,set(b,ask(),'accept'),{evidence:undefined});
  const seen=set(a,res,'receive',{answer:res.answer});
  assert.equal(seen.actions.includes('verify'),false);
  assert.equal(seen.actions.includes('retry'),true);
  const item = run(a,'status').items[0];
  assert.equal(item.missing_evidence,true);
  assert.deepEqual(item.actions,seen.actions);
  assert.equal((await run(a,'inbox')).items[0].next,'review');
  assert.throws(()=>set(b,seen,'retry',{note:'rerun'}),/another/);
  assert.throws(()=>set(a,seen,'retry'),/another check/);
  const again=set(a,seen,'retry',{note:'show the source'});
  assert.equal(again.instructions,'show the source');
  assert.equal(again.answer,null);
  assert.equal(again.round,2);
  assert.equal(again.version,seen.version);
  assert.equal(again.route,seen.route);
  assert.throws(()=>set(a,seen,'verify',{answer:res.answer,note:'old'}),/changed/);
  const verified=finish(a,b,again);
  assert.equal(verified.state,'verified');
  assert.equal(verified.history.filter(e=>e.kind==='answer').length,2);
  assert.equal(run(a,'checks',{project:verified.project}).checks[0].verified,1);
});

test('the review list and the current round totals retain unanswered and superseded requests',t=>{
  const {db,a,b,run,ask,set,answer,finish}=setup(t);
  const count=()=>workOverview(db,a);
  const w=ask(), due=ask(a,{due:Date.now()-10000});
  assert.equal(count().total,2);
  assert.equal(count().review,1);
  assert.equal(count().items[0].id,due.id);
  const result=answer(b,set(b,w,'accept'));
  assert.equal(count().answered,1);
  assert.equal(count().received,0);
  assert.equal(count().review,2);
  const seen=set(a,result,'receive',{answer:result.answer});
  const verified=set(a,seen,'verify',{answer:result.answer,note:'Matched'});
  finish(a,b,due);
  assert.equal(count().verified,2);
  assert.equal(count().review,0);
  assert.equal(run(a,'status',{group:'active'}).items.length,0);
  db.exec('UPDATE work_routes SET seen=1');
  assert.throws(()=>set(a,verified,'revise',{version:'49'}),/registered/);
  run(b,'routes');
  set(a,verified,'revise',{version:'49'});
  assert.equal(count().verified,1);
  assert.equal(count().total,2);
  assert.equal(count().received,1);
});

test('a dedicated connection can follow without accepting. Review totals respect restricted rooms',t=>{
  const {db,a,b,c,run,join,ask,set}=setup(t);
  defineCommunity(db,{name:'secret',members:[a.me,b.me],restricted:true});
  const w=ask(a,{community:'secret',route:join(b,'Internal',{community:'secret'})});
  run(a,'follow',{id:w.id,follow:true});
  set(b,w,'accept');
  assert.equal(workOverview(db,a).changed,1);
  assert.equal(workOverview(db,c).total,0);
  assert.equal(run(a,'status',{group:'changed'}).items[0].id,w.id);
  assert.equal(run(c,'status',{search:'Install result'}).items.length,0);
  assert.equal(run(a,'status',{search:'Install result'}).items.length,1);
});
