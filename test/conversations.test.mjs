import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { connection } from '../src/core/work-routes.mjs';
import { workCall } from '../src/protocols/work.mjs';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/core/db.mjs';
import { markMail, post, register } from '../src/core/forum.mjs';
import { defineCommunity } from '../src/core/scopes.mjs';
import { claim, delegate, finish } from '../src/core/tasks.mjs';
import { boundedFrame, conversations } from '../src/edges/conversations.mjs';

function fixture(t) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  for (const agent of ['first', 'next', 'last']) register(db, agent);
  return db;
}

test('the map links the exact check round and keeps child returns separate from parent returns',t=>{
  const db=fixture(t), project='redacted project';
  const person=me=>({me,...connection()});
  const a=person('first'), b=person('next'), c=person('last');
  const ask=(from,to,key,parent)=>workCall(db,from,'work_open',{project,target:to.me,mode:'session',
    route:workCall(db,to,'work_join',{project,label:'redacted label'}).route,version:'redacted version',title:'redacted title',
    question:'redacted question',criterion:'redacted source',idempotency_key:key,parent:parent?.id,parent_revision:parent?.revision}).work;
  const update=(actor,w,action,extra={})=>workCall(db,actor,'work_update',{id:w.id,expected_revision:w.revision,action,...extra}).work;
  const question=update(b,ask(a,b,'one'),'accept');
  const child=update(c,ask(b,c,'two',question),'accept');
  const repeat=ask(b,c,'three');
  const reply=update(c,child,'answer',{note:'redacted answer',evidence:'redacted report'});
  update(b,update(b,reply,'receive',{answer:reply.answer}),'verify',{answer:reply.answer,note:'redacted verification'});
  const view=conversations(db,{includeOwner:false});
  assert.doesNotMatch(JSON.stringify(view),/redacted/);
  const root=view.items.find(g=>g.thread===question.id), link=view.items.find(g=>g.thread===child.id);
  assert.equal(link.via,root.key);
  assert.equal(root.state,'working');
  assert.equal(link.state,'verified');
  assert.equal(view.items.find(g=>g.thread===repeat.id).via,undefined);
  assert.equal(conversations(db,{limit:1}).items[0].via,undefined);
  const js=readFileSync(new URL('../src/ui/threads/model.js',import.meta.url),'utf8');
  const story=runInNewContext(js+'\nframe=view; toStory(asEntry(root))',{isRemoteViewer:true,matchMedia:()=>({}),view,root});
  assert.equal(story.events.length,7);
  assert.equal(story.actors.join(','),'first,next,last');
  assert.equal(story.events[2].parent,root.key);
  assert.deepEqual([...story.events.filter(e=>e.to).map(e=>e.from+'>'+e.to)],['first>next','next>last','last>next']);
  const parent=ask({me:'owner',kind:'owner',binding:null},b,'private-parent');
  const nested=ask(b,c,'private-child',update(b,parent,'accept'));
  assert.equal(conversations(db,{includeOwner:false}).items.find(g=>g.thread===nested.id).via,undefined);
});

