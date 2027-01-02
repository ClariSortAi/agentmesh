import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Script, runInNewContext } from 'node:vm';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { openDb } from '../src/core/db.mjs';
import { registerConnection } from '../src/core/roster.mjs';
import { claimLive, closeLive, keepLive, openLive, readLive, replyLive } from '../src/core/live.mjs';
import { answer, sendAsk } from '../src/core/ask.mjs';
import { connection } from '../src/core/work-routes.mjs';
import { workCall } from '../src/protocols/work.mjs';
import { timeline } from '../src/core/brief.mjs';
import { claimWake, history, inbox, listThreads, markMail, post, status } from '../src/core/forum.mjs';
import { OWNER, SYSTEM, defineCommunity, grantTier } from '../src/core/scopes.mjs';
import { cancel, claim, delegate, finish, pause } from '../src/core/tasks.mjs';
import { discovery } from '../src/discovery/index.mjs';
import { parseConfig } from '../src/core/config.mjs';
import { boardStatus, kickoff, serveBoard } from '../src/edges/web-board.mjs';
import { threadAssets } from '../src/ui/threads/page.mjs';
import { addressOf } from './helpers/localhost.mjs';
import { boardDom as inspectDashboard, browserTestTimeout, dashboardBrowser } from './helpers/board-dom.mjs';
import { softKey } from './helpers/passkey.mjs';

const CLI = fileURLToPath(new URL('../bin/agentmesh.mjs', import.meta.url));

const board = async (t, starts = [], look) => {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-')), db = openDb(join(dir, 'mesh.db'));
  grantTier(db, 'alpha', 2); status(db, 'beta', 'Indexing');
  const server = serveBoard({ db, home: dir, host: 'test-host', starts,
    discovery:look&&discovery(db,{config:parseConfig(''),look}) }, { port: 0 }), base = await addressOf(server);
  t.after(async () => { server.closeAllConnections(); await new Promise(done => server.close(done)); db.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const key = softKey({ page: base });
  let session = null;
  const get = async path => { const r = await fetch(base + path); return { status: r.status, ...await r.json() }; };
  const send = async (path, body, headers = {}) => { const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, ...(session && { 'x-agentmesh-session': session }), ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) }); return { status: r.status, ...await r.json() }; };
  /** Adds a passkey and signs in with it, so that send() speaks for the owner from here on. */
  const signIn = async () => { key.enroll(db); ({ session } = await send('/api/owner/sign-in', { proof: key.get((await send('/api/owner/options', { for: 'sign-in' })).prove) })); return key; };
  return { db, dir, base, server, get, send, signIn, session:()=>session, port: server.address().port };
};
const raw = (port, options) => new Promise((done, fail) => request({ host: '127.0.0.1', port, path: '/', ...options }, res => { res.resume(); done(res.statusCode); }).on('error', fail).end());

test('local details respect the owner session and never cache text or consume messages',async t=>{
  const {db,base,get,signIn,session}=await board(t);
  const q=post(db,'alpha',{to:'beta',body:'owner-only detail'});
  const path='/api/conversations/m'+q.id;
  assert.equal((await get(path)).pairs[0].request.body,'owner-only detail');
  assert.doesNotMatch(JSON.stringify(await get('/api/conversations')),/owner-only detail/);
  await signIn();
  assert.equal((await get(path)).status,401);
  assert.equal((await get('/api/coverage')).status,401);
  const headers={'x-agentmesh-session':session()};
  const before=db.prepare('SELECT total_changes() n').get().n;
  const response=await fetch(base+path,{headers});
  assert.equal(response.headers.get('cache-control'),'no-store');
  assert.equal((await response.json()).pairs[0].request.post,q.id);
  const read=async suffix=>fetch(base+'/api/coverage'+suffix,{headers});
  assert.equal((await (await read('')).json()).total.requests,1);
  const report=await (await read('?expect=alpha,beta,gamma&hours=24')).json();
  assert.equal(report.expect.verified,0);
  assert.equal(report.expect.missing.length,6);
  assert.equal(report.checked-report.since,86400000);
  assert.ok(report.registered.includes('alpha'));
  assert.deepEqual(report.agents,['alpha','beta']);
  assert.equal((await (await read('?expect=beta,gamma')).json()).total.requests,0);
  for(const q of ['?expect=alpha,alpha','?hours=0','?hours=1&hours=2','?unexpected=yes'])
    assert.equal((await read(q)).status,400);
  assert.equal(db.prepare('SELECT total_changes() n').get().n,before);
});

test('only the signed board can acknowledge its check. Viewing it does not count as receipt',async t=>{
  const {db,base,get,send,signIn}=await board(t);
  const html=await (await fetch(base+'/board')).text();
  assert.match(html,/href="#\/work"/);
  assert.doesNotMatch(html,/\/\*checks-controller\*\//);
  const b={me:'beta',...connection()}, project='Project';
  const {route}=workCall(db,b,'work_join',{project,label:'Window 2'});
  assert.ok((await get('/api/work/routes')).routes.some(row=>row.route===route));
  const write=(operation,data)=>send('/api/work',{operation,data});
  await signIn();
  const input={mode:'session',target:'beta',route,project,version:'A',title:'Check one',question:'Ready?',
    criterion:'Include a source',capability:'Review',idempotency_key:'owner question'};
  const {work}=await write('open',input);
  assert.equal(work.requester,OWNER);
  assert.equal((await write('open',input)).work.id,work.id);
  const update=(action,expected_revision,extras={})=>workCall(db,b,'work_update',{id:work.id,expected_revision,action,...extras}).work;
  update('accept',1);
  const answer=update('answer',2,{note:'Yes',evidence:'Entry 82'}).answer;
  assert.equal((await get('/api/attention')).checks.review,1);
  assert.equal((await get('/api/threads/'+work.id)).work.state,'answered');
  assert.equal((await get('/api/work?group=review')).items[0].answer,answer);
  const ack={id:work.id,action:'receive',expected_revision:3,answer};
  assert.equal((await send('/api/work',{operation:'update',data:ack},{'x-agentmesh-session':''})).status,401);
  assert.equal((await write('update',ack)).work.state,'received');
  assert.equal((await write('update',ack)).status,409);
  assert.equal((await write('update',{...ack,action:'verify',expected_revision:4,note:'Compared entry 82'})).work.state,'verified');
  assert.equal((await get('/api/work/checks?project=Project')).checks[0].example,work.id);
  assert.equal((await get('/api/attention')).checks.review,0);
  assert.equal((await get('/api/work?group=bogus')).status,400);
  assert.equal((await write('open',{...input,requester:'alpha'})).status,400);
});

test('agents home and conversations share a strict policy and self-contained client', async t => {
  const { base } = await board(t), page = await fetch(base), html = await page.text();
  const csp = page.headers.get('content-security-policy');
  assert.match(csp, /script-src 'sha256-[\w+/=]+';/);
  assert.match(csp, /style-src 'sha256-[\w+/=]+';/);
  assert.match(csp, /require-trusted-types-for 'script'; trusted-types 'none'/);
  assert.doesNotMatch(csp, /unsafe-|https?:/);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.doesNotMatch(html, / on\w+="| style="|\.innerHTML\b|insertAdjacentHTML|document\.write|<script src=/);
  assert.match(html, /Connect your first agent/);
  assert.match(html, /id="agentsHome"/);
  assert.match(html, /id="agentList"/);
  assert.match(html, /id="settings"/);
  assert.doesNotMatch(html,/id="(?:autoHelp|latestExchange|agentScope|openChecks|replay|scrub)"|class="agentAsk"|Full board/);
  assert.match(html, /\/api\/conversations/);
  assert.match(html, /href="\/board#\/"/);
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1);
  new Script(scripts[0][1]);
  const remote = threadAssets({ display: { mode: 'remote', controller: 'const currentHost={start(){}};' } });
  assert.match(remote.head, /<title>Remote viewer · AgentMesh<\/title>/);
  assert.match(remote.html, /id="lock"/);
  assert.doesNotMatch(remote.js + remote.html, /agentmesh-session|navigator\.credentials|\/api\/|\/board|id="new"|id="connections"/);
  new Script(remote.js);
});

const dashboardOptions = { timeout:browserTestTimeout, skip:dashboardBrowser?false:'Set AGENTMESH_QA_BROWSER for the dashboard browser check.' };

test('dashboard visits to the same origin share neither storage nor cookies', dashboardOptions, async t => {
  const { base } = await board(t);
  const written = await inspectDashboard(base, () => {
    localStorage.setItem('isolation-check', 'first');
    document.cookie = 'isolation=first; SameSite=Strict';
    return [localStorage.getItem('isolation-check'), document.cookie.includes('isolation=first')];
  });
  assert.deepEqual(written, ['first', true]);
  assert.deepEqual(await inspectDashboard(base, () => [
    localStorage.getItem('isolation-check'), document.cookie.includes('isolation=first')
  ]), [null, false]);
});

test('the local roster separates peer listeners from the owner route and withholds subscription details',async t=>{
  const {db,get}=await board(t);
  const who={me:'grok-bot',...connection(),kind:'grok-webhook'};
  const {id}=openLive(db,who,{from:['beta','other-peer']});
  defineCommunity(db,{name:'restricted',members:['grok-bot']});
  openLive(db,{...who,kind:'mcp-events'},{community:'restricted',from:'*'});
  const {agents,setup}=await get('/api/agents');
  const row=agents.find(a=>a.name===who.me);
  assert.deepEqual(row.peerListeners,['grok-webhook']);
  assert.equal(row.ownerRoute.status,'check-in');
  assert.equal(row.answers,false);
  assert.equal(setup.connected,1);
  assert.equal(setup.answered,false);
  assert.equal((await get('/api/route?source=beta&to=grok-bot')).status,'automatic');
  assert.equal((await get('/api/route?source=alpha&to=grok-bot')).status,'check-in');
  assert.equal((await get('/api/route?to=grok-bot')).status,'check-in');
  for(const secret of [who.binding,id,'other-peer','restricted'])assert.ok(!JSON.stringify(row).includes(secret));
  for(const mode of ['remote','private']){
    const {html,js}=threadAssets({display:{mode}});
    assert.doesNotMatch(html+js,/peerListeners|Listening for agents/);
  }
  closeLive(db,who,id);
  const next=await get('/api/agents');
  assert.deepEqual(next.agents.find(a=>a.name===who.me).peerListeners,[]);
  assert.equal(next.setup.connected,0);
});

