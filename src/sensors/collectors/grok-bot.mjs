// Grok Bot: the desktop app's local daemon, its transcript cache, the scheduled work that is linked to it, and its synced folder.
import { existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { draftScan } from '../draft-review.mjs';
import { describeRun, failuresIn, hermesHome, hermesJobs } from './hermes.mjs';
import { DAY, HOUR, ago, digest, duration, hoursSince, iso, parseJson, path, pattern, patterns, plural, readPart, redactor } from './shared.mjs';

const MAX_CACHE = 20 * 1024 * 1024, RETRIES = 5;
const output = z.strictObject({ name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, 'use 1-32 lowercase letters, digits, hyphens or underscores'), hermes_job: z.string().min(1).optional(), path: path.optional(), match: pattern.optional(), max_age: duration.optional() })
  .refine(o => Boolean(o.hermes_job) !== Boolean(o.path), 'needs either "hermes_job" or "path"');
export const grokSchema = z.strictObject({ type: z.literal('grok_bot'), log: path.optional(), log_max_age: duration.prefault('1d'), transcripts: z.union([path, z.literal(false)]).optional(),
  folder: path.optional(), hermes_home: path.optional(), outputs: z.array(output).max(20).refine(list => new Set(list.map(o => o.name)).size === list.length, 'each needs its own name').default([]),
  fail_patterns: patterns, redact_patterns: patterns, summary: z.boolean().default(false) });

const appData = () => process.platform === 'win32' ? process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming') : process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support') : process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config');

/** The daemon also writes to its log while it cannot connect, so a fresh log alone does not mean that it works. */
async function daemon(file, maxAge, now) {
  const { mtimeMs } = await stat(file), { data } = await readPart(file, 64 * 1024), last = data.toString('utf8').match(/\b(?:connected after \d+|dialing \(attempt \d+\))/g)?.at(-1) ?? '';
  const attempt = Number(/attempt (\d+)/.exec(last)?.[1] ?? 0), state = last.startsWith('connected') ? 'connected' : attempt >= RETRIES ? 'not connected' : attempt ? 'connecting' : 'unknown', age = now - mtimeMs;
  return { state, meta: { daemon: state, daemon_log_hours: hoursSince(mtimeMs, now) }, summary: `Daemon ${state === 'unknown' ? 'log written' : `${state}, log written`} ${ago(age)} ago`,
    problem: age > maxAge ? `the daemon has been quiet for ${ago(age)}` : state === 'not connected' ? 'the daemon cannot connect' : null };
}

/** Counts and times only. File names in the cache contain an account id, so they are never reported. */
async function transcripts(folder, now, clean, withText, scan) {
  let newest = null, today = 0, last = '', on = 0, known = 0;
  for (const name of (await readdir(folder, { recursive: true })).filter(file => file.endsWith('.blob'))) {
    const file = join(folder, name), info = await stat(file);
    if (info.size > MAX_CACHE || info.size < 100) continue;
    const { value } = parseJson((await readPart(file, MAX_CACHE)).data.toString('utf8')) ?? {};
    scan?.read(name, value);
    for (const { timestampMs: at } of Array.isArray(value?.entries) ? value.entries : []) if (Number.isFinite(at)) { newest = Math.max(newest ?? 0, at); if (now - at <= DAY) today++; }
    for (const row of Array.isArray(value?.rows) ? value.rows : []) if (row?.lastEntry?.text) last = row.lastEntry.text;
    for (const { automations = [] } of Array.isArray(value?.agents) ? value.agents : []) { known += automations.length; on += automations.filter(a => a.isEnabled).length; }
  }
  return { newest, meta: { messages_24h: today, ...(newest && { hours_since_message: hoursSince(newest, now), last_message: iso(newest) }), ...(known && { automations_on: on, automations: known }), ...(withText && last && { latest: clean(last, 200) }) },
    summary: newest ? `${plural(today, 'message')} in the last 24 h, latest ${ago(now - newest)} ago` : 'no messages in the cache' };
}

/** One piece of linked work: a Hermes job, or the newest file in a folder. */
async function linked({ name, hermes_job: id, path: target, match, max_age: maxAge }, jobs, check, clean, now) {
  let at = null, doing, status = 'nothing yet', answer = '', key = '', problems = [];
  if (id) {
    const job = jobs.find(j => j.id === id || j.name === id);
    if (!job) return { name, meta: { status: 'not found' }, summary: `${name}: not found`, key: 'none', problems: [`${name} was not found in Hermes`] };
    ({ answer, problems } = job);
    if (job.on && Number.isFinite(job.run?.at)) at = job.run.at;
    key = `${job.run?.id} ${job.run?.status} ${job.run?.current?.status}`;
    status = job.on ? describeRun(job.run, now) : 'switched off';
    if (at !== null) doing = `Hermes ${name} (${job.run.status})`;
    if (!job.on) maxAge = undefined;
  } else if (existsSync(target)) {
    const wanted = match && new RegExp(match, 'i'), info = await stat(target), files = info.isDirectory() ? (await readdir(target, { withFileTypes: true })).filter(f => f.isFile() && (!wanted || wanted.test(f.name))).map(f => join(target, f.name)) : [target];
    const newest = (await Promise.all(files.map(async file => ({ file, at: (await stat(file)).mtimeMs })))).sort((a, b) => b.at - a.at)[0];
    if (newest) {
      const text = (await readPart(newest.file, 1024 * 1024)).data.toString('utf8').replaceAll('\r\n', '\n'), mark = text.lastIndexOf('\n## Response\n');
      answer = mark < 0 ? text : text.slice(mark + 13); at = newest.at; key = String(at); status = `updated ${ago(now - at)} ago`; problems = failuresIn(answer, check.fail_patterns);
    }
  }
  const late = maxAge && (at === null || now - at > maxAge) ? [`is late (expected every ${ago(maxAge)})`] : [];
  return { name, key, doing: doing ?? `Last update from ${name}`, summary: `${name}: ${status}`, problems: [...problems, ...late].map(problem => `${name} ${problem}`),
    meta: { status, ...(at !== null && { hours_ago: hoursSince(at, now), at: iso(at) }), ...(check.summary && answer && { answer: clean(answer, 500) }) } };
}

