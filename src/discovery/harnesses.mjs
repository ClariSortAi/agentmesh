// Which running programs are agents. Everything here works on the list of processes alone and reads no files.
import { basename } from 'node:path';
import { BUILT_IN } from './signatures.mjs';

const SLACK = 5000; // Start times are rounded, and on Linux they can shift by a second between two lists.
const INTERPRETER = /^(?:node|nodejs|bun|deno|pythonw?[\d.]*|pyw?)$/;
const LAUNCHER = /^(?:cmd|sh|bash|zsh|fish|dash|pwsh|powershell|conhost|env|npm|npx|uv|uvx|wscript|cscript|tmux(?:: server)?|screen)$/;
const DESKTOP = /^(?:explorer|sihost|services|svchost|taskeng|taskhostw|wininit|winlogon|system|launchd|systemd|init|login|sshd|windowsterminal|openconsole|terminal|iterm2|wezterm-gui|alacritty|kitty|gnome-terminal-server|konsole)$/; // They start everything, so having an MCP server below them says nothing.
const BROWSER = /^(?:firefox|chrome|google chrome|chromium|msedge|microsoft edge|brave|brave browser|safari|opera|vivaldi|arc|zen)$/; // Their add-ons use MCP servers as helpers.
const HUB = /\bagentmesh(?:\.mjs)?["']?\s+(?:start|up|worker)\b/, MESH_MCP = /\bagentmesh(?:\.mjs)?["']?\s+mcp\b/;

const fileName = path => basename(path.replaceAll('\\', '/')).replace(/\.(?:exe|cmd|bat|com|[cm]?js|py)$/i, '').toLowerCase();
const words = command => [...command.matchAll(/"([^"]*)"|(\S+)/g)].map(([, quoted, plain]) => quoted ?? plain);

const CODE = /^(?:-[A-Za-z]*[cep]|--(?:eval|print))$/, FILE = /\.(?:[cm]?[jt]sx?|pyw?)$|^(?:[a-z]:|\.{0,2})[\\/]/i;
/**
 * What a process runs: { exe, script, args, first }. For "node --flag tool.js go" the script is tool.js, and first is "go". A script can give an
 * agent its name, so neither code on the command line nor a word after an unknown option counts as one: that could be a secret.
 */
export function describeProcess({ name, path, command }) {
  const exe = fileName(path || name || words(command)[0] || ''), start = path && command.toLowerCase().startsWith(path.toLowerCase()) ? command.slice(path.length) : null; // ps does not quote a path with spaces.
  let args = start === null ? words(command).slice(1) : words(start), script = '';
  if (INTERPRETER.test(exe)) {
    const at = args.findIndex((arg, i) => args[i - 1] === '-m' || CODE.test(args[i - 1]) || !arg.startsWith('-') && (FILE.test(arg) || !args[i - 1]?.startsWith('-')));
    if (at >= 0) { script = CODE.test(args[at - 1]) ? '' : args[at]; args = args.slice(at + 1); }
  }
  return { exe, script, args, first: args.find(arg => !arg.startsWith('-')) ?? '' };
}

const custom = ({ name, match, label }) => ({ id: name, label: label ?? name, group: name, prefix: name, line: new RegExp(match, 'i'), not: [], run: [] });

/** Whether a process is this program, whatever it is doing. */
const isProgram = (h, p, about) => h.line ? h.line.test(p.command) : Boolean(h.app?.test(p.path) || h.exe?.test(about.exe) || about.script && (h.script?.test(about.script) || h.exe?.test(fileName(about.script))));
const isSessionOf = (h, about) => (!h.args || h.args.test(about.args.join(' '))) && !h.not.includes(about.first);

/** The process and everything above it, the nearest first. A parent that began after its child only has the number of the real one, which is gone. */
export function lineOf(processes, pid) {
  const byId = processes instanceof Map ? processes : new Map(processes.map(p => [p.pid, p])), line = [];
  for (let p = byId.get(pid); p && !line.includes(p); ) {
    line.push(p);
    const up = byId.get(p.ppid);
    p = up && up.started <= p.started + SLACK ? up : null;
  }
  return line;
}

const isMcpServer = ({ script, args }) => [script, ...args].some(word => /(?:^|[-_@/\\.])mcp(?:[-_@/\\.]|$)/i.test(word));

const AGENT_WORD = /(?:^|[-_.@/ ])(?:agents?|agentic|copilot|gpt|llm|claude|codex|gemini|grok|qwen|deepseek)(?:[-_.@/ ]|$)/i;
const OTHER_AGENT = /(?:^|[-_./ ])(?:ssh|gpg|pgp|gcr|pinentry|polkit|policykit|kwallet|keyring|key|session|user|update|updater|sync|backup|launch|login|print|audio|media|network|vpn|security|telemetry|crash|remote|host|guest|vm|qemu|spice|ssm|datadog|trace|monitoring|metrics|zabbix|telegraf|puppet|chef|salt|consul|vault|nomad|buildkite|compute|build|deploy|runner|collector|bamboo|teamcity|jenkins|azure|pipelines|docker|portainer|nx)[-_. ]?agents?(?:[-_. ]|$)/i; // "Agent" has long been a word for programs that do something in the background.
const TOOL = /language-?server|(?:^|[-_./ ])(?:lsp|proxy|statusline|installer|setup|uninstall|crashpad)(?:[-_./ ]|$)/i; // They belong to an agent, but are not one.
const SYSTEM_PATH = /^(?:[a-z]:\\windows\\|[a-z]:\\programdata\\|[a-z]:\\program files(?: \(x86\))?\\common files\\|\/system\/|\/library\/|\/usr\/(?:lib|libexec|sbin)\/|\/lib\/|\/sbin\/)/i;
const PLAIN = /^(?:index|main|__main__|cli|app|server|start|run|bot|src|dist|bin|lib|build)$/i;

const sounds = name => AGENT_WORD.test(name) && !OTHER_AGENT.test(name) && !TOOL.test(name);
/** The name of a program that sounds like an agent, or null. For a script that is its package, its file or the folder it is in. */
function agentName(p, { exe, script }) {
  if (!p.path && !script) return null; // A program of somebody else, or of the system.
  if (!script) return !SYSTEM_PATH.test(p.path) && sounds(exe) ? exe : null;
  const parts = script.replaceAll('\\', '/').split('/').filter(Boolean), at = parts.lastIndexOf('node_modules');
  const name = at >= 0 && parts[at + 1] !== '.bin' ? parts.slice(at + 1, parts[at + 1]?.startsWith('@') ? at + 3 : at + 2).join('/') : [...parts.slice(0, -1).filter(part => !PLAIN.test(part)).slice(-1), fileName(parts.at(-1) ?? '')].reverse().find(part => !PLAIN.test(part)) ?? '';
  return sounds(name) ? name : null;
}
const slug = text => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24).replace(/-+$/, '') || 'program';

