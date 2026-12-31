// Who is on the board. Agents that were found running join under a name of their own, and leave when they have stopped. What they wrote stays.
import { MeshError, tx } from './db.mjs';
import { register } from './forum.mjs';
import { sameStart } from './process.mjs';
import { HEARTBEAT_MS } from './reconciler.mjs';
import { OWNER, SYSTEM } from './scopes.mjs';
import { CONNECTION_TTL } from './work-routes.mjs';

const MINUTE = 60_000, DAY = 86_400_000;
const iso = ms => new Date(ms).toISOString();
/** SQL condition for agents that are on the board now. */
export const active = column => `${column} NOT IN (SELECT agent FROM retired)`;

const stopped = 'Its program was closed';
const silent = quiet => `Nothing was heard from it for ${Math.round(quiet / DAY)} days`;
// Registration is local metadata, never proof of contact, delivery or permission.
const fixed = "json_extract(a.status_json, '$.mailbox') IS 'messages-only'";
const leased = `SELECT agent FROM live_sessions WHERE closed IS NULL AND expires>?
  UNION SELECT agent FROM work_routes WHERE kind='connection' AND retired IS NULL AND seen>?`;

// The first process to use a name may no longer represent it. Never hand the name to another PID.
export function independentNames(db, now = Date.now()) {
  return new Set(db.prepare(`SELECT a.name FROM agents a LEFT JOIN discovered d ON d.name=a.name LEFT JOIN agent_cards c ON c.name=a.name
    WHERE ${fixed} OR a.at>d.gone OR c.last_heartbeat>d.gone UNION ${leased}`).all(now, now - CONNECTION_TTL).map(r => r.name));
}

// Keep tiers, capabilities and worker heartbeats. Only discovery owns the watched report.
function clearWatched(db, name) {
  db.prepare(`UPDATE agent_cards SET summary=NULL, meta_json=NULL,
    host=CASE WHEN last_heartbeat IS NOT NULL THEN host END, harness=CASE WHEN last_heartbeat IS NOT NULL THEN harness END,
    health=CASE WHEN last_heartbeat IS NOT NULL THEN health END
    WHERE name=? AND json_extract(meta_json,'$.watched')=1`).run(name);
}

/** Only an explicit local connect can restore a scoped address after automatic cleanup.
 * A tool call or a fresh process must never restore an address the owner took off the board. */
export function registerConnection(db, name, scoped) {
  tx(db, () => {
    if (!scoped) {
      register(db, name);
      db.prepare(`UPDATE agents AS a SET status_json=json_remove(status_json,'$.mailbox') WHERE name=? AND ${fixed}`).run(name);
      return;
    }
    const left = db.prepare('SELECT why FROM retired WHERE agent=?').get(name);
    const row = db.prepare('SELECT gone, ignored FROM discovered WHERE name=?').get(name);
    const automatic = left && (left.why === stopped && row?.gone != null || /^Nothing was heard from it for \d+ days$/.test(left.why));
    if (row?.ignored || left && !automatic)
      throw new MeshError('forbidden', 'This agent was disconnected. Restore it on the board before connecting.');
    register(db, name);
    db.prepare("UPDATE agents SET status_json=json_set(COALESCE(status_json,'{}'),'$.mailbox','messages-only') WHERE name=?").run(name);
    if (row?.gone != null) clearWatched(db, name);
    if (left) db.prepare('DELETE FROM retired WHERE agent=?').run(name);
  });
}

/** One running program is known by its process id together with its start time, because the id alone is given to another program later. */
const isSame = (row, agent) => row.harness === agent.harness && row.pid === agent.pid && sameStart(row.started, agent.started);

/**
 * Whether a name belongs to somebody, now or before: an agent, a program that was found, a member of a community or an entry in the settings. A program never gets such a name by being found,
 * because its tier, its token, its communities and its mail would come with it. Which process it is, where it works and what a project calls it can all be arranged by somebody else, so none
 * of that proves that it is the same agent. Only the very process that has the name keeps it.
 */
const isTaken = (db, name, reserved) => reserved.has(name) || [OWNER, SYSTEM, 'auto'].includes(name) || Boolean(db.prepare(`SELECT 1 FROM agents WHERE name = :name UNION SELECT 1 FROM agent_cards WHERE name = :name
  UNION SELECT 1 FROM agent_communities WHERE agent = :name UNION SELECT 1 FROM discovered WHERE name = :name`).get({ name }));

