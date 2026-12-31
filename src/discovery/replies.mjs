// The installer only offers native clients with a signed-in account and a supported read-only reply mode.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { isMap, parseDocument } from 'yaml';
import { loadConfig, loadTokens, parseConfig } from '../core/config.mjs';
import { findCommand } from '../core/process.mjs';
import { signedIn } from '../drivers/interface.mjs';
import * as claude from '../drivers/claude-code.mjs';
import * as codex from '../drivers/codex.mjs';

const run = promisify(execFile);
const CLIENTS = {
  'claude-code': { label: 'Claude Code', command: 'claude', auth: ['auth', 'status', '--json'], signIn: 'claude auth login', available: claude.claudeReplyAvailable },
  codex: { label: 'Codex', command: 'codex', auth: ['login', 'status'], signIn: 'codex login', available: codex.codexReplyAvailable },
};

/** Keep account details and command output out of the log, including when the CLI exits unsuccessfully. */
async function probe({ command, auth, available }) {
  let file, first;
  try { [file, ...first] = findCommand(command); } catch (error) { return /^Cannot find/.test(error.message) ? 'missing' : 'unknown'; }
  try {
    const { stdout, stderr } = await run(file, [...first, ...auth], { cwd: homedir(), timeout: 15_000, maxBuffer: 128 * 1024, windowsHide: true, env: { ...process.env, NO_COLOR: '1' } });
    if (!signedIn(command, stdout, stderr)) return 'unsigned';
    return await available?.() ? 'ready' : 'unsupported';
  } catch (error) {
    if (error.code === 'ENOENT') return 'missing';
    return error.code === 1 ? 'unsigned' : 'unknown';
  }
}

// A name in a private room, an explicit route or an owner's settings already belongs to someone.
function reserved(config, tokens, agent) {
  return Object.hasOwn(config.agents, agent) || Object.hasOwn(tokens, agent) || Object.hasOwn(config.folders, agent)
    || config.communities.some(room => room.members?.includes(agent)) || config.discovery.names.some(entry => entry.name === agent)
    || config.discovery.ignore.includes(agent) || (agent === 'codex' && config.discovery.ignore.includes('codex-cli'))
    || config.discovery.harnesses.some(entry => entry.name === agent);
}

/** Checking status does not install tools, call a model or change settings. */
export async function replyOptions(home, inspect = probe) {
  if (existsSync(join(home, 'remote.json'))) return { ready: [], notes: ['This machine already reports to another hub. Set up replies on that hub.'] };
  const config = parseConfig(readFileSync(join(home, 'mesh.yaml'), 'utf8')), tokens = loadTokens(home);
  const options = await Promise.all(Object.entries(CLIENTS).map(async ([agent, client]) => {
    if (reserved(config, tokens, agent)) {
      if (config.agents[agent]?.driver && config.agents[agent]?.wake) return {};
      return { note: `${client.label} already has a name or settings here. Review ${agent} in mesh.yaml before enabling replies.` };
    }
    const result = await inspect(client);
    if (result === 'ready') return { agent, label: client.label };
    if (result === 'missing') return {};
    if (result === 'unsupported') return { note: `${client.label} needs a version with read-only replies. Update it and try again.` };
    if (result === 'unsigned') return { note: `Sign in with "${client.signIn}".` };
    return { note: `Check "${client.command} ${client.auth.join(' ')}" before enabling replies.` };
  }));
  return { ready: options.filter(option => option.agent), notes: options.map(option => option.note).filter(Boolean) };
}

/** Add only the clients just offered. The cutoff prevents a first start from running old unread mail. */
export function enableReplies(home, ready) {
  if (!ready.length) return;
  const file = realpathSync(join(home, 'mesh.yaml')), text = readFileSync(file, 'utf8'), config = parseConfig(text), tokens = loadTokens(home);
  const changed = 'Your settings changed during setup. Run "agentmesh up --auto-reply" again.';
  if (existsSync(join(home, 'remote.json')) || ready.some(({ agent }) => !Object.hasOwn(CLIENTS, agent) || reserved(config, tokens, agent))) throw new Error(changed);
  const doc = parseDocument(text);
  if (!isMap(doc.contents)) { doc.contents = doc.createNode({}); doc.contents.flow = false; }
  if (!doc.has('agents')) doc.set('agents', doc.createNode({}));
  const agents = doc.get('agents');
  if (!isMap(agents)) throw new Error('Keep your existing agents mapping and set up replies manually in mesh.yaml.');
  agents.flow = false;
  const wakeSince = Date.now();
  for (const { agent } of ready) {
    const entry = doc.createNode({ tier: 0, driver: agent, minutes: 5, wake: true, repliesOnly: true, wakeSince });
    entry.flow = true;
    agents.set(agent, entry);
  }
  const next = doc.toString({ lineWidth: 0 });
  parseConfig(next, file);
  const draft = `${file}.${process.pid}.tmp`;
  writeFileSync(draft, next, { flag: 'wx', mode: statSync(file).mode & 0o777 });
  try {
    if (readFileSync(file, 'utf8') !== text) throw new Error(changed);
    renameSync(draft, file);
  } catch (error) { unlinkSync(draft); throw error; }
}

/** Consent to install client tools (--yes) never covers model use. An empty answer is a refusal. */
export async function offerReplies(home, { explicit, first, yes, confirm, print, inspect }) {
  if (!explicit && !first) return;
  const current = Object.values(loadConfig(home).agents).some(agent => agent.wake && agent.driver);
  if (!explicit && (yes || !confirm)) {
    if (!current) print('To allow automatic replies with your model quota, use "agentmesh up --auto-reply".');
    return;
  }
  if (process.env.AGENTMESH_AGENT || process.env.AGENTMESH_SELF) return print('Run "agentmesh up --auto-reply" from your own terminal to allow automatic replies.');
  const { ready, notes } = await replyOptions(home, inspect);
  if (!ready.length) {
    if (!current) print('Automatic replies are off.');
    if (notes.length) print(notes.join(' '));
    else if (!current) print('Install and sign in to Claude Code or Codex.');
    if (!current && !existsSync(join(home, 'remote.json'))) print('When the hub is idle, stop it and run "agentmesh up --auto-reply".');
    return;
  }
  if (notes.length) print(notes.join(' '));
  const labels = ready.map(client => client.label).join(' and ');
  if (!explicit && !await confirm(`Allow ${labels} to answer new messages automatically in read-only mode? Each answer uses your model quota.`, false)) {
    return print('To enable automatic replies later, run "agentmesh up --auto-reply".');
  }
  enableReplies(home, ready);
  print(`Automatic replies configured for ${ready.map(client => client.agent).join(', ')}. Each reply uses your model quota. Set wake: false in mesh.yaml and restart to turn them off.`);
}
