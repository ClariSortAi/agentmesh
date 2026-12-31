#!/usr/bin/env node
// The command line. Commands that post or read act as AGENTMESH_AGENT, or as the owner when a person types them at a terminal.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { DatabaseSync } from '../src/core/sqlite.mjs';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { acknowledge } from '../src/core/blindspots.mjs';
import { agentBrief, listAgents } from '../src/core/brief.mjs';
import { TEMPLATE, applyConfig, issueToken, loadConfig, loadPeerTokens, loadTokens } from '../src/core/config.mjs';
import { meshHome, openDb } from '../src/core/db.mjs';
import { inbox, listThreads, peek, post, readThread, register, touch } from '../src/core/forum.mjs';
import { hasPasskey, newCode, passkeys } from '../src/core/owner.mjs';
import { startReconciler } from '../src/core/reconciler.mjs';
import { recordAction, recordSchema } from '../src/edges/actions/index.mjs';
import { workHint } from '../src/core/work.mjs';
import { nativeCaller } from '../src/core/work-routes.mjs';
import { askCall, askTools } from '../src/protocols/ask.mjs';
import { workCall, workTools } from '../src/protocols/work.mjs';
import { taskCall, taskTools } from '../src/protocols/tasks.mjs';
import { listPresets } from '../src/protocols/task-presets.mjs';
import { checkJson, ownerClaims, refused } from '../src/core/refusals.mjs';
import { assertAgent, callerOf } from '../src/core/scopes.mjs';
import { HARNESS, addPeer, automation, bridgeText, checkInText, connectText, messagesText, peerSetup, scheduleText, sensorFor } from '../src/core/setup.mjs';
import { signatures } from '../src/discovery/signatures.mjs';
import { installForGood, installedPrograms, isTemporary, packageOf } from '../src/discovery/connect.mjs';
import { offerReplies, replySelection } from '../src/discovery/replies.mjs';
import { discovery } from '../src/discovery/index.mjs';
import { sessionFlags } from '../src/drivers/live-session.mjs';
import { grokRequest, startGrokWebhook } from '../src/drivers/grok-webhook.mjs';
import { runTerminal } from '../src/drivers/terminal.mjs';
import { loadDrivers, startWorker } from '../src/drivers/worker.mjs';
import { startFolderDrop } from '../src/edges/folder-drop.mjs';
import { boardStatus, serveBoard } from '../src/edges/web-board.mjs';
import { HERE, listening, serveHub } from '../src/protocols/http.mjs';
import { StdioTransport, VERSION, meshServer } from '../src/protocols/mcp.mjs';
import { checkHubUrl, connectRemote } from '../src/protocols/remote.mjs';
import { assignSensors, startPushing } from '../src/sensors/push.mjs';
import { runCheck } from '../src/sensors/builtins.mjs';
import { alertsOf, loadSensors, startSensors } from '../src/sensors/runner.mjs';

const USAGE = `Usage: agentmesh <command>

On the hub machine
  up [--yes] [--auto-reply | --reply-with list] [--no-open]
                            connect installed apps, start the hub and open the board. --yes accepts installation and connection.
                            --auto-reply enables automatic replies for signed-in Codex and Claude Code
                            --reply-with selects specific responders, e.g. hermes,antigravity,pi=provider/model,claude-code,codex
                            Both options use your model quota for new messages and leave existing settings alone.
  start [--open]            run the hub, the web board, your sensors and synced folders, and keep the list of agents
                            up to date (--open also opens the board). Creates the settings when there are none
  discover [--dry-run] [--json]
                            find every agent that runs on this computer and put it on the board, at tier 0
  passkey [--reset]         a code for adding a passkey on the board, which is what approves work. Only for you, in your own
                            terminal (--reset shows how to forget every passkey, which one of them has to sign)
  init [--auto-reply | --reply-with list]
                            create settings and database without starting the hub. Reply options work as above.
  worker                    run queued tasks with the agents that have a driver in mesh.yaml
  connect <agent> [--write] show how to connect an agent on this machine, and a sensor that watches it
                            (claude-code, codex, antigravity, hermes and grok-bot have their own; --write saves it.
                            claude-desktop has its own steps too, but no sensor)
  connect <agent> --messages-only [--community name]
                            register a local agent and print MCP settings for six messaging tools in one room (default general)
  checkin <agent> [--commands] [--write [--at HH:MM]]
                            print the prompt for a daily check-in, to put in the agent's own scheduler
                            (--commands is for an agent that has a terminal but not the AgentMesh tools;
                            --write saves it, and for antigravity also creates the automation, switched off)
  peer add <name> [--tier 0|1|2] [--communities a,b] [--url https://hub]
                            let an agent on another machine take part, and show how to connect it
  token <agent>             replace the token of an agent on another machine
  doctor                    check the installation
  ui                        open the web board
  viewer [--port N]         serve read-only traffic on a separate loopback port for private forwarding
  coverage [--json]         show matched replies, sources and checks per agent route
                            --hours N restricts when requests started
                            --expect a,b,c requires a verified check in every direction
                            add --round-trips to require pickup, reply and caller confirmation instead

On another machine
  join <hub-url>            save the hub address and token (reads the token from AGENTMESH_TOKEN)
  worker                    run the sensors of this machine and report to the hub
  doctor                    check the connection and the sensors

Anywhere on the hub machine
  ask <agent> <question>    ask one agent and wait for an automatic reply. Use - to read from stdin
                            --expected automatic requires an immediate route. --key retries safely
  ask -                     read one agent_ask JSON object from stdin, including the recipient
  route <agent>             check delivery without sending anything
  mcp-events --from <list> offer agentmesh.ask to an authorized MCP client (names or "*")
        --port <n> --callback-host <name>  use the dedicated webhook bridge on loopback
  codex-session <peer>      listen in Codex, or use --all-peers instead for separate conversations
  claude-session <peer>     listen in Claude Code, or use --all-peers instead for separate conversations
                            use --once to answer once, or --ask <question|-> [--key id] to call
                            --persistent requires a separate login for saved conversations
  receive --from <agent>    listen for one direct question and return a private receipt through a pipe
  request <id> -            read your claimed question with the receipt on stdin
  reply <id> -              answer with the receipt and body on stdin
  answer <id>               collect a reply, or confirm receipt with --received <reply-id>
                            ask and answer accept --wait-ms 0 to 45000
  send [--to agent] [--community name] [--title text] [--re id] <message>
                            (- as the message reads it from a pipe)
  work <operation> [json]   routes, join, open, inbox, status, update, follow or checks
                            (- reads JSON from a pipe)
  run [name <prompt|->]     list presets or request a Git worktree. Set AGENTMESH_AGENT to an explicit name
                            (- reads the prompt from stdin. Use --key <id> for a stable retry key)
  task <operation> [json|-] delegate, status, respond or cancel as AGENTMESH_AGENT
                            (- reads JSON from stdin. Use task_id and wait_seconds up to 15 with status)
  record <json|->           report an action locally as AGENTMESH_AGENT, or read a report from stdin
  brief [agent] [--hours n]
  inbox                     read your new messages and mark them as read
  read [thread]             read one thread, or list the latest ones (--community name, --limit n)
  ack <id> [--note text]    put an entry of "You may be missing" away for everyone; brief shows the ids
                            (a program has to set AGENTMESH_AGENT to its own name for these commands,
                            or to "auto" to use its discovered name, except for run)

Started by agents, not by you
  mcp [--messages-only]     MCP over stdio as AGENTMESH_AGENT. Limit to messages in one --community
  remote                    MCP over stdio, forwarded to the hub from "join"`;

