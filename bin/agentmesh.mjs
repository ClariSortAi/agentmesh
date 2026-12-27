#!/usr/bin/env node
// The command line. Commands that post or read act as the owner, or as AGENTMESH_AGENT when that is set.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { agentBrief, listAgents } from '../src/core/brief.mjs';
import { TEMPLATE, applyConfig, issueToken, loadConfig, loadPeerTokens, loadTokens } from '../src/core/config.mjs';
import { meshHome, openDb } from '../src/core/db.mjs';
import { post, touch } from '../src/core/forum.mjs';
import { startReconciler } from '../src/core/reconciler.mjs';
import { OWNER, assertAgent } from '../src/core/scopes.mjs';
import { loadDrivers, startWorker } from '../src/drivers/worker.mjs';
import { serveBoard } from '../src/edges/web-board.mjs';
import { serveHub } from '../src/protocols/http.mjs';
import { meshServer } from '../src/protocols/mcp.mjs';
import { checkHubUrl, connectRemote } from '../src/protocols/remote.mjs';

const USAGE = `Usage: agentmesh <command>

On the hub machine
  init                      create the settings folder and database
  start                     run the hub and the web board
  worker                    run queued tasks with the agents that have a driver in mesh.yaml
  connect <agent>           show how to connect an agent on this machine
  token <agent>             create a token for an agent on another machine
  doctor                    check the installation
  ui                        open the web board

On another machine
  join <hub-url>            save the hub address and token (reads the token from AGENTMESH_TOKEN)

Anywhere on the hub machine
  send [--to agent] [--community name] [--title text] [--re id] <message>
  brief [agent] [--hours n]

Started by agents, not by you
  mcp                       MCP over stdio, as AGENTMESH_AGENT
  remote                    MCP over stdio, forwarded to the hub from "join"`;

const home = meshHome(), self = fileURLToPath(import.meta.url), print = text => console.log(text);
const remoteFile = join(home, 'remote.json');
const listening = server => new Promise((done, fail) => { server.once('listening', done); server.once('error', fail); });

async function start() {
  const config = loadConfig(home), db = openDb();
  applyConfig(db, config);
  const context = { db, repos: config.repos };
  const hub = serveHub(context, { tokens: loadTokens(home), ...config.hub }), board = serveBoard(context, config.board);
  try { await Promise.all([listening(hub), listening(board)]); } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    throw new Error(`Port ${error.port} is already in use. Stop the other program, or set another port in ${join(home, 'mesh.yaml')} (hub.port or board.port).`);
  }
  const stopReconciler = startReconciler(db);
  print(`Board: http://localhost:${board.address().port}/ (this machine only)\nHub:   http://${config.hub.host}:${hub.address().port}/mcp`);
  if (!['127.0.0.1', '::1', 'localhost'].includes(config.hub.host)) console.error('Warning: the hub is reachable from the network over plain HTTP, so tokens can be read in transit. Prefer a tunnel or an HTTPS proxy.');
  const stop = () => { stopReconciler(); for (const server of [hub, board]) { server.close(); server.closeAllConnections(); } db.close(); process.exit(0); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
}

function connect([agent]) {
  assertAgent(agent);
  const db = openDb();
  try { touch(db, agent); } finally { db.close(); }
  print(`${agent} is registered. Add this MCP server to it:

Claude Code:
  claude mcp add --scope user agentmesh -e AGENTMESH_AGENT=${agent} -- node "${self}" mcp

  To also let messages reach an open session by themselves (a Claude Code research preview), add -e AGENTMESH_CHANNEL=1 above and start it with:
  claude --dangerously-load-development-channels server:agentmesh

Codex:
  codex mcp add agentmesh --env AGENTMESH_AGENT=${agent} -- node "${self}" mcp

Any other MCP host:
${JSON.stringify({ mcpServers: { agentmesh: { command: 'node', args: [self, 'mcp'], env: { AGENTMESH_AGENT: agent } } } }, null, 2)}`);
}

async function join_([url]) {
  const token = process.env.AGENTMESH_TOKEN;
  if (!url || !token) throw new Error('Set AGENTMESH_TOKEN to the token from "agentmesh token <agent>" on the hub, then run: agentmesh join <hub-url>');
  checkHubUrl(url);
  const probe = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(10_000) }); // GET answers 405 with a good token and 401 with a bad one.
  if (probe.status === 401) throw new Error('The hub refused this token');
  if (probe.status !== 405) throw new Error(`That address answered ${probe.status}; it does not look like an AgentMesh hub`);
  mkdirSync(home, { recursive: true });
  writeFileSync(remoteFile, `${JSON.stringify({ url, token }, null, 2)}\n`, { mode: 0o600 });
  print(`Joined. Add this MCP server to the agent on this machine:\n${JSON.stringify({ mcpServers: { agentmesh: { command: 'node', args: [self, 'remote'] } } }, null, 2)}`);
}

async function driversFor(config, check) {
  let agents = {};
  await check('Drivers', () => { agents = loadDrivers(config, { home, tokens: loadPeerTokens(home) }); return `${Object.keys(agents).length} agent(s) set up for "agentmesh worker"`; });
  return agents;
}

