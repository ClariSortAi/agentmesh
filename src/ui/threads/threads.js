// When directions are filtered, open the precise handoff that matched. A later
// acknowledgement in the same thread must not point the arrow the other way.
function matchingEvent(g,from,to,since) {
  return g.events.findLast(x=>x.at>=since && ((!from && !to) || x.to) && (!from || x.from===from) && (!to || x.to===to));
}
function filteredEntries() {
  const q = $('query').value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const from = $('source').value, to = $('target').value, age = Number($('age').value);
  const selectedState = categories[$('outcome').value];
  return list.filter(e=>{
    if (tab === 'saved' && !saved.has(e.id)) return false;
    const g = e.g;
    if (tab === 'history') {
      if (selectedState && !selectedState.has(g.state)) return false;
      if ($('outcome').value==='checks' && g.type!=='work') return false;
      if ($('outcome').value==='sources' && !sourceCount(g)) return false;
      if ($('outcome').value==='verified' && (g.type!=='work' || g.state!=='verified')) return false;
      const since = age ? frame.checked - age * 86400000 : 0;
      if (!matchingEvent(g,from,to,since)) return false;
    }
    const index = [e.title,e.tag,e.label,...e.people,...e.people.map(nameOf),g.state,g.type,outcomes[g.state],
      ...g.events.flatMap(m=>[m.post && '#'+m.post,m.kind,m.summary])].join(' ').toLowerCase();
    return q.every(part=>index.includes(part));
  });
}
function fillFilters() {
  for (const id of ['source','target']) {
    const node = $(id), value = node.value;
    const actors = [...new Set([...frame.actors,...(value?[value]:[])])];
    node.replaceChildren(option('Any agent',''), ...actors.map(a=>option(nameOf(a),a)));
    node.value = value;
  }
}
function updateFilters() {
  for (const id of ['all','saved','history']) pressed($(id), tab === id);
  $('historyFilters').hidden = tab !== 'history';
  $('query').parentNode.classList.toggle('filled', !!$('query').value);
  $('total').textContent = list.length || '';
  $('numSaved').textContent = list.filter(t=>saved.has(t.id)).length || '';
}
function threadButton(e) {
  const stack = span('stack',...e.people.slice(0,4).map(x=>avatar(x,'mini')));
  if(e.people.length>4)stack.append(span('extraAgents','+'+(e.people.length-4)));
  const line = span('summaryLine',stack,span('when',e.label));
  const bottom = span('bottomLine',saved.has(e.id)?ic('bookmark'):null,span('people', e.people.map(nameOf).join(' · ')));
  const b = btn('threadItem',line,el('strong','',e.title),bottom);
  const state = e.g.state;
  const status = span('threadState'+(needs.has(state)||state==='ready'?' attention':ongoing(e.g)?' ongoing':returned.has(state)?' returned':''),outcomes[state]);
  const family=workFamily(e.g);
  const steps=family.reduce((n,g)=>n+g.events.length,0);
  if(sourceCount(e.g))status.append(span('steps',sourceLabel(e.g)));
  else if(steps>1)status.append(span('steps',steps+' events'));
  b.append(status);
  b.dataset.pick=e.id;
  pressed(b,e.id===active);
  return b;
}
function drawList() {
  const rows = filteredEntries(), groups = new Map();
  updateFilters();
  for(const e of rows) {
    const group = tab === 'saved' ? 'Saved threads' : tab === 'all' && ongoing(e.g) ? 'In progress' :
      dayLabel(e.g.updated) === dayLabel(frame.checked) ? 'Today' : dayLabel(e.g.updated);
    if (!groups.has(group)) groups.set(group,[]);
    groups.get(group).push(e);
  }
  const box = $('list'), output = document.createDocumentFragment();
  const order = [...groups.keys()].sort((a,b)=>Number(b==='In progress')-Number(a==='In progress'));
  for(const group of order) {
    output.append(el('h2','',group), ...groups.get(group).map(threadButton));
  }
  if (!list.length && tab==='all' && !$('query').value) {
    output.append(div('empty',ic('messages-square'),el('strong','','No conversations yet'),
      el('p','','New exchanges will appear here.')));
  } else if (!rows.length) {
    const noneSaved=tab==='saved' && !$('query').value;
    const reset=btn('quiet','View all threads');reset.dataset.clear='1';
    output.append(div('empty',ic(noneSaved?'bookmark':'search'),el('strong','',noneSaved?'No saved threads':'No matches'),
      el('p','',noneSaved?'Bookmark a conversation to save it here.':'Try another name, date or route.'),reset));
  }
  if(frame && tab!=='saved')output.append(el('p','horizon',historyLabel()));
  const focused = document.activeElement?.dataset?.pick, scroll=box.parentElement.scrollTop;
  box.replaceChildren(output);
  box.parentElement.scrollTop=scroll;
  if (focused) [...box.querySelectorAll('[data-pick]')].find(b=>b.dataset.pick===focused)?.focus({preventScroll:true});
}
function historyLabel() {
  return 'Open-room traffic and up to seven days of direct calls.' +
    (frame?.truncated ? ' Recent history only. Some older events are outside this window.' : '');
}
function saveState() {
  const on=saved.has(active);
  pressed($('save'),on);
  label($('save'),on?'Remove from saved':isRemoteViewer?'Save for this session':'Save thread');
  $('save').replaceChildren(ic(on?'bookmark-check':'bookmark'));
}
function updateHead() {
  $('crumbName').textContent=selected?.title||'Get started';
  $('crumbLabel').textContent = tab==='history'?'History':tab==='saved'?'Saved':'Conversations';
  for (const id of ['mobileMap','toggleRight','save']) $(id).hidden = !story;
  document.title=(selected?.title ? selected.title+' · ' : '')+(isRemoteViewer?'Remote viewer · ':'')+'AgentMesh';
  saveState();
}
function author(m) {
  const who=div('who',el('b','',m.system?'Delivery update':nameOf(m.from)));
  if(m.to&&!m.system)who.append(span('to',ic('arrow-right'),span('sr',' to '),nameOf(m.to)));
  if(m.post)who.append(span('msgnum','#'+m.post));
  return who;
}
function timestamp(m) {
  const n=el('time','',m.time);
  if(m.at){n.dateTime=new Date(m.at).toISOString();n.title=stamp(m.at)+' · '+moment(m.at);}
  return n;
}
function stepBtn(index,cls,...content) {
  const node=btn(cls,...content);node.dataset.step=index;return node;
}
function renderTopic() {
  const first=story.events[0], who=author(first);
  who.className='rootAuthor';
  const meta=div('topicMeta',avatar(first.from,'rootFace'),who,timestamp(first));
  const n=story.events.length-1, replies=story.events.filter(isReply).length;
  const count=story.connector ? replies+' '+(replies===1?'reply':'replies') :
    n===0?'No updates yet':n+' '+(n===1?'update':'updates');
  const details=div('recordNote',span('dateLine',story.date),span('',selected.tag),span('',sourceLabel(story.record)));
  const actions=div('rootActions',stepBtn(0,'readRoute',ic('git-branch'),'Trace request'),span('metaDivider'),span('',ic('message-circle'),count));
  $('root').replaceChildren(meta,el('h1','',story.topic),stepBtn(0,'rootText',first.body),details,actions);
  $('root').querySelector('h1').id='subject';
  $('replies').textContent=story.connector?'Receipts':'Conversation';
  if(story.linked)$('root').append(el('p','asideCopy',story.linked+' linked '+(story.linked===1?'check':'checks')+' · Each answer returns to its own caller.'));
  if(story.record?.partial||story.partial)$('root').append(el('p','warn','Part of this conversation is outside the history window.'));
}
function comment(m,depth=0) {
  const index=story.events.indexOf(m), kids=childrenOf(m.id), closed=fold.has(m.id);
  const body=stepBtn(index,'bodyText',m.body);
  label(body,'Trace '+(m.system?'delivery update':nameOf(m.from)+' message')+'. '+m.body);
  body.removeAttribute('title');
  const text=div('postText',div('byline',author(m),timestamp(m)),body);
  if(m.check&&m.kind==='request'&&m.parent)text.append(span('ack',ic('git-branch'),'Linked check #'+m.post));
  if(m.kind==='received')text.append(span('ack',ic('check-check'),'Delivered to '+nameOf(m.from)));
  if(m.parent&&isReply(m)) {
    const p=story.events.find(e=>e.id===m.parent);
    if(p?.post) {
      const parent=btn('parentRef',ic('corner-down-right'),'Reply to #'+p.post);
      parent.dataset.parent=p.id;text.append(parent);
    }
  }
  const post=div('post',m.system?span('avatar system',ic('clock-3')):avatar(m.from),text);
  post.dataset.post=index;
  const li=el('li','branch depth'+depth+(closed?' folded':'')+(kids.length?' family':''),post);
  if(kids.length) {
    const foldBtn=label(btn('fold',ic(closed?'plus':'minus')),(closed?'Expand':'Collapse')+' replies to '+nameOf(m.from));
    foldBtn.dataset.fold=m.id;foldBtn.setAttribute('aria-expanded',String(!closed));post.append(foldBtn);
    if(closed) {
      const more=btn('unfold',ic('plus'),kids.length+' hidden '+(kids.length===1?'reply':'replies'));
      more.dataset.fold=m.id;li.append(more);
    } else li.append(el('ol','',...kids.map(x=>comment(x,depth+1))));
  }
  return li;
}
function drawReplies() {
  const start=story.events[0].id;
  const roots=story.events.slice(1).filter(m=>!m.parent||m.parent===start);
  $('replies').parentElement.hidden=!roots.length&&story.record.type==='post'&&!!currentHost.thread;
  $('messages').replaceChildren(...roots.map(x=>comment(x)));
  const parents=story.events.slice(1).filter(m=>childrenOf(m.id).length);
  $('foldAll').hidden=!parents.length;
  $('foldAll').replaceChildren(ic(fold.size?'plus':'chevrons-down-up'), (fold.size?'Expand ':'Collapse ')+(story.connector?'receipts':'replies'));
  $('ending').replaceChildren();
  if(!roots.length)$('ending').append(el('p','quietState',story.events[0].kind==='reply'?'Only this return is in the current window.':'No reply linked to this request yet.'));
  currentHost.thread?.(story.record);
  highlight();
}
function highlight() {
  $('root').classList.toggle('focused',idx===0);
  for(const e of $('messages').querySelectorAll('[data-post]')) e.classList.toggle('focused',Number(e.dataset.post)===idx);
  for(const e of $('article').querySelectorAll('[data-step]')) pressed(e,Number(e.dataset.step)===idx);
}
function additional() {
  const g=selectedExchange(), first=g.events[0];
  const same=frame.items.filter(other=>{
    const start=other.events[0];
    return other.type===g.type && start.from===first.from && start.to===first.to && start.kind!=='reply';
  });
  const durations=[];
  for(const other of same) {
    const start=other.events[0];
    const round=other.events.slice(Math.max(0,other.events.map(e=>e.kind).lastIndexOf('revised')));
    if(other.type==='work' && ['canceled','stale'].includes(other.state))continue;
    const answer=direct(other)||other.type==='work'
      ? round.find(e=>e.kind==='received')
      : other.events.find(e=>e.from===start.to && e.to===start.from &&
        (e.kind==='reply' && e.parent===start.k || e.kind==='completed' && e.reply));
    if(answer && answer.at>=round[0].at)durations.push(answer.at-round[0].at);
  }
  durations.sort((a,b)=>a-b);
  const n=durations.length;
  const median=n ? Math.round((durations[(n-1)>>1]+durations[n>>1])/2) : 0;
  const info=div('realInfo',el('h3','','Route history'),
    el('p','',nameOf(first.from)+' → '+nameOf(first.to)),
    el('p','',same.length ? (direct(g)||g.type==='work'?'Confirmed returns':g.type==='task'?'Completed tasks':'Linked replies')+' · '+n+' of '+same.length+
      (n?(n===1?' · ':' · Median ')+spanTime(median):'')+'.':
      'No requests started in this direction in the available history.'));
  if(same.length)info.append(el('p','asideCopy',same.filter(sourceCount).length+' with sources · '+same.filter(x=>x.type==='work'&&x.state==='verified').length+' verified by caller'));
  if(frame.truncated)info.append(el('p','asideCopy','Recent history only.'));
  const b=btn('readRoute',ic('list-filter'),'View this route in history');b.dataset.route='1';info.append(b);
  return info;
}
// A linked check has its own question, recipient, answer and sources, even
// when it appears as a child in the parent conversation's timeline.
function selectedExchange() {
  const key=curr()?.check;
  return key ? story.checks.find(g=>g.key===key) : story.record;
}
function storyInfo() {
  const m=curr(),g=selectedExchange();
  if(story.record.type==='work'){
    $('jump').replaceChildren(additional());
    $('root').querySelector('.recordNote').lastChild.textContent='Check #'+g.thread+' · '+sourceLabel(g);
  }
  currentHost.inspect?.(g);
  const icon=m.tone==='fail'?'circle-x':m.tone==='ok'?'circle-check':m.tone==='hold'?'pause':'activity';
  $('context').replaceChildren(div('resolution '+(m.tone||'open'),div('decision',ic(icon),el('h3','',m.headline)),el('p','',m.meaning)));
  $('largeText').replaceChildren(el('strong','',m.headline),span('',m.meaning));
  $('sr').textContent=m.headline+'. '+m.meaning;
}