/** A name that nobody has or had: one that somebody chose for it, or else that one with a number. */
function nameFor(db, agent, reserved) {
  const chosen = agent.wanted.find(({ name }) => !isTaken(db, name, reserved));
  if (chosen) return chosen;
  const runs = db.prepare('SELECT 1 FROM discovered WHERE name = ? AND gone IS NULL'), like = agent.wanted.find(({ name }) => !runs.get(name)); // "codex" is taken, so this one becomes "codex-2". Beside a session that runs under the chosen name, a second one gets a made-up name.
  const base = like?.name ?? agent.base.join('-');
  for (let n = 1; ; n++) {
    const end = n > 1 ? `-${n}` : '', name = `${base.slice(0, 32 - end.length).replace(/-+$/, '')}${end}`;
    if (!isTaken(db, name, reserved)) return { name, given: like?.given };
  }
}

/** The card of an agent that nothing else reports on. Every agent can read a card, so it does not name a private project. */
function writeCard(db, row, host, now, every) {
  const where = row.place ? ` in ${row.hidden ? 'a private project' : row.place}` : '', ended = row.gone !== null;
  const doing = ended ? stopped : { working: `Working${where}`, waiting: `Waiting for an answer${where}` }[row.state] ?? (where ? `Open${where}` : 'Its program is running');
  const meta = { watched: true, now: { state: ended ? 'ended' : row.state, doing, at: iso(ended ? row.gone : row.state_at) }, running_since: iso(row.started), checked_at: iso(now), expected_by: iso(now + 3 * every) };
  db.prepare(`INSERT INTO agent_cards (name, host, harness, max_action_tier, health, summary, meta_json) VALUES (:name, :host, :harness, 0, 'ok', :summary, :meta) ON CONFLICT(name) DO UPDATE SET host = excluded.host, harness = CASE WHEN last_heartbeat > :fresh THEN harness ELSE excluded.harness END,
    summary = excluded.summary, meta_json = excluded.meta_json, health = CASE WHEN last_heartbeat > :fresh THEN health ELSE 'ok' END
    WHERE json_extract(meta_json, '$.watched') = 1 OR COALESCE(json_extract(meta_json, '$.expected_by'), '') < :now`) // The report of a sensor says more, so it stays for as long as there are new ones.
    .run({ name: row.name, host, harness: row.label, summary: `${row.label}${where}`, meta: JSON.stringify(meta), fresh: now - HEARTBEAT_MS, now: iso(now) });
}

/**
 * Brings the list up to date with what runs now, in one transaction. `found` comes from scan(), and has to be complete.
 * all: every agent joins at once. Otherwise only those that have run for joinAfter, or none without auto. only: the process id of one that joins at once.
 * reserved: names from the settings, which no program gets by being found. Returns { joined, known, waiting }, the first two as names.
 */
