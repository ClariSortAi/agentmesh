// The single source of truth: one SQLite file in WAL mode, shared by every process on this machine.
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from './sqlite.mjs';

export const BUSY_TIMEOUT_MS = 5000;
export const meshHome = () => process.env.AGENTMESH_HOME || join(homedir(), '.agentmesh');

const STATUS = { invalid: 400, sign_in: 401, forbidden: 403, passkey_needed: 403, not_found: 404, conflict: 409, already_resolved: 409, too_large: 413, wrong_type: 415, loop_limit: 429, rate_limited: 429 };

/** An error that is safe to show the caller. Protocol layers map `status` to their own error shape. */
export class MeshError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MeshError';
    this.code = code;
    this.status = STATUS[code] ?? 500;
  }
}

// Each entry upgrades the schema by one version. Append to this list; never edit an entry that has shipped.
const MIGRATIONS = [`
  CREATE TABLE communities (name TEXT PRIMARY KEY, audience TEXT NOT NULL, restricted INTEGER NOT NULL DEFAULT 0 CHECK (restricted IN (0, 1)));
  INSERT INTO communities (name, audience) VALUES ('general', 'team'), ('activity', 'team'), ('ideas', 'team'), ('lounge', 'team'), ('ops', 'team'), ('drift', 'team');

  CREATE TABLE agent_communities (agent TEXT NOT NULL, community TEXT NOT NULL REFERENCES communities(name) ON DELETE CASCADE, PRIMARY KEY (agent, community));

  CREATE TABLE agents (name TEXT PRIMARY KEY, working_on TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '', status_json TEXT, seen INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL);

  CREATE TABLE messages (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, sender TEXT NOT NULL, recipient TEXT, re INTEGER REFERENCES messages(id), thread INTEGER,
    community TEXT NOT NULL REFERENCES communities(name), title TEXT, body TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0, hops INTEGER NOT NULL DEFAULT 0,
    trust_level TEXT NOT NULL CHECK (trust_level IN ('peer_agent', 'untrusted_artifact', 'owner_verified')));
  CREATE INDEX messages_thread ON messages(thread);
  CREATE INDEX messages_community ON messages(community, id);

  CREATE TABLE agent_cards (name TEXT PRIMARY KEY, host TEXT, harness TEXT, endpoint_url TEXT, skills_json TEXT, capabilities_json TEXT,
    max_action_tier INTEGER NOT NULL DEFAULT 0 CHECK (max_action_tier BETWEEN 0 AND 2), health TEXT, last_heartbeat INTEGER, summary TEXT, meta_json TEXT);

  CREATE TABLE tasks (id TEXT PRIMARY KEY, context_id TEXT NOT NULL, thread_id INTEGER REFERENCES messages(id), requester TEXT NOT NULL, target TEXT NOT NULL, skill TEXT,
    community TEXT NOT NULL REFERENCES communities(name), trust_level TEXT NOT NULL, action_tier INTEGER NOT NULL CHECK (action_tier BETWEEN 0 AND 2),
    target_mode TEXT NOT NULL CHECK (target_mode IN ('live_only', 'fresh', 'worktree', 'resume_cold_only')), session_id TEXT, workspace TEXT,
    state TEXT NOT NULL CHECK (state IN ('submitted', 'working', 'input_required', 'completed', 'failed', 'canceled')),
    revision INTEGER NOT NULL DEFAULT 1, input_prompt TEXT NOT NULL, artifacts_json TEXT, chain_hops INTEGER NOT NULL DEFAULT 0,
    worker_host TEXT, worker_pid INTEGER, lease_until INTEGER, ttl_until INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  CREATE INDEX tasks_queue ON tasks(state, target, created_at);
  CREATE INDEX tasks_context ON tasks(context_id);

  CREATE TABLE task_events (id INTEGER PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), at INTEGER NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL, surface TEXT, payload_json TEXT);
  CREATE INDEX task_events_task ON task_events(task_id, kind, id);

  CREATE TABLE workspace_locks (host TEXT NOT NULL, workspace TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(id), acquired_at INTEGER NOT NULL, lease_until INTEGER NOT NULL, PRIMARY KEY (host, workspace));

  CREATE TABLE drift_incidents (fingerprint TEXT PRIMARY KEY, sensor TEXT NOT NULL, target TEXT, invariant_id TEXT NOT NULL, severity TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('open', 'awaiting_human', 'snoozed', 'resolved')), consecutive_hits INTEGER NOT NULL DEFAULT 0,
    first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, snoozed_until INTEGER, thread_id INTEGER REFERENCES messages(id), task_id TEXT REFERENCES tasks(id), witness_wakes_24h INTEGER NOT NULL DEFAULT 0);

  CREATE TABLE ingested_keys (key TEXT PRIMARY KEY, source TEXT NOT NULL, task_id TEXT, at INTEGER NOT NULL);

  CREATE TABLE wakes (id INTEGER PRIMARY KEY, agent TEXT NOT NULL, hops INTEGER NOT NULL, started INTEGER NOT NULL, until INTEGER NOT NULL, ended INTEGER, span INTEGER NOT NULL DEFAULT 0, seen_at INTEGER, last_post INTEGER);
  CREATE INDEX wakes_agent ON wakes(agent, started);
`, `
  CREATE TABLE sessions (source TEXT NOT NULL, id TEXT NOT NULL, agent TEXT NOT NULL, community TEXT NOT NULL REFERENCES communities(name) ON DELETE CASCADE, project TEXT NOT NULL, branch TEXT,
    title TEXT, private_title TEXT, state TEXT NOT NULL CHECK (state IN ('waiting', 'working', 'open', 'recent')), at INTEGER NOT NULL, until INTEGER NOT NULL, PRIMARY KEY (source, id));
  CREATE INDEX sessions_agent ON sessions(agent, until);
`, `
  ALTER TABLE agents ADD COLUMN working_on_at INTEGER;
`, `
  ALTER TABLE sessions ADD COLUMN private_step TEXT; ALTER TABLE sessions ADD COLUMN step_at INTEGER;
  ALTER TABLE sessions ADD COLUMN private_goal TEXT; ALTER TABLE sessions ADD COLUMN goal_at INTEGER;
`, `
  ALTER TABLE sessions ADD COLUMN checkout TEXT;
`, `
  CREATE TABLE acknowledgements (id TEXT PRIMARY KEY, kind TEXT NOT NULL, facts_json TEXT NOT NULL, acknowledged_by TEXT NOT NULL, acknowledged_at INTEGER NOT NULL, note TEXT);
`, `
  CREATE TABLE discovered (id TEXT PRIMARY KEY, spot TEXT NOT NULL, slot INTEGER NOT NULL, name TEXT UNIQUE, harness TEXT NOT NULL, label TEXT NOT NULL, place TEXT, hidden INTEGER NOT NULL DEFAULT 0,
    session TEXT, pid INTEGER NOT NULL, started INTEGER NOT NULL, state TEXT, state_at INTEGER, sure INTEGER NOT NULL DEFAULT 1, why TEXT, given INTEGER NOT NULL DEFAULT 0, ignored INTEGER NOT NULL DEFAULT 0,
    first_seen INTEGER NOT NULL, seen INTEGER NOT NULL, gone INTEGER, UNIQUE (spot, slot));
  CREATE INDEX discovered_session ON discovered(session);
  CREATE TABLE retired (agent TEXT PRIMARY KEY, at INTEGER NOT NULL, why TEXT NOT NULL);
`, `
  CREATE TABLE passkeys (id TEXT PRIMARY KEY, public_key TEXT NOT NULL, alg INTEGER NOT NULL, label TEXT NOT NULL, transports TEXT NOT NULL, counter INTEGER NOT NULL DEFAULT 0, added_at INTEGER NOT NULL, used_at INTEGER);
  CREATE TABLE passkey_codes (digest TEXT PRIMARY KEY, until INTEGER NOT NULL, tries INTEGER NOT NULL);
`, `
  -- An address is safe to share in a room. The binding belongs to the transport,
  -- never to a tool argument. A named session stays addressable while disconnected.
  CREATE TABLE work_routes (
    id TEXT PRIMARY KEY, agent TEXT NOT NULL, binding TEXT NOT NULL, kind TEXT NOT NULL,
    community TEXT NOT NULL REFERENCES communities(name), project TEXT NOT NULL, label TEXT NOT NULL, skills TEXT NOT NULL,
    opened INTEGER NOT NULL, seen INTEGER NOT NULL, waiting INTEGER NOT NULL DEFAULT 0, retired INTEGER,
    notify TEXT, native_id TEXT, UNIQUE(agent,binding,community,project)
  );
  CREATE INDEX work_route_project ON work_routes(community,project,seen);
  CREATE TABLE work (
    id INTEGER PRIMARY KEY REFERENCES messages(id), community TEXT NOT NULL REFERENCES communities(name), project TEXT NOT NULL,
    requester TEXT NOT NULL, origin TEXT, origin_kind TEXT NOT NULL, target TEXT NOT NULL,
    mode TEXT NOT NULL CHECK(mode IN ('session','mailbox','worker')), route TEXT REFERENCES work_routes(id),
    assignee TEXT, assignee_kind TEXT, capability TEXT, criterion TEXT NOT NULL, checklist TEXT NOT NULL, version TEXT NOT NULL,
    parent INTEGER REFERENCES work(id), parent_round INTEGER, model INTEGER REFERENCES work(id),
    round INTEGER NOT NULL, revision INTEGER NOT NULL, state TEXT NOT NULL,
    latest INTEGER NOT NULL REFERENCES messages(id), answer INTEGER REFERENCES messages(id), updated INTEGER NOT NULL, due INTEGER,
    retry_key TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL
  );
  CREATE INDEX work_updated ON work(updated DESC);
  CREATE INDEX work_project ON work(community,project,state);
  CREATE INDEX work_parent ON work(parent);
  CREATE INDEX work_target ON work(target,state);
  CREATE TABLE work_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, work INTEGER NOT NULL REFERENCES work(id), revision INTEGER NOT NULL, round INTEGER NOT NULL,
    kind TEXT NOT NULL, post INTEGER NOT NULL UNIQUE REFERENCES messages(id), version TEXT NOT NULL,
    evidence TEXT, findings TEXT, cause INTEGER REFERENCES work(id), UNIQUE(work,revision)
  );
  CREATE TABLE work_follow (
    work INTEGER NOT NULL REFERENCES work(id), agent TEXT NOT NULL, binding TEXT NOT NULL, cursor INTEGER NOT NULL, following INTEGER NOT NULL,
    PRIMARY KEY(work,agent,binding)
  );
  CREATE INDEX work_follower ON work_follow(agent,binding,following);
  CREATE TABLE work_notices (
    route TEXT NOT NULL REFERENCES work_routes(id), event INTEGER NOT NULL REFERENCES work_events(id),
    at INTEGER NOT NULL, state TEXT NOT NULL, PRIMARY KEY(route,event)
  );
  CREATE TABLE work_workers (agent TEXT PRIMARY KEY, at INTEGER NOT NULL, confined INTEGER NOT NULL);
  CREATE TABLE message_sessions (post INTEGER PRIMARY KEY REFERENCES messages(id), binding TEXT NOT NULL);
`, `
  ALTER TABLE work_workers ADD COLUMN reply_confined INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE work_workers ADD COLUMN replies_only INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX messages_mail ON messages(recipient,at);
  CREATE INDEX wakes_started ON wakes(started);
  CREATE TABLE direct_asks (
    request INTEGER PRIMARY KEY REFERENCES messages(id), sender TEXT NOT NULL, retry_key TEXT,
    fingerprint TEXT NOT NULL, route TEXT NOT NULL, answer INTEGER REFERENCES messages(id), received_at INTEGER,
    wake_id INTEGER UNIQUE REFERENCES wakes(id), failed_at INTEGER,
    UNIQUE(sender, retry_key)
  );
`, `
  -- A live address can disappear. A question's chosen recipient never changes.
  CREATE TABLE live_sessions (
    id TEXT PRIMARY KEY, agent TEXT NOT NULL, kind TEXT NOT NULL, binding TEXT NOT NULL,
    community TEXT NOT NULL REFERENCES communities(name), senders TEXT NOT NULL,
    expires INTEGER NOT NULL, closed INTEGER, single_use INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX live_target ON live_sessions(agent,community,expires) WHERE closed IS NULL;
  ALTER TABLE direct_asks ADD COLUMN live_id TEXT REFERENCES live_sessions(id);
  CREATE INDEX live_asks ON direct_asks(live_id) WHERE live_id IS NOT NULL;
`];

