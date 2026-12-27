// Google Antigravity's conversations, from the index and the logs the app keeps in ~/.gemini/antigravity. Messages are never used.
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { MINUTE, ONE_DEFAULT, isTemporary, oneDefault, parseJson, path, projectName, readPart, reportSessions, repositoryOf, samePath, sessionOptions, stepOf } from './shared.mjs';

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

/** The latest step, the focus the agent set for itself, and whether it is waiting for an answer. */
async function lately(file) {
  const { data, whole } = await readPart(file, 512 * 1024), entries = data.toString('utf8').split('\n').slice(whole ? 0 : 1).map(parseJson).filter(Boolean), found = { step: null, goal: null, asks: false };
  for (const { tool_calls: calls = [], created_at: at } of entries.toReversed()) for (const { name, args } of Array.isArray(calls) ? calls.toReversed().filter(Boolean) : []) {
    if (name === 'update_focus') found.goal ??= { text: String(parseJson(args?.focus) ?? ''), at }; else found.step ??= { text: stepOf(String(name), args), at };
  }
  return { ...found, asks: Boolean(entries.at(-1)?.tool_calls?.some?.(call => call?.name === 'ask_question')) };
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
  const working = active && BUSY.includes(row.status) || at - indexed > 10_000 && age < 2 * MINUTE, { step, goal, asks } = log ? await lately(file) : {};
  return { id: row.id, at, active, state: asks && active ? 'waiting' : working ? 'working' : active ? 'open' : 'recent', folders: [...folders, repository?.folder].filter(Boolean),
    project: start ? projectName(repository?.folder ?? start) : 'chat without a project', title: row.title, step, goal, checkout: repository?.folder, branch: active ? repository?.branch : null };
}

export async function antigravitySessions(check, signal, context = {}) {
  const now = context.now ?? Date.now(), home = check.home ?? join(homedir(), '.gemini', 'antigravity'), index = join(home, 'conversation_summaries.db');
  if (!existsSync(index)) throw new Error('There is no Antigravity conversation index here; set "home" in the check');
  const sessions = [];
  for (const row of conversationsIn(index)) {
    signal?.throwIfAborted();
    try { const session = await sessionOf(row, home, check, now); if (session) sessions.push(session); } catch (error) { console.error(`agentmesh: could not read an Antigravity conversation (${error.code ?? error.message})`); }
  }
  return reportSessions('Antigravity', sessions, check, { ...context, now });
}
