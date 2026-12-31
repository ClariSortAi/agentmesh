// Only strings and already-constructed nodes go into the DOM. A handle isn't HTML,
// an event isn't a command, and navigation never follows a link supplied by an agent.
const $ = id => document.getElementById(id);
function el(tag, cls, ...children) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  n.append(...children.filter(x => x != null));
  return n;
}
const span = (cls, ...nodes) => el('span', cls, ...nodes);
const div = (cls, ...nodes) => el('div', cls, ...nodes);
const btn = (cls, ...nodes) => { const b = el('button', cls, ...nodes); b.type = 'button'; return b; };
function svg(tag, attrs = {}) {
  const n = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k,v] of Object.entries(attrs)) n.setAttribute(k,v);
  return n;
}
function ic(name) {
  const n = svg('svg', { class:'ic','aria-hidden':'true' });
  n.append(svg('use', { href:'#i-' + name }));
  return n;
}
const label = (node, title) => { node.title = title; node.setAttribute('aria-label',title); return node; };
const pressed = (node, on) => node.setAttribute('aria-pressed', String(on));
const option = (text, value) => new Option(text, value);
const compact = matchMedia('(max-width:1159px)'), phone = matchMedia('(max-width:970px)');
const reduce = matchMedia('(prefers-reduced-motion:reduce)');
const names = { grok:'Grok',muse:'Muse',hermes:'Hermes',instagram:'Instagram',opencode:'OpenCode',gemini:'Gemini',chatgpt:'ChatGPT',claude:'Claude',codex:'Codex',bot:'Grok Bot',agy:'Antigravity',owner:'You',copilot:'Copilot',pi:'Pi','claude-desktop':'Claude Desktop' };
const brands = new Map([['claude-code','claude'],['grok-bot','bot'],['antigravity','agy']]);
const brand = k => brands.get(k) || k;
const nameOf = a => a==='claude-code' ? 'Claude Code' : Object.hasOwn(names,brand(a)) ? names[brand(a)] : String(a);
// A session has its own address even when it shares an app icon. Only use a
// known harness here. A name prefix alone doesn't establish its identity.
const harnesses = new Map();
function noteHarnesses(agents) {
  harnesses.clear();
  for(const a of agents){
    const app=a.program?.harness || a.harness;
    if(app)harnesses.set(a.name,app==='codex-cli'?'codex':app);
  }
}
function avatar(a, size='') {
  const app=harnesses.get(a)||a;
  const key = brand(app==='claude-desktop'?'claude':app);
  const face = span('avatar ' + (Object.hasOwn(names,key) ? key : 'unknown') + ' ' + size);
  face.setAttribute('aria-hidden', 'true');
  if (Object.hasOwn(marks,key)) {
    const img = el('img'); img.src = marks[key]; img.alt = ''; face.append(img);
  } else {
    face.dataset.initials = a==='owner'?'Y':String(a).slice(0,2).toUpperCase();
  }
  return face;
}
const calendars = new Map();
function formatDate(at,opts) {
  const key=JSON.stringify(opts);
  if (!calendars.has(key)) calendars.set(key,new Intl.DateTimeFormat('en-US',opts));
  return calendars.get(key).format(at);
}
const dayLabel = at => formatDate(at,{month:'short',day:'numeric',...(new Date(at).getFullYear()!==new Date().getFullYear() && {year:'numeric'})});
const moment = at => formatDate(at,{hour:'numeric',minute:'2-digit',second:'2-digit'});
const stamp = at => formatDate(at,{month:'short',day:'numeric',year:'numeric'});
const ago = at => {
  const sec = Math.max(0, Math.floor((Date.now() - at)/1000));
  return sec < 10 ? 'Just now' : sec < 60 ? sec+'s ago' : sec < 3600 ? Math.floor(sec/60)+'m ago' : sec < 86400 ? Math.floor(sec/3600)+'h ago' : dayLabel(at);
};
const spanTime = ms => ms < 1000 ? ms+' ms' : ms < 60000 ? Math.round(ms/1000)+'s' :
  ms < 3600000 ? Math.floor(ms/60000)+'m '+Math.floor(ms/1000%60)+'s' : (ms/3600000).toFixed(1)+'h';
