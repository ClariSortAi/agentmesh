// Signs of an agent that the list of programs alone does not show: a port it listens on, and files that change while it works. Contents are not read.
import { execFile } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expandHome } from './signatures.mjs';

const run = promisify(execFile), OPTIONS = { windowsHide: true, timeout: 15_000, maxBuffer: 16 * 1024 * 1024 }, RECENT = 10 * 60_000;
const EDITORS = ['Code', 'Code - Insiders', 'VSCodium', 'Cursor', 'Windsurf'];

/** [{ port, pid }] from the output of netstat, lsof or ss. */
export function parsePorts(text, system = process.platform) {
  const found = [], add = (port, pid) => { if (port && pid && !found.some(f => f.port === port && f.pid === pid)) found.push({ port, pid }); };
  let pid = 0;
  for (const line of text.split(/\r?\n/)) {
    if (system === 'win32') { const m = /^\s*TCP\s+\S+:(\d+)\s+(?:0\.0\.0\.0|\[::\]):0\s+\S+\s+(\d+)\s*$/i.exec(line); if (m) add(Number(m[1]), Number(m[2])); } // The word for "listening" depends on the language of Windows.
    else if (system === 'darwin') { if (line[0] === 'p') pid = Number(line.slice(1)); else if (line[0] === 'n') add(Number(/:(\d+)$/.exec(line)?.[1]), pid); }
    else { const port = Number(/^\S+\s+\d+\s+\d+\s+\S+:(\d+)\s/.exec(line)?.[1]); for (const [, id] of line.matchAll(/\bpid=(\d+)/g)) add(port, Number(id)); }
  }
  return found;
}
/** The local ports that programs listen on. Without the tool for it, or without an answer, there are none. */
export async function listeningPorts() {
  const [command, args] = { win32: ['netstat', ['-ano', '-p', 'TCP']], darwin: ['lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn']] }[process.platform] ?? ['ss', ['-ltnpH']];
  try { return parsePorts((await run(command, args, OPTIONS)).stdout); } catch (error) {
    if (error.stdout) return parsePorts(error.stdout); // lsof ends with an error when it may not look at everything.
    if (error.code !== 'ENOENT') console.error(`agentmesh: could not see which ports are in use (${error.code ?? error.message})`);
    return [];
  }
}

const settingsFolder = () => ({ win32: process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), darwin: join(homedir(), 'Library', 'Application Support') })[process.platform] ?? process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config');
const changed = path => stat(path).then(info => info.mtimeMs, error => { if (error.code !== 'ENOENT') console.error(`agentmesh: could not look at a folder of an agent (${error.code})`); return 0; });

/** When something in these folders last changed, up to two levels down, or 0 when that is a while ago. */
export async function lastChange(files, now = Date.now()) {
  const folders = files.flatMap(path => path.includes('{editor}') ? EDITORS.map(editor => path.replace('{editor}', editor)) : [path]).map(path => expandHome(path.replace('{config}', settingsFolder())));
  const newest = async (folder, depth) => {
    const own = await changed(folder);
    if (!own || !depth) return own;
    const inside = await Promise.all((await readdir(folder, { withFileTypes: true }).catch(error => { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) console.error(`agentmesh: could not list a folder of an agent (${error.code})`); return []; })).map(async entry => ({ path: join(folder, entry.name), at: await changed(join(folder, entry.name)), folder: entry.isDirectory() })));
    const latest = inside.filter(entry => entry.folder).sort((a, b) => b.at - a.at).slice(0, 3); // An old task does not start again, so the newest ones are enough.
    return Math.max(own, ...inside.map(entry => entry.at), ...await Promise.all(latest.map(entry => newest(entry.path, depth - 1))));
  };
  const at = Math.max(0, ...await Promise.all(folders.map(folder => newest(folder, 2))));
  return now - at < RECENT ? at : 0;
}
