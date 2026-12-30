import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { meshServer } from '../src/protocols/mcp.mjs';
import { openDb } from '../src/core/db.mjs';
import { MAX_BODY, history, post, register, withReceipts } from '../src/core/forum.mjs';
import { delegate, getTask } from '../src/core/tasks.mjs';
import { mailContext, startWorker } from '../src/drivers/worker.mjs';

async function until(fn) {
  const end = Date.now() + 5000;
  while (Date.now() < end) { if (fn()) return; await sleep(10); }
  assert.fail('Timed out waiting for the worker');
}

test('two live questions to the same harness in one thread keep separate answers', async t => {
  const db = openDb(':memory:');
  for (const agent of ['caller', 'reviewer', 'helper']) register(db, agent);
  const worker = startWorker(db, { reviewer: {
    settings: { minutes: 1, skills: [], wake: false },
    driver: { harness: 'test', confined: true, health: async () => ({ ok: true }), cancel: async () => ({ killed: true }) }
  } }, { pollMs: 10 });
  t.after(async () => { await worker.stop(); db.close(); });
  const ask = (prompt, contextId) => delegate(db, 'caller', { target: 'reviewer', prompt, targetMode: 'live_only', contextId });
  const first = ask('What colour?'), second = ask('How many?', first.context_id);
  const messages = () => history(db, 'caller', { thread: first.thread_id });
  const requests = () => messages().filter(m => m.from === 'agentmesh' && m.to === 'reviewer');
  const state = task => getTask(db, 'caller', task.task_id);
  await until(() => requests().length === 2);
  const [one, two] = requests();
  assert.notEqual(one.re, two.re);
  assert.equal(messages().find(m => m.id === two.re).body, 'How many?');
  assert.ok(two.body.includes('#' + two.re));
  post(db, 'reviewer', { re: first.thread_id, body: 'In progress' });
  post(db, 'reviewer', { re: one.id, to: 'helper', body: 'Help with the colour?' });
  post(db, 'helper', { re: one.id, body: 'Wrong sender' });
  post(db, 'reviewer', { re: two.id, body: 'Twelve.' });
  await until(() => state(second).state === 'completed');
  assert.equal(state(first).state, 'working');
  assert.equal(state(second).summary, 'Twelve.');
  assert.equal(messages().find(m => m.body.startsWith('Done.')).re, two.re);
  post(db, 'reviewer', { re: two.id, body: 'An extra comment' });
  post(db, 'reviewer', { re: one.id, to: 'caller', body: 'Blue.' });
  await until(() => state(first).state === 'completed');
  assert.equal(state(first).summary, 'Blue.');
  assert.equal(state(second).summary, 'Twelve.');
});

test('a live task addressed to a specific Codex session ignores a sibling session reply', async t=>{
  const db=openDb(':memory:'), host='test-host', sessionId=crypto.randomUUID();
  for (const name of ['caller','reviewer']) register(db,name);
  const seed=delegate(db,'caller',{target:'reviewer',prompt:'Previous run'});
  db.prepare("UPDATE tasks SET session_id=?,state='completed' WHERE id=?").run(sessionId,seed.task_id);
  const task=delegate(db,'caller',{target:'reviewer',prompt:'Which version?',targetMode:'live_only',sessionId});
  const client=new Client({name:'native',version:'1'}),[x,y]=InMemoryTransport.createLinkedPair();
  await Promise.all([meshServer({db,host},'reviewer').connect(x),client.connect(y)]);
  const worker=startWorker(db,{reviewer:{settings:{minutes:1,skills:[],wake:false},
    driver:{harness:'codex',confined:true,health:async()=>({ok:true}),cancel:async()=>({killed:true})}}},{pollMs:10,host});
  t.after(async()=>{await worker.stop();await client.close();db.close()});
  const request=()=>history(db,'caller',{thread:task.thread_id}).find(m=>m.from==='agentmesh' && m.to==='reviewer');
  await until(request);
  const re=request().id;
  const reply=async(threadId,body,ok=true)=>{
    const res=await client.callTool({name:'forum_send',arguments:{re,body},_meta:{threadId}});
    assert.equal(!res.isError,ok);
  };
  const state=()=>getTask(db,'caller',task.task_id);
  await reply(crypto.randomUUID(),'Wrong window',false);
  await reply(sessionId,'Version 48');
  await until(()=>state().state==='completed');
  assert.equal(state().summary,'Version 48');
});

