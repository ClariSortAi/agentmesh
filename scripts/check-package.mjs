// Run with Node against an unpacked, installed release, without importing this checkout.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';

const root = resolve(process.argv[2] || 'node_modules/@clarisortai/agentmesh');
const read = name => readFileSync(join(root, name), 'utf8');
const cli = join(root, 'bin/agentmesh.mjs');

test('the installed package contains its local documentation and images', () => {
  const pages = ['README.md', 'SECURITY.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'CODE_OF_CONDUCT.md',
    ...readdirSync(join(root, 'docs')).filter(name => name.endsWith('.md')).map(name => 'docs/' + name)];
  assert.equal(JSON.parse(read('package.json')).name, '@clarisortai/agentmesh');
  for (const page of pages) {
    for (const [, path] of read(page).matchAll(/\]\((?!https?:|#)([^)#]+)/g)) {
      assert.ok(existsSync(join(root, dirname(page), path)), `${page} links to missing ${path}`);
    }
  }
});

test('a fresh install serves the dashboard, full board and an empty read-only viewer', { timeout: 60000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'agentmesh install '));
  const env = { ...process.env, HOME: home, USERPROFILE: home, AGENTMESH_HOME: home, AGENTMESH_AGENT: '' };
  const options = { cwd: home, env, windowsHide: true };
  const children = [];
  t.after(async () => {
    for (const child of children.reverse()) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  // Both services report their actual ephemeral port. No fixed ports or startup sleeps.
  async function start(command, pattern) {
    const child = spawn(process.execPath, [cli, command], { ...options, stdio: ['ignore', 'pipe', 'inherit'] });
    children.push(child);
    const lines = createInterface({ input: child.stdout });
    const timer = setTimeout(() => child.kill(), 20000);
    try {
      for await (const line of lines) {
        const address = pattern.exec(line)?.[1];
        if (address) return address;
      }
      assert.fail(`agentmesh ${command} stopped before opening a local address`);
    } finally { clearTimeout(timer); }
  }
  const get = async url => {
    const response = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: 'error' });
    assert.equal(response.status, 200, url);
    return response;
  };
  execFileSync(process.execPath, [cli, 'init'], { ...options, timeout: 15000 });
  writeFileSync(join(home, 'mesh.yaml'), 'hub: { port: 0 }\nboard: { port: 0 }\ndiscovery: { auto: false }\n');
  const board = await start('start', /^Board: (http:\/\/localhost:\d+\/)/);
  assert.match(await (await get(board)).text(), /id="toMesh"/);
  assert.match(await (await get(board + 'board')).text(), /href="#\/work"/);
  const viewer = await start('viewer', /^Remote viewer .* (http:\/\/127\.0\.0\.1:\d+\/)/);
  const screen = await get(viewer);
  assert.match(screen.headers.get('content-security-policy'), /(?:^|;\s*)connect-src 'self';/);
  const page = await screen.text();
  assert.match(page, /Live map/);
  assert.doesNotMatch(page, /forum_send|\/api\/(?:posts|screen|display)|x-agentmesh-session|email me a code/i);
  // The installed viewer has no hosted pairing or mail gateway.
  for (const path of ['api/screen', 'api/display']) {
    const response = await fetch(viewer + path, { method:'POST', redirect:'error', signal:AbortSignal.timeout(5000) });
    assert.equal(response.status, 403);
  }
  const feed = await get(viewer + 'api/viewer');
  assert.equal(feed.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await feed.json()).items, []);
});
