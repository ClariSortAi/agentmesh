// Looks at this computer once: which agents run here, in which project, and what each may be called. Reads session records and settings, never messages.
import { execFile } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { readFile, readdir, readlink } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { listProcesses } from '../core/process.mjs';
import { digest, parseJson, projectName, readPart, repositoryOf, roomFinder, samePath } from '../sensors/collectors/shared.mjs';
import { DatabaseSync } from '../core/sqlite.mjs';
import { lastChange, listeningPorts } from './evidence.mjs';
import { describeProcess, findAgents } from './harnesses.mjs';
import { BUILT_IN } from './signatures.mjs';

const run = promisify(execFile), DAY = 86_400_000, EARLY = 5000;
const ANY_CASE = ['win32', 'darwin'].includes(process.platform);
const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/, SHARED = ['owner', 'agentmesh', 'auto', 'claude', 'claude-code', 'codex']; // Names that say which program it is, or that nobody may have.

/** What Claude Code keeps about its open sessions, by process id. Each file is named after a process and stays behind after a crash, so the id alone proves nothing. */
async function claudeRecords(homes, processes) {
  const found = new Map(), byId = new Map(processes.map(p => [p.pid, p]));
  for (const home of homes) {
    const folder = join(home, 'sessions');
    const files = await readdir(folder).catch(error => { if (error.code !== 'ENOENT') console.error(`agentmesh: could not list the open Claude Code sessions (${error.code})`); return []; });
    for (const file of files.filter(name => /^\d+\.json$/.test(name))) {
      const p = byId.get(parseInt(file, 10));
      if (!p || !['claude', 'node', 'bun'].includes(describeProcess(p).exe)) continue;
      const record = parseJson((await readFile(join(folder, file), 'utf8').catch(error => { if (error.code !== 'ENOENT') console.error(`agentmesh: could not read a Claude Code session record (${error.code})`); return ''; })).trim());
      // The program was there before it wrote its record. If it started later, it only got the number of one that is gone.
      if (typeof record?.sessionId === 'string' && typeof record.cwd === 'string' && !(p.started > record.startedAt + EARLY)) found.set(p.pid, record);
    }
  }
  return found;
}

/** The folders programs work in, as far as the system tells. Windows does not. */
async function workFolders(pids) {
  if (!pids.length || process.platform === 'win32') return new Map();
  if (process.platform === 'linux') return new Map((await Promise.all(pids.map(async pid => [pid, await readlink(`/proc/${pid}/cwd`).catch(error => { if (!['ENOENT', 'EACCES'].includes(error.code)) console.error(`agentmesh: no folder for process ${pid} (${error.code})`); return null; })]))).filter(([, folder]) => folder));
  const { stdout } = await run('lsof', ['-a', '-d', 'cwd', '-Fpn', '-p', pids.join(',')], { timeout: 15_000 }).catch(error => ({ stdout: error.stdout ?? '' })); // It also ends with an error when only one of them is gone.
  const found = new Map();
  let pid = null;
  for (const line of stdout.split('\n')) if (line[0] === 'p') pid = Number(line.slice(1)); else if (line[0] === 'n' && pid) found.set(pid, line.slice(1));
  return found;
}

