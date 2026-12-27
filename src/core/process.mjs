// Starting, identifying and stopping an agent's whole process tree on Windows and POSIX.
import { execFile, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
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
