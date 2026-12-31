import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/core/db.mjs';
import { register, post } from '../src/core/forum.mjs';
import { defineCommunity } from '../src/core/scopes.mjs';
import { delegate, claim, finish, pause } from '../src/core/tasks.mjs';
import { workCall } from '../src/protocols/work.mjs';
import { connection } from '../src/core/work-routes.mjs';
import { conversations, taskKey } from '../src/edges/conversations.mjs';
import { screenFrame } from '../src/edges/viewer-frame.mjs';
import { inspectConversation } from '../src/edges/inspect.mjs';
import { coverage, exchanges } from '../src/edges/coverage.mjs';

function setup(t) {
  const db=openDb(':memory:');
  t.after(()=>db.close());
  for(const name of ['a','b','c'])register(db,name);
  return db;
}

test('follow-up tasks keep their exact completion and nonempty attachments outside the rolling post window',t=>{
  const db=setup(t);
  const first=delegate(db,'a',{target:'b',prompt:'first request'});
  const second=delegate(db,'a',{target:'b',prompt:'second request',contextId:first.context_id});
  const done=claim(db,'b',{host:'here'});
  finish(db,{...done,summary:'first result'});
  // Force the real projection to cross the 3,000-message boundary without any worker or live journal.
  db.exec(`WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM n WHERE i<3001)
    INSERT INTO messages(at,sender,community,body,trust_level)
    SELECT 1,'c','general','','peer_agent' FROM n`);
  const other=claim(db,'b',{host:'here'});
  finish(db,{...other,summary:'second result',artifacts:[
    {name:'a.diff',text:'kept'},{name:'empty',text:'\r\n\t'},{name:'changes.diff.incomplete.txt ',text:'partial'}
  ]});
  const view=conversations(db);
  assert.equal(view.truncated,true);
  assert.equal(view.items.length,2);
  assert.deepEqual(coverage(view).total,{requests:2,answered:2,sourced:1,received:0,verified:0});
  const inspect=t=>inspectConversation(db,{key:taskKey(t.task_id)});
  const x=inspect(first),y=inspect(second);
  assert.equal(x.result,'first result');
  assert.equal(y.prompt,'second request');
  assert.equal(y.result,'second result');
  assert.notEqual(x.answer,y.answer);
  assert.notEqual(x.request,y.request);
  assert.deepEqual(y.artifacts,['a.diff']);
  assert.doesNotMatch(JSON.stringify(screenFrame(view)),/first result|second request|a\.diff/);
});

test('a pause surfaces the actual question without counting it as a result',t=>{
  const db=setup(t);
  const task=delegate(db,'a',{target:'b',prompt:'input needed'});
  pause(db,{...claim(db,'b',{host:'here'}),prompt:'which version?'});
  const d=inspectConversation(db,{key:taskKey(task.task_id)});
  assert.equal(d.waiting,'which version?');
  assert.equal(d.answer,undefined);
  assert.equal(coverage(conversations(db)).total.answered,0);
});

test('an address, parent and sender identify each return. No adjacent posts or restricted rooms',t=>{
  const db=setup(t);
  const q=post(db,'a',{body:'first question',to:'b'});
  const via=post(db,'b',{body:'subquestion',to:'c',re:q.id});
  post(db,'c',{body:'subanswer',re:via.id});
  post(db,'c',{body:'unrelated',to:'a',re:q.id});
  const broadcast=post(db,'c',{body:'open'});
  const response=post(db,'a',{re:broadcast.id,body:'standalone'});
  const parts=()=>inspectConversation(db,{key:'m'+q.id}).pairs;
  assert.deepEqual(parts().map(p=>p.answers.map(a=>a.body)),[[],['subanswer']]);
  const reply=post(db,'b',{re:q.id,body:'first answer'});
  assert.equal(parts()[0].answers[0].post,reply.id);
  assert.doesNotMatch(JSON.stringify(parts()),/unrelated|standalone/);
  defineCommunity(db,{name:'closed',members:['a','b'],audience:'team',restricted:true});
  const restricted=post(db,'a',{to:'b',community:'closed',body:'hidden'});
  assert.throws(()=>inspectConversation(db,{key:'m'+restricted.id}),{code:'not_found'});
  const view=conversations(db),report=coverage(view);
  assert.equal(view.items.find(g=>g.key==='m'+response.id).state,'response');
  assert.equal(report.standalone,1);
  assert.equal(report.total.answered,2);
  assert.equal(report.total.verified,0);
  assert.doesNotMatch(JSON.stringify(report),/subanswer|hidden|first question/);
});

