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
compact.addEventListener('change',()=>navState(!compact.matches));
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
      const match=matchingEvent(entry.g,$('source').value,$('target').value,age?frame.checked-age*86400000:0);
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
  if(!show)pauseAll();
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
  if(story)(phone.matches?$('mobileMap'):$('enlarge')).focus({preventScroll:true});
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
  const {step,fold:key,test,parent}=b.dataset;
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
  if(test)openTest();
};
function sheet(title,...content) {
  pauseAll();stopLiveSteps();
  $('dialogTitle').textContent=title;$('sheetContent').replaceChildren(...content.filter(Boolean));
  if(!$('sheet').open)$('sheet').showModal();else $('close').focus();
  $('sheetContent').scrollTop=0;
}
$('close').onclick=()=>$('sheet').close();
$('sheet').onclose=()=>{
  $('sheetContent').replaceChildren();
  if(following&&list.length&&frame&&rootKey(list[0].g)!==active)selectTopic(rootKey(list[0].g),{keepLive:true,remember:false});
};
for(const d of [$('sheet'),$('big')])d.addEventListener('click',ev=>{
  if(ev.target!==d)return;
  const box=d.getBoundingClientRect();
  if(ev.clientX<box.left||ev.clientX>box.right||ev.clientY<box.top||ev.clientY>box.bottom)d.close();
});
const p = value=>el('p','',value), head=value=>el('h3','',value);
function setRule(next) {
  strict=next;selectTopic('double');
  $('jump').querySelector('[aria-pressed=true]')?.focus({preventScroll:true});
}
function settings(where) {
  if(story.lab) {
    const choices=div('choices');
    for(const [mode,title,copy] of [['old','Thread only','The earlier rule accepted the next message in the thread.'],['new','Exact request','Only the question about quantity receives the reply.']]) {
      const b=btn('choice',el('strong','',title),el('small','',copy));
      b.onclick=()=>{$('sheet').close();setRule(mode==='new');};
      choices.append(b);
    }
    sheet('Compare reply rules',p('Two questions share a thread. The only answer is “A dozen copies.”'),choices,p('This example never changes how your hub routes replies.'));
    return;
  }
  const local=actors.slice(), choices=div('choices'),roles=div('roles'),pickers=[];
  const sync=()=>local.forEach((key,i)=>pickers[i].value=key);
  for(const s of scenarios) {
    const input=el('input');input.type='radio';input.name='scene';input.value=s.id;input.checked=s.id===scenario;
    choices.append(el('label','choice',input,span('',el('strong','',s.label),el('small','',s.hint))));
  }
  ['Asks','Investigates','Tests'].forEach((title,i)=>{
    const picker=el('select');picker.id='agent'+i;
    for(const [key,name] of Object.entries(names))if(Object.hasOwn(marks,key)){
      const id=key==='claude'?'claude-code':key;
      picker.append(option(nameOf(id),id));
    }
    picker.onchange=()=>{const who=picker.value,j=local.indexOf(who);if(j!==-1)local[j]=local[i];local[i]=who;sync();};
    pickers.push(picker);roles.append(el('label','',title,picker));
  });
  sync();
  const reset=btn('quiet','Reset'), apply=btn('solid',ic('play'),'Play scenario');
  reset.id='reset';apply.id='apply';
  reset.onclick=()=>{local.splice(0,3,'grok','claude-code','codex');sync();choices.querySelector('[value=full]').checked=true;};
  apply.onclick=()=>{
    actors=local;scenario=choices.querySelector('input:checked').value;
    $('sheet').close();setTraffic(true);selectTopic('release');drawList();
    if(phone.matches)showLarge();go(0,{play:true,focus:true});
  };
  sheet('Set up replay',p('Explore a handoff without calling any agents.'),head('What happens?'),choices,head('Participants'),roles,
    el('p','asideCopy','Choosing an agent already in the conversation swaps their roles. All three scenarios are simulations.'),
    div('dialogActions',reset,apply));
  if(where===2)pickers[0].focus();
}
$('openSettings').onclick=()=>settings(1);
$('jump').onclick=e=>{
  const b=e.target.closest('button');
  if(b?.dataset.config)settings(Number(b.dataset.config));
  if(b?.dataset.match)setRule(b.dataset.match==='new');
  if(b?.dataset.route) {
    unfollow();filter('history');
    const first=story.events[0];
    $('source').value=first.from;$('target').value=first.to;
    drawList();navState(true);$('source').focus();
  }
};
function openTest() {
  const facts=el('dl','facts');
  for(const [k,v] of [['Example','Build 48'],['Environment','Clean Windows installation'],['Checked by',nameOf(actors[2])],['Decision','Hold release']])facts.append(el('dt','',k),el('dd','',v));
  sheet('Clean install failed',div('failband',ic('circle-x'),'Missing WebView2 runtime'),facts,
    p('Bundle the missing runtime and repeat the test on a clean machine before announcing the next build.'),
    el('p','asideCopy','Simulated result. This example contains no production test output.'));
}
function activitySheet() {
  if(!frame)return;
  const recent=frame.items.filter(g=>frame.checked-g.updated<=86400000);
  const live=frame.beats.map(b=>nameOf(b.name)).join(', ');
  const metrics=el('ul','metrics');
  for(const [number,description] of [
    [recent.length,'Conversations updated in the last 24 hours.'],
    [recent.filter(g=>g.state==='answered').length,'Board exchanges with a linked reply.'],
    [recent.filter(g=>g.state==='completed').length,'Completed tasks.'],
    [recent.filter(g=>g.state==='delivered').length,'Direct calls with a confirmed return.'],
    [recent.filter(g=>g.state==='ready').length,'Answers ready at the connector, awaiting a return receipt.'],
    [recent.filter(g=>waiting.has(g.state)).length,'Awaiting an answer or a task result.'],
    [recent.filter(g=>needs.has(g.state)).length,'Paused, interrupted or past the reporting window.']
  ])metrics.append(el('li','',el('b','',String(number)),span('',description)));
  const inspect=btn('solid','Browse history',ic('arrow-right'));
  inspect.onclick=()=>{unfollow();$('sheet').close();filter('history');navState(true);$('age').focus();};
  sheet('Mesh activity',el('p','eyeline','Last checked '+moment(frame.checked)+' · '+stamp(frame.checked)),
    el('h3','bigIntro',frame.items.length+' conversations across '+frame.actors.filter(x=>x!=='owner').length+' agents'),
    metrics,head('Recent worker heartbeats'),p(live||'No healthy worker reported in the last minute.'),
    p('Heartbeat data shows worker availability. Each conversation tracks replies independently.'),p(historyLabel()),inspect);
}
$('findings').onclick=activitySheet;
function examplesLink(id) {
  const e=demos.find(d=>d.id===id);
  const b=btn('choice',el('strong','',e.title),el('small','',id==='release'?'Swap agents and replay a three-way handoff.':'See why replies must match individual requests.'));
  b.onclick=()=>{if(compact.matches)closeNav();$('sheet').close();filter('all');selectTopic(id);drawList();};
  return b;
}
$('about').onclick=()=>{
  const credits=btn('quiet','Credits and licenses',ic('chevron-right'));credits.id='licenses';
  credits.onclick=()=>sheet('Credits and licenses',el('pre','',licenses));
  sheet('Using AgentMesh',p('Live follows the newest exchange. Select a thread to hold it open. Select a message to trace its route, or an agent to find its next event.'),
    p('History filters by time, sender, recipient and outcome. Direct connectors report timing and delivery only. Times use this browser’s time zone.'),
    currentHost.help?.(),head('Try it safely'),div('choices',...demos.map(e=>examplesLink(e.id))),
    el('p','asideCopy','These simulations run only in your browser.'),credits);
};
document.addEventListener('keydown',e=>{
  if(e.ctrlKey||e.metaKey||e.altKey||$('sheet').open||!frame)return;
  if(e.key==='Escape'&&compact.matches&&$('shell').classList.contains('navOpen')){closeNav();return;}
  if(e.target.matches('input,select,textarea')||$('shell').classList.contains('navOpen'))return;
  if(e.key==='/'&&!$('big').open){e.preventDefault();openNav();return;}
  if(!story||e.target.closest('button,summary,a')&&(e.key===' '||e.key==='Enter'))return;
  if(e.key===' '){e.preventDefault();if(phone.matches&&!$('big').open)showLarge();setTraffic(true);togglePlay();}
  if(e.key==='ArrowRight'||e.key==='ArrowLeft'){e.preventDefault();go(idx+(e.key==='ArrowRight'?1:-1),{focus:true});}
});
