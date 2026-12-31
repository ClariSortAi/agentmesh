// Repairs what a crash leaves behind: tasks whose process died, processes whose task was canceled, stale locks and old keys.
import { hostname } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { MeshError, tx } from './db.mjs';
import { expireLive } from './live.mjs';
import { isAlive, killTree, processStamp } from './process.mjs';
import { SYSTEM } from './scopes.mjs';
import { KEY_TTL_MS, addEvent, announce, isHeld, reap, transition, unlock } from './tasks.mjs';

export const HEARTBEAT_MS = 60_000;

const stampOf = (db, id) => { const row = db.prepare("SELECT payload_json FROM task_events WHERE task_id = ? AND kind = 'started' ORDER BY id DESC LIMIT 1").get(id); return row ? JSON.parse(row.payload_json).stamp : null; };

function settleOrphan(db, task, why) {
  try {
    tx(db, () => {
      unlock(db, task.id);
      const retry = task.action_tier === 0 && !db.prepare("SELECT 1 FROM task_events WHERE task_id = ? AND kind = 'retried'").get(task.id);
      addEvent(db, task.id, retry ? 'retried' : 'failed', SYSTEM, { summary: why });
      if (!retry) announce(db, task, { sender: SYSTEM, body: `${task.target} did not finish this task: ${why}.${task.action_tier ? ' It may have left partial changes, so it was not retried.' : ''}` });
      transition(db, task, retry ? 'submitted' : 'failed', { worker_pid: null, lease_until: null });
    });
    return true;
  } catch (error) {
    if (!(error instanceof MeshError && error.code === 'conflict')) throw error;
    console.error(`agentmesh: task ${task.id} finished while it was being checked; left alone`);
    return false;
  }
}

/** One pass. Safe to run in several processes at once: every change is refused if the task moved on in the meantime. */
export async function reconcile(db, { host = hostname(), graceMs = 2000, processes = { isAlive, killTree, processStamp } } = {}) {
  expireLive(db);
  const done = { expired: 0, orphaned: 0, killed: 0 };
  const now = Date.now();

  // Kills only a process that is provably the one we started: ids are reused, and an unrelated program must not be stopped.
  const stop = async (task, pid) => {
    if (!processes.isAlive(pid)) return true;
    const recorded = stampOf(db, task.id), current = await processes.processStamp(pid);
    if (!recorded || !current) {
      if (!processes.isAlive(pid)) return true;
      console.error(`agentmesh: process ${pid} from task ${task.id} cannot be identified, so it was not stopped`);
      return false;
    }
    if (current !== recorded) return true; // Same number, different program: ours is gone.
    const stopped = await processes.killTree(pid);
    if (stopped) done.killed++; else console.error(`agentmesh: process ${pid} from task ${task.id} did not stop; trying again next pass`);
    return stopped;
  };

  for (const task of db.prepare("SELECT * FROM tasks WHERE state = 'submitted' AND ttl_until <= ?").all(now)) {
    try {
      tx(db, () => {
        transition(db, task, 'failed');
        addEvent(db, task.id, 'failed', SYSTEM, { summary: 'expired' });
        announce(db, task, { sender: SYSTEM, body: `No worker for ${task.target} picked this up in time.` });
      });
      done.expired++;
    } catch (error) { if (!(error instanceof MeshError)) throw error; console.error(`agentmesh: task ${task.id} was picked up just before it expired`); }
  }

  const working = db.prepare("SELECT * FROM tasks WHERE state = 'working'").all();
  const dead = working.filter(t => t.lease_until > now && t.worker_host === host && t.worker_pid && !processes.isAlive(t.worker_pid));
  if (dead.length) await sleep(graceMs); // A process that just ended normally needs a moment to have its result recorded.
  for (const task of dead) if (settleOrphan(db, task, 'its process ended without reporting a result')) done.orphaned++;
  const expired = working.filter(t => t.lease_until <= now);
  if (expired.length && !dead.length) await sleep(graceMs); // After the computer sleeps every lease looks expired, so let live workers renew first.
  for (const task of expired) {
    if (!isHeld(db, task) || db.prepare('SELECT lease_until FROM tasks WHERE id = ?').get(task.id).lease_until > Date.now()) continue;
    // Only the machine that ran it can stop it. A worker elsewhere stops itself when renewLease returns false.
    if (task.worker_host === host && task.worker_pid && !await stop(task, task.worker_pid)) continue;
    if (settleOrphan(db, task, 'its worker stopped responding')) done.orphaned++;
  }

  for (const task of db.prepare("SELECT * FROM tasks WHERE state = 'canceled' AND worker_host = ? AND worker_pid IS NOT NULL").all(host)) if (await stop(task, task.worker_pid)) reap(db, task.id);
  // Locks left by a task that is over: on this machine once no process remains, elsewhere once the lease has run out.
  db.prepare(`DELETE FROM workspace_locks WHERE lease_until <= :now AND task_id IN (SELECT id FROM tasks WHERE state != 'working' AND (worker_pid IS NULL OR worker_host != :host))`).run({ now: Date.now(), host });
  db.prepare(`DELETE FROM ingested_keys WHERE at <= ? AND NOT (
      source='preset' AND EXISTS (SELECT 1 FROM tasks t WHERE t.id=ingested_keys.task_id
        AND (t.state IN ('submitted','working','input_required') OR t.updated_at>?)))`).run(now - KEY_TTL_MS, now - KEY_TTL_MS);
  db.prepare(`UPDATE agent_cards SET health = 'offline' WHERE last_heartbeat <= ? AND health IS NOT 'offline' AND COALESCE(json_extract(meta_json, '$.expected_by'), '') <= ?`).run(now - HEARTBEAT_MS, new Date(now).toISOString()); // Unless a sensor still reports on it.
  return done;
}

/** Runs once now and then every minute. Returns a function that stops it. */
export function startReconciler(db, { intervalMs = 60_000, ...options } = {}) {
  let busy = false;
  const pass = async () => {
    if (busy) return;
    busy = true;
    try { await reconcile(db, options); } catch (error) { console.error('agentmesh: reconcile failed; retrying next pass:', error); } finally { busy = false; }
  };
  void pass();
  const timer = setInterval(pass, intervalMs);
  return () => clearInterval(timer);
}
