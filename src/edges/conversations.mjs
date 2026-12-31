// A read-only, bounded view of the mesh. Both the board and the remote viewer use
// this projection. There is no inbox cursor, trust upgrade, dispatch, raw body,
// room title, session identifier, path, or model output in the wire format.
import { createHash } from 'node:crypto';
import { directCalls } from './direct.mjs';
import { unfinished } from '../core/ask-status.mjs';

const DAY = 86_400_000, ROWS = 3000, TASKS = 300, STEPS = 100, THREADS = 450;
// SQLite's default trim removes only spaces. Match the strings that JS trim accepts.
const blanks = 'char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)';
const states = new Set(['submitted', 'working', 'input_required', 'completed', 'failed', 'canceled']);
const releasePhases = new Set(['release_checking','preview_ready','publishing','published','release_blocked','release_unconfirmed']);
const phases = new Set(['claimed', 'started', 'searched', 'file_read', 'file_edited', 'diff_ready', 'input_required', 'approved', 'replied', 'completed', 'failed', 'canceled', 'retried', 'declined']);
const valid = a => typeof a === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(a) && !['agentmesh', 'owner'].includes(a);
const number = a => Number.isSafeInteger(a) && a > 0;
const short = id => createHash('sha256').update(id).digest('hex').slice(0, 24);
export const taskKey = id => 't' + short(id);
const index = (k, from, to, at, kind, more = {}) => ({ k, from, ...(to && { to }), at, kind, ...more });

// The sender bridge is fixed at submission. A worker is identified only at
// pickup. App names, current registrations and unrecognized values prove neither.
const bridges = new Map(Object.entries({
  cli:'AgentMesh CLI', mcp:'MCP stdio', 'mcp-http':'MCP over HTTP', 'mcp-messages':'Messages-only MCP', rest:'REST', board:'Board',
  'codex-app':'Codex App Server', 'claude-sdk':'Claude Code SDK (MCP)'
}));
const listeners = new Map(Object.entries({
  'grok-webhook':'Grok Bot webhook', 'mcp-events':'MCP Events', 'mcp-webhook':'MCP Events webhook', terminal:'Terminal',
  receive:'Connected client', codex:'Codex App Server', 'claude-code':'Claude Code session'
}));
const workers = new Map(Object.entries({
  codex:'Codex exec', 'claude-code':'Claude Code --print', pi:'Pi --print',
  hermes:'Hermes chat --oneshot', 'native-antigravity':'Antigravity CLI'
}));
function transport(m) {
  const receiver = m.listener ? listeners.get(m.listener) ?? 'Live listener'
    : workers.get(m.pickedVia) ?? 'Automatic worker';
  return [bridges.get(m.sentVia), receiver].filter(Boolean).join(' → ');
}