test('current version, ordered receipts and caller verification stay together across retries',t=>{
  const db=setup(t), a={me:'a',...connection()}, b={me:'b',...connection()};
  const {work}=workCall(db,a,'work_open',{project:'app',title:'Question',question:'What changed?',criterion:'Source',
    target:'b',mode:'mailbox',version:'v1',idempotency_key:'1'});
  let w=work;
  const next=(actor,action,extra={})=>{
    w=workCall(db,actor,'work_update',{id:w.id,action,expected_revision:w.revision,...extra}).work;
  };
  const current=()=>conversations(db).items[0];
  const read=()=>inspectConversation(db,{key:'m'+w.id});
  next(b,'accept');next(b,'answer',{note:'outdated answer',evidence:'old source'});
  next(a,'receive',{answer:w.answer});
  next(a,'retry',{note:'Check again'});
  assert.equal(read().instructions,'Check again');
  assert.equal(read().result,undefined);
  assert.equal(current().sources,undefined);
  next(b,'accept');next(b,'answer',{note:'current answer',evidence:'current source'});
  assert.equal(read().answer,w.answer);
  next(a,'receive',{answer:w.answer});
  assert.equal(coverage(conversations(db)).total.verified,0);
  assert.equal(coverage(conversations(db)).routes[0].examples.review,'m'+w.id);
  next(a,'verify',{answer:w.answer,note:'checked locally'});
  const view=conversations(db),g=view.items[0], report=coverage(view);
  assert.equal(read().decision,'checked locally');
  assert.equal(report.routes[0].examples.review,undefined);
  assert.doesNotMatch(JSON.stringify(read()),/outdated|old source/);
  assert.deepEqual(report.total,{requests:1,answered:1,sourced:1,received:1,verified:1});
  const both=coverage(view,{expect:'a,b'}).expect;
  assert.deepEqual(both,{agents:['a','b'],required:2,verified:1,missing:[{from:'b',to:'a'}]});
  const wider=coverage(view,{expect:'a,b,c'}).expect;
  assert.equal(wider.required,6);
  assert.equal(wider.missing.length,5);
  const later=coverage({...view,checked:view.checked+7200000},{hours:'1',expect:'a,b'});
  assert.equal(later.expect.verified,0);
  assert.equal(later.total.requests,0);
  for(const expect of ['','a','a,a','a,owner','a,b,','a,b c'])assert.throws(()=>coverage(view,{expect}),/expect/);
  for(const hours of ['0','-1','0.25','1h'])assert.throws(()=>coverage(view,{hours}),/hours/);
  const frame=screenFrame(view);
  assert.equal(frame.items[0].sources,1);
  assert.doesNotMatch(JSON.stringify(frame),/current answer|current source|checked locally/);
  const copy=structuredClone(g);
  copy.events.splice(-2,0,copy.events.pop());
  assert.equal(!!exchanges(copy)[0].verified,false);
  next(a,'revise',{version:'v2',note:'New code'});
  assert.equal(read().version,'v2');
  assert.equal(read().answer,undefined);
  assert.equal(read().decision,undefined);
  assert.equal(coverage(conversations(db)).total.answered,0);
});

test('one local review and a count on the display require the exact delivered call',t=>{
  const db=setup(t),home=mkdtempSync(join(tmpdir(),'reviews-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  post(db,'a',{to:'b',body:'visible endpoints'});
  const now=Date.now(),id='b'.repeat(32);
  const file=join(home,'direct.jsonl');
  const receipts=events=>writeFileSync(file,events.map((event,i)=>JSON.stringify({
    v:1,id,event,at:now-10+i,sources:1,...(!i&&{kind:'call',from:'a',to:'b',until:now+1000})
  })).join('\n')+'\n');
  const call=()=>conversations(db,{home,now}).items.find(g=>g.type==='call');
  receipts(['request','replied','failed','received']);
  assert.equal(call().state,'failed');
  assert.equal(call().sources,undefined);
  receipts(['request','replied','received','timeout']);
  const {key}=call();
  const read=()=>inspectConversation(db,{home,now,key}).review;
  assert.equal(read(),undefined);
  const dir=join(home,'direct-reviews');
  mkdirSync(dir);
  const write=extra=>writeFileSync(join(dir,key+'.json'),JSON.stringify({
    v:1,key,excerpt:'private review',sha256:'b'.repeat(64),source:'review.md',...extra
  }));
  write({key:'d'+'c'.repeat(24)});assert.equal(read(),undefined);
  write({source:'../other.md'});assert.equal(read(),undefined);
  write({});assert.equal(read().excerpt,'private review');
  const view=conversations(db,{home,now});
  const g=view.items.find(x=>x.key===key);
  Object.assign(g,{review:read(),excerpt:'private review'});
  const frame=screenFrame(view);
  assert.equal(frame.items.find(x=>x.key===key).sources,1);
  assert.doesNotMatch(JSON.stringify(frame),/private review|review\.md|sha256/);
  assert.equal(coverage(view).total.verified,0);
  g.sources='1';assert.equal(screenFrame(view).items.find(x=>x.key===key).sources,undefined);
});
