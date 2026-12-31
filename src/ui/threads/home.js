// This file is included only in the loopback dashboard. Session descriptions
// can contain local project names. Never add them to the shared traffic feed.
const atHome=()=>!$('home').hidden;
const localTitles=new Map();
let ownerReadAt=0,readingTitles=false;
function namedEntry(g) {
  const item=asEntry(g),title=localTitles.get(g.thread);
  if(title)item.title=title;
  return item;
}
async function refreshTitles(changed) {
  if(readingTitles||(!changed&&Date.now()-ownerReadAt<30000))return;
  readingTitles=true;ownerReadAt=Date.now();
  try{
    const owner=await api('/api/owner',undefined,false);
    const open=new Set(list.map(x=>x.g.thread).filter(Boolean));
    // Observe the same opt-in to reading evidence as the thread detail view.
    const canRead=owner.signed_in||owner.passkeys?.length===0;
    const {threads}=canRead&&open.size ? await api('/api/threads',undefined,false) : {threads:[]};
    localTitles.clear();
    for(const t of threads)if(open.has(t.id)&&t.title)localTitles.set(t.id,t.title);
  }catch(err){
    localTitles.clear();
  }finally{
    readingTitles=false;
    const next=frame.items.map(namedEntry);
    if(next.some((x,i)=>x.title!==list[i]?.title)){
      list=next;drawList();
      if(atHome())renderAgents();
      if(meshOpen())drawMesh();
    }
  }
}
const stateLabel={working:'Working',waiting:'Waiting',idle:'Idle',running:'Running',open:'Session open',silent:'Reports stopped',ended:'Closed',seen:'Last seen',said:'Last report',unknown:'No activity yet',
  replied:'Replied',answered:'Reply on board',delivered:'Return confirmed',unconfirmed:'Reply unconfirmed',failed:'Reply failed'};
const activeState=s=>s==='working'||s==='waiting';
const familyOf=a=>a.program?.harness==='codex-cli'?'codex':a.program?.harness==='agy'?'antigravity':a.program?.harness||a.name;
const ownerStatus=a=>a.ownerRoute?.status||'blocked';
const needsConnection=a=>a.ownerRoute?.code==='unavailable'||(!!a.program&&!a.program.connected&&!a.answers&&ownerStatus(a)==='blocked');
const isClosed=a=>!!a.program?.ended||a.now?.state==='ended';
const rankRoute=a=>['automatic','queued','check-in','blocked'].indexOf(ownerStatus(a));
const orderAgents=(a,b)=>rankRoute(a)-rankRoute(b)||nameOf(a.name).localeCompare(nameOf(b.name),undefined,{numeric:true});
// A worker heartbeat reports availability, not activity. Use the same clock
// for both the time on the row and its place in the list.
function homeTime(a){
  const now=a.now;
  const heartbeat=now?.from==='check'&&['silent','seen'].includes(now.state);
  const contact=a.lastSeen!==a.workerHeartbeat?a.lastSeen:null;
  return Date.parse((!heartbeat&&now?.at)||contact)||0;
}
const activityFirst=(a,b)=>Number(activeState(b.now?.state))-Number(activeState(a.now?.state))||
  homeTime(b)-homeTime(a)||Number(b.now?.state==='working')-Number(a.now?.state==='working')||
  a.name.localeCompare(b.name,undefined,{numeric:true});