/** Project post links and publisher milestones without returning payloads or release identifiers. */
function tasks(db, allowed, groups, omitted, byId) {
  const rows = db.prepare(`SELECT t.id,t.thread_id,t.requester,t.target,t.created_at,t.updated_at,t.state,t.community,t.revision,t.target_mode,
      CASE WHEN t.state='completed' AND json_valid(t.artifacts_json) THEN
        (SELECT count(*) FROM json_each(t.artifacts_json) j WHERE j.type='object' AND typeof(j.key)='integer'
          AND json_type(j.value,'$.text')='text' AND length(trim(json_extract(j.value,'$.text'),${blanks}))>0
          AND trim(coalesce(json_extract(j.value,'$.name'),''),${blanks}) NOT LIKE '%.incomplete.txt') END AS sources
    FROM tasks t JOIN communities c ON c.name=t.community AND c.restricted=0
    JOIN messages r ON r.id=t.thread_id AND r.community=t.community AND r.thread=r.id
    ORDER BY t.updated_at DESC,t.rowid DESC LIMIT ?`).all(TASKS + 1);
  // A task may outlive the rolling post window. Only recover the exact ids
  // provided by its journal, with the same sender, community and thread checks.
  const lookup = db.prepare('SELECT id,thread,community,re,sender,recipient FROM messages WHERE id=?');
  const messageAt = id => number(id) && (byId.get(id) || lookup.get(id));
  const fields = `id,kind,at,actor,surface,
    CASE WHEN json_valid(payload_json) THEN json_extract(payload_json,'$.message') END AS mid,
    CASE WHEN surface='release' AND json_valid(payload_json) THEN json_extract(payload_json,'$.revision') END AS revision,
    CASE WHEN surface='release' AND json_valid(payload_json) THEN
      length(json_extract(payload_json,'$.receipt'))=64 AND json_extract(payload_json,'$.receipt') NOT GLOB '*[^a-f0-9]*'
    END AS verified`;
  const created = db.prepare("SELECT "+fields+" FROM task_events WHERE task_id=? AND kind='created' ORDER BY id LIMIT 1");
  const changes = db.prepare("SELECT "+fields+" FROM task_events WHERE task_id=? AND kind!='created' ORDER BY id DESC LIMIT ?");
  for (const t of rows.slice(0, TASKS)) {
    const { requester: from, target: to, thread_id: thread } = t;
    if (!allowed(from) || !allowed(to) || from === to || !states.has(t.state)) continue;
    const key = taskKey(t.id), history = changes.all(t.id, STEPS + 1);
    const request = created.get(t.id), first = messageAt(request?.mid);
    const linked = (m, actor) => m && m.thread === thread && m.community === t.community && m.sender === actor;
    const post = request?.actor === from && linked(first, from) ? first.id : null;
    if (post) omitted.add(post);
    const events = [index('request', from, to, t.created_at, 'task', post ? { post } : {})];
    const release = [];
    for (const e of history.slice(0, STEPS).reverse()) {
      if (releasePhases.has(e.kind)) {
        // The publisher is a local process. These steps have no sender or recipient.
        if (t.state === 'completed' && t.target_mode === 'worktree' && e.actor === 'agentmesh' &&
            e.surface === 'release' && e.revision === t.revision && (e.kind !== 'published' || e.verified === 1))
          release.push({k:'e'+e.id,at:e.at,kind:e.kind});
        continue;
      }
      if (!phases.has(e.kind)) continue;
      const m = messageAt(e.mid);
      const message = linked(m,e.actor) && (post ? m.re === post : m.re === thread);
      if (message) omitted.add(m.id);
      // An owner decision or a hub timeout is a lifecycle update. Neither
      // agent made that decision. Keep private operator identities off the map.
      if (e.actor !== from && e.actor !== to) {
        events.push(index('e'+e.id,from,null,e.at,e.kind,{system:true}));
        continue;
      }
      const returned = message && e.actor === to && m.recipient === from &&
        ['completed','failed','input_required','canceled'].includes(e.kind);
      const destination = returned ? from : e.kind === 'replied' && e.actor === from ? to : null;
      events.push(index('e'+e.id,e.actor,destination,e.at,e.kind,{
        ...(message && { post:m.id }), ...(returned && { reply:true })
      }));
    }
    groups.push({ key, type: 'task', state:t.state, thread, events, updated:t.updated_at,
      partial:history.length > STEPS, ...(release.length && {release}),
      ...(t.sources && events.some(e => e.kind==='completed' && e.reply) && {sources:t.sources}) });
  }
  return rows.length > TASKS;
}

const stages = { open:'pending', accepted:'working', answered:'ready', received:'delivered', verified:'verified', canceled:'canceled', stale:'stale', blocked:'failed' };
const kinds = { open:'request', accept:'accepted', answer:'reply', receive:'received', verify:'verified', revise:'revised', retry:'revised', cancel:'canceled', stale:'stale', fail:'failed' };

