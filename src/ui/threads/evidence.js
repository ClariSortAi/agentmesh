// The display package never imports this file. Treat peer text as untrusted
// text, even when the caller has verified the underlying observation.
async function ownerRead(pane,path,show) {
  try {
    const data=await api(path,undefined,false);
    if(pane.isConnected)show(data);
  } catch(err) {
    if(!pane.isConnected)return;
    const unlock=err.code==='sign_in',retry=btn('plain',unlock?'Sign in for details':'Try again');
    retry.onclick=async()=>{
      retry.disabled=true;
      try {
        if(unlock)await signIn();
        await ownerRead(pane,path,show);
      }catch(e){retry.disabled=false;retry.textContent=e.message;}
    };
    pane.replaceChildren(p(err.message),retry);
  }
}

function showEvidence(g) {
  const prior=$('localEvidence');
  if(prior?.dataset.key===g.key)return;
  prior?.remove();
  const pane=el('section','evidencePanel');
  pane.id='localEvidence';
  pane.dataset.key=g.key;
  pane.setAttribute('aria-label','Latest local evidence');
  const intro=$('root').querySelector('.rootText');
  const meta=$('root').querySelector('.recordNote');
  meta.after(pane);
  $('subject').textContent=story.topic;
  ownerRead(pane,'/api/conversations/'+g.key,d=>{
    if(!story || selectedExchange().key!==g.key || g.key!==d.key)return;
    if(g.updated!==d.updated) {
      pane.replaceChildren(p('This exchange just changed. Refreshing…'));
      poll();return;
    }
    const [first]=g.events;
    const summary=div('evidenceSummary');
    const put=(caption,value,id,kind='')=>{
      if(!value)return;
      const ref=id?boardLink('#'+id,'#/t/'+g.thread+'/'+id):null;
      const body=el('p','evidenceText',value);
      const item=div('evidenceLine '+kind,div('evidenceCaption',caption,ref),body);
      if(value.length>320){
        const more=btn('readRoute','Show more');
        body.classList.add('short');
        more.setAttribute('aria-expanded','false');
        more.onclick=()=>{
          const short=body.classList.toggle('short');
          more.textContent=short?'Show more':'Show less';
          more.setAttribute('aria-expanded',String(!short));
        };
        item.append(more);
      }
      summary.append(item);
    };
    const note=text=>summary.append(el('p','evidenceHint',text));
    let title=d.title;
    const heading=div('evidenceHeading',ic('lock'),'Latest on this computer');
    if(g.type==='work'){
      heading.append(boardLink('Check #'+g.thread,'#/work/'+g.thread));
      if(g!==story.record)heading.append(span('',nameOf(first.from)+' → '+nameOf(first.to)));
    }
    if(d.type==='post'){
      title=d.standalone?.title||d.pairs[0]?.request.title;
      if(d.route&&Object.hasOwn(delivery,d.route.status)){
        const via=({'grok-webhook':'Grok Bot webhook','mcp-events':'MCP Events','mcp-webhook':'MCP Events webhook',terminal:'Terminal',receive:'Connected client',codex:'Codex session','claude-code':'Claude Code session'})[d.route.listener];
        heading.replaceChildren(d.route.transport||via||'Original delivery');
        if(d.route.status==='queued')heading.append(span('delivery queued',ic('clock-3'),'Queued at send'));
        else if(d.route.listener!=='receive'||d.route.status!=='automatic')heading.append(deliveryLabel(d.route.status));
      }
      if(d.standalone){
        put('Reply from '+nameOf(d.standalone.from),d.standalone.body,d.standalone.post);
        note('This reply has no matching directed request in this view.');
      }
      for(const {request:q,answers,omitted} of d.pairs){
        put(nameOf(q.from)+' asked '+nameOf(q.to),q.body,q.post);
        const accepted=q.post===first.post&&d.route?.webhookAcceptedAt;
        if(accepted)note('Webhook accepted at '+moment(accepted)+'.');
        if(omitted)note('Showing the last three replies. Open the thread for earlier ones.');
        for(const a of answers)put(nameOf(a.from)+' replied',a.body,a.post,'answer');
        if(!answers.length){
          const original=q.post===first.post;
          if(original&&d.state==='failed')note('Automatic reply failed. Check the agent before retrying.');
          else if(original&&d.state==='unconfirmed')note(first.picked?'The recipient picked this up. The reporting window ended without a confirmed answer.':'The reporting window ended without a pickup or reply.');
          else if(original&&first.picked)note(nameOf(q.to)+' picked up #'+q.post+'. No reply yet.');
          else if(accepted)note('Waiting for '+nameOf(q.to)+' to open the request.');
          else if(original&&d.route?.status==='check-in')note('Waiting for '+nameOf(q.to)+' to check its inbox.');
          else if(original&&d.route?.status==='queued')note(first.queued==='poll'?'Waiting for '+nameOf(q.to)+' to check for questions.':'Waiting for '+nameOf(q.to)+' to pick up the question.');
          else note('No reply from '+nameOf(q.to)+' linked to #'+q.post+'.');
        }
      }
      if(d.omitted)note('Open the full thread for the remaining requests.');
      const read=$('ending').querySelector('.readOriginals');
      if(read&&!d.omitted&&!d.pairs?.some(pair=>pair.omitted))read.hidden=true;
      $('ending').querySelector('.quietState')?.remove();
      $('replies').textContent='Delivery history';
    }else if(d.type==='work'){
      put('Checked by '+nameOf(first.from),d.decision,d.verified,'checked');
      put('Question · Round '+d.round,d.question,g.thread);
      put('Current instructions',d.instructions,d.request);
      put('What to check',d.criterion);
      put(nameOf(first.to)+' answered',d.result,d.answer,'answer');
      put('Evidence supplied',d.evidence,undefined,'support');
      for(const f of d.findings||[])put((f.blocked?'Blocked · ':'')+(f.title||'Item '+f.item),f.note);
      put('Blocked',d.blocked);
      if(['stale','canceled'].includes(d.state))note('Earlier answers are historical. This check is no longer current.');
      else if(!d.result&&!d.blocked){
        note('Waiting for an answer for this round.');
        if(d.state==='pending')summary.append(boardLink('Get pickup instructions','#/work/'+g.thread));
      }
      else if(d.result&&!d.evidence)note('The answer has no attached evidence.');
      else if(d.evidence&&!d.decision)note('The caller has not verified this answer.');
      const version=el('code','',d.version);
      summary.append(div('evidenceVersion','Version ',version));
    }else if(d.type==='task'){
      put('Requested by '+nameOf(first.from),d.prompt,d.request);
      put(d.state==='failed'?'Failure reported':d.answer?'Result from '+nameOf(first.to):'Task record',d.result,d.answer,'answer');
      put(d.reason==='approval'?'Approval needed':'Waiting for input',d.waiting);
      for(const name of d.artifacts)put('Attachment',name,undefined,'support');
      if(!d.result&&!d.waiting)note(d.state==='canceled'?'Task canceled.':'No result recorded.');
    }else if(d.review){
      put('Review excerpt · '+nameOf(first.to),d.review.excerpt,undefined,'answer');
      const details=el('details','evidenceFile',el('summary','',d.review.source),el('code','','Recorded SHA-256 · '+d.review.sha256));
      summary.append(details);
      note('Saved with the review. This view does not recheck the file or verify the finding.');
    }else note(d.state==='delivered'?'Delivery confirmed. No local review excerpt is available.':'Only connector activity is available so far.');
    if(title&&g===story.record)$('subject').textContent=title;
    if(title&&g!==story.record)summary.prepend(head(title));
    intro.hidden=true;
    pane.replaceChildren(heading,summary);
  });
}

