// Real SQLite transitions behind the local Grok Bot CLI. Never start a remote routine in CI.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answer, routeFor, sendAsk } from '../src/core/ask.mjs';
import { openDb } from '../src/core/db.mjs';
import { inbox, nextMail, post, readThread, register, withReceipts } from '../src/core/forum.mjs';
import { claimLive, closeLive, openLive, recordWebhookAcceptance } from '../src/core/live.mjs';
import { digest } from '../src/core/work-routes.mjs';
import { grokRequest, startGrokWebhook } from '../src/drivers/grok-webhook.mjs';
import { conversations } from '../src/edges/conversations.mjs';
import { screenFrame } from '../src/edges/viewer-frame.mjs';
import { inspectConversation } from '../src/edges/inspect.mjs';
import { checkDelivery } from '../scripts/check-delivery.mjs';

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
  const { id } = sendAsk(db, { ...client, sentVia:'cli' }, input);
  const checks = () => checkDelivery(db, { expect:'reviewer,grok-bot' }).rows;
  const status = () => checks().map(r => r.status);
  assert.equal(checks()[0].current, 'automatic');
  const inspect = () => inspectConversation(db, { key:'m'+id });
  assert.equal(recordWebhookAcceptance(db, bot, slot, id), false);
  assert.equal(grokRequest(db, bot.me, id), undefined);
  const { wakeId } = claimLive(db, bot, slot);
  assert.equal(recordWebhookAcceptance(db, { ...bot, binding:digest('other') }, slot, id), false);
  assert.equal(recordWebhookAcceptance(db, bot, slot, id + 1), false);
  assert.equal(inspect().route.webhookAcceptedAt, undefined);
  const before = Date.now();
  assert.equal(recordWebhookAcceptance(db, bot, slot, id), true);
  const accepted = inspect().route.webhookAcceptedAt;
  assert.ok(before <= accepted && accepted <= Date.now());
  assert.equal(recordWebhookAcceptance(db, bot, slot, id), false);
  assert.equal(inspect().state, 'sent');
  const owner = () => conversations(db, { includeOwner:true });
  const pending = owner().items.find(g => g.key === 'm'+id);
  assert.equal(pending.events[0].webhookAcceptedAt, accepted);
  assert.equal(pending.events[0].picked, undefined);
  assert.deepEqual(status(), ['unconfirmed', 'no request'], 'webhook acceptance is not pickup');
  assert.equal(pending.updated, accepted);
  assert.doesNotMatch(JSON.stringify(screenFrame(owner())), /webhookAcceptedAt/);
  assert.doesNotMatch(JSON.stringify(conversations(db)), /webhookAcceptedAt/);
  assert.equal((await answer(db,client,{id})).route.webhookAcceptedAt,undefined);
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
  assert.deepEqual(status(), ['unconfirmed', 'no request'], 'the caller must acknowledge this answer');
  assert.equal((await answer(db, client, { id, received: sent.id })).state, 'received');
  assert.equal(inspect().route.webhookAcceptedAt, accepted);
  assert.deepEqual(status(), ['automatic', 'no request']);
  // Even when several steps fall in the same millisecond, the latest step is
  // the caller's receipt. Delivery updates do not add a second directed path.
  const view = owner(), group = view.items.find(g => g.key === 'm'+id);
  const model = readFileSync(new URL('../src/ui/threads/model.js',import.meta.url),'utf8');
  const {story,matchingEvent} = runInNewContext(model+'\nframe=view; ({story:toStory(asEntry(group)),matchingEvent})',
    {isRemoteViewer:true,matchMedia:()=>({}),view,group});
  assert.equal(matchingEvent(group,client.me,bot.me,0,'delivered').post,id);
  assert.equal(matchingEvent(group,bot.me,client.me,0,'delivered'),undefined);
  assert.equal(matchingEvent(group,bot.me,client.me,0,'').post,sent.id);
  assert.equal(matchingEvent(group,'','',group.updated+1,'delivered'),undefined);
  assert.deepEqual([...story.events.map(e=>e.kind)], ['request','webhook','picked','reply','received']);
  assert.deepEqual([...story.events.filter(e=>e.to).map(e=>e.from)], [client.me,bot.me]);
  closeLive(db, bot, slot);
  assert.equal(routeFor(db, client, input).status, 'check-in');
  assert.equal(status()[0], 'automatic', 'the receipt survives a closed subscription');
  assert.equal(checks()[0].current, 'check-in', 'the next call needs a new listener');
  assert.equal(checks()[0].callerBound, false, 'an agent handle alone does not identify a unique session');
  db.prepare('UPDATE message_sessions SET binding=? WHERE post=?').run(digest('different session'), sent.id);
  assert.equal(status()[0], 'incomplete transport', 'the selected listener must have supplied the answer');
});

test('late or unrelated webhook receipts cannot insert another delivery stage', t => {
  for (const kind of ['grok-webhook', 'codex']) {
    const db = openDb(':memory:'), who = { ...bot, kind };
    t.after(() => db.close());
    register(db, client.me);
    const slot = openLive(db, who, { from:'*' }).id;
    const { id } = sendAsk(db, client, input);
    claimLive(db, who, slot);
    if (kind === 'grok-webhook') assert.ok(grokRequest(db, bot.me, id));
    assert.equal(recordWebhookAcceptance(db, who, slot, id), false);
    closeLive(db, who, slot);
    assert.equal(recordWebhookAcceptance(db, who, slot, id), false);
    assert.equal(inspectConversation(db, { key:'m'+id }).route.webhookAcceptedAt, undefined);
  }
});

test('an optional MCP webhook receipt cannot fail or consume its reservation', t => {
  const db = openDb(':memory:'), who = { me:'recipient', kind:'mcp-webhook', binding:digest('subscription') };
  t.after(() => db.close());
  register(db, client.me);
  const slot = openLive(db, who, { from:[client.me] }).id;
  const { id } = sendAsk(db, client, { ...input, to:who.me });
  const { wakeId } = claimLive(db, who, slot);
  db.exec("CREATE TRIGGER refuse BEFORE UPDATE OF route ON direct_asks BEGIN SELECT RAISE(ABORT,'refused'); END");
  assert.equal(recordWebhookAcceptance(db, who, slot, id), false);
  db.exec('DROP TRIGGER refuse');
  assert.equal(recordWebhookAcceptance(db, who, slot, id), true);
  assert.equal(inspectConversation(db, { key:'m'+id }).state, 'sent');
  const wake = db.prepare('SELECT seen_at, ended FROM wakes WHERE id=?').get(wakeId);
  assert.equal(wake.seen_at, null);
  assert.equal(wake.ended, null);
  closeLive(db, who, slot);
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