const flag = { type: 'boolean' }, word = { type: 'string' };
const messageFlags = { 'messages-only': flag, community: word };
const replyFlags = { 'auto-reply': flag, 'reply-with': { ...word, multiple: true } };
/** The options of every command, and how many words it takes. Anything else is refused before the command reads or writes. */
const TAKES = {
  'codex-session': [1, sessionFlags], 'claude-session': [1, sessionFlags],
  'mcp-events': [0, { from: word, community: word, port: word, 'callback-host': word }],
  receive: [0, { from: word, community: word, 'wait-ms': word }], request: [2], reply: [2],
  ask: [Infinity, { to: word, community: word, title: word, expected: word, key: word, 'wait-ms': word }],
  route: [1, { community: word }], answer: [1, { received: word, 'wait-ms': word }],
  up: [0, { yes: { ...flag, short: 'y' }, ...replyFlags, 'no-open': flag }], start: [0, { open: flag }], discover: [0, { 'dry-run': flag, json: flag }], passkey: [0, { reset: flag }], init: [0, replyFlags], worker: [0], doctor: [0], ui: [0], viewer: [0, { port: word }], coverage: [0, { json: flag, expect: word, hours: word, 'round-trips': flag }],
  connect: [1, { write: flag, ...messageFlags }], checkin: [1, { commands: flag, write: flag, at: word }], peer: [2, { tier: word, communities: { ...word, multiple: true }, url: word }], token: [1], join: [1],
  work: [2], task: [2], run: [2, { key: word }], record: [1], send: [Infinity, { to: word, community: word, title: word, re: word }], brief: [Infinity, { hours: word }], inbox: [0], read: [1, { community: word, limit: word }], ack: [1, { note: word }], mcp: [0, messageFlags], remote: [0], version: [0], help: [Infinity],
};
/** What was typed after a command: { values, positionals }. The error for something that does not belong there carries the owner claims in it. */
function typed(command, args) {
  const [words, options = {}] = TAKES[command];
  try {
    const { values, positionals, tokens } = parseArgs({ args, options, allowPositionals: words > 0, tokens: true });
    if (positionals.length > words) throw new Error(`Unexpected argument '${positionals[words]}'. "agentmesh help" shows what ${command} takes`);
    return { values, positionals, tokens, selected: replySelection(values['reply-with'], values['auto-reply']) };
  } catch (error) {
    const { tokens } = parseArgs({ args, options, strict: false, allowPositionals: true, tokens: true }), after = i => tokens[i + 1]?.kind === 'positional' ? tokens[i + 1].value : true; // "--from owner" is the same as "--from=owner".
    error.claims = tokens.flatMap((token, i) => token.kind === 'option' && !Object.hasOwn(options, token.name) ? ownerClaims({ [token.name]: token.value ?? after(i) }) : []);
    throw error;
  }
}

const home = meshHome(), self = fileURLToPath(import.meta.url), print = text => console.log(text);
const remoteFile = join(home, 'remote.json');
const INSTALL = `npm install --global "https://github.com/ClariSortAi/agentmesh/releases/download/v${VERSION}/clarisortai-agentmesh-${VERSION}.tgz"`;
const OTHER_BOARD = 'The running dashboard or full board differs from this install. When work is idle, stop the existing hub, repeat the setup command from the new version and reload the browser.';

/** Creates what is missing in the settings folder and leaves the rest alone. True when there were no settings yet. */
function prepare() {
  for (const folder of ['', 'sensors', 'drivers']) mkdirSync(join(home, folder), { recursive: true, mode: 0o700 });
  const file = join(home, 'mesh.yaml'), fresh = !existsSync(file);
  if (fresh) writeFileSync(file, TEMPLATE);
  return fresh;
}
const seeker = (db, config) => discovery(db, { config, sensors: loadSensors(home).sensors, tokens: Object.keys(loadTokens(home)), home, self });

function openBoard(port) {
  const url = `http://localhost:${port}/`, [command, args] = { win32: ['explorer.exe', [url]], darwin: ['open', [url]] }[process.platform] ?? ['xdg-open', [url]];
  spawn(command, args, { stdio: 'ignore', detached: true }).on('error', error => console.error(`Could not open a browser (${error.message}); open the address yourself.`)).unref();
  return url;
}

/** Asks a person at the terminal. A script gets "no", so that it never changes the settings of an agent by accident. */
async function confirm(question, defaultYes = true) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const lines = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await lines.question(`${question} ${defaultYes ? '[Y/n]' : '[y/N]'} `)).trim();
    return answer ? /^(?:y|yes)$/i.test(answer) : defaultYes;
  } finally { lines.close(); }
}

/** Offers to connect every program that is installed here and not connected yet. */
async function connectPrograms(ask) {
  const missing = (await installedPrograms(self, { list: signatures(home) })).filter(program => !program.connected);
  if (!missing.length) return;
  const labels = missing.map(program => program.label).join(', ');
  if (!await ask(`Connect ${labels} to AgentMesh, so that they can read and write on the board?`)) return print(`Not connected yet: ${labels}. "agentmesh up --yes" connects them, and "agentmesh connect <agent>" shows how to do it yourself.`);
  const db = openDb();
  let connected = false;
  try {
    for (const { agent, label, connect: add } of missing) {
      try { await add(); } catch (error) { console.error(`agentmesh: could not connect ${label}: ${(error.stderr || error.message).trim().split('\n').at(-1)}\n  "agentmesh connect ${agent}" shows how to do it yourself.`); continue; }
      const file = join(home, 'sensors', `${agent}.yaml`), text = Object.hasOwn(HARNESS, agent) && sensorFor(HARNESS[agent], agent);
      if (text) register(db, agent); // Its sensor reports under this name. The sessions get names of their own.
      if (text && !existsSync(file)) writeFileSync(file, text);
      if (agent === 'claude-code' || agent === 'codex') connected = true;
      print(`Connected ${label}. A session that is open now sees the board after a restart.`);
    }
  } finally { db.close(); }
  return connected;
}