/** The sessions that Codex has begun since the first of these programs started: [{ id, cwd, at }]. */
async function codexSessions(home, programs) {
  const sessions = [], first = Math.min(...programs.map(p => p.started));
  for (let day = new Date(first); day.getTime() < Date.now() + DAY && programs.length; day.setDate(day.getDate() + 1)) {
    const folder = join(home, 'sessions', String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'));
    for (const file of await readdir(folder).catch(error => { if (error.code !== 'ENOENT') console.error(`agentmesh: could not list Codex sessions (${error.code})`); return []; })) {
      if (!file.endsWith('.jsonl')) continue;
      const about = parseJson((await readPart(join(folder, file), 1024 * 1024, 'head')).data.toString('utf8').split('\n', 1)[0])?.payload;
      if (typeof about?.cwd === 'string' && !/desktop/i.test(about.originator ?? '')) sessions.push({ id: about.id, cwd: about.cwd, at: Date.parse(about.timestamp) });
    }
  }
  return sessions;
}
/** The same for OpenCode, which keeps them in a database. Only the folder and the time are read. */
function openCodeSessions(home, programs) {
  const file = join(home, 'opencode.db');
  if (!statSync(file, { throwIfNoEntry: false })) return [];
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const table = ['session_v2', 'session'].find(name => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)); // Version 2 has a new table, and leaves the old one there.
    return table ? db.prepare(`SELECT id, directory AS cwd, time_created AS at FROM ${table} WHERE parent_id IS NULL AND time_created >= ? ORDER BY time_created`).all(Math.min(...programs.map(p => p.started)) - 1000) : [];
  } catch (error) { console.error(`agentmesh: could not read the list of OpenCode sessions (${error.message})`); return []; } finally { db?.close(); }
}
/** On Windows, the folder of a program comes from the session it began, and only when no other one of these programs could have begun it. */
function sessionFolders(sessions, programs) {
  const found = new Map();
  for (const p of programs) {
    const mine = sessions.filter(s => s.at >= p.started - 1000 && !programs.some(q => q !== p && q.started <= s.at + 1000 && (q.started > p.started || s.at - p.started > 20_000)));
    if (mine.length) found.set(p.pid, mine.sort((a, b) => a.at - b.at)[0]);
  }
  return found;
}

/** The folder that a command line names, such as "--cwd C:\code\shop". */
function namedFolder(p) {
  const { args } = describeProcess(p), at = args.findIndex(arg => /^(?:-C|--(?:cwd|cd|dir|directory|project|workspace|workdir))(?:=|$)/.test(arg)), value = at < 0 ? null : args[at].includes('=') ? args[at].slice(args[at].indexOf('=') + 1) : args[at + 1];
  return value && isAbsolute(value) && !/^[\\/]{2}/.test(value) && statSync(value, { throwIfNoEntry: false })?.isDirectory() ? value : null; // Looking at a network path could send this user's credentials there.
}

const declared = new Map();
/** The name that a project's own MCP settings give to the agent that works there, if that is a name for one agent and not for every session of a program. */
function declaredName(folder) {
  const file = join(folder, '.mcp.json');
  try {
    const info = statSync(file, { throwIfNoEntry: false });
    if (!info) return null;
    if (declared.get(file)?.at !== info.mtimeMs) {
      const servers = Object.values(JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))?.mcpServers ?? {});
      declared.set(file, { at: info.mtimeMs, name: servers.map(server => server?.env?.AGENTMESH_AGENT).find(name => typeof name === 'string' && NAME.test(name) && !SHARED.includes(name)) ?? null });
    }
    return declared.get(file).name;
  } catch (error) { console.error(`agentmesh: could not read the MCP settings of a project (${error.code ?? error.name})`); return null; }
}

const CHECK = { 'claude-code': 'claude_sessions', 'codex-cli': 'codex_sessions', agy: 'antigravity' };
/** Names can be read by every agent. So a project that the owner's sensors keep away from them must not give its name to one. */
export function privacy(sensors, isOpen) {
  const rules = sensors.filter(s => Object.values(CHECK).includes(s.check.type)).map(s => ({ type: s.check.type, roomOf: roomFinder(s.check, s.community) }));
  return (harness, session) => {
    const own = rules.filter(rule => rule.type === CHECK[harness]);
    return (own.length ? own : rules).some(({ roomOf }) => { const room = roomOf(session); return !room || !isOpen(room); });
  };
}

const slug = text => text.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const STATE = { busy: 'working', waiting: 'waiting' };

/**
 * Everything that runs here now: { agents, processes }. An agent: { pid, started, harness, label, sure, silent, early, spot, place, hidden, session, state, at, wanted, base }.
 * spot is a code for the program and its folder, so the next session there can have the same name. The folder itself does not leave this function.
 * silent means that it was started without a window, early that too little is known about it yet to give it a name. wanted lists names somebody chose for it, base is the start of a made-up one.
 */