function coveragePicker(data){
  const selected=new Set(data.expect?.agents);
  const names=[...new Set([...selected,...data.agents,...data.registered])];
  const choices=div('routeChoices');
  const windowHours=el('select');
  windowHours.append(option('Available history',''),option('Last hour','1'),option('Last 24 hours','24'),option('Last 7 days','168'));
  if(data.since){
    const hours=String((data.checked-data.since)/3600000);
    if(![...windowHours.options].some(o=>o.value===hours))windowHours.append(option('Last '+hours+' hours',hours));
    windowHours.value=hours;
  }
  const apply=btn('solid','Check directions'), reset=btn('quiet','Reset'), hint=p('');
  const update=()=>{
    const n=selected.size;
    apply.disabled=n===1||n>32;
    hint.textContent=n>32?'Choose up to 32 agents.':n===1?'Choose at least one more agent.':n?
      n+' agents · '+(n*(n-1))+' directions':'Showing only routes with activity. Select agents to include missing directions.';
  };
  for(const name of names){
    const button=btn('routeName',name);
    button.setAttribute('aria-label',name);
    pressed(button,selected.has(name));
    button.onclick=()=>{
      if(!selected.delete(name))selected.add(name);
      pressed(button,selected.has(name));update();
    };
    choices.append(button);
  }
  update();
  apply.onclick=()=>{
    const query=new URLSearchParams();
    if(selected.size)query.set('expect',[...selected].join(','));
    if(windowHours.value)query.set('hours',windowHours.value);
    showCoverage('#coverage?'+query);
  };
  reset.onclick=()=>showCoverage();
  const label=data.expect?selected.size+' agents · '+selected.size*(selected.size-1)+' directions':'Choose agents';
  return el('details','routePicker',el('summary','',label+' · '+windowHours.selectedOptions[0].text),
    choices,hint,field('Requests opened in',windowHours),p('A new reply does not move an older request into this window.'),div('dialogActions',reset,apply));
}

