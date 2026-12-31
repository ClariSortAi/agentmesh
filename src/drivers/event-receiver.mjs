// A dedicated bridge serves one authenticated inbox in one room. Event delivery
// moves an ID. Reading and answering still require the original live reservation.
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { tx } from '../core/db.mjs';
import { claimLive, claimedMail, closeLive, failLive, keepLive, openLive, readLive, recordWebhookAcceptance, replyLive } from '../core/live.mjs';
import { canSee } from '../core/scopes.mjs';
import { digest } from '../core/work-routes.mjs';
import { checkEndpoint, postEvent, validateSecret } from './event-webhook.mjs';
import { senders } from './mcp-events.mjs';

export const eventName = 'agentmesh.ask';
const HOUR = 3600_000;
const rotating = 60_000;
const invalid = () => new McpError(-32602, 'Invalid subscription or sender filter.');
const expired = () => new McpError(-32001, 'No matching listener is available.');
const failed = reason => new McpError(-32015, 'Callback verification failed.', { reason });
const args = z.strictObject({ from: z.string().max(1024) });
const destination = z.strictObject({ mode: z.literal('webhook'), url: z.string().max(4096) });
const target = z.object({ name: z.literal(eventName), arguments: args, delivery: destination });
const sub = target.extend({
  delivery: destination.extend({ secret: z.string() }),
  ttlMs: z.number().int().positive().safe().nullish(), cursor: z.null().optional()
});
const ack = (a,b) => typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b)
  && timingSafeEqual(Buffer.from(a),Buffer.from(b));

export function filterSubscription(input, config, remove = false) {
  const { me, community, allowed, callbackHost, principal } = config;
  const parsed = (remove ? target : sub).safeParse(input);
  if (!parsed.success) throw invalid();
  const { arguments: { from }, delivery: { url, secret }, ttlMs } = parsed.data;
  let peers, endpoint;
  try {
    peers = senders(me, from, allowed);
    endpoint = checkEndpoint(url, callbackHost).href;
    if (!remove) validateSecret(secret);
  } catch { throw invalid(); }
  // Normalize the permitted set and HTTPS authority. Preserve the exact
  // order and encoding of signed query parameters.
  const names = peers === '*' ? '*' : peers.sort().join(',');
  const id = 'sub_' + digest([principal,me,community,callbackHost,allowed,endpoint,eventName,names]);
  return { id, from:names, url:endpoint, secret, peers, ttl: Math.max(1000, Math.min(ttlMs ?? 24*HOUR, 24*HOUR)) };
}

export const eventCatalog = (me, community, allowed) => ({ events: [{
  name: eventName, delivery: ['webhook'],
  description: 'A direct question for ' + me + ' in ' + community + '. Use the private event ID for agent_request and agent_reply. Allowed senders: ' +
    (allowed === '*' ? 'any authorized agent in this room' : allowed.join(', ')) + '.',
  inputSchema: { type:'object', properties:{ from:{ type:'string', description:'One agent or a comma-separated list of permitted senders.' +
    (allowed === '*' ? ' Use * for all authorized agents.' : '') } }, required:['from'], additionalProperties:false },
  payloadSchema: { type:'object', properties:{ id:{ type:'string', format:'uuid' } }, required:['id'], additionalProperties:false }
}] });

