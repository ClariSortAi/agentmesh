// A question belongs to a project. Its author, recipient, version and evidence
// survive transport loss. Only transitions in this module constitute receipts.
import { MeshError, tx } from './db.mjs';
import { insertMessage, MAX_HOPS, runDepth, touch } from './forum.mjs';
import { assertOwner } from './owner.mjs';
import { OWNER, SYSTEM, assertAgent, canSee, requireCommunity, shownTrust, trustOf, visible } from './scopes.mjs';
import { CONNECTION_TTL, digest, recipient, workerAvailable } from './work-routes.mjs';

const invalid = message => { throw new MeshError('invalid', message); };
const conflict = message => { throw new MeshError('conflict', message); };
const forbidden = () => { throw new MeshError('forbidden', 'This change belongs to another participant or session.'); };
const bound = who => who.binding ?? '';
const checkCaller = (db, who) => {
  if (who.me !== OWNER) assertAgent(who.me);
  assertOwner(db, who.me, who.proven);
  touch(db, who.me);
};

const select = `SELECT w.*, m.title,m.body AS question,m.at AS created,m.hops,m.trust_level,
  r.label AS destination,r.retired,r.seen AS route_seen, e.id AS event,
  a.evidence AS answer_evidence, a.findings AS answer_findings
  FROM work w JOIN messages m ON m.id=w.id JOIN work_events e ON e.post=w.latest
  LEFT JOIN work_routes r ON r.id=w.route LEFT JOIN work_events a ON a.post=w.answer`;
function rowFor(db, { me }, id) {
  const row = db.prepare(`${select} WHERE w.id=:id AND ${visible('w')}`).get({ id, me });
  if (!row) throw new MeshError('not_found', 'No such work in a room you can read.');
  return row;
}

function roles(w, who) {
  const requester = w.requester === who.me && w.origin === (who.binding ?? null);
  const recipient = w.target === who.me && (w.mode === 'worker' ? who.worker === w.id
    : !w.retired && ((w.mode === 'mailbox' && w.state === 'open') || w.assignee === (who.binding ?? null)));
  return { requester, recipient };
}

function allowed(w, who) {
  const { requester, recipient } = roles(w, who), list = [];
  if (recipient && w.state === 'open') list.push('accept');
  if (recipient && w.state === 'accepted') list.push('answer');
  if (requester && w.state === 'answered') list.push('receive');
  if (requester && w.state === 'received') list.push('verify');
  if (requester && ['blocked','received'].includes(w.state)) list.push('retry');
  if (requester && !w.parent && !['stale','canceled'].includes(w.state)) list.push('revise');
  if ((requester || who.me === OWNER) && !['canceled','stale','verified'].includes(w.state)) list.push('cancel');
  return list;
}

