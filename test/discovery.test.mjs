// Finding the agents that run on this computer: which programs count, what they are called, and when they join and leave the board.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { inspect, promisify } from 'node:util';
import { blindSpots } from '../src/core/blindspots.mjs';
import { routeFor } from '../src/core/ask.mjs';
import { agentBrief, listAgents } from '../src/core/brief.mjs';
import { TEMPLATE, applyConfig, parseConfig } from '../src/core/config.mjs';
import { openDb } from '../src/core/db.mjs';
import { inbox, post, readThread, status, touch } from '../src/core/forum.mjs';
import { openLive } from '../src/core/live.mjs';
import { agentNow } from '../src/core/now.mjs';
import { commandLines, isAlive, killTree, listProcesses, parsePs, processStamp, spawnTree, withoutSecrets } from '../src/core/process.mjs';
import { ignoreFound, programs, retireStopped, rosterView, syncRoster } from '../src/core/roster.mjs';
import { OWNER, canSee, defineCommunity, grantTier, maxTier } from '../src/core/scopes.mjs';
import { listSessions, saveSessions } from '../src/core/sessions.mjs';
import { connectText } from '../src/core/setup.mjs';
import { claim, delegate, finish } from '../src/core/tasks.mjs';
import { connection, joinWork } from '../src/core/work-routes.mjs';
import { installedPrograms, isTemporary } from '../src/discovery/connect.mjs';
import { lastChange, parsePorts } from '../src/discovery/evidence.mjs';
import { findAgents, lineOf } from '../src/discovery/harnesses.mjs';
import { discovery } from '../src/discovery/index.mjs';
import { scan } from '../src/discovery/scan.mjs';
import { BUILT_IN, readSignatures, signatures } from '../src/discovery/signatures.mjs';
import { DatabaseSync } from '../src/core/sqlite.mjs';
import { digest } from '../src/sensors/collectors/shared.mjs';
import { serveBoard } from '../src/edges/web-board.mjs';
import { addressOf } from './helpers/localhost.mjs';
import { softKey } from './helpers/passkey.mjs';