// Private configuration stays out of mesh.db, receipts and the remote viewer.
// Replacing the bridge credential invalidates any saved subscription.
export function subscriptionFile(home, config) {
  const file = join(home, 'events-' + digest([config.me, config.community, config.callbackHost, config.allowed]) + '.json');
  const seal = row => createHmac('sha256',config.principal).update(JSON.stringify(row)).digest('hex');
  function remove() {
    try { unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return {
    read() {
      if (!existsSync(file)) return;
      try {
        const st = lstatSync(file);
        if (!st.isFile() || st.nlink !== 1 || st.size > 32_768 || (process.platform !== 'win32' && (st.mode & 0o077))) throw invalid();
        const { row, mac } = JSON.parse(readFileSync(file,'utf8'));
        const now = Date.now();
        if (!ack(seal(row),mac) || row.until <= now) { remove(); return; }
        if (!Number.isSafeInteger(row.until) || row.until > now+24*HOUR ||
            !Number.isSafeInteger(row.verified) || row.verified < 1 || row.verified > now) throw invalid();
        const found = filterSubscription({ name:eventName, arguments:{from:row.from},
          delivery:{ mode:'webhook',url:row.url,secret:row.secret } },config);
        if (row.id !== found.id) throw invalid();
        if (row.previous !== undefined || row.rotateUntil !== undefined) {
          validateSecret(row.previous);
          if (!Number.isSafeInteger(row.rotateUntil) || row.rotateUntil <= row.verified ||
              row.rotateUntil > row.verified+rotating || row.previous === row.secret) throw invalid();
        }
        return { ...found, until:row.until, previous:row.previous, rotateUntil:row.rotateUntil, verified:row.verified };
      } catch { throw new Error('Cannot read private event settings. Check the file and its permissions.'); }
    },
    save(record) {
      if (!record) return remove();
      const { id, from, url, secret, previous, rotateUntil, until, verified } = record;
      const tmp = file + '.' + randomUUID();
      const row = {id,from,url,secret,previous,rotateUntil,until,verified};
      writeFileSync(tmp,JSON.stringify({row,mac:seal(row)}),{flag:'wx',mode:0o600});
      try { renameSync(tmp,file); } finally { if (existsSync(tmp)) unlinkSync(tmp); }
    }
  };
}

export function verifyCallback(challenge, result) {
  if (!(result?.status >= 200 && result.status < 300) || !ack(challenge,result.challenge)) throw failed('challenge_failed');
}

export function retryStatus(status) {
  if (status >= 200 && status < 300) return 'accepted';
  if (status === 410) return 'gone';
  return status === 408 || status === 429 || (status >= 500 && status < 600) ? 'retry' : 'failed';
}

// An interrupted listener never claims another receiver's outstanding question.
// Restart restores the subscription for new questions, not a lost in-flight turn.
export function eventReceiver(db, config, store) {
  const { me, community, callbackHost, principal } = config;
  let active, verifying, restoring = store.read(), renew = 0, pending = false, stopped = false, nextCheck = 0;
  const member = name => canSee(db,name,community) && !db.prepare('SELECT 1 FROM retired WHERE agent=?').get(name);
  const permitted = row => !stopped && row.until > Date.now() && member(me)
    && (row.peers === '*' || row.peers.some(member));
  function renewLease(entry, row) {
    keepLive(db,entry.who,entry.slot);
    // Never advertise delivery past the granted expiration, even if the
    // process is paused between heartbeats.
    db.prepare('UPDATE live_sessions SET expires=min(expires,?) WHERE id=?').run(row.until,entry.slot);
  }
  function attach(row) {
    if (!permitted(row)) throw expired();
    const who = { me,kind:'mcp-webhook',allPeers:true,binding:digest([principal,row.id,randomUUID()]) };
    const from = row.peers === '*' ? '*' : row.peers.filter(member);
    const slot = openLive(db,who,{from,community}).id;
    const entry = { row, who, slot, tickets:new Map(), cancel:new AbortController() };
    renewLease(entry,row);
    return entry;
  }
  function retire(remove) {
    const old = active;
    active = restoring = undefined;
    old?.cancel.abort();
    try { if (old) closeLive(db,old.who,old.slot); }
    finally { if (remove) store.save(null); }
  }
  function current() {
    if (!active) throw expired();
    if (!permitted(active.row)) { retire(true); throw expired(); }
    return active;
  }
  async function subscribe(input, caller) {
    // The provider chooses the callback URL. Operators can inspect just
    // its hostname first, without making a DNS lookup or sending anything.
    if (callbackHost === 'discover') {
      const url = input?.delivery?.url;
      const host = typeof url === 'string' && url.length <= 4096 ? URL.parse(url)?.hostname : undefined;
      filterSubscription(input,{...config,callbackHost:host});
      if (Date.now() >= nextCheck) {
        nextCheck = Date.now()+1000;
        console.error('agentmesh: requested callback host ' + host + '. Verify this name with your provider before enabling it.');
      }
      throw failed('invalid_url');
    }
    const row = filterSubscription(input,config);
    if (active && !permitted(active.row)) retire(true);
    if (verifying || restoring || (active && active.row.id !== row.id)) throw new McpError(-32002,'This inbox already has a subscription.');
    if (stopped || !member(me) || (row.peers !== '*' && !row.peers.every(member))) throw expired();
    const prior = active?.row;
    const gate = { id:row.id, controller:new AbortController() };
    const signal = caller ? AbortSignal.any([caller,gate.controller.signal]) : gate.controller.signal;
    verifying = gate;
    try {
      const now = Date.now();
      if (prior && prior.verified <= now && prior.verified > now-300_000 && ack(prior.secret,row.secret)) row.verified = prior.verified;
      else {
        if (now < nextCheck) throw failed('rate_limited');
        nextCheck = now + 1000;
        const challenge = randomBytes(32).toString('base64url');
        let result;
        try {
          result = await postEvent({ url:row.url,callbackHost,secrets:[row.secret],subscriptionId:row.id,
            id:randomUUID(),payload:{type:'verification',challenge},signal });
        } catch (e) {
          if (signal.aborted) throw expired();
          throw failed(e.reason === 'timeout' ? 'timeout' : 'challenge_failed');
        }
        verifyCallback(challenge,result);
        row.verified = Date.now();
      }
      if (stopped || signal.aborted || (active && prior !== active.row)) throw expired();
      if (active && !permitted(active.row)) retire(true);
      if (prior?.secret && prior.secret !== row.secret) {
        row.previous = prior.secret;
        row.rotateUntil = row.verified+rotating;
      } else if (prior?.rotateUntil > Date.now()) {
        row.previous = prior.previous;
        row.rotateUntil = prior.rotateUntil;
      }
      row.until = Date.now()+row.ttl;
      const entry = tx(db,() => {
        if (!permitted(row)) throw expired();
        let slot = active;
        if (slot) {
          try { renewLease(slot,row); }
          catch (e) {
            if (e.code !== 'not_found') throw e;
            closeLive(db,slot.who,slot.slot);
            slot = undefined;
          }
        }
        slot ??= attach(row);
        store.save(row);
        return slot;
      });
      if (active && entry !== active) active.cancel.abort();
      // The old lease may have lapsed while verification was in flight.
      // A successful refresh owns the slot and supersedes any pending restore.
      restoring = undefined;
      entry.row = row;
      active = entry;
      renew = Date.now()+5000;
      return { id:row.id,refreshBefore:new Date(row.until).toISOString(),cursor:null,truncated:false };
    } finally { verifying = undefined; }
  }
  function unsubscribe(input) {
    if (callbackHost === 'discover') return {};
    const { id } = filterSubscription(input,config,true);
    if (verifying?.id === id) verifying.controller.abort();
    if (active?.row.id === id || restoring?.id === id) retire(true);
    return {};
  }

  // The private event ID must come from this delivery. Knowing a public
  // message number and sharing the same MCP connection is insufficient.
  function ticket(eventId) {
    const {who,slot,tickets} = current();
    const grant = tickets.get(eventId);
    if (!grant || grant.until <= Date.now()) throw expired();
    return {who,slot,id:grant.id};
  }
  function request(eventId) {
    const {who,slot,id} = ticket(eventId);
    const {id:requestId,...mail} = readLive(db,who,slot,id);
    return { ...mail, requestId, id:eventId };
  }
  function reply(eventId, body) {
    const {who,slot,id} = ticket(eventId);
    return tx(db,() => {
      // A lost tool result may be retried. Only an identical answer for this
      // reservation, from the same authenticated subscription, is idempotent.
      const earlier = db.prepare('SELECT a.id,a.body,a.thread,a.community,q.sender FROM direct_asks d ' +
        'JOIN messages q ON q.id=d.request JOIN messages a ON a.re=q.id AND a.thread=q.thread AND a.community=q.community ' +
        'AND a.sender=q.recipient AND a.recipient=q.sender JOIN message_sessions b ON b.post=a.id ' +
        'WHERE d.live_id=? AND d.request=? AND b.binding=? AND a.sender=?').get(slot,id,who.binding,me);
      if (!earlier) return replyLive(db,who,slot,id,body);
      if (earlier.community !== community || !member(earlier.sender) || earlier.body !== body) throw expired();
      return {id:earlier.id,thread:earlier.thread,community:earlier.community};
    });
  }
  async function dispatch(entry, mail) {
    const {slot,who,cancel:{signal}} = entry;
    const id = mail.id, eventId = randomUUID();
    const payload = {eventId,name:eventName,timestamp:new Date(mail.at).toISOString(),data:{id:eventId},cursor:null};
    const picked = () => db.prepare('SELECT 1 FROM ingested_keys WHERE key=?').get('wake:'+me+':'+id);
    for (const pause of [0,1200,2500,5000]) {
      if (pause) await delay(pause,undefined,{signal});
      if (entry !== current() || picked()) return;
      const {until} = claimedMail(db,who,slot,id);
      entry.tickets.set(eventId,{id,until});
      const row = entry.row;
      const secrets = row.rotateUntil > Date.now() ? [row.secret,row.previous] : [row.secret];
      let outcome;
      try {
        const response = await postEvent({url:row.url,callbackHost,secrets,subscriptionId:row.id,id:eventId,payload,signal});
        outcome = retryStatus(response.status);
      } catch (e) { outcome = ['timeout','unreachable'].includes(e.reason) ? 'retry' : 'failed'; }
      if (signal.aborted || entry !== active || stopped) return;
      if (outcome === 'accepted') {
        recordWebhookAcceptance(db,who,slot,id);
        return;
      }
      if (outcome === 'gone') { retire(true); return; }
      if (outcome !== 'retry') break;
    }
    if (!picked()) failLive(db,who,slot,id);
  }
  function tick() {
    if (stopped || (!active && !restoring)) return;
    try {
      const now = Date.now();
      if (restoring) {
        if (verifying || now < renew) return;
        // A previous process may have left a 30 s lease. Wait for release
        // without stealing it or reactivating a canceled subscription.
        renew = now+2000;
        restoring = store.read();
        if (!restoring) return;
        if (!permitted(restoring)) return retire(true);
        try { active = tx(db,() => attach(restoring)); }
        catch (e) { if (e.code === 'conflict') return; throw e; }
        restoring = undefined;
      }
      const entry = current();
      if (now >= renew) {
        try { tx(db,() => renewLease(entry,entry.row)); }
        catch (e) {
          if (e.code !== 'not_found') throw e;
          retire(false);
          restoring = entry.row;
          return;
        }
        renew = now+5000;
        for (const [key,grant] of entry.tickets) if (grant.until <= now) entry.tickets.delete(key);
        if (entry.row.previous && entry.row.rotateUntil <= now) {
          store.save({...entry.row,previous:undefined,rotateUntil:undefined});
          delete entry.row.previous;
          delete entry.row.rotateUntil;
        }
      }
      if (pending) return;
      const next = claimLive(db,entry.who,entry.slot);
      if (next) {
        pending = true;
        dispatch(entry,next.mail).catch(() => {
          if (entry === active && !stopped) {
            try { failLive(db,entry.who,entry.slot,next.mail.id); }
            catch { console.error('agentmesh: could not close an event reservation'); }
          }
        }).finally(() => { pending = false; });
      }
    } catch {
      // A transient SQLite lock must not close another peer's pending turn.
      console.error('agentmesh: event listener update failed. Retrying.');
    }
  }
  if (restoring) tick();
  const timer = setInterval(tick,750);
  timer.unref();
  return {
    subscribe, unsubscribe, request, reply,
    stop() {
      stopped = true;
      clearInterval(timer);
      verifying?.controller.abort();
      retire(false);
    }
  };
}