export function syncRoster(db, found, { now = Date.now(), host = null, joinAfter = 2 * MINUTE, every = MINUTE, auto = true, all = false, only = null, reserved = new Set() } = {}) {
  return tx(db, () => {
    const rows = db.prepare('SELECT * FROM discovered ORDER BY slot').all(), rowOf = new Map(), result = { joined: [], known: [], waiting: 0 };
    const away = db.prepare('SELECT 1 FROM retired WHERE agent = ?');
    for (const agent of found) { const row = rows.find(r => r.gone === null && isSame(r, agent)) ?? rows.find(r => isSame(r, agent)); if (row) rowOf.set(agent, row); } // An editor is only found while its agent is busy, so a process can be back after a while.
    const kept = new Set(rowOf.values()), ended = [], independent = independentNames(db, now);
    for (const row of rows.filter(r => !kept.has(r))) {
      if (!row.name && !row.ignored) { db.prepare('DELETE FROM discovered WHERE id = ?').run(row.id); continue; } // It was never on the board, so there is nothing to keep.
      if (row.gone === null) db.prepare('UPDATE discovered SET gone = ? WHERE id = ?').run(row.gone = now, row.id);
      if (row.name && !away.get(row.name)) {
        if (independent.has(row.name)) clearWatched(db, row.name);
        else writeCard(db, row, host, now, every);
      }
      ended.push(row);
    }
    // Several exits can share a scan time. Prefer the process seen most recently, then the newest start and slot.
    ended.sort((a, b) => b.gone - a.gone || b.seen - a.seen || b.started - a.started || b.slot - a.slot);
    for (const agent of found.filter(a => !rowOf.has(a)).sort((a, b) => a.started - b.started)) { // A new process is a new agent, also where one has ended. Only the owner's choice to leave that one off the board goes on.
      const own = ended.filter(row => row.spot === agent.spot), last = own.find(r => agent.session && r.session === agent.session) ?? own[0];
      if (last) ended.splice(ended.indexOf(last), 1);
      if (last && !last.name) { rowOf.set(agent, last); continue; }
      const used = new Set(db.prepare('SELECT slot FROM discovered WHERE spot = ?').all(agent.spot).map(r => r.slot));
      let slot = 1;
      while (used.has(slot)) slot++;
      const id = `${agent.spot}-${slot}`;
      const ignored = last?.ignored ?? 0;
      db.prepare('INSERT INTO discovered (id, spot, slot, harness, label, pid, started, ignored, first_seen, seen) VALUES (:id, :spot, :slot, :harness, :label, :pid, :started, :ignored, :now, :now)').run({ id, spot: agent.spot, slot, harness: agent.harness, label: agent.label, pid: agent.pid, started: agent.started, ignored, now });
      rowOf.set(agent, { id, name: null, ignored });
    }
    const save = db.prepare(`UPDATE discovered SET label = :label, place = :place, hidden = :hidden, session = :session, pid = :pid, started = :started, state = :state, state_at = :at, sure = :sure, why = :why, seen = :now, gone = NULL WHERE id = :id`);
    const read = db.prepare('SELECT * FROM discovered WHERE id = ?');
    for (const [agent, before] of [...rowOf].sort(([a], [b]) => Boolean(a.silent) - Boolean(b.silent) || a.started - b.started)) { // A session somebody works in has the first claim to the name of its project.
      save.run({ id: before.id, label: agent.label, place: agent.place ?? null, hidden: agent.hidden ? 1 : 0, session: agent.session ?? null, pid: agent.pid, started: agent.started, state: agent.state, at: agent.at, sure: agent.sure ? 1 : 0, why: agent.why ?? null, now });
      const wasHere = Boolean(before.name) && !away.get(before.name), due = agent.sure && !agent.early && (all || auto && now - agent.started >= joinAfter);
      if (before.ignored && agent.pid !== only) continue;
      if (!wasHere && !due && agent.pid !== only) { result.waiting++; continue; }
      const name = wasHere ? before.name : join(db, before.id, agent, reserved).name;
      result[wasHere ? 'known' : 'joined'].push(name);
      writeCard(db, read.get(before.id), host, now, every);
    }
    db.prepare("INSERT INTO ingested_keys (key, source, at) VALUES ('discovery', 'discovery', :now) ON CONFLICT(key) DO UPDATE SET at = excluded.at").run({ now });
    return result;
  });
}

/** Puts one on the board. Its name is its own or a new one, and a new one has tier 0 and is a member of no community. */
function join(db, id, agent, reserved) {
  const row = db.prepare('SELECT * FROM discovered WHERE id = ?').get(id), { name, given = false } = row.name ? { name: row.name, given: row.given } : nameFor(db, agent, reserved);
  register(db, name);
  db.prepare('UPDATE discovered SET name = ?, given = ?, ignored = 0 WHERE id = ?').run(name, given ? 1 : 0, id);
  db.prepare('DELETE FROM retired WHERE agent = ?').run(name);
  return { name };
}

const find = (db, id) => {
  const row = db.prepare('SELECT * FROM discovered WHERE id = ?').get(id);
  if (!row) throw new MeshError('not_found', 'That program is no longer running');
  return row;
};

/** The owner adds one by hand, also one that AgentMesh was not sure about. */
export function addFound(db, id, { found, now = Date.now(), host = null, every = MINUTE, reserved = new Set() }) {
  return tx(db, () => {
    const row = find(db, id), agent = row.gone === null && found.find(a => isSame(row, a));
    if (!agent) throw new MeshError('not_found', 'That program is no longer running');
    const joined = join(db, id, agent, reserved);
    writeCard(db, find(db, id), host, now, every);
    return joined;
  });
}

/** Leaves one off the board until the owner adds it again. */
export function ignoreFound(db, id, now = Date.now()) {
  return tx(db, () => {
    const { name } = find(db, id);
    db.prepare('UPDATE discovered SET ignored = 1 WHERE id = ?').run(id);
    if (name) retire(db, name, 'You took it off the board', now);
    return { ok: true };
  });
}

