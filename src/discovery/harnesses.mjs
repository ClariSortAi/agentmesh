// Which running programs are agents. Everything here works on the list of processes alone and reads no files.
import { basename } from 'node:path';

const SLACK = 5000; // Start times are rounded, and on Linux they can shift by a second between two lists.
const INTERPRETER = /^(?:node|nodejs|bun|deno|pythonw?[\d.]*|pyw?)$/;
const LAUNCHER = /^(?:cmd|sh|bash|zsh|fish|dash|pwsh|powershell|conhost|env|npm|npx|uv|uvx|wscript|cscript|tmux(?:: server)?|screen)$/;
const DESKTOP = /^(?:explorer|sihost|services|svchost|taskeng|taskhostw|wininit|winlogon|system|launchd|systemd|init|login|sshd|windowsterminal|openconsole|terminal|iterm2|wezterm-gui|alacritty|kitty|gnome-terminal-server|konsole)$/; // They start everything, so having an MCP server below them says nothing.
const HUB = /\bagentmesh(?:\.mjs)?["']?\s+(?:start|up|worker)\b/, MESH_MCP = /\bagentmesh(?:\.mjs)?["']?\s+mcp\b/;

const mac = app => `[\\\\/]${app}\\.app[\\\\/]Contents[\\\\/]MacOS[\\\\/]`;
const cli = (id, label, packages = null) => ({ id, label, group: id, prefix: id, exe: new RegExp(`^${id}$`), script: packages && new RegExp(`[\\\\/](?:${packages})[\\\\/]`) });

/**
 * The programs AgentMesh knows, the most specific first. `app` is compared with the path of the program, `exe` with its file name, `script` with what an
 * interpreter runs, `needs` with the arguments, and `not` with the first of them. `one` means that the whole app is one agent, and gives its name.
 * Two entries of one group are one agent when one started the other.
 */
export const HARNESSES = [
  { id: 'claude-desktop', label: 'Claude Desktop', group: 'claude-desktop', one: 'claude-desktop', app: new RegExp(`[\\\\/]WindowsApps[\\\\/]Claude_[^\\\\/]*[\\\\/]|[\\\\/]AnthropicClaude[\\\\/]|${mac('Claude')}`, 'i') },
  { ...cli('claude', 'Claude Code', '@anthropic-ai[\\\\/]claude-code'), id: 'claude-code', group: 'claude-code', not: /^(?:mcp|update|upgrade|doctor|install|config|setup-token|auth|plugin|plugins)$/ },
  { id: 'codex', label: 'Codex app', group: 'codex', one: 'codex', app: new RegExp(`[\\\\/]WindowsApps[\\\\/]OpenAI\\.Codex_[^\\\\/]*[\\\\/]app[\\\\/][^\\\\/]+\\.exe$|${mac('Codex')}`, 'i') },
  { ...cli('codex', 'Codex', '@openai[\\\\/]codex'), id: 'codex-cli', exe: /^codex(?:-(?:x86_64|aarch64)-[\w-]+)?$/, not: /^(?:mcp|mcp-server|login|logout|sandbox|completion|apply|features)$/ },
  { id: 'antigravity', label: 'Google Antigravity', group: 'antigravity', one: 'antigravity', exe: /^antigravity$/, app: new RegExp(mac('Antigravity'), 'i') },
  { ...cli('agy', 'Antigravity CLI'), group: 'antigravity', not: /^(?:mcp|update|login|logout)$/ },
  { id: 'hermes', label: 'Hermes', group: 'hermes', one: 'hermes', exe: /^hermes$/, script: /^hermes_cli(?:\.main)?$|[\\/]hermes(?:\.exe)?$/, needs: /\bgateway\b/ },
  { ...cli('hermes', 'Hermes'), id: 'hermes-cli', script: /^hermes_cli(?:\.main)?$/, not: /^(?:mcp|cron|config|update|doctor|login|setup)$/ },
  { id: 'muse', label: 'Muse', group: 'muse', one: 'muse', app: new RegExp(`[\\\\/]Facebook\\.Muse_[^\\\\/]*[\\\\/]Muse\\.Root\\.exe$|${mac('Muse')}`, 'i') },
  { id: 'grok-bot', label: 'Grok Bot', group: 'grok-bot', one: 'grok-bot', exe: /^grok bot$/, app: new RegExp(mac('Grok Bot'), 'i') },
  cli('grok', 'Grok CLI'), cli('gemini', 'Gemini CLI', '@google[\\\\/]gemini-cli'), cli('opencode', 'OpenCode', 'opencode-ai|@opencode[\\\\/]cli'), cli('goose', 'Goose'), cli('aider', 'Aider', 'aider'),
  cli('amp', 'Amp', '@sourcegraph[\\\\/]amp'), cli('copilot', 'GitHub Copilot CLI', '@github[\\\\/]copilot'), cli('qwen', 'Qwen Code', '@qwen-code[\\\\/]qwen-code'), cli('crush', 'Crush', '@charmland[\\\\/]crush'),
  cli('cursor-agent', 'Cursor CLI'), cli('droid', 'Droid'), cli('kiro-cli', 'Kiro CLI'), cli('openclaw', 'OpenClaw', 'openclaw'), cli('auggie', 'Auggie', '@augmentcode[\\\\/]auggie'), cli('kimi', 'Kimi CLI'),
];

const fileName = path => basename(path.replaceAll('\\', '/')).replace(/\.(?:exe|cmd|bat|com|[cm]?js|py)$/i, '').toLowerCase();
const words = command => [...command.matchAll(/"([^"]*)"|(\S+)/g)].map(([, quoted, plain]) => quoted ?? plain);

/** What a process runs: { exe, script, args, first }. For "node --flag tool.js go" the script is tool.js, and first is "go". */
export function describeProcess({ name, path, command }) {
  const exe = fileName(path || name || words(command)[0] || ''), start = path && command.toLowerCase().startsWith(path.toLowerCase()) ? command.slice(path.length) : null; // ps does not quote a path with spaces.
  let args = start === null ? words(command).slice(1) : words(start), script = '';
  if (INTERPRETER.test(exe)) {
    const at = args.findIndex((arg, i) => !arg.startsWith('-') || args[i - 1] === '-m');
    if (at >= 0) { script = args[at]; args = args.slice(at + 1); }
  }
  return { exe, script, args, first: args.find(arg => !arg.startsWith('-')) ?? '' };
}

const custom = ({ name, match, label }) => ({ id: name, label: label ?? name, group: name, prefix: name, line: new RegExp(match, 'i') });

function harnessOf(p, about, list) {
  return list.find(h => {
    if (h.line) return h.line.test(p.command);
    const known = h.app?.test(p.path) || h.exe?.test(about.exe) || about.script && (h.script?.test(about.script) || h.exe?.test(fileName(about.script)));
    return known && (!h.needs || h.needs.test(about.args.join(' '))) && !h.not?.test(about.first);
  });
}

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

/**
 * The agents in a list of processes: [{ pid, started, harness, label, prefix, one, headless, sure }].
 * isSession(process) says whether Claude Code recorded a session of its own for a process, which counts even when another session started it.
 * sure is false for a program that is only known to use an MCP server. It is offered to the owner, and never joins by itself.
 */
export function findAgents(processes, { harnesses = [], ignore = [], isSession = () => false } = {}) {
  const byId = new Map(processes.map(p => [p.pid, p])), all = [...harnesses.map(custom), ...HARNESSES], found = [], known = new Map(), about = new Map();
  for (const p of processes) {
    about.set(p.pid, describeProcess(p));
    const harness = /\s--type=/.test(p.command) ? null : harnessOf(p, about.get(p.pid), all); // The helper processes of a desktop app.
    if (harness) known.set(p.pid, harness);
  }
  const add = (p, h, more) => { if (!ignore.includes(h.id)) found.push({ pid: p.pid, started: p.started, harness: h.id, label: h.label, prefix: h.prefix ?? h.id, one: h.one ?? null, headless: false, sure: true, ...more }); };
  for (const [pid, h] of known) {
    const above = lineOf(byId, pid).slice(1);
    if (above.some(p => HUB.test(p.command))) continue; // Started by AgentMesh for a task or a message, so it is the work of an agent that is on the board already.
    if (above.some(p => known.get(p.pid)?.group === h.group) && !isSession(byId.get(pid))) continue;
    add(byId.get(pid), h, { headless: h.id === 'codex-cli' && about.get(pid).first === 'exec' });
  }
  const hosts = new Map();
  for (const p of processes) {
    if (!isMcpServer(about.get(p.pid))) continue;
    const line = lineOf(byId, p.pid);
    if (line.some(q => known.has(q.pid) || HUB.test(q.command))) continue;
    const host = line.slice(1).find(q => { const { exe } = about.get(q.pid); return !LAUNCHER.test(exe) && !INTERPRETER.test(exe); });
    if (host && !DESKTOP.test(about.get(host.pid).exe)) hosts.set(host.pid, hosts.get(host.pid) || MESH_MCP.test(p.command));
  }
  for (const [pid, sure] of hosts) {
    const p = byId.get(pid), id = about.get(pid).exe.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'program';
    if (!lineOf(byId, pid).slice(1).some(q => hosts.has(q.pid))) add(p, { id, label: fileName(p.path || p.name).replace(/^./, c => c.toUpperCase()) }, { sure });
  }
  return found;
}