const watcher = (db, who, id) => db.prepare('SELECT cursor,following FROM work_follow WHERE work=? AND agent=? AND binding=?').get(id, who.me, bound(who));
const record = (db, who, w, details = false) => {
  const follow = watcher(db, who, w.id);
  const data = {
    id: w.id, project: w.project, community: w.community, title: w.title, version: w.version, round: w.round,
    requester: w.requester, origin_kind: w.origin_kind, target: w.target, mode: w.mode, destination: w.destination,
    route: w.route, retired: !!w.retired, disconnected: !!w.route && w.assignee_kind==='connection' && w.route_seen<=Date.now()-CONNECTION_TTL, recipient_kind: w.assignee_kind, capability: w.capability, parent: w.parent,
    recipe: w.model, trust: shownTrust(w.requester, w.trust_level), state: w.state, answer: w.answer, revision: w.revision,
    event: w.event, created: w.created, updated: w.updated, due: w.due, following: !!follow?.following,
    changed: !!follow?.following && w.event > follow.cursor, actions: allowed(w, who),
    ...(w.state === 'open' || w.state === 'accepted' ? { waiting_for: w.target } :
      w.state === 'answered' || w.state === 'received' ? { waiting_for: w.requester } : {})
  };
  if (w.state === 'received') {
    data.missing_evidence = !w.answer_evidence?.trim() || JSON.parse(w.answer_findings ?? '[]').some(item => item.blocked);
    if (data.missing_evidence) data.actions = data.actions.filter(action => action !== 'verify');
  }
  if (w.mode === 'worker' && data.actions.some(a => a === 'retry' || a === 'revise'))
    data.worker_unavailable = !workerAvailable(db, who.me, w.target) ||
      (!!w.parent && !db.prepare('SELECT 1 FROM work_workers WHERE agent=? AND confined=1 AND replies_only=0').get(w.target));
  if (data.retired || data.disconnected || data.worker_unavailable)
    data.actions = data.actions.filter(action => action !== 'retry' && action !== 'revise');
  if (details) {
    const events = db.prepare(`SELECT e.id AS event,e.kind,e.revision,e.round,e.version,e.post,e.cause,e.evidence,e.findings,
      m.sender AS agent,m.trust_level,m.body,m.at FROM work_events e JOIN messages m ON m.id=e.post
      WHERE e.work=? ORDER BY e.id DESC LIMIT 101`).all(w.id);
    data.history_clipped = events.length > 100;
    data.history = events.slice(0,100).reverse().map(({ trust_level, findings, ...e }) =>
      ({ ...e, trust: shownTrust(e.agent, trust_level), ...(findings && { findings: JSON.parse(findings) }) }));
    if (w.route) {
      const notice = db.prepare('SELECT state,at FROM work_notices WHERE route=? AND event=?').get(w.route,w.event);
      if (notice) data.notice = notice;
    }
    data.question = w.question;
    data.instructions = data.history.find(e=>e.round===w.round && ['retry','revise'].includes(e.kind))?.body;

    data.criterion = w.criterion;
    data.checklist = JSON.parse(w.checklist);
    data.children = db.prepare('SELECT w.id,title,state,version FROM work w JOIN messages m ON m.id=w.id WHERE parent=? ORDER BY w.id DESC LIMIT 100').all(w.id);
  }
  return data;
};

const needsReview = `(w.requester=:me AND w.origin IS :binding AND (
  w.state IN ('answered','received','blocked') OR
  w.state IN ('open','accepted') AND (w.due<:now OR r.retired IS NOT NULL OR r.kind='connection' AND r.seen<:expired OR
    w.mode='worker' AND w.state='open' AND w.updated<:yesterday)))`;
const reviewArgs = who => {
  const now=Date.now();
  return { me:who.me, binding:who.binding ?? null, now, expired:now-CONNECTION_TTL, yesterday:now-86400000 };
};

// One count per request in its current round, including unanswered requests.
// An older verification never counts toward a new round.
export function workOverview(db, who) {
  const row = db.prepare(`SELECT count(*) AS total,
    count(*) FILTER (WHERE w.state IN ('open','accepted','answered','received','blocked')) AS active,
    count(*) FILTER (WHERE w.state='verified') AS verified,
    count(*) FILTER (WHERE w.state IN ('received','verified')) AS received,
    count(*) FILTER (WHERE w.state IN ('answered','received','verified')) AS answered,
    count(*) FILTER (WHERE w.state IN ('accepted','answered','received','verified','blocked')) AS accepted,
    count(*) FILTER (WHERE ${needsReview}) AS review,
    count(*) FILTER (WHERE f.following=1 AND f.cursor<e.id) AS changed
    FROM work w LEFT JOIN work_routes r ON r.id=w.route JOIN work_events e ON e.post=w.latest
    LEFT JOIN work_follow f ON f.work=w.id AND f.agent=:me AND f.binding=:key
    WHERE ${visible('w')}`).get({...reviewArgs(who),key:bound(who)});
  return { ...row, items:row.review ? workStatus(db,who,{group:'review',limit:5}).items : [] };
}

