import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { codexStorage, ownedThread, ownedTip } from '../src/drivers/codex-session.mjs';
import { cliOutput } from '../src/drivers/interface.mjs';
import { nativeConversations, outgoing, sessionOptions, sessionStore } from '../src/drivers/live-session.mjs';

const codex = args => sessionOptions(args, 'codex');
const peer = 'claude-code';

test('a sender choice and a single mode are required, and no external thread id can be supplied', () => {
  const opts = codex([peer, '--once', '--community', 'review']);
  assert.equal(opts.peer, peer);
  assert.equal(opts.community, 'review');
  assert.equal(opts.once, true);
  assert.equal(opts.persistent, false);
  assert.equal(codex([peer, '--persistent']).persistent, true);
  assert.equal(sessionOptions(['codex', '--persistent'], peer).persistent, true);
  assert.equal(opts.allowGlobalRules, undefined);
  for (const args of [[], ['codex'], ['owner'], ['auto'], ['*'], [peer, 'other'], [peer, '--ask', 'one', '--ask', 'two'],
    [peer, '--new'], [peer, '--thread', 'existing'], [peer, '--key', 'x'], [peer, '--once', '--ask', 'one'], [peer, '--community', '../']])
    assert.throws(() => codex(args));
  assert.throws(() => sessionOptions(['codex', '--allow-global-rules'], peer));
});

test('a room listener accepts only explicit opt-in and never sends or clears a collection of conversations', () => {
  for (const me of ['codex', 'claude-code']) {
    const args = ['--all-peers'];
    const opts = sessionOptions([...args, '--community', 'review', '--once', '--persistent'], me);
    assert.equal(opts.peer, '*');
    assert.equal(opts.community, 'review');
    assert.equal(opts.once, true);
    assert.equal(opts.persistent, true);
    assert.equal(sessionOptions(args, me).persistent, false);
    for (const extra of [['--all-peers'], ['pi'], ['--ask', '-'], ['--new', '--persistent'], ['--key', 'x'], ['--title', 'x']])
      assert.throws(() => sessionOptions([...args, ...extra], me));
  }
});

