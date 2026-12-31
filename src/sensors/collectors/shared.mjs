// What the collectors have in common: reading parts of large files, naming projects, removing private details, and sorting sessions by community.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { duration, expand, pattern } from '../../core/config.mjs';
import { MAX_SESSIONS, STATES } from '../../core/sessions.mjs';

export const MINUTE = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
export { duration, pattern };
export const path = z.string().min(1).transform(expand);
export const community = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, 'use 1-32 lowercase letters, digits or hyphens');
export const patterns = z.array(pattern).max(50).default([]);

export const iso = ms => new Date(ms).toISOString();
export const hoursSince = (ms, now = Date.now()) => Math.max(0, Math.round((now - ms) / HOUR * 10) / 10);
export const ago = ms => ms < HOUR ? `${Math.max(0, Math.round(ms / MINUTE))} min` : ms < 2 * DAY ? `${(ms / HOUR).toFixed(1)} h` : `${(ms / DAY).toFixed(1)} days`;
export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
export const digest = value => createHash('sha256').update(value).digest('hex').slice(0, 16);
export const clip = (text, max) => text.length > max ? `${text.slice(0, max).replace(/\s+\S*$/, '')}...` : text;
/** Null for a line that was cut off or is still being written. */
export const parseJson = text => { if (!text) return null; try { return JSON.parse(text); } catch (error) { console.error(`agentmesh: skipped ${text.length} characters that are not complete JSON (${error.name})`); return null; } };

/** Reads up to `length` bytes from the start (from: 'head') or the end of a file. */
export async function readPart(file, length, from = 'tail') {
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat(), wanted = Math.min(size, length), { buffer, bytesRead } = await handle.read(Buffer.alloc(wanted), 0, wanted, from === 'head' ? 0 : size - wanted);
    return { data: buffer.subarray(0, bytesRead), whole: wanted === size };
  } finally { await handle.close(); }
}

