// The checks a sensor can use. Each only reads, calls no model, and returns { ok, summary, meta }.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { open, readdir, stat, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { expand } from '../core/config.mjs';
import { commandLines, findCommand, killTree } from '../core/process.mjs';
import { launch } from '../drivers/interface.mjs';
import { antigravitySchema, antigravitySessions } from './collectors/antigravity.mjs';
import { claudeSchema, claudeSessions } from './collectors/claude-code.mjs';
import { codexSchema, codexSessions } from './collectors/codex.mjs';
import { grokBot, grokSchema } from './collectors/grok-bot.mjs';
import { hermes, hermesSchema } from './collectors/hermes.mjs';
import { HOUR, MINUTE, ago, duration, path, pattern } from './collectors/shared.mjs';

const run = promisify(execFile);
const report = z.object({ ok: z.boolean(), summary: z.string().max(4000).default(''), meta: z.record(z.string(), z.unknown()).default({}), key: z.string().max(1000).optional() });

async function commandJson({ command, cwd, timeout }, signal) {
  const [name, ...args] = command.map(expand), lines = [];
  let size = 0, halted = null;
  const { pid, ended } = await launch(findCommand(name), args, { cwd, onLine: line => { size += line.length; if (size < 1_000_000) lines.push(line); } });
  const halt = why => { halted ??= why; killTree(pid).catch(error => console.error(`agentmesh: could not stop check process ${pid}:`, error)); };
  const timer = setTimeout(halt, timeout, `The command took longer than ${timeout / 1000} seconds`), leave = () => halt('The hub is stopping');
  signal?.addEventListener('abort', leave, { once: true });
  if (signal?.aborted) leave();
  const { code, signal: killedBy, errors } = await ended;
  clearTimeout(timer);
  signal?.removeEventListener('abort', leave);
  if (halted) throw new Error(halted);
  if (code !== 0) { console.error(`agentmesh: a check command failed: ${errors.trim()}`); throw new Error(`The command stopped with ${killedBy ?? `exit code ${code}`}`); }
  let value;
  try { value = JSON.parse(lines.join('\n')); } catch (error) { console.error(`agentmesh: a check command printed something other than JSON: ${error.message}`); throw new Error('The command did not print one JSON value'); }
  const parsed = report.safeParse(value);
  if (!parsed.success) throw new Error(`The command's JSON needs "ok" (true or false), and optionally "summary", "meta" and "key": ${parsed.error.issues[0].path.join('.')} ${parsed.error.issues[0].message}`);
  return parsed.data;
}

async function http({ url, status, contains, timeout }, signal) {
  const begun = Date.now();
  let response;
  try { response = await fetch(url, { signal: AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]) }); } catch (error) { return { ok: false, summary: `No answer (${error.cause?.code ?? error.name})`, meta: { status: 0 } }; }
  const text = contains ? await response.text() : (await response.body?.cancel(), ''), ms = Date.now() - begun, found = !contains || text.includes(contains);
  return { ok: response.status === status && found, summary: `Answered ${response.status}${found ? '' : ', without the expected text'}`, meta: { status: response.status, ms } };
}

async function disk({ path: folder, min_free_gb }) {
  const { bavail, blocks, bsize } = await statfs(folder), free = Math.round(bavail * bsize / 1e8) / 10, total = Math.round(blocks * bsize / 1e8) / 10;
  return { ok: free >= min_free_gb, summary: `${free} GB free of ${total} GB`, meta: { free_gb: free, total_gb: total }, key: 'disk' };
}

async function fileFreshness({ path: target, match, max_age }) {
  if (!existsSync(target)) return { ok: false, summary: 'Nothing there yet', meta: {} };
  const wanted = match && new RegExp(match);
  let newest = await stat(target);
  if (newest.isDirectory()) {
    const names = (await readdir(target, { withFileTypes: true })).filter(f => f.isFile() && (!wanted || wanted.test(f.name)));
    const found = await Promise.all(names.map(f => stat(join(target, f.name)).catch(error => { if (error.code !== 'ENOENT') throw error; return null; }))); // Null: deleted while we looked.
    newest = found.filter(Boolean).sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
    if (!newest) return { ok: false, summary: 'No matching file', meta: { files: 0 } };
  }
  const age = Date.now() - newest.mtimeMs;
  return { ok: age <= max_age, summary: `Last updated ${ago(age)} ago`, meta: { age_minutes: Math.round(age / MINUTE), updated_at: newest.mtime.toISOString() }, key: newest.mtime.toISOString() };
}

/** Reports counts only, because a log line can contain anything. */
async function logPattern({ path: file, bad, good, tail_kb }) {
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat(), length = Math.min(size, tail_kb * 1024), { buffer } = await handle.read(Buffer.alloc(length), 0, length, size - length);
    const lines = buffer.toString('utf8').split(/\r?\n/), failing = new RegExp(bad), working = good && new RegExp(good);
    const failures = lines.filter(line => failing.test(line)).length, ok = lines.findLastIndex(line => failing.test(line)) <= (working ? lines.findLastIndex(line => working.test(line)) : -1); // Without "good", any failure in view counts until it scrolls away.
    return { ok, summary: ok ? (failures ? 'Recovered after an earlier failure' : 'No failures in the log') : `${failures} failure line(s) in the log`, meta: { failures }, key: 'log' };
  } finally { await handle.close(); }
}

async function processCheck({ match, min }) {
  const count = (await commandLines()).filter(line => line.includes(match)).length;
  return { ok: count >= min, summary: count >= min ? `Running (${count})` : count ? `Only ${count} of ${min} running` : 'Not running', meta: { count }, key: 'process' };
}

async function gitAge({ path: folder, max_age }) {
  const { stdout } = await run('git', ['-C', folder, 'log', '-1', '--format=%ct'], { windowsHide: true, timeout: 20_000 }), at = Number(stdout.trim()) * 1000, age = Date.now() - at;
  return { ok: age <= max_age, summary: `Last commit ${ago(age)} ago`, meta: { age_hours: Math.round(age / HOUR * 10) / 10 }, key: String(at) };
}

const timeout = duration.prefault('30s');
export const checkSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('command_json'), command: z.array(z.string().min(1)).min(1), cwd: path.optional(), timeout }),
  z.strictObject({ type: z.literal('http'), url: z.url({ protocol: /^https?$/ }), status: z.number().int().default(200), contains: z.string().optional(), timeout }),
  z.strictObject({ type: z.literal('disk'), path, min_free_gb: z.number().min(0) }),
  z.strictObject({ type: z.literal('file_freshness'), path, match: pattern.optional(), max_age: duration }),
  z.strictObject({ type: z.literal('log_pattern'), path, bad: pattern, good: pattern.optional(), tail_kb: z.number().int().min(1).max(4096).default(256) }),
  z.strictObject({ type: z.literal('process'), match: z.string().min(2), min: z.number().int().min(1).default(1) }),
  z.strictObject({ type: z.literal('git_age'), path, max_age: duration }),
  codexSchema, claudeSchema, antigravitySchema, hermesSchema, grokSchema,
]);
const checks = { command_json: commandJson, http, disk, file_freshness: fileFreshness, log_pattern: logPattern, process: processCheck, git_age: gitAge,
  codex_sessions: codexSessions, claude_sessions: claudeSessions, antigravity: antigravitySessions, hermes, grok_bot: grokBot };

/**
 * `key` in a result says what counts as news: a pulse is posted when it, or ok, changes. `routes` holds reports for other communities.
 * context: { community }, the sensor's own community.
 */
export const runCheck = (check, signal, context) => checks[check.type](check, signal, context);