/**
 * The agents in a list of processes: [{ pid, started, harness, label, prefix, one, headless, sure, why }].
 * isSession(process) says whether Claude Code recorded a session of its own for a process, which counts even when another session started it.
 * ports are the [{ port, pid }] that programs listen on. recent maps the id of a known program to the time its files last changed.
 * sure is false for a program that may be an agent, and why says what speaks for it. It is offered to the owner, and never joins by itself.
 */
export function findAgents(processes, { harnesses = [], known: list = BUILT_IN, ignore = [], isSession = () => false, ports = [], recent = new Map() } = {}) {
  const byId = new Map(processes.map(p => [p.pid, p])), all = [...harnesses.map(custom), ...list], found = [], known = new Map(), about = new Map(), busy = new Set(); // busy: a known program that does something else, such as signing in.
  for (const p of processes) {
    about.set(p.pid, describeProcess(p));
    const facts = about.get(p.pid), mine = /\s--type=/.test(p.command) ? [] : all.filter(h => isProgram(h, p, facts)), harness = mine.find(h => isSessionOf(h, facts)); // The first are the helper processes of a desktop app.
    if (harness) known.set(p.pid, harness); else if (mine.length) busy.add(p.pid);
  }
  const add = (p, h, more) => { if (!ignore.includes(h.id)) found.push({ pid: p.pid, started: p.started, harness: h.id, label: h.label, prefix: h.prefix ?? h.id, one: h.one ?? null, headless: false, sure: true, why: null, ...more }); };
  const usesMesh = new Set(processes.filter(p => MESH_MCP.test(p.command)).flatMap(p => lineOf(byId, p.pid).slice(1).map(q => q.pid)));
  for (const [pid, h] of known) {
    const above = lineOf(byId, pid).slice(1);
    if (above.some(p => HUB.test(p.command))) continue; // Started by AgentMesh for a task or a message, so it is the work of an agent that is on the board already.
    if (above.some(p => known.get(p.pid)?.group === h.group) && !isSession(byId.get(pid))) continue;
    add(byId.get(pid), h, { headless: h.run.includes(about.get(pid).first), ...(h.possible && !usesMesh.has(pid) && { sure: false, why: h.possible }) });
  }
  const covered = line => line.some(q => known.has(q.pid) || busy.has(q.pid) || HUB.test(q.command)), hosts = new Map(), isService = line => line.some(q => about.get(q.pid).exe === 'services');
  for (const p of processes) {
    if (!isMcpServer(about.get(p.pid))) continue;
    const line = lineOf(byId, p.pid);
    if (covered(line)) continue;
    const host = line.slice(1).find(q => { const { exe } = about.get(q.pid); return !LAUNCHER.test(exe) && !INTERPRETER.test(exe); });
    if (host && !DESKTOP.test(about.get(host.pid).exe) && !BROWSER.test(about.get(host.pid).exe)) hosts.set(host.pid, { sure: hosts.get(host.pid)?.sure || MESH_MCP.test(p.command), why: 'It uses an MCP server' });
  }
  for (const p of processes) {
    const facts = about.get(p.pid), name = hosts.has(p.pid) || LAUNCHER.test(facts.exe) || isMcpServer(facts) || /\s--type=/.test(p.command) ? null : agentName(p, facts);
    if (name) { const line = lineOf(byId, p.pid); if (!covered(line) && !isService(line)) hosts.set(p.pid, { sure: usesMesh.has(p.pid), why: 'Its name sounds like an agent', name }); }
  }
  for (const [pid, { sure, why, name }] of hosts) {
    const p = byId.get(pid), id = slug(name ?? about.get(pid).exe);
    if (!lineOf(byId, pid).slice(1).some(q => hosts.has(q.pid))) add(p, { id, label: (name ?? fileName(p.path || p.name)).replace(/^./, c => c.toUpperCase()) }, { sure, why: sure ? null : why });
  }
  for (const h of list) { // What cannot be recognized by its program: in a container, in WSL, behind a tunnel or inside an editor.
    if (found.some(a => a.harness === h.id) || [...known.values()].some(other => other.group === h.group)) continue;
    const door = h.port && ports.find(({ port, pid }) => port === h.port && byId.has(pid) && !covered(lineOf(byId, pid)));
    if (door) { add(byId.get(door.pid), { ...h, one: h.one ?? h.id }, { sure: false, why: `Something listens on port ${h.port}, where ${h.label} usually is` }); continue; }
    const editor = recent.has(h.id) && processes.filter(p => h.host.includes(about.get(p.pid).exe)).sort((a, b) => a.started - b.started)[0];
    if (editor) add(editor, h, { sure: false, why: h.possible ?? 'Its files changed a moment ago' });
  }
  return found;
}
