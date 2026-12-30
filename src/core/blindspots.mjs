// What a person who runs many agents may not have noticed. Every entry rests on something that was seen, and says since when.
import { createHash } from 'node:crypto';
import { listAgents } from './brief.mjs';
import { MeshError, tx } from './db.mjs';
import { assertOwner } from './owner.mjs';
import { OWNER, SYSTEM, visible } from './scopes.mjs';
import { listSessions } from './sessions.mjs';

const MINUTE = 60_000, DAY = 86_400_000, MAX = 8, MAX_AWAY = 20;
export const MAX_NOTE = 500;
const iso = ms => new Date(ms).toISOString(), count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const names = (list, max = 4) => `${list.slice(0, max).join(', ')}${list.length > max ? ` and ${list.length - max} more` : ''}`;
const short = text => { const line = text.trim().split('\n', 1)[0]; return line.length > 90 ? `${line.slice(0, 90)}...` : line; };
/** The question in a post: its title if that asks one, or else the first sentence that does. An address with a "?" in it is not a question. */
const questionIn = ({ title, body }) => [title, body].map(text => /[^.!?\n]*\?(?=["')\]*]*(?:\s|$))/.exec(text ?? '')?.[0].replace(/^[\s>#*-]+/, '')).find(Boolean);
/** Names an entry by what it rests on. */
const idOf = (kind, ...facts) => `${kind}:${createHash('sha256').update(JSON.stringify(facts)).digest('hex').slice(0, 12)}`;

/** Everything there is, the riskiest first. Only what the caller may see counts. A group has the list of its members as its last fact. */
function collect(db, me, now) {
  const found = [], add = (kind, facts, entry) => found.push({ id: idOf(kind, ...facts), kind, facts, ...entry }), sessions = listSessions(db, me, { checkouts: true });
  const group = (list, key) => [...list.reduce((all, item) => all.set(key(item), [...all.get(key(item)) ?? [], item]), new Map()).values()];

  // Sessions on one branch of one repository share its files. Two repositories can have the same name, so the name alone says nothing.
  for (const list of group(sessions.filter(s => s.state === 'working' && s.checkout && s.branch), s => `${s.checkout} ${s.branch}`)) if (list.length > 1) {
    const [{ project, branch }] = list;
    add('overlap', [list[0].checkout, branch, list.map(s => s.id).sort()], { text: `${list.length} sessions are working in ${project} at the same time`, detail: `${names([...new Set(list.map(s => s.agent))])} on ${branch}, where they can overwrite each other's changes`, at: list[0].at, agent: list[0].agent });
  }
  const tasks = db.prepare(`SELECT t.id, t.target, t.state, t.thread_id, t.input_prompt, t.updated_at FROM tasks t WHERE ${visible('t')} AND (t.state = 'submitted' AND t.updated_at < :waiting
    OR t.state = 'failed' AND t.updated_at > :day AND NOT EXISTS (SELECT 1 FROM tasks later WHERE later.thread_id = t.thread_id AND later.target = t.target AND later.created_at > t.updated_at)) ORDER BY t.updated_at DESC LIMIT 20`).all({ me, waiting: now - 5 * MINUTE, day: now - DAY });
  for (const t of tasks) add(t.state, [t.id], { text: t.state === 'failed' ? `${t.target} could not finish a task` : `A task for ${t.target} has not been started`, detail: `${short(t.input_prompt)}${t.state === 'failed' ? '' : ' (is "agentmesh worker" running?)'}`, at: iso(t.updated_at), thread: t.thread_id, agent: t.target });

  // The daily report threads are titled "<agent>, <date>" and ask nothing.
  const asked = db.prepare(`SELECT m.id, m.sender, m.community, m.title, m.body, m.at FROM messages m WHERE m.id = m.thread AND m.sender != '${SYSTEM}' AND m.at BETWEEN :from AND :to AND instr(COALESCE(m.title, '') || m.body, '?')
    AND COALESCE(m.title, '') NOT GLOB '*, [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND NOT EXISTS (SELECT 1 FROM messages r WHERE r.thread = m.id AND r.sender != m.sender) AND NOT EXISTS (SELECT 1 FROM tasks WHERE thread_id = m.id)
    AND NOT EXISTS (SELECT 1 FROM work w WHERE w.id=m.id)
    AND ${visible('m')} ORDER BY m.id DESC LIMIT 20`).all({ me, from: now - 7 * DAY, to: now - 10 * MINUTE });
  for (const m of asked) if (questionIn(m)) add('unanswered', [m.id], { text: `Nobody has answered "${short(questionIn(m))}"`, detail: `${m.sender === me ? 'You' : m.sender === OWNER ? 'The owner' : m.sender} asked in ${m.community}`, at: iso(m.at), thread: m.id });

  for (const { name, meta } of listAgents(db)) {
    const off = Object.entries(meta?.jobs ?? {}).map(([job, about]) => ({ job, at: typeof about?.off_since === 'string' ? Date.parse(about.off_since) : NaN })).filter(({ at }) => at > now - 7 * DAY).sort((a, b) => b.at - a.at);
    if (off.length) add('switched_off', [name, off], { text: `${count(off.length, 'scheduled job')} of ${name} ${off.length === 1 ? 'was' : 'were'} switched off`, detail: names(off.map(({ job }) => job)), at: iso(off[0].at), agent: name });
  }
  // Closing a window is no news. An agent that somebody gave a name of its own is expected to run. One that was started again runs under a new name in the same spot.
  for (const d of db.prepare('SELECT d.*, r.at FROM retired r JOIN discovered d ON d.name = r.agent WHERE d.given = 1 AND d.ignored = 0 AND r.at > ? AND NOT EXISTS (SELECT 1 FROM discovered n WHERE n.spot = d.spot AND n.given = 1 AND n.gone IS NULL)').all(now - DAY)) {
    const place = d.place && (me === OWNER || !d.hidden) ? ` in ${d.place}` : '';
    add('stopped', [d.name, d.gone], { text: `${d.name} is no longer running`, detail: `${d.label}${place}. It left the board. When it is started again, it joins under a new name`, at: iso(d.gone ?? d.at), agent: d.name });
  }
  for (const list of group(sessions.filter(s => s.state === 'open' && Date.parse(s.at) < now - DAY), s => s.agent)) {
    const [{ agent }] = list;
    add('forgotten', [agent, list.map(s => s.id).sort()], { text: `${count(list.length, 'open session')} of ${agent} ${list.length === 1 ? 'has' : 'have'} been quiet for over a day`, detail: names([...new Set(list.map(s => s.project))]), at: list.at(-1).at, agent });
  }
  return found;
}

const text = value => JSON.stringify(value), split = facts => Array.isArray(facts.at(-1)) ? [text(facts.slice(0, -1)), facts.at(-1).map(text)] : [text(facts), []];
/** Less of the same is no news: an entry stays away while everything in it was already there when it was put away. */
function covers(ack, { kind, facts }) {
  const [subject, members] = split(facts), [then, known] = split(ack.facts);
  return ack.kind === kind && subject === then && members.every(m => known.includes(m));
}
const acknowledged = db => db.prepare('SELECT * FROM acknowledgements ORDER BY acknowledged_at DESC').all().map(a => ({ ...a, facts: JSON.parse(a.facts_json) }));

/**
 * What the caller may be missing, and what has been put away: { missed: [{ id, kind, text, detail, at, thread?, agent? }], away: [the same plus
 * acknowledged_by, acknowledged_at and note] }. A note may name sessions that the caller cannot see, so it is left out unless both saw the same facts.
 */
export function spots(db, me, { now = Date.now() } = {}) {
  const acks = acknowledged(db), missed = [], away = [];
  for (const { facts, ...entry } of collect(db, me, now)) {
    const fits = acks.filter(a => covers(a, { kind: entry.kind, facts })), ack = fits.find(a => a.id === entry.id) ?? fits[0];
    if (!ack) { missed.push(entry); continue; }
    const same = me === OWNER || ack.id === entry.id || entry.kind === 'switched_off'; // Jobs are on the agent's card, which everyone can read.
    away.push({ ...entry, acknowledged_by: ack.acknowledged_by, acknowledged_at: iso(ack.acknowledged_at), note: same && ack.note || null });
  }
  return { missed: missed.slice(0, MAX), away: away.slice(0, MAX_AWAY) };
}
export const blindSpots = (db, me, options) => spots(db, me, options).missed;

const find = (db, me, id) => {
  const spot = collect(db, me, Date.now()).find(s => s.id === id);
  if (!spot) throw new MeshError('not_found', `Nothing on your list has the id "${id}". A brief about every agent has the current ones`);
  return spot;
};

/** Puts an entry away for everyone, on the owner's behalf. It is signed by whoever did it. Doing it again without a note keeps the one there is. */
export function acknowledge(db, me, { id, note }, { proven = false } = {}) {
  assertOwner(db, me, proven);
  const words = note?.trim();
  if (words?.length > MAX_NOTE) throw new MeshError('invalid', `A note can have ${MAX_NOTE} characters`);
  return tx(db, () => {
    const { kind, facts, text: about } = find(db, me, id), by = db.prepare('SELECT acknowledged_by FROM acknowledgements WHERE id = ?').get(id)?.acknowledged_by;
    if (by && by !== me && me !== OWNER) throw new MeshError('already_resolved', `${by === OWNER ? 'The owner' : by} has already put this away`);
    const saved = db.prepare(`INSERT INTO acknowledgements (id, kind, facts_json, acknowledged_by, acknowledged_at, note) VALUES (:id, :kind, :facts, :me, :now, :note)
      ON CONFLICT(id) DO UPDATE SET acknowledged_by = excluded.acknowledged_by, acknowledged_at = excluded.acknowledged_at, note = COALESCE(excluded.note, note) RETURNING note`)
      .get({ id, kind, facts: text(facts), me, now: Date.now(), note: words || null });
    return { id, text: about, acknowledged_by: me, note: saved.note };
  });
}

/** Shows an entry again. */
export function bringBack(db, id) {
  return tx(db, () => {
    const spot = find(db, OWNER, id), remove = db.prepare('DELETE FROM acknowledgements WHERE id = ?');
    for (const ack of acknowledged(db)) if (covers(ack, spot)) remove.run(ack.id);
    return { id };
  });
}
