// Google Antigravity's conversations, from the index and the logs the app keeps in ~/.gemini/antigravity. Messages are never used.
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { MINUTE, ONE_DEFAULT, hasSessionStore, isTemporary, oneDefault, parseJson, path, projectName, readPart, reportSessions, repositoryOf, samePath, sessionOptions, stepOf } from './shared.mjs';
import { DatabaseSync } from '../../core/sqlite.mjs';

const BUSY = ['RUNNING', 'BUSY', 'CANCELING'].map(state => `CASCADE_RUN_STATUS_${state}`);
export const antigravitySchema = z.strictObject({ type: z.literal('antigravity'), home: path.optional(), ...sessionOptions }).refine(oneDefault, ONE_DEFAULT);

/** Conversations a person started. The ones an agent started for itself belong to those. */
function conversationsIn(file) {
  const db = new DatabaseSync(file, { readOnly: true, timeout: 2000 });
  try {
    return db.prepare(`SELECT conversation_id AS id, title, last_modified_time AS changed, workspace_uris AS folders, status FROM conversation_summaries
      WHERE killed = 0 AND nesting_depth = 0 AND parent_conversation_id = ''`).all();
  } finally { db.close(); }
}

const NOTE = ['update_focus', 'update_steps', 'enter_plan_mode', 'exit_plan_mode']; // How it organizes itself. None of these is a step a person would recognize.
const GRACE = 45_000; // A command that needs no approval answers within its own limit, give or take a few seconds.

/** What it is after, in its own words: the focus it set, or the item it has under way in its list. Empty when everything on the list is done. */
function goalOf(name, args) {
  if (name === 'update_focus') return String(parseJson(args?.focus) ?? '');
  const steps = parseJson(args?.steps);
  return String((Array.isArray(steps) ? steps : []).find(step => step?.status === 'in_progress')?.title ?? '');
}

/** A command that may leave the sandbox needs a person's approval. The log does not record that, but the command then stays without a result for longer than it may run. */
function needsApproval(entry, now) {
  const call = entry?.tool_calls?.findLast?.(c => c?.name === 'run_command' && String(parseJson(c.args?.BypassSandbox) ?? c.args?.BypassSandbox) === 'true');
  return Boolean(call) && now - Date.parse(entry.created_at) > GRACE + (Number(parseJson(call.args.WaitMsBeforeAsync)) || 0);
}

/** The latest step, what the agent is after, and whether it is waiting for a person. */
async function lately(file, now) {
  const { data, whole } = await readPart(file, 512 * 1024), entries = data.toString('utf8').split('\n').slice(whole ? 0 : 1).map(parseJson).filter(Boolean), found = {}, last = entries.at(-1);
  for (const { tool_calls: calls = [], created_at: at } of entries.toReversed()) for (const { name, args } of Array.isArray(calls) ? calls.toReversed().filter(Boolean) : []) {
    if (['update_focus', 'update_steps'].includes(name)) found.goal ??= { text: goalOf(name, args), at }; else if (!NOTE.includes(name)) found.step ??= { text: stepOf(String(name), args), at };
  }
  if (needsApproval(last, now)) return { ...found, step: { text: 'Probably waiting for you to allow a command', at: last.created_at }, waits: true };
  return { ...found, waits: Boolean(last?.tool_calls?.some?.(call => call?.name === 'ask_question')) };
}

async function sessionOf(row, home, check, now) {
  const indexed = Date.parse(row.changed); // Year 1 for a conversation that never began.
  if (!Number.isFinite(indexed) || !/^[\w-]+$/.test(row.id)) return null;
  const file = join(home, 'brain', row.id, '.system_generated', 'logs', 'transcript.jsonl'), log = await stat(file).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
  const at = Math.max(indexed, log?.mtimeMs ?? 0), age = now - at, active = age <= check.active_within;
  if (age > check.within) return null;
  const listed = row.folders ? parseJson(row.folders) : [];
  if (!Array.isArray(listed) || listed.some(folder => typeof folder !== 'string')) throw new Error('its folders are not readable, so nobody can say who may see it');
  const folders = listed.map(samePath), start = folders[0];
  if (start && isTemporary(start)) return null;
  const repository = start ? repositoryOf(start) : null;
  // A log that is ahead of the index is being written right now. A busy state that nothing has touched for long was left behind by a crash.
  const working = active && BUSY.includes(row.status) || at - indexed > 10_000 && age < 2 * MINUTE, { step, goal, waits } = log ? await lately(file, now) : {};
  return { id: row.id, at, active, state: waits && active ? 'waiting' : working ? 'working' : active ? 'open' : 'recent', folders: [...folders, repository?.folder].filter(Boolean),
    project: start ? projectName(repository?.folder ?? start) : 'chat without a project', title: row.title, step, goal, checkout: repository?.folder, branch: active ? repository?.branch : null };
}

export async function antigravitySessions(check, signal, context = {}) {
  const now = context.now ?? Date.now(), home = check.home ?? join(homedir(), '.gemini', 'antigravity'), index = join(home, 'conversation_summaries.db');
  if (!hasSessionStore(index, check, 'Antigravity conversation index')) return reportSessions('Antigravity', [], check, { ...context, now });
  const sessions = [];
  for (const row of conversationsIn(index)) {
    signal?.throwIfAborted();
    try { const session = await sessionOf(row, home, check, now); if (session) sessions.push(session); } catch (error) { console.error(`agentmesh: could not read an Antigravity conversation (${error.code ?? error.message})`); }
  }
  return reportSessions('Antigravity', sessions, check, { ...context, now });
}