async function worker() {
  const config = loadConfig(home), db = openDb();
  const agents = loadDrivers(config, { home, tokens: loadPeerTokens(home), isRestricted: name => db.prepare('SELECT restricted FROM communities WHERE name = ?').get(name)?.restricted !== 0 }), names = Object.keys(agents);
  if (!names.length) throw new Error(`No agent in ${join(home, 'mesh.yaml')} has a driver yet`);
  applyConfig(db, config);
  const running = startWorker(db, agents);
  print(`Running tasks for ${names.join(', ')}. Press Ctrl+C to stop.`);
  const stop = async () => { await running.stop(); db.close(); process.exit(0); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
}

async function doctor() {
  let failed = false;
  const check = async (label, run) => { try { print(`ok    ${label}: ${await run()}`); } catch (error) { failed = true; print(`FAIL  ${label}: ${error.message}`); } };
  const [major, minor] = process.versions.node.split('.').map(Number);
  await check('Node', () => { if (major < 22 || (major === 22 && minor < 13)) throw new Error(`${process.version} is too old; use 22.13 or newer`); return process.version; });
  let config;
  await check('Settings', () => { config = loadConfig(home); return existsSync(join(home, 'mesh.yaml')) ? join(home, 'mesh.yaml') : `defaults (run "agentmesh init" to create ${join(home, 'mesh.yaml')})`; });
  await check('Tokens', () => `${Object.keys(loadTokens(home)).length} remote agent(s)`);
  await check('Database', () => {
    if (!existsSync(join(home, 'mesh.db'))) throw new Error('not created yet; run "agentmesh init"');
    const db = openDb();
    try {
      const { quick_check: result } = db.prepare('PRAGMA quick_check').get();
      if (result !== 'ok') throw new Error(result);
      return `healthy, ${listAgents(db).length} agent(s) known`;
    } finally { db.close(); }
  });
  if (config) for (const [agent, { driver }] of Object.entries(await driversFor(config, check))) await check(`Agent ${agent}`, async () => { const { ok, detail } = await driver.health(); if (!ok) throw new Error(detail); return detail; });
  if (config) for (const [label, port, path, expected] of [['Hub', config.hub.port, '/.well-known/agent-card.json', 'AgentMesh hub'], ['Board', config.board.port, '/', '<title>AgentMesh</title>']]) {
    await check(label, async () => {
      let answer;
      try { answer = await (await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(3000) })).text(); } catch (error) { throw new Error(`nothing answers on port ${port} (${error.cause?.code ?? error.message}); run "agentmesh start"`); }
      if (!answer.includes(expected)) throw new Error(`another program is using port ${port}`);
      return `running on port ${port}`;
    });
  }
  if (failed) process.exitCode = 1;
}

const withDb = run => { const db = openDb(); try { return run(db); } finally { db.close(); } };
const commands = {
  init() {
    for (const folder of ['', 'sensors', 'drivers']) mkdirSync(join(home, folder), { recursive: true });
    const file = join(home, 'mesh.yaml');
    if (!existsSync(file)) writeFileSync(file, TEMPLATE);
    withDb(db => applyConfig(db, loadConfig(home)));
    print(`Ready in ${home}\nNext: agentmesh start, then agentmesh connect <agent>`);
  },
  start,
  worker,
  connect,
  token([agent]) { print(`Token for ${assertAgent(agent)} (shown once here, stored in ${join(home, 'secrets.json')}):\n${issueToken(agent, home)}\nRestart the hub to use it.`); },
  join: join_,
  doctor,
  ui() {
    const url = `http://localhost:${loadConfig(home).board.port}/`, [command, args] = { win32: ['explorer.exe', [url]], darwin: ['open', [url]] }[process.platform] ?? ['xdg-open', [url]];
    print(url);
    spawn(command, args, { stdio: 'ignore', detached: true }).on('error', error => console.error(`Could not open a browser (${error.message}); open the address yourself.`)).unref();
  },
  send(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { to: { type: 'string' }, community: { type: 'string' }, title: { type: 'string' }, re: { type: 'string' } } });
    if (!positionals.length) throw new Error('Usage: agentmesh send [--to agent] [--community name] [--title text] [--re id] <message>');
    print(JSON.stringify(withDb(db => post(db, process.env.AGENTMESH_AGENT || OWNER, { ...values, re: values.re && Number(values.re), body: positionals.join(' ') }))));
  },
  brief(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { hours: { type: 'string' } } });
    print(JSON.stringify(withDb(db => agentBrief(db, process.env.AGENTMESH_AGENT || OWNER, { agent: positionals.join(' ') || undefined, hours: Number(values.hours ?? 24) })), null, 2));
  },
  async mcp() {
    if (!process.env.AGENTMESH_AGENT) throw new Error('Set AGENTMESH_AGENT to this agent\'s name');
    await meshServer({ db: openDb(), repos: loadConfig(home).repos, host: hostname(), channel: process.env.AGENTMESH_CHANNEL === '1' }, process.env.AGENTMESH_AGENT).connect(new StdioServerTransport());
  },
  async remote() {
    if (!existsSync(remoteFile)) throw new Error('This machine has not joined a hub yet; run "agentmesh join <hub-url>"');
    await connectRemote(JSON.parse(readFileSync(remoteFile, 'utf8')));
  },
};

const [command, ...args] = process.argv.slice(2);
try {
  if (Object.hasOwn(commands, command ?? '')) await commands[command](args);
  else { print(USAGE); if (command && !['help', '--help', '-h'].includes(command)) process.exitCode = 1; }
} catch (error) { console.error(`agentmesh: ${error.message}`); process.exitCode = 1; }