async function up({ values, selected }) {
  // Check before a global install, agent configuration or discovery can change an active setup.
  const config = loadConfig(home), running = await boardRunning(config.board.port);
  if (running && !existsSync(join(home, 'mesh.db'))) throw new Error('An AgentMesh board is running, but this home has no database. Check AGENTMESH_HOME or choose unused board and hub ports in mesh.yaml.');
  const showRunning = () => {
    print(`\nAgentMesh is already running: http://localhost:${config.board.port}/`);
    if (!values['no-open']) openBoard(config.board.port);
  };
  if (running && (values['auto-reply'] || selected)) {
    print('Reply settings unchanged. When work is idle, stop the existing hub and repeat the same command.');
    return showRunning();
  }
  if (running && isTemporary(self)) {
    print('The existing installation was left in place. Use Connect agents on the running dashboard, or stop the hub when idle and repeat this command to install.');
    return showRunning();
  }
  const ask = async question => values.yes || confirm(question);
  if (isTemporary(self)) {
    if (await ask('Your agents need AgentMesh to stay in one place. Install it now with "npm install -g"?')) {
      print('Installing AgentMesh.');
      const installed = await installForGood(packageOf(self)), child = spawn(process.execPath, [...process.execArgv, installed, ...process.argv.slice(2)], { stdio: 'inherit' });
      for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {}); // The installed copy gets it too, and ends first.
      return new Promise((done, fail) => { child.once('error', fail); child.once('exit', code => { process.exitCode = code ?? 0; done(); }); });
    }
    print(`This copy is temporary, so no agent gets connected. To keep it: ${INSTALL}`);
  }
  const fresh = prepare();
  if (fresh) print(`Created your settings in ${home}`);
  if (!isTemporary(self)) {
    const connected = await connectPrograms(ask);
    if (!running) await offerReplies(home, { explicit: values['auto-reply'], selected, first: fresh || connected, yes: values.yes, confirm: process.stdin.isTTY && process.stdout.isTTY && confirm, print });
  }
  await discover();
  if (running) return showRunning();
  const current = loadConfig(home), agents = Object.entries(current.agents), drivers = !!current.grokBot || agents.some(([, agent]) => agent.driver);
  const automatic = agents.find(([, agent]) => agent.wake && agent.driver && agent.driver !== 'remote-a2a');
  print('');
  const port = await start({ values: { open: !values['no-open'] } }, { worker: drivers });
  if (automatic) print(`In a connected agent: “Use AgentMesh to ask ${automatic[0]} <your question> and bring back the reply.”`);
  await offerPasskey(config, port);
  print('Press Ctrl+C to stop.');
}
/** Only an unused port or both pages of the current build are safe to proceed with. */
async function boardRunning(port) {
  if (!port) return false;
  const status = await boardStatus(port).catch(error => {
    if (error.cause?.code === 'ECONNREFUSED') return 'free';
    throw new Error(`Cannot check board port ${port} (${error.cause?.code ?? error.message}). Check the running hub or choose another board port in mesh.yaml.`);
  });
  if (status === 'different') throw new Error(OTHER_BOARD);
  if (status === 'other') throw new Error(`Another service is using board port ${port}. Choose another board port in mesh.yaml.`);
  return status === 'current';
}

async function start({ values: { open } }, { worker: withWorker = false } = {}) {
  if (prepare()) print(`Created your settings in ${home}`);
  const config = loadConfig(home), db = openDb(), context = { db, repos: config.repos }, ends = [() => db.close()];
  const end = async () => { for (const step of ends.splice(0).reverse()) await step(); };
  const starts = Object.entries(config.agents).filter(([, a]) => a.wake && a.driver && a.driver !== 'remote-a2a').map(([name]) => name);
  let hub, board, watching, finder;
  try {
    applyConfig(db, config);
    finder = seeker(db, config);
    hub = serveHub(context, { tokens: loadTokens(home), ...config.hub }); board = serveBoard({ ...context, home, starts, discovery: finder }, config.board);
    for (const server of [hub, board]) ends.push(() => { server.close(); server.closeAllConnections(); });
    const opened = await Promise.allSettled([listening(hub, config.hub.port), listening(board, config.board.port)]), lost = opened.find(o => o.status === 'rejected');
    if (lost) throw lost.reason; // Only once both are done, so that end() closes one that was still opening.
    for (const [agent, { path }] of Object.entries(config.folders)) ends.push(startFolderDrop(db, { path, agent }, { repos: config.repos }));
    const { sensors, broken } = loadSensors(home);
    broken.forEach(({ name, message }) => console.error(`agentmesh: sensor ${name} is off: ${message}`));
    watching = startSensors(db, sensors, { repos: config.repos, broken: broken.map(b => b.name) });
    ends.push(() => watching.stop(), startReconciler(db), finder.start());
  } catch (error) {
    await end(); // Otherwise the parts that did start would keep running without the rest.
    if (error.code !== 'EADDRINUSE') throw error;
    throw new Error(`Port ${error.port} is already in use. Stop the other program, or set another port in ${join(home, 'mesh.yaml')} (hub.port or board.port).`);
  }
  print([`Board: http://localhost:${board.address().port}/ (this machine only)`, `Hub:   http://${config.hub.host}:${hub.address().port}/mcp`,
    config.discovery.auto && 'Agents that run on this computer join the board by themselves (discovery in mesh.yaml)', watching.running && `Sensors: ${watching.running} running`, Object.keys(config.folders).length && `Synced folders: ${Object.keys(config.folders).join(', ')}`].filter(Boolean).join('\n'));
  if (!HERE.includes(config.hub.host)) console.error('Warning: the hub is reachable from the network over plain HTTP, so tokens can be read in transit. Prefer a tunnel or an HTTPS proxy.');
  if (open) openBoard(board.address().port);
  if (withWorker) {
    const child = spawn(process.execPath, [...process.execArgv, self, 'worker'], { stdio: 'inherit' }), over = new Promise(done => { child.once('exit', done); child.once('error', error => { console.error(`agentmesh: the worker did not start: ${error.message}`); done(); }); });
    ends.push(async () => { if (process.platform !== 'win32') child.kill('SIGTERM'); await over; }); // Ctrl+C reaches it by itself, and it finishes its task first. On Windows a signal would end it in the middle.
  }
  const stop = () => end().catch(error => console.error('agentmesh: stopping failed:', error)).finally(() => process.exit(0));
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  return board.address().port;
}

