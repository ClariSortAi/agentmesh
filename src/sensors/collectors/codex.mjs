// Codex sessions, from the files Codex keeps in ~/.codex/sessions. Messages are never read.
import { existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import * as zlib from 'node:zlib';
import { z } from 'zod';
import { MINUTE, ONE_DEFAULT, isTemporary, oneDefault, parseJson, path, projectName, readPart, reportSessions, repositoryOf, samePath, sessionOptions } from './shared.mjs';

const HEAD = 1024 * 1024, TAIL = 256 * 1024;
export const codexSchema = z.strictObject({ type: z.literal('codex_sessions'), home: path.optional(), ...sessionOptions }).refine(oneDefault, ONE_DEFAULT);

/** The first line describes the session. Older files are compressed; Node can open those from 22.15 on. */
async function firstLine(file) {
  const { data } = await readPart(file, HEAD, 'head');
  if (!file.endsWith('.zst')) return data.toString('utf8').split('\n', 1)[0];
  if (!zlib.zstdDecompressSync) return null;
  return zlib.zstdDecompressSync(data, { finishFlush: zlib.constants.ZSTD_e_flush }).toString('utf8').split('\n', 1)[0];
}

/** Folders the session moved to later. Only whole lines count, and only the field Codex itself writes for the folder. */
async function laterFolders(file) {
  if (file.endsWith('.zst')) return [];
  const { data, whole } = await readPart(file, TAIL), lines = data.toString('utf8').split('\n');
  return [...new Set((whole ? lines : lines.slice(1)).filter(line => line.includes('"cwd"')).map(line => parseJson(line)?.payload).flatMap(p => [p?.cwd, p?.thread_settings?.cwd]).filter(folder => typeof folder === 'string'))];
}

async function titlesOf(home) {
  const file = join(home, 'session_index.jsonl');
  if (!existsSync(file)) return new Map();
  const { data } = await readPart(file, 8 * HEAD);
  return new Map(data.toString('utf8').split('\n').map(parseJson).filter(entry => entry?.id && entry.thread_name).map(entry => [entry.id, entry.thread_name]));
}

export async function codexSessions(check, signal, context = {}) {
  const now = context.now ?? Date.now(), home = check.home ?? process.env.CODEX_HOME ?? join(homedir(), '.codex'), root = join(home, 'sessions');
  if (!existsSync(root)) throw new Error('There is no Codex sessions folder here; set "home" in the check');
  const titles = check.summary || check.scope_rules.length ? await titlesOf(home) : new Map(), sessions = new Map();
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
      const repository = repositoryOf(start), folders = [start, ...[...about.runtime_workspace_roots ?? [], ...await laterFolders(full)].filter(folder => typeof folder === 'string').map(samePath), repository?.folder].filter(Boolean);
      sessions.set(id, { id, at: info.mtimeMs, active, state: now - info.mtimeMs < 2 * MINUTE ? 'working' : active ? 'open' : 'recent', folders, project: projectName(repository?.folder ?? start), title: titles.get(id),
        branch: about.git?.branch ?? (active ? repository?.branch : null), repository: about.git?.repository_url }); // What is checked out now says nothing about an older session.
    } catch (error) { if (signal?.aborted) throw error; console.error(`agentmesh: could not read a Codex session file (${error.code ?? error.message})`); }
  }
  return reportSessions('Codex', [...sessions.values()], check, { ...context, now });
}
