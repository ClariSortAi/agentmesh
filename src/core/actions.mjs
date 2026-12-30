// Action history belongs to the local owner. A report is a claim, never a
// permission or proof. External adapters and native tool results are separate.
import { createHash } from 'node:crypto';
import { z } from 'zod';

const slug = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,62}$/);
const label = z.string().max(180).regex(/^[\p{L}\p{N}_.@/+ -]+$/u).refine(x => x.trim().length > 0);
const id = z.string().regex(/^[\w.-]{1,128}$/);
const time = z.number().int().positive().max(8640000000000000);
const hash = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const agent = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/).refine(x => !['owner','agentmesh'].includes(x));
const state = z.enum(['pending','succeeded','failed','canceled','unknown']);
export const reportSchema = z.strictObject({
  v:z.literal(1), id, at:time, source:slug, action:slug, subject:label, state,
  agent, session:id.optional(), environment:label.optional(), revision:label.optional()
});
export const actionKey = (...fields) => createHash('sha256').update(JSON.stringify(fields)).digest('hex').slice(0,24);
const key = z.string().regex(/^[a-f0-9]{24}$/);
const actor = z.strictObject({ agent, session:id.optional(), at:time });
const common = { key, at:time, source:slug, action:slug, subject:label, state, environment:label.optional(),
  ref:label.optional(), repo:label.optional(), revision:label.optional(), run:id.optional() };
export const actionSchema = z.strictObject({
  ...common, origin:z.enum(['push','run','report']), match:z.enum(['matched','reported','multiple','unknown']), actor:actor.optional(),
  cause:key.optional(), before:hash.optional(), pushed:time.optional(), trigger:slug.optional(), scope:slug.optional()
});
export const pushSchema = z.strictObject({ at:time, repo:label, ref:label, revision:hash, before:hash });
export const runSchema = z.strictObject({
  at:time, source:slug, action:slug, subject:label, state, run:id, environment:label.optional(),
  scope:slug.optional(), trigger:slug.optional(), repo:label.optional(), ref:label.optional(),
  revision:hash.optional(), pushed:time.optional()
});

export function reported(row) {
  const { source, id:run, agent, session, at, action, subject, state, environment, revision } = reportSchema.parse(row);
  return { key:actionKey('report',source,run), origin:'report', source, action, run, subject, state, environment, revision,
    at, match:'reported', actor:{ agent, session, at } };
}

function attribute(event, observations) {
  const matches = new Map();
  for (const row of observations) {
    const { agent, session, at } = row;
    matches.set(JSON.stringify([agent,session]),{agent,session,at});
  }
  if (matches.size === 1) return { ...event, match:'matched', actor:matches.values().next().value };
  return { ...event, match:matches.size ? 'multiple' : 'unknown' };
}

// A native push result must identify the same remote, ref and change on
// both sides of the reflog line. A nearby command or commit author isn't a match.
function samePush(p, change) {
  return change.action === 'push' && change.repo === p.repo && change.ref === p.ref &&
    change.started <= p.at+1500 && p.at <= change.at+1500 &&
    p.revision.startsWith(change.revision) && p.before.startsWith(change.before);
}
function assign(event,previous,observations,ambiguous=false) {
  const matches=observations.slice();
  if (previous?.actor) matches.push(previous.actor);
  return ambiguous || previous?.match==='multiple'
    ? {...event,match:'multiple',actor:undefined} : attribute(event,matches);
}

export function actionHistory({ pushes=[], runs=[], native=[], reports=[], prior=[] }) {
  // Reconcile all observations against retained changes first. A run must
  // inherit a conflict on its cause even after either source rotates out.
  const events=new Map(prior.filter(x=>x.origin!=='report').map(x=>[x.key,x]));
  for (const {at,repo,ref,revision,before} of pushes) {
    const key=actionKey('git',repo,ref,revision,before,at);
    events.set(key,{...events.get(key),key,origin:'push',at,repo,ref,revision,before,
      subject:repo,source:'git',action:'push',state:'succeeded'});
  }
  const changes=[...events.values()].filter(e=>e.origin==='push');
  const observations=new Map(),ambiguous=new Set();
  for(const c of native)if(c.action==='push'){
    const matches=changes.filter(p=>p.before&&samePush(p,c));
    for(const p of matches) {
      if(matches.length>1)ambiguous.add(p.key);
      if(!observations.has(p.key))observations.set(p.key,[]);
      observations.get(p.key).push(c);
    }
  }
  for (const p of changes)events.set(p.key,assign(p,p,observations.get(p.key)??[],ambiguous.has(p.key)));

  for(const run of runs){
    const key=actionKey('run',run.source,run.run);
    const previous=events.get(key);
    const event={key,origin:'run',...run};
    const conflict=previous && ['trigger','subject','ref','revision','repo','scope','pushed'].some(k=>
      previous[k]!==undefined && event[k]!==undefined && event[k]!==previous[k]);
    // Provider state can change between polls. Never splice together
    // different source identities sharing a run ID.
    events.set(key,conflict?{...event,match:'multiple'}:{...previous,...event});
  }
  for(const [key,event] of events)if(event.origin==='run'){
    if(event.trigger==='git'){
      if(event.match==='multiple')continue;
      const candidates=changes.filter(p=>p.repo===event.repo && p.revision===event.revision && p.ref===event.ref &&
        event.pushed && Math.abs(event.pushed-p.at)<=5000 && event.at>=p.at-5000 && event.at-p.at<=180000);
      const p=candidates.length===1&&events.get(candidates[0].key);
      if(p && (!event.cause||event.cause===p.key)){
        events.set(key,{...event,cause:p.key,actor:p.actor,match:p.match});
      } else {
        events.set(key,{...event,cause:undefined,actor:undefined,match:candidates.length?'multiple':'unknown'});
      }
    } else {
      const direct=native.filter(c=>c.action===event.action && c.source===event.source &&
        c.run===event.run && c.subject===event.subject && (!c.scope||c.scope===event.scope));
      events.set(key,assign(event,event,direct));
    }
  }
  for (const row of reports) {
    const event = reported(row);
    if (!events.has(event.key)) events.set(event.key,event);
    else if (JSON.stringify(events.get(event.key)) !== JSON.stringify(event)) {
      const previous = events.get(event.key);
      events.set(event.key,{ ...previous, match:'multiple', actor:undefined });
    }
  }
  return [...events.values()].map(e => actionSchema.parse(e)).sort((a,b)=>b.at-a.at||a.key.localeCompare(b.key));
}