test('the display only sees allowlisted facts from open rooms, including direct calls', t => {
  const db = fixture(t), home = mkdtempSync(join(tmpdir(), 'display-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  defineCommunity(db, { name: 'hidden-room', members: ['first', 'hidden-member'], audience: 'team', restricted: true });
  post(db, 'first', { to: 'hidden-member', community: 'hidden-room', body: 'hidden-contents' });
  post(db, 'owner', { to: 'first', body: 'hidden-owner' });
  post(db, 'first', { to: 'next', title: 'hidden-title', body: '<script>hidden-body</script>' });
  const now = Date.now(), id = 'a'.repeat(32);
  const request = { id, event: 'request', from: 'next', to: 'first', at: now - 500, until: now + 500, kind: 'second-opinion', prompt: 'hidden-prompt' };
  const rows = [request, { ...request, id: 'b'.repeat(32), to: 'hidden-member' }, ...['accepted', 'replied', 'received'].map((event, i) => ({ id, event, at: now - 300 + i, output: 'hidden-text' }))];
  writeFileSync(join(home, 'direct.jsonl'), rows.map(row => JSON.stringify({ v: 1, ...row })).join('\n') + '\n');
  const before = db.prepare('SELECT total_changes() n').get().n;
  const view = conversations(db, { home, now });
  assert.equal(db.prepare('SELECT total_changes() n').get().n, before);
  assert.doesNotMatch(JSON.stringify(view), /hidden-|owner|script|prompt|target_mode|\.jsonl|session|workspace|artifact|secret|title|body/);
  assert.deepEqual(view.actors, ['first', 'next']);
  assert.equal(view.items.length, 2);
  const g = view.items.find(x => x.type === 'second-opinion');
  assert.deepEqual(g.events.map(e => [e.from, e.to]), [['next','first'],['first',undefined],['first','next'],['next',undefined]]);
  assert.equal(g.state, 'delivered');
  assert.ok(conversations(db, { includeOwner: true }).actors.includes('owner'));
});

test('a direct answer needs its own receipt even if an unrelated agent replied or the reporting window elapsed', t => {
  const db = fixture(t), home = mkdtempSync(join(tmpdir(), 'display-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const now = Date.now(), id = 'a'.repeat(32);
  const rows = [
    { event: 'request', from: 'next', to: 'first', at: now - 500, until: now + 500, kind: 'call' },
    { event: 'accepted', at: now - 200 },
    { event: 'replied', at: now - 100 },
    { id: 'b'.repeat(32), event: 'received', at: now - 50 }
  ];
  const save = () => writeFileSync(join(home, 'direct.jsonl'), rows.map(row => JSON.stringify({ v: 1, id, ...row })).join('\n') + '\n');
  save();
  const call = (at, includeOwner = false) => conversations(db, { home, now: at, includeOwner }).items.find(g => g.type === 'call');
  assert.equal(call(now), undefined, 'an unused private name cannot appear on a display');
  assert.equal(call(now, true).state, 'ready', 'on this computer a first call needs no prior post');
  const local = conversations(db,{home,now,includeRegistered:true});
  assert.equal(local.items.find(g=>g.type==='call').state,'ready');
  assert.ok(!local.actors.includes('owner'));
  assert.equal(call(now),undefined,'the local report does not change display visibility');
  const other = post(db, 'first', { to: 'next', body: 'different request' });
  post(db, 'next', { re: other.id, body: 'different answer' });
  assert.equal(call(now).state, 'ready');
  assert.equal(call(now + 500).state, 'unconfirmed');
  assert.deepEqual(call(now + 500).events.map(e => e.kind), ['request', 'accepted', 'reply', 'unconfirmed']);
  rows.push({ event: 'received', at: now + 600 });
  save();
  assert.equal(call(now + 599).state, 'unconfirmed');
  assert.equal(call(now + 600).state, 'delivered');
  assert.deepEqual(call(now + 600).events.map(e => e.kind), ['request', 'accepted', 'reply', 'received']);
});

test('many agents and several directions can share a poll without making a false return', t => {
  const db = fixture(t);
  const ask = post(db, 'first', { to: 'next', body: 'A' });
  markMail(db, 'next', ask.id);
  assert.equal(conversations(db).items[0].state, 'picked');
  const sub = post(db, 'next', { re: ask.id, to: 'last', body: 'B' });
  post(db, 'last', { re: sub.id, body: 'C' });
  assert.equal(conversations(db).items[0].state, 'forwarded');
  const reply = post(db, 'next', { re: ask.id, body: 'D' });
  const g = conversations(db).items[0];
  assert.equal(g.state, 'answered');
  assert.deepEqual(g.events.map(e => [e.kind, e.from, e.to]), [
    ['request','first','next'], ['handoff','next','last'], ['reply','last','next'], ['reply','next','first']
  ]);
  assert.equal(g.events[3].parent, 'm' + ask.id);
  assert.equal(g.events[3].post, reply.id);
  assert.equal(g.events[2].parent, 'm' + sub.id);
  assert.equal(g.events.filter(e => e.kind === 'received').length, 0);
});

test('two tasks in one room carry independent lifecycle records and never duplicate the return', t => {
  const db = fixture(t);
  const a = delegate(db, 'first', { target: 'next', prompt: 'hidden-task' });
  const b = delegate(db, 'first', { target: 'next', contextId: a.context_id, prompt: 'hidden-second' });
  const held = claim(db, 'next', { host: 'hidden-host' });
  finish(db, { id: held.id, revision: held.revision, summary: 'hidden-output' });
  const view = conversations(db);
  assert.equal(view.items.length, 2);
  assert.equal(view.items.filter(g => g.state === 'submitted').length, 1);
  const done = view.items.find(g => g.state === 'completed');
  assert.equal(done.thread, b.thread_id);
  assert.equal(done.events.at(-1).from, 'next');
  assert.equal(done.events.at(-1).to, 'first');
  assert.equal(done.events.at(-1).reply, true);
  assert.notEqual(view.items[0].events[0].post, view.items[1].events[0].post);
  assert.doesNotMatch(JSON.stringify(view), /hidden-|worker_pid|input_prompt|payload_json/);
});

test('a bounded history drops whole exchanges and signals the limit', t => {
  const db = fixture(t);
  for (let i=0; i<25; ++i) {
    const a = post(db, 'first', { to: 'next', body: 'A' });
    post(db, 'next', { re: a.id, body: 'B' });
  }
  const all = conversations(db);
  assert.equal(all.truncated, false);
  const view = boundedFrame(all, 1800);
  assert.equal(view.truncated, true);
  assert.ok(view.items.length && view.items.length < all.items.length);
  assert.equal(view.items[0].key, all.items[0].key);
  assert.ok(view.items.every(g => g.events.length === 2));
  assert.ok(Buffer.byteLength(JSON.stringify(view)) <= 1800);
  assert.equal(conversations(db, { limit: 10 }).truncated, true);
});