test('direction timing opens the exact receipt, with no reverse call inferred from a reply',dashboardOptions,async t=>{
  const {db,base}=await board(t);
  const caller={me:'beta',sentVia:'rest'}, receiver={...connection(),me:'alpha',kind:'mcp-events'};
  const slot=openLive(db,receiver,{from:'*'}).id;
  const {id}=sendAsk(db,caller,{to:'alpha',body:'Confirm pickup',expected:'automatic'});
  claimLive(db,receiver,slot);
  readLive(db,receiver,slot,id);
  const reply=replyLive(db,receiver,slot,id,'I read the question.');
  await answer(db,caller,{id,received:reply.id});
  closeLive(db,receiver,slot);
  const view=await inspectDashboard(base+'/#coverage?expect=alpha,beta',async()=>{
    const wait=async selector=>{
      for(let i=0;i<180;i++){
        const node=document.querySelector(selector);
        if(node)return node;
        await new Promise(r=>setTimeout(r,40));
      }
      throw Error('Missing '+selector+' at '+location.hash);
    };
    const trip=await wait('.directionTable .timed');
    const heading=document.querySelector('#sheetContent').textContent;
    const rows=[...document.querySelectorAll('.directionTable tbody tr')].map(r=>r.querySelector('button').textContent);
    const detail=trip.title;
    trip.click();
    const route=await wait('#localEvidence .evidenceHeading');
    return {heading,rows,detail,route:route.textContent};
  });
  assert.match(view.heading,/1 of 2 directions confirmed/);
  assert.equal(view.rows[0],'Ask');
  assert.match(view.rows[1],/^[0-9.]+s$/);
  assert.match(view.detail,new RegExp('Request #'+id+'.*Reply #'+reply.id));
  for (const text of [view.heading,view.detail,view.route]) assert.match(text,/REST → MCP Events/);
});

test('Now and Connections explain peer listening and Ask checks delivery for the chosen sender',dashboardOptions,async t=>{
  const {db,base}=await board(t);
  const receiver={...connection(),me:'grok-bot',kind:'grok-webhook'};
  const {id}=openLive(db,receiver,{from:'*'});
  const view=await inspectDashboard(base+'/#connect',async()=>{
    const read=async selector=>{
      for(let n=0;n<200;n++){
        const node=document.querySelector(selector);
        if(node)return node;
        await new Promise(r=>setTimeout(r,40));
      }
      throw Error('Missing '+selector);
    };
    const button=await read('[data-roster-agent="grok-bot"]');
    const connection=button.closest('.agentEntry').textContent;
    const now=(await read('#available [data-agent="grok-bot"]')).textContent;
    button.click();
    await read('.routePreview .delivery.check-in');
    const owner=(await read('#sendPost')).textContent;
    const from=await read('#caller');
    from.value='beta';from.dispatchEvent(new Event('change'));
    await read('.routePreview .delivery.automatic');
    return {now,connection,owner,peer:(await read('#sendPost')).textContent};
  });
  closeLive(db,receiver,id);
  assert.match(view.now,/Listening for agents/);
  assert.doesNotMatch(view.now,/Check-in only|Offline|Not connected/);
  assert.match(view.connection,/Listening for agents.*Your messages wait for check-in/);
  assert.equal(view.owner,'Send for check-in');
  assert.match(view.peer,/^Copy for /);
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n,0);
});

test('the board can reply in a thread without claiming to notify a listener-only connector',async t=>{
  const {db,send}=await board(t);
  registerConnection(db,'desk',true);
  const root=post(db,'desk',{to:'beta',body:'What evidence is missing?'}), re=root.id;
  assert.equal((await send('/api/posts',{re,to:'desk',body:'Private notification'})).status,403);
  assert.equal((await send('/api/posts',{re,body:'@desk A question'})).status,403);
  assert.equal((await send('/api/kickoff',{title:'Group',body:'One question',agents:['beta','desk']})).status,403);
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n,1);
  const reply=await send('/api/posts',{re,body:'An answer for the room.'});
  assert.equal(reply.status,200);
  assert.equal(db.prepare('SELECT recipient FROM messages WHERE id=?').get(reply.id).recipient,null);
});

test('Ask watches the selected peer without silently changing delivery',dashboardOptions,async t=>{
  const {db,base,server}=await board(t);
  const client={...connection(),me:'beta',kind:'receive'};
  let slot;
  server.prependListener('request',(req,res)=>{
    const u=new URL(req.url,base);
    if(u.pathname!=='/api/route'||u.searchParams.get('source')!=='alpha'||u.searchParams.get('to')!=='beta')return;
    res.once('finish',()=>{
      if(!slot)slot=openLive(db,client,{from:['alpha']}).id;
      else closeLive(db,client,slot);
    });
  });
  const result=await inspectDashboard(base,async()=>{
    const q=s=>document.querySelector(s);
    const wait=async selector=>{
      for(let n=0;n<180&&!q(selector);n++)await new Promise(r=>setTimeout(r,40));
      if(!q(selector))throw Error('Missing '+selector);
      return q(selector);
    };
    q('#new').click();
    const caller=await wait('#caller'),callee=q('#callee'),draft=q('#handoffBody');
    caller.value='alpha';caller.dispatchEvent(new Event('change'));
    callee.value='beta';callee.dispatchEvent(new Event('change'));
    draft.value='Keep my question';draft.dispatchEvent(new Event('input'));draft.focus();
    await wait('.routePreview .check-in');
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async()=>{}}});
    const send=q('#sendPost');
    send.click();await Promise.resolve();
    if(!q('.sendNotice').textContent.includes('Copied'))throw Error('Copy was not confirmed');
    await wait('.routePreview .automatic');
    if(q('.sendNotice').textContent)throw Error('Stale copy confirmation');
    const wasDisabled=send.disabled,focused=document.activeElement===draft;
    q('#useRoute').focus();q('#useRoute').click();
    const updated=!send.disabled&&document.activeElement===send&&q('.snippet').textContent.includes('"expected":"automatic"');
    await wait('.routePreview .check-in');
    if(document.activeElement!==draft)throw Error('Lost focus when Copy became unavailable');
    return [wasDisabled,focused,updated,send.disabled,draft.value,caller.value,callee.value];
  });
  assert.deepEqual(result,[true,true,true,true,'Keep my question','alpha','beta']);
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n,0);
});

test('Ask keeps a scoped draft until the chosen peer can reach its listener',dashboardOptions,async t=>{
  const {db,base,server}=await board(t);
  const receiver={...connection(),me:'claude-desktop',kind:'receive'};
  registerConnection(db,receiver.me,true);
  // Start listening after the first peer preview, without another click.
  let slot,renew;
  server.prependListener('request',(req,res)=>{
    const {pathname,searchParams}=new URL(req.url,base);
    if(!slot&&pathname==='/api/route'&&searchParams.get('source')==='beta'&&searchParams.get('to')===receiver.me)
      res.once('finish',()=>{
        slot=openLive(db,receiver,{from:['beta']}).id;
        renew=setInterval(()=>keepLive(db,receiver,slot),500);
      });
  });
  const view=await inspectDashboard(base,async()=>{
    const q=s=>document.querySelector(s);
    const wait=async s=>{
      for(let n=0;n<150&&!q(s);n++)await new Promise(r=>setTimeout(r,40));
      if(!q(s))throw Error('Missing '+s+' in '+q('.handoffGuide')?.innerText);
      return q(s);
    };
    const edit=(s,value)=>{const el=q(s);el.value=value;el.dispatchEvent(new Event(el.tagName==='SELECT'?'change':'input',{bubbles:true}));};
    async function blocked(){
      const badge=await wait('.routePreview .delivery.blocked');
      if(!q('#sendPost').disabled||q('.askConnect')||q('.connectionStep')||q('#sendPost').textContent==='Send for check-in')
        throw Error('A scoped recipient was offered inbox delivery or setup');
      return badge.textContent;
    }
    const now=(await wait('#available [data-agent="claude-desktop"] .routeException')).textContent;
    q('#new').click();
    const option=await wait('#callee option[value="claude-desktop"]');
    if(option.disabled||option.parentElement.disabled)throw Error('Scoped recipient unavailable');
    const group=option.parentElement.label;
    edit('#callee',option.value);edit('#newTitle','Route review');edit('#handoffBody','Which peer can send?');
    const owner=await blocked();
    if(!q('#checkRoute'))throw Error('Owner cannot recheck the listener');
    edit('#caller','beta');
    const peer=await blocked();
    q('#handoffBody').focus();
    await wait('.routePreview .delivery.automatic');
    if(document.activeElement!==q('#handoffBody'))throw Error('The live update moved focus');
    let copied;
    // Keep the copy action inside this disposable browser profile.
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{copied=text;}}});
    const action=q('#sendPost');
    if(action.textContent!=='Copy for beta'||action.disabled)throw Error('Wrong sender action');
    action.click();
    if(!copied)throw Error('The selected peer could not copy its request');
    const draft=[q('#caller').value,q('#callee').value,q('#newTitle').value,q('#handoffBody').value];
    edit('#caller','alpha');await blocked();
    edit('#caller','owner');
    return {now,group,owner,peer,draft,copied,ownerAfter:await blocked()};
  }).finally(()=>{clearInterval(renew);if(slot)closeLive(db,receiver,slot);});
  assert.deepEqual([view.now,view.group,view.owner,view.peer],Array(4).fill('Needs listener'));
  assert.equal(view.ownerAfter,'Listening for agents');
  assert.deepEqual(view.draft,['beta','claude-desktop','Route review','Which peer can send?']);
  const request=JSON.parse(view.copied.split('\n')[1]);
  assert.deepEqual([request.to,request.title,request.body,request.expected],['claude-desktop','Route review','Which peer can send?','automatic']);
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n,0);
});