/** Only explicit work transitions count. No session, project, question, version or evidence. */
function checks(db, allowed, groups) {
  const work = db.prepare(`SELECT w.id,w.requester,w.target,w.state,w.updated,w.community,m.at,w.round,w.answer,
      (SELECT e.post FROM work_events e JOIN work p ON p.id=e.work AND p.community=w.community
        WHERE e.work=w.parent AND e.round=w.parent_round AND e.kind IN ('open','retry','revise') LIMIT 1) AS via
    FROM work w JOIN communities c ON c.name=w.community AND c.restricted=0
    JOIN messages m ON m.id=w.id AND m.community=w.community WHERE w.requester!=w.target
    ORDER BY w.updated DESC,w.id DESC LIMIT ?`).all(TASKS+1);
  const steps = db.prepare(`SELECT e.kind,e.post,m.sender,m.at,e.round,
        length(trim(e.evidence,${blanks}))>0 AS sourced FROM work_events e
    JOIN messages m ON m.id=e.post AND m.thread=e.work
    WHERE e.work=? AND m.community=? AND e.kind!='open' ORDER BY e.id DESC LIMIT ?`);
  for (const w of work.slice(0,TASKS)) {
    const { requester:from, target:to, id:thread } = w;
    if (!allowed(from) || !allowed(to) || !Object.hasOwn(stages,w.state)) continue;
    const history = steps.all(thread,w.community,STEPS), key = 'm'+thread;
    const events = [index(key,from,to,w.at,'request',{ post:thread })];
    let question = key, answer, round = 1, sourced = false;
    for (const step of history.slice(0,STEPS-1).reverse()) {
      const { post, at, sender } = step, k = 'm'+post;
      if (!Object.hasOwn(kinds,step.kind) || !number(post) || !number(at)) continue;
      const kind = kinds[step.kind];
      if (kind === 'revised') {
        question = k; answer = undefined; round = step.round;
        events.push(index(k,from,to,at,kind,{ post }));
      } else if (step.round !== round) {
        // The start of the round fell out of the window. Never attach a later
        // answer to the first question just because both share a work id.
        continue;
      } else if (kind === 'reply') {
        if (sender !== to) continue;
        answer = k;
        if (post === w.answer && round === w.round && step.sourced) sourced = true;
        events.push(index(k,to,from,at,kind,{ post, parent:question }));
      } else if (kind === 'stale' || kind === 'canceled' && !allowed(sender)) {
        // A lifecycle update belongs to this check. Do not attribute it to
        // the requester or reveal the identity of a hidden operator.
        events.push(index(k,from,null,at,kind,{ post, parent:question, system:true }));
      } else if (allowed(sender)) {
        events.push(index(k,sender,null,at,kind,{ post, parent:['received','verified'].includes(kind) ? answer : question }));
      }
    }
    groups.push({ key, type:'work', thread, ...(w.via && { via:'m'+w.via }), state:stages[w.state], events, updated:w.updated, partial:history.length>=STEPS,
      ...(sourced && ['answered','received','verified'].includes(w.state) && {sources:1}) });
  }
  return work.length>TASKS;
}

/** An explicit destination takes precedence. Never infer a response from elapsed time,
 * a shared thread, a worker heartbeat or an adjacent message by the same author. */
