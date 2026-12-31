import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { claudeStorage, verifyClaudeTip } from '../src/drivers/claude-session.mjs';

test('Claude disables both prompt history and transcript storage by default', () => {
  assert.deepEqual(claudeStorage({}), {
    flags: ['--no-session-persistence'], env: { CLAUDE_CODE_SKIP_PROMPT_HISTORY: '1' },
  });
  assert.throws(() => claudeStorage({ saved: { id: randomUUID() } }), /--new/);
});

test('Claude persistence stays within a dedicated profile and refuses linked credentials', t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'mesh-claude-')));
  const before = process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY;
  t.after(() => {
    if (before === undefined) delete process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY;
    else process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY = before;
    rmSync(home, { recursive: true, force: true });
  });
  const profile = join(home, 'claude-code-sessions', 'profile'), options = { home, persistent: true };
  process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY = '1';
  assert.throws(() => claudeStorage(options), /history is off/);
  delete process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY;
  assert.deepEqual(claudeStorage(options), { flags: [], env: { CLAUDE_CONFIG_DIR: profile } });
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(home, 'other'), '');
  linkSync(join(home, 'other'), join(profile, '.credentials.json'));
  assert.throws(() => claudeStorage(options), /isolated/);
});

function transcript(t, long = false) {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'mesh-claude-')));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const cwd = join(profile, long ? 'a'.repeat(220) : 'workspace');
  const saved = { id: randomUUID(), lastTurn: randomUUID(), provider: 'firstParty', model: 'claude-sonnet-4-6' };
  const slug = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  const folder = join(profile, 'projects', long ? slug.slice(0, 200) + '-id' : slug);
  mkdirSync(folder, { recursive: true });
  const file = join(folder, saved.id + '.jsonl');
  const row = { sessionId: saved.id, cwd, entrypoint: 'sdk-cli', isSidechain: false };
  const tip = { ...row, type: 'assistant', uuid: saved.lastTurn };
  writeFileSync(file, [JSON.stringify({ ...row, type: 'user', uuid: randomUUID() }), JSON.stringify(tip), ''].join('\n'));
  return { check: changes => verifyClaudeTip(profile, cwd, { ...saved, ...changes }), file, tip };
}

test('Claude resumes only an assigned SDK transcript at the exact last assistant turn', async t => {
  const { check, file, tip } = transcript(t);
  await check();
  for (const change of [{ lastTurn: randomUUID() }, { id: randomUUID() }, { id: '../foreign' }, { provider: 'other' }]) {
    await assert.rejects(check(change), /--new/);
  }
  for (const change of [{ type: 'user' }, { entrypoint: 'cli' }, { sessionId: randomUUID() }, { cwd: 'other' }, { isSidechain: true }]) {
    writeFileSync(file, JSON.stringify({ ...tip, ...change }) + '\n');
    await assert.rejects(check(), /--new/);
  }
});

test('Claude accepts long project paths and stops at a later or interrupted turn', async t => {
  const { check, file, tip } = transcript(t, true);
  await check();
  appendFileSync(file, JSON.stringify({ ...tip, uuid: randomUUID() }) + '\n');
  await assert.rejects(check(), /--new/);
  writeFileSync(file, JSON.stringify(tip) + '\n{"type":');
  await assert.rejects(check(), /--new/);
});
