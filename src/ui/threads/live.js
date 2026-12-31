// Disconnected and historical screens never claim to be live. A full snapshot
// repairs missed polls. Only new event IDs may animate when following the mesh.
let backlog=[], lastActors='', currentSignature='', lastListDraw=0;
function stopLiveSteps(){clearTimeout(liveTimer);liveTimer=0;backlog=[];}
const feedHealthy=()=>online && !!frame && Date.now()-lastGood < 18000;
function showStatus() {
  const healthy=feedHealthy();
  $('light').className=healthy?'light':'light off';
  pressed($('live'),meshOpen());
  $('status').textContent='Live map';
  label($('live'),(healthy?'Live map':'Live map · Reconnecting')+(frame?' · Last check '+moment(frame.checked):''));
  meshStatus(healthy);
  $('catchup').hidden=healthy ? meshOpen() || currentHost.atHome?.() || !incoming || following : !frame;
  $('catchup').textContent=healthy ? incoming+' new '+(incoming===1?'event':'events')+' · Live map' : 'Updates paused · Last check '+(frame?moment(frame.checked):'')+' · Retry';
}
function unfollow() {
  following=false;stopLiveSteps();showStatus();
}
function selectTopic(id,{keepLive=false,remember=true,step,animate=false,scroll=true}={}) {
  const next=dataFor(id);
  if(!next)return false;
  currentHost.leaveHome?.();
  if(meshOpen())exitMesh();
  if(!keepLive)unfollow();
  if(remember&&!isRemoteViewer)history.replaceState(null,'','#'+(keepLive?'live':id));
  const changed=id!==active;
  if(changed)fold.clear();
  halt();active=id;story=next.data;selected=next.entry;
  idx=step===undefined ? story.events.length-1 : Math.max(0,Math.min(story.events.length-1,step));
  currentSignature=storySignature(story.record);
  $('start').hidden=true;$('article').hidden=false;$('right').hidden=false;
  $('main').classList.remove('starting');
  updateHead();renderTopic();drawReplies();
  $('jump').replaceChildren(additional());
  updateStage(animate);
  for (const b of $('list').querySelectorAll('[data-pick]'))pressed(b,b.dataset.pick===active);
  if(scroll){$('main').scrollTo(0,0);$('right').scrollTo(0,0);}
  return true;
}
function showStart(missing=false) {
  halt();active='';selected=null;story=null;currentSignature='';
  $('start').hidden=false;$('article').hidden=true;$('right').hidden=true;
  $('main').classList.add('starting');
  const h=el('h1','',missing?'This thread is outside the available history':'No conversations yet');
  h.id='startTitle';
  const p=el('p','',missing?'Search the available history or return to incoming conversations.':
    'When one agent asks another for help, its question and the answer will appear here.');
  const actions=div('welcomeActions');
  if(missing){const live=btn('solid','Live map');live.onclick=()=>openMesh();actions.prepend(live);}
  else if(currentHost.welcome)currentHost.welcome(actions,h,p);
  else h.textContent='Waiting for the first exchange';
  $('start').replaceChildren(svgLogo(),h,p,actions);
  updateHead();
}
function svgLogo(){
  const n=svg('svg',{class:'logo','aria-hidden':'true'});n.append(svg('use',{href:'#brand'}));return n;
}
function clearFilters() {
  $('source').value='';$('target').value='';$('age').value='0';$('outcome').value='';$('query').value='';
}
function follow() {
  currentHost.leaveHome?.();
  if(meshOpen())exitMesh();
  if(!isRemoteViewer)history.replaceState(null,'','#threads');
  tab='all';clearFilters();stopLiveSteps();following=true;incoming=0;
  if(compact.matches)navState(false);
  if(list.length)selectTopic(rootKey(list[0].g),{keepLive:true,remember:false});
  else if(frame)showStart();
  drawList();$('list').parentElement.scrollTop=0;showStatus();
  if(currentHost.refresh)currentHost.refresh();
}
function catchUp() {
  if(meshOpen()||!following||!frame||!list.length||$('sheet').open)return;
  const key=rootKey(list[0].g);
  if(active!==key || !story || !isEnd() || storySignature(story.record)!==currentSignature)
    selectTopic(key,{keepLive:true,remember:false,scroll:active!==key});
}
function nextLiveStep() {
  clearTimeout(liveTimer);liveTimer=0;
  if(!following)return;
  if(document.hidden||!online||$('sheet').open){stopLiveSteps();catchUp();return;}
  while(backlog.length) {
    const {key:leg,k}=backlog.shift(), source=list.find(x=>x.id===leg);
    if(!source)continue;
    const root=list.find(x=>x.id===rootKey(source.g));
    const entry=root&&root!==source&&workFamily(root.g).includes(source.g)?root:source, key=entry.id;
    if(!entry)continue;
    const at=toStory(entry).events.findIndex(m=>m.id===k);
    if(at<0)continue;
    if(active!==key||currentSignature!==storySignature(entry.g))selectTopic(key,{keepLive:true,remember:false,step:at,scroll:active!==key});
    go(at,{automatic:true,animate:true,focus:true});
    if(backlog.length)liveTimer=setTimeout(nextLiveStep,reduce.matches?180:Math.max(550,Math.min(1500,4800/backlog.length)));
    return;
  }
}
function receive(view) {
  if(!view || view.v!==1 || !Number.isSafeInteger(view.checked)||!Array.isArray(view.items)||!Array.isArray(view.actors)||!Array.isArray(view.beats))throw Error('Unexpected feed version');
  if(frame && view.checked<frame.checked)return;
  view=withReleases(view);
  const previous=frame, first=!previous, before=previous?.items||[];
  const changed=first || previous.truncated!==view.truncated || JSON.stringify(before)!==JSON.stringify(view.items);
  frame=view;online=true;lastGood=Date.now();
  const actorsKey=JSON.stringify(view.actors);
  if(actorsKey!==lastActors){fillFilters();lastActors=actorsKey;}
  if(changed||lastGood-lastListDraw>15000){
    list=frame.items.map(currentHost.asEntry||asEntry);lastListDraw=lastGood;drawList();
  }
  currentHost.onFrame?.(changed);
  if(currentHost.atHome?.()){showStatus();return;}
  if(first) {
    const requested=location.hash.slice(1);
    if(requested==='live'||(viewerHome&&!requested)){
      openMesh({refresh:false});return;
    }
    if(requested && requested!=='threads') {
      if(!selectTopic(requested,{remember:false}) && !isRemoteViewer){unfollow();showStart(true);}
    }
    if(following){
      if(list.length)selectTopic(rootKey(list[0].g),{keepLive:true,remember:false});
      else showStart();
    }
    drawList();
  } else if(changed) {
    const seen=new Map(before.map(g=>[g.key,new Set(g.events.flatMap(e=>e.picked?[e.k,'p'+e.post]:[e.k]))]));
    const added=[];
    for(const g of view.items)for(const e of g.events) {
      if(e.picked && !seen.get(g.key)?.has('p'+e.post) && e.picked>=previous.checked-3000)added.push({key:g.key,k:'p'+e.post,at:e.picked,post:e.post});
      if(seen.get(g.key)?.has(e.k))continue;
      if(!seen.has(g.key)&&e.at<previous.checked-3000)continue;
      added.push({key:g.key,k:e.k,at:e.at,post:e.post||0});
    }
    added.sort((a,b)=>a.at-b.at||a.post-b.post||Number(a.k.startsWith('p'))-Number(b.k.startsWith('p')));
    if(meshOpen()){
      refreshMesh(true,document.hidden?[]:added);showStatus();return;
    }
    if(following && added.length && document.hidden) {
      stopLiveSteps();catchUp();
    } else if(following && added.length && !$('sheet').open) {
      // Retain every event in the thread even in a burst. Keep animation close to real time.
      backlog.push(...added);
      if(backlog.length>10)backlog=backlog.slice(-10);
      if(!liveTimer)nextLiveStep();
    } else {
      // Keep a selected, pending request on its own newest receipt. Scrubbing
      // away from the end still holds the chosen event in place.
      const watch=!running&&story&&isEnd()&&currentHost.followReceipt?.(story.record);
      if(!following)incoming+=added.filter(e=>!watch||e.key!==active).length;
      const record=list.find(t=>t.id===active);
      if(story && !record) {
        if(following&&list.length)selectTopic(rootKey(list[0].g),{keepLive:true,remember:false});
        else showStart(!following);
      } else if(record && storySignature(record.g)!==currentSignature) {
        const prior=curr().id,wasEnd=isEnd(),playing=running;
        const dest=toStory(record).events.findIndex(e=>e.id===prior);
        selectTopic(active,{keepLive:following,remember:false,step:(following||watch)&&wasEnd?undefined:Math.max(0,dest),scroll:false,animate:!!watch&&!document.hidden&&!reduce.matches});
        if(playing && !isEnd())go(idx,{play:true,animate:false});
      } else if(!story&&following&&list.length)selectTopic(rootKey(list[0].g),{keepLive:true,remember:false});
    }
  }
  refreshMesh(false);
  if(changed && story)$('jump').replaceChildren(additional());
  showStatus();
}
function lost() {
  online=false;stopLiveSteps();showStatus();
  if(!frame&&!isRemoteViewer) {
    const h=el('h1','','Waiting for the hub');h.id='startTitle';
    const retry=btn('solid','Try again');retry.onclick=follow;
    $('start').hidden=false;$('article').hidden=true;$('right').hidden=true;$('main').classList.add('starting');
    $('start').replaceChildren(svgLogo(),h,el('p','','Keep AgentMesh running on this computer. The page reconnects automatically.'),retry);
  }
}
function clearDisplay() {
  // No old data, active replay, open dialog or saved session survives a lock.
  pauseAll();stopLiveSteps();clearTimeout(toastTimer);clearMesh();
  if($('big').open)$('big').close();
  if($('sheet').open)$('sheet').close();
  for(const id of ['graph','ticks','line','root','messages','ending','context','jump','list','sheetContent','largeText','sr','dialogTitle','start','target','source','toast','crumbName','clock','catchup','replies','foldAll','total','numSaved','legend','remaining'])$(id)?.replaceChildren();
  $('toast').hidden=true;$('catchup').hidden=true;$('scrub').removeAttribute('aria-valuetext');
  $('scrub').value=0;$('scrub').max=0;$('fill').style.width='0%';
  saved.clear();fold.clear();tab='all';active='';story=null;selected=null;frame=null;online=false;
  list=[];lastGood=0;incoming=0;lastActors='';currentSignature='';following=true;idx=0;lastListDraw=0;
  $('scrub').disabled=false;$('article').hidden=true;$('right').hidden=true;
  clearFilters();updateFilters();navState(!compact.matches);setTraffic(true);
  label($('live'),'Open live map');pressed($('live'),false);
  $('status').textContent='Live map';$('light').className='light off';$('crumbLabel').textContent='Threads';
  saveState();
  document.title=isRemoteViewer?'Remote viewer · AgentMesh':'AgentMesh';
}
$('live').onclick=()=>openMesh();
$('catchup').onclick=()=>feedHealthy()?openMesh():currentHost.refresh?.();
window.addEventListener('hashchange',()=>{
  const id=location.hash.slice(1);
  if(currentHost.navigate?.(id)||!frame)return;
  if(id==='live'||(viewerHome&&!id))openMesh();
  else if(!id||id==='threads')follow();
  else if(selectTopic(id,{remember:false}))drawList();
});
setInterval(()=>{if(frame)showStatus();},3000);
