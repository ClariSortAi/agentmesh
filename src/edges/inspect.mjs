// Owner only. Start from a fresh, eligible conversation, never a client-supplied
// thread number, task id, file path, or claim about which answer belongs to whom.
import { closeSync, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MeshError } from '../core/db.mjs';
import { OWNER } from '../core/scopes.mjs';
import { getTask } from '../core/tasks.mjs';
import { workStatus } from '../core/work.mjs';
import { conversations, taskKey } from './conversations.mjs';
import { exchanges } from './coverage.mjs';

const clip = (s, n=1200) => typeof s === 'string' && s.trim()
  ? (s.length > n ? s.slice(0,n).trimEnd()+'…' : s.trim()) : undefined;
const missing = () => { throw new MeshError('not_found','This exchange is outside the available history.'); };

function review(home, g) {
  if (!home || g.state !== 'delivered' || !g.sources || !/^d[a-f0-9]{24}$/.test(g.key)) return;
  const dir = join(home,'direct-reviews'), file = join(dir,g.key+'.json');
  let fd;
  try {
    if (!lstatSync(dir).isDirectory() || !lstatSync(file).isFile()) return;
    fd = openSync(file,'r');
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 8192 || stat.nlink !== 1) return;
    const note = JSON.parse(readFileSync(fd,'utf8'));
    if (note?.v !== 1 || note.key !== g.key ||
        typeof note.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(note.sha256) ||
        typeof note.source !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}\.(md|txt|json)$/.test(note.source) ||
        !clip(note.excerpt)) return;
    return { excerpt:clip(note.excerpt,640), source:note.source, sha256:note.sha256 };
  } catch { return; }
  finally { if (fd !== undefined) closeSync(fd); }
}

function messages(db, g) {
  const read = db.prepare(`SELECT m.title,m.body FROM messages m JOIN communities c ON c.name=m.community
    WHERE c.restricted=0 AND m.thread=? AND m.id=? AND m.sender=?`);
  const note = e => {
    const m = read.get(g.thread,e.post,e.from);
    if (!m) missing();
    return { from:e.from, to:e.to, post:e.post, title:clip(m.title,160), body:clip(m.body) };
  };
  const [first] = g.events;
  const pairs = exchanges(g);
  const direct = db.prepare(`SELECT json_extract(route,'$.status') AS status, json_extract(route,'$.live.kind') AS listener,
      json_extract(route,'$.webhookAcceptedAt') AS webhookAcceptedAt
    FROM direct_asks WHERE request=?`).get(first.post);
  const at = direct?.webhookAcceptedAt;
  return {
    ...(direct && { route: { status:direct.status, ...(direct.listener && { listener:direct.listener }),
      ...(first.transport && { transport:first.transport }),
      ...(Number.isSafeInteger(at) && at >= first.at && (!first.picked || at <= first.picked) && { webhookAcceptedAt:at }) } }),
    ...(first.kind === 'reply' && { standalone:note(first) }),
    pairs:pairs.slice(0,10).map(({request,answers}) => ({
      request:note(request), answers:answers.slice(-3).map(note), omitted:Math.max(0,answers.length-3)
    })),
    omitted:Math.max(0,pairs.length-10)
  };
}

function task(db, g) {
  const [start] = g.events;
  const rows = db.prepare(`SELECT t.id FROM tasks t JOIN communities c ON c.name=t.community AND c.restricted=0
    WHERE t.thread_id=? AND t.requester=? AND t.target=?`).iterate(g.thread,start.from,start.to);
  for (const {id} of rows) {
    if (taskKey(id) !== g.key) continue;
    const t = getTask(db,OWNER,id);
    const [pair] = exchanges(g);
    const artifacts = Array.isArray(t.artifacts) && pair.answers.length ? t.artifacts.filter(a =>
      typeof a?.text === 'string' && a.text.trim() && !/\.incomplete\.txt$/i.test(String(a.name).trim())) : [];
    return { prompt:clip(t.prompt), request:start.post, result:clip(t.summary), answer:pair.answers[0]?.post,
      waiting:clip(t.waiting_for?.prompt), reason:t.waiting_for?.kind,
      artifacts:artifacts.slice(0,10).map(a => clip(a.name,100) || 'Unnamed attachment') };
  }
  missing();
}

function check(db, g) {
  const { work:w } = workStatus(db,{ me:OWNER },{id:g.thread});
  const [pair] = exchanges(g);
  const events = w.history.filter(e => e.round===w.round && e.version===w.version);
  const answer = events.find(e => e.kind==='answer' && e.post===w.answer && e.post===pair.answers[0]?.post);
  const checked = answer && events.find(e => e.kind==='verify' && e.post===pair.verified?.post);
  return { title:clip(w.title,160), question:clip(w.question), version:clip(w.version,120), round:w.round,
    criterion:clip(w.criterion,600), instructions:clip(w.instructions), request:pair.request.post,
    answer:answer?.post, result:clip(answer?.body), evidence:clip(answer?.evidence,2400),
    findings:answer?.findings?.map(f => ({ item:f.item, title:clip(w.checklist[f.item-1],400), note:clip(f.note,500), blocked:!!f.blocked })),
    verified:checked?.post, decision:clip(checked?.body),
    blocked:clip(events.find(e => e.kind==='fail')?.body), recipient:w.recipient_kind };
}

export function inspectConversation(db, {home, key, now=Date.now()}) {
  // Stay on the same read snapshot for the visibility, relationship and body
  // queries, even if another process revises a check or restricts the room.
  db.exec('SAVEPOINT inspect_conversation');
  try {
    const g = conversations(db,{home,includeOwner:true,now}).items.find(i => i.key===key);
    if (!g) missing();
    const detail = g.type==='post' ? messages(db,g) : g.type==='task' ? task(db,g) :
      g.type==='work' ? check(db,g) : { review:review(home,g) };
    return { key:g.key, updated:g.updated, state:g.state, type:g.type, ...detail };
  } finally { db.exec('RELEASE inspect_conversation'); }
}
