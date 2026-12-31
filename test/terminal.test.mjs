import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { answer, routeFor, sendAsk } from '../src/core/ask.mjs';
import { openDb } from '../src/core/db.mjs';

const cli = fileURLToPath(new URL('../bin/agentmesh.mjs', import.meta.url));
function terminal(t) {
  const home = mkdtempSync(join(tmpdir(), 'mesh-terminal-'));
  const db = openDb(join(home, 'mesh.db'));
  t.after(() => { db.close(); rmSync(home, { recursive:true, force:true, maxRetries:5 }); });
  const env = { ...process.env, HOME:home, USERPROFILE:home, AGENTMESH_HOME:home, AGENTMESH_AGENT:'terminal', NODE_NO_WARNINGS:'1' };
  const run = (args, input='') => spawnSync(process.execPath, [cli, ...args], { env, input, encoding:'utf8', timeout:15000, windowsHide:true });
  return { db, env, run };
}

test('the terminal advertises a single peer only while waiting, then retires without consuming mail', async t => {
  const { db, env } = terminal(t);
  const child = spawn(process.execPath, [cli, 'receive', '--from', 'peer', '--wait-ms', '4250'], { env, windowsHide:true });
  let output = '', errors = '';
  child.stdout.setEncoding('utf8').on('data', chunk => output += chunk);
  child.stderr.setEncoding('utf8').on('data', chunk => errors += chunk);
  const exit = once(child, 'close');
  const route = me => routeFor(db, { me }, { to:'terminal' });
  try {
    const end = Date.now() + 15000;
    while (child.exitCode === null && !route('peer').live && Date.now() < end) await delay(25);
    const advertised = route('peer');
    assert.equal(advertised.live?.kind, 'terminal', errors);
    assert.equal(advertised.status, 'automatic');
    assert.equal(route('other').status, 'check-in');
    const expires = () => db.prepare('SELECT expires FROM live_sessions WHERE id=?').get(advertised.live.id).expires;
    const initial = expires();
    while (child.exitCode === null && expires() === initial && Date.now() < end) await delay(50);
    assert.ok(expires() > initial, 'the listening command extends its own lease');
    assert.equal((await exit)[0], 0, errors);
    assert.deepEqual(JSON.parse(output), {state:'timeout'});
    assert.equal(route('peer').status, 'check-in');
    assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM wakes').get().n, 0);
  } finally {
    if (child.exitCode === null) child.kill();
    await exit;
  }
});

test('a terminal reservation hides the question until the recipient reads it with the ticket', async t => {
  const { db, env, run } = terminal(t);
  const child = spawn(process.execPath, [cli, 'receive', '--from', '*', '--wait-ms', '15000'], { env, windowsHide:true });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', chunk => output += chunk);
  const exit = once(child, 'close');
  const caller = { me:'peer' }, to = 'terminal', body = 'Which receipt is missing?';
  try {
    const end = Date.now() + 15000;
    while (child.exitCode === null && !routeFor(db, caller, { to }).live && Date.now() < end) await delay(25);
    const { id } = sendAsk(db, caller, { to, body, expected:'automatic' });
    assert.equal((await exit)[0], 0);
    const ticket = JSON.parse(output);
    assert.deepEqual(Object.keys(ticket).sort(), ['id', 'receipt', 'state']);
    assert.equal(ticket.state, 'reserved');
    assert.equal(ticket.id, id);
    assert.equal((await answer(db, caller, { id })).state, 'sent');
    const privateInput = JSON.stringify({ receipt: ticket.receipt });
    const reply = JSON.stringify({ receipt: ticket.receipt, body:'The pickup.' });
    assert.equal(run(['reply',String(id),'-'], reply).status, 1);
    const read = run(['request',String(id),'-'], privateInput);
    assert.equal(read.status, 0);
    assert.equal(JSON.parse(read.stdout).body, body);
    assert.equal((await answer(db, caller, { id })).state, 'picked');
    assert.equal(run(['reply',String(id),'-'], reply).status, 0);
    assert.equal((await answer(db, caller, { id })).reply.body, 'The pickup.');
  } finally {
    if (child.exitCode === null) child.kill();
    await exit;
  }
});

test('terminal commands reject invalid listeners, unbound replies and leaked arguments', t => {
  const { db, run } = terminal(t);
  const receipt = randomUUID() + '.' + randomBytes(32).toString('base64url');
  for (const [args, input] of [
    [['receive']], [['receive','--from','owner']], [['receive','--from','terminal']],
    [['receive','--from','peer','--wait-ms','120001']],
    [['request','1','-'],JSON.stringify({receipt})],
    [['reply','1','-'],JSON.stringify({receipt, body:'private text'})],
    [['reply','1','-'],JSON.stringify({receipt, body:'private text', to:'other'})],
    [['reply','1','-'],receipt], [['reply','1',receipt]], [['reply','1','-'],'x'.repeat(65537)]
  ]) {
    const result = run(args,input);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.ok(!result.stderr.includes(receipt));
    assert.doesNotMatch(result.stderr,/private text/);
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM live_sessions').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 0);
});
