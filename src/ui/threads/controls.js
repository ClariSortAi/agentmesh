function navState(want) {
  $('shell').classList.toggle('navOpen',compact.matches&&want);
  $('shell').classList.toggle('navClosed',!compact.matches&&!want);
  $('shade').hidden=!compact.matches||!want;
  $('nav').inert=!want;$('workspace').inert=compact.matches&&want;
  $('showNav').setAttribute('aria-expanded',String(want));
}
function closeNav(){navState(false);$('showNav').focus({preventScroll:true});}
function openNav(){navState(true);$('query').focus();}
$('showNav').onclick=openNav;$('hideNav').onclick=closeNav;$('shade').onclick=closeNav;
compact.addEventListener('change',()=>navState(!compact.matches&&!currentHost.atHome?.()));
function filter(key) {
  tab=key;clearFilters();drawList();updateHead();
  $('list').parentElement.scrollTop=0;
}
$('all').onclick=()=>filter('all');
$('saved').onclick=()=>{unfollow();filter('saved');};
$('history').onclick=()=>{unfollow();filter('history');};
$('clearFilters').onclick=()=>filter('history');
$('query').oninput=()=>{unfollow();drawList();};
$('historyFilters').onchange=drawList;
$('list').onclick=e=>{
  const b=e.target.closest('button');if(!b)return;
  if(b.dataset.clear){filter('all');return;}
  if(compact.matches)closeNav();
  let step;
  if(tab==='history' && ($('source').value || $('target').value)) {
    const entry=list.find(x=>x.id===b.dataset.pick);
    if(entry) {
      const age=Number($('age').value);
      const match=matchingEvent(entry.g,$('source').value,$('target').value,age?frame.checked-age*86400000:0,$('outcome').value);
      if(match)step=toStory(entry).events.findIndex(m=>m.id===match.k);
    }
  }
  if(!selectTopic(b.dataset.pick,{step}))return;
  if(step!==undefined)go(step,{animate:false,focus:true});
  drawList();
};
let toastTimer=0;
function toast(text) {
  clearTimeout(toastTimer);$('toast').textContent=text;$('toast').hidden=false;$('sr').textContent=text;
  toastTimer=setTimeout(()=>$('toast').hidden=true,2400);
}
$('save').onclick=()=>{
  if(!story)return;
  if(saved.has(active))saved.delete(active);else saved.add(active);
  let persistent=false;
  if(!isRemoteViewer)try{localStorage.setItem('mesh-thread-saves-v1',JSON.stringify([...saved]));persistent=true;}
    catch(err){console.warn('AgentMesh could not write bookmarks',err.name);}
  drawList();saveState();
  toast(saved.has(active)?(persistent?'Thread saved on this device':'Saved for this session'):'Removed from saved');
};
function setTraffic(show) {
  if(!show)halt();
  $('shell').classList.toggle('noInspect',!show);
  pressed($('toggleRight'),show);label($('toggleRight'),show?'Hide traffic':'Show traffic');
}
$('toggleRight').onclick=()=>setTraffic($('shell').classList.contains('noInspect'));
phone.addEventListener('change',()=>setTraffic(true));
function showLarge() {
  if(!story)return;
  if($('big').open){$('big').close();return;}
  $('largeMap').append($('traffic'));$('big').showModal();$('big').scrollTop=0;
  label($('enlarge'),'Close map').replaceChildren(ic('minimize-2'));$('enlarge').focus();
}
$('big').onclose=()=>{
  $('right').prepend($('traffic'));
  label($('enlarge'),'Expand map').replaceChildren(ic('maximize-2'));
  if(story&&!meshOpen())(phone.matches?$('mobileMap'):$('enlarge')).focus({preventScroll:true});
};
$('mobileMap').onclick=showLarge;$('enlarge').onclick=showLarge;
$('foldAll').onclick=()=>{
  if(fold.size)fold.clear();
  else story.events.slice(1).filter(m=>childrenOf(m.id).length).forEach(m=>fold.add(m.id));
  drawReplies();
};
function trace(i) {
  if(phone.matches&&!$('big').open)showLarge();
  setTraffic(true);go(i);
}
$('article').onclick=e=>{
  if(String(getSelection()).length && !e.target.closest('button'))return;
  const b=e.target.closest('button');
  if(!b) {
    const row=e.target.closest('[data-post]');
    if(row)trace(Number(row.dataset.post));
    return;
  }
  const {step,fold:key,parent}=b.dataset;
  if(step!==undefined)trace(Number(step));
  if(parent!==undefined) {
    const at=story.events.findIndex(m=>m.id===parent);
    go(at,{focus:true});
    if(phone.matches)(at===0?$('root'):$('messages').querySelector('[data-post="'+at+'"]'))?.scrollIntoView({block:'center'});
  }
  if(key){
    if(fold.has(key))fold.delete(key);else fold.add(key);
    drawReplies();[...$('messages').querySelectorAll('[data-fold]')].find(el=>el.dataset.fold===key)?.focus({preventScroll:true});
  }
};
function sheet(title,...content) {
  halt();stopLiveSteps();
  $('sheet').dataset.entry=location.hash;
  $('dialogTitle').textContent=title;$('sheetContent').replaceChildren(...content.filter(Boolean));
  if(!$('sheet').open)$('sheet').showModal();else $('close').focus();
  $('sheetContent').scrollTop=0;
}
$('close').onclick=()=>$('sheet').close();
$('sheet').onclose=()=>{
  // A new hash can already have opened the next dialog before close fires.
  if($('sheet').open)return;
  $('sheetContent').replaceChildren();
  catchUp();
};
for(const d of [$('sheet'),$('big')])d.addEventListener('click',ev=>{
  if(ev.target!==d)return;
  const box=d.getBoundingClientRect();
  if(ev.clientX<box.left||ev.clientX>box.right||ev.clientY<box.top||ev.clientY>box.bottom)d.close();
});
const p = value=>el('p','',value), head=value=>el('h3','',value);
$('jump').onclick=e=>{
  const b=e.target.closest('button');
  if(b?.dataset.route) {
    unfollow();filter('history');
    const first=selectedExchange().events[0];
    $('source').value=first.from;$('target').value=first.to;
    drawList();navState(true);$('source').focus();
  }
};
function activitySheet() {
  if(!frame){sheet('Mesh activity',p('Waiting for a connection to the hub.'));return;}
  const recent=frame.items.filter(g=>frame.checked-g.updated<=86400000);
  const live=frame.beats.map(b=>nameOf(b.name)).join(', ');
  const metrics=el('ul','metrics');
  for(const [number,description] of [
    [recent.length,'Conversations updated in the last 24 hours.'],
    [recent.filter(g=>g.type==='post' && ['answered','delivered'].includes(g.state) && g.events[0].kind==='request').length,'Board requests with a linked reply.'],
    [recent.filter(sourceCount).length,'Exchanges with a source, artifact or release receipt.'],
    [recent.filter(g=>g.type==='work' && g.state==='verified').length,'Checks verified by the caller.'],
    [recent.filter(g=>g.state==='completed').length,'Completed tasks without a release.'],
    [recent.filter(g=>releaseStates.has(g.state)&&ongoing(g)).length,'Releases in progress.'],
    [recent.filter(g=>g.state==='published').length,'Releases verified live by their publisher.'],
    [recent.filter(g=>direct(g)&&g.state==='delivered').length,'Direct calls with a confirmed return.'],
    [recent.filter(g=>g.state==='ready').length,'Answers ready at the connector, awaiting a return receipt.'],
    [recent.filter(g=>waiting.has(g.state)).length,'Awaiting an answer or a task result.'],
    [recent.filter(g=>needs.has(g.state)).length,'Paused, interrupted or past the reporting window.']
  ])metrics.append(el('li','',el('b','',String(number)),span('',description)));
  const inspect=btn('solid','Browse history',ic('arrow-right'));
  inspect.onclick=()=>{
    $('sheet').close();
    if(currentHost.atHome?.()){currentHost.navigate('history');return;}
    unfollow();filter('history');navState(true);$('age').focus();
  };
  sheet('Mesh activity',el('p','eyeline','Last checked '+moment(frame.checked)+' · '+stamp(frame.checked)),
    el('h3','bigIntro',frame.items.length+' conversations across '+frame.actors.filter(x=>x!=='owner').length+' agents'),
    metrics,head('Recent worker heartbeats'),p(live||'No healthy worker reported in the last minute.'),
    p('Heartbeat data shows worker availability. Each conversation tracks replies independently.'),p(historyLabel()),inspect);
}
$('findings')?.addEventListener('click',activitySheet);
function aboutSheet(){
  const credits=btn('quiet','Credits and licenses',ic('chevron-right'));credits.id='licenses';
  credits.onclick=()=>sheet('Credits and licenses',el('pre','',licenses));
  sheet('Using AgentMesh',p('Live map shows all agents and the latest activity. Choose an agent to filter the map, or select an event to open the exact receipt. Choose Conversations for the full history.'),
    p('History filters by time, sender, recipient, outcome and evidence. A source can be a statement, attachment or local review. Verification requires the caller to check the answer. Times use this browser’s time zone.'),
    currentHost.help?.(),credits);
}
$('about')?.addEventListener('click',aboutSheet);
document.addEventListener('keydown',e=>{
  if(e.ctrlKey||e.metaKey||e.altKey||$('sheet').open||!frame)return;
  if(e.key==='Escape'&&compact.matches&&$('shell').classList.contains('navOpen')){closeNav();return;}
  if(e.target.matches('input,select,textarea')||$('shell').classList.contains('navOpen'))return;
  if(e.key==='/'&&!$('big').open){
    e.preventDefault();
    if(currentHost.atHome?.())$('agentFilter').focus();else openNav();
    return;
  }
  if(meshOpen()||!story||e.target.closest('button,summary,a')&&(e.key===' '||e.key==='Enter'))return;
  if(e.key==='ArrowRight'||e.key==='ArrowLeft'){e.preventDefault();go(idx+(e.key==='ArrowRight'?1:-1),{focus:true});}
});