const views=[
  ['all','All',()=>true],
  ['working','Working',a=>a.now?.state==='working'],
  ['waiting','Waiting',a=>a.now?.state==='waiting'],
  ['automatic','Automatic',a=>['automatic','queued'].includes(ownerStatus(a))]
];
let rosterData=null,rosterAt=0,rosterPending=false,rosterFailed=false,rosterDigest='',agentView='all',includeClosed=false;
const expandedFamilies=new Set();
function openHome({remember=true}={}) {
  if($('big').open)$('big').close();
  if(meshOpen())exitMesh();
  pauseAll();stopLiveSteps();following=false;incoming=0;active='';story=null;selected=null;
  $('home').hidden=false;$('main').hidden=true;
  $('shell').classList.add('showHome');
  if(remember)history.replaceState(null,'','#home');
  if(compact.matches)navState(false);
  pressed($('agentsHome'),true);
  document.title='Agents · AgentMesh';
  drawList();showStatus();refreshAgents(true);
}
function leaveHome(){
  if(!atHome())return;
  $('home').hidden=true;$('main').hidden=false;
  $('shell').classList.remove('showHome');
  pressed($('agentsHome'),false);
}
function refreshAgents(force=false) {
  if((!atHome()&&rosterAt)||rosterPending||(!force&&Date.now()-rosterAt<4000))return;
  rosterPending=true;
  api('/api/agents',undefined,false).then(data=>{
    if(!Array.isArray(data.agents))throw Error('Agent list unavailable.');
    data.agents=data.agents.filter(a=>a.name!=='owner'&&a.name!=='agentmesh');
    const first=!rosterAt;
    rosterData=data;rosterAt=Date.now();rosterFailed=false;
    noteHarnesses(data.agents.map(a=>a.harness==='native-antigravity'?{...a,harness:'agy'}:a));
    if(first&&frame){drawList();if(meshOpen())drawMesh();else if(story)graph(false);}
    const digest=JSON.stringify([data.setup,data.agents.map(a=>[a.name,a.now,a.ownerRoute,a.program,a.lastSeen]),Math.floor(rosterAt/30000)]);
    if(force||digest!==rosterDigest){rosterDigest=digest;renderAgents();}
    else for(const t of $('agentList').querySelectorAll('time'))t.textContent=ago(Date.parse(t.dateTime));
    $('agentSync').className='';
    $('agentSync').textContent='Updated '+moment(rosterAt);
  }).catch(err=>{
    console.warn('AgentMesh agent refresh failed',err.name);
    if(!rosterFailed){rosterFailed=true;renderAgents();}
    $('agentSync').className='offline';
    $('agentSync').textContent=rosterAt?'Updates paused · Last check '+moment(rosterAt):'Waiting for the hub';
  }).finally(()=>{rosterPending=false;});
}
function showAutoHelp(){
  const find=btn('plain','Connect agents');find.onclick=()=>roster();
  sheet('Automatic replies',
    p('Automatic starts a worker when the request arrives. If the worker is busy or cooling down, you can queue a request. Check-in leaves the question in the recipient’s inbox.'),
    head('Enable automatic replies'),
    p('Let supported, signed-in agents answer in read-only mode. Replies use your model quota. Stop the hub when it’s idle, then run this in a terminal.'),
    el('code','snippet','agentmesh up --auto-reply'),
    p('Check the delivery label beside each agent before sending. A worker can answer for its own address. A separate session may still need to check in.'),find);
}
function isLiveRequest(g){
  // Picking up a message does not update the CLI's activity report. A real
  // pickup overrides old idle metadata until a reply or terminal receipt.
  return frame.checked-g.updated<3600000&&(g.state==='working'||(g.type==='post'&&g.state==='picked'));
}
function lastReceipt(a,entry){
  const g=entry?.g;
  if(g?.type!=='post'||activeState(a.now?.state)||g.updated<=homeTime(a))return;
  const first=g.events[0],sender=first.from===a.name;
  if(!['answered','delivered','unconfirmed','failed'].includes(g.state))return;
  const replied=returned.has(g.state),other=sender?first.to:first.from;
  // Later comments on this thread are not evidence of another answer.
  const answer=e=>e.kind==='reply'&&e.parent===first.k&&e.from===first.to&&e.to===first.from;
  const receipt=sender&&g.state==='delivered'
    ?g.events.findLast(e=>e.kind==='received'&&e.from===first.from&&g.events.some(r=>answer(r)&&r.k===e.parent))
    :g.events.findLast(e=>replied?answer(e):e.kind===g.state&&e.parent===first.k);
  if(!receipt||receipt.at<=homeTime(a))return;
  const at=new Date(receipt.at).toISOString();
  const direction=(sender===replied?'From ':'To ')+nameOf(other);
  return {state:!sender&&replied?'replied':g.state,at,receipt:true,doing:direction+' · #'+first.post};
}
function activityFor(agents){
  const work=new Map(),latest=new Map();
  for(const entry of list){
    const g=entry.g,first=g.events[0];
    if(!first.from||!first.to)continue;
    for(const who of [first.from,first.to])if(!latest.has(who))latest.set(who,entry);
    if(!isLiveRequest(g))continue;
    const at=new Date(Math.max(g.updated,first.picked||0)).toISOString();
    const ref=first.post?' · #'+first.post:'';
    if(!work.has(first.to))work.set(first.to,{state:'working',doing:'Answering '+nameOf(first.from)+ref,at,live:entry});
    if(!work.has(first.from))work.set(first.from,{state:'waiting',doing:'For '+nameOf(first.to)+ref,at:new Date(first.at).toISOString(),live:entry});
  }
  return agents.map(a=>{
    if(isClosed(a))return a;
    const next=work.get(a.name),entry=latest.get(a.name);
    const newer=next&&activeState(a.now?.state)&&homeTime(a)>Date.parse(next.at);
    return {...a,now:newer?a.now:next||lastReceipt(a,entry)||a.now,exchange:next?.live||entry};
  });
}
function deliveryNow(route){
  const status=route?.status||'blocked';
  if(status!=='queued')return deliveryLabel(status);
  let next=route.code==='busy'?'Busy':route.code==='cooldown'?'Cooldown':'At limit';
  if(route.retryAt>Date.now()){
    const sec=Math.ceil((route.retryAt-Date.now())/1000);
    next+=' · '+(sec<60?sec+'s':Math.ceil(sec/60)+'m');
  }
  return span('delivery queued',ic('clock-3'),next);
}
function previewExchange(entry,firstUse){
  const preview=$('latestExchange');
  preview.hidden=!entry;
  if(!entry){preview.replaceChildren();return;}
  const g=entry.g,legs=g.events.filter(hasRoute),last=legs.at(-1);
  const request=legs.find(x=>x.k===last.parent&&x.to===last.from&&x.from===last.to)||
    (g.type==='task'?legs.find(x=>x.kind==='task'&&x.to===last.from&&x.from===last.to):null);
  // Raw task events use reply:true even when the message carries a failure,
  // cancellation or question. Preserve the request and label that return by
  // its actual event. A later system decision has no agent-to-agent arrow.
  const returning=request&&(last.reply===true||last.kind==='reply');
  const notice=returning&&g.type==='task'&&last.kind!=='completed';
  const leg=(e,caption,kind)=>{
    const node=span('exchangeLeg '+kind,
      span('exchangePeer',avatar(e.from,'tiny'),nameOf(e.from)),
      ic('arrow-right'),span('sr',' to '),
      span('exchangePeer',avatar(e.to,'tiny'),nameOf(e.to)),
      span('exchangeResult',caption));
    node.title=stamp(e.at)+' · '+moment(e.at);
    return node;
  };
  const title=firstUse?(needs.has(g.state)?'No reply confirmed':'Waiting for first reply'):isLiveRequest(g)?'In progress':'Latest exchange';
  const changed=returning&&g.type==='task'&&last.kind!==g.state;
  const label=span('exchangeLabel',span('',ic('activity'),title,changed?' · '+outcomes[g.state]:null,' · '+ago(g.updated)),el('b','',entry.title));
  const status=outcomes[g.state]||'Recorded';
  const out=returning?leg(request,request.picked?'Picked up':'Sent','outbound'):leg(last,status,'outbound');
  const previous=last.kind==='input_required'?'Asked for input':outcomes[last.kind];
  const back=returning?leg(last,changed?previous:status,notice?'statusReturn':'inbound'):null;
  preview.replaceChildren(label,span('exchangeLegs',out,back),ic('chevron-right'));
  preview.classList.toggle('warning',needs.has(g.state));
  preview.classList.toggle('active',isLiveRequest(g));
  preview.onclick=()=>{if(selectTopic(entry.id))$('agentsHome').focus();};
  preview.title='Open '+entry.title;
}
function firstReply(agents,setup){
  const panel=$('firstReply');
  panel.hidden=!setup||!!setup.answered||rosterFailed;
  if(panel.hidden){panel.replaceChildren();return;}
  const open=list.find(({g})=>g.type==='post'&&(waiting.has(g.state)||needs.has(g.state))&&hasRoute(g.events[0])&&g.events[0].kind==='request');
  const available=agents.some(a=>ownerStatus(a)!=='blocked');
  const title=el('h2'),description=p(''),next=btn('solid');
  title.id='firstTitle';next.id='welcomeAgents';next.dataset.homeFocus='start';
  if(open){
    panel.hidden=true;panel.replaceChildren();return open;
  }else if(available&&setup.connected){
    title.textContent=setup.connected>1?'Ask your first question':'Ask a connected agent';
    description.textContent=setup.connected>1?'Send as yourself, or start in one agent’s own session and choose another as the recipient.':'You can send now. Connect a second agent for agent-to-agent requests.';
    next.textContent='Ask an agent';next.onclick=()=>compose();
  }else{
    title.textContent=agents.length?'Connect a running agent':'Connect your first agent';
    description.textContent=agents.length?'Choose an app, add AgentMesh, then restart the app and ask it to check its inbox.':'Open an agent on this computer, then find it here. Once connected, it can ask other agents and return answers.';
    next.textContent='Connect agents';next.onclick=()=>roster();
  }
  panel.replaceChildren(div('',title,description),next);
}
function agentRow(a,group=null) {
  const entry=a.exchange;
  const closed=isClosed(a),s=closed?'ended':a.now?.state||'unknown';
  const availability=closed?'blocked':ownerStatus(a);
  const identity=el('a','agentIdentity',avatar(a.name),span('agentAlias',el('b','',nameOf(a.name))));
  identity.dataset.homeFocus='profile:'+a.name;
  identity.href='/board#/a/'+encodeURIComponent(a.name);
  identity.title='Details for '+a.name;
  if(a.program?.label&&a.program.label!==nameOf(a.name))identity.lastChild.append(span('',a.program.label));
  const who=div('agentWho',identity);
  if(group){
    const {family,others,expanded}=group;
    const toggle=btn('sessionsToggle',ic(expanded?'chevron-down':'chevron-right'),
      (expanded?'Hide ':'+')+others+' '+(others===1?'session':'sessions'));
    toggle.setAttribute('aria-expanded',String(expanded));toggle.dataset.homeFocus='group:'+family;
    toggle.onclick=()=>{if(expanded)expandedFamilies.delete(family);else expandedFamilies.add(family);renderAgents();};
    who.append(toggle);
  }
  const state=div('agentWork',div('agentState '+s,span('',stateLabel[s]||'No activity yet')));
  const at=homeTime(a);
  if(at){
    const time=el('time','',ago(at));time.title=stamp(at)+' · '+moment(at);
    time.dateTime=new Date(at).toISOString();state.firstChild.append(time);
  }
  const doing=a.now?.doing;
  if(doing&&!closed&&!a.now.live&&!a.now.receipt&&doing!=='Its program is running'&&doing!=='Its reports stopped'){
    const line=el('p','currentWork',doing);line.title=doing;state.append(line);
  }
  // A request can be outstanding while the sender does other work. Keep
  // recorded traffic distinct from a reported working or waiting state.
  if(entry&&!closed){
    const step=entry.g.events[0],sent=step.from===a.name;
    const pair=sent?'To '+nameOf(step.to):'From '+nameOf(step.from);
    const line=a.now?.live||a.now?.receipt?doing:pair+' · '+(outcomes[entry.g.state]||'Open')+' · '+ago(entry.g.updated);
    const outbound=a.now?.receipt&&returned.has(entry.g.state)?!sent:sent;
    const recent=btn('agentExchange',ic(outbound?'arrow-up-right':'reply'),line);
    recent.title=entry.title+' · '+ago(entry.g.updated);
    recent.dataset.homeFocus='thread:'+a.name;recent.onclick=()=>{if(selectTopic(entry.id))$('agentsHome').focus();};
    state.append(recent);
  }
  const status=closed?deliveryLabel('blocked'):deliveryNow(a.ownerRoute);
  status.title=a.ownerRoute?.reason||'';
  const action=btn('plain agentAsk');
  action.dataset.homeFocus='ask:'+a.name;
  if(closed){
    action.textContent='Details';action.onclick=()=>location.assign(identity.href);
  }else if(availability==='blocked'){
    action.textContent=needsConnection(a)?'Connect':'Details';
    action.onclick=()=>routeHelp(a);
  }else{
    action.append(availability==='queued'?'Queue':'Ask',ic('arrow-right'));action.onclick=()=>compose(a.name);
  }
  label(action,action.textContent+' '+nameOf(a.name));
  const row=div('agentRow',who,state,status,action);
  row.setAttribute('role','listitem');row.dataset.agent=a.name;
  return row;
}
function renderAgents(){
  if(!atHome())return;
  const focused=document.activeElement?.dataset?.homeFocus;
  const focusAgent=document.activeElement?.closest('[data-agent]')?.dataset.agent;
  const all=activityFor(rosterData?.agents||[]),ready=all.filter(a=>!isClosed(a));
  const base=includeClosed?all:ready;
  const query=$('agentFilter').value.trim().toLowerCase();
  const familiesCount=new Set(base.map(familyOf)).size,sessions=base.length-familiesCount;
  $('agentScope').textContent=base.length?familiesCount+(familiesCount===1?' agent':' agents')+(sessions?' · '+sessions+' more '+(sessions===1?'session':'sessions'):''):'';
  const pending=firstReply(ready,rosterData?.setup);
  previewExchange(pending||list.find(x=>x.g.events.some(hasRoute)),!!pending);
  $('agentTools').hidden=!all.length;
  const matches=base.filter(a=>!query||[a.name,nameOf(a.name),a.now?.doing,a.program?.label].join(' ').toLowerCase().includes(query));
  $('agentViews').replaceChildren(...views.map(([key,caption,accept])=>{
    const b=btn('agentView',caption,key==='all'?null:span('',String(matches.filter(accept).length)));
    pressed(b,key===agentView);b.dataset.homeFocus='filter:'+key;
    b.onclick=()=>{agentView=key;renderAgents();};
    return b;
  }));
  const accept=views.find(([key])=>key===agentView)[2],groups=new Map();
  const ordered=matches.filter(accept).sort(activityFirst);
  for(const a of ordered){
    const family=familyOf(a);
    if(!groups.has(family))groups.set(family,[]);
    groups.get(family).push(a);
  }
  // Fold only redundant inactive sessions. Neither the family nor its
  // canonical address can pull an older row ahead of a newer sibling.
  const rows=[],grouped=[],toggles=new Map(),hidden=new Set();
  if(!query)for(const [family,members] of groups){
    const extra=members.slice(1).filter(a=>a.name!==family&&!activeState(a.now?.state));
    if(!extra.length)continue;
    grouped.push(family);
    if(extra.some(a=>a.name===focusAgent))expandedFamilies.add(family);
    const expanded=expandedFamilies.has(family);
    toggles.set(members[0],{family,others:extra.length,expanded});
    if(!expanded)for(const a of extra)hidden.add(a);
  }
  for(const a of ordered)if(!hidden.has(a))rows.push(agentRow(a,toggles.get(a)));
  if(!rows.length&&rosterFailed){
    const retry=btn('plain','Retry');retry.onclick=()=>refreshAgents(true);
    rows.push(div('agentEmpty',p('Keep the hub running to see your agents.'),retry));
  }else if(!rows.length&&all.length){
    const reset=btn('plain','Show all agents');
    reset.onclick=()=>{agentView='all';includeClosed=true;$('agentFilter').value='';renderAgents();};
    rows.push(div('agentEmpty',p('No agents match this view.'),reset));
  }
  if(rows[0]?.classList.contains('agentEmpty'))rows[0].setAttribute('role','listitem');
  $('agentList').replaceChildren(...rows);
  const expand=$('expandAgents'),closed=$('seeClosed'),count=all.length-ready.length;
  $('homeFooter').hidden=!grouped.length&&!count;
  expand.hidden=!grouped.length;closed.hidden=!count;
  const expanded=grouped.every(f=>expandedFamilies.has(f));
  expand.textContent=expanded?'Collapse sessions':'Show all sessions';
  expand.onclick=()=>{for(const f of grouped)if(expanded)expandedFamilies.delete(f);else expandedFamilies.add(f);renderAgents();};
  closed.textContent=(includeClosed?'Hide ':'Show ')+count+' closed';pressed(closed,includeClosed);
  if(focused){
    const controls=[...$('home').querySelectorAll('[data-home-focus]')];
    const keep=key=>controls.find(x=>x.dataset.homeFocus===key);
    (keep(focused)||keep('profile:'+focusAgent)||keep('filter:'+agentView))?.focus({preventScroll:true});
  }
}
$('agentsHome').onclick=()=>openHome();
$('autoHelp').onclick=showAutoHelp;
$('agentFilter').oninput=renderAgents;
$('seeClosed').onclick=()=>{includeClosed=!includeClosed;renderAgents();};
