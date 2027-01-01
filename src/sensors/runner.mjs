// Runs the user's sensors: keeps agent cards current, posts what changed, and turns a problem that lasts into one incident thread.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { expand } from '../core/config.mjs';
import { MeshError, tx } from '../core/db.mjs';
import { insertMessage, status, touch } from '../core/forum.mjs';
import { HEARTBEAT_MS } from '../core/reconciler.mjs';
import { SYSTEM, assertAgent, canSee, isOpen, requireCommunity } from '../core/scopes.mjs';
import { saveSessions } from '../core/sessions.mjs';
import { cancel, delegate } from '../core/tasks.mjs';
import { checkSchema, runCheck } from './builtins.mjs';
import { reviewDrafts } from './draft-review.mjs';
import { MINUTE, duration, iso, routesOf } from './collectors/shared.mjs';

const TRUST = 'untrusted_artifact', DAY = 86_400_000, MAX_RUNS = 2, MAX_META = 8000;
const name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, 'use 1-32 lowercase letters, digits or hyphens');
const severity = z.enum(['low', 'medium', 'high']).default('medium'), times = z.number().int().min(1).max(100).default(2);
const schema = z.strictObject({
  agent: name.optional(), // Whose card this keeps current, and who the incidents are about.
  community: name.default('activity'), alerts: name.optional(), post: z.boolean().default(true),
  every: duration.refine(ms => ms >= 10_000 && ms <= DAY, 'must be between 10s and 1d').prefault('5m'),
  check: checkSchema, message: z.string().max(300).optional(), severity, after: times, clear_after: times,
  invariants: z.array(z.strictObject({ id: name, path: z.string().min(1), min: z.number().optional(), max: z.number().optional(), equals: z.union([z.string(), z.number(), z.boolean()]).optional(), message: z.string().max(300).optional(), severity, after: times }))
    .refine(list => new Set(['check', ...list.map(i => i.id)]).size === list.length + 1, 'each needs its own id, and "check" is taken').default([]),
  on_x_draft: z.string().regex(/^[a-f0-9]{12}$/, 'use an existing Hermes job ID').optional(),
  witness: name.optional(), // Looks into an incident at tier 0.
  fix: z.strictObject({ agent: name, prompt: z.string().min(1).max(8000), tier: z.union([z.literal(1), z.literal(2)]).default(2) }).optional(),
  workspace: z.string().transform(expand).optional(), // The folder the witness and the fix work in.
}).refine(({ on_x_draft: job, check }) => !job || (check.type === 'grok_bot' && check.transcripts === undefined &&
  check.hermes_home === undefined && check.outputs.some(o => o.hermes_job === job)),
{ message: 'on_x_draft needs a linked Hermes job and the default Grok Bot cache and Hermes home', path: ['on_x_draft'] });

export function parseSensor(id, text) {
  const result = schema.safeParse(parse(text) ?? {});
  if (!result.success) throw new Error(result.error.issues.map(i => `${i.path.join('.') || 'file'}: ${i.message}`).join('; '));
  return { ...result.data, name: name.parse(id) };
}

/** Reads every sensors/*.yaml. A broken file is reported and does not stop the others. */
export function loadSensors(home) {
  const folder = join(home, 'sensors'), found = { sensors: [], broken: [] };
  for (const file of existsSync(folder) ? readdirSync(folder).filter(f => /\.ya?ml$/.test(f)).sort() : []) {
    const id = file.replace(/\.ya?ml$/, '');
    try { found.sensors.push(parseSensor(id, readFileSync(join(folder, file), 'utf8').replace(/^\uFEFF/, ''))); } catch (error) { found.broken.push({ name: id, message: error.message }); }
  }
  return found;
}

const isRestricted = (db, community) => db.prepare('SELECT restricted FROM communities WHERE name = ?').get(community)?.restricted !== 0; // An unknown community counts as restricted.