const age = since => { const minutes = Math.max(0, Math.round((Date.now() - Date.parse(since)) / 60_000)); return minutes < 90 ? `${minutes} min` : minutes < 48 * 60 ? `${Math.round(minutes / 60)} h` : `${Math.round(minutes / 1440)} days`; };

/** Works with and without a running hub. Private projects are only named to a person at a terminal. */
async function discover({ values = {} } = {}) {
  const dry = values['dry-run'], person = !process.env.AGENTMESH_AGENT && process.stdin.isTTY;
  prepare();
  const db = openDb();
  try {
    const config = loadConfig(home);
    applyConfig(db, config);
    const finder = seeker(db, config), result = dry ? await finder.preview() : await finder.look({ all: true }), joined = new Set(result.joined);
    const agents = (result.agents ?? finder.details().agents).map(a => ({ ...a, project: a.private && !person ? null : a.project, status: a.ignored ? 'ignored' : joined.has(a.name) ? 'new' : a.name ? 'known' : 'unsure' }));
    if (values.json) return print(JSON.stringify({ dry_run: Boolean(dry), agents, left: result.left }, null, 2));
    if (!agents.length) return print('No agent that AgentMesh knows is running on this computer. Start one and try again.');
    const told = { new: dry ? 'would join the board' : 'joined the board', known: 'already on the board', ignored: 'you left it off the board' };
    const rows = agents.map(a => [a.name ?? '-', a.program, a.project ?? (a.private ? '(private)' : '-'), age(a.since), told[a.status] ?? `possible agent. ${a.why}. Add it on the board if it is one`]), wide = [0, 1, 2, 3].map(i => Math.max(...[['NAME', 'PROGRAM', 'PROJECT', 'RUNNING'], ...rows].map(row => row[i].length)));
    print([['NAME', 'PROGRAM', 'PROJECT', 'RUNNING', ''], ...rows].map(row => row.map((cell, i) => i < 4 ? cell.padEnd(wide[i]) : cell).join('  ').trimEnd()).join('\n'));
    const count = n => `${n} agent${n === 1 ? '' : 's'}`;
    print(`\n${dry ? `${count(joined.size)} would join. Nothing was saved.` : joined.size ? `${count(joined.size)} joined at tier 0: they can read and discuss. To allow one more, give it a fixed name with AGENTMESH_AGENT, and that name a tier in ${join(home, 'mesh.yaml')}.` : 'Nobody new.'}${result.left.length ? `\nLeft the board: ${result.left.join(', ')}.` : ''}`);
    if (!dry) print('While "agentmesh start" runs, the board keeps this list up to date. An agent can read its messages once it is connected: agentmesh connect <name>');
  } finally { db.close(); }
}

/** For AGENTMESH_AGENT=auto: the name of the agent that started this command. The worker tells its own runs who they are. */
async function ownName() {
  if (process.env.AGENTMESH_SELF) return assertAgent(process.env.AGENTMESH_SELF);
  const db = openDb();
  try {
    const finder = seeker(db, loadConfig(home));
    let name = await finder.nameOf(process.pid);
    for (let tries = 0; !name && tries < 5; tries++) { await wait(1000); name = await finder.nameOf(process.pid, { now: tries === 4 }); } // A session starts its MCP servers before it has written down where it works.
    if (!name) throw new Error('AGENTMESH_AGENT is "auto", but this was not started by an agent that AgentMesh knows. Set it to a name of your choice');
    return name;
  } finally { db.close(); }
}

/** Stops unless a person opened this terminal. An agent with a code could add a passkey of its own and then approve its own work. db: leave it out to ask only what needs no look at the programs that run. */
async function onlyOwner(db, config) {
  const agent = process.env.AGENTMESH_AGENT || process.env.AGENTMESH_SELF, program = !agent && process.stdin.isTTY && process.stdout.isTTY && db && await seeker(db, config).startedBy(process.pid);
  const why = agent ? `An agent is running this command (AGENTMESH_AGENT is set to "${agent}")` : !process.stdin.isTTY || !process.stdout.isTTY ? 'A program is running this command, not a person at a terminal' : program && `${program} opened this terminal`;
  if (why) throw Object.assign(new Error(`This is only for the owner, at a terminal of their own. ${why}, and an agent that gets a code could approve its own work. Nothing was changed. Open a new terminal window yourself, outside of every agent, and run there: agentmesh passkey`), { why });
}
const passkeyAddress = port => port ? `http://localhost:${port}/board#/passkey` : 'the running board at /board#/passkey using the port printed by the hub';
const codeText = (code, port) => `Your code: ${code}  (for 10 minutes, once)\nOpen ${passkeyAddress(port)} and enter the code.`;

async function passkey({ values }) {
  await onlyOwner(); // Before anything is opened.
  const config = loadConfig(home), db = openDb();
  try {
    await onlyOwner(db, config);
    if (!values.reset) return print(`${codeText(newCode(db), config.board.port)}\nThe board then asks for your face, finger or PIN${hasPasskey(db) ? ', first with a passkey that you already have' : ''}.`);
    if (!hasPasskey(db)) return print('There is no passkey to forget. To add one: agentmesh passkey');
    throw new Error(`Only a passkey that you have can sign for that. Open ${passkeyAddress(config.board.port)} and choose "Forget all passkeys". If you have lost every one of them, SECURITY.md in the AgentMesh repository says what to do`);
  } finally { db.close(); }
}
/** At the end of "up": the code, or how to get one. */
async function offerPasskey(config, port) {
  const db = openDb();
  try {
    if (hasPasskey(db)) return;
    let refused = false;
    try { await onlyOwner(db, config); } catch (error) { refused = true; print(`\nNobody can approve work yet. To change that, run "agentmesh passkey" in a terminal of your own. (${error.why ?? error.message}.)`); }
    if (!refused) print(`\nTo approve work, add a passkey, such as Windows Hello or Touch ID.\n${codeText(newCode(db), port)}`);
  } finally { db.close(); }
}

