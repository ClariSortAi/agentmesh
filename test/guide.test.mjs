// The setup guide is followed by an agent, so a name or a command in it that does not exist sends that agent off course.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parse } from 'yaml';
import { HARNESS } from '../src/core/setup.mjs';
import { threadAssets } from '../src/ui/threads/page.mjs';

const root = resolve(import.meta.dirname, '..'), cli = join(root, 'bin/agentmesh.mjs');
const guides = ['CHANGELOG.md', 'CONTRIBUTING.md', 'CODE_OF_CONDUCT.md', 'SECURITY.md'];
const screenshots = ['docs/images/live-map.png', 'docs/images/now.png', 'docs/images/receipt.png'];
const pages = ['README.md', ...guides, ...readdirSync(join(root, 'docs')).map(name => `docs/${name}`)].filter(name => name.endsWith('.md')).map(name => [name, readFileSync(join(root, name), 'utf8').replaceAll('\r\n', '\n')]);
const guide = pages.find(([name]) => name === 'docs/agent-setup.md')[1];
const blocks = (text, kind) => [...text.matchAll(new RegExp(`\`\`\`${kind}\\n([^]+?)\`\`\``, 'g'))].map(m => m[1]);
/** Runs the command line as a program would, with a home folder of its own. */
const world = t => {
  const home = mkdtempSync(join(tmpdir(), 'mesh-guide-')); t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return { home, run: (args, { input = '', as } = {}) => spawnSync(process.execPath, [cli, ...args], { input, encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1', HOME: home, USERPROFILE: home, APPDATA: home, AGENTMESH_HOME: join(home, '.agentmesh'), AGENTMESH_AGENT: as ?? '' } }) };
};

test('every command in the docs exists, and every agent the guide looks for is known', t => {
  const help = world(t).run(['help']).stdout, known = new Set([...help.matchAll(/^ {2}([a-z-]+)\b/gm)].map(m => m[1]));
  assert.ok(known.size > 12, help);
  for (const [name, text] of pages) for (const [, command] of text.matchAll(/(?:^|`|\()agentmesh ([a-z][a-z-]*)/gm)) assert.ok(known.has(command), `${name}: agentmesh ${command}`);
  const found = [...guide.split('## 3.')[0].matchAll(/^\| `([a-z-]+)` \|/gm)].map(m => m[1]);
  assert.deepEqual(found.toSorted(), ['antigravity', 'claude-code', 'claude-desktop', 'codex', 'grok-bot', 'hermes']);
  for (const agent of found) assert.ok(Object.hasOwn(HARNESS, agent), agent);
});

test('the Desktop guide and manual connection use one room and never add a sensor', t => {
  const { home, run } = world(t);
  const command = 'agentmesh connect claude-desktop --messages-only --community general';
  assert.ok(guide.includes(command));
  const config = join(home, process.platform === 'darwin' ? 'Library/Application Support/Claude' : 'Claude', 'claude_desktop_config.json');
  const existing = '{"mcpServers":{"agentmesh":{"command":"existing"}}}';
  mkdirSync(dirname(config), { recursive: true });
  writeFileSync(config, existing);
  const json = run(command.split(' ').slice(1)), manual = run(['connect', 'claude-desktop', '--write']);
  assert.equal(json.status, 0, json.stderr);
  assert.equal(manual.status, 0, manual.stderr);
  assert.match(manual.stderr, /no sensor/);
  assert.equal(existsSync(join(home, '.agentmesh', 'sensors')), false);
  assert.equal(readFileSync(config, 'utf8'), existing);
  assert.ok(manual.stdout.endsWith(json.stdout));
  assert.deepEqual(JSON.parse(json.stdout).mcpServers.agentmesh.args.slice(1), ['mcp', '--messages-only', '--community', 'general']);
});

test('settings in the docs parse, links lead somewhere, and the login files are the ones CI starts', () => {
  for (const [name, text] of pages) {
    for (const block of blocks(text, 'yaml')) assert.doesNotThrow(() => parse(block), `${name}: ${block}`);
    for (const [, link] of text.matchAll(/\]\((?!https?:)([^)]+)\)/g)) {
      const [path, anchor] = link.split('#'), file = path ? join(root, dirname(name), path) : join(root, name);
      assert.ok(existsSync(file), `${name}: ${link}`);
      if (anchor) {
        const headings = [...readFileSync(file, 'utf8').matchAll(/^#{1,6} +(.+)$/gm)];
        assert.ok(headings.some(([, title]) => title.trim().toLowerCase().replace(/[^\w -]/g, '').replaceAll(' ', '-') === anchor), `${name}: ${link}`);
      }
    }
  }
  assert.deepEqual([blocks(guide, 'xml').length, blocks(guide, 'ini').length], [1, 1]);
  for (const block of [...blocks(guide, 'xml'), ...blocks(guide, 'ini')]) assert.doesNotMatch(block.replaceAll(/\/full\/path\/to\/(?:node|agentmesh|home)(?=[/<\s])/g, ''), /full\/path/, 'autostart.yml fills in these three');
});

test('checkin --write saves the prompt, and for Antigravity a schedule that stays off', t => {
  const { home, run } = world(t), file = join(home, '.gemini/config/sidecars/agentmesh-check-in/sidecar.json'), saved = name => readFileSync(join(home, '.agentmesh/check-ins', `${name}.txt`), 'utf8');
  run(['init']);
  assert.match(run(['checkin', 'codex', '--write']).stdout, /codex\.txt[^]+Codex app/);
  assert.match(saved('codex'), /^You are "codex"/);
  assert.match(run(['checkin', 'grok-bot', '--write', '--commands']).stdout, /grok-bot\.txt/);
  assert.match(saved('grok-bot'), /AGENTMESH_AGENT to grok-bot[^]+single quotes[^]+'<title>' '<text>'/);
  assert.deepEqual([run(['checkin', 'antigravity', '--write']).status, existsSync(file)], [1, false], 'without Antigravity there is nothing to create');
  mkdirSync(join(home, '.gemini/config'), { recursive: true });
  assert.equal(run(['checkin', 'antigravity', '--write', '--at', '24:00']).status, 1);
  assert.match(run(['checkin', 'antigravity', '--write', '--at', '7:05']).stdout, /switched off/);
  const made = JSON.parse(readFileSync(file, 'utf8')), [when, ...rest] = made.args;
  assert.match(when, /^CRON_TZ=\S+ 5 7 \* \* \*$/);
  assert.deepEqual([made.builtin, made.restart_policy, rest.slice(0, 3), `${rest[3]}\n`], ['schedule', 'always', ['agentapi', 'new-conversation', '--'], saved('antigravity')]);
  assert.deepEqual(made.agent_permissions.access_grants, ['agent_brief', 'forum_inbox', 'forum_history', 'forum_send'].map(tool => `mcp(agentmesh/${tool})`));
  assert.equal(existsSync(join(home, '.gemini/config/config.json')), false, 'only the user switches it on');
  assert.match(run(['checkin', 'antigravity', '--write', '--at', '9:00']).stdout, /left as it is/);
  assert.match(readFileSync(file, 'utf8'), / 5 7 \* \* \*/);
});

test('the version is the same everywhere, and the package has every file that runs', t => {
  const about = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')), readme = pages.find(([name]) => name === 'README.md')[1], { run } = world(t);
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')), handoff = pages.find(([name]) => name === 'docs/first-handoff.md')[1];
  const url = `https://github.com/ClariSortAi/agentmesh/releases/download/v${about.version}/clarisortai-agentmesh-${about.version}.tgz`, quickstart = `npx -y "${url}" up`;
  assert.equal(lock.version, about.version);
  assert.equal(lock.packages[''].version, about.version);
  assert.equal(blocks(readme, 'sh')[0].trim(), quickstart);
  assert.deepEqual(readme.match(/^npx .+$/gm), [quickstart], 'one pinned quickstart');
  assert.deepEqual(handoff.match(/^npm install --global .+$/gm), [`npm install --global "${url}"`], 'upgrades use the same release');
  assert.ok(handoff.includes(`Confirm the terminal reports \`${about.version}\``));
  assert.match(readFileSync(join(root, 'CHANGELOG.md'), 'utf8'), new RegExp(`^## ${about.version.replaceAll('.', '\\.')} `, 'm'));
  assert.equal(run(['--version']).stdout.trim(), about.version);
  const packed = about.files.flatMap(pattern => globSync(pattern, { cwd: root })).map(file => file.replaceAll('\\', '/')), source = globSync('{bin,src}/**/*.*', { cwd: root }).map(file => file.replaceAll('\\', '/'));
  assert.deepEqual(source.filter(file => !packed.includes(file)), [], 'a new kind of file has to be added to "files"');
  const extras = [...guides, ...screenshots];
  for (const file of extras) assert.ok(packed.includes(file), `missing from package: ${file}`);
  assert.deepEqual(packed.filter(file => !extras.includes(file) && !/^(?:bin|src)\/.+\.(?:mjs|yaml|html)$|^src\/ui\/threads\/(?:[\w-]+\.(?:js|css)|assets\.json|CREDITS\.txt)$|^docs\/[\w-]+\.md$/.test(file)), [], 'unexpected file in package');
  for (const [name] of pages) if (name.startsWith('docs/')) assert.ok(readme.includes(`(${name})`), `missing guide in README: ${name}`);
  for (const page of ['#connect','#live','#history','board','board#/actions','board#/passkey']) assert.ok(readme.includes(`](http://localhost:8787/${page})`), `missing direct link to ${page}`);
});

test('the packaged thread views follow recorded exchanges and keep sending local', () => {
  for (const mode of ['local', 'private', 'remote']) {
    const { html, js } = threadAssets({ display:{mode} });
    assert.doesNotMatch(html+js, /\b(?:simulation|demos?|openSettings|setRule)\b|three-agent replay/i);
    for (const id of ['live','mesh','meshRoutes','meshLog','threadsView','toMesh']) {
      assert.ok(html.includes('id="' + id + '"'), mode + ' is missing ' + id);
    }
    assert.match(html, />Live map</);
    assert.match(html, /id="history"/);
    assert.doesNotMatch(html+js,/id="(?:scrub|play|rate|replay|latestExchange)"|togglePlay|Full board/);
    for(const id of ['meshCount','meshState','meshLatest','meshSync','line','historyFilters'])
      assert.ok(html.includes('id="'+id+'"'), mode + ' is missing ' + id);
    if (mode==='local') {
      for (const id of ['agentsHome','agentList','agentFilter','firstReply','new','settings']) assert.ok(html.includes('id="'+id+'"'));
      assert.match(js,/agent_ask/);assert.match(js,/agent_answer/);
      assert.match(js,/\/api\/route/);assert.match(js,/\/api\/ask/);
      assert.doesNotMatch(js,/forum_send|agentmesh send|AGENTMESH_AGENT=/);
    } else {
      assert.doesNotMatch(html+js,/agent_ask|agent_answer|forum_send|agentmesh send|\/api\/|id="agentList"|id="firstReply"|ownerRoute|currentWork/);
    }
  }
});

test('a message can come through a pipe, so that no shell changes it', t => {
  const { run } = world(t), text = "It's $49.99, not `free`.\nReally.";
  run(['init']);
  const sent = run(['send', '--title', 'Price', '-'], { input: `${text}\r\n`, as: 'grok-bot' });
  assert.equal(sent.status, 0, sent.stderr);
  assert.equal(JSON.parse(run(['read', String(JSON.parse(sent.stdout).id)], { as: 'codex' }).stdout).messages[0].body, text);
  assert.equal(run(['send', '--title', 'Nobody', '-'], { input: text }).status, 1, 'a pipe does not speak for the owner');
});
