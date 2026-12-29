// Hermes Agent (Nous Research): its gateway, its scheduled jobs and their latest answers. Everything is opened for reading only.
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { ago, digest, duration, hoursSince, iso, path, patterns, plural, readPart, redactor } from './shared.mjs';
import { DatabaseSync } from '../../core/sqlite.mjs';

const ANSWER = '\n## Response\n', MAX_OUTPUT = 1024 * 1024;
const GATEWAY_FINE = ['running', 'starting', 'draining'], RUN_FAILED = ['failed', 'missed', 'unknown'];
const LAST_STATUS = { ok: 'completed', error: 'failed', delivery_failed: 'failed' }; // What jobs.json calls the results in executions.db.
export const hermesSchema = z.strictObject({ type: z.literal('hermes'), home: path.optional(), stale_after: duration.prefault('15m'),
  fail_patterns: patterns, redact_patterns: patterns, ignore_jobs: z.array(z.string().min(1)).default([]), summary: z.boolean().default(false), limit: z.number().int().min(1).max(50).default(12) });

export const hermesHome = home => home ?? process.env.HERMES_HOME ?? (process.platform === 'win32' && process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'hermes') : join(homedir(), '.hermes'));

/** The answer in a job's newest output file. The prompt above it often quotes the words a failure would use, so it is never searched. */
export async function latestAnswer(folder) {
  const file = existsSync(folder) && (await readdir(folder)).filter(name => name.endsWith('.md')).sort().at(-1); // Names begin with the date and time.
  if (!file) return '';
  const { data } = await readPart(join(folder, file), MAX_OUTPUT), text = data.toString('utf8').replaceAll('\r\n', '\n'), at = text.lastIndexOf(ANSWER);
  return at < 0 ? '' : text.slice(at + ANSWER.length).trim();
}

export function failuresIn(answer, failPatterns) {
  const own = failPatterns.filter(text => new RegExp(text, 'i').test(answer));
  return [/\[CRON_FAILURE\]/.test(answer) && 'reported a failure', own.length && `matched ${plural(own.length, 'failure pattern')}`].filter(Boolean); // The words that matched stay out of the report.
}

/** Runs and open incidents from one cron folder. A run in progress does not hide how the run before it ended. */
function readRuns(cron) {
  const file = join(cron, 'executions.db'), none = { last: () => null, incidents: () => [] };
  if (!existsSync(file)) return { ...none, close() {} };
  const db = new DatabaseSync(file, { readOnly: true, timeout: 2000 }), has = table => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  const when = 'COALESCE(finished_at, started_at, claimed_at)';
  return {
    last: has('executions') ? id => {
      const newest = db.prepare(`SELECT id, status, ${when} AS at FROM executions WHERE job_id = ? AND status NOT IN ('claimed', 'running') ORDER BY claimed_at DESC, rowid DESC LIMIT 1`).get(id);
      const current = db.prepare("SELECT 1 FROM executions WHERE job_id = ? AND status IN ('claimed', 'running') ORDER BY claimed_at DESC LIMIT 1").get(id);
      return newest || current ? { id: newest?.id ?? 'first', status: newest?.status ?? null, at: newest ? Date.parse(newest.at) : null, running: Boolean(current) } : null;
    } : none.last,
    incidents: has('cron_incidents') ? () => db.prepare('SELECT job_id FROM cron_incidents WHERE closed_at IS NULL').all().map(row => row.job_id) : none.incidents,
    close: () => db.close(),
  };
}

