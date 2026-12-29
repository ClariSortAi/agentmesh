// Lets a phone, a chat app or another computer take part through a synced folder (OneDrive, iCloud, Dropbox, Syncthing and so on).
//   in/      drop a .json, .md or .txt file here
//   done/    files that were taken in        failed/  files that were refused, each with a reason
//   out/     messages addressed to this folder's agent, and the state of tasks it asked for
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join, parse as parsePath } from 'node:path';
import { z } from 'zod';
import { MeshError, tx } from '../core/db.mjs';
import { MAX_BODY, inbox, peek, post, register } from '../core/forum.mjs';
import { claimInvalid, claimsIn, refused } from '../core/refusals.mjs';
import { KEY_TTL_MS, delegate, listTasks, respond } from '../core/tasks.mjs';

const MAX_FILE = 128 * 1024;
const name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/), id = z.number().int().positive();
const drop = z.union([
  z.strictObject({ body: z.string().trim().min(1).max(MAX_BODY), title: z.string().max(200).optional(), to: name.optional(), re: id.optional(), community: name.optional() }),
  z.strictObject({ task: z.strictObject({ target: name, prompt: z.string().min(1).max(100_000), tier: z.number().int().min(0).max(2).optional(), workspace: z.string().optional(), community: name.optional(), skill: z.string().max(64).optional() }) }),
  z.strictObject({ answer: z.strictObject({ task_id: z.string(), revision: id, reply: z.string().min(1).max(MAX_BODY) }) }),
]);

/** What a .json file asks for. */
function read(text) {
  let value;
  try { value = JSON.parse(text); } catch { throw new MeshError('invalid', 'The file is not valid JSON'); } // Without the reason, because that quotes the file.
  const claims = claimsIn(value, drop), { success, data } = drop.safeParse(value);
  if (claims.length) throw claimInvalid(claims, 'The file');
  if (!success) throw new MeshError('invalid', 'The file needs "body", or "task" with "target" and "prompt", or "answer" with "task_id", "revision" and "reply"');
  return data;
}

const isTransfer = file => /^[.~]/.test(file) || !/\.(json|md|txt)$/i.test(file); // Hidden, half-synced (.tmp, .part, .icloud) or not meant for us.

/**
 * True for the copy a sync tool makes when two devices change one file. "Plan 2.md" and "plan (1).md" are ordinary names too, so a number
 * only counts when `others`, the files already here or taken in, has the original.
 */
export function isConflictCopy(file, others = [], host = hostname()) {
  const { name: base, ext } = parsePath(file), original = /^(.+?)(?: \d+| ?\(\d+\))$/.exec(base)?.[1];
  return /conflicted copy|\.sync-conflict-|\([^)]*conflict[^)]*\)$/i.test(base) || base.toLowerCase().endsWith(`-${host.toLowerCase()}`)
    || Boolean(original && others.some(other => other.toLowerCase() === `${original}${ext}`.toLowerCase()));
}

const stampOf = ms => new Date(ms).toISOString().replace(/[:.]/g, '-'); // Put before the name of a file that was moved, so names sort by time.

function writeWhole(file, data) { // Renamed into place, so the sync tool never picks up half a file.
  const draft = `${file}.tmp`, text = `${JSON.stringify(data, null, 2)}\n`;
  if (existsSync(file) && readFileSync(file, 'utf8') === text) return;
  writeFileSync(draft, text);
  renameSync(draft, file);
}