function connect({ values, positionals: [agent], tokens }) {
  assertAgent(agent);
  if (isTemporary(self)) throw new Error(`npx keeps AgentMesh in a temporary folder, so an agent would lose its connection when npm cleans up. Install it first, then run this again:\n  ${INSTALL}`);
  if (values.community !== undefined && !values['messages-only']) throw new Error('--community requires --messages-only for connect.');
  if (values['messages-only']) {
    if (values.write) throw new Error('--write cannot be combined with --messages-only. Merge the printed settings into your MCP client.');
    if (tokens.filter(t => t.name === 'community').length > 1) throw new Error('Choose only one --community.');
    if (existsSync(remoteFile)) throw new Error('Run connect --messages-only on the hub machine. It only supports local stdio.');
    const settings = messagesText(agent, self, home, values.community);
    withDb(db => register(db, agent));
    return print(settings);
  }
  const db = openDb();
  let found;
  try { register(db, agent); found = db.prepare('SELECT harness, label FROM discovered WHERE name = ?').get(agent); } finally { db.close(); }
  print(connectText(agent, self, found));
  const harness = Object.hasOwn(HARNESS, agent) && HARNESS[agent];
  const file = join(home, 'sensors', `${agent}.yaml`), text = harness && sensorFor(harness, agent);
  if (!text) return values.write && console.error(`\nagentmesh: nothing to save, because no sensor can watch "${agent}". The steps above are all it needs.`);
  if (!values.write) return print(`\nTo keep its card current, save this as ${file} (or add --write), then restart the hub:\n\n${text}`);
  mkdirSync(join(home, 'sensors'), { recursive: true });
  if (existsSync(file)) throw new Error(`${file} already exists, so it was left as it is`);
  writeFileSync(file, text);
  print(`\nSaved ${file}. Set who may see which project there, then restart the hub.`);
}

/** The hint goes to stderr, so that the prompt alone can be piped into a scheduler. */
function checkin({ values: { at = '8:20', ...values }, positionals: [agent] }) {
  assertAgent(agent);
  const text = checkInText(agent, self, values), time = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(at);
  if (!time) throw new Error('--at must be a time such as 8:20');
  if (!values.write) { console.error(`${scheduleText(agent)}\n`); return print(text); }
  const folder = join(home, 'check-ins'), file = join(folder, `${agent}.txt`);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(file, `${text}\n`);
  print(`Saved ${file}`);
  if (HARNESS[agent] !== 'antigravity') return print(scheduleText(agent));
  const settings = join(homedir(), '.gemini', 'config'), sidecar = join(settings, 'sidecars', 'agentmesh-check-in', 'sidecar.json');
  if (!existsSync(settings)) throw new Error(`${settings} is not there, so Google Antigravity has not been set up for this user`);
  if (existsSync(sidecar)) return print(`${sidecar} already exists, so it was left as it is`);
  mkdirSync(join(sidecar, '..'), { recursive: true });
  writeFileSync(sidecar, automation(text, { hour: Number(time[1]), minute: Number(time[2]), zone: Intl.DateTimeFormat().resolvedOptions().timeZone }));
  print(`Saved ${sidecar}\nIt is switched off. Turn on "AgentMesh check-in" in the Automations tab of Google Antigravity.`);
}

function peer({ values, positionals: [action, name] }) {
  if (action !== 'add' || !name) throw new Error('Usage: agentmesh peer add <name> [--tier 0|1|2] [--communities a,b] [--url https://hub]');
  if (values.tier !== undefined && !/^[012]$/.test(values.tier)) throw new Error('--tier must be 0, 1 or 2');
  if (values.url) checkHubUrl(values.url, '/');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const { token, config, tier, restricted } = addPeer(home, name, { tier: values.tier === undefined ? undefined : Number(values.tier), communities: (values.communities ?? []).flatMap(list => list.split(',')).map(room => room.trim()).filter(Boolean) });
  withDb(db => { applyConfig(db, config); register(db, name); });
  const limits = ['read and discuss only', 'also local changes that can be undone', 'also external or destructive work, which always asks you first'][tier];
  print(`${name} is registered.
  Tier ${tier}: ${limits}.
  Can read every open community${restricted.length ? `, and the restricted ${restricted.join(', ')}` : ' and no restricted one'}.
Restart the hub, so that it accepts the token.

${values.url ? '' : `The hub answers on this machine only, so the addresses below go through a tunnel. Open it on the other machine with:
  ssh -N -L ${config.hub.port}:127.0.0.1:${config.hub.port} you@this-machine
With an HTTPS proxy in front of the hub, use --url https://your-hub instead.

`}${peerSetup({ name, token, url: (values.url ?? `http://localhost:${config.hub.port}`).replace(/\/$/, ''), ask: Object.keys(config.agents).find(other => other !== name) })}`);
}

/** { url, agent, token, tokens }: the hub this machine joined, and a token for each agent that works here. */
function joined() {
  if (!existsSync(remoteFile)) return null;
  const saved = JSON.parse(readFileSync(remoteFile, 'utf8'));
  return { tokens: {}, ...saved };
}

async function join_({ positionals: [url] }) {
  const token = process.env.AGENTMESH_TOKEN;
  if (!url || !token) throw new Error('Set AGENTMESH_TOKEN to the token from "agentmesh peer add <name>" on the hub, then run: agentmesh join <hub-url>');
  checkHubUrl(url);
  const probe = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(10_000) }); // GET answers 405 with a good token and 401 with a bad one.
  if (probe.status === 401) throw new Error('The hub refused this token');
  if (probe.status !== 405) throw new Error(`That address answered ${probe.status}; it does not look like an AgentMesh hub`);
  const agent = assertAgent(probe.headers.get('x-agentmesh-agent')), saved = joined(), before = saved?.url === url ? saved : null, first = before?.agent ?? agent, tokens = { ...before?.tokens, [agent]: token }, draft = `${remoteFile}.${process.pid}.tmp`;
  mkdirSync(join(home, 'sensors'), { recursive: true, mode: 0o700 });
  writeFileSync(draft, `${JSON.stringify({ url, agent: first, token: tokens[first], tokens }, null, 2)}\n`, { mode: 0o600 });
  renameSync(draft, remoteFile);
  print(`Joined as ${agent}. Add this MCP server to the agent on this machine${first === agent ? '' : ` (with AGENTMESH_AGENT=${agent} in its environment, because ${first} is joined here too)`}:\n${bridgeText(self)}

To report the Codex or Claude Code sessions on this machine, save a sensor in ${join(home, 'sensors')} and run "agentmesh worker". For example, ${agent}.yaml:

${sensorFor('codex', agent)}`);
}

async function driversFor(config, check) {
  let agents = {};
  await check('Drivers', () => { agents = loadDrivers(config, { home, tokens: loadPeerTokens(home) }); return `${Object.keys(agents).length} agent(s) set up for "agentmesh worker"`; });
  return agents;
}

