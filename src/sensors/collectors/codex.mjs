// Codex sessions, from the files Codex keeps in ~/.codex/sessions. Messages are never read.
import { existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import * as zlib from 'node:zlib';
import { z } from 'zod';
import { MINUTE, ONE_DEFAULT, hasSessionStore, isTemporary, oneDefault, parseJson, path, projectName, readPart, reportSessions, repositoryOf, samePath, sessionOptions, stepOf } from './shared.mjs';

const HEAD = 1024 * 1024, TAIL = 256 * 1024;
export const codexSchema = z.strictObject({ type: z.literal('codex_sessions'), home: path.optional(), ...sessionOptions }).refine(oneDefault, ONE_DEFAULT);

/** The first line describes the session. Older files are compressed; Node can open those from 22.15 on. */
async function firstLine(file) {
  const { data } = await readPart(file, HEAD, 'head');
  if (!file.endsWith('.zst')) return data.toString('utf8').split('\n', 1)[0];
  if (!zlib.zstdDecompressSync) return null;
  return zlib.zstdDecompressSync(data, { finishFlush: zlib.constants.ZSTD_e_flush }).toString('utf8').split('\n', 1)[0];
}

const COMMAND = { read: 'Reading files', search: 'Searching the files', list_files: 'Listing files' };
/** What Codex did last. A message, a command or a result is never shown, only its kind and the heading Codex gives its own thinking. */
function stepFrom(lines) {
  for (const line of lines.toReversed()) {
    if (!line.includes('"item_completed"')) continue;
    const entry = parseJson(line), item = entry?.payload?.item, changed = Object.keys(item?.changes ?? {});
    const text = item?.type === 'McpToolCall' ? stepOf(`mcp__${item.server}__${item.tool}`) : item?.type === 'CommandExecution' ? COMMAND[item.parsed_cmd?.[0]?.type] ?? 'Running a command' : item?.type === 'FileChange' ? `Editing ${changed.length === 1 ? basename(changed[0].replaceAll('\\', '/')) : `${changed.length} files`}`
      : item?.type === 'Reasoning' ? /^\*\*(.+?)\*\*/.exec(item.summary_text?.at(-1) ?? '')?.[1] : null;
    if (text) return { text, at: entry.timestamp };
  }
  return null;
}

/** Codex marks the start and the end of each turn. True while one runs, false after it, null when neither mark is near the end. */
function inTurn(lines) {
  const type = lines.filter(line => /"type":"(?:task_started|task_complete|turn_aborted)"/.test(line)).map(line => parseJson(line)?.payload?.type).findLast(found => ['task_started', 'task_complete', 'turn_aborted'].includes(found));
  return type ? type === 'task_started' : null;
}

/** Folders the session moved to later, its latest step, and whether it is in a turn. Only whole lines count, and only the field Codex itself writes for the folder. */
async function lately(file) {
  if (file.endsWith('.zst')) return { later: [], step: null, turn: null };
  const { data, whole } = await readPart(file, TAIL), lines = data.toString('utf8').split('\n').slice(whole ? 0 : 1);
  return { step: stepFrom(lines), turn: inTurn(lines), later: [...new Set(lines.filter(line => line.includes('"cwd"')).map(line => parseJson(line)?.payload).flatMap(p => [p?.cwd, p?.thread_settings?.cwd]).filter(folder => typeof folder === 'string'))] };
}

async function titlesOf(home) {
  const file = join(home, 'session_index.jsonl');
  if (!existsSync(file)) return new Map();
  const { data } = await readPart(file, 8 * HEAD);
  return new Map(data.toString('utf8').split('\n').map(parseJson).filter(entry => entry?.id && entry.thread_name).map(entry => [entry.id, entry.thread_name]));
}

export async function codexSessions(check, signal, context = {}) {
  const now = context.now ?? Date.now(), home = check.home ?? process.env.CODEX_HOME ?? join(homedir(), '.codex'), root = join(home, 'sessions');
  if (!hasSessionStore(root, check, 'Codex sessions folder')) return reportSessions('Codex', [], check, { ...context, now });
  const titles = await titlesOf(home), sessions = new Map();
  // All day folders count: they go by the day a session began, and an old session can be continued today.
  for (const file of (await readdir(root, { recursive: true })).filter(name => /\.jsonl(\.zst)?$/.test(name))) {
    signal?.throwIfAborted();
    const full = join(root, file), info = await stat(full).catch(error => { if (error.code !== 'ENOENT') throw error; return null; }); // Null: compressed or deleted while we looked.
    if (!info || now - info.mtimeMs > check.within) continue;
    try {
      const line = await firstLine(full), about = line && parseJson(line)?.payload;
      if (typeof about?.cwd !== 'string') { console.error(`agentmesh: skipped a Codex session file without a readable first line (${info.size} bytes)`); continue; }
      const start = samePath(about.cwd), id = about.id ?? basename(file), active = now - info.mtimeMs <= check.active_within;
      if (isTemporary(start) || sessions.get(id)?.at >= info.mtimeMs) continue;
      const repository = repositoryOf(start), { later, step, turn } = await lately(full), working = turn === null ? now - info.mtimeMs < 2 * MINUTE : turn && active, folders = [start, ...[...about.runtime_workspace_roots ?? [], ...later].filter(folder => typeof folder === 'string').map(samePath), repository?.folder].filter(Boolean);
      sessions.set(id, { id, at: info.mtimeMs, active, state: working ? 'working' : active ? 'open' : 'recent', folders, project: projectName(repository?.folder ?? start), title: titles.get(id), step, checkout: repository?.folder,
        branch: about.git?.branch ?? (active ? repository?.branch : null), repository: about.git?.repository_url }); // What is checked out now says nothing about an older session.
    } catch (error) { if (signal?.aborted) throw error; console.error(`agentmesh: could not read a Codex session file (${error.code ?? error.message})`); }
  }
  return reportSessions('Codex', [...sessions.values()], check, { ...context, now });
}
