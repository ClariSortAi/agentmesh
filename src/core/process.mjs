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
    const script = /"%~?dp0%?\\([^"%]+\.[cm]?js)"/i.exec(readFileSync(shim, 'utf8'))?.[1];
    if (script) return [process.execPath, join(dirname(shim), script)];
    throw new Error(`"${name}" is a batch file that AgentMesh cannot start safely. Set "command" to the program it runs.`);
  }
  throw new Error(`Cannot find "${name}" on the PATH`);
}

/** The command line of every process this user can see. */
export async function commandLines() {
  const [command, args] = windows
    ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process -ErrorAction Stop | ForEach-Object { $_.CommandLine }']]
    : ['ps', ['-axww', '-o', 'args=']];
  return (await run(command, args, { windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 })).stdout.split(/\r?\n/);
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
  const send = signal => { try { process.kill(target, signal); } catch (error) { if (error.code !== 'ESRCH') throw error; } }; // ESRCH: already gone.
  if (!signalable(target)) return true;
  send('SIGTERM');
  if (await gone(() => signalable(target), graceMs)) return true;
  send('SIGKILL');
  return gone(() => signalable(target), graceMs);
}
