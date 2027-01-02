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
      // Replacing the SVG here cancels the handoff that just started.
      if(meshOpen()){
        const titles=new Map(next.map(item=>[item.id,item.title]));
        for(const row of $('meshLog').querySelectorAll('[data-thread]')){
          const topic=row.querySelector('.netTopic'),title=titles.get(row.dataset.thread)??'';
          if(topic.textContent!==title)topic.textContent=title;
        }
      }
    }
  }
}
const activeState=s=>s==='working'||s==='waiting';
const ownerStatus=a=>a.ownerRoute?.status||'blocked';
const listening=a=>!!a?.peerListeners?.length;
const needsListener=a=>a.ownerRoute?.code==='listener_required';
const listenerLabel=a=>listening(a)?'Listening for agents':'Needs listener';
const needsConnection=a=>!listening(a)&&!needsListener(a)&&(a.ownerRoute?.code==='unavailable'||(!!a.program&&!a.program.connected&&!a.answers&&ownerStatus(a)==='blocked'));
const isClosed=a=>!listening(a)&&!needsListener(a)&&(!!a.program?.ended||a.now?.state==='ended');
const discoveredOnly=a=>a.program&&!a.program.connected&&needsConnection(a)&&!activeState(a.now?.state);
const rankRoute=a=>['automatic','queued','check-in','blocked'].indexOf(ownerStatus(a));
const orderAgents=(a,b)=>rankRoute(a)-rankRoute(b)||nameOf(a.name).localeCompare(nameOf(b.name),undefined,{numeric:true});
// Worker heartbeats show availability. Always sort by the activity clock shown on the row.
function homeTime(a){
  const now=a.now;
  const heartbeat=now?.from==='check'&&(now.state==='silent'||(now.state==='seen'&&now.at===a.checkedAt));
  const contact=a.lastSeen!==a.workerHeartbeat?a.lastSeen:null;
  return Date.parse((!heartbeat&&now?.at)||contact)||0;
}
const activityFirst=(a,b)=>homeTime(b)-homeTime(a)||Number(b.now?.state==='working')-Number(a.now?.state==='working')||a.name.localeCompare(b.name,undefined,{numeric:true});
let rosterData=null,rosterAt=0,rosterPending=false,rosterFailed=false,rosterDigest='';
let attention=null,attentionPending=false,attentionFailed=false;
const expandedSections=new Set();