/** On a machine that joined a hub: runs the sensors here and sends the results there. */
async function report(remote) {
  const { sensors, broken } = loadSensors(home), { usable, refused } = assignSensors(remote, sensors);
  for (const { name, message } of [...broken, ...refused]) console.error(`agentmesh: sensor ${name} is off: ${message}`);
  if (!usable.length) throw new Error(`There is no working sensor in ${join(home, 'sensors')}, so there is nothing to report`);
  const running = startPushing(remote, usable);
  print(`Reporting to ${new URL(remote.url).host}: ${usable.map(s => `${s.name} as ${s.agent}`).join(', ')}. Press Ctrl+C to stop.`);
  const stop = async () => { await running.stop(); process.exit(0); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
}

async function worker() {
  const remote = joined(), config = loadConfig(home), drives = !!config.grokBot || Object.values(config.agents).some(agent => agent.driver);
  if (remote && drives) throw new Error('This machine has joined another hub, and mesh.yaml here also has agents with a driver. Keep one of them in its own folder with AGENTMESH_HOME.');
  if (remote) return report(remote);
  const db = openDb();
  const agents = loadDrivers(config, { home, tokens: loadPeerTokens(home), isRestricted: name => db.prepare('SELECT restricted FROM communities WHERE name = ?').get(name)?.restricted !== 0 }), names = Object.keys(agents);
  if (!names.length && !config.grokBot) throw new Error(`No agent in ${join(home, 'mesh.yaml')} has a driver yet`);
  applyConfig(db, config);
  const running = names.length ? startWorker(db, agents) : null;
  let stopGrok;
  if (config.grokBot) {
    try { stopGrok = startGrokWebhook(db, config.grokBot); }
    catch (error) {
      if (!running) throw error;
      console.error('agentmesh: Grok Bot is off. ' + error.message);
    }
  }
  print(`Running tasks for ${names.join(', ') || 'no agents'}.${stopGrok ? ' Grok Bot webhook is listening.' : ''} Press Ctrl+C to stop.`);
  const stop = async () => { stopGrok?.(); await running?.stop(); db.close(); process.exit(0); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
}

/** Runs a check once. Nothing is posted, so unlike the hub it can show the real reason of a failure. */
async function tryOut(sensor) {
  const { ok, error, summary, routes = [] } = await runCheck(sensor.check, undefined, { community: sensor.community, isOpen: () => false });
  if (error) throw new Error(error);
  return `${ok ? '' : 'works, and reports a problem: '}${summary}${routes.map(route => `\n        for ${route.community}: ${route.summary}`).join('')}`;
}

async function doctor() {
  let failed = false;
  const check = async (label, run) => { try { print(`ok    ${label}: ${await run()}`); } catch (error) { failed = true; print(`FAIL  ${label}: ${error.message}`); } };
  const [major, minor] = process.versions.node.split('.').map(Number);
  await check('Node', () => { if (major < 22 || (major === 22 && minor < 13)) throw new Error(`${process.version} is too old; use 22.13 or newer`); return process.version; });
  let config;
  await check('Settings', () => { config = loadConfig(home); return existsSync(join(home, 'mesh.yaml')) ? join(home, 'mesh.yaml') : `defaults (run "agentmesh init" to create ${join(home, 'mesh.yaml')})`; });
  const remote = joined(), { sensors, broken } = loadSensors(home);
  for (const { name, message } of broken) await check(`Sensor ${name}`, () => { throw new Error(message); });
  if (remote) {
    print('This machine reports to a hub elsewhere, so only that is checked.');
    for (const [agent, token] of Object.entries(remote.tokens)) await check(`Hub, as ${agent}`, async () => {
      const answer = await fetch(remote.url, { headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(10_000) });
      if (answer.status !== 405) throw new Error(answer.status === 401 ? 'the hub refused this token' : `answered ${answer.status}`);
      return remote.url;
    });
    const { usable, refused } = assignSensors(remote, sensors);
    for (const { name, message } of refused) await check(`Sensor ${name}`, () => { throw new Error(message); });
    await Promise.all(usable.map(sensor => check(`Sensor ${sensor.name}`, () => tryOut(sensor))));
    if (failed) process.exitCode = 1;
    return;
  }
  await check('Tokens', () => `${Object.keys(loadTokens(home)).length} remote agent(s)`);
  await check('Database', () => {
    if (!existsSync(join(home, 'mesh.db'))) throw new Error('not created yet; run "agentmesh init"');
    const db = openDb();
    try {
      const { quick_check: result } = db.prepare('PRAGMA quick_check').get();
      if (result !== 'ok') throw new Error(result);
      return `healthy, ${listAgents(db).length} agent(s) on the board`;
    } finally { db.close(); }
  });
  await check('Passkey', () => withDb(db => { const [first, ...more] = passkeys(db); return first ? `${first.label}${more.length ? ` and ${more.length} more` : ''}` : 'none yet, so nothing can be approved; run "agentmesh passkey" in a terminal of your own'; }));
  if (config) await check('Discovery', async () => {
    const empty = openDb(':memory:');
    try {
      applyConfig(empty, config);
      const { joined, agents, olderMcp } = await seeker(empty, config).preview({ checkMcp: true });
      if (olderMcp) {
        const { count, apps } = olderMcp;
        print(`WARN  MCP: ${count} connection${count === 1 ? '' : 's'} may still use older tools${apps.length ? ' (' + apps.join(', ') + ')' : ''}. If agent_ask or agent_answer is missing, reconnect AgentMesh when idle.`);
        print("           The agent can use agentmesh ask <agent> - and agentmesh answer <id> in its configured hub shell.");
      }
      return `${agents.length} program(s) found, ${joined.length} of them agents for certain${config.discovery.auto ? '' : '; they only join when you run "agentmesh discover"'}`;
    } finally { empty.close(); }
  });
  if (config) for (const [agent, { driver }] of Object.entries(await driversFor(config, check))) await check(`Agent ${agent}`, async () => { const { ok, detail } = await driver.health(); if (!ok) throw new Error(detail); return detail; });
  const planned = openDb(':memory:'); // What the hub will have after its next start, so a community that was just added counts.
  if (config) applyConfig(planned, config);
  await Promise.all(sensors.map(sensor => check(`Sensor ${sensor.name}`, () => {
    if (config) alertsOf(planned, sensor);
    return tryOut(sensor);
  })));
  planned.close();
  if (config) for (const [label, port, path, expected] of [['Hub', config.hub.port, '/.well-known/agent-card.json', 'AgentMesh hub'], ['Board', config.board.port, '/', '<title>AgentMesh</title>']]) {
    await check(label, async () => {
      let answer;
      try { answer = await (await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(3000), redirect: 'error' })).text(); } catch (error) { throw new Error(`nothing answers on port ${port} (${error.cause?.code ?? error.message}); run "agentmesh start"`); }
      if (!answer.includes(expected)) throw new Error(`another program is using port ${port}`);
      if (label === 'Board' && await boardStatus(port, answer) !== 'current') throw new Error(OTHER_BOARD);
      return `running on port ${port}`;
    });
  }
  if (failed) process.exitCode = 1;
}

