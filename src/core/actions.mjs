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
  cause:key.optional(), pushed:time.optional(), trigger:slug.optional(), scope:slug.optional()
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
export function actionHistory({ pushes=[], runs=[], native=[], reports=[] }) {
  const events = new Map();
  for (const p of pushes) {
    const { at, repo, ref, revision } = p;
    const key = actionKey('git',repo,ref,revision,p.before,at);
    const matches = native.filter(c => samePush(p,c) && pushes.filter(x => samePush(x,c)).length === 1);
    events.set(key,attribute({ key, origin:'push', at, repo, ref, revision, subject:repo, source:'git', action:'push', state:'succeeded' }, matches));
  }
  const changes = [...events.values()];
  for (const run of runs) {
    const key = actionKey('run',run.source,run.run);
    const event = { key, origin:'run',...run };
    if (run.trigger === 'git') {
      // A provider may reuse a SHA across branches, projects or redeploys.
      // Require the provider's push time too. Never assign on creation time alone.
      const candidates = changes.filter(p => p.repo === run.repo && p.revision === run.revision && p.ref === run.ref &&
        run.pushed && Math.abs(run.pushed - p.at) <= 5000 && run.at >= p.at-5000 && run.at-p.at <= 180000);
      if (candidates.length === 1) {
        const p = candidates[0];
        events.set(key,{ ...event, cause:p.key, actor:p.actor, match:p.match });
      } else events.set(key,{ ...event, match:candidates.length ? 'multiple' : 'unknown' });
    } else {
      // For a direct API call only its returned run ID can link the two.
      events.set(key,attribute(event,native.filter(c => c.action === run.action && c.source === run.source &&
        c.run === run.run && c.subject === run.subject && (!c.scope || c.scope === run.scope))));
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