test('--new forgets the previous conversation even if the listener exits before receiving anything', t => {
  const home = mkdtempSync(join(tmpdir(), 'mesh-conversation-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const open = (...args) => sessionStore(home, codex([peer, '--persistent', ...args]), 'codex');
  const initial = open();
  try { initial.save({ id: 'prior', model: 'prior', provider: 'openai' }, 'prior-turn'); } finally { initial.close(); }
  const temporary = sessionStore(home, codex([peer]), 'codex');
  try {
    assert.equal(temporary.save, undefined);
    assert.equal(temporary.saved, undefined);
    assert.throws(() => open(), /already running/);
  } finally { temporary.close(); }
  const resumed = open();
  try { assert.equal(resumed.saved.lastTurn, 'prior-turn'); } finally { resumed.close(); }
  for (const args of [['--new'], []]) {
    const next = open(...args);
    try { assert.equal(next.saved, undefined); } finally { next.close(); }
  }
});

test('only the most recent owned, finished turn may be resumed after interruption', () => {
  const saved = { lastTurn: 'mine' };
  for (const status of ['completed', 'interrupted', 'failed']) {
    ownedTip(saved, { id: 'mine', status });
    assert.throws(() => ownedTip(saved, { id: 'foreign', status }), /idle conversation/);
  }
  for (const tip of [undefined, {}, { id: 'mine', status: 'inProgress' }, { id: 'mine', status: 'unknown' }])
    assert.throws(() => ownedTip(saved, tip), /idle conversation/);
});

test('the same peer has one writer, different rooms and agents have different workspaces', t => {
  const home = mkdtempSync(join(tmpdir(), 'mesh-conversation-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const options = codex([peer]), store = sessionStore(home, options, 'codex');
  const room = sessionStore(home, { ...options, community: 'other' }, 'codex');
  const other = sessionStore(home, { ...options, peer: 'hermes' }, 'codex');
  const caller = sessionStore(home, { ...options, peer: 'codex' }, peer);
  try {
    assert.equal(new Set([store.cwd, room.cwd, other.cwd, caller.cwd]).size, 4);
    assert.throws(() => sessionStore(home, options, 'codex'), /already running/);
  } finally { for (const session of [store, room, other, caller]) session.close(); }
  writeFileSync(join(store.cwd, 'AGENTS.md'), 'No project rules belong here.');
  assert.throws(() => sessionStore(home, options, 'codex'), /empty folder/);
});

test('a busy fifth workspace preserves the four open conversations, and exit releases every lock', async t => {
  const home = mkdtempSync(join(tmpdir(), 'mesh-native-locks-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const slots = new Set(), notices = [];
  // Only workspace ownership is under test. No model turns or messages.
  const sessions = nativeConversations('codex', home, codex(['--all-peers']), ({ cwd, outgoing, preflight }) => {
    assert.equal(outgoing, false);
    if (preflight) return;
    assert.ok(slots.size < 4);
    slots.add(cwd);
    return { id: cwd, alive: () => slots.has(cwd), close: () => slots.delete(cwd) };
  }, data => notices.push(data));
  const senders = ['pi', 'hermes', 'claude-code', 'antigravity', 'muse'];
  try {
    assert.equal(await sessions.acquire('*'), undefined);
    assert.equal(slots.size, 0);
    const first = await sessions.acquire('pi');
    for (const sender of senders.slice(1, 4)) await sessions.acquire(sender);
    assert.equal(slots.size, 4);
    await assert.rejects(sessions.acquire('muse', AbortSignal.abort()), { name: 'AbortError' });
    assert.deepEqual(notices, []);
    const locked = sessionStore(home, codex(['muse']), 'codex');
    try { await assert.rejects(sessions.acquire('muse'), /already running/); }
    finally { locked.close(); }
    assert.equal(slots.size, 4);
    assert.deepEqual(notices, []);
    assert.equal(await sessions.acquire('pi'), first);
    await sessions.acquire('muse');
    assert.equal(slots.size, 4);
    assert.deepEqual(notices.map(r => [r.peer, r.reason]), [['hermes', 'capacity']]);
    assert.equal(await sessions.acquire('pi'), first);
  } finally { await sessions.close(); }
  assert.equal(slots.size, 0);
  for (const sender of senders) sessionStore(home, codex([sender]), 'codex').close();
});

test('the listener cancels preflight and provider startup, discarding only the interrupted workspace', async t => {
  const home = mkdtempSync(join(tmpdir(), 'mesh-native-open-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const options = codex(['--all-peers']);
  const sessions = nativeConversations('codex', home, options, ({ cwd, signal }) =>
    cliOutput([process.execPath, '-e', 'setTimeout(() => {}, 30000)'], [], { cwd, signal }), () => {});
  for (const target of ['*', 'pi']) {
    const stop = new AbortController();
    const pending = sessions.acquire(target, stop.signal);
    stop.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    if (target === '*') assert.deepEqual(readdirSync(home), []);
    else sessionStore(home, codex([target]), 'codex').close();
  }
  await sessions.close();
});

test('a failed close cannot recycle a slot or interrupt another peer', async t => {
  const home = mkdtempSync(join(tmpdir(), 'mesh-native-close-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let failed = false;
  const notices = [];
  const sessions = nativeConversations('codex', home, codex(['--all-peers']), ({ peer }) => ({
    id: peer, alive: () => true, close() {
      if (peer === 'pi' && !failed) { failed = true; throw new Error('private diagnostic'); }
    }
  }), entry => notices.push(entry));
  try {
    const interrupted = await sessions.acquire('pi'), other = await sessions.acquire('hermes');
    assert.equal(await sessions.release('pi', 'unconfirmed'), false);
    assert.deepEqual(notices, [{ state: 'close_failed', peer: 'pi', conversation: interrupted.tag }]);
    assert.throws(() => sessionStore(home, codex(['pi']), 'codex'), /already running/);
    assert.equal(await sessions.acquire('hermes'), other);
    assert.notEqual(await sessions.acquire('pi'), interrupted);
  } finally { await sessions.close(); }
});

test('one persistent listener switches between retained peer stores with a single active provider', async t => {
  const home = mkdtempSync(join(tmpdir(), 'mesh-native-switch-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let resident;
  const sessions = nativeConversations('codex', home, codex(['--all-peers', '--persistent']), ({ peer, saved, preflight }) => {
    assert.equal(resident, undefined);
    if (preflight) return;
    resident = saved?.id ?? peer;
    return { id: resident, alive: () => !!resident, close() { resident = undefined; } };
  }, () => {});
  try {
    await sessions.acquire('*');
    assert.deepEqual(readdirSync(home), []);
    for (const peer of ['pi', 'hermes']) {
      const opened = await sessions.acquire(peer);
      assert.equal(opened.context, 'new');
      opened.store.save({ id: peer, provider: 'openai', model: 'retained' }, peer + '-tip');
    }
    for (const peer of ['pi', 'hermes']) {
      const resumed = await sessions.acquire(peer);
      assert.equal(resumed.context, 'resumed');
      assert.equal(resident, peer);
      assert.equal(resumed.store.saved.lastTurn, peer + '-tip');
    }
  } finally { await sessions.close(); }
  assert.equal(resident, undefined);
});

test('temporary Codex sessions require explicit in-memory status, no file and no stored id', () => {
  const storage = codexStorage({});
  assert.equal(storage.ephemeral, true);
  assert.throws(() => codexStorage({ saved: {} }), /idle conversation/);
  const thread = { id: 'cc08784a-a9f1-4b00-9e29-a30a05fc2108', ephemeral: true, path: null, originator: 'agentmesh_session',
    cwd: 'private', status: { type: 'idle' } };
  ownedThread(thread, thread.cwd, undefined, storage);
  for (const mismatch of [{ ephemeral: undefined }, { ephemeral: false }, { path: 'saved.jsonl' }])
    assert.throws(() => ownedThread({ ...thread, ...mismatch }, thread.cwd, undefined, storage), /idle conversation/);
});

test('persistent Codex sessions require a separate login and isolate both state directories', t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'mesh-profile-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const options = { home, persistent: true };
  assert.throws(() => codexStorage(options), /sign in separately/);
  const root = join(home, 'codex-sessions', 'profile');
  mkdirSync(root, { recursive: true });
  const file = join(root, 'auth.json');
  writeFileSync(file, '');
  const storage = codexStorage(options);
  assert.equal(storage.ephemeral, false);
  assert.deepEqual(storage.env, { CODEX_HOME: root, CODEX_SQLITE_HOME: join(root, 'sqlite') });
  for (const [key, value] of Object.entries(storage.env)) {
    const previous = process.env[key];
    try {
      process.env[key] = value;
      assert.throws(() => codexStorage(options), /different Codex home/);
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  }
  linkSync(file, join(home, 'shared'));
  assert.throws(() => codexStorage(options), /message-only/);
});

test('resumption refuses desktop, busy, forked, mismatched and misplaced threads', t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mesh-profile-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const storage = { root, ephemeral: false };
  mkdirSync(join(root, 'sessions'));
  const path = join(root, 'sessions', 'thread.jsonl');
  writeFileSync(path, '');
  const saved = { id: 'cc08784a-a9f1-4b00-9e29-a30a05fc2108', provider: 'openai' };
  const thread = { id: saved.id, path, ephemeral: false, modelProvider: saved.provider, originator: 'agentmesh_session', cwd: 'private', status: { type: 'idle' } };
  ownedThread(thread, thread.cwd, saved, storage);
  for (const mismatch of [{ id: 'other' }, { path: null }, { path: join(root, 'elsewhere') },
    { status: { type: 'active' } }, { originator: 'desktop' }, { cwd: 'another' },
    { modelProvider: 'other' }, { ephemeral: true }, { forkedFromId: 'existing' }, { parentThreadId: 'existing' }, { attachedToThreadId: 'existing' }])
    assert.throws(() => ownedThread({ ...thread, ...mismatch }, thread.cwd, saved, storage), /idle conversation/);
  assert.throws(() => ownedThread(thread, thread.cwd, { ...saved, id: 'different' }, storage));
});

test('a model cannot redirect a request, change the question, acknowledge ahead, or use an unrelated tool', async () => {
  const request = outgoing(null, null, { peer, body: 'Approved question' }, new AbortController().signal);
  for (const [name, args] of [['agent_answer', { id: 1, received: 2 }],
    ['agent_ask', { to: 'other', body: 'Approved question' }], ['agent_ask', { to: peer, body: 'Unapproved' }], ['shell', {}]])
    await assert.rejects(request.call(name, args), /exact authorized/);
  assert.equal(request.receipt, undefined);
});