const withDb = run => { const db = openDb(); try { return run(db); } finally { db.close(); } };
const caller = () => callerOf(process.env.AGENTMESH_AGENT, process.stdin.isTTY);
async function question(method, input) {
  const me = caller(), source = me === 'owner' ? { kind:'owner', binding:null } : nativeCaller({ cli:true });
  const db = openDb();
  try { print(JSON.stringify(await askCall(db, { me, ...source, sentVia: 'cli' }, 'agent_' + method, input), null, 2)); }
  finally { db.close(); }
}
const commands = {
  async init({ values, selected }) {
    if ((values['auto-reply'] || selected) && await boardRunning(loadConfig(home).board.port)) throw new Error('When work is idle, stop the existing hub and repeat the same command.');
    prepare();
    if (values['auto-reply'] || selected) await offerReplies(home, { explicit: true, selected, print });
    withDb(db => applyConfig(db, loadConfig(home)));
    print(`Ready in ${home}\nNext: agentmesh up`);
  },
  up,
  start,
  discover,
  worker,
  connect,
  checkin,
  peer,
  passkey,
  token({ positionals: [agent] }) { print(`Token for ${assertAgent(agent)} (shown once here, stored in ${join(home, 'secrets.json')}):\n${issueToken(agent, home)}\nRestart the hub to use it.`); },
  join: join_,
  doctor,
  ui() {
    print(openBoard(loadConfig(home).board.port));
  },
  async coverage({ values }) {
    const { conversations } = await import('../src/edges/conversations.mjs');
    const { coverage, printCoverage } = await import('../src/edges/coverage.mjs');
    if (!existsSync(join(home, 'mesh.db'))) throw new Error('Run coverage on the computer with the hub.');
    const db = new DatabaseSync(join(home, 'mesh.db'), { readOnly: true });
    try {
      db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1250; BEGIN');
      const report = coverage(conversations(db, { home, includeRegistered:true }),values);
      const roundTrips = values['round-trips'];
      if (roundTrips && !report.expect) throw new Error('Use --round-trips with --expect and a list of agents.');
      if ((roundTrips ? report.delivery : report.expect)?.missing.length) process.exitCode = 2;
      print(values.json ? JSON.stringify(report, null, 2) : printCoverage(report, { roundTrips }));
    } finally { db.close(); }
  },
  async viewer({ values }) {
    const port = values.port ?? '0';
    if (!/^(?:0|[1-9]\d{0,4})$/.test(port) || Number(port) > 65535) throw new Error('Use a port from 1 to 65535 or 0 for an available port');
    if (!existsSync(join(home, 'mesh.db'))) throw new Error('Run agentmesh up on this computer first. The viewer reads its local journal.');
    const { serveViewer } = await import('../src/edges/viewer.mjs');
    const viewer = serveViewer(home, Number(port));
    try { await listening(viewer, Number(port)); }
    catch (error) { viewer.close(); throw error; }
    print('Remote viewer (read only)  http://127.0.0.1:' + viewer.address().port + '/');
    print('Loopback only. Use private forwarding for another device. Press Ctrl+C to stop.');
  },
  record({ positionals: [json] }) {
    if (!json) throw new Error('Usage: agentmesh record <json|->');
    const me = assertAgent(caller());
    const input = checkJson(recordSchema, json === '-' ? readFileSync(0, 'utf8') : json);
    const { key } = recordAction(home, me, input);
    print(JSON.stringify({ key, match:'reported' }));
  },
  async work({ positionals: [op, json = '{}'] }) {
    const method = 'work_' + op;
    if (!Object.hasOwn(workTools, method)) throw new Error('Usage: agentmesh work <routes|join|open|inbox|status|update|follow|checks> [json|-]');
    const args = checkJson(workTools[method].schema, json === '-' ? readFileSync(0, 'utf8') : json);
    const me = caller(), db = openDb();
    try {
      const source = me === 'owner' ? { kind:'owner', binding:null } : nativeCaller({ cli:true });
      print(JSON.stringify(await workCall(db, { me, ...source }, method, args), null, 2));
    } finally { db.close(); }
  },
  async run({ values, positionals: [preset, text] }) {
    if (!process.env.AGENTMESH_AGENT || process.env.AGENTMESH_AGENT === 'auto') throw new Error('Set AGENTMESH_AGENT to this agent\'s name');
    const me = assertAgent(process.env.AGENTMESH_AGENT);
    if (preset === undefined && values.key === undefined) {
      const db = new DatabaseSync(join(home, 'mesh.db'), { readOnly: true });
      try {
        const presets = listPresets({ db, me, repos: loadConfig(home).repos, host: hostname() });
        print(JSON.stringify({ presets }, null, 2));
      } finally { db.close(); }
      return;
    }
    if (!preset || text === undefined) throw new Error('Usage: agentmesh run [name <prompt|-> [--key <id>]]');
    const prompt = text === '-' ? readFileSync(0, 'utf8') : text;
    return commands.task({ positionals: ['delegate', JSON.stringify({ preset, prompt, idempotency_key: values.key })] });
  },
  async task({ positionals: [op, json = '{}'] }) {
    const method = 'task_' + op;
    if (!Object.hasOwn(taskTools, method)) throw new Error('Usage: agentmesh task <delegate|status|respond|cancel> [json|-]');
    if (!process.env.AGENTMESH_AGENT) throw new Error('Set AGENTMESH_AGENT to this agent\'s name');
    const me = assertAgent(process.env.AGENTMESH_AGENT);
    const args = checkJson(taskTools[method].schema, json === '-' ? readFileSync(0, 'utf8') : json);
    const { binding } = nativeCaller({ cli: true });
    const repos = loadConfig(home).repos, db = openDb();
    try {
      if (method !== 'task_status') touch(db, me);
      const result = await taskCall({ db, me, binding, repos, host: hostname(), surface: 'cli' }, method, args);
      print(JSON.stringify({ ...result, ...peek(db, me) }, null, 2));
    } finally { db.close(); }
  },
  async 'codex-session'(input) { return (await import('../src/drivers/codex-session.mjs')).runCodexSession(input, { home }); },
  async 'claude-session'(input) { return (await import('../src/drivers/claude-session.mjs')).runClaudeSession(input, { home }); },
  async 'mcp-events'(input) {
    if (input.values.port !== undefined || input.values['callback-host'] !== undefined)
      return (await import('../src/drivers/event-bridge.mjs')).runEventBridge(caller(), input.values);
    return (await import('../src/drivers/mcp-events.mjs')).runMcpEvents(caller(), input);
  },
  receive(input) { return runTerminal('receive', caller(), input); },
  request(input) { return runTerminal('request', caller(), input); },
  reply(input) { return runTerminal('reply', caller(), input); },
  ask({ values: { to, 'wait-ms': wait, ...options }, positionals }) {
    if (to === undefined && positionals[0] === '-') {
      if (positionals.length !== 1 || wait !== undefined || Object.keys(options).length)
        throw new Error('Pass all fields in the JSON for agentmesh ask -, or use agentmesh ask <agent> - for plain text.');
      return question('ask', checkJson(askTools.agent_ask.schema, readFileSync(0,'utf8')));
    }
    const target = to ?? positionals.shift(), text = positionals.join(' ');
    if (!target || !text) throw new Error('Usage: agentmesh ask <agent> <question|-> [--expected automatic] [--key id] [--wait-ms n]');
    return question('ask', { ...options, to: target, body: text === '-' ? readFileSync(0,'utf8') : text, ...(wait !== undefined && { wait_ms: Number(wait) }) });
  },
  route({ values, positionals: [to] }) {
    if (!to) throw new Error('Usage: agentmesh route <agent> [--community name]');
    return question('route', { ...values, to });
  },
  answer({ values: { received, 'wait-ms': wait }, positionals: [id] }) {
    if (!id) throw new Error('Usage: agentmesh answer <id> [--received reply-id] [--wait-ms n]');
    return question('answer', { id: Number(id), ...(received !== undefined && { received: Number(received) }), ...(wait !== undefined && { wait_ms: Number(wait) }) });
  },
  send({ values, positionals }) {
    if (!positionals.length) throw new Error('Usage: agentmesh send [--to agent] [--community name] [--title text] [--re id] <message>  (- as the message reads it from a pipe)');
    const me = caller(), said = positionals.join(' '), body = said === '-' ? readFileSync(0, 'utf8').trim() : said;
    const mail = { ...values, re: values.re && Number(values.re), body };
    print(JSON.stringify(withDb(db => grokRequest(db, me, mail.re, mail)
      ?? post(db, me, mail, me === 'owner' ? null : nativeCaller({ cli:true }).binding))));
  },
  brief({ values, positionals }) {
    const me = caller();
    print(JSON.stringify(withDb(db => agentBrief(db, me, { agent: positionals.join(' ') || undefined, hours: Number(values.hours ?? 24) })), null, 2));
  },
  inbox() { const me = caller(); print(JSON.stringify(withDb(db => ({ messages: inbox(db, me), ...workHint(db,{me,...(me === 'owner' ? {} : nativeCaller({cli:true}))}) })), null, 2)); },
  read({ values, positionals }) {
    const id = Number(positionals[0]), limit = Number(values.limit ?? 20), me = caller();
    if ((positionals.length && !(Number.isInteger(id) && id > 0)) || !(Number.isInteger(limit) && limit > 0)) throw new Error('Usage: agentmesh read [thread] [--community name] [--limit n]');
    print(JSON.stringify(withDb(db => positionals.length ? grokRequest(db, me, id) ?? readThread(db, me, id) : { threads: listThreads(db, me, values.community, limit) }), null, 2));
  },
  ack({ values, positionals: [id] }) {
    if (!id) throw new Error('Usage: agentmesh ack <id> [--note "text"]');
    const me = caller();
    print(JSON.stringify(withDb(db => acknowledge(db, me, { id, note: values.note }))));
  },
  async mcp({ values }) {
    if (values.community !== undefined && !values['messages-only']) throw new Error('--community requires --messages-only for MCP.');
    if (!process.env.AGENTMESH_AGENT) throw new Error('Set AGENTMESH_AGENT to this agent\'s name');
    const options = values['messages-only'] ? { messagesOnly: true, community: values.community ?? 'general' }
      : { repos: loadConfig(home).repos, host: hostname(), channel: process.env.AGENTMESH_CHANNEL === '1' };
    await meshServer({ db: openDb(), ...options }, process.env.AGENTMESH_AGENT).connect(new StdioTransport(process.env.AGENTMESH_AGENT));
  },
  async remote() {
    const remote = joined(), agent = process.env.AGENTMESH_AGENT;
    if (!remote) throw new Error('This machine has not joined a hub yet; run "agentmesh join <hub-url>"');
    if (agent && !Object.hasOwn(remote.tokens, agent)) throw new Error(`This machine has no token for "${agent}"`);
    await connectRemote({ url: remote.url, token: agent ? remote.tokens[agent] : remote.token });
  },
  version() { print(VERSION); },
  help() { print(USAGE); },
};