/** The synced folder that src/edges/folder-drop.mjs serves: what went in, what was refused and what waits to be read. */
async function exchange(folder, now) {
  const list = async name => existsSync(join(folder, name)) ? (await readdir(join(folder, name))).filter(file => !file.startsWith('.') && !/\.(?:tmp|reason\.txt)$/i.test(file)) : [];
  const recent = files => files.filter(file => file.slice(0, 24) > iso(now - DAY).replace(/[:.]/g, '-')).length, [waiting, taken, refused, out] = await Promise.all(['in', 'done', 'failed', 'out'].map(list));
  const meta = { waiting: waiting.length, taken_in_24h: recent(taken), refused_24h: recent(refused), sent_out: out.length };
  return { meta, summary: `Synced folder: ${meta.taken_in_24h} taken in and ${meta.refused_24h} refused in the last 24 h, ${meta.waiting} waiting`, key: `${taken.length} ${refused.length} ${out.length}`, problem: meta.refused_24h ? `${plural(meta.refused_24h, 'file')} in the synced folder ${meta.refused_24h === 1 ? 'was' : 'were'} refused` : null };
}

export async function grokBot(check, signal, { now = Date.now(), reviewJob } = {}) {
  const log = check.log ?? join(homedir(), '.grokbot', 'local-exec-daemon.log'), cache = check.transcripts ?? join(appData(), 'Grok Bot', 'sand-client-persistence'), clean = redactor(check.redact_patterns), parts = [], meta = {}, problems = [], keys = [];
  const add = (part, name) => { parts.push(part.summary); problems.push(...part.problems ?? [part.problem].filter(Boolean)); if (name) meta[name] = part.meta; else Object.assign(meta, part.meta); };
  if (existsSync(log)) { const part = await daemon(log, check.log_max_age, now); add(part); keys.push(part.state === 'not connected'); } else if (check.log) problems.push('the daemon log is missing');
  signal?.throwIfAborted();
  const jobs = check.outputs.some(o => o.hermes_job) ? await hermesJobs(hermesHome(check.hermes_home), check.fail_patterns) : [];
  const scan = reviewJob && draftScan(now);
  const job = reviewJob && jobs.find(j => !j.profile && j.id === reviewJob);
  let latestAnswer;
  for (const wanted of check.outputs) {
    const part = await linked(wanted, jobs, check, clean, now);
    parts.push(part.summary); problems.push(...part.problems); keys.push(part.key);
    (meta.outputs ??= {})[wanted.name] = part.meta;
    if (!part.meta.at) continue;
    if (!meta.now || part.meta.at > meta.now.at) meta.now = { state: 'seen', doing: part.doing, at: part.meta.at };
    if (part.meta.answer && (!latestAnswer || part.meta.at > latestAnswer.meta.at)) latestAnswer = part;
  }
  // Neither a completed check nor a new message proves Grok Bot is working.
  if (cache && existsSync(cache)) {
    const part = await transcripts(cache, now, clean, check.summary, scan);
    add(part); keys.push(part.newest && Math.floor(part.newest / HOUR));
    if (part.newest && (!meta.now || part.meta.last_message > meta.now.at)) meta.now = { state: 'seen', doing: 'Last message', at: part.meta.last_message };
  } else if (check.transcripts) problems.push('the transcript cache is missing');
  if (check.folder) { const part = await exchange(check.folder, now); add(part, 'folder'); keys.push(part.key); }
  if (!parts.length && !problems.length) throw new Error('Nothing of Grok Bot was found here; set "log", "transcripts", "outputs" or "folder" in the check');
  const cards = scan?.current();
  if (scan && !cards) problems.push('Grok Bot owner cache unavailable for draft review');
  if (scan && !job) problems.push('the linked draft review job is missing from the main Hermes profile');
  const review = job && cards && { cards, enabled: job.on, busy: Boolean(job.run?.current || (job.on && !job.scheduled)) };
  return { ...(review && { review }), ok: !problems.length, summary: [problems.length && `Problems: ${problems.join('; ')}`, ...parts, latestAnswer && `Latest answer from ${latestAnswer.name}: ${clean(latestAnswer.meta.answer, 240)}`].filter(Boolean).join('. '), meta,
    key: digest([...keys, ...problems.map(problem => problem.replace(/[\d.]+ (?:min|h|days)$/, ''))].join('\n')) };
}