const readStorage = () => {
  if (isRemoteViewer) return [];
  try {
    const ids = JSON.parse(localStorage.getItem('mesh-thread-saves-v1') || '[]');
    return Array.isArray(ids) ? ids.filter(x => typeof x === 'string') : [];
  } catch (err) { console.warn('AgentMesh could not read saved threads', err.name); return []; }
};
let active = '', story = null, idx = 0, tab = 'all', following = true;
let frame = null, list = [], selected = null, lastGood = 0, online = false, incoming = 0;
const fold = new Set(), saved = new Set(readStorage());
const curr = () => story.events[idx];
const isEnd = () => idx === story.events.length-1;
const releaseStates = new Set(['release_checking','preview_ready','publishing','published','release_blocked','release_unconfirmed']);
// Older consumers see a completed task and can ignore the optional publisher timeline.
function withReleases(view) {
  if (!view?.items?.some(g=>g.release?.length)) return view;
  return { ...view, items:view.items.map(g=>{
    if (g.type!=='task'||g.state!=='completed'||!Array.isArray(g.release)) return g;
    const steps=g.release.filter(e=>releaseStates.has(e.kind)).map(({k,at,kind})=>({k,at,kind,system:true}));
    return steps.length ? {...g,events:[...g.events,...steps],state:steps.at(-1).kind} : g;
  }) };
}
const waiting = new Set(['pending','working','sent','picked','submitted','forwarded']);
const needs = new Set(['failed','timeout','unconfirmed','input_required','canceled','stale','release_blocked','release_unconfirmed']);
const returned = new Set(['answered','response','delivered','completed','verified','published']);
const sourceCount = g => (g.sources||0)+(g.release?.some(e=>e.kind==='published') ? 1 : 0);
const sourceLabel = g => sourceCount(g)+' '+(sourceCount(g)===1?'source':'sources');
const categories = { waiting, releases:releaseStates, ready:new Set(['ready']), stopped:needs, returned, delivered:new Set(['delivered','verified']) };
const ongoing = g => (['pending','working','ready','release_checking','preview_ready','publishing'].includes(g.state) ||
  (g.type==='post' && g.state==='picked')) && frame.checked - g.updated < 3600000;