/** Every job of the main home and of each profile, with how its last run ended. */
export async function hermesJobs(home, failPatterns = []) {
  const profiles = join(home, 'profiles'), homes = [home, ...existsSync(profiles) ? (await readdir(profiles, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => join(profiles, entry.name)) : []], found = [];
  for (const root of homes) {
    const cron = join(root, 'cron'), list = join(cron, 'jobs.json');
    if (!existsSync(list)) continue;
    const { jobs = [] } = JSON.parse((await readFile(list, 'utf8')).replace(/^\uFEFF/, '')), runs = readRuns(cron);
    try {
      const incidents = runs.incidents();
      for (const job of jobs) {
        const id = String(job.id), on = job.enabled !== false, known = runs.last(id);
        const run = known ?? (job.last_status ? { id: job.last_run_at, status: LAST_STATUS[job.last_status] ?? String(job.last_status), at: job.last_run_at ? Date.parse(job.last_run_at) : null, running: false } : null);
        const answer = /^[\w-]+$/.test(id) ? await latestAnswer(join(cron, 'output', id)) : '';
        const problems = on ? [RUN_FAILED.includes(run?.status) && run.status, ...failuresIn(answer, failPatterns), incidents.includes(id) && 'has an open incident'].filter(Boolean) : []; // Switched off on purpose, so an old result is not a problem.
        found.push({ id, name: String(job.name || id), profile: root === home ? null : basename(root), on, offSince: on ? null : Date.parse(job.paused_at), run, answer, problems });
      }
    } finally { runs.close(); }
  }
  return found;
}

export const describeRun = (run, now) => !run ? 'never ran' : [run.running && 'running now', run.status && `${run.running ? 'before that ' : ''}${run.status}${Number.isFinite(run.at) ? ` ${ago(now - run.at)} ago` : ''}`].filter(Boolean).join(', ');

export async function hermes(check, signal, { now = Date.now() } = {}) {
  const home = hermesHome(check.home), state = join(home, 'gateway_state.json');
  if (!existsSync(home)) throw new Error('There is no Hermes folder here; set "home" in the check');
  const clean = redactor(check.redact_patterns), problems = [], gateway = existsSync(state) ? JSON.parse((await readFile(state, 'utf8')).replace(/^\uFEFF/, '')) : null;
  const status = gateway ? clean(gateway.gateway_state ?? 'unknown', 40) : 'not started yet', quiet = gateway?.updated_at ? now - Date.parse(gateway.updated_at) : null;
  if (gateway && !GATEWAY_FINE.includes(gateway.gateway_state)) problems.push(`the gateway is ${status}`);
  else if (quiet > check.stale_after) problems.push(`the gateway has not reported for ${ago(quiet)}`);
  signal?.throwIfAborted();

  const jobs = (await hermesJobs(home, check.fail_patterns)).filter(job => !check.ignore_jobs.some(ignored => [job.id, job.name].includes(ignored))), names = new Map();
  for (const job of jobs) { // Two jobs can share a name, and must not hide each other.
    const name = clean(`${job.profile ? `${job.profile}/` : ''}${job.name}`, 60);
    job.shown = names.has(name) ? `${name} (${job.id.slice(0, 6)})` : name;
    names.set(name, job);
    problems.push(...job.problems.map(problem => `${job.shown} ${problem}`));
  }
  const on = jobs.filter(job => job.on), off = jobs.filter(job => !job.on), shown = [...on.filter(job => job.problems.length), ...on.filter(job => !job.problems.length), ...off].slice(0, check.limit);
  const list = (all, text) => { const some = all.filter(job => shown.includes(job)); return `${some.length ? `: ${some.map(text).join('; ')}` : ''}${all.length > some.length ? `${some.length ? '; and' : ':'} ${all.length - some.length} more` : ''}`; };
  const running = on.find(job => job.run?.running), last = jobs.filter(job => Number.isFinite(job.run?.at)).sort((a, b) => b.run.at - a.run.at)[0];
  return {
    ok: !problems.length,
    summary: [`Gateway ${status}`, problems.length && `Problems: ${problems.slice(0, 8).join('; ')}${problems.length > 8 ? `; and ${problems.length - 8} more` : ''}`,
      jobs.length ? `${plural(on.length, 'job')} on${list(on, job => `${job.shown} ${describeRun(job.run, now)}`)}${off.length ? `. ${off.length} switched off${list(off, job => `${job.shown}${Number.isFinite(job.offSince) ? ` ${ago(now - job.offSince)} ago` : ''}`)}` : ''}` : 'No scheduled jobs'].filter(Boolean).join('. '),
    meta: { ...(running ? { now: { state: 'working', doing: `Running ${running.shown}`, at: iso(now) } } : last && { now: { state: 'idle', doing: `Last ran ${last.shown} (${last.run.status})`, at: iso(last.run.at) } }), gateway: status, ...(quiet !== null && { gateway_minutes: Math.round(quiet / 60_000) }), jobs_on: on.length, jobs_off: off.length, jobs_with_problems: on.filter(job => job.problems.length).length,
      jobs: Object.fromEntries(shown.map(job => [job.shown, { on: job.on, ...(Number.isFinite(job.offSince) && { off_since: iso(job.offSince) }), last_run: job.run?.status ?? null, at: Number.isFinite(job.run?.at) ? iso(job.run.at) : null, ...(Number.isFinite(job.run?.at) && { hours_ago: hoursSince(job.run.at, now) }), ...(job.problems.length && { problems: job.problems }), ...(check.summary && job.on && job.answer && { answer: clean(job.answer, 300) }) }])) },
    key: digest([status, ...jobs.map(job => `${job.id} ${job.on} ${job.run?.id} ${job.run?.status}`), ...problems.map(problem => problem.replace(/for [\d.]+ \w+$/, ''))].join('\n')),
  };
}
