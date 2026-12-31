// Only offer a signed-in client that can isolate a reply. Adding a driver never expands an existing grant.
import { existsSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { isMap, parseDocument } from 'yaml';
import { loadConfig, loadTokens, parseConfig } from '../core/config.mjs';
import { findCommand } from '../core/process.mjs';
import { piModel } from '../drivers/native-pi.mjs';
import { loadDrivers } from '../drivers/worker.mjs';

const DEFAULTS = [{ agent: 'claude-code' }, { agent: 'codex' }];
const CLIENTS = {
  'claude-code': { label: 'Claude Code', command: 'claude', signIn: 'Sign in with "claude auth login".' },
  codex: { label: 'Codex', command: 'codex', harness: 'codex-cli', signIn: 'Sign in with "codex login".' },
  hermes: { label: 'Hermes', command: 'hermes', harness: 'hermes-cli', driver: 'native-hermes', signIn: 'Check the selected model and Codex subscription with "hermes status".' },
  antigravity: { label: 'Antigravity', command: 'agy', harness: 'agy', driver: 'native-antigravity', model: 'gemini-4-neon-high', signIn: 'Check Antigravity sign-in, Gemini quota and access to gemini-4-neon-high.' },
  pi: { label: 'Pi', command: 'pi', driver: 'native-pi', signIn: 'Check Pi sign-in and the exact provider/model with "pi --list-models".' },
};

/** Validate the whole list before up can install anything or init can write to a new home. */
export function replySelection(values, automatic) {
  if (!values) return;
  if (automatic) throw new Error('Choose either --auto-reply or --reply-with. Include codex and claude-code in your list to select them too.');
  if (values.length !== 1) throw new Error('Use --reply-with once with a comma-separated list.');
  const seen = new Set();
  return values[0].split(',').map(item => {
    const [agent, ...options] = item.trim().split('=');
    if (!Object.hasOwn(CLIENTS, agent)) throw new Error('For --reply-with, list one or more of codex, claude-code, hermes, antigravity, pi=provider/model. Separate names with commas.');
    if (seen.has(agent)) throw new Error(`List ${agent} only once in --reply-with.`);
    seen.add(agent);
    if (agent === 'pi') {
      if (options.length !== 1 || !piModel(options[0])) throw new Error('Pi needs an exact provider/model. Use --reply-with pi=provider/model.');
      return { agent, model: options[0] };
    }
    if (options.length) throw new Error(`Use "${agent}" without a model in --reply-with. Only Pi takes a provider/model.`);
    return { agent };
  });
}

function settingsFor({ agent, model, profile }) {
  const client = CLIENTS[agent];
  const settings = { tier: 0, driver: client.driver ?? agent, minutes: 5, wake: true, repliesOnly: true };
  if (agent === 'pi') settings.model = model;
  if (agent === 'hermes' && model && profile) Object.assign(settings, { model, profile });
  if (client.model) settings.model = client.model;
  return settings;
}

/** Use the worker's own readiness checks. Never log account details or CLI output. */
async function probe({ command, driver }) {
  if (process.platform !== 'win32' && !process.env.PATH?.split(delimiter).some(dir => existsSync(join(dir, command)))) return 'missing';
  try { findCommand(command); } catch (error) { return /^Cannot find/.test(error.message) ? 'missing' : 'unsupported'; }
  if (!await driver.replyAvailable()) return 'unsupported';
  return await driver.signedIn() ? 'ready' : 'unsigned';
}

// A name in a private room, an explicit route or an owner's settings already belongs to someone.
function reserved(config, tokens, agent) {
  return Object.hasOwn(config.agents, agent) || Object.hasOwn(tokens, agent) || Object.hasOwn(config.folders, agent)
    || config.communities.some(room => room.members?.includes(agent)) || config.discovery.names.some(entry => entry.name === agent)
    || config.discovery.ignore.includes(agent) || config.discovery.ignore.includes(CLIENTS[agent].harness)
    || config.discovery.harnesses.some(entry => entry.name === agent);
}

/** Checking status does not install tools, call a model or change settings. */
export async function replyOptions(home, inspect = probe, selected) {
  if (existsSync(join(home, 'remote.json'))) return { ready: [], notes: ['This machine already reports to another hub. Set up replies on that hub.'] };
  const config = parseConfig(readFileSync(join(home, 'mesh.yaml'), 'utf8')), tokens = loadTokens(home);
  const options = await Promise.all((selected ?? DEFAULTS).map(async choice => {
    const { agent } = choice, client = CLIENTS[agent];
    if (reserved(config, tokens, agent)) {
      if (selected) return { note: `Left ${agent} unchanged. This name is already in use or excluded. Check mesh.yaml before changing it.` };
      if (config.agents[agent]?.driver && config.agents[agent]?.wake) return {};
      return { note: `${client.label} already has a name or settings here. Review ${agent} in mesh.yaml before enabling replies.` };
    }
    const { driver } = loadDrivers({ agents: { [agent]: settingsFor(choice) } }, { home })[agent];
    const result = await inspect({ command: client.command, driver });
    if (result === 'ready') {
      const pinned = agent === 'hermes' ? { profile: driver.replyProfile, model: driver.replyModel } : {};
      if (agent === 'hermes' && (!pinned.profile || !pinned.model)) return { note: client.signIn };
      return { ...choice, ...pinned, label: client.label };
    }
    if (result === 'missing') return selected ? { note: `Install ${client.label} so "${client.command}" is on your PATH.` } : {};
    if (result === 'unsigned') return { note: client.signIn };
    return { note: `${client.label} could not verify isolated replies. Check the supported CLI versions in docs/workers.md.` };
  }));
  return { ready: options.filter(option => option.agent), notes: options.map(option => option.note).filter(Boolean) };
}

/** Add only the clients just offered. The cutoff prevents a first start from running old unread mail. */
export function enableReplies(home, ready) {
  if (!ready.length) return;
  const file = realpathSync(join(home, 'mesh.yaml')), text = readFileSync(file, 'utf8'), config = parseConfig(text), tokens = loadTokens(home);
  const changed = 'Your settings changed during setup. Repeat the same command to try again.';
  if (existsSync(join(home, 'remote.json')) || new Set(ready.map(r => r.agent)).size !== ready.length
    || ready.some(({ agent, model }) => !Object.hasOwn(CLIENTS, agent) || reserved(config, tokens, agent) || (agent === 'pi' && !piModel(model)))) throw new Error(changed);
  const doc = parseDocument(text);
  if (!isMap(doc.contents)) { doc.contents = doc.createNode({}); doc.contents.flow = false; }
  if (!doc.has('agents')) doc.set('agents', doc.createNode({}));
  const agents = doc.get('agents');
  if (!isMap(agents)) throw new Error('Keep your existing agents mapping and set up replies manually in mesh.yaml.');
  agents.flow = false;
  const wakeSince = Date.now();
  for (const choice of ready) {
    const entry = doc.createNode({ ...settingsFor(choice), wakeSince });
    entry.flow = true;
    agents.set(choice.agent, entry);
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
export async function offerReplies(home, { explicit, selected, first, yes, confirm, print, inspect }) {
  explicit ||= !!selected;
  if (!explicit && !first) return;
  const current = Object.values(loadConfig(home).agents).some(agent => agent.wake && agent.driver);
  if (!explicit && (yes || !confirm)) {
    if (!current) print('To allow automatic replies with your model quota, use "agentmesh up --auto-reply".');
    return;
  }
  if (process.env.AGENTMESH_AGENT || process.env.AGENTMESH_SELF) return print('To enable automatic replies, repeat this command from your own terminal.');
  const { ready, notes } = await replyOptions(home, inspect, selected);
  if (!ready.length) {
    if (!current) print('Automatic replies are off.');
    if (notes.length) print(notes.join(' '));
    else if (!current) print('Install and sign in to Claude Code or Codex.');
    if (!current && !existsSync(join(home, 'remote.json'))) print(selected ? 'When the hub is idle, stop it and repeat your --reply-with command.' : 'When the hub is idle, stop it and run "agentmesh up --auto-reply".');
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