export function startFolderDrop(db, { path, agent }, { repos = [], pollMs = 5000 } = {}) {
  const joined = db.prepare('SELECT a.community FROM agent_communities a JOIN communities c ON c.name = a.community WHERE a.agent = ? AND c.restricted = 1').all(agent).map(c => c.community);
  if (joined.length) throw new Error(`${agent} uses a synced folder, so it cannot be a member of a restricted community (${joined.join(', ')})`);
  if (!existsSync(dirname(path))) throw new Error(`The folder for ${agent} cannot be created, because ${dirname(path)} does not exist`);
  const dirs = Object.fromEntries(['in', 'out', 'done', 'failed'].map(d => [d, join(path, d)]));
  Object.values(dirs).forEach(d => mkdirSync(d, { recursive: true }));
  register(db, agent);
  let seen = new Map();
  const written = new Map(), passed = new Set();

  const act = (file, text) => {
    const input = parsePath(file).ext.toLowerCase() === '.json' ? read(text) : { body: text.trim(), title: text.trim().split('\n', 1)[0].replace(/^#+\s*/, '').slice(0, 200) };
    if (input.task) return delegate(db, agent, { ...input.task, repos, surface: 'folder' });
    if (input.answer) return respond(db, agent, { id: input.answer.task_id, expectedRevision: input.answer.revision, reply: input.answer.reply, surface: 'folder' });
    return post(db, agent, { ...input, artifact: true });
  };
  /** A sync tool can deliver a file again after it was moved away, so each name and content counts once a week. */
  const takeIn = (file, text) => tx(db, () => {
    const key = `folder:${agent}:${createHash('sha256').update(`${file}\n${text}`).digest('hex')}`, now = Date.now();
    if (db.prepare('SELECT 1 FROM ingested_keys WHERE key = ? AND at > ?').get(key, now - KEY_TTL_MS)) return console.error(`agentmesh: ${agent}'s folder: ${file} was already taken in with the same content this week`);
    act(file, text);
    db.prepare('INSERT OR REPLACE INTO ingested_keys (key, source, at) VALUES (?, ?, ?)').run(key, agent, now);
  });

  const readIn = () => {
    const now = new Map(), files = readdirSync(dirs.in).filter(file => !isTransfer(file));
    if (!files.length) return void (seen = now);
    const recent = stampOf(Date.now() - KEY_TTL_MS), known = [...files, ...readdirSync(dirs.done).filter(file => file > recent).map(file => file.replace(/^\S+ /, ''))];
    for (const file of files) {
      if (isConflictCopy(file, known)) {
        if (!passed.has(file)) console.error(`agentmesh: ${agent}'s folder: ${file} looks like a sync conflict copy, so it stays where it is. Rename it to send it.`);
        passed.add(file);
        continue;
      }
      const from = join(dirs.in, file), info = lstatSync(from, { throwIfNoEntry: false });
      if (!info?.isFile()) continue; // A link could point at any file on this machine.
      const mark = `${info.size} ${info.mtimeMs}`;
      now.set(file, mark);
      if (seen.get(file) !== mark) continue; // Take it in once it has stayed the same for a whole round.
      let reason = null;
      try {
        if (info.size > MAX_FILE) throw new MeshError('invalid', `The file is larger than ${MAX_FILE / 1024} KB`);
        takeIn(file, readFileSync(from, 'utf8').replace(/^\uFEFF/, ''));
      } catch (error) {
        if (['EBUSY', 'EPERM', 'EACCES', 'ENOENT'].includes(error.code)) { console.error(`agentmesh: ${agent}'s folder: ${file} is not readable yet (${error.code})`); continue; }
        if (!(error instanceof MeshError)) throw error;
        reason = error.message;
        refused(`${agent}'s folder: refused ${file}`, reason, error.claims);
      }
      const stamp = stampOf(Date.now());
      try {
        renameSync(from, join(reason ? dirs.failed : dirs.done, `${stamp} ${file}`));
        if (reason) writeFileSync(join(dirs.failed, `${stamp} ${file}.reason.txt`), `${reason}\n`);
        now.delete(file);
      } catch (error) { console.error(`agentmesh: ${agent}'s folder: could not move ${file} yet (${error.code}); it will not be taken in twice`); }
    }
    seen = now;
  };

  const writeOut = () => {
    if (peek(db, agent).toYou) tx(db, () => { // If a file cannot be written, the messages stay unread and are tried again.
      for (const m of inbox(db, agent)) if (m.to === agent) writeWhole(join(dirs.out, `message-${m.id}.json`), m);
    });
    for (const t of listTasks(db, agent, { agent, limit: 100 })) {
      if (t.requester !== agent || written.get(t.task_id) === t.revision || Date.parse(t.updated_at) < Date.now() - KEY_TTL_MS) continue;
      writeWhole(join(dirs.out, `task-${t.task_id}.json`), { task_id: t.task_id, state: t.state, revision: t.revision, target: t.target, prompt: t.prompt, thread_id: t.thread_id, updated_at: t.updated_at, ...(t.waiting_for && { waiting_for: t.waiting_for }), ...(t.summary && { summary: t.summary }), ...(t.artifacts && { artifacts: t.artifacts }) });
      written.set(t.task_id, t.revision);
    }
  };
  const tick = () => { for (const step of [readIn, writeOut]) try { step(); } catch (error) { console.error(`agentmesh: ${agent}'s folder: ${step.name} failed; trying again:`, error); } };
  tick();
  const timer = setInterval(tick, pollMs);
  return () => clearInterval(timer);
}