async function openCoverageRecord(id){
  // A direct link can load the coverage matrix before the first traffic snapshot.
  if(!list.some(t=>t.id===id))await poll();
  if(!$('sheet').open)return;
  if(!selectTopic(id)){toast('This exchange left the history window.');return;}
  $('sheet').close();
  if(compact.matches)closeNav();
  $('main').scrollTo(0,0);
}

async function askForRoute(from,to,entry){
  const pane=loading('Ask an agent');
  const back=btn('quiet','Back to directions');
  back.onclick=()=>showCoverage(entry);
  try{
    const {agents}=await api('/api/agents');
    if(!pane.isConnected)return;
    if([from,to].every(n=>agents.some(a=>a.name===n))){
      pane.replaceChildren(back,askInHarness(agents,{from,to}));
      $('handoffBody').focus();
    } else {
      const connect=btn('plain','Connect agents');
      connect.onclick=()=>roster();
      pane.replaceChildren(back,p('Both agents need to join the board first.'),connect);
    }
  }catch(err){pane.replaceChildren(back,p(err.message));}
}

function coverageExample(row){
  return row?.roundTrip?.key||row?.examples.verified||row?.examples.review||row?.examples.sourced||row?.examples.received||row?.examples.answered||row?.examples.requests;
}

function coverageGrid(data,entry){
  if(!data.expect)return;
  const {agents}=data.expect;
  const rows=new Map(data.routes.map(r=>[r.from+'>'+r.to,r]));
  const table=el('table','directionTable');
  table.setAttribute('aria-label','Sender down the left, recipient across the top');
  const top=el('tr','',el('th','','Sender ↓'));
  for(const name of agents)top.append(el('th','',name));
  table.append(el('thead','',top));
  const body=el('tbody');
  for(const from of agents){
    const line=el('tr','',el('th','',from));
    for(const to of agents){
      if(from===to){line.append(el('td','sameAgent','–'));continue;}
      const row=rows.get(from+'>'+to),key=coverageExample(row);
      const trip=row?.roundTrip;
      const [level,caption,description]=trip?['timed',trip.confirmedMs<60000?(trip.confirmedMs/1000).toFixed(1)+'s':spanTime(trip.confirmedMs),
        (trip.transport?trip.transport+' · ':'')+'Request #'+trip.request+' · Picked up in '+spanTime(trip.pickupMs)+' · Reply #'+trip.answer+' in '+spanTime(trip.answerMs)+' · Caller confirmed in '+spanTime(trip.confirmedMs)]:
        row?.verified?['confirmed','✓ '+key.slice(1),'Caller verified check #'+key.slice(1)]:
        row?.sourced?['sourceGiven','Source','Inspect recorded evidence']:
        row?.received?['returned','Received','Open the caller’s receipt']:
        row?.answered?['returned','Reply','Inspect a matching reply']:
        row?['requested','Sent','Inspect a request without a matching reply']:
        ['unseen','Ask','No request in this view. Prepare a question'];
      const button=label(btn(level,caption),caption+' · '+from+' to '+to+' · '+description);
      button.title=description;
      button.onclick=()=>key?openCoverageRecord(key):askForRoute(from,to,entry);
      line.append(el('td','',button));
    }
    body.append(line);
  }
  table.append(body);
  const region=div('directionScroll',table);
  region.tabIndex=0;
  const grid=el('details','directionGrid',el('summary','','Sender and recipient'),
    p('Read across each row. Times run from request to caller confirmation. Select a time to inspect the exchange.'),region);
  grid.open=!phone.matches;
  return grid;
}