const CLI = fileURLToPath(new URL('../bin/agentmesh.mjs', import.meta.url));
const MIN = 60_000, HOUR = 60 * MIN, T0 = Date.now() - 6 * HOUR;
const clean = (t, dir, first = () => {}) => t.after(() => { first(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
function mesh(t) {
  const home = mkdtempSync(join(tmpdir(), 'mesh-')), db = openDb(join(home, 'mesh.db'));
  clean(t, home, () => db.close());
  return { home, db };
}
/** One process. The path is taken from the command when that is enough. */
const proc = (pid, command, { ppid = 1, path = /^"([^"]+)"/.exec(command)?.[1] ?? command.split(' ')[0], started = T0 } = {}) => ({ pid, ppid, name: path.split(/[\\/]/).at(-1), path, command, started });
/** What scan() returns for one session, without a computer behind it. */
const agent = (pid, over = {}) => ({ pid, started: T0, harness: 'claude-code', label: 'Claude Code', sure: true, silent: false, spot: 'spot-shop', place: 'shop', hidden: false, session: null, state: 'running', at: T0, wanted: [], base: ['claude', 'shop'], ...over });
const names = db => listAgents(db).map(a => a.name).sort();

// Keep real process tests in one file, outside the concurrent fixtures. On Windows
// a process stamp and two simultaneous PowerShell scans can time each other out.
test('killTree stops a real process and its children', async t => {
  const script = "const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); console.log(c.pid); setInterval(() => {}, 1000);";
  const parent = spawnTree(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { if (parent.pid && parent.exitCode === null && parent.signalCode === null) return killTree(parent.pid); });
  const child = Number(String((await once(parent.stdout, 'data'))[0]).trim());
  assert.ok(isAlive(parent.pid) && isAlive(child));
  const stamp = await processStamp(parent.pid);
  assert.ok(stamp);
  assert.equal(await processStamp(parent.pid), stamp, 'the stamp is stable');
  assert.equal(await killTree(parent.pid), true);
  for (let i = 0; i < 40 && isAlive(child); i++) await sleep(50);
  assert.ok(!isAlive(child), 'the grandchild is gone too');
  assert.equal(await processStamp(parent.pid), null);
  for (const pid of [0, 1, -1, process.pid, 1.5]) await assert.rejects(killTree(pid), /Refusing/);
});

describe('discovery', () => {

const config = (more = {}) => parseConfig(JSON.stringify(more));

test('ps output becomes a list of processes, also when a path has spaces', () => {
  const rows = '    1     0 Mon Dec 28 08:00:00 2026 /sbin/launchd\n  420     1 Mon Dec 28 09:05:07 2026 /Applications/Grok Bot.app/Contents/MacOS/Grok Bot --hidden\n  421   420 Tue Dec  1 09:05:07 2026 node /x/cli.js mcp\nnonsense\n';
  const list = parsePs(rows, '    1 /sbin/launchd\n  420 /Applications/Grok Bot.app/Contents/MacOS/Grok Bot\n  421 node\n');
  assert.deepEqual(list.map(p => [p.pid, p.ppid, p.name]), [[1, 0, 'launchd'], [420, 1, 'Grok Bot'], [421, 420, 'node']]);
  assert.equal(list[1].path, '/Applications/Grok Bot.app/Contents/MacOS/Grok Bot');
  assert.equal(list[1].started, new Date(2026, 11, 28, 9, 5, 7).getTime());
  assert.deepEqual(findAgents(list).map(a => a.harness), ['grok-bot']);
});

test('a program that runs in Node is found on Linux, where Node 24 and later hide its name', () => {
  const at = 'Mon Dec 28 09:05:07 2026', list = parsePs(`  10     1 ${at} node /usr/lib/node_modules/@google/gemini-cli/dist/index.js\n  11     1 ${at} /opt/node/bin/node /x/shop-agent.js serve\n  12     1 ${at} /home/me/bin/opencode\n`, '   10 MainThread\n   11 node-MainThread\n   12 MainThread\n');
  assert.deepEqual(list.map(p => p.name), ['node', 'node', 'opencode']);
  assert.deepEqual(findAgents(list).map(a => [a.harness, a.sure]), [['gemini', true], ['opencode', true], ['shop-agent', false]]);
});

test('the list of this computer has this process and the one that started it', async () => {
  const list = await listProcesses(), me = list.find(p => p.pid === process.pid);
  assert.equal(me.ppid, process.ppid);
  assert.ok(Math.abs(me.started - (Date.now() - process.uptime() * 1000)) < 5000, 'with the right start time');
  assert.equal(lineOf(list, process.pid)[0], me);
});

test('values that look like a secret are taken out of a command line', () => {
  const secret = 'hunter2-Zz9/x', secrets = [`tool --api-key ${secret} go`, `tool --api-key=${secret} go`, `tool --apiKey "${secret}" go`, `tool -token ${secret} go`, `tool --auth-token '${secret} and more' go`, `tool "--password=${secret} and more" go`, `env OPENAI_API_KEY=${secret} tool go`,
    `tool --key ${secret} go`, `tool --client-secret ${secret} go`, `curl -H "Authorization: Bearer ${secret}" go`, `tool --header "x-api-key: ${secret}" go`, `tool http://localhost:1/mcp?key=${secret}&x=1 go`, `tool https://me:${secret.replace('/', '')}@host/x go`, `tool "{\\"apiKey\\":\\"${secret}\\"}" go`, `tool --config {"token":"${secret}"} go`];
  for (const command of secrets) { const left = withoutSecrets(command); assert.ok(!left.includes('hunter2') && !left.includes('and more') && left.includes('***') && left.endsWith(' go'), left); }
  for (const start of ['sk-ant-', 'ghp_', 'xoxb-', 'AIza', 'AKIA', 'eyJh.']) assert.equal(withoutSecrets(`tool ${start}${'A1'.repeat(15)} go`), 'tool *** go', start); // Put together here, so that nobody's scanner takes this file for a leak.
  for (const plain of ['claude --continue', 'codex --cd C:\\code\\key-store exec', 'node /x/bin/agentmesh.mjs mcp', 'tool --max-tokens 500 --tokenizer fast --keyboard us', 'claude --resume 0b9c3f0e-1111-4222-8333-444455556666', 'monkey business']) assert.equal(withoutSecrets(plain), plain);
  const begun = performance.now();
  withoutSecrets(`tool ${'a'.repeat(100_000)} ${'key-'.repeat(25_000)} ${'"token'.repeat(10_000)}`);
  assert.ok(performance.now() - begun < 2000, 'also when it is very long');
});

test('nothing but the name of a program or a script becomes the name of an agent', () => {
  const named = command => findAgents([proc(10, command, { path: `/usr/bin/${command.split(' ')[0]}` })]).map(a => a.label);
  for (const command of ['node --api-key sk-gpt-hunter2 app.js', 'node --pass claude-hunter2 /x/server.js', 'python3 -c "from my.agent import run; run(1)"', 'node -e "require(\'my-agent\')"', 'node --eval my-agent']) assert.deepEqual(named(command), [], command);
  assert.deepEqual(['node --no-warnings /x/shop-agent.js', 'python3 -X utf8 shop-agent.py', 'node shop-agent serve', 'python3 -m shop-agent'].flatMap(named), Array(4).fill('Shop-agent'), 'a script is still found behind options');
});

test('a secret on the command line of a real program is not stored, shown or logged', async t => {
  const { home, db } = mesh(t), logged = [], log = t.mock.method(console, 'error', (...line) => { logged.push(line); }), script = join(home, 'shop-agent.js');
  writeFileSync(script, "process.stdout.write('up'); setInterval(() => {}, 1000);");
  const child = spawn(process.execPath, [script, 'serve', '--api-key', 'hunter2-one', '--token=hunter2-two', '-H', 'Authorization: Bearer hunter2-three', 'https://me:hunter2-four@localhost/', 'hunter2-plain'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  t.after(() => child.kill());
  await once(child.stdout, 'data');
  let command;
  const list = async () => { const all = await listProcesses(), p = all.find(p => p.pid === child.pid); command = p.command; return [{ ...p, ppid: 0 }]; }; // Whoever runs this test is an agent of its own, perhaps.
  const finder = discovery(db, { config: config(), look: options => scan({ ...options, list, ports: async () => [], claudeHomes: [join(home, 'none')] }) }), server = serveBoard({ db, discovery: finder }, { port: 0 }), base = await addressOf(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const texts = [await fetch(`${base}/api/discover`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: '{}' }), await fetch(`${base}/api/discover`)].map(r => r.text());
  const { running: [offer] } = JSON.parse(await texts[1]);
  assert.deepEqual([offer.label, offer.sure], ['Shop-agent', false], 'it is found');
  assert.ok(command.includes('serve') && !/hunter2-(?:one|two|three|four)/.test(command), 'known forms are gone from the list itself');
  await finder.add(offer.id); await finder.look({ all: true });
  const stored = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map(({ name }) => db.prepare(`SELECT * FROM "${name}"`).all());
  for (const text of [...await Promise.all(texts), JSON.stringify(stored), JSON.stringify(finder.details()), JSON.stringify(await finder.preview()), JSON.stringify(await fetch(`${base}/api/agents`).then(r => r.json())), JSON.stringify(logged)]) assert.ok(!text.includes('hunter2') && !text.includes('serve'), text.slice(0, 300));
  log.mock.restore();
});

describe('fixtures', { concurrency: 6 }, () => {

test('known programs are found on every system, and their helpers are not', () => {
  const kinds = list => findAgents(list).map(a => a.harness);
  assert.deepEqual(kinds([
    proc(10, 'C:\\Users\\me\\.local\\bin\\claude.exe --continue'),
    proc(11, '"C:\\Program Files\\nodejs\\node.exe" "C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js"'),
    proc(12, '"C:\\Program Files\\WindowsApps\\Claude_1.2_x64__abc\\app\\claude.exe"'), proc(13, '"C:\\Program Files\\WindowsApps\\Claude_1.2_x64__abc\\app\\claude.exe" --type=renderer', { ppid: 12 }),
    proc(14, '"C:\\Users\\me\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe"'), proc(15, '"C:\\Users\\me\\AppData\\Local\\Programs\\Grok Bot\\Grok Bot.exe"'),
  ]), ['claude-code', 'codex-cli', 'claude-desktop', 'antigravity', 'grok-bot']);
  assert.deepEqual(kinds([proc(10, '/usr/local/bin/claude'), proc(11, 'node /usr/lib/node_modules/@google/gemini-cli/dist/index.js', { path: '/usr/bin/node' }), proc(12, '/usr/bin/python3 -m hermes_cli.main gateway run'), proc(13, '/home/me/.opencode/bin/opencode')]), ['claude-code', 'gemini', 'hermes', 'opencode']);
  assert.deepEqual(kinds([proc(10, '/usr/local/bin/claude mcp list'), proc(11, '/usr/bin/vim claude'), proc(12, '/usr/bin/grep codex'), proc(13, '/usr/local/bin/codex login')]), [], 'a name in an argument, or a command that is no session, does not count');
});

test('a program inside another counts once, unless it has a session of its own', () => {
  const list = [proc(10, '/usr/local/bin/claude'), proc(11, '/usr/local/bin/claude -p hi', { ppid: 10 }), proc(12, '/usr/local/bin/codex exec go', { ppid: 10 })];
  assert.deepEqual(findAgents(list).map(a => [a.pid, a.headless]), [[10, false], [12, true]]);
  assert.deepEqual(findAgents(list, { isSession: p => p.pid === 11 }).map(a => a.pid), [10, 11, 12]);
});

test('what AgentMesh started for a message is not a new agent', () => {
  const list = [proc(10, 'node /x/bin/agentmesh.mjs worker', { path: '/usr/bin/node' }), proc(11, '/usr/local/bin/claude --print', { ppid: 10 }), proc(12, '/usr/local/bin/claude')];
  assert.deepEqual(findAgents(list).map(a => a.pid), [12]);
});

test('a parent that began later only has the number of the real one', () => {
  const list = [proc(10, 'node /x/bin/agentmesh.mjs worker', { path: '/usr/bin/node', started: T0 + HOUR }), proc(11, '/usr/local/bin/claude', { ppid: 10 })];
  assert.deepEqual(lineOf(list, 11).map(p => p.pid), [11]);
  assert.deepEqual(findAgents(list).map(a => a.pid), [11]);
});

test('an unknown program with an MCP server is offered, and one that uses AgentMesh is an agent', () => {
  const list = [proc(10, '/opt/newbot/newbot'), proc(11, 'node /x/some-mcp-server/index.js', { ppid: 10, path: '/usr/bin/node' }), proc(20, '/opt/ours/ours'), proc(21, 'node /x/bin/agentmesh.mjs mcp', { ppid: 20, path: '/usr/bin/node' }),
    proc(30, '/usr/bin/bash'), proc(31, 'node /x/some-mcp-server/index.js', { ppid: 30, path: '/usr/bin/node' }), proc(40, '/usr/lib/firefox/firefox'), proc(41, 'node /x/some-mcp-server/index.js', { ppid: 40, path: '/usr/bin/node' })];
  assert.deepEqual(findAgents(list).map(a => [a.harness, a.sure]), [['newbot', false], ['ours', true]]);
  assert.deepEqual(findAgents(list, { ignore: ['ours'], harnesses: [{ name: 'my-bot', match: 'newbot' }] }).map(a => [a.harness, a.sure]), [['my-bot', true]], 'the settings can add a program and leave one out');
});

test('a program that only sounds like an agent is offered with the reason, and background programs are not', () => {
  const found = list => findAgents(list).map(a => [a.harness, a.sure, a.why]), node = '/usr/bin/node', why = 'Its name sounds like an agent';
  assert.deepEqual(found([proc(10, '/opt/tools/shop-agent serve'), proc(11, 'node /srv/node_modules/@acme/llm-worker/dist/index.js', { path: node }), proc(12, '/usr/bin/python3 /home/me/research-agent/main.py')]), [['shop-agent', false, why], ['acme-llm-worker', false, why], ['research-agent', false, why]]);
  assert.deepEqual(found(['/usr/bin/ssh-agent -s', '/opt/gpg-agent', '/opt/dd/trace-agent', '/usr/libexec/some-agent', 'C:\\Windows\\System32\\some-agent.exe', '/opt/copilot-language-server --stdio', '/opt/claude-installer', '/usr/bin/vim my-agent', 'node /x/build/index.js'].map((command, i) => proc(20 + i, command, command.startsWith('node') ? { path: node } : {}))), []);
  assert.deepEqual(found([proc(10, 'C:\\Windows\\System32\\services.exe'), proc(11, 'C:\\Acme\\acme-agent.exe', { ppid: 10 })]), [], 'a service of Windows');
  assert.deepEqual(found([proc(10, '/usr/local/bin/claude'), proc(11, '/opt/my-agent run', { ppid: 10 })]).map(([harness]) => harness), ['claude-code'], 'what an agent started is part of its work');
});

test('a port or fresh files point to an agent that its program does not show', () => {
  const list = [proc(10, '/usr/bin/docker-proxy'), proc(11, '/usr/share/code/code'), proc(12, '/usr/share/code/code --type=renderer', { ppid: 11 })], look = options => findAgents(list, options).map(a => [a.pid, a.harness, a.sure]);
  assert.deepEqual(look({}), []);
  assert.deepEqual(look({ ports: [{ port: 4096, pid: 10 }, { port: 80, pid: 10 }], recent: new Map([['cline', Date.now()]]) }), [[10, 'opencode', false], [11, 'cline', false]]);
  assert.match(findAgents(list, { ports: [{ port: 4096, pid: 10 }] })[0].why, /port 4096, where OpenCode usually is/);
  assert.deepEqual(findAgents([...list, proc(13, '/usr/local/bin/opencode')], { ports: [{ port: 4096, pid: 13 }] }).map(a => [a.pid, a.sure]), [[13, true]], 'one that is seen by its program is there once');
  assert.deepEqual(findAgents([proc(10, '/usr/share/cursor/cursor')]).map(a => [a.harness, a.sure]), [['cursor', false]], 'an editor may be used without its agent');
});

test('the list of open ports is read on every system', () => {
  assert.deepEqual(parsePorts('  Proto  Local Address          Foreign Address        State           PID\r\n  TCP    127.0.0.1:4096         0.0.0.0:0              ABH\u00d6REN       77\r\n  TCP    [::1]:4096             [::]:0                 LISTENING       77\r\n  TCP    10.0.0.2:50000         1.2.3.4:443            ESTABLISHED     78\r\n', 'win32'), [{ port: 4096, pid: 77 }]);
  assert.deepEqual(parsePorts('p77\nf12\nn127.0.0.1:4096\nf13\nn[::1]:4096\np78\nf3\nn*:18789\n', 'darwin'), [{ port: 4096, pid: 77 }, { port: 18789, pid: 78 }]);
  assert.deepEqual(parsePorts('LISTEN 0      511        127.0.0.1:4096      0.0.0.0:*    users:(("opencode",pid=77,fd=19))\nLISTEN 0 128 [::]:22 [::]:*\n', 'linux'), [{ port: 4096, pid: 77 }]);
});

test('files count as fresh for a few minutes', async t => {
  const { home } = mesh(t), task = join(home, 'tasks', 'one'), file = join(task, 'ui.json'), set = at => [file, task, join(home, 'tasks')].forEach(path => utimesSync(path, new Date(at), new Date(at)));
  mkdirSync(task, { recursive: true }); writeFileSync(file, '{}');
  assert.ok(await lastChange([join(home, 'tasks')]));
  set(Date.now() - HOUR);
  assert.equal(await lastChange([join(home, 'tasks'), join(home, 'missing')]), 0);
  utimesSync(file, new Date(), new Date());
  assert.ok(await lastChange([join(home, 'tasks')]), 'also when only a file further down has changed');
});

test('the list of programs is a plain file, and the owner can add to it', t => {
  const { home } = mesh(t), logged = [], log = t.mock.method(console, 'error', line => { logged.push(line); });
  assert.ok(BUILT_IN.length > 30 && new Set(BUILT_IN.map(h => h.id)).size === BUILT_IN.length, 'each program is there once');
  assert.equal(signatures(home).length, BUILT_IN.length, 'without a file of their own');
  writeFileSync(join(home, 'harnesses.yaml'), 'harnesses:\n  - { id: shop-bot, label: Shop bot, program: shopbot*, not: [login] }\n  - { id: goose, label: My goose, program: gander }\n');
  const known = signatures(home), kinds = commands => findAgents(commands.map((command, i) => proc(10 + i, command)), { known }).map(a => a.label);
  assert.equal(known.length, BUILT_IN.length + 1);
  assert.deepEqual(kinds(['/opt/shopbot-2 go', '/opt/shopbot login', '/usr/bin/gander', '/usr/bin/goose', '/usr/bin/claude']), ['Shop bot', 'My goose', 'Claude Code']);
  assert.equal(logged.length, 0);
  writeFileSync(join(home, 'harnesses.yaml'), 'harnesses:\n  - { id: shop-bot, label: Shop bot, path: "(" }\n');
  assert.equal(signatures(home).length, BUILT_IN.length, 'a mistake there does not switch off the rest');
  assert.match(logged.join(), /harnesses\.0\.path: is not a regular expression/);
  log.mock.restore();
  for (const bad of ['harnesses: [{ id: x, label: X }]', 'harnesses: [{ id: "Not A Name", label: X, program: x }]', 'harnesses: [{ id: x, label: X, program: x, color: red }]']) assert.throws(() => readSignatures(bad, 'mine.yaml'), /^Error: mine\.yaml: harnesses\.0/);
});

test('the folder comes from the command line, or from the sessions that OpenCode keeps', async t => {
  const { home } = mesh(t), shop = join(home, 'shop'), api = join(home, 'api'), store = join(home, 'opencode');
  for (const folder of [shop, api, store]) mkdirSync(folder);
  const db = new DatabaseSync(join(store, 'opencode.db'));
  db.exec('CREATE TABLE session_v2 (id TEXT, directory TEXT, parent_id TEXT, time_created INTEGER)');
  const add = db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?)');
  add.run('old', home, null, T0 - HOUR); add.run('mine', api, null, T0 + 5000); add.run('child', home, 'mine', T0 + 6000);
  db.close();
  const list = async () => [proc(4_000_001, `/usr/local/bin/codex --cd "${shop}"`), proc(4_000_002, '/usr/local/bin/opencode')], none = join(home, 'none');
  const { agents } = await scan({ list, ports: async () => [], claudeHomes: [none], codexHome: none, openCodeHome: store });
  assert.deepEqual(agents.map(a => [a.harness, a.place]), [['codex-cli', 'shop'], ['opencode', 'api']]);
});

/** A folder that looks like a home with Claude Code sessions: { list, look } for processes with the given folder, start and record. */
function claudeHome(t, sessions) {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-')), home = join(dir, '.claude');
  clean(t, dir);
  mkdirSync(join(home, 'sessions'), { recursive: true });
  for (const { pid, folder, started = T0, ...record } of sessions) {
    mkdirSync(join(dir, folder), { recursive: true });
    writeFileSync(join(home, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId: `session-${pid}`, cwd: join(dir, folder), startedAt: started, status: 'idle', statusUpdatedAt: started, entrypoint: 'cli', ...record }));
  }
  const list = async () => sessions.map(({ pid, processStart, started = T0 }) => proc(pid, '/usr/local/bin/claude', { started: processStart ?? started }));
  return { dir, look: options => scan({ list, claudeHomes: [home], codexHome: join(dir, '.codex'), ...options }) };
}

test('every session gets a name of its own, made from its project', async t => {
  const { db } = mesh(t), { look } = claudeHome(t, [{ pid: 101, folder: 'Web Shop' }, { pid: 102, folder: 'Web Shop', started: T0 + MIN, status: 'busy' }, { pid: 103, folder: 'Web Shop', entrypoint: 'sdk-cli' }, { pid: 104, folder: 'api', status: 'waiting' }]);
  const { agents } = await look();
  assert.deepEqual(agents.map(a => a.state), ['running', 'working', 'running', 'waiting']);
  assert.deepEqual(syncRoster(db, agents, { all: true }).joined.sort(), ['claude-api', 'claude-web-shop', 'claude-web-shop-2', 'claude-web-shop-run']);
  assert.equal(db.prepare("SELECT pid FROM discovered WHERE name = 'claude-web-shop'").get().pid, 101, 'the oldest one has the plain name');
  assert.ok(listAgents(db).every(a => a.max_action_tier === 0), 'being found gives no rights');
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM discovered').all()).includes('session-101') && !JSON.stringify(db.prepare('SELECT * FROM discovered').all()).includes('mesh-'), 'no session id and no path is stored');
});

test('a record that is older than its process belongs to a program that is gone', async t => {
  const { look } = claudeHome(t, [{ pid: 101, folder: 'shop', processStart: T0 + HOUR }]);
  const { agents: [found] } = await look();
  assert.deepEqual([found.session, found.place], [null, null]);
});

test('a name that somebody chose comes first, and a session in a window comes before a run', async t => {
  const { db } = mesh(t), { dir, look } = claudeHome(t, [{ pid: 101, folder: 'shop', entrypoint: 'sdk-cli' }, { pid: 102, folder: 'shop', started: T0 + MIN }, { pid: 103, folder: 'api' }, { pid: 104, folder: 'odd' }, { pid: 105, folder: 'plain' }]);
  const declare = (folder, text) => writeFileSync(join(dir, folder, '.mcp.json'), text), named = name => JSON.stringify({ mcpServers: { mesh: { command: 'x', env: { AGENTMESH_AGENT: name } } } });
  declare('shop', named('shopkeeper')); declare('odd', '{ broken'); declare('plain', named('claude-code'));
  const { agents } = await look({ names: [{ path: join(dir, 'api'), name: 'api-bot' }] });
  syncRoster(db, agents, { all: true });
  const nameOf = pid => db.prepare('SELECT name FROM discovered WHERE pid = ?').get(pid).name;
  assert.deepEqual([102, 101, 103, 104, 105].map(nameOf), ['shopkeeper', 'claude-shop-run', 'api-bot', 'claude-odd', 'claude-plain'], 'a name that all sessions share is no name for one of them');
});

test('a private project does not give its name to anything that agents can read', async t => {
  const { db } = mesh(t), { look } = claudeHome(t, [{ pid: 101, folder: 'secret-client', status: 'busy' }, { pid: 102, folder: 'open-source' }]);
  defineCommunity(db, { name: 'work-private', restricted: true, members: ['alpha'] });
  const sensors = [{ community: 'activity', check: { type: 'claude_sessions', scope_rules: [{ match: /open-source/, community: 'activity' }], default_community: 'work-private', redact_patterns: [] } }];
  const { agents } = await look({ sensors, isOpen: room => room !== 'work-private' });
  assert.deepEqual(syncRoster(db, agents, { all: true }).joined.sort(), ['claude-open-source', 'claude-private']);
  for (const me of ['alpha', 'stranger']) assert.ok(!JSON.stringify([agentBrief(db, me, {}), agentBrief(db, me, { agent: 'claude-private' }), listAgents(db)]).includes('secret-client'), `${me} does not see it`);
  assert.equal(programs(db).get('claude-private').place, 'secret-client', 'the owner does');
  assert.match(agentNow(db, 'alpha', listAgents(db).find(a => a.name === 'claude-private')).doing, /^Working in a private project$/);
});

test('a made-up name never takes over an agent that is there already', t => {
  const { db } = mesh(t);
  grantTier(db, 'claude-shop', 2); touch(db, 'claude-shop-2');
  assert.deepEqual(syncRoster(db, [agent(1)], { all: true, reserved: new Set(['claude-shop-3']) }).joined, ['claude-shop-4']);
  assert.equal(listAgents(db).find(a => a.name === 'claude-shop-4').max_action_tier, 0);
  const long = syncRoster(db, [agent(1), ...[2, 3].map(pid => agent(pid, { spot: 'long', base: ['claude', 'a'.repeat(40)] }))], { all: true }).joined;
  assert.ok(new Set(long).size === 2 && long.every(name => /^[a-z0-9][a-z0-9-]{0,31}$/.test(name)), long.join());
});

test('a program that was started again is a new agent, and two sessions keep their names apart', t => {
  const { db } = mesh(t), sync = (list, now = Date.now()) => syncRoster(db, list, { all: true, now });
  assert.deepEqual(sync([agent(1), agent(2, { started: T0 + MIN, session: 'bbb' })]).joined, ['claude-shop', 'claude-shop-2']);
  assert.deepEqual(sync([agent(2, { started: T0 + MIN, session: 'bbb' })]).known, ['claude-shop-2'], 'the second keeps its name when the first ends');
  sync([]);
  assert.deepEqual(sync([agent(9, { started: T0 + HOUR, session: 'bbb' })]).joined, ['claude-shop-3'], 'also when it goes on with the same session, because any program can say that');
  assert.deepEqual(sync([agent(2, { started: T0 + MIN, session: 'bbb' }), agent(9, { started: T0 + HOUR, session: 'bbb' })]).known.sort(), ['claude-shop-2', 'claude-shop-3'], 'the very same process was only out of sight, as an editor is while its agent rests');
  assert.equal(db.prepare('SELECT count(*) AS n FROM discovered').get().n, 3);
});

test('a program that the owner keeps off the board stays off when it is started again', t => {
  // Fast restarts can share a scan timestamp. Keep that tie on every platform.
  const { db } = mesh(t), now = T0 + HOUR, sync = (list, more) => syncRoster(db, list, { all: true, now, ...more }), next = (pid, over) => agent(pid, { started: T0 + pid * MIN, ...over });
  sync([agent(1)]); ignoreFound(db, programs(db).get('claude-shop').id, now); sync([]);
  for (const pid of [2, 3]) { assert.deepEqual(sync([next(pid)]), { joined: [], known: [], waiting: 0 }); sync([]); }
  assert.deepEqual([names(db), db.prepare('SELECT count(*) AS n FROM discovered').get().n], [[], 2]);
  assert.deepEqual(sync([next(4)], { only: 4 }).joined, ['claude-shop-2'], 'until it makes contact');
  sync([]);
  assert.deepEqual(sync([next(5)]).joined, ['claude-shop-3']);
});

test('a program that is found never gets the tier or the token of an agent with the same name', async t => {
  const { db, home } = mesh(t), tierOf = name => maxTier(db, name), look = list => ({ look: async () => ({ agents: list, processes: list.map(a => ({ pid: a.pid, ppid: 1, name: 'x', path: 'x', command: 'x', started: a.started })) }) }), record = name => JSON.stringify([db.prepare('SELECT * FROM agent_cards WHERE name = ?').get(name), db.prepare('SELECT * FROM agents WHERE name = ?').get(name)]);
  // The owner raises an agent that was found. Its own process keeps the name, and the next one in the same place does not get it.
  syncRoster(db, [agent(1)], { all: true }); grantTier(db, 'claude-shop', 2);
  assert.deepEqual(syncRoster(db, [agent(1)], { all: true }).known, ['claude-shop'], 'the same process');
  syncRoster(db, [], { all: true });
  const before = record('claude-shop');
  for (const [pid, session] of [[2, null], [3, 'aaa']]) assert.deepEqual([syncRoster(db, [agent(pid, { started: T0 + pid * MIN, session })], { all: true }).joined, tierOf(`claude-shop-${pid}`)], [[`claude-shop-${pid}`], 0], 'a later process is a new agent without rights');
  assert.deepEqual([tierOf('claude-shop'), JSON.parse(record('claude-shop'))[0].skills_json], [2, JSON.parse(before)[0].skills_json]);
  // A name from the settings, from a project's .mcp.json, or the one name of an app.
  grantTier(db, 'codex', 1); touch(db, 'codex'); grantTier(db, 'free', 0); touch(db, 'laptop');
  const settings = config({ folders: { phone: { path: join(home, 'phone') } } }), codex = record('codex');
  const wants = ['codex', 'laptop', 'phone', 'free'].map((name, i) => agent(20 + i, { spot: `spot-${name}`, wanted: [{ name, given: i < 3 }] })), finder = discovery(db, { config: settings, tokens: ['laptop'], ...look(wants) });
  assert.deepEqual((await finder.look({ all: true })).joined.sort(), ['codex-2', 'free-2', 'laptop-2', 'phone-2']);
  assert.deepEqual([record('codex'), ...['codex-2', 'laptop-2', 'phone-2', 'free-2'].map(tierOf)], [codex, 0, 0, 0, 0]);
  // "Add" on the board and "auto" on the command line take the same way.
  grantTier(db, 'muse', 2);
  const unsure = agent(40, { spot: 'spot-muse', sure: false, wanted: [{ name: 'muse' }] }), second = discovery(db, { config: config(), ...look([unsure]) });
  await second.look();
  assert.deepEqual([(await second.add(second.view().running.find(a => !a.sure).id)).name, tierOf('muse-2')], ['muse-2', 0]);
  grantTier(db, 'night', 1);
  assert.equal(await discovery(db, { config: config(), ...look([agent(50, { spot: 'spot-night', wanted: [{ name: 'night', given: true }] })]) }).nameOf(50, { now: true }), 'night-2');
});

test('a program that is found never takes a name that somebody has, and gets none of its communities', async t => {
  const { db } = mesh(t), listed = config({ communities: [{ name: 'later', restricted: true, members: ['not-applied'] }], agents: { 'in-settings': { tier: 0 } } });
  defineCommunity(db, { name: 'work-private', restricted: true, members: ['plain', 'raised', 'never-seen', 'claude-listed', 'by-hand', 'by-contact'] });
  for (const name of ['plain', 'open', 'by-hand', 'by-contact']) touch(db, name);
  touch(db, 'raised'); grantTier(db, 'raised', 2); touch(db, 'away');
  retireStopped(db, { now: Date.now() + 8 * 24 * HOUR, keep: new Set(['plain', 'open', 'raised', 'by-hand', 'by-contact']) });
  post(db, 'raised', { title: 'Plan', body: 'For members only', community: 'work-private', to: 'plain' });
  const ofOthers = () => JSON.stringify(['agents', 'agent_cards', 'agent_communities', 'retired'].map(table => db.prepare(`SELECT * FROM ${table}`).all().filter(row => !/-2$|^brand-new$/.test(row.name ?? row.agent)))), before = ofOthers();
  const rights = name => [maxTier(db, name), canSee(db, name, 'work-private'), db.prepare('SELECT count(*) AS n FROM agent_communities WHERE agent = ?').get(name).n, inbox(db, name).length], none = [0, false, 0, 0];

  // Tier 0 or raised, on the board or gone from it, only listed as a member or in the settings, and wherever the name comes from.
  const taken = ['plain', 'raised', 'open', 'away', 'never-seen', 'not-applied', 'in-settings'], all = [...taken.map((name, i) => agent(20 + i, { spot: `spot-${name}`, wanted: [{ name, given: i % 2 > 0 }] })), agent(40, { spot: 'made-up', base: ['claude', 'listed'] }), agent(41, { spot: 'new', wanted: [{ name: 'brand-new' }] })];
  const finder = discovery(db, { config: listed, look: async () => ({ agents: all, processes: [proc(43, 'claude')] }) });
  assert.deepEqual((await finder.look({ all: true })).joined.sort(), [...taken.map(name => `${name}-2`), 'brand-new', 'claude-listed-2'].sort());
  // "Add" on the board, and "auto" in the settings of the program.
  all.push(agent(42, { spot: 'spot-hand', sure: false, wanted: [{ name: 'by-hand' }] }), agent(43, { spot: 'spot-contact', started: Date.now(), wanted: [{ name: 'by-contact', given: true }] }));
  await finder.look();
  assert.deepEqual([(await finder.add(finder.view().running.find(a => !a.sure).id)).name, await finder.nameOf(43, { now: true })], ['by-hand-2', 'by-contact-2']);
  for (const name of [...taken.map(name => `${name}-2`), 'brand-new', 'claude-listed-2', 'by-hand-2', 'by-contact-2']) assert.deepEqual(rights(name), none, name);
  assert.throws(() => post(db, 'plain-2', { title: 'x', body: 'x', community: 'work-private' }), error => error.code === 'not_found');
  assert.equal(ofOthers(), before, 'nothing about the others has changed');
  assert.equal(inbox(db, 'plain').length, 1, 'and their mail is still waiting for them');
});

test('a found agent that the owner lets into a community takes that with it when it ends', t => {
  const { db } = mesh(t), sync = list => syncRoster(db, list, { all: true }), bot = (pid, over) => agent(pid, { wanted: [{ name: 'shop-bot', given: true }], started: T0 + pid * MIN, session: 'aaa', ...over });
  sync([bot(1), agent(2, { spot: 'api', base: ['claude', 'api'], started: T0 + 2 * MIN })]);
  defineCommunity(db, { name: 'work-private', restricted: true, members: ['shop-bot', 'claude-api'] });
  assert.deepEqual([sync([bot(1)]).known, canSee(db, 'shop-bot', 'work-private')], [['shop-bot'], true], 'the program that has the name keeps it');
  const joined = sync([bot(3), agent(4, { spot: 'api', base: ['claude', 'api'], started: T0 + 4 * MIN })]).joined.sort();
  assert.deepEqual([joined, joined.map(name => [maxTier(db, name), canSee(db, name, 'work-private')])], [['claude-api-2', 'shop-bot-2'], [[0, false], [0, false]]], 'the next ones in the same places do not');
});

test('nothing that describes a program can give it a tier', t => {
  const { home, db } = mesh(t), warned = t.mock.method(console, 'error', () => {});
  for (const extra of ['tier: 2', 'max_action_tier: 2', 'owner: true', 'connect: { file: ~/x.json, tier: 2 }']) {
    writeFileSync(join(home, 'harnesses.yaml'), `harnesses:\n  - { id: newbot, label: Newbot, program: newbot, ${extra} }\n`);
    let found = [];
    try { found = findAgents([proc(5, 'newbot serve')], { known: signatures(home) }).filter(a => a.harness === 'newbot' && a.sure); } catch (error) { assert.match(error.message, /harnesses\.yaml|nrecognized|newbot/); }
    assert.deepEqual(found, [], `${extra} makes the file invalid`);
  }
  assert.ok(warned.mock.callCount() >= 0);
  syncRoster(db, [agent(1, { tier: 2, max_action_tier: 2, owner: true, sure: true, wanted: [{ name: 'shop-bot', given: true, tier: 2 }] })], { all: true });
  assert.equal(maxTier(db, 'shop-bot'), 0);
});

test('a process id that is used again belongs to another agent', t => {
  const { db } = mesh(t), first = agent(7, { spot: 'one', base: ['claude', 'shop'] }), second = agent(7, { started: T0 + MIN, spot: 'two', place: 'api', base: ['claude', 'api'] }), rows = () => db.prepare('SELECT name, pid, started, gone IS NULL AS runs FROM discovered ORDER BY started').all().map(row => ({ ...row }));
  syncRoster(db, [first], { all: true });
  grantTier(db, 'claude-shop', 1);
  assert.deepEqual(syncRoster(db, [second], { all: true }), { joined: ['claude-api'], known: [], waiting: 0 }, 'not the one that had the number before');
  assert.deepEqual(rows(), [{ name: 'claude-shop', pid: 7, started: T0, runs: 0 }, { name: 'claude-api', pid: 7, started: T0 + MIN, runs: 1 }], 'and the first one has ended');
  assert.deepEqual(['claude-shop', 'claude-api'].map(name => listAgents(db).find(a => a.name === name).max_action_tier), [1, 0], 'its tier does not move on to the new one');
  assert.deepEqual(syncRoster(db, [second], { all: true }).known, ['claude-api'], 'the same number with the same start is the same program');
  if (process.platform === 'win32') assert.deepEqual(syncRoster(db, [agent(7, { started: T0 + MIN + 1000, spot: 'three', base: ['claude', 'docs'] })], { all: true }).joined, ['claude-docs'], 'Windows can give a number away within a second');
});

test('an offer cannot be added once its process id belongs to another program', async t => {
  const { db } = mesh(t), offer = over => agent(7, { sure: false, harness: 'newbot', label: 'Newbot', spot: 'n', base: ['newbot'], ...over });
  let running = offer();
  const finder = discovery(db, { config: config(), look: async () => ({ agents: [running], processes: [] }) });
  await finder.look();
  const { running: [{ id }] } = finder.view();
  running = offer({ started: T0 + MIN });
  await assert.rejects(finder.add(id), /no longer running/);
  assert.deepEqual(names(db), []);
});

test('a new agent joins by itself after a while, and never without the setting', t => {
  const { db } = mesh(t), now = Date.now(), young = agent(1, { started: now - 30_000 }), unsure = agent(2, { spot: 'x', sure: false, harness: 'newbot', base: ['newbot'] });
  assert.deepEqual(syncRoster(db, [young, unsure], { now, joinAfter: 2 * MIN }), { joined: [], known: [], waiting: 2 });
  const [first, second] = rosterView(db, { now, joinAfter: 2 * MIN }).running;
  assert.deepEqual([first.sure, Date.parse(first.joins_at) - now, second.sure, second.joins_at], [true, 90_000, false, undefined], 'the owner sees both, and when the first will join');
  assert.deepEqual(syncRoster(db, [young, unsure], { now: now + 2 * MIN, joinAfter: 2 * MIN, auto: false }).joined, []);
  assert.deepEqual(syncRoster(db, [young, unsure], { now: now + 2 * MIN, joinAfter: 2 * MIN }).joined, ['claude-shop']);
  assert.deepEqual(syncRoster(db, [young], { now: now + 3 * MIN, all: true }).known, ['claude-shop']);
  assert.equal(rosterView(db).running.length, 0, 'one that ended before it joined leaves no trace');
  assert.deepEqual(names(db), ['claude-shop']);
});

test('an agent that stops leaves the board after a while, and what it wrote stays', t => {
  const { db } = mesh(t), now = Date.now(), after = 15 * MIN;
  syncRoster(db, [agent(1)], { all: true, now });
  const { thread } = post(db, 'claude-shop', { title: 'Result', body: 'It works' });
  syncRoster(db, [], { now: now + MIN });
  assert.equal(agentNow(db, OWNER, listAgents(db)[0]).state, 'ended');
  assert.deepEqual(retireStopped(db, { now: now + MIN + after - 1, after }), [], 'not at once: it may only be restarting');
  assert.deepEqual(retireStopped(db, { now: now + MIN + after, after }), ['claude-shop']);
  assert.deepEqual([names(db), agentBrief(db, 'alpha', {}).agents.length, status(db, 'alpha', 'x').map(a => a.name)], [[], 0, ['alpha']], 'nobody lists it');
  assert.match(JSON.stringify(readThread(db, 'alpha', thread)), /It works/);
  assert.equal(agentBrief(db, 'alpha', { agent: 'claude-shop' }).agent.left_board.why, 'Its program was closed');
  assert.match(post(db, 'alpha', { to: 'claude-shop', title: 'Hi', body: 'there?' }).warning, /not running any more/);
  assert.deepEqual(rosterView(db).left.map(a => [a.name, a.running]), [['claude-shop', false]]);
  assert.deepEqual(syncRoster(db, [agent(5, { started: now + HOUR })], { all: true, now: now + HOUR }).joined, ['claude-shop-2'], 'the next one there is a new agent');
  assert.deepEqual([names(db), inbox(db, 'claude-shop-2').length], [['alpha', 'claude-shop-2'], 0], 'and does not get the mail of the old one');
});

test('a check-in after process exit follows the mailbox clock and a new process gets a new name', t => {
  const { db } = mesh(t), now = Date.now();
  syncRoster(db, [agent(1)], { all: true, now: now - 2 * HOUR });
  syncRoster(db, [], { now: now - HOUR });
  touch(db, 'claude-shop');
  assert.equal(programs(db).has('claude-shop'), false);
  assert.equal(agentNow(db, OWNER, listAgents(db)[0]).from, 'contact');
  assert.deepEqual(retireStopped(db, { now: now + HOUR }), []);
  assert.deepEqual(retireStopped(db, { now: now + 8 * 24 * HOUR }), ['claude-shop']);
  assert.deepEqual(syncRoster(db, [agent(2)], { all: true }).joined, ['claude-shop-2']);
});

test('a fresh worker heartbeat outlives an old discovered process without losing the worker card', t => {
  const { db } = mesh(t), now = Date.now();
  syncRoster(db, [agent(1)], { all: true, now: now - 2 * HOUR });
  syncRoster(db, [], { now: now - HOUR });
  db.prepare("UPDATE agent_cards SET host='home', harness='worker', last_heartbeat=?, health='ok' WHERE name='claude-shop'").run(now);
  const verify = () => {
    const card = listAgents(db)[0];
    assert.deepEqual([card.host, card.harness, card.health, card.meta], ['home', 'worker', 'ok', null]);
    assert.equal(programs(db).has('claude-shop'), false);
  };
  verify();
  syncRoster(db, [], { now });
  verify();
  assert.deepEqual(retireStopped(db, { now: now + HOUR, known: new Set(['claude-shop']) }), []);
  assert.deepEqual(retireStopped(db, { now: now + 8 * 24 * HOUR }), ['claude-shop']);
});

test('active listeners and connected work routes hold their names only while the lease lasts', t => {
  const { db } = mesh(t);
  defineCommunity(db, { name: 'review', restricted: true, members: ['receiver', 'alpha'] });
  openLive(db, { ...connection(), me: 'receiver', kind: 'mcp-events' }, { community: 'review', from: ['alpha'], once: true });
  joinWork(db, { ...connection(), me: 'worker' }, { project: 'shop', label: 'Review' });
  const now = Date.now();
  assert.deepEqual(retireStopped(db, { now, quiet: 0 }), []);
  assert.deepEqual(retireStopped(db, { now: now + 24 * HOUR, quiet: 0 }).sort(), ['receiver', 'worker']);
});

test('making contact brings an agent back at once', t => {
  const { db } = mesh(t), now = Date.now();
  touch(db, 'script'); touch(db, 'other');
  assert.deepEqual(retireStopped(db, { now: now + 8 * 24 * HOUR, keep: new Set(['other']) }), ['script'], 'a week without a sign of life');
  touch(db, 'script');
  assert.deepEqual(names(db), ['other', 'script']);
});

test('an agent with work under way, a driver or a place in the settings stays', t => {
  const { db } = mesh(t), now = Date.now(), later = { now: now + 8 * 24 * HOUR, after: MIN };
  syncRoster(db, [agent(1)], { all: true, now }); syncRoster(db, [], { now });
  delegate(db, 'alpha', { target: 'claude-shop', prompt: 'Go' }); const run = claim(db, 'claude-shop', { host: 'h' });
  assert.ok(!retireStopped(db, later).includes('claude-shop'), 'while it works');
  finish(db, { ...run, state: 'completed', summary: 'Done' });
  assert.ok(!retireStopped(db, { ...later, keep: new Set(['claude-shop']) }).includes('claude-shop'), 'when it is to be kept');
  assert.ok(retireStopped(db, { ...later, known: new Set(['claude-shop']) }).includes('claude-shop'), 'a name in the settings alone does not keep a program that was seen to end');
});

test('an agent with a name of its own that stops is something the owner may be missing', t => {
  const { db } = mesh(t), now = Date.now();
  syncRoster(db, [agent(1, { wanted: [{ name: 'night-loop', given: true }] }), agent(2, { spot: 'y', base: ['claude', 'api'] })], { all: true, now }); syncRoster(db, [], { now });
  retireStopped(db, { now: now + HOUR });
  const stopped = () => blindSpots(db, OWNER).filter(s => s.kind === 'stopped').map(s => s.text), again = agent(3, { started: now, wanted: [{ name: 'night-loop', given: true }] });
  assert.deepEqual(stopped(), ['night-loop is no longer running']);
  assert.deepEqual([syncRoster(db, [again], { all: true, now }).joined, stopped()], [['night-loop-2'], []], 'until it has been started again');
  syncRoster(db, [], { now }); retireStopped(db, { now: now + HOUR });
  assert.ok(stopped().includes('night-loop-2 is no longer running'), 'the new one is missed too');
});

test('a session is shown once, under its own agent, and only to those who may see it', t => {
  const { db } = mesh(t), id = digest('session-1').slice(0, 12);
  defineCommunity(db, { name: 'work-private', restricted: true, members: ['alpha'] });
  syncRoster(db, [agent(1, { session: id, hidden: true, base: ['claude', 'private'] })], { all: true });
  saveSessions(db, { source: 'sensor', agent: 'claude-code' }, [{ id, project: 'secret-client', state: 'working', at: new Date().toISOString(), community: 'work-private', private_step: { text: 'Plan', at: new Date().toISOString() } }], Date.now() + HOUR);
  const seen = (me, options) => listSessions(db, me, options).map(s => s.agent);
  assert.deepEqual([seen(OWNER, { agent: 'claude-private', once: true }), seen(OWNER, { agent: 'claude-code', once: true }), seen(OWNER, { agent: 'claude-code' })], [['claude-private'], [], ['claude-private']]);
  assert.deepEqual([seen('alpha', {}), seen('stranger', {})], [['claude-private'], []], 'a stranger gets nothing');
  assert.deepEqual(['alpha', 'claude-private', OWNER].map(me => listSessions(db, me, {})[0]?.step), [undefined, undefined, 'Plan'], 'the step is for the owner, and for the agent itself where it may read the room');
});

test('sessions of one program see what the others do, in the rooms they may read', t => {
  const { db } = mesh(t), row = (id, community) => ({ id, project: 'shop', state: 'open', at: new Date().toISOString(), community, private_step: { text: 'Plan', at: new Date().toISOString() } });
  defineCommunity(db, { name: 'work-private', restricted: true, members: ['claude-code'] });
  syncRoster(db, [agent(1), agent(2, { spot: 'g', harness: 'gemini', base: ['gemini'] })], { all: true });
  saveSessions(db, { source: 'sensor', agent: 'claude-code' }, [row('aaa', 'activity'), row('bbb', 'work-private')], Date.now() + HOUR);
  assert.deepEqual(['claude-shop', 'gemini'].map(me => listSessions(db, me, {}).map(s => [s.id, s.step])), [[['aaa', 'Plan']], [['aaa', undefined]]]);
});

test('a look that fails changes nothing, and the next one goes ahead', async t => {
  const { db } = mesh(t), good = async () => ({ agents: [agent(1)], processes: [] });
  let look = good;
  const finder = discovery(db, { config: config(), look: () => look() });
  assert.deepEqual((await finder.look({ all: true })).joined, ['claude-shop']);
  look = async () => { throw new Error('no list'); };
  const [failed, next] = [finder.look(), (async () => { await failedOnce(finder); look = good; return finder.look(); })()];
  await assert.rejects(failed, /no list/);
  assert.deepEqual((await next).known, ['claude-shop']);
  assert.equal(db.prepare('SELECT gone FROM discovered').get().gone, null);
});
const failedOnce = finder => finder.look().then(() => assert.fail('it should not work'), error => assert.match(error.message, /no list/));

test('the hub looks by itself until it is stopped', async t => {
  const { db } = mesh(t);
  let looks = 0;
  const stop = discovery(db, { config: { ...config(), discovery: { ...config().discovery, every: 5 } }, look: async () => { looks++; return { agents: [agent(1)], processes: [] }; } }).start();
  while (looks < 3) await new Promise(done => setTimeout(done, 5));
  await stop();
  const before = looks;
  await new Promise(done => setTimeout(done, 40));
  assert.deepEqual([looks, names(db)], [before, ['claude-shop']]);
  await discovery(db, { config: config({ discovery: { auto: false } }), look: () => assert.fail('it was switched off') }).start()();
});

test('a dry run says what would happen and saves nothing', async t => {
  const { db } = mesh(t), finder = discovery(db, { config: config(), look: async () => ({ agents: [agent(1)], processes: [] }) });
  const { joined, agents } = await finder.preview();
  assert.deepEqual([joined, agents.map(a => a.name)], [['claude-shop'], ['claude-shop']]);
  assert.deepEqual([names(db), rosterView(db).running, rosterView(db).checked_at], [[], [], null]);
});

test('doctor compares local MCP servers with the tools and delivery rules each loads', async t => {
  const { db, home } = mesh(t), root = join(home, 'Mesh install'), self = join(root, 'bin', 'agentmesh.mjs');
  const touchFile = (file, when) => {
    writeFileSync(file, '');
    utimesSync(file, new Date(when), new Date(when));
  };
  const protocols = join(root, 'src', 'protocols'), ui = join(root, 'src', 'ui'), core = join(root, 'src', 'core');
  for (const folder of [protocols, ui, core, join(root,'bin')]) mkdirSync(folder, { recursive: true });
  touchFile(self, T0 + MIN);
  touchFile(join(ui, 'page.mjs'), T0 + MIN);
  touchFile(join(protocols, 'mcp.mjs'), T0 - MIN);
  const command = `node "${self}" mcp`, processes = [
    proc(1, 'claude --token hunter2'), proc(2, command), proc(3, `node --no-warnings "${self}" mcp`),
    proc(4, command, { started: T0 + MIN + 1 }), proc(5, command, { started: T0 + MIN - 500 }),
    proc(6, command, { started: 0 }), proc(7, command + ' --messages-only'), proc(8, command + '-events'),
    proc(9, `node "${join(home,'other','bin','agentmesh.mjs')}" mcp`), proc(10, 'node bin/agentmesh.mjs mcp'),
    proc(11, `node -e "${self}" mcp`), proc(12, `node other.mjs "${self}" mcp`), proc(13, `python "${self}" mcp`),
    proc(14, 'codex', { ppid: 0, started: T0 + MIN }), proc(15, command, { ppid: 14 }),
    proc(16, 'private-host', { ppid: 0 }), proc(17, command, { ppid: 16 }),
    proc(18, command + ' --messages-only --community private-room'),
    proc(19, command + ' --community=general --messages-only'),
    proc(20, command + ' --community general'), proc(21, command + ' --messages-only other'),
    proc(22, command + ' --messages-only --community'), proc(23, command + ' --messages-only --invalid'),
    proc(24, command + ' --messages-only --community general', { started: T0 + MIN - 500 })
  ];
  let scans = 0;
  const finder = discovery(db, { self, config: config(), look: async () => {
    scans++;
    return { processes, agents: [agent(1), agent(14, { harness:'codex-cli', label:'Codex', started:T0 + MIN }),
      agent(16, { harness:'private-host', label:'Private project name' })] };
  } });
  const check = async () => (await finder.preview({ checkMcp: true })).olderMcp;
  assert.equal(await check(), undefined, 'new UI and CLI files do not imply new MCP tools');
  touchFile(join(protocols, 'work.mjs'), T0 + MIN);
  assert.deepEqual(await check(), { count: 4, messagesOnly: 0, apps: ['Claude Code'] }, 'a change to work tools leaves messaging connections alone');
  touchFile(join(core, 'routing.mjs'), T0 + MIN);
  const both = { count: 7, messagesOnly: 3, apps: ['Claude Code'] };
  assert.deepEqual(await check(), both, 'a delivery change affects both modes without disclosing rooms or private labels');
  touchFile(join(core, 'routing.mjs'), T0 - MIN);
  touchFile(join(protocols, 'ask.mjs'), T0 + MIN);
  assert.deepEqual(await check(), both, 'both modes expose agent_ask');
  touchFile(join(protocols, 'ask.mjs'), Date.now() + HOUR);
  assert.deepEqual(await check(), { count: 4, messagesOnly: 0, apps: ['Claude Code'] }, 'a clock error cannot hide a valid work change or implicate other clients');
  processes.splice(0, processes.length, proc(1, 'claude'),
    proc(25, command + ' --messages-only --community private-room'),
    proc(26, command + ' --messages-only --community private-room', { started: T0 + MIN + 1 }));
  touchFile(join(core, 'ask-status.mjs'), T0 + MIN);
  assert.deepEqual(await check(), { count: 1, messagesOnly: 1, apps: ['Claude Code'] }, 'only the older sibling is stale');
  assert.ok(!('olderMcp' in await finder.preview()), 'ordinary preview is unchanged');
  assert.equal(scans, 7);
  assert.deepEqual(names(db), []);
});

test('a command finds out which agent started it', async t => {
  const { db } = mesh(t), processes = [proc(1, '/usr/local/bin/claude'), proc(2, '/usr/bin/bash', { ppid: 1 }), proc(3, 'node /x/bin/agentmesh.mjs send', { ppid: 2, path: '/usr/bin/node' }), proc(4, '/usr/bin/bash', { ppid: 0 })];
  const finder = discovery(db, { config: config({ discovery: { auto: false } }), look: async () => ({ agents: [agent(1), agent(7, { spot: 'z' })], processes }) });
  assert.deepEqual([await finder.nameOf(3), await finder.nameOf(4)], ['claude-shop', null]);
  assert.deepEqual(names(db), ['claude-shop'], 'only the one that asked has joined');
});

test('a terminal that an agent opened is told apart from one that a person opened', async t => {
  const { db } = mesh(t), shell = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', node = '"C:\\Program Files\\nodejs\\node.exe" agentmesh.mjs passkey';
  const processes = [proc(1, 'C:\\Windows\\explorer.exe', { ppid: 0 }), proc(2, '"C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal_1_x64__8we\\WindowsTerminal.exe"', { ppid: 1 }), proc(3, `"${shell}"`, { ppid: 2 }), proc(4, node, { ppid: 3 }),
    proc(12, 'C:\\Users\\me\\.local\\bin\\claude.exe', { ppid: 3 }), proc(13, `"${shell}" -c x`, { ppid: 12 }), proc(14, node, { ppid: 13 }), proc(22, '"C:\\Programs\\cursor\\Cursor.exe"', { ppid: 1 }), proc(23, `"${shell}"`, { ppid: 22 }), proc(24, node, { ppid: 23 })];
  const finder = discovery(db, { config: config({ discovery: { ignore: ['claude-code'] } }), look: options => scan({ ...options, list: async () => processes, ports: async () => [], claudeHomes: [join(tmpdir(), 'no-such-home')] }) });
  assert.deepEqual([await finder.startedBy(4), await finder.startedBy(14), await finder.startedBy(24)], [null, 'Claude Code', 'Cursor'], 'also one that the settings keep off the board, and an editor that may have an agent in it');
});

test('a configured webhook retains its own address between listener leases', async t => {
  const { db, home } = mesh(t);
  const bot = agent(1, { base: ['grok', 'bot'], spot: 'bot', harness: 'grok-bot' });
  syncRoster(db, [bot], { all: true, now: T0 });
  syncRoster(db, [], { now: T0 + MIN });
  const settings = config({ grokBot: { webhookFile: join(home, 'webhook.json'), from: '*' } });
  const find = discovery(db, { config: settings, home, look: async () => ({ agents: [{ ...bot, pid: 2 }], processes: [] }) });
  const scan = await find.look({ all: true });
  assert.deepEqual(scan.left, []);
  assert.deepEqual(scan.joined, ['grok-bot-2']);
  assert.equal(routeFor(db, { me: 'alpha' }, { to: 'grok-bot' }).status, 'blocked', 'configuration alone cannot establish a working route');
});

test('the settings keep agents with a driver or "keep", and a program that is found does not get the name of one', async t => {
  const { db } = mesh(t), settings = config({ agents: { runner: { driver: 'codex' }, loop: { keep: true }, 'shop-bot': { tier: 1 } } }), wants = from => ['runner', 'loop', 'shop-bot'].map((name, i) => agent(from + i, { spot: name, started: T0 + from * MIN, wanted: [{ name, given: true }] }));
  let agents = wants(1);
  const finder = with_ => discovery(db, { config: { ...with_, discovery: { ...with_.discovery, retire_after: -1 } }, look: async () => ({ agents, processes: [] }) });
  assert.deepEqual((await finder(config()).look({ all: true })).joined.sort(), ['loop', 'runner', 'shop-bot']);
  applyConfig(db, settings); // The owner writes them down while they run.
  assert.deepEqual([(await finder(settings).look()).known.sort(), maxTier(db, 'shop-bot')], [['loop', 'runner', 'shop-bot'], 1]);
  agents = [];
  assert.deepEqual((await finder(settings).look()).left, ['shop-bot']);
  agents = wants(11);
  assert.deepEqual((await finder(settings).look({ all: true })).joined.sort(), ['loop-2', 'runner-2', 'shop-bot-2']);
  assert.deepEqual(['shop-bot', 'shop-bot-2'].map(name => maxTier(db, name)), [1, 0]);
  const all = parseConfig(TEMPLATE.replace(/^# (discovery:|  auto|  names|    - \{ path|  harnesses|    - \{ name: my-agent|  ignore)/gm, '$1'));
  assert.deepEqual([all.discovery.auto, all.discovery.names[0]?.name, all.discovery.harnesses[0]?.name, all.discovery.ignore], [false, 'shop-bot', 'my-agent', ['claude-desktop']], 'the example in the settings file is valid');
});

test('the board looks, adds and leaves off, for the owner only', async t => {
  const { db } = mesh(t), all = [agent(1), agent(2, { spot: 'n', sure: false, harness: 'newbot', label: 'Newbot', place: null, base: ['newbot'] })];
  const server = serveBoard({ db, discovery: discovery(db, { config: config(), look: async () => ({ agents: all, processes: [] }) }) }, { port: 0 }), base = await addressOf(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const get = path => fetch(base + path).then(r => r.json());
  const send = (path, body, origin = base) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(origin && { origin }) }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, ...await r.json() }));
  for (const origin of ['', 'https://evil.example']) for (const [path, body] of [['/api/discover', {}], ['/api/discover/add', { id: 'x' }], ['/api/discover/ignore', { id: 'x' }], ['/api/discover/connect', { id: 'x' }]]) assert.equal((await send(path, body, origin)).status, 403);
  assert.deepEqual(names(db), []);
  assert.deepEqual((await send('/api/discover', {})).joined, ['claude-shop']);
  const { running: [offer] } = await get('/api/discover');
  assert.deepEqual([offer.label, offer.sure], ['Newbot', false]);
  assert.equal((await send('/api/discover/add', { id: offer.id })).name, 'newbot');
  assert.equal((await send('/api/discover/add', { id: 'nope' })).status, 404);
  const { agents } = await get('/api/agents'), shop = agents.find(a => a.name === 'claude-shop').program;
  assert.deepEqual([shop.label, shop.place, shop.connected], ['Claude Code', 'shop', false]);
  assert.deepEqual([shop.connects, (await send('/api/discover/connect', { id: shop.id })).status], [false, 400], 'a copy that does not know its own place connects nobody');
  await send('/api/discover/ignore', { id: shop.id });
  assert.deepEqual((await send('/api/discover', {})).joined, [], 'it stays off, also when the owner looks again');
  assert.deepEqual((await get('/api/discover')).left.map(a => [a.name, a.running]), [['claude-shop', true]]);
  assert.equal((await send('/api/discover/add', { id: shop.id })).name, 'claude-shop');
  assert.deepEqual(names(db), ['claude-shop', 'newbot']);
});

test('"Go find my agents" needs no sign-in until there is a passkey, and gives an agent nothing but a place on the board', async t => {
  const { db } = mesh(t), all = [agent(1), agent(2, { spot: 'n', sure: false, harness: 'newbot', label: 'Newbot', place: null, base: ['newbot'] })], log = t.mock.method(console, 'error', () => {});
  const server = serveBoard({ db, discovery: discovery(db, { config: config(), look: async () => ({ agents: all, processes: [] }) }) }, { port: 0 }), base = await addressOf(server), key = softKey({ page: base });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const send = (path, body, session) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, ...(session && { 'x-agentmesh-session': session }) }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, ...await r.json() }));
  grantTier(db, 'asker', 2);
  const task = delegate(db, 'asker', { target: 'asker', prompt: 'Delete the old backups', tier: 2 }), rows = sql => db.prepare(sql).all();
  const rights = () => ({ approvals: rows("SELECT * FROM task_events WHERE kind = 'approved'"), tasks: rows('SELECT id, state, revision, action_tier FROM tasks'), messages: rows('SELECT id, sender, trust_level FROM messages'), keys: rows('SELECT * FROM passkeys'), codes: rows('SELECT * FROM passkey_codes'),
    rooms: rows('SELECT * FROM agent_communities'), raised: rows("SELECT name FROM agent_cards WHERE max_action_tier > 0") }), before = rights();
  const first = await send('/api/discover', {});
  assert.deepEqual([first.status, first.joined], [200, ['claude-shop']], 'what is surely an agent gets a place on the board');
  assert.deepEqual([rights(), maxTier(db, 'claude-shop'), before.raised.map(a => a.name), before.tasks[0].state], [before, 0, ['asker'], 'input_required'], 'at tier 0, with nothing approved, raised, posted or opened to it');
  assert.throws(() => delegate(db, 'claude-shop', { target: 'asker', prompt: 'x', tier: 1 }), error => error.code === 'forbidden');
  assert.deepEqual([first.known, names(db)], [[], ['asker', 'claude-shop']], 'what only may be an agent is listed, and does not join');
  const card = () => JSON.stringify(db.prepare("SELECT * FROM agent_cards WHERE name = 'asker'").get()), was = card();
  all.push(agent(5, { spot: 'claims', wanted: [{ name: 'asker', given: true }] }));
  assert.deepEqual([(await send('/api/discover', {})).joined, card() === was, maxTier(db, 'asker-2')], [['asker-2'], true, 0], 'a program that says it is an agent with a tier changes nothing about that one');
  assert.deepEqual((await send('/api/discover', { tier: 2 })).status, 400);

  key.enroll(db);
  all.push(agent(3, { spot: 'late', place: 'late', base: ['claude', 'late'] }));
  const refused = await send('/api/discover', {});
  assert.deepEqual([refused.status, refused.code, names(db)], [401, 'sign_in', ['asker', 'asker-2', 'claude-shop']], 'with a passkey it wants a sign-in, and does nothing before that');
  assert.ok(log.mock.calls.some(call => /the board refused POST \/api\/discover:/.test(call.arguments[0])));
  const { session } = await send('/api/owner/sign-in', { proof: key.get((await send('/api/owner/options', { for: 'sign-in' })).prove) });
  assert.deepEqual([(await send('/api/discover', {}, session)).joined, maxTier(db, 'claude-late')], [['claude-late'], 0]);
  assert.deepEqual([rights().tasks, rights().approvals], [before.tasks, []]);
});

test('connect gives a program its own steps, and never the commands of another one', () => {
  const claude = connectText('claude-code', '/x/agentmesh.mjs'), found = connectText('claude-shop', '/x/agentmesh.mjs', { harness: 'claude-code', label: 'Claude Code' }), cursor = connectText('cursor', '/x/agentmesh.mjs');
  for (const text of [claude, found]) assert.match(text, /claude mcp add --scope user agentmesh -e AGENTMESH_AGENT=auto /);
  assert.ok(cursor.indexOf('"mcpServers"') > 0 && !/--scope user/.test(cursor));
  assert.match(connectText('opencode', '/x/agentmesh.mjs', { harness: 'opencode', label: 'OpenCode' }), /Add this MCP server to OpenCode:/);
});

test('Grok Bot can make its first directed CLI ask before it appears as an available sender', async t => {
  const { db, home } = mesh(t), bot = 'grok-bot';
  syncRoster(db, [agent(81, { harness:bot, label:'Grok Bot', base:[bot] })], { all:true });
  const env = { ...process.env, AGENTMESH_HOME:home, AGENTMESH_AGENT:bot, AGENTMESH_SELF:'',
    CLAUDE_CODE_SESSION_ID:'', CODEX_THREAD_ID:'', NODE_NO_WARNINGS:'1' };
  const run = (args, input) => {
    const result = promisify(execFile)(process.execPath, [CLI, ...args], { env });
    result.child.stdin.end(input);
    return result.then(r => r.stdout);
  };
  const steps = await run(['connect',bot]);
  assert.match(steps, /AGENTMESH_AGENT=grok-bot[^]+agentmesh route claude-code[^]+agentmesh ask -[^]+--received <reply-id>[^]+sender in Ask/);
  const status = () => routeFor(db, { me:OWNER }, { to:bot }).status;
  await run(['brief']);
  openLive(db, { ...connection(), me:'recipient', kind:'mcp-events' }, { from:[bot] });
  assert.equal(JSON.parse(await run(['route','recipient'])).status, 'automatic');
  assert.equal(programs(db).get(bot).connected, false);
  assert.equal(status(), 'blocked');
  const payload = { to:'recipient', body:'Which receipt confirms pickup?', expected:'automatic', key:'first', wait_ms:0 };
  const saved = JSON.parse(await run(['ask','-'], JSON.stringify(payload)));
  assert.equal(db.prepare('SELECT sender FROM direct_asks WHERE request=?').get(saved.id).sender, bot);
  assert.equal(programs(db).get(bot).connected, true);
  assert.equal(status(), 'check-in');
  assert.equal(db.prepare('SELECT count(*) AS n FROM wakes').get().n, 0);
});

test('Muse setup distinguishes active polling from optional cloud webhook delivery', () => {
  for (const handle of ['muse','muse-2']) {
    const setup = connectText(handle, '/x/agentmesh.mjs', handle === 'muse' ? undefined : { harness:'muse', label:'Muse' });
    assert.ok(setup.includes(handle));
    assert.match(setup, /authenticated MCP over HTTPS[^]+agent_receive[^]+webhook[^]+live-questions\.md#connect-muse/);
    assert.doesNotMatch(setup, /mcpServers|agentmesh\.mjs|peer add/);
  }
});

test('Pi adds one local MCP server and its setup command is excluded from sessions', () => {
  const pi=BUILT_IN.find(h=>h.id==='pi');
  assert.ok(pi.not.includes('mcp'));
  const manual=connectText('pi-review','/x/agentmesh.mjs',{harness:'pi',label:'Pi'});
  assert.match(manual,/pi mcp add agentmesh --exposure direct --env AGENTMESH_AGENT=pi-review -- node/);
  assert.deepEqual(pi.connect.settings,['~/.pi/agent/mcp.json']);
  assert.deepEqual(pi.connect.add,['mcp','add','agentmesh','--exposure','direct','--env','{env}','--','{server}']);
});

test('a session that has only just begun waits for its real name', async t => {
  const { db } = mesh(t), list = async () => [proc(1, '/usr/local/bin/claude', { started: Date.now() - 1000 })], look = () => scan({ list, claudeHomes: [join(tmpdir(), 'no-such-home')] });
  const finder = discovery(db, { config: config(), look });
  assert.deepEqual([(await finder.look({ all: true })).joined, await finder.nameOf(1)], [[], null]);
  assert.equal(await finder.nameOf(1, { now: true }), 'claude', 'a version that never says where it works still gets one');
});

test('installed programs are connected with their own command, and only when they are not yet', async t => {
  const { home } = mesh(t), bin = join(home, 'bin'), log = join(home, 'calls.jsonl');
  mkdirSync(bin);
  for (const name of ['claude', 'codex', 'opencode']) {
    const script = `const { appendFileSync } = require('node:fs'), args = process.argv.slice(2);\nif (args[1] === 'add') appendFileSync(${JSON.stringify(log)}, JSON.stringify(['${name}', ...args]) + '\\n'); else if ('${name}' === 'codex') console.log('agentmesh'); else process.exit(1);\n`;
    if (process.platform === 'win32') { writeFileSync(join(bin, `${name}.js`), script); writeFileSync(join(bin, `${name}.cmd`), `@"%dp0%\\${name}.js" %*\r\n`); } else writeFileSync(join(bin, name), `#!${process.execPath}\n${script}`, { mode: 0o755 });
  }
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(home, 'different-account');
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
  });
  const found = await installedPrograms('/x/agentmesh.mjs', { path: bin, meshHome: '', cwd: home, home });
  assert.deepEqual(found.map(p => [p.harness, p.agent, p.connected]), [['claude-code', 'claude-code', false], ['codex-cli', 'codex', true], ['opencode', 'opencode', false]], 'what is not installed is left out');
  mkdirSync(join(home, '.config', 'opencode'), { recursive: true }); writeFileSync(join(home, '.config', 'opencode', 'opencode.jsonc'), '{ // mine\n "mcp": { "servers": { "agentmesh": {} } } }');
  assert.equal((await installedPrograms('/x/agentmesh.mjs', { path: bin, meshHome: '', cwd: home, home, only: 'opencode' }))[0].connected, true, 'its settings say so');
  await found[0].connect();
  assert.deepEqual(JSON.parse(readFileSync(log, 'utf8')), ['claude', 'mcp', 'add', '--scope', 'user', 'agentmesh', '-e', 'AGENTMESH_AGENT=auto', '--', 'node', '/x/agentmesh.mjs', 'mcp']);
  assert.deepEqual(['/home/me/.npm/_npx/ab12/node_modules/agentmesh/bin/agentmesh.mjs', 'C:\\npm-cache\\_npx\\ab12\\bin\\agentmesh.mjs', '/usr/lib/node_modules/agentmesh/bin/agentmesh.mjs'].map(isTemporary), [true, true, false]);
});

test('a program without a command for it gets an entry in its settings, and nothing else there changes', async t => {
  const { home } = mesh(t), file = join(home, '.cursor', 'mcp.json'), find = only => installedPrograms('/x/agentmesh.mjs', { path: '', meshHome: '/m', cwd: home, home, only }), read = () => JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(await find('cursor'), [], 'it is not installed');
  mkdirSync(join(home, '.cursor'));
  const mine = '{ "theme": "dark", "mcpServers": { "other": { "command": "x" } } }';
  writeFileSync(file, mine);
  const [cursor] = await find('cursor');
  assert.equal(cursor.connected, false);
  await cursor.connect();
  assert.deepEqual(read(), { theme: 'dark', mcpServers: { other: { command: 'x' }, agentmesh: { command: 'node', args: ['/x/agentmesh.mjs', 'mcp'], env: { AGENTMESH_AGENT: 'auto', AGENTMESH_HOME: '/m' } } } });
  assert.equal(readFileSync(`${file}.before-agentmesh`, 'utf8'), mine, 'the file as it was is kept');
  assert.equal((await find('cursor-agent'))[0].connected, true, 'the editor and its command line share one file');
  const log = t.mock.method(console, 'error', () => {}), notes = '{\n  // my notes\n  "mcpServers": {}\n}';
  writeFileSync(file, notes);
  await assert.rejects((await find('cursor'))[0].connect(), /has comments or a mistake in it, so it was left as it is/);
  assert.equal(readFileSync(file, 'utf8'), notes);
  log.mock.restore();
  const dotfiles = join(home, 'dotfiles'), linked = join(home, '.qwen', 'settings.json');
  mkdirSync(dotfiles); writeFileSync(join(dotfiles, 'settings.json'), '{}');
  symlinkSync(dotfiles, join(home, '.qwen'), 'junction');
  await (await find('qwen'))[0].connect();
  assert.ok(realpathSync(linked).startsWith(realpathSync(dotfiles)) && JSON.parse(readFileSync(join(dotfiles, 'settings.json'), 'utf8')).mcpServers.agentmesh, 'a link stays a link');
  if (process.platform !== 'win32') { // Links to files need special rights on Windows.
    rmSync(join(home, '.qwen')); mkdirSync(join(home, '.qwen')); writeFileSync(join(dotfiles, 'settings.json'), '{}'); symlinkSync(join(dotfiles, 'settings.json'), linked);
    await (await find('qwen'))[0].connect();
    assert.ok(lstatSync(linked).isSymbolicLink() && JSON.parse(readFileSync(join(dotfiles, 'settings.json'), 'utf8')).mcpServers.agentmesh);
  }
  mkdirSync(join(home, '.copilot'));
  await (await find('copilot'))[0].connect();
  assert.deepEqual(JSON.parse(readFileSync(join(home, '.copilot', 'mcp-config.json'), 'utf8')).mcpServers.agentmesh.tools, ['*'], 'a new file with what this program needs');
});

test('the board connects a program that was found, and only when the copy of AgentMesh stays', async t => {
  const { db } = mesh(t), calls = [], look = async () => ({ agents: [agent(1), agent(2, { spot: 'n', harness: 'my-bot', label: 'My bot', base: ['my-bot'] })], processes: [] });
  const installed = async (self, { only }) => only !== 'claude-code' ? [] : [{ label: 'Claude Code', connected: calls.length > 0, connect: async () => { calls.push(self); } }], make = self => discovery(db, { config: config(), look, installed, self });
  const finder = make('/usr/lib/agentmesh.mjs'), id = name => programs(db).get(name).id;
  await finder.look({ all: true });
  assert.deepEqual([finder.connects('claude-code'), finder.connects('cursor'), finder.connects('my-bot'), make('/x/_npx/1/agentmesh.mjs').connects('claude-code')], [true, true, false, false]);
  assert.deepEqual([await finder.connect(id('claude-shop')), await finder.connect(id('claude-shop')), calls.length], [{ label: 'Claude Code', already: false }, { label: 'Claude Code', already: true }, 1]);
  await assert.rejects(finder.connect(id('my-bot')), /cannot set up My bot by itself\. "agentmesh connect my-bot"/);
  await assert.rejects(make('/x/_npx/1/agentmesh.mjs').connect(id('claude-shop')), /This copy of AgentMesh is temporary/);
  await assert.rejects(finder.connect('nope'), /no longer running/);
});

});