function openHome({remember=true}={}) {
  if($('big').open)$('big').close();
  if(meshOpen())exitMesh();
  halt();stopLiveSteps();following=false;incoming=0;active='';story=null;selected=null;
  $('home').hidden=false;$('main').hidden=true;
  $('shell').classList.add('showHome');
  if(remember)history.replaceState(null,'','#home');
  navState(false);
  pressed($('agentsHome'),true);
  document.title='Now · AgentMesh';
  drawList();showStatus();renderAgents();refreshAgents(true);
}
function leaveHome(){
  if(!atHome())return;
  $('home').hidden=true;$('main').hidden=false;
  $('shell').classList.remove('showHome');
  pressed($('agentsHome'),false);navState(!compact.matches);
}
function homeStatus(){
  const status=$('agentSync');
  status.textContent=rosterFailed?(rosterAt?'Agent updates paused · Last check '+moment(rosterAt):'Waiting for the hub'):
    attentionFailed?'Could not check for requests that need you.':rosterAt?'':'Checking the hub…';
  status.classList.toggle('offline',rosterFailed||attentionFailed);
}
// Only real owner decisions and checks requesting review belong here. Ignore
// advisory findings, agent prompts, evidence, and private room text.
function ownerActions({tasks,checks}){
  const items=tasks.filter(t=>t.waiting_for).map(t=>({
    id:'task:'+t.task_id,agent:t.target,at:Date.parse(t.updated_at),thread:t.thread_id,
    link:'#/t/'+t.thread_id,action:t.waiting_for.kind==='approval'?'Review approval':'Answer question'
  }));
  const total=items.length+(checks?.review||0);
  for(const w of checks?.items||[])items.push({
    id:'check:'+w.id,agent:w.target,at:w.updated,thread:w.id,link:'#/work/'+w.id,
    action:({answered:'Review answer',received:'Verify evidence',blocked:'Review blocked check'})[w.state]||'Review pending check'
  });
  return {items:items.sort((a,b)=>b.at-a.at),total};
}
async function refreshAttention(){
  if(attentionPending)return;
  attentionPending=true;
  try{
    const next=ownerActions(await api('/api/attention',undefined,false));
    if(attentionFailed||JSON.stringify(attention)!==JSON.stringify(next)){
      attentionFailed=false;attention=next;renderAgents();
    }
  }catch{
    if(!attentionFailed){attentionFailed=true;attention=null;renderAgents();}
  }finally{attentionPending=false;homeStatus();}
}
function refreshAgents(force=false) {
  if((!atHome()&&rosterAt&&!$('rosterAgents'))||rosterPending||(!force&&Date.now()-rosterAt<4000))return;
  if(atHome())refreshAttention();
  rosterPending=true;
  api('/api/agents',undefined,false).then(data=>{
    if(!Array.isArray(data.agents))throw Error('Agent list unavailable.');
    data.agents=data.agents.filter(a=>a.name!=='owner'&&a.name!=='agentmesh');
    const first=!rosterAt,restored=rosterFailed;
    rosterData=data;rosterAt=Date.now();rosterFailed=false;
    noteHarnesses(data.agents.map(a=>a.harness==='native-antigravity'?{...a,harness:'agy'}:a));
    if(first&&frame){drawList();if(meshOpen())drawMesh();else if(story)graph(false);}
    const digest=JSON.stringify([data.setup,data.agents.map(a=>[a.name,a.now,a.ownerRoute,a.peerListeners,a.program,a.lastSeen,a.health]),Math.floor(rosterAt/30000)]);
    if(force||restored||digest!==rosterDigest){rosterDigest=digest;renderAgents();refreshRosterRows(data.agents);}
    else for(const t of $('agentList').querySelectorAll('time'))t.textContent=ago(Date.parse(t.dateTime));
  }).catch(err=>{
    console.warn('AgentMesh agent refresh failed',err.name);
    if(!rosterFailed){rosterFailed=true;renderAgents();}
  }).finally(()=>{rosterPending=false;homeStatus();});
}
function showAutoHelp(){
  const find=btn('plain','Connect agents');find.onclick=()=>roster();
  sheet('Automatic replies',
    p('Automatic sends your question to a listening session or a worker. Busy agents can queue requests. Check-in leaves the question in the recipient’s inbox.'),
    head('Enable local workers'),
    p('Let supported, signed-in agents answer in read-only mode. Replies use your model quota. Stop the hub when it’s idle, then run this in a terminal.'),
    el('code','snippet','agentmesh up --auto-reply'),
    p('Listening for agents means a connection accepts requests from eligible peers. Choose the sender and recipient in Ask to check that exact route.'),find);
}
// A forum thread can hold several independent requests. Only a return to
// the exact sender on the exact parent settles that leg. Keep the original
// entry intact for opening the selected event in Conversations.
function homeExchanges(){
  const rows=[];
  for(const entry of list){
    const {g}=entry,first=g.events[0];
    if(g.type!=='post'||first.kind==='reply'||g.partial){
      rows.push({...entry,first,state:g.state,updated:g.updated});
      continue;
    }
    for(const ask of g.events){
      if(!['request','handoff'].includes(ask.kind))continue;
      const replies=g.events.filter(e=>e.kind==='reply'&&e.parent===ask.k&&e.from===ask.to&&e.to===ask.from);
      const received=replies.length&&g.events.findLast(e=>e.kind==='received'&&e.from===ask.from&&replies.some(r=>r.k===e.parent));
      const end=received||replies.at(-1)||g.events.findLast(e=>e.parent===ask.k&&['failed','unconfirmed','handoff'].includes(e.kind));
      if(end?.kind==='handoff')continue;
      const state=received?'delivered':replies.length?'answered':end?.kind||(ask.picked?'picked':'sent');
      const eventId=end?.k||(ask.picked?'p'+ask.post:ask.webhookAcceptedAt?'w'+ask.post:ask.k);
      rows.push({...entry,first:ask,state,eventId,updated:end?.at||ask.picked||ask.webhookAcceptedAt||ask.at});
    }
  }
  return rows.sort((a,b)=>b.updated-a.updated);
}
function firstReply(agents,setup){
  const panel=$('firstReply');
  const started=list.some(({g})=>g.type==='post'&&g.events[0].kind==='request'&&
    frame.checked-g.updated<(g.events[0].from==='owner'?86400000:3600000));
  panel.hidden=!setup||!!setup.answered||started||rosterFailed;
  if(panel.hidden){panel.replaceChildren();return;}
  const title=el('h2'),description=p(''),next=btn('solid');
  const recipient=agents.find(a=>needsListener(a)&&listening(a))||agents.find(needsListener);
  title.id='firstTitle';next.id='welcomeAgents';next.dataset.homeFocus='start';
  if(setup.connected&&agents.some(a=>ownerStatus(a)!=='blocked')){
    title.textContent='Ask your first question';
    description.textContent=setup.connected>1?'Send it yourself, or choose which agent should ask another.':'You can ask now. Connect a second agent for agent-to-agent requests.';
    next.textContent=setup.connected>1?'Choose recipient':'Connect another agent';
    next.onclick=()=>setup.connected>1?compose():roster();
  }else if(recipient){
    const sender=agents.some(a=>a!==recipient&&a.name!=='owner'&&!needsConnection(a));
    title.textContent='Ask from another agent';
    description.textContent=listening(recipient)?nameOf(recipient.name)+' is listening for agents.': 'Ask '+nameOf(recipient.name)+' to listen for new AgentMesh questions.';
    next.textContent=sender?'Choose sender':'Connect a sender';
    next.onclick=()=>sender?compose(recipient.name):roster();
  }else{
    title.textContent=agents.length?'Connect a running agent':'Connect your first agent';
    description.textContent=agents.length?'Choose an app, add AgentMesh, then restart the app and ask it to check its inbox.':'Open an agent on this computer, then find it here. Once connected, it can ask other agents and return answers.';
    next.textContent='Connect agents';next.onclick=()=>roster();
  }
  panel.replaceChildren(div('',title,description),next);
}
function openConversation(entry){
  tab='all';clearFilters();
  const step=entry.eventId?toStory(entry).events.findIndex(e=>e.id===entry.eventId):undefined;
  if(!selectTopic(entry.id,{step}))return;
  if(step>0)go(step,{focus:true,animate:false});
  drawList();
  const title=$('subject');title.tabIndex=-1;title.focus({preventScroll:true});
}
function activityFor(agents,exchanges){
  const work=new Map(),latest=new Map();
  for(const entry of exchanges){
    const {first,state,updated}=entry;
    if(!first.from||!first.to)continue;
    for(const who of [first.from,first.to])if(!latest.has(who))latest.set(who,entry);
    if(frame.checked-updated>=3600000||!['working','picked'].includes(state))continue;
    if(!work.has(first.to))work.set(first.to,{entry,peer:first.from,state:'working',at:updated});
    if(!work.has(first.from))work.set(first.from,{entry,peer:first.to,state:'waiting',at:first.at});
  }
  return agents.map(a=>{
    const live=!isClosed(a)&&work.get(a.name);
    // Keep a fresher session report, including its own project and goal. Never
    // attach an unrelated historical exchange to work as a current peer.
    const reported=activeState(a.now?.state);
    const now=live&&(!reported||live.at>=homeTime(a))?
      {state:live.state,at:new Date(live.at).toISOString(),doing:live.entry.title,from:'receipt'}:a.now;
    return {...a,now,live,entry:live?.entry||(!reported&&latest.get(a.name))};
  });
}
function homeClock(at){
  if(!at)return null;
  const time=el('time','',ago(at));time.title=stamp(at)+' · '+moment(at);
  time.dateTime=new Date(at).toISOString();return time;
}
function agentRow(a){
  const name=nameOf(a.name),closed=isClosed(a),state=closed?'ended':a.now?.state;
  const live=activeState(state);
  const label=live?(state==='waiting'?'Waiting':'Working'):closed?'Closed':
    !listening(a)&&(a.health==='offline'||state==='silent')?'Offline':state==='open'?'Session open':
    state==='running'?'Running':state==='idle'?'Idle':homeTime(a)?'Last seen':'No activity yet';
  const identity=span('agentIdentity',avatar(a.name),el('b','',name));
  const info=span('agentWork');
  if(live){
    const doing=a.now.doing||'';
    const session=a.now.from==='sessions'&&a.sessions?.find(s=>s.state===state&&s.at===a.now.at);
    const project=session?.project==='chat without a project'?'a chat':session?.project;
    const prefix='Working in '+project+': ';
    const detail=project&&doing.startsWith(prefix)?doing.slice(prefix.length):'';
    const line=span('currentWork',detail||doing);
    line.title=doing;info.append(line);
    if(detail&&project!=='a chat')info.append(span('taskRef',project));
    if(a.live){
      const peer=nameOf(a.live.peer);
      const contact=a.live.state==='working'?'Answering '+peer:'Waiting for '+peer;
      info.append(span('agentPeer',ic(a.live.state==='working'?'reply':'arrow-up-right'),contact));
    }
  }
  const delivery=ownerStatus(a);
  if(!closed&&(listening(a)||delivery!=='automatic')){
    const text=listening(a)||needsListener(a)?listenerLabel(a):delivery==='check-in'?'Check-in only':delivery==='queued'?'Queue only':needsConnection(a)?'Not connected':'Cannot receive';
    const note=span('routeException',text);note.title=hint(a);info.append(note);
  }
  const status=span('agentState '+state,span('',label),homeClock(homeTime(a)));
  const action=btn('feedRow',identity,info,status,ic('chevron-right'));
  action.dataset.homeFocus='agent:'+a.name;
  if(a.entry){
    action.title='Open '+a.entry.title;action.onclick=()=>openConversation(a.entry);
  }else if(live||closed){
    action.title='View sessions for '+name;
    action.onclick=()=>location.assign('/board#/a/'+encodeURIComponent(a.name));
  }else if(delivery==='blocked'&&!needsListener(a)){
    action.title='Connection details for '+name;action.onclick=()=>routeHelp(a);
  }else{
    action.title='Start a conversation with '+name;action.onclick=()=>compose(a.name);
  }
  const row=el('li','agentRow',action);row.dataset.agent=a.name;return row;
}
function ownerRow(item){
  const name=nameOf(item.agent),title=localTitles.get(item.thread);
  const link=el('a','feedRow',span('agentIdentity',avatar(item.agent),el('b','',name)),
    span('agentWork',span('currentWork',item.action),span('taskRef',title||'Thread #'+item.thread)),
    span('agentState',homeClock(item.at)),ic('chevron-right'));
  link.href='/board'+item.link;link.dataset.homeFocus=item.id;
  return el('li','decisionRow',link);
}
function exchangeRow(entry){
  const {first,state,updated}=entry;
  // Preserve the direction of the original request. A cancellation, a failed
  // delivery or a request for input never counts as a returned answer.
  const pair=span('pair',span('',nameOf(first.from)),ic('arrow-right'),span('sr',' to '),span('',nameOf(first.to)));
  const result=entry.overdue?'No recent update':first.to==='owner'&&state==='sent'?'Sent to you':progressLabel(state,first)||'Recorded';
  const status=span('agentState',span('',result),homeClock(updated));
  const action=btn('feedRow',pair,span('currentWork',entry.title),status,ic('chevron-right'));
  action.dataset.homeFocus='thread:'+entry.id+':'+first.k;action.title='Open '+entry.title;
  action.onclick=()=>openConversation(entry);
  const row=el('li','exchangeRow',action);row.dataset.state=state;return row;
}
// Keep disclosure state and keyboard focus stable through live refreshes.
function feedGroup(id,title,items,row,limit=Infinity,more=null){
  if(!items.length)return null;
  const header=el('h2','groupTitle',span('',title));
  header.id=id+'Title';
  const section=el('section','feedGroup',header);
  section.id=id;section.setAttribute('aria-labelledby',header.id);
  const folded=limit===0,expanded=expandedSections.has(id);
  if(items.length>limit){
    const text=folded?title:expanded?'Show fewer':'Show more';
    const toggle=btn('disclose',text,ic(expanded?'chevron-down':'chevron-right'));
    toggle.dataset.homeFocus='toggle:'+id;toggle.setAttribute('aria-expanded',String(expanded));
    toggle.onclick=()=>{
      if(expanded)expandedSections.delete(id);else expandedSections.add(id);
      renderAgents();
    };
    if(folded)header.replaceChildren(toggle);else header.append(toggle);
  }
  if(more)header.append(more);
  if(!folded||expanded)section.append(el('ul','',...items.slice(0,expanded?undefined:limit).map(row)));
  return section;
}
function renderAgents(){
  if(!atHome())return;
  const focused=document.activeElement?.dataset?.homeFocus;
  const exchanges=homeExchanges();
  const all=activityFor(rosterData?.agents||[],exchanges).sort(activityFirst);
  firstReply(all.filter(a=>!isClosed(a)),rosterData?.setup);
  $('agentTools').hidden=!all.length&&!list.length;
  const query=$('agentFilter').value.trim().toLowerCase();
  const matches=(...fields)=>!query||fields.join(' ').toLowerCase().includes(query);
  const agents=all.filter(a=>matches(a.name,nameOf(a.name),a.program?.label,a.now?.doing));
  const active=[],others=[],offline=[],unconnected=[];
  for(const a of agents){
    if(activeState(a.now?.state)&&!isClosed(a))active.push(a);
    else if(listening(a)||needsListener(a))others.push(a);
    else if(discoveredOnly(a)){if(query)unconnected.push(a);}
    else if(isClosed(a)||a.health==='offline'||a.now?.state==='silent')offline.push(a);
    else if(ownerStatus(a)==='blocked')unconnected.push(a);
    else others.push(a);
  }
  const decisions=(attention?.items||[]).filter(i=>matches(i.agent,nameOf(i.agent),i.action,'#'+i.thread,localTitles.get(i.thread)));
  const more=attention?.total>decisions.length&&!query?boardLink('View all','#/attention'):null;
  const review=new Set(decisions.map(i=>i.thread));
  const pending=[],stopped=[],recent=[];
  for(const entry of exchanges){
    const {first,state,g}=entry,age=frame.checked-entry.updated;
    if(!matches(entry.title,first.from,first.to,nameOf(first.from),nameOf(first.to)))continue;
    if(review.has(g.thread)&&['work','task'].includes(g.type))continue;
    if(age>86400000)continue;
    if(returned.has(state)||state==='canceled')recent.push(entry);
    else if(needs.has(state))stopped.push(entry);
    // A directed post can be a courtesy copy or a scheduled check-in. A
    // missing reply alone is not evidence that an agent stopped working.
    else if(age>=3600000){
      if(g.type!=='post'||state==='picked'||first.from==='owner')stopped.push({...entry,overdue:true});
    }
    else if(!active.some(a=>a.live?.entry===entry))pending.push(entry);
  }
  const sections=[
    feedGroup('needsYou','Needs you',more?decisions.slice(0,3):decisions,ownerRow,3,more),
    feedGroup('inProgress','In progress',active,agentRow),
    feedGroup('awaiting','Waiting',pending,exchangeRow,3),
    feedGroup('stopped','Stalled or interrupted',stopped,exchangeRow,2),
    feedGroup('recent','Recent outcomes',recent,exchangeRow,4),
    feedGroup('available',active.length?'Other agents':'Agents',others,agentRow,query||!active.length&&!recent.length?Infinity:0),
    feedGroup('offline','Offline',offline,agentRow,query?Infinity:0),
    feedGroup('unconnected','Cannot receive messages',unconnected,agentRow,query?Infinity:0)
  ].filter(Boolean);
  if(!query&&!active.length&&!pending.length&&!decisions.length&&rosterData?.setup?.answered&&
     !rosterFailed&&!attentionFailed&&feedHealthy()&&sections.length){
    sections.unshift(el('p','quietNow','No active work reported.'));
  }
  if(!sections.length&&rosterFailed){
    const retry=btn('plain','Retry');retry.onclick=()=>refreshAgents(true);
    sections.push(div('agentEmpty',p('Keep the hub running to see your agents.'),retry));
  }else if(!sections.length&&query){
    const reset=btn('plain','Clear search');
    reset.onclick=()=>{$('agentFilter').value='';renderAgents();$('agentFilter').focus();};
    sections.push(div('agentEmpty',p('No matching agents or projects.'),reset));
  }else if(!sections.length&&rosterData?.setup?.answered){
    const history=btn('plain','View conversations');history.onclick=()=>$('threadsView').click();
    sections.push(div('agentEmpty',p('No recent activity.'),history));
  }
  $('agentList').replaceChildren(...sections);
  if(focused){
    const keep=[...$('home').querySelectorAll('[data-home-focus]')].find(b=>b.dataset.homeFocus===focused);
    (keep||$('homeTitle')).focus({preventScroll:true});
  }
}
$('agentsHome').onclick=()=>openHome();
$('agentFilter').oninput=renderAgents;