export function workStatus(db, who, { id, project, community, state, agent, search, group, limit = 50, before } = {}) {
  if (id) return { work: record(db, who, rowFor(db, who, id), true) };
  const rows = db.prepare(`${select}
    LEFT JOIN work_follow f ON f.work=w.id AND f.agent=:me AND f.binding=:key
    WHERE ${visible('w')} AND (:project IS NULL OR w.project=:project)
    AND (:bucket IS NULL OR :bucket='review' AND ${needsReview}
      OR :bucket='active' AND w.state IN ('open','accepted','answered','received','blocked')
      OR :bucket='following' AND f.following=1 OR :bucket='changed' AND f.following=1 AND f.cursor<e.id)
    AND (:room IS NULL OR w.community=:room) AND (:agent IS NULL OR w.target=:agent OR w.requester=:agent)
    AND (:state IS NULL OR w.state=:state) AND e.id<:before
    AND (:term IS NULL OR instr(lower(m.title||' '||m.body||' '||w.criterion||' '||w.checklist||' '||w.project||' '||w.version||' '||coalesce(w.capability,'')),lower(:term)) OR
      EXISTS(SELECT 1 FROM work_events h JOIN messages b ON b.id=h.post WHERE h.work=w.id AND h.round=w.round AND
        instr(lower(b.body||' '||coalesce(h.evidence,'')||' '||coalesce(h.findings,'')),lower(:term))))
    ORDER BY e.id DESC LIMIT :lim`).all({ ...reviewArgs(who), key:bound(who), bucket:group ?? null, project: project ?? null, room: community ?? null, state: state ?? null,
      agent: agent ?? null, term: search ?? null, before: before ?? Number.MAX_SAFE_INTEGER, lim: limit + 1 });
  return { items: rows.slice(0,limit).map(row => record(db, who, row)), more: rows.length > limit };
}

