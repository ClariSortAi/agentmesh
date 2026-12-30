// Extract only tool executions and matching outcomes. All matching happens
// locally. No message, command, output, reasoning, folder or login is retained.
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { readPart } from '../../sensors/collectors/shared.mjs';
import { pushed } from './git.mjs';
import { createdDeployment } from './vercel.mjs';

const UUID = /(?:^|-)([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.jsonl$/i;
const MB=1024*1024;
const textResult = content => typeof content==='string'?content:
  Array.isArray(content)?content.filter(x=>x?.type==='text').map(x=>x.text).join('\n'):'';

function claude(row,session,at,pending,add) {
  if (row.sessionId!==session || row.isSidechain || !Array.isArray(row.message?.content))return;
  for(const part of row.message.content) {
    if (row.type==='assistant' && part?.type==='tool_use' && typeof part.id==='string') {
      const shell=['Bash','PowerShell'].includes(part.name);
      const command=shell && part.input?.command;
      if((typeof command==='string' && command.includes('push')) || part.name?.endsWith('create_deployment'))
        pending.set(part.id,{command,tool:part.name,started:at});
    }
    if (row.type!=='user'||part?.type!=='tool_result'||!pending.has(part.tool_use_id))continue;
    const {command,tool,started}=pending.get(part.tool_use_id);
    pending.delete(part.tool_use_id);
    if (part.is_error || at<started || at-started>1800000)continue;
    const result=command?pushed(command,textResult(part.content)):createdDeployment(tool,
      {content:Array.isArray(part.content)?part.content:[{text:part.content}]});
    add(result,started);
  }
}

function codex(row,session,at,add) {
  if(row.type!=='event_msg')return;
  const p=row.payload;
  if(!p || p.thread_id!==session || p.type!=='item_completed')return;
  const item=p.item;
  if (item?.status!=='completed')return;
  const started=p.started_at_ms??at;
  if (!Number.isSafeInteger(started) || started>at+1000 || at-started>1800000)return;
  if (item.type==='CommandExecution' && item.exit_code===0 && Array.isArray(item.command))
    add(pushed(item.command.at(-1),item.aggregated_output),started);
  if (item.type==='McpToolCall')add(createdDeployment(item.tool,item.result),started);
}

export function sessionEvents(agent,session,{data,whole}) {
  const claudeCode=agent==='claude-code', rows=[], pending=new Map();
  let start=whole?0:data.indexOf(10)+1;
  if (!whole && !start)return rows;
  while (start<data.length) {
    const end=data.indexOf(10,start), line=data.subarray(start,end<0?data.length:end);
    start=end<0?data.length:end+1;
    if (line.length>2*MB)continue;
    if (claudeCode ? (!line.includes('"tool_use"') && !line.includes('"tool_result"')) :
      (!line.includes('"item_completed"') || (!line.includes('"CommandExecution"')&&!line.includes('"McpToolCall"'))))continue;
    try {
      const row=JSON.parse(line.toString()),at=Date.parse(row.timestamp);
      if (!Number.isSafeInteger(at))continue;
      const add=(events,started)=>{ for(const event of events)rows.push({...event,agent,session,at,started}); };
      if(claudeCode)claude(row,session,at,pending,add);
      else codex(row,session,at,add);
    } catch { /* partial line or an unsupported record */ }
  }
  return rows;
}

async function directories(dir,pattern) {
  return (await readdir(dir,{withFileTypes:true})).filter(e=>e.isDirectory()&&pattern.test(e.name)).map(e=>join(dir,e.name));
}
async function rollouts(root,agent,after) {
  const files=[];
  let folders=[];
  if (agent==='codex') {
    for (const y of await directories(root,/^\d{4}$/))
      for(const m of await directories(y,/^\d{2}$/))folders.push(...await directories(m,/^\d{2}$/));
  } else folders=await directories(root,/./);
  for(const folder of folders) {
    for(const entry of await readdir(folder,{withFileTypes:true})) {
      const session=UUID.exec(entry.name)?.[1];
      if (!entry.isFile()||!session)continue;
      const file=join(folder,entry.name);
      const info=await stat(file).catch(()=>null);
      if (info?.mtimeMs>=after)files.push({file,session,at:info.mtimeMs,size:info.size});
    }
  }
  return files.sort((a,b)=>b.at-a.at);
}

// Long-running conversations can be gigabytes. Limit reads to recent tails
// and make gaps visible. A skipped file supplies no attribution.
export async function nativeActions(agent,now,cache=new Map()) {
  const root=agent==='codex'?join(process.env.CODEX_HOME||join(homedir(),'.codex'),'sessions')
    :join(process.env.CLAUDE_CONFIG_DIR||join(homedir(),'.claude'),'projects');
  const files=await rollouts(root,agent,now-72*3600000);
  let limited=false, budget=320*MB;
  const rows=[];
  for(const {file,session,at,size} of files){
    const bytes=Math.min(size,32*MB);
    if(budget<bytes){limited=true;continue;}
    budget-=bytes;
    if(size>bytes)limited=true;
    const known=cache.get(file);
    if(known?.size===size && known.at===at){rows.push(...known.events);continue;}
    try {
      const events=sessionEvents(agent,session,await readPart(file,bytes));
      if(cache.size>=256)cache.delete(cache.keys().next().value);
      cache.set(file,{size,at,events});
      rows.push(...events);
    } catch { limited=true; }
  }
  return {rows,limited};
}