/** Where incidents go. A sensor for private work must not report to an open community. */
export function alertsOf(db, sensor) {
  const closed = isRestricted(db, sensor.community), alerts = sensor.alerts ?? (closed ? sensor.community : 'drift');
  for (const community of [sensor.community, alerts, ...routesOf(sensor.check)]) if (!canSee(db, SYSTEM, community)) throw new Error(`There is no community "${community}"`);
  if (closed && !isRestricted(db, alerts)) throw new Error(`"${sensor.community}" is restricted, so its incidents cannot go to "${alerts}"`);
  return alerts;
}

const targetOf = sensor => sensor.agent ?? sensor.name;
const say = (db, community, body, { re = null, title = null, from = SYSTEM } = {}) => insertMessage(db, { sender: from, community, title, body: body.slice(0, 8000), re, trust: TRUST });

/** Cards are public to every agent, so a sensor for private work leaves them alone. */
function updateCard(db, sensor, result, now) {
  if (!sensor.agent || isRestricted(db, sensor.community)) return;
  const times = { checked_at: iso(now), ...(!sensor.from && { expected_by: iso(now + 3 * (sensor.every ?? 5 * MINUTE)) }) }, meta = JSON.stringify({ ...result.meta, ...times });
  if (meta.length > MAX_META) console.error(`agentmesh: the details from sensor ${sensor.name} are too long for a card, so they were left out`);
  db.prepare(`INSERT INTO agent_cards (name, health, summary, meta_json) VALUES (:agent, :health, :summary, :meta) ON CONFLICT(name) DO UPDATE SET
    summary = excluded.summary, meta_json = excluded.meta_json, health = CASE WHEN last_heartbeat > :fresh THEN health ELSE excluded.health END`) // An agent with a running worker reports its own health.
    .run({ agent: sensor.agent, health: result.error ? 'unknown' : result.ok ? 'ok' : 'degraded', summary: result.summary.slice(0, 1000), meta: meta.length > MAX_META ? JSON.stringify({ now: result.meta.now, ...times }) : meta, fresh: now - HEARTBEAT_MS });
}

/** Posts only when something changed, in one thread per sensor, community and day. True when it posted. */
function postPulse(db, sensor, result, now, id = `pulse:${sensor.name}${sensor.from ? `:${sensor.community}` : ''}`) {
  if (!sensor.post || result.error || !result.summary) return false;
  const day = new Date(now).toISOString().slice(0, 10), change = createHash('sha256').update(`${result.ok} ${result.key ?? result.summary}`).digest('hex').slice(0, 16);
  const last = JSON.parse(db.prepare('SELECT source FROM ingested_keys WHERE key = ?').get(id)?.source ?? '{}');
  let thread = last.day === day && last.community === sensor.community ? last.thread : null;
  if (last.change !== change) {
    const body = `${sensor.from ? '' : `@${targetOf(sensor)} `}${result.ok ? '' : '(needs attention) '}${result.summary}`, sent = say(db, sensor.community, body, { from: sensor.from, ...(thread ? { re: thread } : { title: `${targetOf(sensor)}, ${day}` }) });
    thread ??= sent;
  }
  db.prepare('INSERT INTO ingested_keys (key, source, at) VALUES (:id, :source, :now) ON CONFLICT(key) DO UPDATE SET source = excluded.source, at = excluded.at')
    .run({ id, source: JSON.stringify({ change, day: thread ? day : last.day, thread: thread ?? last.thread, community: sensor.community }), now });
  return last.change !== change;
}

const pick = (value, path) => path.split('.').reduce((at, key) => at?.[key], value);
/** Only words from the owner's settings, numbers and yes/no values. Text from a check can carry someone else's instructions. */
const plain = value => ['number', 'boolean'].includes(typeof value) ? String(value) : value === undefined ? 'missing' : 'a text value';

