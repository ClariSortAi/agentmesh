let timer=0,flight=0,liveTimer=0;
function halt() {
  clearTimeout(timer);timer=0;running=false;
}
function svgRoute(i,j,n){
 if(n===2)return i===0?'M82 136 C151 29 229 29 298 136':'M298 136 C193 219 187 219 82 136';
 if(i===0&&j===1)return 'M288 55 C189 6 124 34 83 128';
 if(i===1&&j===0)return 'M83 128 C160 73 217 122 288 55';
 if(i===1&&j===2)return 'M83 128 C161 187 212 132 288 213';
 if(i===2&&j===1)return 'M288 213 C206 269 187 202 83 128';
 return i===0?'M288 55 Q368 135 288 213':'M288 213 Q238 135 288 55';
}
function animateAlong(path){
 if(reduce.matches||!path||document.hidden)return;
 const group=path.parentElement,n=path.getTotalLength();
 const bead=svg('g');
 bead.setAttribute('class','pulseDot');
 for (const [r,opacity] of [[13,.08],[8,.19],[4.3,1],[2.5,1]]) bead.append(svg('circle',{r,opacity,fill:r===2.5?'#fff':'currentColor'}));
 group.append(bead);
 const t0=performance.now(),duration=1120/speed;
 function paint(now){
   const t=Math.min(1,Math.max(0,(now-t0)/duration)),p=path.getPointAtLength(26+(n-52)*(.5-Math.cos(t*Math.PI)/2));
   bead.setAttribute('transform','translate('+p.x+' '+p.y+')');
   bead.style.opacity=String(Math.min(1,t*9,(1-t)*7));
   if(t<1&&bead.isConnected)flight=requestAnimationFrame(paint);
   else{flight=0;bead.remove()}
 }
 paint(t0);
}

