// Claude Code sessions, from the transcripts in ~/.claude/projects and the list of open sessions in ~/.claude/sessions. Messages are never used.
import { existsSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { isAlive } from '../../core/process.mjs';
import { ONE_DEFAULT, isTemporary, oneDefault, parseJson, path, projectName, readPart, reportSessions, repositoryOf, samePath, sessionOptions } from './shared.mjs';

const PARTS = [64, 512, 4096, 16_384].map(kb => kb * 1024);
export const claudeSchema = z.strictObject({ type: z.literal('claude_sessions'), home: path.optional(), ...sessionOptions }).refine(oneDefault, ONE_DEFAULT);

/** Where the session is now. Transcripts can be very large, so this reads from the end, and only as far back as needed. */
async function lately(file) {
  for (const length of PARTS) {
    const { data, whole } = await readPart(file, length), lines = data.toString('utf8').split('\n'), found = { folders: new Set(), branch: null, title: null, named: null };
    for (const line of (whole ? lines : lines.slice(1)).reverse()) {
      if (!/"cwd"|"(?:ai|custom)-title"/.test(line)) continue;
      const entry = parseJson(line);
      if (typeof entry?.cwd === 'string') { if (!found.folders.size) found.branch = entry.gitBranch; found.folders.add(entry.cwd); }
      if (entry?.type === 'custom-title') found.named ??= entry.customTitle;
      if (entry?.type === 'ai-title') found.title ??= entry.aiTitle;
    }
    if (found.folders.size || whole) return { ...found, title: found.named ?? found.title, folders: [...found.folders] };
  }
  return { folders: [], branch: null, title: null };
}

/** The folder the session began in, for sessions that moved on. */
async function firstFolder(file) {
  const { data, whole } = await readPart(file, PARTS[1], 'head'), lines = data.toString('utf8').split('\n');
  return (whole ? lines : lines.slice(0, -1)).filter(line => line.includes('"cwd"')).map(line => parseJson(line)?.cwd).find(folder => typeof folder === 'string');
}

/** Sessions that are open right now, by id. The key files next to them are never opened. */
async function openSessions(folder) {
  const open = new Map();
  for (const name of existsSync(folder) ? (await readdir(folder)).filter(file => /^\d+\.json$/.test(file) && isAlive(parseInt(file, 10))) : []) { // Named after the process, and left behind when that ends.
    const entry = parseJson(await readFile(join(folder, name), 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; return ''; })); // Null while Claude Code is writing it.
    if (entry?.sessionId) open.set(entry.sessionId, entry);
  }
  return open;
}

const stateOf = live => !live ? 'recent' : live.status === 'waiting' ? 'waiting' : live.status === 'busy' ? 'working' : 'open';

/** What a file says, read again only after it changed. With many sessions, most files are the same as last time. */
const known = new Map();
async function contents(file, { mtimeMs, size }) {
  const before = known.get(file);
  if (before?.mtimeMs === mtimeMs && before.size === size) return before;
  const now = { mtimeMs, size, last: await lately(file), first: await firstFolder(file) };
  if (known.size > 2000) known.clear();
  known.set(file, now);
  return now;
}

export async function claudeSessions(check, signal, context = {}) {
  const now = context.now ?? Date.now(), home = check.home ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), root = join(home, 'projects');
  if (!existsSync(root)) throw new Error('There is no Claude Code projects folder here; set "home" in the check');
  const open = await openSessions(join(home, 'sessions')), sessions = [], tried = new Set();
  for (const project of (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory())) {
    for (const name of (await readdir(join(root, project.name))).filter(file => file.endsWith('.jsonl'))) { // Subagents have folders of their own and are not counted.
      signal?.throwIfAborted();
      const file = join(root, project.name, name), id = basename(name, '.jsonl');
      try {
        const info = await stat(file), live = open.get(id);
        tried.add(id);
        if (!live && now - info.mtimeMs > check.within) continue;
        const { last, first } = await contents(file, info), folders = [...new Set([first, ...last.folders, live?.cwd].filter(Boolean).map(samePath))];
        if (!folders.length || isTemporary(folders[0])) continue; // Nothing was said yet, or a test run.
        const place = [last.folders[0], first].filter(Boolean).map(samePath), repository = place.map(repositoryOf).find(Boolean);
        sessions.push({ id, at: info.mtimeMs, state: stateOf(live), active: live?.status === 'busy' || now - info.mtimeMs <= check.active_within, place: project.name, folders: [...folders, repository?.folder].filter(Boolean),
          project: projectName(repository?.folder ?? place.at(-1)), branch: last.branch && last.branch !== 'HEAD' ? last.branch : null, title: last.title ?? live?.name });
      } catch (error) { if (signal?.aborted) throw error; console.error(`agentmesh: could not read a Claude Code session file (${error.code ?? error.message})`); }
    }
  }
  for (const [id, live] of open) { // Just opened: nothing was said yet, so there is no file.
    if (tried.has(id) || typeof live.cwd !== 'string' || isTemporary(samePath(live.cwd))) continue;
    const folder = samePath(live.cwd), repository = repositoryOf(folder);
    sessions.push({ id, at: live.startedAt ?? now, state: stateOf(live), active: live.status === 'busy', folders: [folder, repository?.folder].filter(Boolean), project: projectName(repository?.folder ?? folder), branch: repository?.branch, title: live.name });
  }
  return reportSessions('Claude Code', sessions, check, { ...context, now });
}
