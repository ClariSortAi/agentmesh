// Only the loopback board includes this controller. Never package it for a display.
if (location.hash.startsWith('#/')) location.replace('/board' + location.hash);
if (location.hostname !== 'localhost') location.replace('http://localhost:' + location.port + '/' + location.hash);
const SESSION = 'agentmesh-session';
const session = () => { try { return sessionStorage.getItem(SESSION); } catch (error) { console.warn('board: could not read the sign-in', error); return null; } };
const keepSession = value => { try { sessionStorage.setItem(SESSION, value); } catch (error) { console.warn('board: could not keep the sign-in', error); } };
const toBytes = text => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const toText = buffer => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const keyList = list => list.map(k => ({ ...k, id: toBytes(k.id) }));
const canPasskey = () => Boolean(window.isSecureContext && window.PublicKeyCredential && navigator.credentials);
function passkeyError(error) {
  console.warn('board: the passkey did not work', error);
  return Object.assign(new Error({ NotAllowedError: 'Nothing was sent, because the passkey was not confirmed.', InvalidStateError: 'This passkey has already been added.', SecurityError: 'Passkeys do not work at this address.' }[error.name] ?? `The passkey did not work: ${error.message}`), { passkey: true });
}
/** Asks for a passkey the owner has already added. */
async function askPasskey(options) {
  if (!canPasskey()) throw new Error(`This page cannot use passkeys. Open ${'the board on localhost'} in a browser that can.`);
  let answer;
  try { answer = await navigator.credentials.get({ publicKey: { ...options, challenge: toBytes(options.challenge), allowCredentials: keyList(options.allowCredentials) } }); } catch (error) { throw passkeyError(error); }
  const { authenticatorData, clientDataJSON, signature } = answer.response;
  return { id: answer.id, authenticatorData: toText(authenticatorData), clientDataJSON: toText(clientDataJSON), signature: toText(signature) };
}
let signing = null;
/** One sign-in at a time, however many changes wait for it. */
function signIn() {
  signing ??= (async () => {
    const { prove } = await api('/api/owner/options', { for: 'sign-in' });
    keepSession((await api('/api/owner/sign-in', { proof: await askPasskey(prove) })).session);
  })().finally(() => { signing = null; });
  return signing;
}
async function api(path, body, retry = true) {
  // GETs time out so one hung request can't stall polling; POSTs don't, since aborting a saved post would invite a duplicate.
  const init = body === undefined ? { cache: 'no-store', signal: AbortSignal.timeout(15000), headers:session()?{'X-AgentMesh-Session':session()}:{} } : { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json', ...(session() && { 'X-AgentMesh-Session': session() }) }, body: JSON.stringify(body) };
  const offline = () => Object.assign(new Error("Can't reach the hub."), { offline: true });
  let res;
  try { res = await fetch(path, init); } catch (error) {
    console.warn('board: %s unreachable', path, error);
    throw offline();
  }
  let data = null;
  try { data = await res.json(); } catch (error) {
    console.warn('board: %s answered %d without JSON', path, res.status, error);
    if (error.name === 'TimeoutError' || error.name === 'AbortError') throw offline();
  }
  if (res.status === 401 && data?.code === 'sign_in' && retry) { await signIn(); return api(path, body, false); } // The hub refused before it did anything, so sending it again is safe.
  if (!res.ok) throw Object.assign(new Error((data && typeof data.error === 'string' && data.error) || `The hub answered ${res.status}.`), { status: res.status, code: data?.code });
  if (!data || typeof data !== 'object') throw Object.assign(new Error('The hub sent an unreadable answer.'), { status: res.status });
  return data;
}
function boardLink(title,fragment='') {
  const a=el('a','source',ic('arrow-up-right'),title);
  a.href='/board'+fragment;
  return a;
}
let pollTimer=0, fetching=null, repeat=false;
async function poll() {
  if(fetching){repeat=true;return fetching;}
  clearTimeout(pollTimer);
  fetching=(async()=>{
    try{receive(await api('/api/conversations'));}
    catch(err){console.warn('AgentMesh refresh failed',err.name);lost();}
    finally{
      fetching=null;
      if(!document.hidden)pollTimer=setTimeout(poll,repeat?0:online?1700:3500);
      repeat=false;
    }
  })();
  return fetching;
}
function hint(a) {
  if(isClosed(a))return 'Session closed';
  const route=a.ownerRoute;
  if(needsListener(a))return listenerLabel(a)+' · '+route.reason;
  if(listening(a)){
    const detail=({automatic:'Your questions can start automatically.',queued:'Your questions will queue.',
      'check-in':'Your messages wait for check-in.',blocked:'You cannot send from this board.'})[route?.status];
    return 'Listening for agents. '+(detail||'Choose a sender in Ask to check delivery.');
  }
  return route?delivery[route.status][0]+' · '+route.reason:'Waiting for delivery information';
}
function field(caption,input) {
  return el('label','inputGroup',el('strong','',caption),input);
}
function loading(title) {
  const pane=div('localPane',p('Loading…'));
  sheet(title,pane);
  return pane;
}
function messageStatus(pane,text) {
  const n=el('p','feedback',text);n.setAttribute('role','status');pane.prepend(n);
}
// Both entry points require the same explicit confirmation. In Ask, update
// only this step so the rest of the form stays in the current tab.
function connectionStep(a,done) {
  const prog=a.program;
  if(!prog?.connects||prog.connected||isClosed(a)||listening(a)||needsListener(a))return null;
  const install=btn('solid','Connect '+a.name);
  const step=div('connectionStep',p('This adds AgentMesh tools to the program’s settings. Restart the agent afterward.'),install);
  install.onclick=async()=>{
    install.disabled=true;
    try {
      const result=await api('/api/discover/connect',{id:prog.id});
      if(!install.isConnected)return;
      const note=result.label+(result.already?' was already configured.':' is configured.')+' Restart the agent and have it check its inbox.';
      if(done)await done(note);
      else step.replaceChildren(p(note));
    } catch(err){if(install.isConnected){install.disabled=false;messageStatus(step,err.message);}}
  };
  return step;
}
function routeHelp(a) {
  const profile=boardLink('Details for '+a.name,'#/a/'+encodeURIComponent(a.name));
  const reason=p(a.ownerRoute?.reason||'Check this agent’s connection.');
  const step=connectionStep(a,note=>roster(false,note));
  if(step) {
    sheet('Connect '+nameOf(a.name),reason,step,profile);
    return;
  }
  const connect=btn('plain','Connect agents');connect.onclick=()=>roster();
  sheet(nameOf(a.name),reason,needsConnection(a)?el('code','snippet','agentmesh connect '+a.name):null,div('dialogActions',profile,connect));
}
function rosterRow(a) {
  const card=div('rosterRow',avatar(a.name),div('agentBlurb',el('b','',a.name),span('',hint(a))));
  const prog=a.program,blocked=ownerStatus(a)==='blocked'&&!needsListener(a);
  const action=btn('plain',blocked?(prog?.connects&&!prog.connected&&!listening(a)?'Connect':'Details'):'Ask');
  action.onclick=()=>blocked?routeHelp(a):compose(a.name);
  action.dataset.rosterAgent=a.name;
  label(action,action.textContent+' '+a.name);card.append(action);
  const row=div('agentEntry',card);
  if(prog&&!prog.connects&&!prog.connected&&!isClosed(a)&&!listening(a)&&!needsListener(a))row.append(el('code','','agentmesh connect '+a.name));
  return row;
}
function refreshRosterRows(agents) {
  const list=$('rosterAgents');
  if(!list)return;
  const focus=document.activeElement?.dataset?.rosterAgent;
  const open=agents.filter(a=>!isClosed(a)).sort(orderAgents);
  list.replaceChildren(...(open.length?[head('On this board'),...open.map(rosterRow)]:[
    head('Nothing running yet?'),p('Open an agent such as Claude Code or Codex and scan again. For manual setup, run this in your terminal and follow the instructions.'),el('code','snippet','agentmesh connect codex')]));
  if(focus)([...list.querySelectorAll('button')].find(b=>b.dataset.rosterAgent===focus)||$('scan')).focus({preventScroll:true});
}
async function roster(scan=false,note='') {
  const pane=loading('Connect agents');
  try{
    if(scan) {
      pane.replaceChildren(p('Looking for agents on this computer…'));
      const result=await api('/api/discover',{});
      note=result.joined?.length?'Added '+result.joined.join(', ')+'.':'Scan complete. No new agents joined.';
    }
    const [{agents},found]=await Promise.all([api('/api/agents'),api('/api/discover')]);
    if(!pane.isConnected)return;
    const find=btn('solid',ic('search'),'Find agents');find.id='scan';
    find.onclick=()=>roster(true);
    pane.replaceChildren(p('Scan for running apps. After setup, restart the app. For a messaging-only connection, ask the app to listen for new AgentMesh questions.'),find);
    if(note)messageStatus(pane,note);
    if(found.running.length) {
      pane.append(head('Found on this computer'));
      for(const program of found.running) {
        const add=btn('plain','Add');
        add.onclick=async()=>{
          add.disabled=true;
          try{await api('/api/discover/add',{id:program.id});await roster(false,'Added to the board.');}
          catch(err){add.disabled=false;messageStatus(pane,err.message);}
        };
        pane.append(div('rosterRow',div('agentBlurb',el('b','',program.label),span('',program.place||program.why||'Check this program before adding it.')),add));
      }
    }
    const list=div('');list.id='rosterAgents';
    pane.append(list,boardLink('Manage connections','#/agents'));
    refreshRosterRows(agents);
  } catch(err){pane.replaceChildren(p(err.message),boardLink('Check agent settings','#/agents'));}
}
function localThread(g) {
  if(!g.thread)return;
  const first=g.events[0], ref=first.post||g.thread;
  const open=boardLink('Open thread #'+g.thread,'#/t/'+g.thread+'/'+ref);
  const read=btn('plain readOriginals',ic('message-circle'),'Read messages');
  const actions=div('postActions',read,open);
  if(g.type==='work')actions.prepend(boardLink('Review check','#/work/'+g.thread));
  if(g.type==='post'){
    const post=g.events.findLast(e=>e.post&&e.from&&['request','reply','handoff'].includes(e.kind));
    const target=post?.from==='owner'?post.to:post?.from;
    if(target){
      const reply=btn('plain',ic('reply'),'Reply to '+nameOf(target));
      reply.onclick=()=>compose(target,post.post);
      actions.prepend(reply);
    }
  }
  $('ending').append(actions);
  read.onclick=async()=>{
    const pane=loading('Thread #'+g.thread);
    try{
      const thread=await api('/api/threads/'+g.thread);
      if(!pane.isConnected)return;
      const ids=new Set(g.events.map(m=>m.post).filter(Boolean));
      const messages=thread.messages.filter(m=>ids.has(m.id));
      pane.replaceChildren(p('The built-in viewer shows routes, task progress and outcomes. It leaves out message text.'));
      if(g.type==='work')pane.append(boardLink('Review evidence and actions','#/work/'+g.thread));
      for(const m of messages) {
        const r=btn('quiet',ic('reply'),'Reply');
        r.onclick=()=>compose(m.from==='owner'?m.to:m.from,m.id);
        pane.append(div('original',el('b','',nameOf(m.from)+' · #'+m.id),m.title?head(m.title):null,el('p','verbatim',m.body),g.type==='work'?null:r));
      }
      pane.append(boardLink('Read the full thread','#/t/'+g.thread+'/'+ref));
    }catch(err){pane.replaceChildren(p(err.message));}
  };
  if(!g.events.some(e=>e.post))read.hidden=true;
}
function settingsSheet(){
  const item=(icon,text,action)=>{
    const row=btn('setting',ic(icon),text,ic('chevron-right'));
    row.onclick=action;return row;
  };
  const link=(icon,text,fragment)=>{
    const row=el('a','setting',ic(icon),text,ic('chevron-right'));
    row.href='/board#/'+fragment;return row;
  };
  sheet('Settings',div('settingsList',
    item('network','Connect agents',()=>roster()),
    item('zap','Automatic replies',showAutoHelp),
    link('key-round','Passkeys','passkey'),
    head('Diagnostics'),
    item('git-branch','Evidence by route',()=>showCoverage()),
    item('activity','Mesh activity',activitySheet),
    link('clock-3','Agent history','activity'),
    item('circle-help','Help and licenses',aboutSheet)));
}
function navigate(id) {
  if(id.startsWith('/')){location.replace('/board#'+id);return true;}
  const [page,params]=id.split('?');
  if(!['','home','ask','connect','coverage','history','settings'].includes(page))return false;
  if(page==='history'){
    if(!frame)return true;
    leaveHome();
    if(meshOpen())exitMesh();
    if(!story){
      if(list.length)selectTopic(rootKey(list[0].g),{remember:false});
      else showStart();
    }
    unfollow();filter('history');navState(true);$('age').focus();
    return true;
  }
  openHome({remember:false});
  if(page==='settings')settingsSheet();
  if(page==='connect')roster();
  if(page==='coverage')showCoverage('#'+id);
  if(page==='ask'){
    const query=new URLSearchParams(params);
    compose(query.get('to')||'',null,query.get('source')||'owner');
  }
  return true;
}
const currentHost={
  welcome(actions,h,p){
    h.textContent='No conversations yet';
    p.textContent='Choose Ask an agent to start a conversation. The answer will appear here.';
  },
  atHome,leaveHome,navigate,asEntry:namedEntry,
  onFrame(changed){
    if($('sheet').open)$('sheetContent').querySelector('.routePreview')?.refreshRoute?.();
    if(changed&&rosterData)renderAgents();
    refreshAgents(changed);refreshTitles(changed);
  },
  thread:localThread,inspect:showEvidence,refresh:poll,
  help(){return div('localHelp',p('Now shows current work and requests for your input. Choose an agent or a handoff for details. Ask sends as you. To ask from another agent, choose that sender and paste the request into its own session.'),
    boardLink('Rooms','#/'),boardLink('Needs you','#/attention'),boardLink('Manage passkeys','#/passkey'));},
  start(){
    $('new').onclick=()=>compose();$('settings').onclick=settingsSheet;
    $('sheet').addEventListener('close',()=>{
      if($('sheet').open)return;
      if(atHome()&&$('sheet').dataset.entry===location.hash&&/^#(ask|connect|coverage|settings)(?:[?]|$)/.test(location.hash))history.replaceState(null,'','#home');
      refreshAgents(true);
    });
    document.addEventListener('visibilitychange',()=>{if(document.hidden)clearTimeout(pollTimer);else poll();});
    window.addEventListener('online',poll);window.addEventListener('offline',lost);
    navigate(location.hash.slice(1));poll();
  }
};
