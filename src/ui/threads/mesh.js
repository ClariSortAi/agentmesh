// Every line and every moving dot has a corresponding event in the feed.
// A heartbeat only adds a status light. It never creates a conversation.
let meshFocus='', meshOrder=[], meshDigest='';
const transferKinds=new Set(['request','task','revised','handoff','reply','replied']);
const hasRoute=e=>!e.system&&e.from&&e.to&&e.from!==e.to&&(e.reply===true||transferKinds.has(e.kind));
function meshSender(e,g){
  if(e.kind==='webhook')return nameOf(e.from)+' webhook';
  if(e.kind==='received'&&e.parent){
    const reply=g.events.find(step=>step.k===e.parent&&step.to===e.from);
    if(reply)return nameOf(e.from)+' · '+nameOf(reply.from);
  }
  return e.system?(releaseStates.has(e.kind)?'Publisher':'System'):nameOf(e.from);
}
function meshIncludes({entry,step}) {
  if(!meshFocus)return true;
  if(hasRoute(step))return step.from===meshFocus||step.to===meshFocus;
  if(step.system&&step.kind!=='webhook')return entry.people.includes(meshFocus);
  if(step.from===meshFocus)return true;
  // A receipt belongs to its parent transfer, never to another leg of the same thread.
  const parent=entry.g.events.find(e=>e.k===step.parent);
  return parent ? parent.from===meshFocus||parent.to===meshFocus :
    entry.people.length===2 && entry.people.includes(meshFocus);
}
const meshOpen=()=>!$('mesh').hidden;
function exitMesh() {
  $('mesh').hidden=true;$('main').hidden=false;
  $('shell').classList.remove('showMesh');
  $('meshRoutes').replaceChildren();$('meshLog').replaceChildren();
  meshDigest='';meshFocus='';meshOrder=[];
}
function openMesh({refresh=true}={}) {
  if(!frame){currentHost.refresh?.();return;}
  currentHost.leaveHome?.();
  if($('big').open)$('big').close();
  halt();stopLiveSteps();following=true;incoming=0;meshFocus='';
  tab='all';clearFilters();
  if(!isRemoteViewer)history.replaceState(null,'','#live');
  if(compact.matches)navState(false);
  $('main').hidden=true;$('mesh').hidden=false;$('shell').classList.add('showMesh');
  $('mesh').scrollTop=0;$('meshLog').scrollTop=0;
  document.title='Live map · AgentMesh';
  drawList();refreshMesh(true);showStatus();
  if(refresh)currentHost.refresh?.();
}
function meshStatus(healthy) {
  if(!meshOpen()||!frame)return;
  $('meshState').textContent=healthy?'Connected':'Reconnecting';
  $('meshState').classList.toggle('paused',!healthy);
  $('meshRoutes').classList.toggle('paused',!healthy);
  if(!healthy)for(const n of $('meshRoutes').querySelectorAll('.netFlight'))n.remove();
  $('meshSync').textContent=(healthy?'Updated ':'Last check ')+moment(frame.checked);
}
function meshActivity(){
  const events=[];
  for(const entry of list){
    const steps=timeline(entry.g);
    for(let i=steps.length-1;i>=0;i--)events.push({entry,step:steps[i]});
  }
  // Sort newest first, preserving the recorded order for simultaneous receipts.
  return events.sort((a,b)=>b.step.at-a.step.at);
}
function meshPosition(i,n) {
  if(n===1)return [50,50];
  if(n===2)return [i?78:22,48];
  if(n>10){
    const cols=Math.ceil(Math.sqrt(n*1.35)),rows=Math.ceil(n/cols);
    return [(i%cols+.5)*100/cols,(Math.floor(i/cols)+.46)*100/rows];
  }
  const a=i*2*Math.PI/n-Math.PI/2;
  return [50+37*Math.cos(a),50+32.5*Math.sin(a)];
}
function meshArc(points,event,lit,flight,pending) {
  const {from,to}=event;
  const [x,y]=points.get(from),[u,v]=points.get(to);
  const dx=u-x,dy=v-y;
  // Pull both lanes toward the open center so they clear intervening agents.
  // Reversing direction flips only the lane offset, never the endpoints.
  const pull=points.size>=6&&points.size<=10 ? .38 : 0;
  const cx=(x+u)/2,cy=(y+v)/2;
  const ax=cx+(350-cx)*pull-dy*.105,ay=cy+(250-cy)*pull+dx*.105;
  const d='M'+x+' '+y+' Q'+ax+' '+ay+' '+u+' '+v;
  const reply=event.kind==='reply'||event.reply===true;
  const arc=svg('g',{class:'netArc'+(reply?' answer':'')+(lit?' recent':'')+(pending?' pending':''),'data-from':from,'data-to':to});
  const line=svg('path',{class:'cord',d});
  arc.append(line);
  if(lit){
    const mx=(cx+ax)/2,my=(cy+ay)/2;
    arc.append(svg('path',{d:'M-6 -5 L0 0 -6 5',transform:'translate('+mx+' '+my+') rotate('+(Math.atan2(dy,dx)*180/Math.PI)+')',stroke:'currentColor',fill:'none','stroke-linecap':'round','stroke-linejoin':'round','stroke-width':2.5}));
  }
  if(flight&&!reduce.matches&&!document.hidden) {
    const particle=svg('g',{class:'netFlight',color:flight.kind==='reply'||flight.reply?'var(--back)':'var(--sent)'});
    particle.append(svg('circle',{r:14,fill:'currentColor',opacity:.27}),svg('circle',{r:6,fill:'white'}));
    const motion=svg('animateMotion',{path:d,dur:'1.55s',begin:'indefinite',repeatCount:1});
    particle.append(motion);arc.append(particle);
    motion.addEventListener('endEvent',()=>particle.remove(),{once:true});
  }
  return arc;
}
function drawMesh(added=[]) {
  if(!meshOpen()||!frame)return;
  const beats=new Set(frame.beats.map(b=>b.name));
  const actors=new Set(frame.actors);
  const events=meshActivity();
  for(const {step} of events)for(const a of [step.from,step.to])if(a)actors.add(a);
  if(!actors.has(meshFocus))meshFocus='';
  meshOrder=[...new Set([...meshOrder.filter(a=>actors.has(a)),...actors])];
  const names=meshOrder;
  const selectedEvents=events.filter(meshIncludes);
  const links=new Map(), hot=new Set();
  const last=selectedEvents[0],recent=last?.entry.g;
  const incoming=new Set(added.map(a=>a.key+'/'+a.k));
  for(const {step:e,entry} of selectedEvents){
    if(!hasRoute(e))continue;
    const key=e.from+'>'+e.to;
    const receipt=e.kind==='reply'&&(direct(entry.g)||entry.g.type==='work')
      ? entry.g.events.find(m=>m.kind==='received'&&m.parent===e.k) : undefined;
    const pending=(direct(entry.g)||entry.g.type==='work')&&e.kind==='reply'&&!receipt;
    const arrived=incoming.has(entry.id+'/'+e.k)||(receipt&&incoming.has(entry.id+'/'+receipt.k));
    const flight=arrived&&!pending?e:null;
    const highlight=entry.g===recent||!!flight||!!meshFocus||ongoing(entry.g);
    if(highlight){hot.add(e.from);hot.add(e.to);}
    // The newest transfer controls the line. A late confirmation on the same
    // route can move a dot in its own color without changing that line.
    const prior=links.get(key);
    if(!prior)links.set(key,{e,highlight,flight,pending});
    else {
      prior.highlight ||= highlight;
      prior.flight ??= flight;
    }
  }
  const focused=document.activeElement?.dataset?.member;
  const points=new Map(names.map((a,i)=>[a,meshPosition(i,names.length).map((n,j)=>n*(j?5:7))]));
  const canvas=svg('svg',{viewBox:'0 0 700 500',preserveAspectRatio:'none','aria-hidden':'true',class:'routes'});
  for(const {e,highlight,flight,pending} of [...links.values()].sort((a,b)=>a.highlight-b.highlight))
    canvas.append(meshArc(points,e,highlight,flight,pending));
  const nodes=names.map(a=>{
    const [x,y]=points.get(a);
    const face=avatar(a,'netAvatar');
    const b=btn('member'+(hot.has(a)?' recent':'')+(beats.has(a)?' awake':''),face,span('memberName',nameOf(a)));
    b.classList.toggle('labelAbove',names.length<=10 && y<178);
    b.style.left=x/7+'%';b.style.top=y/5+'%';b.dataset.member=a;
    pressed(b,meshFocus===a);
    return label(b,nameOf(a)+(meshFocus===a?' · Show all agents':' · Filter activity')+(beats.has(a)?' · Recent heartbeat':''));
  });
  $('meshRoutes').classList.toggle('dense',names.length>8);
  $('meshRoutes').style.minHeight=names.length>10?(Math.ceil(names.length/Math.ceil(Math.sqrt(names.length*1.35)))*96)+'px':'';
  $('meshRoutes').replaceChildren(canvas,...nodes);
  for(const mo of canvas.querySelectorAll('animateMotion'))mo.beginElement?.();
  if(focused)nodes.find(n=>n.dataset.member===focused)?.focus({preventScroll:true});
  $('meshCount').textContent=names.length+(names.length===1?' participant':' participants');
  $('meshAll').hidden=!meshFocus;
  $('meshHeading').textContent=meshFocus?nameOf(meshFocus):'Latest activity';
  const rows=selectedEvents.slice(0,60).map(({step:e,entry},i)=>{
    const info=explain(entry.g,e);
    const subject=meshSender(e,entry.g);
    const labelLine=span('netPair',subject,e.to?ic('arrow-right'):null,e.to?nameOf(e.to):null);
    const when=dayLabel(e.at)===dayLabel(frame.checked)?moment(e.at):dayLabel(e.at);
    const row=btn('netRow',span('netMeta',labelLine,el('time','',when)),span('netEvent',info.headline+(sourceCount(entry.g)&&e===entry.g.events.at(-1)?' · '+sourceLabel(entry.g):'')),span('netTopic',entry.title));
    row.dataset.thread=entry.id;row.dataset.event=e.k;
    row.title=info.body+' · '+stamp(e.at)+' '+moment(e.at);
    if(i===0&&ongoing(entry.g))row.classList.add('inProgress');
    return row;
  });
  const prev=document.activeElement?.dataset;
  if(!rows.length)rows.push(div('netEmpty','Waiting for the first exchange. New handoffs will appear here.'));
  $('meshLog').replaceChildren(...rows);
  if(prev?.event)rows.find(b=>b.dataset.thread===prev.thread&&b.dataset.event===prev.event)?.focus({preventScroll:true});
  if(added.length&&$('meshLog').scrollTop<90)$('meshLog').scrollTop=0;
  if(last){
    const {entry,step}=last;
    $('meshLatest').textContent=meshSender(step,entry.g)+(step.to?' → '+nameOf(step.to):'')+' · '+explain(entry.g,step).headline;
  } else $('meshLatest').textContent='Waiting for traffic';
}
function refreshMesh(changed,added=[]) {
  if(!meshOpen())return;
  const digest=JSON.stringify([frame.actors,frame.beats.map(b=>b.name),dayLabel(frame.checked),list.filter(x=>ongoing(x.g)).map(x=>x.id)]);
  if(changed||digest!==meshDigest){meshDigest=digest;drawMesh(added);}
}
function clearMesh() {
  exitMesh();
  for(const id of ['meshState','meshSync','meshCount','meshHeading','meshLatest'])$(id).replaceChildren();
}
$('meshRoutes').onclick=ev=>{
  const a=ev.target.closest('[data-member]')?.dataset.member;
  if(!a)return;
  meshFocus=a===meshFocus?'':a;$('meshLog').scrollTop=0;drawMesh();
};
$('meshAll').onclick=()=>{meshFocus='';$('meshLog').scrollTop=0;drawMesh()};
$('meshLog').onclick=ev=>{
  const row=ev.target.closest('[data-thread]');
  if(!row)return;
  const leg=list.find(x=>x.id===row.dataset.thread);
  if(!leg)return;
  const family=dataFor(rootKey(leg.g));
  const next=family?.data.events.some(e=>e.id===row.dataset.event)?family:dataFor(leg.id);
  const step=next.data.events.findIndex(e=>e.id===row.dataset.event);
  if(step<0)return;
  selectTopic(next.entry.id,{step});drawList();
  if(step>0)go(step,{focus:true,animate:false});
  $('live').focus({preventScroll:true});
};
$('threadsView').onclick=()=>{
  follow();
  // Keep Ask reachable on small screens when the conversation list is empty.
  if(compact.matches&&!list.length)return;
  navState(true);
  if(compact.matches)$('hideNav').focus({preventScroll:true});
  else $('live').focus({preventScroll:true});
};
$('toMesh').onclick=()=>openMesh();
