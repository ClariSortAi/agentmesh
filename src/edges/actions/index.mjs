// A separate, owner-only projection. Sources are opt-in on this machine.
// Nothing here posts to the mesh, wakes an agent, grants authority or calls a model.
import { appendFileSync, lstatSync, mkdirSync } from 'node:fs';
import { readFile, rename, writeFile, lstat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { actionHistory, actionKey, actionSchema, reported, reportSchema } from '../../core/actions.mjs';
import { readPart } from '../../sensors/collectors/shared.mjs';
import { gitPushes } from './git.mjs';
import { nativeActions } from './native.mjs';
import { deployments } from './vercel.mjs';

const configSchema=z.strictObject({
  git:z.array(z.string().max(1024).refine(isAbsolute)).max(24).default([]),
  native:z.array(z.enum(['claude-code','codex'])).max(2).default([]),
  vercel:z.strictObject({scope:z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/)}).optional()
});
const stored=z.strictObject({version:z.literal(1),config:z.string(),at:z.number().int(),
  items:z.array(actionSchema).max(1500),issues:z.array(z.enum(['git','native','vercel','limited','reports','settings','cache']))});
export const recordSchema=reportSchema.omit({v:true,agent:true,at:true}).extend({at:reportSchema.shape.at.optional()});
export function recordAction(home,agent,input) {
  const row=reportSchema.parse({...recordSchema.parse(input),agent,v:1,at:input.at??Date.now()});
  mkdirSync(home,{recursive:true,mode:0o700});
  const file=join(home,'action-receipts.jsonl');
  const info=lstatSync(file,{throwIfNoEntry:false});
  if(info&&!info.isFile())throw Error('Expected a regular action receipt file');
  if(row.at>Date.now()+60000)throw Error('The action time is in the future');
  appendFileSync(file,JSON.stringify(row)+'\n',{mode:0o600});
  return reported(row);
}

async function settings(home) {
  try {
    const file=join(home,'action-sources.json'),info=await lstat(file);
    if(!info.isFile()||info.size>32768)return null;
    const text=await readFile(file,'utf8');
    if(text.length>32768)throw Error('Large settings');
    return configSchema.parse(JSON.parse(text));
  } catch(e) { if(e.code==='ENOENT')return configSchema.parse({}); return null; }
}

async function reports(home,issues) {
  const entries=[];
  try {
    const file=join(home,'action-receipts.jsonl');
    if(!(await lstat(file)).isFile())throw Error('Expected a regular file');
    const {data,whole}=await readPart(file,2*1024*1024);
    if(!whole)issues.add('limited');
    for(const line of data.toString().split(/\r?\n/).slice(whole?0:1)) {
      if(!line)continue;
      try {
        if(line.length>4096)throw Error('Large entry');
        const event=reportSchema.parse(JSON.parse(line));
        if(event.at>Date.now()+60000)throw Error('Future record');
        entries.push(event);
      } catch { issues.add('reports'); }
    }
  } catch(e) { if(e.code!=='ENOENT')issues.add('reports'); }
  return entries;
}

const stamp=cfg=>actionKey('sources',cfg);
const path=home=>join(home,'action-history.json');
async function load(home,config) {
  try {
    const file=path(home);
    const info=await lstat(file);
    if(!info.isFile()||info.size>4*1024*1024)return;
    const value=stored.parse(JSON.parse(await readFile(file,'utf8')));
    if(value.config===config)return value;
  } catch { /* First run, missing file or incompatible snapshot. */ }
}

function combine(fresh,prior) {
  // An older match can outlive the session tail. Conflicting sessions always
  // become ambiguous, even if one was only seen on a previous read.
  const events=new Map(prior.map(row=>[row.key,row]));
  for(const event of fresh) {
    const previous=events.get(event.key);
    if(previous) {
      if (previous.match==='multiple' || previous.actor && event.actor &&
        (previous.actor.agent!==event.actor.agent || previous.actor.session!==event.actor.session)) {
        event.match='multiple'; delete event.actor;
      } else if(event.match==='unknown' && previous.match==='matched' && previous.cause===event.cause &&
        previous.trigger===event.trigger && previous.subject===event.subject &&
        previous.ref===event.ref && previous.revision===event.revision && previous.repo===event.repo) {
        event.match='matched'; event.actor=previous.actor;
      }
    }
    events.set(event.key,event);
  }
  return [...events.values()].sort((a,b)=>b.at-a.at||a.key.localeCompare(b.key)).slice(0,1500);
}

async function collect(home,cfg,cache,previous) {
  const now=Date.now(), issues=new Set(),pushes=new Map(),native=[],runs=[];
  const scan=async(name,fn)=>{
    try { const result=await fn(); if(result.limited)issues.add('limited'); }
    catch {issues.add(name);}
  };
  const remote=cfg.vercel && scan('vercel',async()=>{
    const info=await deployments(cfg.vercel.scope);
    runs.push(...info.runs);return info;
  });
  for(const path of new Set(cfg.git))await scan('git',async()=>{
    const result=await gitPushes(path);
    for(const p of result.pushes)pushes.set(actionKey(p),p);
    return result;
  });
  for(const agent of new Set(cfg.native))await scan('native',async()=>{
    const result=await nativeActions(agent,now,cache);
    native.push(...result.rows);return result;
  });
  await remote;
  const fresh=actionHistory({pushes:[...pushes.values()],runs,native});
  const value={version:1,at:now,config:stamp(cfg),items:combine(fresh,previous?.items??[]),issues:[...issues]};
  try {
    if(value.items.length || previous) {
      const file=path(home), tmp=file+'.'+randomUUID()+'.tmp';
      await writeFile(tmp,JSON.stringify(value),{mode:0o600,flag:'wx'});
      await rename(tmp,file);
    }
  } catch { value.issues.push('cache'); }
  return value;
}

export function localActions(home) {
  let snapshot,pending;
  const cache=new Map();
  async function read(refresh=false) {
    if(!home)return {at:null,items:[],issues:[],sources:[]};
    const cfg=await settings(home),config=stamp(cfg);
    if(!cfg)return {at:null,items:[],issues:['settings'],sources:[]};
    const sources=[...(cfg.git.length?['git']:[]),...cfg.native,...(cfg.vercel?['vercel']:[])];
    if(snapshot?.config!==config)snapshot=await load(home,config);
    if(refresh&&(!snapshot||Date.now()-snapshot.at>=15000)) {
      if(!pending)pending=collect(home,cfg,cache,snapshot).finally(()=>{pending=null;});
      const next=await pending;
      if(next.config!==config||stamp(await settings(home))!==config)return read(false);
      snapshot=next;
    }
    const value=snapshot?.config===config?snapshot:undefined;
    const issues=new Set(value?.issues), entries=await reports(home,issues);
    if(entries.length)sources.push('reports');
    const items=[...(value?.items??[]),...actionHistory({reports:entries})].sort((a,b)=>b.at-a.at||a.key.localeCompare(b.key));
    return {at:value?.at??null,items:items.slice(0,1500),issues:[...issues],sources,truncated:items.length>=1500};
  }
  return read;
}
