// Connects the agent programs that are installed here, with the command each of them has for that. No settings file is edited by hand.
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { findCommand } from '../core/process.mjs';

const run = promisify(execFile), OPTIONS = { windowsHide: true, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 };

/** agent is the name it gets on the board. shows says whether the output of `check` means that it is connected. */
const PROGRAMS = [
  { agent: 'claude-code', label: 'Claude Code', command: 'claude', check: ['mcp', 'get', 'agentmesh'], add: (env, line) => ['mcp', 'add', '--scope', 'user', 'agentmesh', ...env('auto').flatMap(pair => ['-e', pair]), '--', ...line] }, // Each session finds out its own name.
  { agent: 'codex', label: 'Codex', command: 'codex', check: ['mcp', 'get', 'agentmesh'], add: (env, line) => ['mcp', 'add', 'agentmesh', ...env('codex').flatMap(pair => ['--env', pair]), '--', ...line] },
  { agent: 'antigravity', label: 'Google Antigravity', command: 'agy', check: ['mcp', 'list'], add: (env, line) => ['mcp', 'add', ...env('antigravity').flatMap(pair => ['--env', pair]), 'agentmesh', '--', ...line] },
  { agent: 'gemini', label: 'Gemini CLI', command: 'gemini', check: ['mcp', 'list'], add: (env, line) => ['mcp', 'add', ...env('gemini').flatMap(pair => ['-e', pair]), '--scope', 'user', 'agentmesh', ...line] }, // Its -e takes everything up to the next option.
];

/** The programs that are installed here: [{ agent, label, connected, connect }]. One that does not answer is left out, because nothing can be added to it. */
export async function installedPrograms(self, { path = process.env.PATH, meshHome = process.env.AGENTMESH_HOME, cwd = homedir() } = {}) {
  const env = name => [`AGENTMESH_AGENT=${name}`, ...(meshHome ? [`AGENTMESH_HOME=${meshHome}`] : [])], line = ['node', self, 'mcp'];
  const found = await Promise.all(PROGRAMS.map(async ({ agent, label, command, check, add }) => {
    let file, first;
    try { [file, ...first] = findCommand(command, { path }); } catch (error) { if (!/^Cannot find/.test(error.message)) console.error(`agentmesh: ${label}: ${error.message}`); return null; }
    const call = args => run(file, [...first, ...args], { ...OPTIONS, cwd, env: { ...process.env, PATH: path } });
    let connected;
    try { const { stdout, stderr } = await call(check); connected = /\bagentmesh\b/.test(stdout + stderr); } catch (error) {
      if (error.code === 'ENOENT') return null; // Not installed. Only Windows finds that out before.
      if (typeof error.code !== 'number') { console.error(`agentmesh: ${label} did not answer: ${error.message.split('\n', 1)[0]}`); return null; }
      connected = false; // It says so with an exit code when there is no such server.
    }
    return { agent, label, connected, connect: async () => { await call(add(env, line)); } };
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
