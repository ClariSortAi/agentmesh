// Owner board only. Every statement on this page comes from an explicit receipt.
const actions=(()=>{
  const root=$('actionBody'), info=$('actionInfo'), aside=$('actionAside'), title=$('actions-h');
  const search=$('actionSearch'), refresh=$('actionRefresh'), tabs=$('actionTabs');
  let data,route,generation=0,timer,group='all',limit=30;
  const words={git:'Git',vercel:'Vercel',codex:'Codex','claude-code':'Claude Code',reports:'Local reports',deploy:'Deployments',push:'Pushes'};
  const word=x=>Object.hasOwn(words,x)?words[x]:x;
  const when=ms=>new Date(ms).toLocaleString(undefined,{month:'short',day:'numeric',year:'numeric',hour:'numeric',minute:'2-digit',second:'2-digit',timeZoneName:'short'});
  const time=ms=>h('time',{dateTime:new Date(ms).toISOString(),title:when(ms)},when(ms));
  const link=(caption,key)=>h('a',{class:'link',href:'#/actions/'+key},caption);
  const note=value=>h('p',{class:'viewIntro'},value);
  const who=e=>e.match==='multiple'?'Multiple matches':e.actor?nameOf(e.actor.agent):'Unknown agent';
  const status={matched:'Session matched',unknown:'Unattributed',multiple:'Conflicting evidence',reported:'Self-reported'};
  const badge=e=>h('span',{class:'actionMatch '+e.match},status[e.match]);
  const agent=e=>h('span',{class:'actionAgent'},e.actor?face(e.actor.agent):desk.ic('circle-help'),who(e));
  const action=e=>e.action==='deploy'?'Deployment':e.action==='push'?'Push':e.action.replaceAll('-',' ');
  const headline=e=>action(e)+' · '+(e.source==='git'?e.subject.split('/').at(-1):e.subject);
  const path=e=>[word(e.source),e.environment,e.ref,e.revision?.slice(0,10)].filter(Boolean).join(' · ');
  const row=e=>h('a',{class:'checkRow actionItem',href:'#/actions/'+e.key},
    h('div',{class:'actionLine'},agent(e),badge(e),time(e.at)),h('strong',null,headline(e)),
    h('div',{class:'actionLine'},h('span',null,path(e)),h('span',{class:'actionState '+e.state},e.state)));
  function list(){
    if(!data||!route||route.key)return;
    const terms=search.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const rows=data.items.filter(e=>{
      if(group==='unmatched'?e.match==='matched':group!=='all'&&group!==e.action)return false;
      if(!terms.length)return true;
      const line=[who(e),action(e),e.actor?.session,e.run,e.revision,e.ref,e.environment,e.subject,e.repo,e.source,e.state,e.trigger,e.key].join(' ').toLowerCase();
      return terms.every(term=>line.includes(term));
    });
    for(const b of tabs.children)b.setAttribute('aria-pressed',String(b.dataset.group===group));
    const more=h('button',{class:'btn actionMore',type:'button'},'Show more');
    more.onclick=()=>{limit+=30;list();root.children[limit-30]?.focus();};
    root.replaceChildren(...rows.slice(0,limit).map(row),rows.length>limit&&more);
    if(!rows.length)root.append(note(data.items.length?'No matching actions. Try a project name, branch, session or commit.':'No action receipts yet. Local tools can report actions with agentmesh record.'),
      !data.items.length&&h('details',null,h('summary',null,'Connect an action source'),
        note('Tools can append version 1 receipts to action-receipts.jsonl in the AgentMesh folder. For automatic matching, enable Git and your native sessions in action-sources.json. See docs/action-history.md in the project.')));
  }
  const line=(k,v)=>v?h('div',null,h('dt',null,k),h('dd',null,v)):null;
  function evidence(e){
    const steps=h('ol',{class:'actionProof'}),chronology=[];
    const step=(caption,ms,descr)=>chronology.push({ms,node:h('li',null,h('strong',null,caption),time(ms),note(descr))});
    const trigger=e.cause&&data.items.find(p=>p.key===e.cause);
    if (e.origin==='push')step('Local Git push',e.at,'The tracking branch for '+e.ref+' moved to '+e.revision.slice(0,10)+' by push.');
    if (trigger)step('Git push to '+trigger.ref,trigger.at,link('Open the matching push',trigger.key));
    if(e.actor)step(e.match==='reported'?'Reported by '+who(e):who(e)+' returned a successful tool result',e.actor.at,
      e.match==='reported'?'This is a claim from the reporting tool.':trigger||e.action==='push'?'The destination, branch and commit transition match the local Git record.':'The create operation returned this exact run ID.');
    if(e.origin==='run')step(word(e.source)+' recorded the '+action(e).toLowerCase(),e.at,
      trigger?'The repository, branch, full commit and provider push time match.':e.trigger==='git'?'Git triggered this run. The available local records did not establish a unique push.':'Run '+e.run);
    steps.append(...chronology.sort((a,b)=>a.ms-b.ms).map(s=>s.node));
    if(e.match==='unknown')steps.append(h('li',null,h('strong',null,'Agent unknown'),note('No matching native result was found in the available history. Account names, commit authors and timing alone cannot establish who acted.')));
    if(e.match==='multiple')steps.append(h('li',null,h('strong',null,'Attribution withheld'),note('The records disagree or identify more than one session.')));
    return steps;
  }
  function detail(){
    const e=data.items.find(e=>e.key===route.key);
    if(!e){root.replaceChildren(note('This action is outside the available history.'));return;}
    const actor=e.actor, session=actor?.session;
    const name=headline(e);
    setText(title,name);setBaseTitle(name+' · AgentMesh');
    const summary=h('div',{class:'actionBy'},agent(e),badge(e),h('span',{class:'actionState '+e.state},e.state));
    const facts=h('dl',{class:'actionFacts'},line('Recorded',time(e.at)),line('Source',word(e.source)),
      line('Environment',e.environment),line('Trigger',e.trigger),line('Repository',e.repo),
      line('Branch',e.ref),line('Revision',e.revision&&h('code',null,e.revision)),line('Run ID',e.run&&h('code',null,e.run)),
      line('Session',session&&h('code',null,session)));
    const tools=h('div',{class:'actionLinks'});
    for(const [value,label] of [[session,'session ID'],[e.run,'run ID'],[e.revision,'revision']]){
      if(!value)continue;
      const copy=h('button',{type:'button',class:'btn'},'Copy '+label);
      copy.onclick=async()=>{try{await navigator.clipboard.writeText(value);notice('Copied '+label+'.');}catch{notice('Select and copy the '+label+' above.');}};
      tools.append(copy);
    }
    const related=data.items.filter(x=>x.cause===e.key);
    root.replaceChildren(summary,h('h2',null,'Evidence'),evidence(e),h('h2',null,'Details'),facts,tools,
      related.length?h('h2',null,'Triggered by this push'):null,...related.map(row));
  }
  function paint(){
    const selected=route.key;
    $('actionsBack').hidden=!selected;$('actionFinder').hidden=!!selected;
    setText(title,'Action history'); setBaseTitle('Action history · AgentMesh');
    setText(info,data.at?'Checked '+when(data.at):'Local evidence from this computer.');
    const problems={git:'A repository could not be read.',native:'A session folder could not be read.',vercel:'Vercel could not refresh. Check your CLI login.',settings:'Check action-sources.json for invalid settings.',cache:'Could not save the latest results.',reports:'Some reports could not be read.'};
    const failures=data.issues.filter(k=>problems[k]);
    if(failures.length)info.append(h('span',{class:'actionWarning'},' '+failures.map(x=>problems[x]).join(' ')+' Earlier receipts may still appear.'));
    if(data.issues.includes('limited')||data.truncated)info.append(' · Recent records only');
    const selectedActions=new Set(data.items.map(e=>e.action).filter(a=>!['all','unmatched'].includes(a)));
    const filter=[['all','All'],...[...selectedActions].slice(0,5).map(x=>[x,word(x)]),['unmatched','Unconfirmed']];
    if(!filter.some(([key])=>key===group))group='all';
    tabs.replaceChildren(...filter.map(([key,caption])=>{
      const b=h('button',{type:'button','data-group':key},caption);
      b.onclick=()=>{group=key;limit=30;list();};
      return b;
    }));
    const local=data.sources.map(x=>{
      const issue=data.issues.includes(x)||data.issues.includes('native')&&['claude-code','codex'].includes(x);
      return h('li',null,desk.ic(issue?'circle-alert':'check'),word(x)+(issue?' · Check connection':''));
    });
    aside.replaceChildren(h('h2',null,'Sources on this computer'),
      local.length?h('ul',null,...local):note('No sources configured yet.'),
      note('Session matches require a successful tool result tied to the same action. A shared account is insufficient.'),
      h('h2',null,'Coverage'),note('Recent session records can be incomplete. An unknown agent means there is no single match in the available evidence.'),
      note('Only the local owner board shows this history.'));
    if(selected)detail();else list();
  }
  async function load(sync=false,explicit=false){
    const version=++generation;clearTimeout(timer);
    refresh.disabled=true;setText(refresh,sync?'Refreshing…':'Loading…');
    try {
      const value=await api(sync?'/api/actions/refresh':'/api/actions',sync?{}:undefined,explicit);
      if(generation!==version)return;
      const same=data && value.at===data.at && data.items[0]?.key===value.items[0]?.key && data.items.length===value.items.length;
      data=value;
      if(!same || explicit)paint();
      if(!sync&&data.sources.length&&Date.now()-(data.at||0)>60000&&!document.hidden)return load(true);
      timer=setTimeout(()=>{if(route&&!document.hidden)load(true);},60000);
    }catch(e){
      if(generation!==version)return;
      if(e.status===401){data=null;root.replaceChildren();aside.replaceChildren();setText(refresh,'Sign in');}
      setText(info,e.message);
    }finally{
      if(generation===version){refresh.disabled=false;if(refresh.textContent!=='Sign in')setText(refresh,'Refresh');}
    }
  }
  search.oninput=()=>{limit=30;list();};
  refresh.onclick=()=>load(true,true);
  document.addEventListener('visibilitychange',()=>{if(route&&!document.hidden)load();});
  function enter(r) {
    generation++;clearTimeout(timer);route=r.view==='actions'?r:null;
    aside.hidden=!route;data=null;root.replaceChildren();aside.replaceChildren();
    if(!route)return;
    $('actionFinder').hidden=!!r.key;$('actionsBack').hidden=!r.key;
    setText(title,'Action history');setText(info,'Reading local records…');load();
  }
  return {enter};
})();