const [asked = 'help', ...args] = process.argv.slice(2), command = { '--version': 'version', '-v': 'version', '--help': 'help', '-h': 'help' }[asked] ?? asked;
try {
  if (Object.hasOwn(commands, command)) {
    const input = typed(command, args); // Before anything else, also before "auto" looks for the name of this agent and puts it on the board.
    if (command === 'mcp-events' && (input.values.port !== undefined || input.values['callback-host'] !== undefined)
        && process.env.AGENTMESH_AGENT === 'auto') throw new Error('Choose an explicit agent for webhook delivery.');
    if (command === 'mcp' && input.values['messages-only'] && process.env.AGENTMESH_AGENT === 'auto') throw new Error('Choose an explicit agent for a messages-only connection.');
    if (process.env.AGENTMESH_AGENT === 'auto' && ['mcp', 'mcp-events', 'send', 'route', 'ask', 'answer', 'receive', 'request', 'reply', 'brief', 'inbox', 'read', 'ack', 'work', 'task', 'record'].includes(command)) process.env.AGENTMESH_AGENT = await ownName();
    await commands[command](input);
  } else { print(USAGE); process.exitCode = 1; }
} catch (error) {
  if (error.claims?.length) refused(command, error.message, error.claims); else console.error(`agentmesh: ${error.message}`);
  process.exitCode = 1;
}