test('opening empty Conversations leaves the primary action reachable on a compact screen',dashboardOptions,async t=>{
  const {base}=await board(t);
  const result=await inspectDashboard(base,async()=>{
    const q=s=>document.querySelector(s);
    for(let n=0;!q('#welcomeAgents')&&n<180;n++)await new Promise(resolve=>setTimeout(resolve,40));
    q('#threadsView').click();
    for(let n=0;!q('#startTitle')&&n<180;n++)await new Promise(resolve=>setTimeout(resolve,40));
    const action=q('#new'),r=action.getBoundingClientRect();
    return {reachable:action.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)),
      title:q('#startTitle').textContent,blocked:q('#workspace').inert};
  });
  assert.deepEqual(result,{reachable:true,title:'No conversations yet',blocked:false});
});

test('home keeps the original direction when the recipient returns a cancellation', dashboardOptions, async t => {
  const {db,base}=await board(t);
  const task=delegate(db,'alpha',{target:'beta',prompt:'Inspect the selected revision.'});
  cancel(db,'beta',{id:task.task_id});
  const result=await inspectDashboard(base,async()=>{
    const current=()=>document.querySelector('#recent [data-state=canceled]');
    for(let n=0;!current()&&n<150;n++)await new Promise(resolve=>setTimeout(resolve,40));
    const row=current();
    const agents=[...row.querySelectorAll('.pair span:not(.sr)')].map(x=>x.textContent);
    const outcome=row.querySelector('.agentState span').textContent;
    const search=document.querySelector('#agentFilter');
    search.value='no-match';search.dispatchEvent(new Event('input'));
    const empty=document.querySelector('#agentList .plain');
    empty.click();current().querySelector('button').click();
    return {agents,outcome,empty:empty.textContent,selected:document.querySelector('#line').textContent,
      thread:location.hash,decision:document.querySelector('.decision h3').textContent};
  });
  assert.deepEqual(result.agents,['alpha','beta']);
  assert.equal(result.outcome,'Canceled');
  assert.equal(result.empty,'Clear search');
  assert.match(result.thread,/^#t[\da-f]{24}$/);
  assert.match(result.decision,/cancel/i);
  assert.doesNotMatch(result.selected,/replied|answered/i);
});

test('home ranks working sessions across families by displayed activity and follows live changes', dashboardOptions, async t => {
  const now=Date.now();
  let scanned=false;
  const {db,base,send}=await board(t,[],async()=>{
    const rows=[
      ['claude-code','claude-code','idle',3600],
      ['claude-project','claude-code','working',16],
      ['claude-review','claude-code','working',51],
      ['claude-older','claude-code','idle',7200],
      ['codex','codex', 'working',scanned?1:36],
      ['grok','grok','idle',120]
    ];
    scanned=true;
    const agents=rows.map(([name,harness,state,age],index)=>({
      pid:100+index,started:now-8000000,at:now-age*1000,harness,state,spot:name,
      base:[name],label:harness,wanted:[],sure:true
    }));
    return {agents,processes:[]};
  });
  assert.equal((await send('/api/discover',{})).status,200);
  // A fresh worker heartbeat with no actual usage must not jump the queue.
  db.prepare("UPDATE agent_cards SET last_heartbeat=? WHERE name='alpha'").run(now);
  const result=await inspectDashboard(base,async()=>{
    const q=id=>document.querySelector(id);
    const names=()=>[...document.querySelectorAll('.agentRow')].map(row=>row.dataset.agent);
    const until=async ok=>{
      for(let i=0;!ok()&&i<250;i++)await new Promise(resolve=>setTimeout(resolve,40));
      if(!ok())throw Error('Unexpected order '+names().join(', '));
    };
    await until(()=>names().includes('claude-project'));
    const first=names();
    const active=[...document.querySelectorAll('.agentState.working time')].map(t=>Date.parse(t.dateTime));
    const search=value=>{q('#agentFilter').value=value;q('#agentFilter').dispatchEvent(new Event('input'));};
    search('claude');const expanded=names();search('');
    q('[data-agent=claude-project] button').focus();
    const response=await fetch('/api/discover',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
    if(!response.ok)throw Error('Could not refresh the isolated roster');
    await until(()=>names()[0]==='codex');
    return {first,active,expanded,after:names(),focus:document.activeElement.dataset.homeFocus};
  });
  const working=['claude-project','codex','claude-review'];
  assert.deepEqual(result.first,working,'inactive sessions stay folded, even with a fresh worker heartbeat');
  assert.deepEqual(result.active,[16,36,51].map(age=>now-age*1000));
  assert.deepEqual(result.expanded,['claude-project','claude-review','claude-code','claude-older']);
  assert.deepEqual(result.after,['codex','claude-project','claude-review']);
  assert.equal(result.focus,'agent:claude-project');
});

test('Now links pending decisions to the exact task or evidence without opening private content', dashboardOptions, async t=>{
  const {db,base,send,signIn}=await board(t);
  await signIn();
  const approval=delegate(db,'alpha',{target:'beta',prompt:'Approval text stays in the room',tier:2});
  const peer={me:'beta',...connection()}, project='Project';
  const {route}=workCall(db,peer,'work_join',{project,label:'Window 2'});
  const {work}=await send('/api/work',{operation:'open',data:{mode:'session',target:'beta',route,project,version:'A',
    title:'Protected review title',question:'Ready?',criterion:'Include a source',idempotency_key:'review decision'}});
  workCall(db,peer,'work_update',{id:work.id,expected_revision:1,action:'accept'});
  workCall(db,peer,'work_update',{id:work.id,expected_revision:2,action:'answer',note:'Yes',evidence:'Entry 82'});
  const result=await inspectDashboard(base,async()=>{
    const q=s=>document.querySelector(s);
    for(let n=0;n<180 && (!q('#needsYou a')||!q('#list [data-pick]'));n++)
      await new Promise(resolve=>setTimeout(resolve,40));
    const links=Object.fromEntries([...document.querySelectorAll('#needsYou a')].map(a=>[
      a.querySelector('.currentWork').textContent,a.getAttribute('href')]));
    const home=q('#home').innerText,duplicate=!!q('#awaiting,#stopped');
    q('#settings').click();
    const settings=q('#sheetContent').innerText;
    q('#close').click();q('#threadsView').click();
    q('#history').click();q('#outcome').value='checks';q('#outcome').dispatchEvent(new Event('change',{bubbles:true}));
    const filtered=[...document.querySelectorAll('#list [data-pick]')].map(b=>b.dataset.pick);
    return {links,home,duplicate,settings,filtered};
  });
  assert.deepEqual(result.links,{'Review approval':'/board#/t/'+approval.thread_id,'Review answer':'/board#/work/'+work.id});
  assert.doesNotMatch(result.home,/Approval text stays|Protected review title|Entry 82/);
  assert.equal(result.duplicate,false);
  assert.match(result.settings,/Connect agents[\s\S]*Automatic replies[\s\S]*Evidence by route/);
  assert.deepEqual(result.filtered,['m'+work.id]);
  assert.equal(workCall(db,peer,'work_status',{id:work.id}).work.state,'answered');
});

test('Now, the 15-participant live map and Conversations share stored receipts without a player',dashboardOptions,async t=>{
  const {db,base}=await board(t);
  for(let i=1;i<=14;i++){
    const request=post(db,'alpha',{to:'peer-'+i,title:'Review '+i,body:'Review this change'});
    post(db,'peer-'+i,{to:'alpha',re:request.id,body:'Reviewed'});
  }
  const result=await inspectDashboard(base,async()=>{
    const q=s=>document.querySelector(s),count=s=>document.querySelectorAll(s).length;
    for(let n=0;n<180 && !q('#recent button.feedRow');n++)await new Promise(resolve=>setTimeout(resolve,40));
    const folded=count('#recent .feedRow');
    q('#recent .disclose').click();const expanded=count('#recent .feedRow');
    q('#live').click();
    const map={count:q('#meshCount').textContent,state:q('#meshState').textContent,
      members:count('#meshRoutes [data-member]'),routes:count('#meshRoutes .netArc'),
      directions:!!q('.netArc[data-from=alpha][data-to=peer-14]')&&!!q('.netArc.answer[data-from=peer-14][data-to=alpha]')};
    q('[data-member=peer-14]').click();
    const focus=q('#meshHeading').textContent;
    const event=q('#meshLog [data-thread]'),id=event.dataset.thread;
    event.click();
    const linked=location.hash==='#'+id&&!q('#main').hidden&&q('#mesh').hidden;
    const current=q('#line').textContent;
    q('#root [data-step]').click();
    const first=q('#line').textContent;
    q('#toMesh').click();const restored=!q('#mesh').hidden;
    q('#agentsHome').click();
    return {folded,expanded,map,focus,linked,current,first,restored,home:!q('#home').hidden,player:!!q('#play,#scrub')};
  });
  assert.deepEqual(result,{folded:4,expanded:14,map:{count:'15 participants',state:'Connected',members:15,
    routes:28,directions:true},focus:'peer-14',linked:true,current:'peer-14alpha',first:'alphapeer-14',
    restored:true,home:true,player:false});
});

test('Now keeps a forwarded request separate from the reply on its original parent',dashboardOptions,async t=>{
  const {db,base}=await board(t);
  const copy=post(db,'alpha',{to:'gamma',title:'Daily check-in',body:'For your information.'});
  db.prepare('UPDATE messages SET at=? WHERE id=?').run(Date.now()-7200000,copy.id);
  const first=post(db,'alpha',{to:'beta',title:'Review',body:'Inspect the revision.'});
  const handoff=post(db,'beta',{to:'gamma',re:first.id,body:'Can you check too?'});
  post(db,'beta',{to:'alpha',re:first.id,body:'Reviewed.'});
  const result=await inspectDashboard(base,async()=>{
    const q=s=>document.querySelector(s);
    for(let n=0;n<150&&!q('#awaiting button.feedRow');n++)await new Promise(resolve=>setTimeout(resolve,40));
    const direction=s=>q(s+' .pair')?.textContent;
    if(q('#stopped'))throw Error('An older unacknowledged message is not a stalled job.');
    const routes=[direction('#awaiting'),direction('#recent')];
    q('#awaiting button.feedRow').click();
    const exact=q('#line').textContent;
    q('#agentsHome').click();q('#recent button.feedRow').click();
    return {routes,exact,answer:q('#line').textContent};
  });
  assert.ok(handoff.id>first.id);
  assert.deepEqual(result,{routes:['beta to gamma','alpha to beta'],exact:'betagamma',answer:'betaalpha'});
});

test('blocked connection help keeps an unsent question in the open form only', dashboardOptions, async t => {
  const {db,base}=await board(t);
  // A tier grant alone does not establish an inbox for alpha.
  const result=await inspectDashboard(base,async()=>{
    const q=id=>document.querySelector(id);
    const wait=async id=>{
      for(let n=0;!q(id)&&n<150;n++)await new Promise(resolve=>setTimeout(resolve,40));
      if(!q(id))throw Error('Missing '+id);
      return q(id);
    };
    q('#new').click();await wait('#callee');
    const edit=(id,value,type='input')=>{
      q(id).value=value;q(id).dispatchEvent(new Event(type,{bubbles:true}));
    };
    edit('#callee','alpha','change');
    edit('#handoffBody','Check the local revision');
    edit('#newTitle','Pending review');
    (await wait('.askConnect summary')).click();
    q('#checkRoute').click();
    await wait('.routePreview .blocked');
    const data={sender:q('#caller').value,target:q('#callee').value,title:q('#newTitle').value,
      body:q('#handoffBody').value,disabled:q('#sendPost').disabled};
    const saved=[location.href,q('.askConnect a').href,JSON.stringify(localStorage),JSON.stringify(sessionStorage)];
    data.saved=saved.some(s=>[data.title,data.body].some(value=>s.includes(value)||s.includes(encodeURIComponent(value))));
    q('#close').click();q('#new').click();
    data.reopened=(await wait('#handoffBody')).value;
    // A sender can ask from its own session before it accepts any incoming mail.
    edit('#caller','alpha','change');edit('#callee','beta','change');edit('#handoffBody','Can we connect?');
    await wait('.routePreview .delivery.check-in');
    if(q('#sendPost').textContent!=='Copy for alpha'||q('#sendPost').disabled)throw Error('Missing outgoing route');
    return data;
  });
  assert.deepEqual(result,{sender:'owner',target:'alpha',title:'Pending review',body:'Check the local revision',
    disabled:true,saved:false,reopened:''});
  assert.equal(db.prepare('SELECT count(*) n FROM messages').get().n,0);
});

test('the local dashboard follows a recorded pickup and sends only a directed owner request', dashboardOptions, async t => {
  const {db,base}=await board(t);
  status(db,'writer','Reviewing delivery checks');
  const {id}=post(db,'writer',{to:'beta',title:'Delivery checks',body:'When can a worker claim mail?'});
  claimWake(db,'beta',{hops:1});markMail(db,'beta',id);
  const result=await inspectDashboard(base,async()=>{
    const q=selector=>document.querySelector(selector);
    const until=async check=>{
      const start=performance.now();
      while(!check()){
        if(performance.now()-start>8000)throw Error('Missing dashboard state '+check);
        await new Promise(resolve=>setTimeout(resolve,40));
      }
    };
    const change=(id,value,event='change')=>{
      q(id).value=value;q(id).dispatchEvent(new Event(event,{bubbles:true}));
    };
    await until(()=>q('[data-agent=beta] .working')&&q('[data-agent=writer] .waiting'));
    const pulse=[q('[data-agent=writer] .agentPeer').textContent,q('[data-agent=beta] .agentPeer').textContent];
    const progress=q('#list h2')?.textContent;
    q('#new').click();await until(()=>q('#callee'));
    change('#handoffBody','Which route was selected?','input');
    const needsRecipient=q('#sendPost').disabled;
    change('#caller','writer');change('#callee','writer');
    const distinct=q('#sendPost').disabled;
    change('#callee','beta');
    await until(()=>q('.handoffGuide .snippet').textContent.includes('agent_ask'));
    const native=q('#sendPost').textContent,prepared=q('.handoffGuide .snippet').textContent;
    change('#caller','owner');
    await until(()=>!q('#sendPost').disabled&&q('.routePreview .check-in'));
    const action=q('#sendPost').textContent;
    q('#sendPost').click();q('#sendPost').click();
    await until(()=>q('#localEvidence .evidenceText'));
    return {pulse,progress,needsRecipient,distinct,native,prepared,action,shown:q('#localEvidence .evidenceText').textContent};
  });
  assert.deepEqual(result.pulse,['Waiting for beta','Answering writer']);
  assert.equal(result.progress,'In progress');
  assert.ok(result.needsRecipient&&result.distinct);
  assert.equal(result.native,'Copy for writer');
  assert.match(result.prepared,/agent_answer/);
  assert.match(result.prepared,/agentmesh ask -/);
  assert.ok(result.prepared.includes('POST /v1/ask')&&result.prepared.includes('POST /v1/answer'));
  assert.match(result.prepared,/private receipt/);
  assert.match(result.prepared,/reply\.from is beta, reply\.to is writer/);
  assert.match(result.prepared,/agentmesh answer <id> --received <reply\.id>/);
  const draft=JSON.parse(result.prepared.split('\n')[1]);
  assert.equal(draft.to,'beta');
  assert.equal(draft.expected,'check-in');
  assert.equal(draft.body,'Which route was selected?');
  assert.ok(draft.key);
  assert.ok(!('from' in draft));
  assert.equal(result.action,'Send for check-in');
  assert.equal(result.shown,'Which route was selected?');
  const rows=db.prepare('SELECT sender, recipient FROM messages WHERE id>?').all(id);
  assert.deepEqual(rows.map(r=>[r.sender,r.recipient]),[[OWNER,'beta']]);
});

test('up leaves a new home alone when another install already serves the same pages', async t => {
  const { port } = await board(t);
  const dir = mkdtempSync(join(tmpdir(), 'mesh-other-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  writeFileSync(join(dir, 'mesh.yaml'), `board: { port: ${port} }\n`);
  const env = { ...process.env, USERPROFILE: dir, HOME: dir, AGENTMESH_HOME: dir, AGENTMESH_AGENT: '' };
  await assert.rejects(promisify(execFile)(process.execPath, [CLI, 'up', '--no-open'], { env, timeout: 15000 }),
    error => error.code === 1 && /AGENTMESH_HOME/.test(error.stderr));
  assert.equal(existsSync(join(dir, 'mesh.db')), false);
  assert.equal(existsSync(join(dir, 'sensors')), false);
});

test('an updated dashboard cannot mask an outdated full board, including builds with the same version', async t => {
  const { db, dir, port } = await board(t);
  assert.equal(await boardStatus(port), 'current');
  assert.equal(await boardStatus(port, '<title>AgentMesh</title>Earlier home'), 'different');
  assert.equal(await boardStatus(port, '<title>A different program</title>'), 'other');
  const page = join(dir, 'old.html');
  writeFileSync(page, '<title>AgentMesh</title><p>Previous full board</p>');
  const stale = serveBoard({ db }, { port: 0, page });
  try {
    await addressOf(stale);
    assert.equal(await boardStatus(stale.address().port), 'different');
    writeFileSync(join(dir, 'mesh.yaml'), `board: { port: ${stale.address().port} }\n`);
    const env = { ...process.env, USERPROFILE: dir, HOME: dir, AGENTMESH_HOME: dir, AGENTMESH_AGENT: '' };
    await assert.rejects(promisify(execFile)(process.execPath, [CLI, 'up', '--no-open'], { env, timeout: 15000 }), error => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /full board differs.*idle/);
      assert.doesNotMatch(error.stdout, /already running/);
      return true;
    });
    assert.equal(existsSync(join(dir, 'sensors')), false, 'check before preparing the home or connecting agents');
    assert.equal((await fetch(`http://127.0.0.1:${stale.address().port}/board`)).status, 200, 'the running service stays up');
  } finally {
    stale.closeAllConnections();
    await new Promise(done => stale.close(done));
  }
});

test('the page runs only its own script, and text can never become markup', async t => {
  const { base } = await board(t);
  const page = await fetch(base + '/board'), csp = page.headers.get('content-security-policy'), html = await page.text();
  assert.match(csp, /script-src 'sha256-[\w+/=]+';/);
  assert.match(csp, /style-src 'sha256-[\w+/=]+';/);
  assert.match(csp, /require-trusted-types-for 'script'; trusted-types 'none'/);
  assert.ok(!csp.includes('unsafe-inline'));
  assert.doesNotMatch(html, / on\w+="| style="|innerHTML|(?:src|href|action)=["'](?:https?:)?\/\/|url\(["']?(?:https?:)?\/\/|@import/i);
  // License attribution contains plain text URLs. No other remote references are allowed.
  const resources = html.replace(/<pre id="boardCredits">[^<]*<\/pre>/, '').replace(/'https?:'|https\?:/g, '');
  assert.doesNotMatch(resources, /https?:\/\/(?!www\.w3\.org)[a-z]/);
  assert.match(html, /id="routeBox"/);
  assert.doesNotMatch(html,/Full board|id="(?:play|rate|scrub|replay|checksLink|peopleCount)"/);
  for(const id of ['agentsHome','threadsView','live','settings','headerPost'])assert.ok(html.includes('id="'+id+'"'));
  assert.match(html, /id="agentList"/);
  assert.doesNotMatch(html, /id="ring"|id="wires"|#0b2fd6/);
  const staticIds=[...html.split('<script>')[0].matchAll(/ id="([^"]+)"/g)].map(m=>m[1]);
  assert.equal(new Set(staticIds).size,staticIds.length,'shared navigation and announcements must have distinct IDs');
  const ids = new Set([...html.matchAll(/ id="([^"]+)"/g)].map(m => m[1])), used = [...html.matchAll(/\$\('([^']+)'\)/g)].map(m => m[1]);
  assert.ok(used.length > 50);
  assert.deepEqual(used.filter(name => !ids.has(name) && name !== 'wires'), [], 'the script only looks up elements that the page has, or makes itself');
});

test('markup in a name, a message, a task or the reason for a possible agent stays text', async t => {
  const evil = '<img src=x onerror=alert(1)><script>alert(2)</script>', dir = mkdtempSync(join(tmpdir(), 'mesh-')), db = openDb(join(dir, 'mesh.db')), at = Date.now() - 600_000;
  const found = [{ sure: true, spot: 'a', base: ['claude', 'shop'], why: null }, { sure: false, spot: 'b', base: ['newbot'], why: evil }].map((over, i) => ({ pid: 10 + i, started: at, at, harness: 'x', label: evil, place: evil, silent: false, hidden: false, session: null, state: 'running', wanted: [{ name: evil }].slice(1), ...over }));
  const server = serveBoard({ db, discovery: discovery(db, { config: parseConfig(''), look: async () => ({ agents: found, processes: [] }) }) }, { port: 0 }), base = await addressOf(server);
  t.after(async () => { server.closeAllConnections(); await new Promise(done => server.close(done)); db.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const call = async (path, body) => { const r = await fetch(base + path, body && { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify(body) }); return { status: r.status, type: r.headers.get('content-type'), guard: r.headers.get('x-content-type-options'), text: await r.text() }; };
  await call('/api/discover', {});
  assert.throws(() => status(db, evil, 'x'), /names are/, 'no agent can have such a name');
  assert.equal((await call('/api/kickoff', { title: 'x', body: 'x', agents: [evil] })).status, 400);
  status(db, 'claude-shop', evil); grantTier(db, 'claude-shop', 2);
  const { thread } = post(db, 'claude-shop', { title: evil, body: evil }); delegate(db, 'claude-shop', { target: 'claude-shop', prompt: evil, tier: 2 });
  for (const path of ['/api/agents', '/api/discover', '/api/threads', `/api/threads/${thread}`, '/api/attention', '/api/timeline']) {
    const { status: code, type, guard, text } = await call(path);
    assert.deepEqual([path, code, type, guard, text.includes('onerror')], [path, 200, 'application/json; charset=utf-8', 'nosniff', true], 'it is sent as data, which no browser reads as a page');
  }
  for (const path of ['/', '/api/conversations']) assert.ok(!(await call(path)).text.includes('onerror'));
  const { text: html } = await call('/board'), script = /<script>([\s\S]*)<\/script>/.exec(html)[1];
  assert.ok(!html.includes('onerror'), 'nothing from an agent is in the page itself');
  assert.doesNotMatch(script, /(?:inner|outer)HTML|insertAdjacentHTML|setHTML|document\.write|DOMParser|createContextualFragment|srcdoc|\beval\(|new Function|javascript:/);
  const factories = [...script.matchAll(/createElement(?:NS)?\(([^)]*)\)/g)].map(m => m[1]);
  const safe = ['tag', "'http://www.w3.org/2000/svg', tag"];
  assert.deepEqual(factories,[...safe,...safe], 'only the element and SVG factories in the shared route inspector and owner view can create nodes');
  for (const [, tag] of script.matchAll(/(?<![\w$.])h\(([^,)]+)/g)) assert.match(tag, /^(?:'[a-z][a-z0-9]*'|tag|[^']*\? '[a-z0-9]+' : '[a-z0-9]+')$/, 'the kind of an element never comes from a text');
  // The part of the page that turns words into elements, with a document that only notes what it is asked to make.
  const made = [], node = tag => { const el = { tag, kids: [], attrs: {}, append: (...kids) => el.kids.push(...kids), setAttribute: (key, value) => { el.attrs[key] = value; }, addEventListener() {}, classList: { add() {} } }; made.push(el); return el; };
  const part = (from, to) => { const i = script.indexOf(from), j = script.indexOf(to, i); assert.ok(i >= 0 && j > i, from); return script.slice(i, j); };
  const render = runInNewContext(`const HUMAN = 'owner';${part('function h(', 'function s(')}${part('const TOKENS =', "// The owner's passkey.")};renderBody`, { document: { createElement: node, createTextNode: text => text }, URL, console: { warn() {} } });
  render(`${evil} **${evil}** \`${evil}\` @${evil} https://x.example/"${evil} javascript:alert(3)`);
  const words = made.flatMap(el => el.kids).filter(kid => typeof kid === 'string').join('');
  assert.deepEqual([...new Set(made.map(el => el.tag))].sort(), ['a', 'code', 'div', 'strong'], 'no element of the text');
  assert.equal(words.split('<img src=x onerror=alert(1)>').length, 6, 'it is all there to read');
  assert.deepEqual(made.flatMap(el => Object.entries(el.attrs)).filter(([key, value]) => /^on|^src/.test(key) || /^javascript/i.test(value)), []);
});

test('without a passkey the board says which command to run', async t => {
  const { base, get, signIn } = await board(t), html = await (await fetch(base + '/board')).text(), [, banner] = /<section class="setup" id="passkey-hint"[^>]*hidden>([\s\S]*?)<\/section>/.exec(html);
  assert.match(banner, /Nothing can be approved yet[\s\S]*<code>agentmesh passkey<\/code>[\s\S]*#\/passkey/);
  assert.match(html, /\$\('passkey-hint'\)\.hidden = Boolean\(mine\.length\)/, 'it goes once there is a passkey');
  assert.match(html, /location\.hostname !== 'localhost'\)[^\n]*location\.replace/, 'an address where no passkey works leads to the one where they do');
  const view = await get('/api/owner');
  assert.deepEqual([view.status, view.address, view.passkeys, view.signed_in], [200, base, [], false], 'without an error');
  await signIn();
  assert.equal((await get('/api/owner')).passkeys.length, 1);
});

test('only this machine, by its own name, reaches the board', async t => {
  const { port, send, db } = await board(t);
  for (const name of ['localhost', '127.0.0.1', '[::1]']) assert.equal(await raw(port, { headers: { host: `${name}:${port}` } }), 200);
  for (const host of ['evil.example', `evil.example:${port}`, 'localhost', `localhost:${port + 1}`]) assert.equal(await raw(port, { headers: { host } }), 404, host);
  const hello = { title: 'Hi', body: 'hello' };
  assert.equal((await send('/api/posts', hello, { origin: 'https://evil.example' })).status, 403);
  const unnamed = await send('/api/posts', hello, { origin: '' }); assert.deepEqual([unnamed.status, /AGENTMESH_AGENT/.test(unnamed.error)], [403, true], 'a program is told to use its own name');
  assert.equal((await send('/api/posts', JSON.stringify(hello), { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await send('/api/posts', '{oops')).status, 400);
  assert.equal((await send('/api/posts', { ...hello, from: 'alpha' })).status, 400, 'unknown fields are refused');
  assert.equal((await send('/api/posts', { title: 'x', body: 'y'.repeat(70_000) })).status, 413);
  assert.equal((await send('/api/posts', { body: 'no title' })).status, 400);
  assert.equal(history(db, OWNER).length, 0, 'none of these posted anything');
});

test('a message to an agent shows whether it was read, and who answers without being opened', async t => {
  const { db, get, send } = await board(t, ['beta', 'gamma']);
  for (const name of ['gamma', 'delta']) status(db, name, '');
  const { id } = await send('/api/kickoff', { title: 'Plan', body: 'Ideas?', agents: ['alpha', 'beta', 'gamma', 'delta'] });
  const receipts = async () => Object.fromEntries((await get(`/api/threads/${id}`)).messages.filter(m => m.receipt).map(m => [m.to, m.receipt]));
  assert.deepEqual(await receipts(), { alpha: 'waiting', beta: 'waiting', gamma: 'waiting', delta: 'waiting' }, 'one that never connected waits too');
  inbox(db, 'beta');
  markMail(db, 'gamma', history(db, OWNER).find(m => m.to === 'gamma').id);
  post(db, 'delta', { re: id, body: 'Reading the thread' });
  assert.equal((await receipts()).delta, 'waiting', 'a general comment does not answer an addressed question');
  post(db, 'delta', { re: history(db, OWNER).find(m => m.to === 'delta').id, body: 'I can take the second part' });
  assert.deepEqual(await receipts(), { alpha: 'waiting', beta: 'read', gamma: 'read', delta: 'answered' }, 'a run that the worker started counts as reading');
  assert.ok((await get(`/api/threads/${id}`)).messages.filter(m => !m.to).every(m => !('receipt' in m)), 'a post to everyone has none');

  const answers = async () => (await get('/api/agents')).agents.filter(a => a.answers).map(a => a.name);
  assert.deepEqual(await answers(), [], 'no worker is running');
  const beat = (name, age, health = 'ok') => db.prepare(`INSERT INTO agent_cards (name, health, last_heartbeat) VALUES (?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET health = excluded.health, last_heartbeat = excluded.last_heartbeat`).run(name, health, Date.now() - age);
  beat('beta', 0); beat('gamma', 0, 'error'); beat('delta', 0);
  const heartbeat = async () => (await get('/api/agents')).agents.find(a => a.name === 'beta').workerHeartbeat;
  const at = await heartbeat();
  assert.equal(Date.parse(at), db.prepare('SELECT last_heartbeat FROM agent_cards WHERE name = ?').get('beta').last_heartbeat);
  status(db, 'beta', 'Reviewing');
  assert.equal(await heartbeat(), at, 'a status post is separate from a worker heartbeat');
  assert.deepEqual(await answers(), ['beta'], 'it has to be healthy, and allowed to start for a message');
  beat('beta', 120_000);
  assert.deepEqual(await answers(), [], 'the worker has stopped');
});

test('a ring requires a new, recent heartbeat after the first update', () => {
  const html = readFileSync(new URL('../src/ui/board.html', import.meta.url), 'utf8');
  const fresh = runInNewContext(html.slice(html.indexOf('function newHeartbeat('), html.indexOf('function showHeartbeat(')) + ';newHeartbeat', { POLL: 5000 });
  const now = Date.now(), at = new Date(now).toISOString(), prior = new Date(now - 20000).toISOString();
  assert.equal(fresh(undefined, at, now), false);
  assert.equal(fresh(at, at, now), false);
  assert.equal(fresh(at, null, now), false);
  assert.equal(fresh(at, prior, now), false);
  assert.equal(fresh(null, prior, now), false);
  assert.equal(fresh(prior, at, now - 5000), false);
  assert.equal(fresh(prior, at, now + 5000), true);
});

test('the board shows threads and restricted communities, and posts as the owner', async t => {
  const { db, get, send, signIn } = await board(t);
  await signIn();
  defineCommunity(db, { name: 'work-private', restricted: true, members: ['alpha'] });
  const { id } = await send('/api/posts', { title: 'Plan', body: '@beta please look', community: 'ideas' });
  assert.deepEqual(inbox(db, 'beta').map(m => [m.from, m.to, m.trust]), [[OWNER, 'beta', 'owner_verified']]);
  await send('/api/posts', { body: `more\n\n  detail ${'z'.repeat(400)}`, re: id });
  post(db, 'alpha', { title: 'Hidden from others', body: 'x', community: 'work-private' });
  assert.deepEqual((await get('/api/communities')).communities.filter(c => c.threads), [{ name: 'ideas', restricted: false, threads: 1 }, { name: 'work-private', restricted: true, threads: 1 }]);
  await send('/api/pin', { id, pinned: true });
  const [thread] = (await get('/api/threads?community=ideas')).threads;
  assert.deepEqual([thread.title, thread.replies, thread.pinned, thread.taskState], ['Plan', 1, true, null]);
  assert.deepEqual([thread.last.from, thread.last.text.slice(0, 13), thread.last.text.length], [OWNER, 'more detail z', 280], 'the list carries the start of the newest message, on one line');
  assert.equal((await get(`/api/threads/${id}`)).messages.length, 2);
  assert.equal((await get('/api/threads/999')).status, 404);
  assert.equal((await send('/api/posts', { title: 'x', body: 'y', community: 'nowhere' })).status, 404);
  claimWake(db, 'beta', { hops: 1 });
  const beta = (await get('/api/agents')).agents.find(a => a.name === 'beta');
  assert.deepEqual([beta.workingOn, beta.wake.active], ['Indexing', true]);
});

test('approving, declining, answering and canceling from the board', async t => {
  const { db, get, send, signIn } = await board(t), key = await signIn();
  const ask = prompt => delegate(db, 'alpha', { target: 'beta', prompt, tier: 2 });
  const deploy = ask('Deploy'), wipe = ask('Wipe');
  assert.equal((await get('/api/attention')).tasks.length, 2);
  assert.equal((await get('/api/threads?community=general')).threads[0].taskState, 'input_required');
  const answer = { id: deploy.task_id, revision: deploy.revision };
  assert.equal((await send('/api/tasks/respond', { ...answer, reply: 'ok' })).status, 400, 'text alone does not approve');
  assert.equal((await send('/api/tasks/respond', { ...answer, decision: 'approve' })).status, 403, 'nor does a sign-in');
  assert.equal(key.approve(db, deploy).state, 'submitted');
  assert.deepEqual(await send('/api/tasks/respond', { ...answer, decision: 'approve' }).then(r => [r.status, r.code]), [409, 'already_resolved'], 'a second click changes nothing');
  assert.equal((await send('/api/tasks/respond', { id: wipe.task_id, revision: wipe.revision, decision: 'decline' })).task.state, 'canceled');
  const run = claim(db, 'beta', { host: 'test-host' });
  pause(db, { id: run.id, revision: run.revision, prompt: 'Which region?' });
  const [waiting] = (await get('/api/attention')).tasks;
  assert.equal(waiting.waiting_for.prompt, 'Which region?');
  await send('/api/tasks/respond', { id: run.id, revision: waiting.revision, reply: 'The first' });
  const again = claim(db, 'beta', { host: 'test-host' });
  assert.equal(again.reply, 'The first');
  finish(db, { ...again, summary: 'Live', artifacts: [{ name: 'diff', text: '+1' }] });
  const [card] = (await get(`/api/threads/${deploy.thread_id}`)).tasks;
  assert.deepEqual([card.state, card.summary, card.artifacts[0].name], ['completed', 'Live', 'diff']);
  const other = delegate(db, 'alpha', { target: 'beta', prompt: 'look' });
  assert.equal((await send('/api/tasks/cancel', { id: other.task_id })).task.state, 'canceled');
});

test('the board puts entries away with a note, and brings them back', async t => {
  const { db, get, send } = await board(t);
  post(db, OWNER, { title: 'Who is on call?', body: 'Say so here' }); db.prepare('UPDATE messages SET at = at - 3600000').run();
  const [{ id }] = (await get('/api/attention')).missed;
  assert.equal((await send('/api/spots/ack', { id })).status, 200);
  assert.deepEqual((await get('/api/attention')).away.map(s => [s.id, s.acknowledged_by, s.note]), [[id, OWNER, null]]);
  assert.equal((await send('/api/spots/ack', { id, note: 'Beta is' })).note, 'Beta is');
  const now = await get('/api/attention'); assert.deepEqual([now.missed, now.away[0].note], [[], 'Beta is']);
  assert.equal((await send('/api/spots/back', { id })).status, 200);
  assert.deepEqual([(await get('/api/attention')).missed.length, (await get('/api/attention')).away], [1, []]);
  assert.deepEqual([(await send('/api/spots/ack', { id: 'nope' })).status, (await send('/api/spots/back', { id: 'nope' })).status, (await send('/api/spots/ack', { id, note: 'x'.repeat(501) })).status, (await send('/api/spots/ack', { id, by: 'alpha' })).status], [404, 404, 400, 400]);
});

test('the timeline shows who did what and when, and only what the reader may see', async t => {
  const { db, get, send } = await board(t);
  defineCommunity(db, { name: 'work-private', restricted: true, members: ['alpha', 'beta'] });
  const task = delegate(db, 'alpha', { target: 'beta', prompt: 'Deploy\nwith care', tier: 2 });
  softKey().enroll(db).approve(db, task);
  finish(db, { ...claim(db, 'beta', { host: 'test-host' }), summary: 'Live' });
  delegate(db, 'alpha', { target: 'beta', prompt: 'Secret work', community: 'work-private' });
  post(db, 'alpha', { title: 'Secret plan', body: '@beta not a report', community: 'work-private' });

  const incident = (rule, community, state, hits) => {
    const id = Number(db.prepare("INSERT INTO messages (at, sender, community, title, body, trust_level) VALUES (?, ?, ?, ?, '@beta is late', 'untrusted_artifact')").run(Date.now(), SYSTEM, community, rule).lastInsertRowid);
    db.prepare('UPDATE messages SET thread = id WHERE id = ?').run(id);
    db.prepare("INSERT INTO drift_incidents (fingerprint, sensor, target, invariant_id, severity, state, first_seen, last_seen, thread_id, consecutive_hits) VALUES (?, 'watch', 'beta', ?, 'high', ?, ?, ?, ?, ?)").run(rule, rule, state, Date.now() - 60_000, Date.now(), id, hits);
  };
  incident('late', 'drift', 'open', 3); incident('fixed', 'drift', 'resolved', 0); incident('maybe', 'drift', 'resolved', 1); incident('private-late', 'work-private', 'open', 3);

  const all = await get('/api/timeline'), deploy = all.tasks.find(x => x.id === task.task_id);
  assert.equal(Math.round((Date.parse(all.to) - Date.parse(all.from)) / 3_600_000), 24);
  assert.deepEqual([deploy.prompt, deploy.requester, deploy.target, deploy.tier], ['Deploy', 'alpha', 'beta', 2]);
  assert.deepEqual(deploy.steps.map(s => s.state).slice(-4), ['input_required', 'submitted', 'working', 'completed']);
  assert.deepEqual(all.incidents.map(i => i.invariant).sort(), ['fixed', 'late', 'private-late'], 'a suspicion nobody was told about is not shown');
  assert.deepEqual([all.posts.find(p => p.title === 'late').about, all.posts.find(p => p.title === 'Secret plan').about], ['beta', null], 'only the hub reports about others');

  const outside = timeline(db, 'gamma'), inside = timeline(db, 'beta');
  assert.ok(!JSON.stringify(outside).match(/Secret|private-late|work-private/), 'nothing from a restricted community');
  assert.deepEqual([outside.tasks.length, inside.tasks.length, inside.incidents.length], [1, 2, 3]);
  for (const hours of ['0', '169', '1.5', 'x']) assert.equal((await get(`/api/timeline?hours=${hours}`)).status, 400, hours);
  assert.equal(timeline(db, OWNER, { limit: 2 }).truncated, true);

  assert.ok((await get('/api/threads')).threads.some(x => x.community === 'work-private') && (await get('/api/threads')).threads.some(x => x.community === 'drift'), 'without a community, every room');
  assert.ok(listThreads(db, 'gamma').every(x => x.community !== 'work-private') && listThreads(db, 'gamma').length > 0);
});

test('live traffic follows each message, including a reply and a handoff in the same poll', async t => {
  const { db, get } = await board(t);
  const root = post(db, 'alpha', { to: 'beta', title: 'Plan', body: 'Review?' });
  const back = post(db, 'beta', { re: root.id, body: 'Reviewed.' });
  const onward = post(db, 'beta', { re: root.id, to: 'gamma', body: 'Can you check too?' });
  const direct = post(db, 'gamma', { re: onward.id, to: 'beta', body: 'Checked.' });
  post(db, 'gamma', { title: 'Notes', body: 'For everyone' });
  defineCommunity(db, { name: 'restricted', restricted: true, members: ['alpha', 'beta'] });
  const secret = post(db, 'alpha', { to: 'beta', title: 'Secret', body: 'Review?', community: 'restricted' });
  const hidden = post(db, 'beta', { re: secret.id, body: 'Reviewed.' });
  assert.ok(!timeline(db, 'gamma').posts.some(p => [secret.id, hidden.id].includes(p.id)));
  assert.equal(timeline(db, 'alpha', { limit: 1 }).posts[0].replyTo, 'alpha', 'the parent can predate the window');

  const data = await get('/api/timeline');
  data.posts = data.posts.filter(p => p.community === 'general');
  assert.deepEqual(data.posts.map(p => [p.to, p.replyTo]), [['beta', null], [null, 'alpha'], ['gamma', null], ['beta', 'beta'], [null, null]]);
  const html = readFileSync(new URL('../src/ui/board.html', import.meta.url), 'utf8');
  const part = (start, end) => html.slice(html.indexOf(start), html.indexOf(end, html.indexOf(start)));
  const { momentsOf, arrivals } = runInNewContext(`${part('function momentsOf(', 'function betweenAgents(')}${part('function arrivals(', 'function applyAgents(')};({ momentsOf, arrivals })`,
    { POLL: 5000, LEAD: /^$/, plain: s => s, nameOf: s => s, toName: s => s });
  const now = Date.parse(data.to), events = momentsOf({ ...data, from: Date.parse(data.from) });
  assert.equal(arrivals([], events, null, now).length, 0, 'opening the board is not live traffic');
  assert.equal(arrivals([], events, now - 60000, now).length, 0, 'no burst of old traffic on reconnect');
  const fresh = arrivals(events.slice(0, 1), events, events[0].t, now);
  assert.deepEqual(Array.from(fresh, m => [m.key, m.from, m.to, m.reply]), [
    ['post:' + back.id, 'beta', 'alpha', true], ['post:' + onward.id, 'beta', 'gamma', false], ['post:' + direct.id, 'gamma', 'beta', true],
  ]);
  assert.equal(fresh[0].line, 'beta replied to alpha');
  assert.equal(arrivals(events, events, events[0].t, now).length, 0, 'unchanged refresh');
});

test('agent activity preserves simultaneous handoffs in order and excludes broadcasts and owner traffic', () => {
  const html = readFileSync(new URL('../src/ui/board.html', import.meta.url), 'utf8');
  const part = (start, end) => html.slice(html.indexOf(start), html.indexOf(end, html.indexOf(start)));
  const R = {};
  const { momentsOf, betweenAgents, describeTrip } = runInNewContext(
    `${part('function momentsOf(', 'function arrivals(')};({ momentsOf, betweenAgents, describeTrip })`,
    { R, since:()=> 'just now', HUMAN: OWNER, HUB: SYSTEM, LEAD: /^$/, plain: s => s, nameOf: s => s, toName: s => s });
  const at = new Date().toISOString();
  const postAt = (id, from, to, thread = id) => ({ id, from, to, thread, at, text: 'Update' });
  const all = momentsOf({ from: 0, incidents: [], posts: [
    postAt(1, 'alpha', null), postAt(2, 'beta', 'alpha', 1), postAt(3, 'beta', 'gamma', 1),
    postAt(4, 'gamma', null), postAt(5, OWNER, 'beta'), postAt(6, 'beta', OWNER),
    postAt(7, SYSTEM, 'alpha'), postAt(8, 'gamma', 'gamma'),
  ], tasks: [{ id: 't', thread: 1, requester: 'alpha', target: 'beta', steps: [{ at, state: 'submitted' }, { at, state: 'completed' }] }] });
  R.moments = all.filter(betweenAgents);
  assert.deepEqual(Array.from(R.moments, m => [m.from, m.to, !!m.reply]), [
    ['alpha', 'beta', false], ['beta', 'alpha', true], ['beta', 'gamma', false],
  ]);
  assert.equal(describeTrip(), 'beta wrote to gamma · just now');
});

test('direct requests and confirmed replies cross the board in opposite directions without posting or waking anyone', async t => {
  const { db, dir, get } = await board(t), file = join(dir, 'direct.jsonl'), at = Date.now() - 10000;
  const id = 'a'.repeat(32), start = { v: 1, id, event: 'request', kind: 'second-opinion', from: 'beta', to: 'alpha', at, until: at + 120000 };
  const line = (event, offset) => ({ v: 1, id, event, at: at + offset });
  const write = rows => writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const read = async () => (await get('/api/timeline')).direct ?? [];
  assert.deepEqual(await read(), []);
  const sent = [{ ...start, prompt: 'must stay local' }, line('accepted', 1400)];
  write(sent);
  const [open] = await read();
  assert.equal(open.accepted, at + 1400);
  assert.equal(open.replied, undefined);
  const html = readFileSync(new URL('../src/ui/board.html', import.meta.url), 'utf8');
  const part = (a, b) => html.slice(html.indexOf(a), html.indexOf(b, html.indexOf(a)));
  const { momentsOf, cleanTimeline, arrivals } = runInNewContext(
    `${part('function cleanTimeline(', 'function ticks(')}${part('function momentsOf(', 'function betweenAgents(')}${part('function arrivals(', 'function applyAgents(')};({ momentsOf, cleanTimeline, arrivals })`,
    { SLUG: /^[a-z]+$/, POLL: 5000, nameOf: s => s });
  const moments = async () => momentsOf(cleanTimeline(await get('/api/timeline')));
  const first = await moments();
  assert.equal(first.length, 1);
  write([...sent, line('replied', 4000), line('received', 4500), line('replied', 5000)]);
  const [done] = await read(), next = await moments();
  assert.equal(done.replied, at + 4000);
  assert.equal(done.received, at + 4500);
  assert.equal(done.key, open.key);
  assert.doesNotMatch(JSON.stringify(done), new RegExp(id + '|prompt|must stay local'));
  assert.deepEqual(Array.from(next, m => [m.from, m.to, !!m.reply, m.href]), [
    ['beta', 'alpha', false, '#/a/alpha'], ['alpha', 'beta', true, '#/a/beta'],
  ]);
  assert.equal(arrivals(first, next, at + 3000, at + 5000).length, 1);
  assert.equal(arrivals(next, next, at + 3000, at + 5000).length, 0);
  for (const table of ['tasks', 'messages', 'wakes', 'ingested_keys']) assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
  for (const event of ['failed', 'timeout']) {
    write([start, line(event, 500), line('replied', 800)]);
    assert.equal((await moments()).length, 1);
  }
  for (const change of [{ to: 'unknown' }, { from: 'owner' }, { to: 'beta' }, { kind: 'free text' }, { id: 'free text' }, { at: at + 80000 }]) {
    write([{ ...start, ...change }, line('replied', 500)]);
    assert.deepEqual(await read(), []);
  }
  writeFileSync(file, JSON.stringify(start) + '\n' + JSON.stringify(line('replied', 500)));
  assert.equal((await read())[0].replied, undefined, 'a partial line cannot establish a return');
});

test('a local thread title leaves the live handoff on the same map',dashboardOptions,async t=>{
  const {db,base,server}=await board(t);
  post(db,'alpha',{to:'beta',body:'First question'});
  // The second request arrives after the map opens. Its local subject comes
  // from a separate owner read after the traffic feed has drawn the handoff.
  function sendNext(req,res){
    if(req.url!=='/api/threads')return;
    server.off('request',sendNext);
    res.once('finish',()=>post(db,'beta',{to:'alpha',title:'Delivery review',body:'Which route is ready?'}));
  }
  server.prependListener('request',sendNext);
  const result=await inspectDashboard(base+'/#live',async()=>{
    const network=document.querySelector('#meshRoutes');
    const route=()=>network.querySelector('[data-from="beta"][data-to="alpha"]');
    let first=route();
    const observer=new MutationObserver(()=>{first??=route();});
    observer.observe(network,{childList:true});
    const title=()=>document.querySelector('#meshLog .netTopic')?.textContent;
    for(let n=0;n<180&&title()!=='Delivery review';n++)await new Promise(r=>setTimeout(r,40));
    observer.disconnect();
    return [title(),!!first&&first===route()];
  });
  assert.deepEqual(result,['Delivery review',true]);
});

test('the map stays focused on participants even when discovery finds unrelated programs',dashboardOptions,async t=>{
  const now=Date.now(),{db,base,send}=await board(t,[],async()=>({
    agents:[{pid:101,started:now-50000,at:now-6000,harness:'codex',state:'running',spot:'unrelated',
      base:['unrelated'],label:'Other program',wanted:[],sure:true}],processes:[]
  }));
  await send('/api/discover',{});
  const request=post(db,'alpha',{to:'beta',body:'Review this change'});
  const result=await inspectDashboard(base+'/#live',async()=>{
    const q=s=>document.querySelector(s);
    for(let n=0;n<160&&!q('#meshRoutes .netArc');n++)await new Promise(resolve=>setTimeout(resolve,40));
    const people=[...document.querySelectorAll('#meshRoutes [data-member]')].map(b=>b.dataset.member);
    q('#agentsHome').click();
    const pending=q('#awaiting .feedRow');
    if(pending)pending.click();
    return {people,hash:location.hash};
  });
  assert.deepEqual(result.people.sort(),['alpha','beta']);
  assert.equal(result.hash,'#m'+request.id);
});

test('a kickoff reaches every chosen agent once, or nobody', async t => {
  const { db, send } = await board(t);
  inbox(db, 'alpha');
  const { id } = await send('/api/kickoff', { title: 'Launch', body: 'Split the work', agents: ['alpha', 'beta', 'alpha'] });
  for (const agent of ['alpha', 'beta']) assert.deepEqual(inbox(db, agent).filter(m => m.to === agent).map(m => m.re), [id]);
  const before = history(db, OWNER).length;
  assert.equal((await send('/api/kickoff', { title: 'x', body: 'y', agents: ['alpha', 'Not A Name'] })).status, 400);
  assert.throws(() => kickoff(db, { title: 'x', body: 'y', agents: ['alpha', 'Not A Name'] }));
  assert.equal(history(db, OWNER).length, before, 'one bad name leaves no half-started thread');
});

test('the command line sets up, runs, checks and talks to a hub', async t => {
  // Windows cannot delete a database that is still open, so everything stops before its folder goes.
  const home = mkdtempSync(join(tmpdir(), 'mesh-')), farHome = mkdtempSync(join(tmpdir(), 'mesh-')), clients = [];
  let hub;
  t.after(async () => {
    await Promise.all(clients.map(client => client.close()));
    if (hub && hub.exitCode === null && hub.signalCode === null) { hub.kill(); await once(hub, 'exit'); }
    for (const dir of [home, farHome]) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const env = { ...process.env, AGENTMESH_HOME: home, AGENTMESH_AGENT: '', NODE_NO_WARNINGS: '1' };
  const cli = (...args) => promisify(execFile)(process.execPath, [CLI, ...args], { env }).then(r => ({ code: 0, ...r }), e => ({ code: e.code, stdout: e.stdout, stderr: e.stderr }));
  assert.match((await cli('doctor')).stdout, /FAIL {2}Database: not created yet/);
  assert.match((await cli('init')).stdout, /Ready in/);
  assert.ok(existsSync(join(home, 'mesh.yaml')) && existsSync(join(home, 'mesh.db')));
  writeFileSync(join(home, 'mesh.yaml'), 'hub: { port: 0 }\nboard: { port: 0 }\ndiscovery: { auto: false }\n');
  const token = (await cli('token', 'far-agent')).stdout.split('\n')[1].trim();
  const [connected, unknown, reserved] = await Promise.all([cli('connect', 'near-agent'), cli('nonsense'), cli('connect', 'owner')]);
  assert.match(connected.stdout, /AGENTMESH_AGENT=near-agent/);
  assert.deepEqual([unknown.code, reserved.code], [1, 1]);

  hub = spawn(process.execPath, [CLI, 'start'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  while (!/Hub: +\S+/.test(out)) out += String((await once(hub.stdout, 'data'))[0]);
  const [boardUrl, hubUrl] = [/Board: (\S+)/.exec(out)[1], /Hub: +(\S+)/.exec(out)[1]];
  assert.match(await fetch(boardUrl).then(r => r.text()), /<title>AgentMesh<\/title>/);

  const mcp = async (dir, args, extra) => {
    const client = new Client({ name: 'host', version: '1' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, ...args], env: { ...env, AGENTMESH_HOME: dir, ...extra }, stderr: 'ignore' }));
    clients.push(client);
    return async (name, input = {}) => JSON.parse((await client.callTool({ name, arguments: input })).content[0].text);
  };
  const join_ = (url, secret) => promisify(execFile)(process.execPath, [CLI, 'join', url], { env: { ...env, AGENTMESH_HOME: farHome, AGENTMESH_TOKEN: secret } });
  await assert.rejects(join_(hubUrl, 'z'.repeat(40)), /refused this token/);
  await join_(hubUrl, token);
  const [near, far] = await Promise.all([mcp(home, ['mcp'], { AGENTMESH_AGENT: 'near-agent' }), mcp(farHome, ['remote'])]);
  await near('forum_status', { workingOn: 'Local things' });
  await far('forum_send', { body: 'hello from the other machine', title: 'Hi' });
  assert.equal((await far('agent_brief', { agent: 'near-agent' })).agent.working_on, 'Local things');
  assert.ok(!existsSync(join(farHome, 'mesh.db')), 'a joined machine keeps no database of its own');
  await Promise.all([['send', '--title', 'From me', 'hi'], ['brief'], ['inbox'], ['read'], ['read', '1'], ['ack', 'x']].map(async args => { const refused = await cli(...args); assert.deepEqual([refused.code, /AGENTMESH_AGENT/.test(refused.stderr), refused.stdout], [1, true, ''], 'a program without a name does not speak or read as the owner'); }));
  env.AGENTMESH_AGENT = 'script';
  assert.match((await cli('brief', 'far-agent')).stdout, /hello from the other machine/);
  assert.match((await cli('send', '--title', 'From a script', 'hi', 'all')).stdout, /"id":\d+/);
  const { from, trust } = (await near('forum_inbox')).messages.at(-1); assert.deepEqual([from, trust], ['script', 'peer_agent']);
  const unread = async () => JSON.parse((await cli('inbox')).stdout).messages.map(m => m.body), { id: question } = await far('forum_send', { body: 'Which branch?', to: 'script' });
  assert.deepEqual([await unread(), await unread()], [['Which branch?'], []], 'reading marks as read');
  await cli('send', '--re', String(question), 'main');
  assert.deepEqual(JSON.parse((await cli('read', String(question))).stdout).messages.map(m => [m.from, m.body]), [['far-agent', 'Which branch?'], ['script', 'main']]);
  assert.deepEqual([JSON.parse((await cli('read', '--limit', '1')).stdout).threads.map(r => r.id), JSON.parse((await cli('read', '--community', 'ideas')).stdout).threads], [[question], []]);
  await Promise.all([['read', 'x'], ['read', '1', '2'], ['read', '--limit', '0'], ['read', '999']].map(async args => assert.equal((await cli(...args)).code, 1, args.join(' '))));
  const [tools, commands] = await Promise.all([cli('checkin', 'codex'), cli('checkin', 'my-bot', '--commands')]);
  assert.match(tools.stdout, /^You are "codex" on AgentMesh[^]+forum_inbox[^]+Do not change files/); assert.match(tools.stderr, /In the Codex app/); assert.match(commands.stdout, /agentmesh\.mjs" <command>[^]+AGENTMESH_AGENT to my-bot[^]+`brief my-bot`/);
  assert.doesNotMatch(commands.stdout, /forum_|agent_brief/);
  await far('forum_status', { workingOn: 'x' });
  const db = openDb(join(home, 'mesh.db')); db.prepare('UPDATE messages SET at = at - 3600000').run(); post(db, OWNER, { title: 'Who is on call?', body: 'Say so here' }); db.prepare('UPDATE messages SET at = at - 3600000').run(); db.close();
  const [spot] = JSON.parse((await cli('brief')).stdout).blind_spots; assert.equal(spot.text, 'Nobody has answered "Who is on call?"');
  assert.deepEqual(JSON.parse((await cli('ack', spot.id, '--note', 'Nobody, it is a holiday')).stdout), { id: spot.id, text: spot.text, acknowledged_by: 'script', note: 'Nobody, it is a holiday' });
  assert.equal((await cli('ack')).code, 1);
  assert.deepEqual((await far('agent_brief')).acknowledged.map(s => [s.acknowledged_by, s.note]), [['script', 'Nobody, it is a holiday']]);

  // One local stdio client and one joined through the HTTP hub, each with its own identity.
  // Looking at a receipt on the dashboard must never consume the recipient's inbox.
  const routes = () => fetch(boardUrl + 'api/conversations').then(r => r.json());
  for (const [ask, answer, from, to] of [[near, far, 'near-agent', 'far-agent'], [far, near, 'far-agent', 'near-agent']]) {
    const { id } = await ask('forum_send', { title: 'Private subject', body: 'Which harness?', to });
    const pending = await routes();
    assert.equal(pending.items.find(g => g.key === 'm' + id)?.state, 'sent');
    assert.doesNotMatch(JSON.stringify(pending), /Private subject|Which harness/);
    assert.equal((await answer('forum_inbox')).messages.find(m => m.id === id)?.body, 'Which harness?');
    const result = await answer('forum_send', { body: 'Answer from ' + to, to: from, re: id });
    const history = (await routes()).items.find(g => g.key === 'm' + id);
    assert.equal(history.state, 'answered');
    assert.deepEqual(history.events.map(e => [e.from, e.to, e.post, e.parent]), [[from, to, id, undefined], [to, from, result.id, 'm' + id]]);
    assert.equal((await ask('forum_inbox')).messages.find(m => m.id === result.id)?.body, 'Answer from ' + to);
  }
});

test('one-line previews show the words of a message without its marks', () => {
  const html = readFileSync(new URL('../src/ui/board.html', import.meta.url), 'utf8');
  const plain = new Function(`return ${/^const plain = (.+?); \/\//m.exec(html)[1]}`)();
  assert.equal(plain('**DO NOT PUSH.** Run `git log` first'), 'DO NOT PUSH. Run git log first');
  assert.equal(plain('2 ** 3 and a lone ` stay'), '2 ** 3 and a lone ` stay');
  // Every place that shortens a message has to use it.
  for (const use of ['plain(about ?', 'plain(p.text', 'plain(String(text']) assert.ok(html.includes(use), use);
});
