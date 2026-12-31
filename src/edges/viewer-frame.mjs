// This is a second, independent allowlist on the read-only boundary.
// The display never receives raw messages, workspace paths or owner actions.
import { boundedFrame } from './conversations.mjs';

const handle=s=>typeof s==='string'&&/^[a-z0-9][a-z0-9-]{0,31}$/.test(s)&&!['owner','agentmesh'].includes(s);
const releases=new Set(['release_checking','preview_ready','publishing','published','release_blocked','release_unconfirmed']);
const outcomes=new Set(['submitted','working','input_required','completed','failed','canceled','pending','ready','delivered','answered','response','unconfirmed','timeout','forwarded','sent','picked','verified','stale']);
const events=new Set(['request','task','handoff','reply','claimed','accepted','started','searched','file_read','file_edited','diff_ready','input_required','approved','replied','retried','declined','completed','canceled','failed','timeout','unconfirmed','received','verified','stale','revised']);
const types=new Set(['task','post','call','second-opinion','work']);
const stamp=n=>Number.isSafeInteger(n)&&n>0;
const eventKey=s=>typeof s==='string' && /^(?:[me][1-9]\d{0,15}|request|reply|accepted|received|timeout|failed|unconfirmed)$/.test(s);
function need(b){if(!b)throw Error('Invalid display data')}

// Rebuild the display object field by field. New database columns, debug
// fields and agent-provided labels can never silently start reaching Remote viewer.
export function screenFrame(view){
 need(view.v===1&&stamp(view.checked)&&Array.isArray(view.items));
 const actors=new Set();
 const items=view.items.map(g=>{
  need(typeof g.key==='string'&&/^(?:m[1-9]\d{0,15}|[td][a-f0-9]{24})$/.test(g.key)&&types.has(g.type)&&outcomes.has(g.state)&&stamp(g.updated));
  need(g.events.length>0&&g.events.length<=101);
  if(g.release)need(g.type==='task'&&g.state==='completed'&&Array.isArray(g.release)&&g.release.length<=6);
  const group={key:g.key,type:g.type,state:g.state,updated:g.updated};
  // Counts are per current answer. Never copy even one character of the source.
  if (stamp(g.sources) && (
    (g.type==='task' && g.state==='completed') ||
    (g.type==='work' && ['ready','delivered','verified'].includes(g.state) && g.sources===1) ||
    (['call','second-opinion'].includes(g.type) && g.state==='delivered' && g.sources===1)
  )) group.sources=g.sources;
  if(stamp(g.thread))group.thread=g.thread;
  if(g.type==='work' && typeof g.via==='string' && /^m[1-9]\d{0,15}$/.test(g.via))group.via=g.via;
  if(g.partial)group.partial=true;
  group.events=g.events.map((e,i)=>{
   need(eventKey(e.k)&&handle(e.from)&&stamp(e.at)&&events.has(e.kind));
   const step={k:e.k,kind:e.kind,at:e.at,from:e.from};
   actors.add(e.from);
   if(e.to!=null){need(handle(e.to)&&e.to!==e.from);step.to=e.to;actors.add(e.to)}
   if(i===0)need(step.to);
   if(eventKey(e.parent))step.parent=e.parent;
   if(stamp(e.post))step.post=e.post;
   if(stamp(e.inReplyTo))step.inReplyTo=e.inReplyTo;
   if(stamp(e.picked))step.picked=e.picked;
   if(e.reply===true)step.reply=true;
   if(e.system===true&&(
    (g.type==='work'&&['canceled','stale'].includes(e.kind))||
    (g.type==='task'&&!e.to&&['canceled','input_required','approved','declined','replied','retried','failed'].includes(e.kind))
   ))step.system=true;
   return step;
  });
  if(g.release?.length)group.release=g.release.map(({k,kind,at})=>{
   need(typeof k==='string'&&/^e[1-9]\d{0,15}$/.test(k)&&releases.has(kind)&&stamp(at));
   return {k,kind,at};
  });
  return group;
 });
 const beats=view.beats.filter(b=>actors.has(b.name)&&stamp(b.at)).map(({name,at})=>({name,at}));
 const out=boundedFrame({v:1,checked:view.checked,actors:[...actors].sort(),beats,items,truncated:!!view.truncated});
 if(out.items.length<items.length){
  const inView=new Set(out.items.flatMap(g=>g.events.flatMap(e=>[e.from,e.to]).filter(Boolean)));
  out.actors=out.actors.filter(a=>inView.has(a));
  out.beats=out.beats.filter(b=>inView.has(b.name));
 }
 return out;
}