function drawArrow(path) {
  const l=path.getTotalLength(), p=path.getPointAtLength(.535*l), q=path.getPointAtLength(.535*l+1);
  const angle=Math.atan2(q.y-p.y,q.x-p.x)*180/Math.PI;
  path.parentNode.append(svg('path',{d:'M-4.3 -4.3 L.5 0 L-4.3 4.3','stroke-width':'2','stroke-linejoin':'round','stroke-linecap':'round',stroke:'currentColor',fill:'none',transform:'translate('+p.x+' '+p.y+') rotate('+angle+')'}));
}
function graph(animate) {
  cancelAnimationFrame(flight);
  const focused=document.activeElement?.dataset?.station, m=curr();
  const steps=story.events.slice(0,idx+1), currentRound=new Map(), closed=new Set();
  for(const e of steps)if(e.check){
    if(e.kind==='revised'){currentRound.set(e.check,e.post);closed.delete(e.check);}
    if(e.kind==='stale'||e.kind==='canceled')closed.add(e.check);
  }
  const earlier=steps.filter(e=>!e.check||((!currentRound.has(e.check)||e.post>=currentRound.get(e.check))&&
    (!closed.has(e.check)||!isReply(e))));
  const recent=earlier.findLast(e=>e.to) || story.events[0];
  // A non-directional receipt still needs both ends of its own check,
  // even if another sibling had the most recent directional message.
  const leg=m.check&&earlier.findLast(e=>e.to&&e.check===m.check);
  const agents=story.actors.length<=3 ? story.actors : [...new Set([m.from,m.to,leg?.from,leg?.to,recent.from,recent.to,
    ...earlier.slice().reverse().flatMap(e=>[e.from,e.to]),...story.actors].filter(Boolean))].slice(0,3);
  const positions=agents.length===3?[[288,55],[83,128],[288,213]]:[[82,136],[298,136]];
  const routes=new Map(), key=e=>e.from+'>'+e.to;
  for(const e of story.events.slice(idx+1)) if(e.to&&!e.check)routes.set(key(e),{...e,later:true});
  for(const e of earlier) if(e.to)routes.set(key(e),e);
  if(leg)routes.set(key(leg),leg);
  const chart=svg('svg',{class:'routes','aria-hidden':'true',viewBox:'0 0 380 284'});
  const defs=svg('defs'),halo=svg('radialGradient',{id:'halo'});
  for(const [offset,opacity] of [[0,.18],[1,0]])halo.append(svg('stop',{offset,'stop-color':'#7684ff','stop-opacity':opacity}));
  defs.append(halo);chart.append(defs);
  for(const [cx,cy] of positions)chart.append(svg('circle',{cx,cy,r:77,fill:'url(#halo)'}));
  const paths=[];
  // A confirmed child reply does not acknowledge a sibling or its parent.
  const waitingReturns=new Set();
  if(story.connector)for(const e of earlier) {
    if(e.kind==='reply')waitingReturns.add(e.check);
    if(['received','stale','canceled'].includes(e.kind))waitingReturns.delete(e.check);
  }
  const ready=waitingReturns.size>0;
  const returnedNow=story.connector && m.kind==='received';
  let hotPath,queued=false;
  for(const e of routes.values()) {
    const f=agents.indexOf(e.from), t=agents.indexOf(e.to);
    if(f<0||t<0)continue;
    const lit=(e.id===m.id || returnedNow && e.kind==='reply' && e.check===m.check) && !e.later;
    const kind=e.later?'later':e.kind==='queue'?'queue':isReply(e)?'reply':'request';
    if(kind==='queue')queued=true;
    const arc=svg('g',{class:'arc '+kind+(lit?' hot':'')+(waitingReturns.has(e.check)&&kind==='reply'?' pending':''),'data-route':e.from+'-'+e.to,'data-from':e.from,'data-to':e.to});
    const path=svg('path',{class:'cord',d:svgRoute(f,t,agents.length)});
    arc.append(path);chart.append(arc);
    if(!e.later && kind!=='queue')paths.push(path);
    if(lit)hotPath=path;
  }
  const nodes=agents.map((a,i)=>{
    const [x,y]=positions[i], hot=!m.system&&(a===m.from||a===m.to);
    const b=btn('point'+(hot?' current':'')+(hot&&m.kind==='received'?' lead':''),avatar(a,'orb'),span('stationName',nameOf(a)));
    b.dataset.station=a;
    b.style.setProperty('--px',x/380*100+'%');b.style.setProperty('--py',y/284*100+'%');
    label(b,'Jump to the next event involving '+nameOf(a));
    return b;
  });
  $('graph').replaceChildren(chart,...nodes);
  for (const path of paths)drawArrow(path);
  if(focused)nodes.find(b=>b.dataset.station===focused)?.focus({preventScroll:true});
  if(animate&&(!waitingReturns.has(m.check)||m.kind!=='reply')&&(m.to||returnedNow)&&m.kind!=='queue')animateAlong(hotPath);
  const legend=[span('',el('i'),'Request'),ready?span('qlegend',el('i'),isEnd()&&m.kind==='unconfirmed'?'Unconfirmed':'Return pending'):span('',el('i'),'Reply')];
  if(ready && earlier.some(e=>isReply(e)&&!waitingReturns.has(e.check)))legend.splice(1,0,span('',el('i'),'Reply'));
  if(queued)legend.push(span('qlegend',el('i'),isEnd()?'Expired':'Queued'));
  if(story.actors.length>3)legend.push(span('smallLegend','3 of '+story.actors.length+' agents'));
  $('legend').replaceChildren(...legend);
  $('line').className=isReply(m)?'reply':m.kind;
  const words=m.kind==='queue'?['Queued for '+nameOf(m.to)]:m.to?[nameOf(m.from),ic('arrow-right'),nameOf(m.to)]:
    [m.kind==='received'?'Received by '+nameOf(m.from):m.kind==='accepted'?'Accepted by '+nameOf(m.from):m.headline];
  $('line').replaceChildren(...words);
}
function transport() {
  if(!story)return;
  const total=story.events.length;
  $('back').disabled=idx===0;$('forward').disabled=isEnd();
  const action=running?'Pause':isEnd()?'Replay':'Play';
  $('play').replaceChildren(ic(running?'pause':'play'));label($('play'),action);
  $('rate').textContent=speed+'×';
  $('clock').textContent=(idx+1)+' / '+total;
  $('scrub').max=total-1;$('scrub').value=idx;
  $('scrub').setAttribute('aria-valuetext','Event '+(idx+1)+' of '+total+'. '+curr().headline);
  const percent=i=> total===1?100:i/(total-1)*100;
  $('progress').hidden=total===1;
  $('fill').style.width=percent(idx)+'%';
  $('ticks').replaceChildren(...story.events.map((e,i)=>{
    const tick=el('i',(i<=idx?'passed ':'')+(i===idx?'here':''));
    tick.style.left=percent(i)+'%';return tick;
  }));
}
function updateStage(animate=false) {
  graph(animate);transport();highlight();storyInfo();
}
function go(pos,{play=false,animate=true,focus=false,automatic=false}={}) {
  if(!story)return;
  if(!automatic)unfollow();
  halt();idx=Math.max(0,Math.min(story.events.length-1,pos));
  running=!!play&&!isEnd();
  let parent=curr().parent,refresh=false;
  while(parent) {
    if(fold.delete(parent))refresh=true;
    parent=story.events.find(x=>x.id===parent)?.parent;
  }
  if(refresh)drawReplies();
  updateStage(animate);
  if(focus&&!$('big').open&&!phone.matches) {
    // The full board indexes actual posts. The read-only projection indexes hops,
    // including lifecycle events that have no corresponding post on the board.
    const post=curr().post;
    const card=$('thread-view')
      ? (post && !$('thread-view').hidden ? (String(post)===$('root').dataset.post?$('root'):$('m'+post)) : null)
      : (idx===0?$('root'):$('messages').querySelector('[data-post="'+idx+'"]'));
    const {top,bottom}=$('main').getBoundingClientRect(),rect=card?.getBoundingClientRect();
    if(rect&&(rect.top<top+2||rect.bottom>bottom-8)) $('main').scrollBy({top:rect.top-(top+bottom-rect.height)/2,behavior:reduce.matches?'instant':'smooth'});
  }
  if(running)timer=setTimeout(()=>go(idx+1,{play:true,focus:true}),2600/speed);
}
function pauseAll(){
  halt();transport();cancelAnimationFrame(flight);$('graph').querySelector('.pulseDot')?.remove();
}
function togglePlay(){
  if(!story)return;
  if(running){pauseAll();return;}
  go(isEnd()?0:idx,{play:true,focus:true});
}
$('play').onclick=togglePlay;
$('back').onclick=()=>go(idx-1,{focus:true});
$('forward').onclick=()=>go(idx+1,{focus:true});
$('rate').onclick=()=>{speed=speed===1?1.5:speed===1.5?2:speed===2?0.5:1;if(running)go(idx,{play:true});else transport();};
$('scrub').oninput=e=>go(Number(e.target.value),{focus:true});
$('graph').onclick=e=>{
  const a=e.target.closest('[data-station]')?.dataset.station;
  if(!a||!story)return;
  for(let i=1;i<=story.events.length;i++){
    const dest=(idx+i)%story.events.length,m=story.events[dest];
    if(!m.system&&(a===m.from||a===m.to)){go(dest,{focus:true});break;}
  }
};
document.addEventListener('visibilitychange',()=>{if(document.hidden)pauseAll();});
reduce.addEventListener('change',()=>{if(reduce.matches)pauseAll();});
