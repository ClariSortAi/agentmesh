import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { verifyClaudeTip } from '../src/drivers/claude-session.mjs';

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