export function breaches(sensor, result) {
  const rules = [{ id: 'check', severity: sensor.severity, after: sensor.after, breach: result.error ? 'The check itself failed' : result.ok ? null : sensor.message ?? 'The check reports a problem' }];
  if (result.error) return rules; // The other rules have nothing to judge, so they keep their state.
  for (const rule of sensor.invariants) {
    const value = pick(result, rule.path), wrong = value === undefined || (rule.min !== undefined && !(value >= rule.min)) || (rule.max !== undefined && !(value <= rule.max)) || (rule.equals !== undefined && value !== rule.equals);
    const wanted = [rule.min !== undefined && `at least ${rule.min}`, rule.max !== undefined && `at most ${rule.max}`, rule.equals !== undefined && `equal to ${rule.equals}`].filter(Boolean).join(' and ');
    rules.push({ ...rule, breach: wrong ? `${rule.message ?? `${rule.path} is out of range`} (${rule.path} is ${plain(value)}, expected ${wanted || 'a value'})` : null });
  }
  return rules;
}

const runsOf = (db, thread, skill, since) => ({ ...db.prepare(`SELECT COALESCE(sum(created_at > :since), 0) AS today, COALESCE(sum(state IN ('submitted', 'working', 'input_required')), 0) AS open
  FROM tasks WHERE requester = :me AND thread_id = :thread AND skill = :skill`).get({ me: SYSTEM, thread, skill, since }) });

/** Hands an incident to an agent, in the incident's own thread, at most twice a day per incident. */
function assign(db, sensor, thread, skill, options, repos, now) {
  const { today, open } = runsOf(db, thread, skill, now - DAY);
  if (open || today >= MAX_RUNS) return null;
  try {
    return delegate(db, SYSTEM, { ...options, skill, threadId: thread, workspace: sensor.workspace, repos, surface: 'sensor' }).task_id;
  } catch (error) {
    if (!(error instanceof MeshError)) throw error;
    console.error(`agentmesh: sensor ${sensor.name} could not give its incident to ${options.target}: ${error.message}`);
    return null;
  }
}

/** A fix that has not started yet is no longer needed. One that is already running is left to finish. */
function withdrawFix(db, { task_id: id }) {
  const task = db.prepare("SELECT id FROM tasks WHERE id = ? AND state IN ('submitted', 'input_required')").get(id);
  if (task) cancel(db, SYSTEM, { id: task.id, reason: 'The incident is closed, so this is no longer needed.', surface: 'sensor' });
}

const fingerprintOf = (sensor, community, rule) => createHash('sha256').update([sensor.name, targetOf(sensor), community, rule].join('\n')).digest('hex').slice(0, 24);

