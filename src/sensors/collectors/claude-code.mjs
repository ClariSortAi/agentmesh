// Claude Code sessions, from the transcripts in ~/.claude/projects and the list of open sessions in ~/.claude/sessions. Messages are never used,
// except the latest requests when "goals" is on.
import { existsSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { isAlive } from '../../core/process.mjs';
import { goalOf } from '../goals.mjs';
import { ONE_DEFAULT, hasSessionStore, isTemporary, oneDefault, parseJson, path, projectName, readPart, reportSessions, repositoryOf, samePath, sessionOptions, stepOf } from './shared.mjs';

const PARTS = [64, 512, 4096, 16_384].map(kb => kb * 1024);
export const claudeSchema = z.strictObject({ type: z.literal('claude_sessions'), home: path.optional(), ...sessionOptions,
  goals: z.boolean().default(false), goal_model: z.string().regex(/^[\w.:/[\]-]+$/).default('haiku'), goal_command: z.array(z.string().min(1)).min(1).optional() }).refine(oneDefault, ONE_DEFAULT);

/** Where the session is now. Transcripts can be very large, so this reads from the end, and only as far back as needed. */
async function lately(file, goals) {
  for (const length of PARTS) {
    const { data, whole } = await readPart(file, length), lines = data.toString('utf8').split('\n'), found = { folders: new Set(), branch: null, title: null, named: null, requests: [], steps: [] }, calls = new Set();
    let later; // The time of the nearest later line, for lines without one.
    for (const line of (whole ? lines : lines.slice(1)).reverse()) {
      later = /"timestamp":"([^"]+)"/.exec(line)?.[1] ?? later;
      if (!/"cwd"|"(?:ai|custom)-title"|"last-prompt"|"tool_use"/.test(line)) continue;
      const entry = parseJson(line);
      if (typeof entry?.cwd === 'string') { if (!found.folders.size) found.branch = entry.gitBranch; found.folders.add(entry.cwd); }
      if (entry?.type === 'custom-title') found.named ??= entry.customTitle;
      if (entry?.type === 'ai-title') found.title ??= entry.aiTitle;
      if (goals && entry?.type === 'last-prompt' && typeof entry.lastPrompt === 'string' && found.requests.length < 4 && !found.requests.includes(entry.lastPrompt)) found.requests.push(entry.lastPrompt);
      // A step is in the reply itself, in the next request, or in both.
      if (entry?.message?.role === 'assistant' && Array.isArray(entry.message.content)) for (const call of entry.message.content.toReversed()) {
        if (call.type !== 'tool_use' || calls.has(call.id) || found.steps.length > 7) continue;
        calls.add(call.id); found.steps.push({ text: stepOf(String(call.name), call.input), at: entry.timestamp ?? later });
      }
    }
    const enough = found.steps.length && (found.named ?? found.title) && (!goals || found.requests.length > 3);
    if (whole || found.folders.size && (enough || length > PARTS[1])) return { ...found, title: found.named ?? found.title, names: [found.named, found.title].filter(Boolean), sure: whole || Boolean(found.named), folders: [...found.folders] };
  }
  return { folders: [], branch: null, title: null, names: [], sure: false, requests: [], steps: [] };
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
async function contents(file, { mtimeMs, size }, goals) {
  const before = known.get(file);
  if (before?.mtimeMs === mtimeMs && before.size === size && before.goals === goals) return before;
  const now = { mtimeMs, size, goals, last: await lately(file, goals), first: await firstFolder(file) };
  if (known.size > 2000) known.clear();
  known.set(file, now);
  return now;
}

export async function claudeSessions(check, signal, context = {}) {
  const now = context.now ?? Date.now(), home = check.home ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), root = join(home, 'projects');
  if (!hasSessionStore(root, check, 'Claude Code projects folder')) return reportSessions('Claude Code', [], check, { ...context, now });
  const open = await openSessions(join(home, 'sessions')), sessions = [], tried = new Set();
  for (const project of (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory())) {
    for (const name of (await readdir(join(root, project.name))).filter(file => file.endsWith('.jsonl'))) { // Subagents have folders of their own and are not counted.
      signal?.throwIfAborted();
      const file = join(root, project.name, name), id = basename(name, '.jsonl');
      try {
        const info = await stat(file), live = open.get(id);
        tried.add(id);
        if (!live && now - info.mtimeMs > check.within) continue;
        const { last, first } = await contents(file, info, check.goals), folders = [...new Set([first, ...last.folders, live?.cwd].filter(Boolean).map(samePath))];
        if (!folders.length || isTemporary(folders[0])) continue; // Nothing was said yet, or a test run.
        const place = [last.folders[0], first].filter(Boolean).map(samePath), repository = place.map(repositoryOf).find(Boolean);
        // A goal needs the name the user gave the session, because that can mark it as private. The record of an open session has it.
        sessions.push({ id, at: info.mtimeMs, state: stateOf(live), active: live?.status === 'busy' || now - info.mtimeMs <= check.active_within, place: project.name, folders: [...folders, repository?.folder].filter(Boolean),
          project: projectName(repository?.folder ?? place.at(-1)), branch: last.branch && last.branch !== 'HEAD' ? last.branch : null, title: last.title ?? live?.name, names: [...last.names, live?.name], checkout: repository?.folder, step: last.steps[0],
          ...(last.requests.length && { goal: (clean, isPrivate) => (last.sure || last.title && live?.name) && ![...last.names, live?.name, ...last.requests, ...last.steps.map(step => step.text)].some(text => text && isPrivate(text)) && goalOf(id, { topic: clean(last.title, 160), requests: last.requests.map(request => clean(request, 500)), steps: last.steps.map(step => clean(step.text, 140)), live: live?.status === 'busy' }, { model: check.goal_model, command: check.goal_command }) }) });
      } catch (error) { if (signal?.aborted) throw error; console.error(`agentmesh: could not read a Claude Code session file (${error.code ?? error.message})`); }
    }
  }
  for (const [id, live] of open) { // Just opened: nothing was said yet, so there is no file.
    if (tried.has(id) || typeof live.cwd !== 'string' || isTemporary(samePath(live.cwd))) continue;
    const folder = samePath(live.cwd), repository = repositoryOf(folder);
    sessions.push({ id, at: live.startedAt ?? now, state: stateOf(live), active: live.status === 'busy', folders: [folder, repository?.folder].filter(Boolean), project: projectName(repository?.folder ?? folder), branch: repository?.branch, checkout: repository?.folder, title: live.name });
  }
  return reportSessions('Claude Code', sessions, check, { ...context, now });
}