export function conversations(db, { home, now = Date.now(), includeOwner = false, includeRegistered = includeOwner, limit = THREADS } = {}) {
  const allowed = a => valid(a) || (includeOwner && a === 'owner');
  const hasWork = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_events'").get();
  const regular = hasWork ? 'WHERE NOT EXISTS (SELECT 1 FROM work_events WHERE post=m.id)' : '';
  // Read-only viewers may be pointed at an older journal. Emit only progress,
  // never question contents, retry keys, session bindings or internal route data.
  const receipts = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='direct_asks'").get();
  const rows = db.prepare(`SELECT m.id,m.at,m.sender,m.recipient,m.re,m.thread,m.community,m.trust_level,k.at AS picked
    ${receipts ? ",d.received_at AS received,q.failed_at,w.started,w.agent AS responder,w.ended,w.until,json_extract(q.route,'$.status') IN ('automatic','queued') AS automatic" : ''}
    ${receipts && includeOwner ? `,CASE WHEN json_extract(q.route,'$.status')='queued'
      THEN CASE WHEN json_extract(q.route,'$.code')='next_poll' THEN 'poll' ELSE 'turn' END END AS queued,
      CASE WHEN json_extract(q.route,'$.live.kind') IN ('grok-webhook','mcp-webhook')
      THEN json_extract(q.route,'$.webhookAcceptedAt') END AS accepted` : ''}
    ${receipts && includeRegistered ? ",json_extract(q.route,'$.live.kind') AS listener,json_extract(q.route,'$.sentVia') AS sentVia,json_extract(q.route,'$.pickedVia') AS pickedVia" : ''}
    FROM messages m JOIN communities c ON c.name=m.community AND c.restricted=0
    LEFT JOIN ingested_keys k ON k.key='wake:'||m.recipient||':'||m.id
    ${receipts ? 'LEFT JOIN direct_asks d ON d.request=m.re AND d.answer=m.id AND d.sender=m.recipient LEFT JOIN direct_asks q ON q.request=m.id LEFT JOIN wakes w ON w.id=q.wake_id' : ''}
    ${regular} ORDER BY m.id DESC LIMIT ?`).all(ROWS + 1);
  const data = rows.slice(0, ROWS).reverse(), byId = new Map(data.map(m => [m.id, m]));
  const groups = [], omitted = new Set(), routed = new Map(), known = new Set();
  const cutTasks = tasks(db, allowed, groups, omitted, byId);
  const cutChecks = hasWork && checks(db, allowed, groups);
  for (const m of data) {
    if (m.trust_level === 'untrusted_artifact' || !allowed(m.sender) || omitted.has(m.id) || !number(m.id) || !number(m.at)) continue;
    const p = byId.get(m.re);
    const parent = p && p.trust_level !== 'untrusted_artifact' && p.id < m.id && p.thread === m.thread && p.community === m.community ? p : null;
    const from = m.sender, to = m.recipient ?? parent?.sender;
    // A public broadcast is open-room activity. A message only to the
    // owner (including an implicit reply) cannot unlock a direct receipt.
    if (valid(from) && m.recipient === null && m.re === null && m.thread === m.id) known.add(from);
    if (!allowed(to) || from === to) continue;
    if (valid(from)) known.add(from);
    if (valid(to)) known.add(to);
    const previous = parent && routed.get(parent.id);
    const related = previous && (from === previous.step.to || from === previous.step.from);
    const reply = !!(parent && from !== parent.sender && to === parent.sender && (!parent.recipient || parent.recipient === from));
    const forward = related && !reply && previous.step.to === from && to !== previous.step.from;
    const step = index('m' + m.id, from, to, m.at, reply ? 'reply' : forward ? 'handoff' : 'request', { post: m.id });
    if (number(m.picked) && m.picked >= m.at && m.picked <= now) step.picked = m.picked;
    // Only the owner's feed carries the initial queue and webhook acknowledgement.
    // Neither is evidence of pickup. Reject receipts outside this request's lifetime.
    if (step.kind === 'request' && m.queued) step.queued = m.queued;
    if (step.kind === 'request' && m.responder === to && number(m.started) && m.started >= m.at && number(m.accepted)
        && m.accepted >= m.started && m.accepted <= (step.picked ?? now)) step.webhookAcceptedAt = m.accepted;
    // Coverage needs an actual reservation by this recipient. A route prediction or
    // an inbox read is insufficient. Keep dispatcher data out of viewer feeds.
    if (includeRegistered && m.automatic && m.responder === to && number(m.started)
        && m.started >= m.at && m.started <= step.picked && !m.failed_at) {
      step.dispatched = m.started;
      step.transport = transport(m);
    }
    if (related) step.parent = previous.step.k;
    else if (parent && reply) step.inReplyTo = parent.id;
    const group = related ? previous.group : { key: step.k, type: 'post', thread: m.thread, events: [], updated: m.at };
    if (!related) groups.push(group);
    group.events.push(step);
    group.updated = Math.max(group.updated, m.at, step.webhookAcceptedAt ?? 0, step.picked ?? 0);
    if (related && reply && number(m.received) && m.received >= m.at && m.received <= now) {
      group.events.push(index('received', to, null, m.received, 'received', { parent: step.k }));
      group.updated = Math.max(group.updated, m.received);
    }
    routed.set(m.id, { group, step });
  }
  for (const g of groups) {
    if (g.type === 'post' && g.events.some(e => e.kind === 'received')) g.events.sort((a,b) => a.at - b.at);
    if (g.events.length > STEPS) {
      g.events = [g.events[0], ...g.events.slice(1 - STEPS)];
      g.partial = true;
    }
    if (g.type === 'post') {
      const first = g.events[0];
      const answered = g.events.some(e => e.parent === first.k && e.kind === 'reply' && e.from === first.to && e.to === first.from);
      const received = answered && g.events.some(e => e.kind === 'received' && e.from === first.from &&
        g.events.some(a => a.k === e.parent && a.parent === first.k && a.kind === 'reply'));
      const stop = !answered && unfinished(byId.get(first.post), now);
      if (stop) {
        g.events.push(index(stop.state, first.to, null, stop.at, stop.state, { parent: first.k }));
        g.events.sort((a,b) => a.at - b.at);
        g.updated = Math.max(g.updated, stop.at);
      }
      g.state = first.kind === 'reply' ? 'response' : received ? 'delivered' : answered ? 'answered'
        : stop ? stop.state : g.events.some(e => e.kind === 'handoff') ? 'forwarded' : first.picked ? 'picked' : 'sent';
    }
    for (const a of [g.events[0].from, g.events[0].to]) if (valid(a)) known.add(a);
  }
  // A newly connected harness can call another before either has posted.
  // Only the owner can see registered names without any open-room activity.
  if (includeRegistered && home) {
    for (const { name } of db.prepare('SELECT name FROM agents').iterate()) if (valid(name)) known.add(name);
  }
  const direct = directCalls(home, known, now - 7 * DAY, now);
  for (const c of direct) {
    const { from, to, at } = c;
    const events = [index('request', from, to, at, 'request')];
    if (c.accepted) events.push(index('accepted', to, null, c.accepted, 'accepted', { parent: 'request' }));
    if (c.replied) events.push(index('reply', to, from, c.replied, 'reply', { parent: 'request' }));
    if (c.received) events.push(index('received', from, null, c.received, 'received', { parent: 'reply' }));
    if (c.failed) events.push(index('failed', from, null, c.failed, 'failed'));
    if (c.timeout) events.push(index('timeout', from, null, c.timeout, 'timeout'));
    // The connector can have an answer and still fail to return it to the caller.
    const state = c.failed ? 'failed' : c.timeout ? 'timeout' : c.received ? 'delivered' : c.until <= now ? 'unconfirmed'
      : c.replied ? 'ready' : c.accepted ? 'working' : 'pending';
    if (state === 'unconfirmed') events.push(index('unconfirmed', from, null, Math.max(c.until, events.at(-1).at), 'unconfirmed'));
    groups.push({ key: 'd' + c.key, type: c.kind, events, updated: events.at(-1).at, state, ...(c.sources && {sources:1}) });
  }
  groups.sort((a, b) => b.updated - a.updated || (b.events.at(-1).post ?? 0) - (a.events.at(-1).post ?? 0) || a.key.localeCompare(b.key));
  const items = groups.slice(0, Math.min(THREADS, Math.max(1, limit)));
  const actors = [...new Set(items.flatMap(g => g.events.flatMap(e => [e.from, e.to])).filter(allowed))].sort();
  const beats = db.prepare("SELECT name,last_heartbeat AS at FROM agent_cards WHERE name IN (SELECT value FROM json_each(?)) AND health='ok' AND last_heartbeat > ? AND last_heartbeat <= ? ORDER BY name")
    .all(JSON.stringify(actors), now - 60_000, now + 1000).filter(b => number(b.at)).map(b => ({ name: b.name, at: b.at }));
  return { v: 1, checked: now, actors, beats, items:linkedWithin(items), truncated: rows.length > ROWS || cutTasks || cutChecks || groups.length > items.length || direct.length === 250 || items.some(g => g.partial) };
}

// Retain an exact parent only when that request is in the same public frame.
// Owner and restricted traffic must not leak through an agent's subquestion.
function linkedWithin(items) {
  const parents = new Map();
  for (const g of items) if (g.type==='work') {
    for (const e of g.events) if (['request','revised'].includes(e.kind)) parents.set(e.k,e.to);
  }
  return items.map(g=>{
    if (!g.via || parents.get(g.via)===g.events[0].from) return g;
    const { via, ...shown }=g;
    return shown;
  });
}

/** Drop whole conversations only. Mark a bounded frame so a partial history never looks complete. */
export function boundedFrame(view, maxBytes = 220_000) {
  let used = Buffer.byteLength(JSON.stringify({ ...view, items: [] })) + 1;
  const items = [];
  for (const g of view.items) {
    const cost = Buffer.byteLength(JSON.stringify(g)) + 1;
    if (cost + used > maxBytes) break;
    items.push(g);
    used += cost;
  }
  if (!items.length && view.items.length) throw new Error('Display frame cannot fit its newest conversation');
  return { ...view, items:linkedWithin(items), truncated: view.truncated || items.length !== view.items.length };
}