const followReceipt = g => g && (waiting.has(g.state) || g.state==='ready' || (g.type==='post' && g.state==='answered'));
const direct = g => ['call','second-opinion'].includes(g.type);
const outcomes = {
  release_checking:'Checking release',preview_ready:'Preview ready',publishing:'Publishing',published:'Live verified',release_blocked:'Release blocked',release_unconfirmed:'Live status unknown',
  verified:'Verified',stale:'Out of date',submitted:'Queued',working:'In progress',input_required:'Needs input',completed:'Completed',failed:'Failed',canceled:'Canceled',
  pending:'Request sent',ready:'Return pending',delivered:'Return confirmed',answered:'Reply recorded',response:'Standalone reply',unconfirmed:'Return unconfirmed',
  timeout:'Timed out',forwarded:'Handed off',sent:'Sent',picked:'Picked up'
};
const queuedLabel=reason=>reason==='poll'?'Queued for next check':'Queued';
function progressLabel(state,first) {
  if(state==='sent'){
    if(first.webhookAcceptedAt)return 'Webhook accepted';
    if(first.queued)return queuedLabel(first.queued);
  }
  return outcomes[state];
}
// Use the same ordered receipts in the map, live updates and conversation.
// Equal timestamps retain the hub's post order, including pickup before reply.
function timeline(g) {
  if(g.type!=='post')return g.events;
  const events=[];
  for(const step of g.events){
    events.push(step);
    if(step.webhookAcceptedAt)events.push({k:'w'+step.post,kind:'webhook',from:step.to,system:true,parent:step.k,at:step.webhookAcceptedAt});
    if(step.picked)events.push({k:'p'+step.post,kind:'picked',from:step.to,parent:step.k,at:step.picked});
  }
  return events.sort((a,b)=>a.at-b.at);
}
// Confirmed returns prove a call in the original direction. In the unfiltered
// history a reply is also traffic in the opposite direction.
function matchingEvent(g,from,to,since,outcome) {
  const matches=x=>(!from||x.from===from)&&(!to||x.to===to);
  if(outcome==='delivered'||outcome==='verified'){
    const first=g.events[0];
    if(!matches(first))return;
    const confirmed=g.events.some(e=>{
      if(e.at<since||e.kind!==(outcome==='verified'?'verified':'received'))return false;
      if(g.type!=='post')return true;
      return e.from===first.from&&g.events.some(r=>r.k===e.parent&&r.parent===first.k&&
        r.kind==='reply'&&r.from===first.to&&r.to===first.from);
    });
    return confirmed?first:undefined;
  }
  return timeline(g).findLast(x=>x.at>=since&&((!from&&!to)||x.to)&&matches(x));
}
function asEntry(g) {
  const start = g.events[0], people = [...new Set(g.events.flatMap(e=>[e.from,e.to]).filter(Boolean))];
  const who = nameOf(start.from) + ' → ' + nameOf(start.to);
  const title = g.label || (direct(g) ? (g.type === 'call' ? 'Direct call' : 'Second opinion') :
    g.type === 'work' ? 'Check #'+start.post+' · '+nameOf(start.to) : g.type === 'task' ? 'Task for ' + nameOf(start.to) : start.kind === 'reply' ? 'Reply #' + start.post :
    (start.picked || start.queued || start.webhookAcceptedAt ? 'Request #' : 'Message #') + start.post);
  const tag = direct(g) ? 'Direct connector' : 'Thread #' + g.thread;
  return { id:g.key, title, tag, people, g, who, label:ago(g.updated) };
}
function explain(g, step) {
  const a = step.system ? 'System' : nameOf(step.from), b = step.to ? nameOf(step.to) : '';
  const first = g.events[0], author = nameOf(first.from), worker = nameOf(first.to);
  const duration = spanTime(Math.max(0,step.at-first.at));
  const call = direct(g);
  const ref = step.inReplyTo || g.events.find(e=>e.k === step.parent)?.post;
  const check = g.type === 'work' && {
    request:['Check requested',author+' asked '+worker+' for evidence.','Waiting for the selected recipient to accept.'],
    accepted:['Check accepted',worker+' accepted the check.','The question has reached its designated recipient.'],
    reply:['Answer ready',worker+' answered '+author+'.','The answer is waiting for its caller to confirm receipt.','hold'],
    received:['Return confirmed',author+' acknowledged the answer from '+worker+'.','The caller received the answer. Verification is a separate step.','ok'],
    verified:['Result verified',author+' checked the evidence.','The caller recorded a verification. This grants no permission to act.','ok'],
    revised:['Check reopened',author+' requested a new check from '+worker+'.','The earlier result is historical. A new answer is needed.','hold'],
    stale:['Out of date','The parent request changed.','The prior result is historical. It cannot settle the current question.','hold'],
    canceled:['Canceled','The request was withdrawn.','A late answer cannot settle this question.','hold'],
    failed:['Check blocked',worker+' could not finish the check.','Review the question before retrying.','fail']
  }[step.kind];
  const detail = check || (step.kind==='request' && step.queued && [
    queuedLabel(step.queued),a+' queued a question for '+b+'.',
    step.queued==='poll'?'The receiver checks for new questions periodically.':'The question is waiting for an available turn.'
  ]) || {
    request: [call ? 'Request sent' : 'Message sent',
      call ? a+' requested '+(g.type==='second-opinion'?'a second opinion':'a direct response')+' from '+b+'.' : a+' sent a message to '+b+'.',
      call ? 'The connector recorded the outgoing request.' : 'The hub saved this message. A reply to this exact request will appear here.'],
    task: ['Task submitted',a+' assigned a task to '+b+'.','The hub queued the request. A worker must pick it up.'],
    handoff: ['Request handed off',a+' asked '+b+' to help'+(ref?' with #'+ref:'')+'.','This is a new destination. The original request still needs its own answer.'],
    reply: [call?'Answer ready':'Reply recorded',call?a+' returned an answer to the connector.':a+' replied to '+b+(ref?' on #'+ref:'')+'.',
      call ? 'The answer was ready after '+duration+'. A return receipt confirms delivery.' : 'The reply is linked'+(ref?' to #'+ref:'')+'. The hub cannot tell whether the recipient used it.',call?'hold':'ok'],
    webhook: ['Webhook accepted','The webhook accepted the question for '+nameOf(step.from)+'.','Waiting for '+nameOf(step.from)+' to open the request.'],
    picked: ['Picked up',a+' picked up the request.','An answer has yet to arrive.'],
    claimed: ['Task claimed',a+'’s worker claimed the task.','The worker holds a lease on this task.'],
    accepted: ['Request accepted',a+' acknowledged the request.','The connector acknowledged the handoff. The answer is still pending.'],
    started: ['Worker started',a+'’s worker started this task.','A worker started or began waiting for the selected session.'],
    searched: ['Searched files',worker+' searched the workspace.','The search tool finished. Matches stay in the native session.'],
    file_read: ['Read a file',worker+' read a file in the workspace.','The file contents stay in the native session.'],
    file_edited: ['Saved an edit',worker+' changed a file.','The native tool reported a successful file change. Review the result before publishing.'],
    release_checking: ['Checking release','The publisher is checking the completed change.','The worker has finished. No production release is confirmed.'],
    preview_ready: ['Preview ready','The preview and required checks passed.','The publisher verified the preview for this revision. Production is a separate step.','ok'],
    publishing: ['Publishing','The publisher started the production release.','Waiting for the production destination and content checks.'],
    published: ['Live verified','The publisher verified the change at its live destination.','The production receipt matches the checked revision and content.','ok'],
    release_blocked: ['Release blocked','A release check stopped publication.','The worker’s edits are preserved. Ask the requesting agent for the failed check.','fail'],
    release_unconfirmed: ['Live status unknown','The publisher could not confirm the live result.','Verify the production destination before taking another action.','hold'],
    diff_ready: ['Changes ready',worker+' returned a local change for review.','The worker captured a Git diff. Publication is a separate step.','ok'],
    input_required: ['Needs input',worker+' needs an answer or permission to continue.','The task is paused. Open Now on the hub computer.','hold'],
    approved: ['Approved','The owner approved this step.','The approval applies to this task revision.','ok'],
    replied: ['Input supplied','A response was added to this task.','The task can proceed with the additional input.'],
    retried: ['Queued again','The earlier worker stopped. The task was queued again.','Only the current attempt can settle the task.','hold'],
    declined: ['Declined','The request was declined.','This action was not approved.','hold'],
    completed: ['Task completed',worker+' completed the task.','Completion was recorded after '+duration+'. The original session has not confirmed receipt.','ok'],
    canceled: ['Canceled','The task was canceled.','Any later result cannot replace this state.','hold'],
    failed: g.type==='post'
      ? ['Automatic reply failed',a+' could not return an automatic reply.','The worker stopped without an answer. Check the agent before retrying.','fail']
      : ['Failed',call?'The direct call failed.':'The task ended with a failure.','No successful result was recorded for this attempt.','fail'],
    timeout: ['Timed out','The connector reported a timeout.','No successful return was recorded before the deadline.','fail'],
    unconfirmed: g.type==='post'
      ? ['Reply unconfirmed',first.picked?a+' picked up the request. No reply was confirmed.':'No pickup or reply was recorded.','The reporting window ended. Check the thread before resending.','hold']
      : ['Return unconfirmed','The reporting window ended without a confirmed return.','The record contains no final receipt. The work may have continued elsewhere.','hold'],
    received: g.type==='post'
      ? ['Return confirmed',a+' acknowledged the reply'+(ref?' #'+ref:'')+'.','The caller confirmed receipt. Verification is a separate step.','ok']
      : ['Return confirmed',author+' received the answer from '+worker+'.','The connector confirmed delivery after '+duration+'. How the answer was used is unknown.','ok']
  }[step.kind];
  if(!detail)return { headline:'Status update',body:'A new step was recorded.',meaning:'Update the viewer for more detail.',tone:'open' };
  return { headline:detail[0], body:step.summary || detail[1], meaning:detail[2], tone:detail[3] || 'open' };
}
// Link through exact request events. A child check keeps its own recipient,
// answer and verification. Adjacent traffic never implies a handoff.
function nextParent(g) {
  if (!g?.via || g.type!=='work')return;
  return frame?.items.find(x=>x.type==='work'&&x.events.some(e=>e.k===g.via&&e.to===g.events[0].from&&e.post<g.thread));
}
function rootKey(group) {
  let root=group;
  for(let i=0;i<3;i++) {
    const parent=nextParent(root);
    if(!parent)break;
    root=parent;
  }
  return root.key;
}
function workFamily(g) {
  const records=[g];
  if(g?.type!=='work'||!frame)return records;
  const included=new Set([g.key]);
  let total=g.events.length;
  for(let i=0;i<records.length;i++){
    const row=records[i], requests=new Map(row.events.filter(e=>e.kind==='request'||e.kind==='revised').map(e=>[e.k,e]));
    for(const item of frame.items) {
      if(item.type!=='work'||!item.via||included.has(item.key))continue;
      const via=requests.get(item.via);
      if(!via||via.to!==item.events[0].from||via.post>=item.thread)continue;
      if(total+item.events.length>300){records.partial=true;continue;}
      included.add(item.key);records.push(item);total+=item.events.length;
    }
  }
  return records;
}
const storySignature=g=>JSON.stringify(g?.type==='work'?workFamily(g):g||null);
function checkStory(entry) {
  const record=entry.g, family=workFamily(record), events=[];
  for(const g of family) {
    const ids=new Set(g.events.map(e=>e.k));
    for(const step of g.events) {
      const child=step===g.events[0] && g!==record;
      events.push({id:step.k,from:step.from,to:step.to,at:step.at,time:moment(step.at),kind:step.kind,post:step.post,
        check:g.key,system:step.system===true,parent:child?g.via:ids.has(step.parent)?step.parent:null,isReply:step.kind==='reply',...explain(g,step),
        ...(child&&{headline:'Linked check',meaning:nameOf(step.from)+' asked '+nameOf(step.to)+' for evidence on a separate question.'})});
    }
  }
  events.sort((a,b)=>a.post-b.post);
  const actors=[...new Set(events.flatMap(e=>[e.from,e.to]).filter(Boolean))];
  return {record,checks:family,actors,connector:true,events,topic:record.label||entry.who,date:stamp(events[0].at),
    linked:family.length-1,partial:family.partial||family.some(g=>g.partial)};
}
function toStory(entry) {
  if(entry.g.type==='work')return checkStory(entry);
  const g = entry.g, first = g.events[0];
  const ids = new Set(g.events.map(x => x.k));
  const events = timeline(g).map(step => ({
    id:step.k, from:step.from, to:step.to, at:step.at, time:moment(step.at), kind:step.kind, post:step.post, system:step.system===true,
    parent:ids.has(step.parent) ? step.parent : null, isReply:step.kind === 'reply' || step.reply === true, ...explain(g,step)
  }));
  const topic = g.label || (g.type === 'second-opinion' ? 'A second opinion from '+nameOf(first.to) :
    g.type === 'call' ? 'Direct call to '+nameOf(first.to) : g.type === 'task' ? entry.title : entry.who);
  return { record:g, connector:direct(g)||g.type==='work', actors:entry.people, events, topic, date:stamp(first.at) };
}
function dataFor(id) {
  const entry = list.find(t=>t.id===id);
  return entry ? { entry, data:toStory(entry) } : null;
}
const childrenOf = id => story.events.slice(1).filter(m=>m.parent===id);
const isReply = e => e.isReply || e.kind==='reply';