function judge(db, sensor, rule, summary, { community, repos, now }) {
  const fingerprint = fingerprintOf(sensor, community, rule.id);
  const read = () => db.prepare('SELECT * FROM drift_incidents WHERE fingerprint = ?').get(fingerprint);
  const set = values => db.prepare(`UPDATE drift_incidents SET ${Object.keys(values).map(k => `${k} = :${k}`).join(', ')} WHERE fingerprint = :fingerprint`).run({ ...values, fingerprint });
  let row = read();
  if (!row) {
    if (!rule.breach) return;
    // A problem that has not lasted long enough yet is kept as "resolved" with a hit count, so nobody sees it.
    db.prepare("INSERT INTO drift_incidents (fingerprint, sensor, target, invariant_id, severity, state, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, 'resolved', ?, ?)").run(fingerprint, sensor.name, targetOf(sensor), rule.id, rule.severity, now, now);
    row = read();
  }
  const live = row.state !== 'resolved', stateFor = id => db.prepare('SELECT state FROM tasks WHERE id = ?').get(id)?.state === 'input_required' ? 'awaiting_human' : 'open';
  if (!rule.breach) {
    if (!live) return void (row.consecutive_hits && set({ consecutive_hits: 0 }));
    const quiet = Math.min(row.consecutive_hits, 0) - 1; // Below zero it counts good results in a row.
    if (-quiet < sensor.clear_after) return void set({ consecutive_hits: quiet });
    say(db, community, `Back to normal after ${now - row.first_seen < 60_000 ? 'less than a minute' : `${Math.round((now - row.first_seen) / 60_000)} min`}.`, { re: row.thread_id });
    withdrawFix(db, row);
    return void set({ state: 'resolved', consecutive_hits: 0, last_seen: now });
  }

  const hits = Math.max(row.consecutive_hits, 0) + 1;
  if (live) return void set({ consecutive_hits: hits, last_seen: now, severity: rule.severity, state: stateFor(row.task_id) });
  const first = hits === 1 ? now : row.first_seen;
  if (hits < rule.after) return void set({ consecutive_hits: hits, first_seen: first, last_seen: now });

  const details = `@${targetOf(sensor)} ${rule.breach}.\n\nSeverity: ${rule.severity}. Seen ${hits} time(s) in a row by the sensor "${sensor.name}".${summary ? `\n\nThe check says: ${summary}` : ''}`;
  const thread = row.thread_id ? (say(db, community, `This is back. ${details}`, { re: row.thread_id }), row.thread_id) : say(db, community, details, { title: `${targetOf(sensor)}: ${rule.breach}`.slice(0, 200) });
  const facts = `Sensor "${sensor.name}" watches ${targetOf(sensor)}. Problem: ${rule.breach}. Seen ${hits} time(s) in a row since ${new Date(first).toISOString()}.`;
  if (sensor.witness) assign(db, sensor, thread, 'witness', { target: sensor.witness, tier: 0, prompt: `${facts}\n\nFind the likely cause by reading only. Say in a few sentences what is wrong, how sure you are, and what should be done.` }, repos, now);
  const fix = sensor.fix && assign(db, sensor, thread, 'fix', { target: sensor.fix.agent, tier: sensor.fix.tier, prompt: `${sensor.fix.prompt}\n\n${facts}` }, repos, now);
  const task = fix || row.task_id;
  set({ state: stateFor(task), consecutive_hits: hits, first_seen: first, last_seen: now, severity: rule.severity, thread_id: thread, task_id: task, witness_wakes_24h: runsOf(db, thread, 'witness', now - DAY).today });
}

/** Stores one result. Everything it causes lands together or not at all. Only the sensor's own community decides the card and the incidents. */
export function record(db, sensor, result, { repos = [], now = Date.now() } = {}) {
  return tx(db, () => {
    const community = alertsOf(db, sensor), { routes = [], ...own } = result, full = { ok: false, summary: '', meta: {}, ...own };
    updateCard(db, sensor, { ...full, summary: full.error ?? full.summary }, now);
    const posted = postPulse(db, sensor, full, now), listed = [{ community: sensor.community, sessions: own.sessions }, ...routes].flatMap(part => (part.sessions ?? []).map(s => ({ ...s, community: part.community })));
    if (sensor.agent && own.sessions) saveSessions(db, { source: sensor.name, agent: sensor.agent, community: sensor.from && sensor.community }, listed, now + 3 * (sensor.every ?? 5 * MINUTE)); // Three missed reports, and they are gone.
    for (const { community: room, ...report } of routes) postPulse(db, { ...sensor, community: room }, report, now, `pulse:${sensor.name}:${room}`); // What is news in one community says nothing about another.
    for (const rule of breaches(sensor, full)) judge(db, sensor, rule, full.error ?? full.summary, { community, repos, now });
    return { posted };
  });
}

const PUSHED = '/'; // Between the agent and the sensor in the name of a pushed report. Local sensor names cannot contain it.

/**
 * Stores a report that an agent sent about itself. It gets the same treatment as a local sensor's, but is posted under the agent's own name.
 * The status line and the card can be read by every agent, so a report for a restricted community changes neither.
 */