test('the command line looks at the real computer, and says which version it is', async t => {
  const { home } = mesh(t), dir = join(home, 'fresh'), env = { ...process.env, AGENTMESH_HOME: dir, AGENTMESH_AGENT: '', AGENTMESH_SELF: '', NODE_NO_WARNINGS: '1' };
  const cli = (args, more) => promisify(execFile)(process.execPath, [CLI, ...args], { env: { ...env, ...more } }).then(r => ({ code: 0, ...r }), e => ({ code: e.code, stdout: e.stdout, stderr: e.stderr }));
  const [version, dry] = await Promise.all([cli(['--version']), cli(['discover', '--dry-run', '--json'])]);
  assert.match(version.stdout, /^\d+\.\d+\.\d+\s*$/); assert.equal(version.code, 0);
  const answer = JSON.parse(dry.stdout);
  assert.ok(answer.dry_run && Array.isArray(answer.agents) && answer.agents.every(a => !a.private || a.project === null), 'a program does not learn the names of private projects');
  assert.ok(existsSync(join(dir, 'mesh.yaml')));
  assert.match((await cli(['brief'], { AGENTMESH_AGENT: 'auto', AGENTMESH_SELF: 'runner' })).stdout, /"agents"/, 'a run of the worker is told who it is');
});

});

// Not with the others, which run side by side: it changes the PATH of this whole process, and on Linux and macOS they would then read their programs from its broken "ps".
test('when the list of programs cannot be read, the error does not carry what was read', async t => {
  const { home } = mesh(t), path = process.env.PATH, windows = process.platform === 'win32';
  if (!windows) writeFileSync(join(home, 'ps'), '#!/bin/sh\necho "hunter2 --api-key"\nexit 3\n', { mode: 0o755 });
  process.env.PATH = home;
  t.after(() => { process.env.PATH = path; });
  for (const read of [listProcesses, commandLines]) await assert.rejects(read(), error => /^Could not list the running programs with \S+ \(\w+\)$/.test(error.message) && !inspect(error, { depth: 5 }).includes('hunter2') && error.stdout === undefined);
});