const SECRETS = [
  [/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]+/g, '(secret)'],
  [/\b(?:sk|pk|rk|ghp|gho|ghu|ghs|github_pat|glpat|xai|xox[abposr]|hf|npm|AKIA|AIza)[-_]?[\w-]{12,}/g, '(secret)'],
  [/\b(bearer|basic)\s+[\w.~+/=-]{8,}/gi, '$1 (secret)'],
  [/\b((?:api[_-]?|access[_-]?|auth[_-]?)?(?:key|token|secret|password|passwd|pwd))(["']?\s*[:=]\s*["']?)[^\s"',;]{4,}/gi, '$1$2(secret)'],
  [/(?<![\w-])(?=[\w+/-]*\d)(?=[\w+/-]*[a-z])[\w+/]{32,}={0,2}(?![\w-])/gi, '(secret)'],
];
const PLACES = [
  [/\b(https?:\/\/)[^\s/@"'<>]+@/gi, '$1'],
  [/\bfile:\/\/[^\s"'<>|`)]+/gi, '(path)'],
  [/\b[a-z]:[\\/](?![\\/])[^\s"'<>|`)]*/gi, '(path)'],
  [/\\\\[^\s"'<>|`)]+/g, '(path)'],
  [/(?<![\w:/.])(?:~|\/(?:home|users|root|mnt|media|tmp|var|private|opt|srv|[a-z]))\/[^\s"'<>|`)]*/gi, '(path)'],
  [/[^\s<>()"',;:]+@[^\s<>()"',;:]+\.[a-z]{2,}/gi, '(email)'],
];

/**
 * Returns a function that makes text fit to share: one line, without secrets, folder paths, email addresses or anything that matches the
 * user's own patterns. The patterns run first, on the original text, and the length limit last, so nothing can slip through half cut off.
 */
export function redactor(own = []) {
  const mine = own.map(text => new RegExp(text, 'gi'));
  return (text, max = 300) => {
    let clean = String(text ?? '');
    for (const rule of mine) clean = clean.replace(rule, found => found ? '(redacted)' : '');
    for (const [rule, instead] of [...SECRETS, ...PLACES]) clean = clean.replace(rule, instead);
    return clip(clean.replace(/\*\*|`+|^\s*#+\s+/gm, '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069]+/g, ' ').replace(/\s+/g, ' ').trim(), max);
  };
}

/** One spelling for a folder. The same one can be recorded as C:\work, /c/work or file:///C:/work. */
export function samePath(text) {
  let folder = text;
  if (/^file:\/\//i.test(folder)) try { folder = decodeURIComponent(new URL(folder).pathname).replace(/^\/(?=[a-z]:)/i, ''); } catch (error) { console.error(`agentmesh: a recorded folder is not a valid address (${error.code ?? error.name}), so it is used as written`); }
  folder = folder.replaceAll('\\', '/').replace(/^\/\/\?\//, '');
  if (process.platform === 'win32') folder = folder.replace(/^\/([a-z])(?=\/|$)/i, '$1:');
  return folder.replace(/^[a-z]:/, drive => drive.toUpperCase()).replace(/(?<=[^/:])\/+$/, '');
}

const TEMP = /\/(?:appdata\/local\/temp|private\/var\/folders|var\/folders|private\/tmp)\/|^\/(?:var\/)?tmp\//i;
export const isTemporary = folder => TEMP.test(`${folder}/`);

/** The repository a folder belongs to, by reading .git only. A linked worktree counts as its main repository. */
export function repositoryOf(folder) {
  if (!isAbsolute(folder)) return null;
  try {
    for (let at = resolve(folder), up; ; at = up) {
      const mark = join(at, '.git'), info = statSync(mark, { throwIfNoEntry: false });
      if (info) {
        const linked = info.isFile() && /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(mark, 'utf8'))?.[1], git = linked ? resolve(at, linked) : mark;
        const main = /^(.+)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/.exec(git)?.[1] ?? at, head = join(git, 'HEAD');
        return { folder: samePath(main), branch: existsSync(head) ? /^ref: refs\/heads\/(.+?)\s*$/.exec(readFileSync(head, 'utf8'))?.[1] ?? null : null };
      }
      up = dirname(at);
      if (up === at) return null;
    }
  } catch (error) { console.error(`agentmesh: could not look for a repository around a session's folder (${error.code ?? error.name})`); return null; }
}

/** The name to show for a folder. A home folder is named after a person, and Codex names a chat's folder after the first prompt, so neither is shown. */
export function projectName(folder) {
  if (/\/Documents\/Codex\/\d{4}-\d{2}-\d{2}(?:\/|$)/i.test(folder)) return 'chat without a project';
  if (folder.toLowerCase() === samePath(homedir()).toLowerCase() || /^(?:[a-z]:)?\/(?:users|home)\/[^/]+$/i.test(folder) || folder === '/root') return 'home folder';
  return basename(folder.replace(/^[a-z]:\/?$/i, '')) || 'chat without a project';
}

/** Options that every session collector takes. */
export const sessionOptions = {
  within: duration.prefault('24h'), active_within: duration.prefault('15m'),
  // The first rule that matches decides. It is compared with the folders the session began in and worked in lately, its branch, its repository address and its title.
  scope_rules: z.array(z.strictObject({ match: pattern, community, every_folder: z.boolean().default(false) })).max(100).default([]),
  default_community: community.optional(), ignore_unmatched: z.boolean().default(false),
  redact_patterns: patterns, summary: z.boolean().default(false), limit: z.number().int().min(1).max(25).default(8),
};
export const oneDefault = check => !(check.default_community && check.ignore_unmatched);
export const ONE_DEFAULT = { path: ['ignore_unmatched'], message: 'cannot be used together with default_community' };

const ANY_CASE = ['win32', 'darwin'].includes(process.platform); // Where "Shop" and "shop" are one folder.
const VERB = { Read: 'Reading', read_file: 'Reading', Edit: 'Editing', NotebookEdit: 'Editing', edit_file: 'Editing', Write: 'Writing', write_file: 'Writing' };
const PHRASE = { Grep: 'Searching the files', Glob: 'Searching the files', WebSearch: 'Searching the web', search_web: 'Searching the web', WebFetch: 'Reading a web page', AskUserQuestion: 'Asking you a question', ask_question: 'Asking you a question', ExitPlanMode: 'Showing you a plan' };
const plainText = value => typeof value !== 'string' ? '' : (/^".*"$/s.test(value.trim()) ? String(parseJson(value) ?? '') : value).trim(); // Antigravity keeps each argument as JSON.
/** What a tool call was for: the agent's own few words about it, or else the kind of tool. What was sent to the tool is never shown, except a file's name. */
export function stepOf(name, input = {}) {
  const said = ['description', 'toolSummary', 'toolAction'].map(key => plainText(input?.[key])).find(Boolean), file = ['file_path', 'notebook_path', 'Path', 'path', 'TargetFile'].map(key => plainText(input?.[key])).find(Boolean);
  const [, server, tool] = /^mcp__(.+?)__(.+)$/.exec(name) ?? [];
  return said ?? (VERB[name] ? `${VERB[name]} ${file ? basename(file.replaceAll('\\', '/')) : 'a file'}` : PHRASE[name] ?? (tool ? `Using ${tool.replaceAll('_', ' ')} (${server})` : `Using ${name.replaceAll('_', ' ')}`));
}

/** The communities a check can post to besides its sensor's own. */
export const routesOf = check => [...new Set([...(check.scope_rules ?? []).map(rule => rule.community), check.default_community].filter(Boolean))];

/** Returns a function that says which community a session belongs to, or null when it is left out. */
export function roomFinder({ scope_rules: list = [], default_community: other, ignore_unmatched: ignore = false }, own) {
  const rules = list.map(rule => ({ ...rule, match: new RegExp(rule.match, 'i') }));
  return session => {
    const facts = [...session.folders, session.place, session.project, session.branch, session.repository, session.title, ...session.names ?? []].filter(Boolean);
    // One hint is enough to send a session away. A rule that opens something up can ask for more: every folder has to match, and a title or branch does not count.
    const fits = rule => rule.every_folder ? session.folders.length > 0 && session.folders.every(folder => rule.match.test(folder)) : facts.some(fact => rule.match.test(fact));
    return rules.find(fits)?.community ?? (ignore ? null : other ?? own);
  };
}

/** Native clients create their session stores on first use. A missing explicit override is still a setup error. */
export function hasSessionStore(file, check, description) {
  if (statSync(file, { throwIfNoEntry: false })) return true;
  if (check.home) throw new Error(`There is no ${description} here; set "home" in the check`);
  return false;
}

/**
 * Turns sessions into one report per community. A session: { id, at, active, folders, project, branch, repository, title, names, step, goal, checkout }.
 * checkout is the folder of its repository, and leaves here only as a code. A goal is { text, at }, or a function that gets a redactor and a test for private
 * text and returns one. A function may ask a model, so it is only called in open communities.
 * Only the project's name, the branch, times and, when asked for, the title are ever shown. A session no rule places is left out or goes to the default.
 */
export function reportSessions(label, sessions, check, { community: own = 'activity', now = Date.now(), isOpen = () => false } = {}) {
  const clean = redactor(check.redact_patterns), rules = check.scope_rules.map(rule => ({ ...rule, match: new RegExp(rule.match, 'i') })), roomOf = roomFinder(check, own), groups = new Map([[own, []]]);
  for (const session of [...sessions].sort((a, b) => b.at - a.at)) {
    const room = roomOf(session);
    if (room) groups.set(room, [...groups.get(room) ?? [], session]);
  }
  const isPrivate = text => rules.some(rule => rule.match.test(text) && !isOpen(rule.community)); // Whatever the folder says.
  const results = [...groups].filter(([room, list]) => room === own || list.length).map(([room, list]) => ({ community: room, ...describe(label, list.map(s => typeof s.goal === 'function' ? { ...s, goal: isOpen(room) ? s.goal(clean, isPrivate) : null } : s), check, clean, now) }));
  const { community: _, ...mine } = results.find(result => result.community === own);
  return { ...mine, routes: results.filter(result => result.community !== own) };
}

const IMPORTANCE = Object.fromEntries(STATES.map((state, i) => [state, i]));
function describe(label, all, { within, summary: titles, limit }, clean, now) {
  const sessions = all.filter(s => now - s.at <= within); // One that is still open is listed even when it has been quiet for longer.
  const span = within % DAY || within === DAY ? `${Math.round(within / HOUR)} h` : `${within / DAY} days`, projects = new Map();
  for (const s of sessions) {
    const name = clean(s.project, 60), known = projects.get(name);
    if (known) { known.sessions++; known.active += s.active ? 1 : 0; known.branch ??= s.branch; } else projects.set(name, { sessions: 1, active: s.active ? 1 : 0, at: s.at, branch: s.branch });
  }
  const active = sessions.filter(s => s.active).length, shown = [...projects].slice(0, limit), today = iso(now).slice(0, 10);
  const line = ([name, p]) => `${name}${p.branch ? ` on ${clean(p.branch, 60)}` : ''} (${[p.sessions > 1 && `${p.sessions} sessions`, p.active ? 'active now' : `last ${ago(now - p.at)} ago`].filter(Boolean).join(', ')})`;
  const told = (key, value) => value?.text && Number.isFinite(Date.parse(value.at)) ? { [key]: { text: clean(value.text, 140), at: iso(Date.parse(value.at)) } } : {};
  const latest = titles && sessions.find(s => s.title)?.title;
  return {
    ok: true,
    summary: sessions.length ? `${label}: ${active} active, ${plural(sessions.length, 'session')} in the last ${span}. ${shown.map(line).join('; ')}${projects.size > shown.length ? `; and ${projects.size - shown.length} more` : ''}.${latest ? ` Latest: ${clean(latest, 160)}` : ''}`
      : `${label}: no sessions to show here in the last ${span}.`,
    meta: { active, recent: sessions.length, hours: Math.round(within / HOUR), last_active: sessions.length ? iso(sessions[0].at) : null,
    },
    // The hub keeps these one by one. A title that was not shared with the agents is for the owner's own board.
    sessions: [...all].sort((a, b) => IMPORTANCE[a.state] - IMPORTANCE[b.state] || b.at - a.at).slice(0, MAX_SESSIONS)
      .map(s => ({ id: digest(s.id).slice(0, 12), project: clean(s.project, 60) || 'unnamed', ...(s.branch && { branch: clean(s.branch, 60) }), ...(s.checkout && { checkout: digest(`${hostname()}\n${ANY_CASE ? s.checkout.toLowerCase() : s.checkout}`).slice(0, 12) }), ...(s.title && { [titles ? 'title' : 'private_title']: clean(s.title, 160) }), ...told('private_step', s.step), ...told('private_goal', s.goal), state: s.state, at: iso(s.at) })),
    key: digest(sessions.filter(s => iso(s.at).slice(0, 10) === today).map(s => s.id).sort().join()), // News is a session that was not there earlier today, not one that grew old.
  };
}