test('a named Claude Code task requires the current native ID, even under another harness', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mesh-claude-')), db=openDb(join(dir,'mesh.db')), sessionId=crypto.randomUUID();
  for (const name of ['caller','claude-code']) register(db,name);
  const seed=delegate(db,'caller',{target:'claude-code',prompt:'Previous run'});
  db.prepare("UPDATE tasks SET session_id=?,state='completed' WHERE id=?").run(sessionId,seed.task_id);
  const task=delegate(db,'caller',{target:'claude-code',prompt:'Which revision?',targetMode:'live_only',sessionId});
  const worker=startWorker(db,{'claude-code':{settings:{minutes:1,skills:[],wake:false},
    driver:{harness:'claude-code',confined:true,health:async()=>({ok:true}),cancel:async()=>({killed:true})}}},{pollMs:10});
  t.after(async()=>{await worker.stop();db.close();rmSync(dir,{recursive:true,force:true,maxRetries:4});});
  const request=()=>history(db,'caller',{thread:task.thread_id}).find(m=>m.from==='agentmesh' && m.to==='claude-code');
  await until(request);
  assert.match(request().body,/agentmesh send --re/);
  const cli=fileURLToPath(new URL('../bin/agentmesh.mjs',import.meta.url));
  const run=id=>spawnSync(process.execPath,['--no-warnings',cli,'send','--re',String(request().id),'-'],{
    env:{...process.env,AGENTMESH_HOME:dir,AGENTMESH_AGENT:'claude-code',CLAUDE_CODE_SESSION_ID:id,CODEX_THREAD_ID:crypto.randomUUID()},
    timeout:15000,input:'Revision 82',encoding:'utf8',windowsHide:true});
  const wrong=run(crypto.randomUUID());
  assert.notEqual(wrong.status,0);
  assert.match(wrong.stderr,/original native session/);
  const right=run(sessionId);
  assert.equal(right.status,0,right.stderr);
  await until(()=>getTask(db,'caller',task.task_id).state==='completed');
  assert.equal(getTask(db,'caller',task.task_id).summary,'Revision 82');
});

test('a return to one request cannot answer a sibling or a handoff', t => {
  const db = openDb(':memory:'); t.after(() => db.close());
  const a = post(db, 'sender', { to: 'reader', body: 'First?' });
  const b = post(db, 'sender', { re: a.id, to: 'reader', body: 'Second?' });
  post(db, 'reader', { re: a.id, to: 'other', body: 'Third agent?' });
  post(db, 'reader', { re: b.id, body: 'Answer' });
  const receipts = withReceipts(db, history(db, 'sender'));
  assert.equal(receipts.find(m => m.id === b.id).receipt, 'answered');
  assert.notEqual(receipts.find(m => m.id === a.id).receipt, 'answered');
});

test('a full thread keeps the addressed question intact with its author and trust level', () => {
  const make = (id, body) => ({ id, thread: 1, from: 'one', trust: 'agent', body });
  const question = make(2, 'Q'.repeat(MAX_BODY));
  const messages = [make(1, 'Topic'), question, ...Array.from({ length: 65 }, (_, i) => make(i + 3, 'x'.repeat(MAX_BODY)))];
  const prompt = mailContext(messages, 2);
  assert.ok(prompt.includes('#2 one (agent): ' + question.body));
  assert.ok(prompt.includes('#1 one (agent): Topic'));
  assert.ok(prompt.includes('#67 one (agent)'));
  assert.ok(prompt.length <= 24_000);
  assert.equal(mailContext(messages.map(m => make(m.id, 'test')), 2).split('\n\n').length, 30);
  assert.throws(() => mailContext(messages, 900), /Missing addressed/);
});