export async function scan({ list = listProcesses, claudeHomes, codexHome = process.env.CODEX_HOME ?? join(homedir(), '.codex'), openCodeHome = join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'opencode'), ports = listeningPorts, known = BUILT_IN, sensors = [], isOpen = () => true, names = [], harnesses = [], ignore = [] } = {}) {
  const watched = known.filter(h => h.files), [processes, open, times] = await Promise.all([list(), ports(), Promise.all(watched.map(h => lastChange(h.files)))]), recent = new Map(watched.map((h, i) => [h.id, times[i]]).filter(([, at]) => at)), homes = claudeHomes ?? [...new Set([process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), ...sensors.map(s => s.check.type === 'claude_sessions' && s.check.home).filter(Boolean)])];
  const records = await claudeRecords(homes, processes), found = findAgents(processes, { harnesses, known, ignore, ports: open, recent, isSession: p => records.has(p.pid) });
  const folders = await workFolders(found.filter(a => !a.one && !records.has(a.pid)).map(a => a.pid)), byId = new Map(processes.map(p => [p.pid, p])), without = harness => found.filter(a => a.harness === harness && !folders.has(a.pid));
  for (const a of found) if (!a.one && !records.has(a.pid) && !folders.has(a.pid)) { const folder = namedFolder(byId.get(a.pid)); if (folder) folders.set(a.pid, folder); }
  const codex = without('codex-cli'), openCode = without('opencode'), started = new Map([...(codex.length ? sessionFolders(await codexSessions(codexHome, codex), codex) : []), ...(openCode.length ? sessionFolders(openCodeSessions(openCodeHome, openCode), openCode) : [])]);
  const same = (a, b) => ANY_CASE ? a.toLowerCase() === b.toLowerCase() : a === b, chosen = names.map(({ path, name }) => ({ path: samePath(path), name })), isHidden = privacy(sensors, isOpen);
  const agents = found.map(({ one, prefix, headless, ...agent }) => {
    const record = records.get(agent.pid), raw = record?.cwd ?? folders.get(agent.pid) ?? started.get(agent.pid)?.cwd ?? null, folder = raw && samePath(raw), repository = folder && repositoryOf(folder), home = repository?.folder ?? folder;
    const project = home && projectName(home), place = { 'home folder': 'home', 'chat without a project': 'chat' }[project] ?? project, silent = headless || /^sdk/.test(record?.entrypoint ?? '');
    const hidden = Boolean(home) && isHidden(agent.harness, { folders: [folder, repository?.folder].filter(Boolean), project, branch: repository?.branch, title: record?.name });
    const own = folder && (chosen.find(c => same(c.path, folder)) ?? chosen.find(c => same(c.path, home)))?.name, given = own ?? (folder && [folder, home].map(declaredName).find(Boolean));
    const early = agent.harness === 'claude-code' && !record && Date.now() - agent.started < 60_000; // It has not written down yet where it works, so it would get the wrong name.
    return { ...agent, silent, early, spot: digest([hostname(), agent.harness, one || !home ? '' : ANY_CASE ? home.toLowerCase() : home, silent ? 'run' : ''].join('\n')), place, hidden,
      session: record || started.get(agent.pid)?.id ? digest(record?.sessionId ?? started.get(agent.pid).id).slice(0, 12) : null, // The same code as in the list of sessions.
      state: record ? STATE[record.status] ?? 'running' : 'running', at: record?.statusUpdatedAt ?? record?.updatedAt ?? agent.started,
      wanted: [given && { name: given, given: true }, one && { name: one }, !one && !home && !silent && { name: prefix }].filter(Boolean), base: [prefix, home && (hidden ? 'private' : slug(place)), silent && 'run'].filter(Boolean) };
  });
  return { agents, processes };
}
