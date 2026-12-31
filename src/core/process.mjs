// Starting, identifying and stopping an agent's whole process tree on Windows and POSIX.
import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const windows = process.platform === 'win32';

function assertPid(pid) { // kill(0) and kill(-1) reach far beyond one process, so refuse anything that is not an ordinary other process.
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) throw new Error(`Refusing to act on process id ${pid}`);
}

const signalable = target => {
  try { process.kill(target, 0); return true; } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true; // It exists but belongs to someone else.
    throw error;
  }
};

/** Read-only, so unlike killTree it accepts any process id, including one that this process has since been given. */
export const isAlive = pid => {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`Not a process id: ${pid}`);
  return signalable(pid);
};

/** Starts a command as the head of its own process group, which killTree needs on POSIX. */
export const spawnTree = (command, args, options = {}) => spawn(command, args, { windowsHide: true, ...options, detached: !windows });

/**
 * Turns a command name into something that starts without a shell, so text in an argument can never become a command. On Windows an npm
 * command is a .cmd file, which only a shell can run; this finds the script inside it and runs that with Node.
 */
export function findCommand(name, { path = process.env.PATH ?? '' } = {}) {
  if (!windows) return [name];
  const places = /[\\/]/.test(name) ? [name] : path.split(delimiter).filter(Boolean).map(dir => join(dir.replace(/^"|"$/g, ''), name));
  for (const place of places) {
    if (/\.(exe|com)$/i.test(place) && existsSync(place)) return [place];
    if (existsSync(`${place}.exe`)) return [`${place}.exe`];
    const shim = /\.cmd$/i.test(place) ? place : `${place}.cmd`;
    if (!existsSync(shim)) continue;
    const text = readFileSync(shim, 'utf8'), script = /"%~?dp0%?\\([^"%]+\.[cm]?js)"/i.exec(text)?.[1], program = /^"%~?dp0%?\\([^"%]+\.exe)"\s+%\*/im.exec(text)?.[1]; // A package can also bring a program that needs no Node.
    if (script) return [process.execPath, join(dirname(shim), script)];
    if (program) return [join(dirname(shim), program)];
    throw new Error(`"${name}" is a batch file that AgentMesh cannot start safely. Set "command" to the program it runs.`);
  }
  throw new Error(`Cannot find "${name}" on the PATH`);
}

