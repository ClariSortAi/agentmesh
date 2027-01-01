// Connects the agent programs that are installed here: with their own command where they have one, and otherwise in their settings file. harnesses.yaml says how.
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { findCommand } from '../core/process.mjs';
import { describeProcess, lineOf } from './harnesses.mjs';
import { BUILT_IN } from './signatures.mjs';

const run = promisify(execFile), OPTIONS = { windowsHide: true, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 };

const envOf = meshHome => ({ AGENTMESH_AGENT: 'auto', ...(meshHome && { AGENTMESH_HOME: meshHome }) }); // Each session finds out its own name.

// A running stdio server keeps the tools and delivery rules loaded at startup.
// Compare only modules from our own installation. Never read or print a path from a process.
export function olderMcp(self, { processes, agents }) {
  if (!self || !processes?.length) return;
  const folder = join(dirname(self), '..', 'src'), now = Date.now();
  const changed = name => {
    const at = statSync(join(folder, name + '.mjs'), { throwIfNoEntry: false })?.mtimeMs ?? 0;
    return at <= now ? at : 0;
  };
  // A change to task tools alone leaves messaging-only clients unaffected.
  const messaging = Math.max(...[
    'protocols/mcp', 'protocols/ask', 'core/ask', 'core/ask-status', 'core/forum', 'core/live', 'core/receive',
    'core/routing', 'core/scopes', 'core/db', 'core/work-routes', 'core/refusals'
  ].map(changed));
  const full = Math.max(messaging, ...[
    'protocols/work', 'protocols/tasks', 'core/work', 'core/work-notices', 'core/tasks', 'core/brief', 'core/blindspots'
  ].map(changed));
  let messagesOnly = 0;
  const older = processes.filter(p => {
    if (!p.command?.includes('mcp') || !(p.started > 0 && p.started + 5000 < full)) return false; // ps can round start times.
    const { exe, script, args } = describeProcess(p);
    if (!['node', 'nodejs'].includes(exe) || args[0] !== 'mcp' || !isAbsolute(script) || relative(self, script) !== '') return false;
    if (args.length === 1) return true;
    if (p.started + 5000 >= messaging) return false;
    try {
      const { values } = parseArgs({ args: args.slice(1), options: { 'messages-only': { type: 'boolean' }, community: { type: 'string' } } });
      if (!values['messages-only']) return false;
    } catch { return false; }
    messagesOnly++;
    return true;
  });
  if (!older.length) return;
  const byId = new Map(processes.map(p => [p.pid, p])), hosts = new Map(agents.map(a => [a.pid, a])), apps = new Set();
  for (const p of older) {
    const host = lineOf(byId, p.pid).slice(1).map(q => hosts.get(q.pid)).find(Boolean);
    if (host?.sure && !host.hidden && BUILT_IN.some(h => h.id === host.harness && h.label === host.label)) apps.add(host.label);
  }
  return { count: older.length, messagesOnly, apps: [...apps].sort() };
}

/** Fills in a command from harnesses.yaml. The word before "{env}" is repeated for each variable. */
const fill = (words, env, server) => words.flatMap((word, i) => word === '{env}' ? [] : word === '{server}' ? server : words[i + 1] === '{env}' ? Object.entries(env).flatMap(([key, value]) => [word, `${key}=${value}`]) : [word]);

/** A program with a command for its own MCP servers. Null when it is not installed or does not answer, because then nothing can be added to it. */
async function byCommand({ command, check, settings = [], add }, { label, path, cwd, env, server, home }) {
  let file, first, connected;
  try { [file, ...first] = findCommand(command, { path }); } catch (error) { if (!/^Cannot find/.test(error.message)) console.error(`agentmesh: ${label}: ${error.message}`); return null; }
  const call = args => run(file, [...first, ...args], { ...OPTIONS, cwd, env: { ...process.env, PATH: path } });
  try {
    const { stdout, stderr } = await call(check);
    connected = check[0] !== '--version' && /\bagentmesh\b/.test(stdout + stderr);
    // OpenCode 1 writes global settings by default and rejects --global. In 2 the flag is required.
    if (command === 'opencode' && /^(?:opencode\s+)?v?1\.\d+\./im.test(stdout.trim())) add = add.filter(arg => arg !== '--global');
  } catch (error) {
    if (error.code === 'ENOENT') return null; // Not installed. Only Windows finds that out before.
    if (typeof error.code !== 'number') { console.error(`agentmesh: ${label} did not answer: ${error.message.split('\n', 1)[0]}`); return null; }
    connected = false; // It says so with an exit code when there is no such server.
  }
  if (command === 'opencode') {
    // A separately selected home must not inherit the host account's configuration files.
    const profile = home === homedir() ? process.env : {};
    const dirs = [join(profile.XDG_CONFIG_HOME || join(home, '.config'), 'opencode'), profile.OPENCODE_CONFIG_DIR].filter(Boolean);
    settings = settings.flatMap(file => file.startsWith('~/.config/opencode/') ? dirs.map(dir => join(dir, file.slice('~/.config/opencode/'.length))) : [file]);
    if (profile.OPENCODE_CONFIG) settings.push(profile.OPENCODE_CONFIG);
  }
  connected ||= settings.map(file => file.replace(/^~/, () => home)).some(file => existsSync(file) && /"agentmesh"\s*:/.test(readFileSync(file, 'utf8')));
  return { connected, connect: async () => { await call(fill(add, env, server)); } };
}