function coverageGaps(data,entry){
  const missing=data.delivery?.missing;
  if(!missing?.length)return;
  const list=div('routeGaps');
  for(const {from,to} of missing){
    const row=data.routes.find(r=>r.from===from&&r.to===to);
    const why=!row?'No request in this view':row.received?'No receiver pickup confirmed':row.answered?'Awaiting caller confirmation':'No matching reply';
    const start=label(btn('plain','Ask'), 'Ask '+from+' to ask '+to);
    start.onclick=()=>askForRoute(from,to,entry);
    const example=coverageExample(row);
    const open=example?label(btn('quiet','Inspect'),'Inspect '+from+' to '+to):null;
    if(open)open.onclick=()=>openCoverageRecord(example);
    list.append(div('rosterRow',div('agentBlurb',el('b','',from+' → '+to),span('',why)),open,start));
  }
  const details=el('details','routePicker',el('summary','',missing.length+(missing.length===1?' unconfirmed direction':' unconfirmed directions')),list);
  details.open=missing.length<=4;
  return details;
}

function showCoverage(entry='#coverage'){
  const pane=loading('Evidence by route');
  const params=new URLSearchParams(entry.split('?')[1]);
  ownerRead(pane,'/api/coverage?'+params,data=>{
    const {routes,total,expect}=data;
    const refresh=btn('quiet','Refresh');
    refresh.onclick=()=>showCoverage(entry);
    const link=btn('quiet','Copy local link');
    link.onclick=async()=>{
      const share=new URLSearchParams();
      if(expect)share.set('expect',expect.agents.join(','));
      if(data.since)share.set('hours',(data.checked-data.since)/3600000);
      const url=location.origin+'/#coverage'+(share.size?'?'+share:'');
      try{await navigator.clipboard.writeText(url);link.textContent='Copied';}
      catch{link.replaceWith(el('code','snippet',url));}
    };
    const checked=new Date(data.checked).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'});
    const table=el('table','coverageTable');
    table.append(el('thead','',el('tr','',...['Route','Sent','Reply','Sourced','Received','Verified'].map(k=>el('th','',k)))));
    const body=el('tbody','');
    for(const r of routes){
      const direction=el('th','',nameOf(r.from),' → ',nameOf(r.to));
      if(r.roundTrip?.transport)direction.append(span('routeTransport',r.roundTrip.transport));
      const row=el('tr','',direction);
      for(const k of ['requests','answered','sourced','received','verified']){
        const id=r.examples[k];
        const cell=el('td','',r[k]?'':'–');
        if(id){
          const b=label(btn('quiet',String(r[k])),r[k]+' '+k+' · '+r.from+' to '+r.to+' · Open an example');
          b.onclick=()=>openCoverageRecord(id);
          cell.append(b);
        }
        row.append(cell);
      }
      body.append(row);
    }
    table.append(body);
    const pending=routes.find(r=>r.examples.review)?.examples.review;
    const review=pending?btn('quiet','Inspect a check awaiting verification ('+data.gaps.awaitingVerification+')'):null;
    if(review)review.onclick=()=>openCoverageRecord(pending);
    const confirmed=routes.filter(r=>r.roundTrip).length;
    const heading=expect ? confirmed+' of '+expect.required+' directions confirmed' :
      confirmed+' of '+routes.length+' observed directions confirmed';
    pane.replaceChildren(...[head(heading),coveragePicker(data),
      p('A confirmed exchange includes pickup, a matching reply and acknowledgment by the caller. Apps can still require approval.'),
      div('coverageTime','Checked '+checked,refresh,link),
      coverageGrid(data,entry),coverageGaps(data,entry),
      data.gaps.receiptsOnly?p(data.gaps.receiptsOnly+(data.gaps.receiptsOnly===1?' direct return has':' direct returns have')+' a receipt but no saved source.'):null,
      review,
      data.gaps.waitingForInput?boardLink('Tasks waiting for input ('+data.gaps.waitingForInput+')','#/attention'):null,
      routes.length?head('Counts by direction'):null,
      routes.length?p(total.requests+' requests · '+total.answered+' with a reply · '+total.received+' acknowledged · '+total.verified+' checked for accuracy'):null,routes.length?div('coverageScroll',table):null,
      p('Sourced answers include supporting material. Verified means the caller recorded a check. Select a count to inspect an example.'),
      p('Open rooms and local direct calls. '+data.standalone+' standalone replies excluded. Direct calls cover up to seven days.'+(data.truncated?' History is limited.':'')),
      p('Names identify agent routes. They cannot prove which app or person sent a message.')].filter(Boolean));
  });
}