const SECRET = String.raw`(?<![\w.-])-{0,2}(?:[\w.-]*(?:api[-_]?key|access[-_]?key|private[-_]?key|secret|token|passw(?:or)?d|passphrase|credentials?|authorization|cookie|bearer)|(?:[\w.-]*[-_.])?(?:key|auth|pwd))`;
const VALUE = String.raw`(?:\\?"[^"]*"?|'[^']*'?|[^\s"'&,;]+)`;
const SECRETS = [
  [new RegExp(String.raw`"(${SECRET})(\s*[=:]\s*)[^"]*"`, 'gi'), '"$1$2***"'], // The whole argument is in quotes: "--password=a b c".
  [/\b(bearer|basic)\s+[\w.~+/=-]+/gi, '$1 ***'],
  [new RegExp(String.raw`(${SECRET})(\\?["']?\s*[=:]\s*)${VALUE}`, 'gi'), '$1$2***'], // --token=x, API_KEY=x, ?key=x and "apiKey":"x"
  [new RegExp(String.raw`(?<=\s)(?=-)(${SECRET})\s+(?!-)${VALUE}`, 'gi'), '$1=***'], // --token x
  [/:\/\/[^\s/@"']+@/g, '://***@'],
  [/\b(?:(?:sk|pk|rk)[-_][\w-]{8,}|gh[a-z]_\w{16,}|github_pat_\w+|glpat-[\w-]+|xox[a-z]-[\w-]+|AIza[\w-]{20,}|A[KS]IA[A-Z0-9]{12,}|hf_\w{16,}|npm_\w{20,}|eyJ[\w-]+\.[\w.-]+)/g, '***'], // Keys that can be told by how they begin, wherever they are.
];
/** A command line without the values that look like a secret. Nobody can know every form of one, so what is left is still not stored, shown or logged. */
export const withoutSecrets = command => SECRETS.reduce((text, [pattern, blank]) => text.replace(pattern, blank), command);

/** Runs a system command that prints command lines. The error of Node would carry its output along, and that must not end up in a log. */
async function printed(command, args, read) {
  try { return read((await run(command, args, { windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 * 1024, env: windows ? process.env : { ...process.env, LC_ALL: 'C' } })).stdout); } catch (error) {
    throw new Error(`Could not list the running programs with ${command} (${error.code ?? error.signal ?? error.name})`);
  }
}

/** The command line of every process this user can see, to compare with. */
export async function commandLines() {
  const [command, args] = windows
    ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process -ErrorAction Stop | ForEach-Object { $_.CommandLine }']]
    : ['ps', ['-axww', '-o', 'args=']];
  return printed(command, args, text => text.split(/\r?\n/));
}

const WINDOWS_LIST = `[Console]::OutputEncoding = [Text.Encoding]::UTF8
Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, Name, ExecutablePath, CommandLine, CreationDate -ErrorAction Stop | ForEach-Object { [pscustomobject]@{
  pid = $_.ProcessId; ppid = $_.ParentProcessId; name = $_.Name; path = $_.ExecutablePath; command = $_.CommandLine
  started = if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { 0 } } } | ConvertTo-Json -Compress`;

/** Puts two outputs of ps together. The program's path comes on its own, because it can contain spaces. */
export function parsePs(rows, paths) {
  const pathOf = new Map(paths.split('\n').map(line => /^\s*(\d+)\s+(.+?)\s*$/.exec(line)).filter(Boolean).map(([, pid, path]) => [Number(pid), path]));
  return rows.split('\n').map(line => /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s?(.*)$/.exec(line)).filter(Boolean).map(([, pid, ppid, at, command]) => {
    const told = pathOf.get(Number(pid)) ?? '', path = /^(?:node-)?MainThread$/.test(told) ? command.split(' ', 1)[0] : told; // Since version 24, Node on Linux has the name of its main thread there.
    return { pid: Number(pid), ppid: Number(ppid), name: path.split('/').at(-1), path, command, started: Date.parse(at) || 0 };
  });
}

/** Whether two start times of the same process id belong to one process. A system gives the number of a program that has ended to a new one, and Windows does so soon. */
export const sameStart = (a, b) => Math.abs(a - b) < (windows ? 50 : 5000); // Windows knows the exact time. ps rounds it, and on Linux it can shift by a second.

/**
 * Every process this user can see: [{ pid, ppid, name, path, command, started }]. A command line can hold a secret, so known forms of one are
 * taken out here, and the rest is only compared in memory. Throws when the list is not complete, so that nobody takes a missing program for a closed one.
 */
export async function listProcesses() {
  let list;
  if (windows) list = await printed('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_LIST], JSON.parse);
  else {
    const ps = columns => printed('ps', ['-axww', ...columns.flatMap(column => ['-o', `${column}=`])], text => text); // One -o each: macOS reads a comma after "=" as part of the title.
    list = parsePs(...await Promise.all([ps(['pid', 'ppid', 'lstart', 'args']), ps(['pid', 'comm'])]));
  }
  if (!list.some(p => p.pid === process.pid)) throw new Error('The list of processes is not complete');
  return list.map(p => ({ ...p, name: p.name ?? '', path: p.path ?? '', command: withoutSecrets(p.command ?? '') }));
}

/** A value that stays the same for one process and differs if its id is reused. Null when the process is gone or cannot be read. */
export async function processStamp(pid) {
  if (!isAlive(pid)) return null;
  try {
    if (windows) return (await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`], { windowsHide: true, timeout: 15_000 })).stdout.trim() || null;
    if (process.platform === 'linux') { const stat = await readFile(`/proc/${pid}/stat`, 'utf8'); return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]; } // Field 22, start time.
    return (await run('ps', ['-o', 'lstart=', '-p', String(pid)])).stdout.trim() || null;
  } catch (error) {
    if (isAlive(pid)) console.error(`agentmesh: could not read the start time of process ${pid}:`, error.message);
    return null;
  }
}

const gone = async (check, ms) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (!check()) return true;
  return !check();
};

/** Stops a process and everything it started. Resolves true once it is gone. */
export async function killTree(pid, { graceMs = 3000 } = {}) {
  assertPid(pid);
  if (windows) {
    if (!isAlive(pid)) return true;
    try { await run('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }); }
    catch (error) { if (isAlive(pid)) console.error(`agentmesh: taskkill on ${pid} reported:`, error.message); }
    return gone(() => isAlive(pid), graceMs);
  }
  const target = signalable(-pid) ? -pid : pid; // The group can outlive its leader, so check the group first.
  const alive = () => signalable(target);
  if (!alive()) return true;
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    try { process.kill(target, signal); }
    catch (error) {
      if (error.code === 'ESRCH') return true;
      // The worker and reconciler can race to stop the same group. On EPERM
      // only observe that exact target. Never escalate or retry a denied signal.
      if (error.code === 'EPERM' && await gone(alive, graceMs)) return true;
      throw error;
    }
    if (await gone(alive, graceMs)) return true;
  }
  return false;
}