const retire = (db, name, why, now) => db.prepare('INSERT OR IGNORE INTO retired (agent, at, why) VALUES (?, ?, ?)').run(name, now, why).changes > 0;

/**
 * Takes agents off the board that have stopped: `after` the program of one ended, or after `quiet` without a sign of life from one whose program nobody can see.
 * keep: names that stay in any case. known: names from the settings, which only leave when their program was seen to end. Returns the names that left.
 */
export function retireStopped(db, { now = Date.now(), after = 15 * MINUTE, quiet = 7 * DAY, keep = new Set(), known = new Set() } = {}) {
  return tx(db, () => db.prepare(`SELECT n.name, a.at, c.last_heartbeat AS beat, json_extract(c.meta_json, '$.checked_at') AS checked, d.id, d.gone FROM (SELECT name FROM agents UNION SELECT name FROM agent_cards) n
    LEFT JOIN agents a ON a.name = n.name LEFT JOIN agent_cards c ON c.name = n.name LEFT JOIN discovered d ON d.name = n.name
    WHERE n.name NOT IN ('${OWNER}', '${SYSTEM}') AND ${active('n.name')} AND NOT ${fixed}
      AND NOT EXISTS (SELECT 1 FROM tasks WHERE target = n.name AND state IN ('working', 'input_required'))
      AND n.name NOT IN (${leased})`).all(now, now - CONNECTION_TTL).filter(({ name, at, beat, checked, id, gone }) => {
    // A later check-in belongs to the mailbox, independent of the old process.
    const watched = id && !(gone != null && Math.max(at ?? 0, beat ?? 0) > gone);
    if (keep.has(name) || id && gone === null || !watched && known.has(name)) return false;
    const life = Math.max(at ?? 0, beat ?? 0, watched ? gone : Date.parse(checked) || 0); // A sensor can read the files of a program that is closed, so its report is no sign of life for one we can see.
    return life > 0 && now - life >= (watched ? after : quiet) && retire(db, name, watched ? stopped : silent(quiet), now);
  }).map(({ name }) => name));
}

/** For the owner's board: what runs here without being on the board, and who has left it. The projects are named, so no agent may get this. */
export function rosterView(db, { now = Date.now(), joinAfter = 2 * MINUTE, auto = true } = {}) {
  const at = db.prepare("SELECT at FROM ingested_keys WHERE key = 'discovery'").get()?.at;
  const running = db.prepare(`SELECT d.* FROM discovered d LEFT JOIN retired r ON r.agent = d.name WHERE d.gone IS NULL AND d.ignored = 0 AND (d.name IS NULL OR r.agent IS NOT NULL) ORDER BY d.sure DESC, d.started`).all()
    .map(d => ({ id: d.id, name: d.name, label: d.label, place: d.place, since: iso(d.started), sure: Boolean(d.sure), ...(d.why && { why: d.why }), ...(auto && d.sure && { joins_at: iso(Math.max(now, d.started + joinAfter)) }) }));
  const left = db.prepare(`SELECT d.id, d.label, d.place, d.gone, r.agent, r.at, r.why FROM retired r LEFT JOIN discovered d ON d.name = r.agent WHERE d.id IS NULL OR d.gone IS NOT NULL OR d.ignored = 1
    UNION ALL SELECT id, label, place, gone, NULL, NULL, NULL FROM discovered WHERE ignored = 1 AND name IS NULL AND gone IS NULL ORDER BY at DESC LIMIT 50`).all()
    .map(r => ({ id: r.id, name: r.agent, label: r.label, place: r.place, at: r.at ? iso(r.at) : null, why: r.why ?? 'You left it off the board', running: r.id !== null && r.gone === null }));
  return { checked_at: at ? iso(at) : null, auto, running, left };
}

/** What the owner's board adds to an agent that was found running. `connected` means that it has been in touch since it was started, so it can read its messages. */
export function programs(db) {
  const independent = independentNames(db);
  return new Map(db.prepare('SELECT d.*, a.at AS contact FROM discovered d LEFT JOIN agents a ON a.name = d.name WHERE d.name IS NOT NULL').all()
    .filter(d => d.gone === null || !independent.has(d.name))
    .map(d => [d.name, { id: d.id, harness: d.harness, label: d.label, place: d.place, since: iso(d.started), ended: d.gone === null ? null : iso(d.gone), connected: d.contact >= d.started }]));
}