function event(db, work, revision, round, kind, post, version, { evidence, findings, cause } = {}) {
  return db.prepare(`INSERT INTO work_events(work,revision,round,kind,post,version,evidence,findings,cause)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(work, revision, round, kind, post, version, evidence ?? null, findings ? JSON.stringify(findings) : null, cause ?? null).lastInsertRowid;
}

export function openWork(db, who, input) {
  const { me } = who;
  const { project, community = 'general', target, mode, title, question, version, criterion, capability, checklist = [],
    idempotency_key, parent, parent_revision, recipe, route, due } = input;
  return tx(db, () => {
    checkCaller(db, who);
    requireCommunity(db, me, community);
    // A retry on a different connection finds the original, but can never take over its return address.
    const retry = digest([me, community, idempotency_key]);
    const fingerprint = digest([project,community,target,mode,title,question,version,criterion,capability,checklist,parent,parent_revision,recipe,route,due]);
    const prior = db.prepare('SELECT id,fingerprint FROM work WHERE retry_key=?').get(retry);
    if (prior) {
      if (prior.fingerprint !== fingerprint) conflict('This retry key belongs to another request.');
      return { ...workStatus(db, who, { id: prior.id }), duplicate: true };
    }
    const { assignee, assigneeKind } = recipient(db, who, input.community ? input : { ...input, community });
    const base = parent && rowFor(db, who, parent);
    if (base) {
      if (!roles(base, who).recipient) forbidden();
      if (mode === 'worker' && !db.prepare('SELECT 1 FROM work_workers WHERE agent=? AND confined=1 AND replies_only=0').get(target))
        throw new MeshError('forbidden','A delegated check needs a confined worker or a named peer.');
      if (base.state !== 'accepted' || base.revision !== parent_revision) conflict('Accept the parent first and use its current revision.');
      if (base.community !== community || base.project !== project || base.version !== version) invalid('Keep the handoff in the same room, project and version.');
    } else if (parent_revision) invalid('A parent revision needs a parent.');
    if (recipe) {
      const source = rowFor(db, who, recipe);
      if (source.state !== 'verified' || source.community !== community || source.project !== project || !source.capability ||
        source.capability !== capability || source.criterion !== criterion) invalid('A reusable check needs a verified source in the same project with the same capability and criterion.');
    }
    const hops = Math.max(base ? base.hops+1 : 0, runDepth(db, me, Date.now(), who.binding));
    if (hops >= MAX_HOPS) throw new MeshError('loop_limit', 'A person needs to continue this handoff.');
    if (db.prepare("SELECT count(*) AS n FROM work WHERE requester=? AND state IN ('open','accepted')").get(me).n >= 100)
      throw new MeshError('rate_limited', '100 outstanding requests. Group compatible questions in a checklist.');
    if (mode === 'worker' && checklist.length) invalid('Use a named session or mailbox for a checklist with per-item findings.');
    const id = insertMessage(db, { sender: me, recipient: target, title, body: question, community, hops, trust: trustOf(me, who.proven) });
    const at = db.prepare('SELECT at FROM messages WHERE id=?').get(id).at;
    db.prepare(`INSERT INTO work(id,community,project,requester,origin,origin_kind,target,mode,route,assignee,assignee_kind,
      capability,criterion,checklist,version,parent,parent_round,model,round,revision,state,latest,updated,due,retry_key,fingerprint)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,1,'open',?,?,?,?,?)`).run(id, community, project, me, who.binding ?? null, who.kind,
      target, mode, route ?? null, assignee, assigneeKind, capability ?? null, criterion, JSON.stringify(checklist),
      version, parent ?? null, base?.round ?? null, recipe ?? null, id, at, due ?? null, retry, fingerprint);
    event(db, id, 1, 1, 'open', id, version);
    return workStatus(db, who, { id });
  });
}

const status = { accept:'accepted', answer:'answered', receive:'received', verify:'verified', revise:'open', retry:'open', cancel:'canceled', stale:'stale', fail:'blocked' };
const phrases = { fail:'The worker could not complete this check.', accept:'Accepted the question.', receive:'The answer reached the caller.', verify:'Checked against the requested evidence.', cancel:'Canceled.', revise:'The version changed. Check the new version.', stale:'The parent changed. Earlier results are historical.' };

function transition(db, w, who, { action, note, version = w.version, evidence, findings, cause }) {
  const revision = w.revision + 1, change = action === 'revise' || action === 'retry', round = w.round + Number(change);
  const actor = who.me, body = note || phrases[action];
  const post = insertMessage(db, { sender: actor, re: action === 'receive' ? w.answer : w.id,
    recipient: action === 'answer' ? w.requester : null, body, community: w.community, hops: w.hops, trust: trustOf(actor, who.proven) });
  const bind = action === 'accept' && w.mode === 'mailbox', release = change && w.mode === 'mailbox';
  db.prepare(`UPDATE work SET revision=?,round=?,version=?,state=?,latest=?,answer=?,updated=?,assignee=?,assignee_kind=? WHERE id=?`)
    .run(revision, round, version, status[action], post, action === 'answer' ? post : change ? null : w.answer,
      Date.now(), release ? null : bind ? who.binding : w.assignee, release ? 'mailbox' : bind ? who.kind : w.assignee_kind, w.id);
  event(db, w.id, revision, round, action, post, version, { evidence, findings, cause });
  if (['revise','retry','cancel','stale','fail'].includes(action)) {
    for (const child of db.prepare(`${select} WHERE w.parent=? AND w.parent_round=? AND w.state NOT IN ('canceled','stale')`).all(w.id, w.round))
      transition(db, child, { me: SYSTEM }, { action:'stale', cause: w.id });
  }
}

/** A revision is read, checked and replaced under one SQLite writer lock. No
 * connection, worker retry, forum reply or mailbox cursor can imply receipt. */
export function updateWork(db, who, input) {
  return tx(db, () => {
    checkCaller(db, who);
    const { id, expected_revision, action, note, version, answer, findings, evidence } = input;
    const w = rowFor(db, who, id);
    if (w.revision !== expected_revision) conflict('This work changed. Read the latest revision first.');
    if (!allowed(w, who).includes(action) && !(action === 'fail' && who.worker === id && w.state === 'accepted' && roles(w, who).recipient)) forbidden();
    if (!['cancel','fail'].includes(action) && (!canSee(db, w.requester, w.community) || !canSee(db, w.target, w.community)))
      forbidden();
    if (action === 'revise' && (!version || version === w.version)) invalid('Supply a new version to reopen the check.');
    if (action !== 'revise' && version !== undefined) invalid('Only revise changes the version.');
    if (action === 'retry' && !note) invalid('Explain what needs another check.');
    if (action === 'revise' || action === 'retry') {
      if (w.retired) conflict('That session has left. Send a separate question to a new session.');
      recipient(db, who, w);
      if (w.mode === 'worker' && w.parent && !db.prepare('SELECT 1 FROM work_workers WHERE agent=? AND confined=1 AND replies_only=0').get(w.target))
        throw new MeshError('forbidden','A delegated check needs a confined worker or a named peer.');
    }
    if (['receive','verify'].includes(action)) {
      if (!answer || w.answer !== answer) conflict('Identify the exact answer you received.');
      if (action === 'verify') {
        if (!note) invalid('Record what you checked before confirming the result.');
        const a = db.prepare('SELECT evidence, findings FROM work_events WHERE post=?').get(answer);
        if (!a.evidence?.trim() || JSON.parse(a.findings ?? '[]').some(item => item.blocked)) conflict('This answer is missing evidence or has blocked items.');
      }
    } else if (answer !== undefined) invalid('An answer ID belongs only to receive or verify.');
    if (action === 'answer') {
      if (!note) invalid('Give the answer in note.');
      const items = JSON.parse(w.checklist).length;
      if (items !== (findings?.length ?? 0) || items && (new Set(findings.map(f => f.item)).size !== items || findings.some(f => f.item > items)))
        invalid('Account for every checklist item once, numbered from one. Flag unresolved items as blocked.');
      if (db.prepare("SELECT 1 FROM work WHERE parent=? AND parent_round=? AND state NOT IN ('verified','canceled')").get(id, w.round))
        conflict('Resolve the linked checks before returning the parent answer.');
    } else if (findings || evidence) invalid('Only answers can add evidence or findings.');
    transition(db, w, who, input);
    return workStatus(db, who, { id });
  });
}

/** Cursor movement is explicit. An interrupted poll returns the same events.
 * Acknowledging a notification is separate from receiving or verifying work. */
export function followWork(db, who, { id, follow, through }) {
  return tx(db, () => {
    checkCaller(db, who);
    const w = rowFor(db, who, id);
    if (through !== undefined && !db.prepare('SELECT 1 FROM work_events WHERE id=? AND work=?').get(through,id))
      invalid('Choose an event of this request.');
    const old = watcher(db, who, id);
    if (follow === undefined && !old?.following) invalid('Follow the question before advancing its cursor.');
    db.prepare(`INSERT INTO work_follow(work,agent,binding,cursor,following) VALUES(?,?,?,?,?)
      ON CONFLICT(work,agent,binding) DO UPDATE SET cursor=max(cursor,excluded.cursor),following=excluded.following`)
      .run(id, who.me, bound(who), through ?? w.event, Number(follow ?? true));
    return { work: record(db, who, w) };
  });
}

export function inboxWork(db, who, { project, community, id, limit = 30, after = 0 } = {}) {
  const { me, binding = null } = who;
  const rows = db.prepare(`${select} LEFT JOIN work_follow f ON f.work=w.id AND f.agent=:me AND f.binding=:key
    WHERE ${visible('w')} AND (:project IS NULL OR w.project=:project) AND (:room IS NULL OR w.community=:room)
    AND (:work IS NULL OR w.id=:work) AND e.id>:after AND (
      (w.requester=:me AND w.origin IS :binding AND w.state IN ('answered','received','blocked'))
      OR (w.target=:me AND w.mode!='worker' AND ((w.mode='mailbox' AND w.state='open') OR w.assignee IS :binding)
        AND w.state IN ('open','accepted') AND r.retired IS NULL)
      OR (f.following=1 AND f.cursor<e.id)
    ) ORDER BY e.id LIMIT :lim`).all({ me, binding, key: bound(who), project:project ?? null, room:community ?? null,
      work:id ?? null, after, lim:limit+1 });
  const items = rows.slice(0,limit).map(w => {
    const data = record(db, who, w);
    data.next = data.actions.find(k => !['cancel','revise','retry'].includes(k)) ?? 'review';
    return data;
  });
  return { items, more: rows.length > limit };
}

// Conventional inbox reads can point a client to its checks. Never consume
// them or send the text of a different session's work along with ordinary mail.
export function workHint(db, who) {
  const {items, more} = inboxWork(db,who,{limit:5});
  return items.length ? { work_pending:items.map(({id,next})=>({id,next})), work_more:more } : {};
}

/** Verified outcomes are reusable examples, never permission grants. A later
 * version immediately withdraws the old recommendation and all dependent ones. */
export function learnedChecks(db, who, { community = 'general', project, capability }) {
  requireCommunity(db, who.me, community);
  const checks = db.prepare(`SELECT w.target,w.capability,w.criterion,count(*) AS verified,
    max(w.updated) AS last_used, w.id AS example FROM work w WHERE w.community=? AND w.project=?
    AND w.state='verified' AND w.capability IS NOT NULL AND (? IS NULL OR w.capability=?)
    GROUP BY w.target,w.capability,w.criterion ORDER BY verified DESC,last_used DESC LIMIT 30`)
    .all(community, project, capability ?? null, capability ?? null);
  return { checks };
}