/** A program with a JSON file for its MCP servers. Its folder shows that it is installed. The first change keeps a copy of the file. */
function byFile({ file: where, extra }, { env, server: [command, ...args], home }) {
  const named = where.replace(/^~/, () => home), folder = join(home, where.split('/')[1]);
  if (!existsSync(folder)) return null;
  const file = existsSync(named) ? realpathSync(named) : named; // It may be a link into a folder with the owner's dotfiles, and has to stay one.
  const text = existsSync(file) ? readFileSync(file, 'utf8') : null, entry = { ...extra, command, args, env };
  let settings = null;
  try { settings = text?.trim() ? JSON.parse(text.replace(/^\uFEFF/, '')) : {}; } catch (error) { console.error(`agentmesh: ${where} is not plain JSON (${error.name})`); }
  const usable = settings && typeof settings === 'object' && !Array.isArray(settings);
  return { connected: Boolean(usable && settings.mcpServers?.agentmesh), connect: async () => {
    if (!usable) throw new Error(`${where} has comments or a mistake in it, so it was left as it is. Add this under "mcpServers" yourself: "agentmesh": ${JSON.stringify(entry)}`);
    if (text !== null && !existsSync(`${file}.before-agentmesh`)) copyFileSync(file, `${file}.before-agentmesh`);
    mkdirSync(dirname(file), { recursive: true });
    const draft = `${file}.${process.pid}.tmp`;
    writeFileSync(draft, `${JSON.stringify({ ...settings, mcpServers: { ...settings.mcpServers, agentmesh: entry } }, null, 2)}\n`, { mode: text === null ? 0o600 : statSync(file).mode & 0o777 });
    renameSync(draft, file);
  } };
}

/** How to connect a program: its own way, or that of another program that shares its settings. */
export const recipeOf = (harness, list = BUILT_IN) => { const own = list.find(h => h.id === harness); return own?.connect ? own : own && list.find(h => h.group === own.group && h.connect) || null; };

/** The programs that are installed here and can be connected: [{ harness, agent, label, connected, connect }]. agent is the name its sensor reports under. only: just the one that this program uses. */
export async function installedPrograms(self, { path = process.env.PATH, meshHome = process.env.AGENTMESH_HOME, cwd = homedir(), home = homedir(), list = BUILT_IN, only = null } = {}) {
  const wanted = only ? [recipeOf(only, list)].filter(Boolean) : list.filter((h, i) => h.connect && !list.slice(0, i).some(other => other.connect?.file && other.connect.file === h.connect.file));
  const found = await Promise.all(wanted.map(async h => {
    const label = h.connect.label ?? h.label, about = { label, path, cwd, home, env: envOf(meshHome), server: ['node', self, 'mcp'] }, way = h.connect.file ? byFile(h.connect, about) : await byCommand(h.connect, about);
    return way && { harness: h.id, agent: h.group, label, ...way };
  }));
  return found.filter(Boolean);
}

/** True for a copy that npx runs. npm deletes those, so no agent may be told to use one. */
export const isTemporary = self => /[\\/]_npx[\\/]/.test(self);

const manifest = folder => JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'));

/** npm install -g would silently detach a developer's linked checkout. */
export function installationTarget(root, name) {
  if (!isAbsolute(root) || isTemporary(root)) throw new Error('Choose a persistent npm global directory before connecting clients.');
  const target = join(root, ...name.split('/'));
  if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`AgentMesh is linked to ${readlinkSync(target)}. Run "agentmesh up" from that checkout, or use "npm unlink --global ${name}" before switching to this release.`);
  }
  return target;
}

/** Never hand MCP clients a different build, even when two revisions carry the same version number. */
export function installedCopy(folder, target) {
  const expected = manifest(folder), installed = manifest(target), cli = join(target, 'bin', 'agentmesh.mjs');
  const mismatch = new Error(`The global copy differs from ${expected.name}@${expected.version}. Check "npm root --global" before connecting clients.`);
  if (installed.name !== expected.name || installed.version !== expected.version || isTemporary(realpathSync(cli))) throw mismatch;
  for (const dir of ['bin', 'src']) {
    for (const name of readdirSync(join(folder, dir), { recursive: true })) {
      const file = join(folder, dir, name);
      if (statSync(file).isFile() && !readFileSync(file).equals(readFileSync(join(target, dir, name)))) throw mismatch;
    }
  }
  return cli;
}

/** Installs the package in `folder` for good, in the version that is running. Returns the path of the installed command. */
export async function installForGood(folder, { npm = process.env.npm_execpath } = {}) {
  if (!npm) throw new Error('Cannot find npm. Install AgentMesh with "npm install -g" and run "agentmesh up" again');
  const call = (args, cwd) => run(process.execPath, [npm, ...args], { ...OPTIONS, timeout: 5 * 60_000, cwd, env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_(?:package|lifecycle|command|config_(?:package|call|yes))/i.test(key))) }); // Those belong to the npx that runs this.
  const box = mkdtempSync(join(tmpdir(), 'agentmesh-'));
  try {
    const target = installationTarget((await call(['root', '--global'], box)).stdout.trim(), manifest(folder).name);
    await call(['pack', folder, '--pack-destination', box], box);
    await call(['install', '--global', '--no-audit', '--no-fund', join(box, readdirSync(box).find(file => file.endsWith('.tgz')))], box);
    return installedCopy(folder, target);
  } finally { rmSync(box, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}
export const packageOf = self => dirname(dirname(self));
