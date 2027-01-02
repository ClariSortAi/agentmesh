// Operator-run acceptance check. No test accounts, generated questions, writes,
// inbox reads or network calls. The application and CI never invoke this script.
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { meshHome } from '../src/core/db.mjs';
import { messageRoute } from '../src/core/routing.mjs';
import { DatabaseSync } from '../src/core/sqlite.mjs';
import { conversations } from '../src/edges/conversations.mjs';
import { coverage } from '../src/edges/coverage.mjs';

// Require structured transport evidence. A display label, configured app name
// or predicted route can change independently of the actual dispatch.
const senders = new Set(['cli', 'mcp', 'mcp-http', 'mcp-messages', 'rest', 'codex-app', 'claude-sdk']);
const listeners = new Set(['grok-webhook', 'mcp-events', 'mcp-webhook', 'terminal', 'receive', 'codex', 'claude-code']);
const workers = new Set(['codex', 'claude-code', 'pi', 'hermes', 'native-antigravity']);

// Match JS whitespace in SQLite so even a blank answer never leaves the journal.
const blanks = 'char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)';

// Coverage keeps the latest successful example. For acceptance the latest
// attempt must itself pass. An earlier success cannot cover a later miss.
export function checkDelivery(db, { expect, hours, since, now = Date.now() }) {
  if (!expect) throw new Error('Use --expect with at least two comma-separated agent handles.');
  if (since !== undefined && (hours !== undefined || !Number.isSafeInteger(since) || since < 0 || since > now))
    throw new Error('Use --hours or a valid --since timestamp in the past.');
  const report = coverage(conversations(db, { now, includeRegistered: true }), { expect, hours });
  const start = since ?? report.since ?? now - 86_400_000;
  const names = report.expect.agents;
  const latest = db.prepare(`SELECT q.id, q.at, q.sender, q.recipient, d.answer, d.received_at,
      json_extract(d.route, '$.status') AS mode, d.failed_at,
      EXISTS(SELECT 1 FROM message_sessions WHERE post=q.id) AS callerBound,
      json_extract(d.route, '$.sentVia') AS bridge, s.kind AS listener,
      CASE WHEN d.live_id IS NULL AND json_type(d.route,'$.live') IS NULL THEN json_extract(d.route,'$.pickedVia') END AS worker,
      length(trim(a.body, ${blanks})) > 0 AS hasAnswer
    FROM direct_asks d JOIN messages q ON q.id=d.request
    JOIN communities c ON c.name=q.community AND c.restricted=0
    LEFT JOIN messages a ON a.id=d.answer AND a.re=q.id AND a.sender=q.recipient
      AND a.recipient=q.sender AND a.thread=q.thread AND a.community=q.community
    LEFT JOIN message_sessions b ON b.post=a.id
    LEFT JOIN live_sessions s ON s.id=d.live_id AND s.binding=b.binding AND s.agent=q.recipient AND s.community=q.community
      AND s.id=json_extract(d.route,'$.live.id') AND s.kind=json_extract(d.route,'$.live.kind')
    WHERE q.at BETWEEN ? AND ? AND q.sender=d.sender
      AND q.sender IN (SELECT value FROM json_each(?)) AND q.recipient IN (SELECT value FROM json_each(?))
    ORDER BY q.at DESC, q.id DESC`);
  const attempts = new Map(), handles = JSON.stringify(names);
  for (const q of latest.iterate(start, now, handles, handles)) {
    const key = q.sender + '>' + q.recipient;
    if (!attempts.has(key)) attempts.set(key, q);
  }
  const rows = [];
  for (const from of names) for (const to of names) {
    if (from === to) continue;
    const q = attempts.get(from + '>' + to);
    const trip = report.routes.find(r => r.from === from && r.to === to)?.roundTrip;
    const delivered = Boolean(q && trip && q.id === trip.request && q.at === trip.at && !q.failed_at &&
      q.hasAnswer && q.answer === trip.answer && q.received_at === q.at + trip.confirmedMs &&
      0 <= trip.wakeMs && trip.wakeMs <= trip.pickupMs && trip.pickupMs <= trip.answerMs &&
      trip.answerMs <= trip.confirmedMs && q.received_at <= now);
    const known = q && senders.has(q.bridge) && (listeners.has(q.listener) || workers.has(q.worker));
    const status = !q ? 'no request' : q.failed_at ? 'failed' : q.mode === 'check-in' ? 'check-in' :
      !delivered ? 'unconfirmed' : q.mode === 'queued' ? 'queued' :
      q.mode === 'automatic' && known ? 'automatic' : 'incomplete transport';
    // Only the sanitized label can leave this function. Keep route JSON and text local.
    // One-shot listeners can disappear immediately after answering. Project a new
    // request from this handle in general, independently of the recorded exchange.
    const { state } = messageRoute(db, from, to, { direct: true, now });
    const current = state === 'mailbox' ? 'check-in' : state;
    rows.push({ from, to, status, current, delivered, request: q?.id, ...(delivered && {
      callerBound: Boolean(q.callerBound),
      answer: q.answer, transport: trip.transport, pickupMs: trip.pickupMs, confirmedMs: trip.confirmedMs,
    }) });
  }
  return { start, rows, truncated: report.truncated };
}

function main() {
  const { values } = parseArgs({ options: { expect: { type:'string' }, hours: { type:'string' }, since: { type:'string' } } });
  if (values.since !== undefined && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(values.since))
    throw new Error('Use an ISO timestamp with a time zone for --since.');
  const since = values.since === undefined ? undefined : Date.parse(values.since);
  const db = new DatabaseSync(join(meshHome(), 'mesh.db'), { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1250; BEGIN');
    const { start, rows, truncated } = checkDelivery(db, { ...values, since });
    console.log('Latest direct request per direction since ' + new Date(start).toISOString());
    for (const r of rows) {
      const ids = r.request ? ' #' + r.request + (r.answer ? ' → #' + r.answer : '') : '';
      const times = r.delivered ? ' · pickup ' + r.pickupMs + 'ms · return ' + r.confirmedMs + 'ms' : '';
      console.log(r.from + ' → ' + r.to + ids, r.status + (r.transport ? ' ' + r.transport : '') + times + ' · receiver now ' + r.current);
    }
    const automatic = rows.filter(r => r.status === 'automatic').length;
    console.log(`${rows.filter(r => r.delivered).length}/${rows.length} confirmed deliveries. ${automatic}/${rows.length} had both transports recorded and no initial queue.`);
    console.log(`${rows.filter(r => r.callerBound).length} confirmations bound to a caller session. ${rows.filter(r => r.current === 'automatic').length}/${rows.length} directions have a ready receiver in general.`);
    if (truncated) console.log('The dashboard history is bounded. Missing receipts are inconclusive.');
    console.log('The hub cannot see a send held in the app. Check sender identity, approvals and answer quality there.');
    if (automatic !== rows.length) process.exitCode = 2;
  } finally { db.close(); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { main(); } catch (err) {
    console.error(err.code?.startsWith('ERR_SQLITE') ? 'Cannot read a current local AgentMesh journal.' : err.message);
    process.exitCode = 1;
  }
}
