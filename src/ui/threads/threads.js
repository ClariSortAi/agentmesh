// When directions are filtered, open the precise handoff that matched. A later
// acknowledgement in the same thread must not point the arrow the other way.
function matchingEvent(g,from,to,since) {
  return g.events.findLast(x=>x.at>=since && ((!from && !to) || x.to) && (!from || x.from===from) && (!to || x.to===to));
}
function filteredEntries() {
  const q = $('query').value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const from = $('source').value, to = $('target').value, age = Number($('age').value);
  const selectedState = categories[$('outcome').value];
  const examples = demos.map(t=>({ ...t, people:members(t) }));
  return [...list,...examples].filter(e=>{
    if (tab === 'saved' && !saved.has(e.id)) return false;
    const g = e.g;
    if (tab === 'history') {
      if (!g || (selectedState && !selectedState.has(g.state))) return false;
      const since = age ? frame.checked - age * 86400000 : 0;
      if (!matchingEvent(g,from,to,since)) return false;
    }
    const index = [e.title,e.tag,e.label,...e.people,...e.people.map(nameOf),g?.state,g?.type,g && outcomes[g.state],
      ...(g?.events || []).flatMap(m=>[m.post && '#'+m.post,m.kind,m.summary])].join(' ').toLowerCase();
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
  $('numSaved').textContent = [...list,...demos].filter(t=>saved.has(t.id)).length || '';
}
function threadButton(e) {
  const stack = span('stack',...e.people.slice(0,4).map(x=>avatar(x,'mini')));
  if(e.people.length>4)stack.append(span('extraAgents','+'+(e.people.length-4)));
  const line = span('summaryLine',stack,span('when',e.label));
  const bottom = span('bottomLine',saved.has(e.id)?ic('bookmark'):null,span('people', e.people.map(nameOf).join(' · ')));
  const b = btn('threadItem',line,el('strong','',e.title),bottom);
  if(e.g) {
    const state = e.g.state;
    const status = span('threadState'+(needs.has(state)||state==='ready'?' attention':ongoing(e.g)?' ongoing':returned.has(state)?' returned':''),outcomes[state]);
    const family=workFamily(e.g);
    const steps=family.reduce((n,g)=>n+g.events.length,0);
    if(steps>1)status.append(span('steps',steps+' events'));
    b.append(status);
  }
  b.dataset.pick=e.id;
  pressed(b,e.id===active);
  return b;
}
function drawList() {
  const rows = filteredEntries(), groups = new Map();
  updateFilters();
  for(const e of rows) {
    const group = !e.g ? 'Try it' : tab === 'saved' ? 'Saved threads' : tab === 'all' && ongoing(e.g) ? 'In progress' :
      dayLabel(e.g.updated) === dayLabel(frame.checked) ? 'Today' : dayLabel(e.g.updated);
    if (!groups.has(group)) groups.set(group,[]);
    groups.get(group).push(e);
  }
  const box = $('list'), output = document.createDocumentFragment();
  const showingExamples = !real() && !!story;
  const order = [...groups.keys()].sort((a,b)=>{
    const priority = k=>k==='Try it'?(showingExamples?-2:1):k==='In progress'?-1:0;
    return priority(a)-priority(b);
  });
  if(tab==='all' && !showingExamples && list.length>3 && !$('query').value) {
    const demo = btn('tryLink',ic('play'),'Try the three-agent replay');
    demo.dataset.pick='release';output.append(demo);
  }
  for(const group of order) {
    output.append(el('h2','',group), ...groups.get(group).map(threadButton));
  }
  if (!rows.length) {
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
  $('crumbLabel').textContent = tab==='history'?'History':tab==='saved'?'Saved':'Threads';
  $('mode').hidden = !story || real();
  $('mode').replaceChildren(ic(story?.lab?'flask-conical':'play'),'Simulation');
  $('openSettings').hidden=!story||real();
  const action=story?.lab?'Compare rules':'Set up replay';
  $('openSettings').replaceChildren(ic('sliders-horizontal'),span('',action));
  label($('openSettings'),action);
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
  const n=el('time','',story.lab?'Event '+m.time:m.time);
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
  const result=story.lab?span(strict?'warn':'errorText',ic(strict?'circle-dashed':'circle-x'),strict?'Still open':'Closed with “A dozen copies”'):null;
  const n=story.events.length-1;
  const count=story.lab?'2 questions · 1 reply':story.connector ? story.events.filter(isReply).length+' '+(story.events.filter(isReply).length===1?'reply':'replies') :
    n===0?'No updates yet':n+' '+(n===1?'update':'updates');
  const details=real()?div('recordNote',span('dateLine',story.date),span('',selected.tag),span('',story.record.label?'Summary':'Metadata only')):null;
  const actions=div('rootActions',stepBtn(0,'readRoute',ic('git-branch'),'Trace request'),span('metaDivider'),span('',ic('message-circle'),count));
  $('root').replaceChildren(...[meta,el('h1','',story.topic),stepBtn(0,'rootText',first.body),result,details,actions].filter(Boolean));
  $('root').querySelector('h1').id='subject';
  $('replies').textContent=story.lab?'Routing test':story.connector?'Receipts':'Conversation';
  if(story.linked)$('root').append(el('p','asideCopy',story.linked+' linked '+(story.linked===1?'check':'checks')+' · Each answer returns to its own caller.'));
  if(story.record?.partial||story.partial)$('root').append(el('p','warn','Part of this conversation is outside the history window.'));
}
function testLink() {
  const action=btn('testLink',span('signFail',ic('circle-x')),
    span('testInfo',el('strong','','Clean install failed'),el('small','','Windows · Build 48')),ic('chevron-right'));
  action.dataset.test='1';return action;
}
function comment(m,depth=0) {
  const index=story.events.indexOf(m), kids=childrenOf(m.id), closed=fold.has(m.id);
  const body=stepBtn(index,'bodyText',m.body);
  label(body,'Trace '+(m.system?'delivery update':nameOf(m.from)+' message')+'. '+m.body);
  body.removeAttribute('title');
  const text=div('postText',div('byline',author(m),timestamp(m)),body);
  if(m.test)text.append(testLink());
  if(m.check&&m.kind==='request'&&m.parent)text.append(span('ack',ic('git-branch'),'Linked check #'+m.post));
  if(m.ack || m.kind==='received')text.append(span('ack',ic('check-check'),real()?'Delivered to '+nameOf(m.from):'Back in the original conversation'));
  if(m.late)text.append(span('warn',ic('clock-3'),'Checked build 48 only'));
  if(story.lab && m.id==='b')text.append(span('ack',ic('check-check'),'Answered · A dozen copies'));
  if(real()&&m.parent&&isReply(m)) {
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
  $('messages').replaceChildren(...roots.map(x=>comment(x)));
  const parents=story.events.slice(1).filter(m=>childrenOf(m.id).length);
  $('foldAll').hidden=!parents.length;
  $('foldAll').replaceChildren(ic(fold.size?'plus':'chevrons-down-up'), (fold.size?'Expand ':'Collapse ')+(story.connector?'receipts':'replies'));
  $('ending').replaceChildren();
  if(!roots.length)$('ending').append(el('p','quietState',story.events[0].kind==='reply'?'Only this return is in the current window.':'No reply linked to this request yet.'));
  if(real() && currentHost.thread)currentHost.thread(story.record);
  highlight();
}
function highlight() {
  $('root').classList.toggle('focused',idx===0);
  for(const e of $('messages').querySelectorAll('[data-post]')) e.classList.toggle('focused',Number(e.dataset.post)===idx);
  for(const e of $('article').querySelectorAll('[data-step]')) pressed(e,Number(e.dataset.step)===idx);
}
function optionsRow(title,caption,icon,key) {
  const b=btn('optionRow',span('optionCopy',span('',title),el('b','',caption)),ic(icon));
  b.dataset.config=key;
  return b;
}
function additional() {
  if (active==='release')return div('subInfo',optionsRow('Scenario',scenarios.find(s=>s.id===scenario).label,'chevron-down',1),
    optionsRow('Participants',actors.map(nameOf).join(' → '),'settings-2',2));
  if(story.lab) {
    const split=div('split');
    for(const [key,text] of [['old','Thread'],['new','Exact request']]) {
      const b=btn('',text);b.dataset.match=key;pressed(b,key===(strict?'new':'old'));split.append(b);
    }
    return div('compare',el('h3','','Match a reply by'),split,el('p','',strict?
      'The current worker matches the dispatch. The first question still needs an answer.':
      'The old rule closed both tasks after one reply to a shared thread.'));
  }
  const g=story.record, first=g.events[0];
  const same=frame.items.filter(other=>{
    const start=other.events[0];
    return other.type===g.type && start.from===first.from && start.to===first.to && start.kind!=='reply';
  });
  const durations=[];
  for(const other of same) {
    const start=other.events[0];
    const round=other.events.slice(Math.max(0,other.events.map(e=>e.kind).lastIndexOf('revised')));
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
  if(frame.truncated)info.append(el('p','asideCopy','Recent history only.'));
  const b=btn('readRoute',ic('list-filter'),'View this route in history');b.dataset.route='1';info.append(b);
  return info;
}
function storyInfo() {
  const m=curr();
  const icon=m.tone==='fail'?'circle-x':m.tone==='ok'?'circle-check':m.tone==='hold'?'pause':m.kind==='queue'?'clock-3':'activity';
  $('context').replaceChildren(div('resolution '+(m.tone||'open'),div('decision',ic(icon),el('h3','',m.headline)),el('p','',m.meaning)));
  $('largeText').replaceChildren(el('strong','',m.headline),span('',m.meaning));
  $('sr').textContent=m.headline+'. '+m.meaning;
}
