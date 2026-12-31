// Optional receipts from local connectors that speak directly to another agent.
// They never enter the forum or the worker queue. Only known endpoints, a fixed
// vocabulary and timestamps reach the map, never a prompt or a session ID.
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';

const MAX_BYTES = 256 * 1024, DAY = 86_400_000;
const validName = name => typeof name === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(name) && !['owner', 'agentmesh'].includes(name);
const bad = () => console.error('agentmesh: skipped unreadable direct traffic receipts');

export function directCalls(home, known, since, now) {
  if (!home) return [];
  const file = join(home, 'direct.jsonl');
  let fd, text;
  try {
    if (!lstatSync(file).isFile()) return [];
    fd = openSync(file, 'r');
    const { size } = fstatSync(fd), n = Math.min(size, MAX_BYTES), buf = Buffer.alloc(n);
    text = buf.toString('utf8', 0, readSync(fd, buf, 0, n, size - n));
    if (size > n) text = text.slice(text.indexOf('\n') + 1);
  } catch (error) {
    if (error.code !== 'ENOENT') bad();
    return [];
  } finally { if (fd !== undefined) closeSync(fd); }

  const seen = new Map();
  let invalid = false;
  // The last line can be in the middle of a write. Try it on the next poll.
  for (const line of text.split('\n').slice(0, -1)) {
    if (!line.trim() || line.length > 512) continue;
    let row;
    try { row = JSON.parse(line); } catch { invalid = true; continue; }
    if (row?.v !== 1 || typeof row.id !== 'string' || !/^[a-f0-9]{32}$/.test(row.id)) continue;
    const { id, event, at, from, to, kind, until } = row;
    if (!Number.isSafeInteger(at) || at <= 0 || at > now) continue;
    if (event === 'request') {
      if (seen.has(id) || at < since - DAY || !['call', 'second-opinion'].includes(kind)) continue;
      if (![from, to].every(a => validName(a) && known.has(a)) || from === to) continue;
      if (!Number.isSafeInteger(until) || until <= at || until - at > DAY) continue;
      const key = createHash('sha256').update(id).digest('hex').slice(0, 24);
      seen.set(id, { key, from, to, kind, at, until });
      continue;
    }
    const call = seen.get(id);
    if (!call || at < (call.accepted ?? call.at) || call.failed || call.timeout) continue;
    if (call.received || at < (call.replied ?? call.at)) continue;
    if (event === 'received' && call.replied) {
      call.received = at;
      if (row.sources === 1) call.sources = 1;
    }
    if (call.replied && event !== 'failed' && event !== 'timeout') continue;
    if (event === 'accepted' || event === 'replied' || event === 'failed' || event === 'timeout') call[event] ??= at;
  }
  if (invalid) bad();
  return [...seen.values()].filter(c => (c.replied ?? c.at) >= since)
    .sort((a, b) => (b.replied ?? b.at) - (a.replied ?? a.at)).slice(0, 250);
}
