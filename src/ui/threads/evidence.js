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
      if(d.standalone){
        put('Reply from '+nameOf(d.standalone.from),d.standalone.body,d.standalone.post);
        note('This reply has no matching directed request in this view.');
      }
      for(const {request:q,answers,omitted} of d.pairs){
        put(nameOf(q.from)+' asked '+nameOf(q.to),q.body,q.post);
        if(omitted)note('Showing the last three replies. Open the thread for earlier ones.');
        for(const a of answers)put(nameOf(a.from)+' replied',a.body,a.post,'answer');
        if(!answers.length)note('No reply from '+nameOf(q.to)+' linked to #'+q.post+'.');
      }
      if(d.omitted)note('Open the full thread for the remaining requests.');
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
      else if(!d.result&&!d.blocked)note('Waiting for an answer for this round.');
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
      const details=el('details','evidenceFile',el('summary','',d.review.source),el('code','','SHA-256 · '+d.review.sha256));
      summary.append(details);
      note('Local file reference. The caller has not verified the finding here.');
    }else note(d.state==='delivered'?'Delivery confirmed. No local review excerpt is available.':'Only connector activity is available so far.');
    if(title&&g===story.record)$('subject').textContent=title;
    if(title&&g!==story.record)summary.prepend(head(title));
    intro.hidden=true;
    pane.replaceChildren(heading,summary);
  });
}

function showCoverage(){
  const pane=loading('Evidence by route');
  ownerRead(pane,'/api/coverage',data=>{
    const {routes,total}=data;
    const table=el('table','coverageTable');
    table.append(el('thead','',el('tr','',...['Route','Sent','Reply','Source','Seen','Verified'].map(k=>el('th','',k)))));
    const body=el('tbody','');
    for(const r of routes){
      const row=el('tr','',el('th','',nameOf(r.from),' → ',nameOf(r.to)));
      for(const k of ['requests','answered','sourced','received','verified']){
        const id=r.examples[k];
        const cell=el('td','',r[k]?'':'–');
        if(id){
          const b=label(btn('quiet',String(r[k])),'Open an example · '+r.from+' to '+r.to+' · '+k);
          b.onclick=()=>{
            if(!selectTopic(id)){toast('This exchange left the history window.');return;}
            $('sheet').close();
            if(compact.matches)closeNav();
            $('main').scrollTo(0,0);
          };
          cell.append(b);
        }
        row.append(cell);
      }
      body.append(row);
    }
    table.append(body);
    pane.replaceChildren(...[head(total.answered+' of '+total.requests+' requests have a matching reply'),
      p(total.sourced+' with a source · '+total.received+' received by the caller · '+total.verified+' verified by the caller.'),
      data.gaps.receiptsOnly?p(data.gaps.receiptsOnly+' direct returns have a receipt but no saved source.'):null,
      data.gaps.awaitingVerification?boardLink('Review sourced checks ('+data.gaps.awaitingVerification+')','#/work'):null,
      data.gaps.waitingForInput?boardLink('Tasks waiting for input ('+data.gaps.waitingForInput+')','#/attention'):null,
      p('Select a number to inspect an example.'),div('coverageScroll',table),
      p('Source counts a statement or file. Seen requires a receipt. Verified requires the caller to check that answer.'),
      p('Open rooms only. '+data.standalone+' standalone replies excluded. Direct calls cover up to seven days.'+(data.truncated?' History is limited.':'')),
      p('Names identify agent routes. They cannot prove which app or person sent a message.')].filter(Boolean));
  });
}
