// Connects the agent programs that are installed here: with their own command where they have one, and otherwise in their settings file. harnesses.yaml says how.
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { findCommand } from '../core/process.mjs';
import { BUILT_IN } from './signatures.mjs';

const run = promisify(execFile), OPTIONS = { windowsHide: true, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 };

const envOf = meshHome => ({ AGENTMESH_AGENT: 'auto', ...(meshHome && { AGENTMESH_HOME: meshHome }) }); // Each session finds out its own name.

/** Fills in a command from harnesses.yaml. The word before "{env}" is repeated for each variable. */
const fill = (words, env, server) => words.flatMap((word, i) => word === '{env}' ? [] : word === '{server}' ? server : words[i + 1] === '{env}' ? Object.entries(env).flatMap(([key, value]) => [word, `${key}=${value}`]) : [word]);

/** A program with a command for its own MCP servers. Null when it is not installed or does not answer, because then nothing can be added to it. */
async function byCommand({ command, check, settings = [], add }, { label, path, cwd, env, server, home }) {
  let file, first, connected;
  try { [file, ...first] = findCommand(command, { path }); } catch (error) { if (!/^Cannot find/.test(error.message)) console.error(`agentmesh: ${label}: ${error.message}`); return null; }
  const call = args => run(file, [...first, ...args], { ...OPTIONS, cwd, env: { ...process.env, PATH: path } });
  try { const { stdout, stderr } = await call(check); connected = /\bagentmesh\b/.test(stdout + stderr); } catch (error) {
    if (error.code === 'ENOENT') return null; // Not installed. Only Windows finds that out before.
    if (typeof error.code !== 'number') { console.error(`agentmesh: ${label} did not answer: ${error.message.split('\n', 1)[0]}`); return null; }
    connected = false; // It says so with an exit code when there is no such server.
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

/** Installs the package in `folder` for good, in the version that is running. Returns the path of the installed command. */
export async function installForGood(folder, { npm = process.env.npm_execpath } = {}) {
  if (!npm) throw new Error('Cannot find npm. Install AgentMesh with "npm install -g" and run "agentmesh up" again');
  const call = (args, cwd) => run(process.execPath, [npm, ...args], { ...OPTIONS, timeout: 5 * 60_000, cwd, env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_(?:package|lifecycle|command|config_(?:package|call|yes))/i.test(key))) }); // Those belong to the npx that runs this.
  const box = mkdtempSync(join(tmpdir(), 'agentmesh-'));
  try {
    await call(['pack', folder, '--pack-destination', box], box);
    await call(['install', '--global', '--no-audit', '--no-fund', join(box, readdirSync(box).find(file => file.endsWith('.tgz')))], box);
    const { name } = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'));
    return join((await call(['root', '--global'], box)).stdout.trim(), ...name.split('/'), 'bin', 'agentmesh.mjs');
  } finally { rmSync(box, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}
export const packageOf = self => dirname(dirname(self));