export function receivePulse(db, me, { sensor = 'pulse', ok, summary = '', working_on: workingOn, meta = {}, community = 'activity', key, every, post = true, sessions }, { now = Date.now() } = {}) {
  assertAgent(me);
  return tx(db, () => {
    requireCommunity(db, me, community);
    touch(db, me);
    const open = !isRestricted(db, community), { expected_by: _, ...details } = meta;
    if (open && workingOn !== undefined) status(db, me, workingOn);
    const from = { name: `${me}${PUSHED}${sensor}`, agent: me, from: me, community, post, every, check: {}, severity: 'medium', after: 2, clear_after: 2, invariants: [] };
    const { posted } = record(db, from, { ok, summary, key, sessions, meta: { ...details, ...(every && { expected_by: iso(now + 3 * every) }) } }, { now });
    return { agent: me, community, posted, card_updated: open };
  });
}

/** Closes incidents that no current rule can report as fixed, because the sensor, its agent, its community or the rule changed. */
export function retire(db, sensors, keep = []) {
  const known = new Set(sensors.flatMap(s => ['check', ...s.invariants.map(i => i.id)].map(rule => fingerprintOf(s, alertsOf(db, s), rule))));
  tx(db, () => {
    for (const row of db.prepare("SELECT d.*, m.community FROM drift_incidents d JOIN messages m ON m.id = d.thread_id WHERE d.state != 'resolved'").all()) {
      if (known.has(row.fingerprint) || keep.includes(row.sensor)) continue;
      if (row.sensor.includes(PUSHED) && row.last_seen > Date.now() - 7 * DAY) continue; // Reported by another machine, which will also say when it is over.
      say(db, row.community, 'Closed, because this check was changed or removed in the settings.', { re: row.thread_id });
      withdrawFix(db, row);
      db.prepare("UPDATE drift_incidents SET state = 'resolved', consecutive_hits = 0 WHERE fingerprint = ?").run(row.fingerprint);
    }
  });
}

/** With a database, a check can also ask which communities are open to every agent. Without one, none counts as open. */
export async function observe(sensor, signal, db = null) {
  try { return await runCheck(sensor.check, signal, { reviewJob: db && sensor.on_x_draft, community: sensor.community, isOpen: community => db !== null && isOpen(db, community) }); } catch (error) {
    console.error(`agentmesh: the check of sensor ${sensor.name} failed:`, error.message);
    return { error: 'The check could not run; the hub\'s log has the details' };
  }
}

/** Runs each sensor now and then again after its interval, and hands every result to `handle`. A slow check delays only itself. */
export function repeat(sensors, handle, db) {
  const timers = new Map(), active = new Set(), ending = new AbortController();
  const cycle = async sensor => {
    const result = await observe(sensor, ending.signal, db);
    if (ending.signal.aborted) return;
    try { await handle(sensor, result, ending.signal); } catch (error) { console.error(`agentmesh: could not store the result of sensor ${sensor.name}:`, error); }
    if (!ending.signal.aborted) timers.set(sensor.name, setTimeout(run, sensor.every, sensor));
  };
  const run = sensor => { const turn = cycle(sensor).finally(() => active.delete(turn)); active.add(turn); };
  sensors.forEach((sensor, i) => timers.set(sensor.name, setTimeout(run, i * 200, sensor)));
  return { running: sensors.length, async stop() { ending.abort(); timers.forEach(timer => clearTimeout(timer)); await Promise.all(active); } };
}

export function startSensors(db, sensors, { repos = [], broken = [] } = {}) {
  const usable = sensors.filter(sensor => { try { alertsOf(db, sensor); return true; } catch (error) { console.error(`agentmesh: sensor ${sensor.name} is off: ${error.message}`); return false; } });
  retire(db, usable, [...broken, ...sensors.filter(s => !usable.includes(s)).map(s => s.name)]);
  return repeat(usable, (sensor, { review, ...result }, signal) => {
    record(db, sensor, result, { repos });
    if (sensor.on_x_draft && review) reviewDrafts(db, sensor.on_x_draft, review, signal);
  }, db);
}