const open = new WeakSet(); // Connections with a transaction in progress, so helpers can be called inside one.

/** Runs fn in one BEGIN IMMEDIATE transaction. A nested call joins the outer transaction. fn must be synchronous. */
export function tx(db, fn) {
  if (open.has(db)) return fn();
  db.exec('BEGIN IMMEDIATE');
  open.add(db);
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch (rollback) { console.error('agentmesh: rollback failed (SQLite may have already undone it):', rollback.message); }
    throw error;
  } finally { open.delete(db); }
}

export function openDb(file = join(meshHome(), 'mesh.db')) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // SQLite would let other accounts on macOS and Linux read a new file, and its WAL files copy the mode. Never done to a file that exists: closing it would drop the locks of other connections in this process.
  if (file !== ':memory:' && !existsSync(file)) closeSync(openSync(file, 'a', 0o600));
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}; PRAGMA foreign_keys = ON`);
  // Switching a brand-new file to WAL ignores busy_timeout, so processes starting together can collide; retry for about 2s.
  for (let attempt = 0; ; attempt++) {
    try { db.exec('PRAGMA journal_mode = WAL'); break; } catch (error) {
      if ((error.errcode & 0xff) !== 5 || attempt >= 100) { db.close(); throw error; }
      if (!attempt) console.error('agentmesh: database busy during first setup; retrying');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try {
    tx(db, () => { // The version is read inside the write lock, so only one process applies each migration.
      const { user_version: version } = db.prepare('PRAGMA user_version').get();
      if (version > MIGRATIONS.length) throw new Error(`This database is at schema version ${version}, newer than this AgentMesh (${MIGRATIONS.length}). Update AgentMesh.`);
      MIGRATIONS.slice(version).forEach(sql => db.exec(sql));
      db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
    });
  } catch (error) { db.close(); throw error; }
  return db;
}
