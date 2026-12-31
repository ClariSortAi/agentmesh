// Local owner surfaces share the graph, spacing, icons and transport controls
// with the display. Restricted conversations never borrow an unrelated map.
let routeKey='', signature='', scope='', chosen='';
function showNav(want) {
  $('shell').classList.toggle('navOpen',compact.matches&&want);
  $('shell').classList.toggle('navClosed',!compact.matches&&!want);
  $('shade').hidden=!compact.matches||!want;
  $('nav').inert=!want;$('workspace').inert=compact.matches&&want;
  $('showNav').setAttribute('aria-expanded',String(want));
}
const closeNav=()=>{showNav(false);$('showNav').focus({preventScroll:true});};
$('hideNav').onclick=$('shade').onclick=closeNav;
$('showNav').onclick=()=>showNav(true);
compact.addEventListener('change',()=>showNav(!compact.matches));
showNav(!compact.matches);
$('nav').addEventListener('click',ev=>{if(compact.matches && ev.target.closest('a'))closeNav();});
function toggled(hide) {
  if(hide)pauseAll();
  $('shell').classList.toggle('noInspect',hide);pressed($('toggleRight'),!hide);
  label($('toggleRight'),hide?'Show details':'Hide details');
}
$('toggleRight').onclick=()=>toggled(!$('shell').classList.contains('noInspect'));
phone.addEventListener('change',()=>toggled(false));
$('boardHelp').onclick=()=>{$('sheet').showModal();$('sheetContent').scrollTop=0;};
$('closeHelp').onclick=()=>$('sheet').close();
function expand() {
  if(!story)return;
  if($('big').open){$('big').close();return;}
  $('largeMap').append($('traffic'));$('big').showModal();
  label($('enlarge'),'Close map').replaceChildren(ic('minimize-2'));$('enlarge').focus();
}
$('big').onclose=()=>{
  $('routeBox').prepend($('traffic'));
  label($('enlarge'),'Expand map').replaceChildren(ic('maximize-2'));
  if(story)(phone.matches?$('mobileMap'):$('enlarge')).focus({preventScroll:true});
};
$('mobileMap').onclick=$('enlarge').onclick=expand;
function unfollow() {
  following=false;$('resumeRoute').hidden=false;
}
function highlight() {
  const post=curr().post;
  for(const node of document.querySelectorAll('.msg-card[data-post],#root[data-post]')) {
    node.classList.toggle('selectedHop',!!post&&Number(node.dataset.post)===post);
  }
}
function storyInfo() {
  const m=curr(), icon=m.tone==='ok'?'circle-check':m.tone==='fail'?'circle-x':m.tone==='hold'?'clock-3':'activity';
  $('context').replaceChildren(div('resolution '+m.tone,div('decision',ic(icon),el('h3','',m.headline)),el('p','',m.meaning)));
  $('largeText').replaceChildren(el('strong','',m.headline),span('',m.meaning));
}
function update(view, route, post=null) {
  const next=route.view+'-'+(route.id||route.name||route.room||'');
  const changed=next!==scope;
  if(changed) {
    scope=next;following=true;chosen='';signature='';$('resumeRoute').hidden=true;
    if($('big').open)$('big').close();
    $('right').scrollTop=0;
  }
  view=withReleases(view);
  frame=view;
  const routes=(view?.items||[]).filter(g=>{
    if(route.view==='work')return g.type==='work' && g.thread===route.id;
    if(route.view==='thread')return g.thread===route.id;
    if(route.view==='agent')return g.events.some(e=>e.from===route.name||e.to===route.name);
    if(route.view==='home'&&route.room)return false;
    return ['home','activity','agents'].includes(route.view);
  });
  const focus=post && routes.find(g=>g.events.some(m=>m.post===post));
  if(focus){chosen=focus.key;unfollow();}
  const group=focus||(!following&&routes.find(g=>g.key===(chosen||routeKey)))||routes[0];
  $('routeBox').hidden=$('mobileMap').hidden=!group;
  if(!group) {
    if(story){pauseAll();story=null;routeKey='';signature='';}
    return false;
  }
  const current=storySignature(group);
  if(signature===current&&!focus){highlight();return true;}
  const prior=story&&routeKey===group.key?curr().id:null;
  const animate=!!signature && following && !changed && !document.hidden;
  const playing=running;
  halt();signature=current;routeKey=group.key;
  selected=asEntry(group);story=toStory(selected);active=group.key;
  const match=story.events.findIndex(m=>focus?m.post===post:m.id===prior);
  idx=(!following&&match>=0)?match:story.events.length-1;
  $('routeLink').href='/#'+group.key;
  $('routeLink').replaceChildren(ic('route'),route.view==='thread'?'Trace this exchange':'Open '+selected.title);
  $('resumeRoute').textContent=route.view==='thread'?'Latest':'Resume live';
  updateStage(animate);
  if(playing&&!focus&&!isEnd())go(idx,{play:true,animate:false});
  if(focus){toggled(false);if(phone.matches&&!$('big').open)expand();}
  return true;
}
return {avatar,ic,nameOf,noteHarnesses,showNav,closeNav,compact,update,pause:pauseAll,
  follow(){following=true;chosen='';signature='';$('resumeRoute').hidden=true;}};
