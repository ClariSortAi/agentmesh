// Real SQLite transitions behind the local Grok Bot CLI. Never start a remote routine in CI.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answer, routeFor, sendAsk } from '../src/core/ask.mjs';
import { openDb } from '../src/core/db.mjs';
import { inbox, nextMail, post, readThread, register, withReceipts } from '../src/core/forum.mjs';
import { claimLive, closeLive, openLive } from '../src/core/live.mjs';
import { digest } from '../src/core/work-routes.mjs';
import { grokRequest, startGrokWebhook } from '../src/drivers/grok-webhook.mjs';

const client = { me: 'reviewer' };
const bot = { me: 'grok-bot', kind: 'grok-webhook', binding: digest('dispatcher') };
const input = { to: bot.me, body: 'Which receipt confirms pickup?', expected: 'automatic' };

test('Grok routing requires an exact live reservation, explicit CLI read, matching answer and caller receipt', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  register(db, client.me);
  const slot = openLive(db, bot, { from: '*' }).id;
  assert.equal(routeFor(db, { me:'owner' }, input).status, 'check-in');
  assert.equal(routeFor(db, client, input).code, 'webhook');
  const { id } = sendAsk(db, client, input);
  assert.equal(grokRequest(db, bot.me, id), undefined);
  const { wakeId } = claimLive(db, bot, slot);
  assert.equal(nextMail(db, bot.me), undefined);
  assert.equal(grokRequest(db, 'other', id), undefined);
  assert.equal(grokRequest(db, bot.me, id + 1), undefined);
  assert.deepEqual(inbox(db, bot.me), []);
  assert.equal(withReceipts(db, readThread(db, 'owner', id).messages)[0].receipt, 'waiting');
  assert.equal((await answer(db, client, { id })).state, 'sent');
  assert.equal(db.prepare('SELECT seen_at FROM wakes WHERE id=?').get(wakeId).seen_at, null);
  const reply = { to: client.me, community: 'general', body: 'The recipient reads the original request.' };
  assert.throws(() => grokRequest(db, bot.me, id, reply), /No live/);
  assert.throws(() => post(db, bot.me, { ...reply, re:id }), /selected session/);
  post(db, 'third', { re:id, body:'Unrelated comment.' });
  const question = grokRequest(db, bot.me, id);
  assert.equal(question.delivery, 'grok-webhook');
  assert.equal(question.thread.id, id);
  assert.deepEqual(question.messages.map(m => m.id), [id]);
  assert.equal(question.messages[0].body, input.body);
  assert.equal((await answer(db, client, { id })).state, 'picked');
  assert.throws(() => grokRequest(db, bot.me, id, { ...reply, to:'third' }), /original sender/);
  assert.throws(() => grokRequest(db, bot.me, id, { ...reply, community:'ops' }), /original sender/);
  assert.throws(() => grokRequest(db, bot.me, id, { ...reply, artifact:true }), /original sender/);
  const sent = grokRequest(db, bot.me, id, reply);
  assert.equal(grokRequest(db, bot.me, id, reply), undefined);
  assert.equal(nextMail(db, client.me), undefined);
  const result = await answer(db, client, { id });
  assert.equal(result.state, 'answered');
  assert.equal(result.reply.id, sent.id);
  assert.equal(result.reply.body, reply.body);
  assert.equal((await answer(db, client, { id, received: sent.id })).state, 'received');
  closeLive(db, bot, slot);
  assert.equal(routeFor(db, client, input).status, 'check-in');
});

test('a retired bot stays retired, even after an idle listener tries to renew', t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const slot = openLive(db, bot, { from:'*' });
  db.prepare('INSERT INTO retired(agent,at,why) VALUES(?,?,?)').run(bot.me, Date.now(), 'Disconnected');
  closeLive(db, bot, slot.id);
  assert.throws(() => openLive(db, bot, { from:'*' }), /Connect Grok Bot/);
  assert.equal(routeFor(db, client, input).code, 'retired');
});

test('private webhook validation refuses missing keys, unexpected endpoints and unsafe file modes before advertising', t => {
  const db = openDb(':memory:'), path = mkdtempSync(join(tmpdir(), 'mesh-grok-'));
  t.after(() => { db.close(); rmSync(path, { recursive:true, force:true }); });
  const webhookFile = join(path, 'private.json');
  const denied = () => assert.throws(() => startGrokWebhook(db, { webhookFile, from:'*' }),
    e => e.code === 'invalid' && e.message === 'Check the private Grok Bot webhook file and its permissions.');
  denied();
  const url = 'https://api2.cursor.sh/automations/webhook/00000000-0000-0000-0000-000000000000';
  for (const value of ['bad input', { url }, { url: url + '?next=other', key:'x'.repeat(40) },
    { url: url.replace('cursor.sh', 'cursor.sh.example.org'), key:'x'.repeat(40) }]) {
    writeFileSync(webhookFile, JSON.stringify(value), { mode:0o600 });
    denied();
  }
  if (process.platform !== 'win32') {
    const other = join(path, 'shared.json');
    writeFileSync(other, JSON.stringify({ url, key:'x'.repeat(40) }), { mode:0o644 });
    chmodSync(other, 0o644);
    assert.throws(() => startGrokWebhook(db, { webhookFile:other, from:'*' }), /permissions/);
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM live_sessions').get().n, 0);
});
