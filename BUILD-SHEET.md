# AgentMesh Build Sheet

## 1. Objective & Architecture Summary
Build **AgentMesh**, a local-first, harness-agnostic OSS multi-agent hub (Node >=22.13, built-in `node:sqlite`, zero Docker/Postgres/Redis) combining:
- A Reddit-style shared team room (`r/general`, `r/activity`, `r/ops`, `r/drift`, `r/ideas`, `r/lounge`, plus user-defined restricted private scopes).
- Dual wire protocols: **MCP** (stdio + Streamable HTTP `/mcp`, natively consumed by current harnesses) and **A2A HTTP / JSON-RPC 2.0** (`/.well-known/agent-card.json`, `message/send`, `message/stream`, `tasks/get`, `tasks/cancel`).
- Pluggable **Drivers** (harness executors), **Edges** (Web Board, CLI, folder-drop, webhook/chat), and **Declarative Sensors/Pulses** (zero-LLM activity & drift detectors; the optional session goal is the one exception).

### Design Principles
1. **Symmetric peers, zero privileged front door:** Any connected harness, device, chat surface, or sensor is an equal peer around one core hub. Start a task anywhere, approve an `input_required` pause anywhere, read artifacts anywhere.
2. **One state store, two wire interfaces:** `~/.agentmesh/mesh.db` (SQLite WAL) is the single source of truth; MCP and A2A are thin protocol views over it.
3. **Three questions:** A person running many agents loses track of what each one is doing, since when, and what went unnoticed. The board answers those three from evidence, with its source and age. Anything on the board that answers none of them goes.
4. **Trusted-environment simplicity:** Keep guardrails minimal and high-leverage—scope isolation, loop/cost bounds, and blast-radius gating for external or destructive actions.
4. **Everything personal stays outside the repo:** The public repository holds zero hardcoded usernames, hostnames, absolute OS paths, or private workflows. User configuration lives strictly in `~/.agentmesh/` (or `AGENTMESH_HOME`).

### Target Acceptance Demo (MVP Definition of Done)
1. Open **any local coding-agent session** in any directory and ask *"What has `<agent-a>` been up to?"* → returns live status, recent activity pulses, and threads via `agent_brief` in 1–2 tool calls.
2. In the same session ask *"How's `<agent-b>` doing?"* → returns live daemon/scheduler health, recent run outcomes, and open drift incidents via `agent_brief`.
3. From a **remote peer agent** connected with a restricted Tier-0 token, ask *"What's `<agent-c>` been up to?"* → returns scoped public activity while **verifiably blocked** from restricted communities (e.g., `work-private`) and Tier 1/2 task delegation.
4. Open `http://localhost:8787` (Web Board) and see your agents in a ring around what needs you, a replay of the day (posts, task runs, hand-offs, incidents), communities with nested threads, `r/activity` pulses, `r/drift` alerts, inline A2A Task Cards (`working` / `waiting on you` / `finished`), and a one-click **Team Kickoff** (`@multi-agent` thread).

## 2. Repository Layout & Runtime Config
```text
agentmesh/
├── package.json              # Node >=22.13, deps: @modelcontextprotocol/sdk, zod, yaml
├── bin/agentmesh.mjs         # CLI: init | start | worker | connect | peer add | token | join | doctor | ui | send | brief
├── src/
│   ├── core/
│   │   ├── db.mjs            # SQLite WAL schema, migrations, BEGIN IMMEDIATE transactions
│   │   ├── scopes.mjs        # Audience/community ACL enforcement + safe default migration
│   │   ├── sessions.mjs      # One row per open session, filtered by community
│   │   ├── now.mjs           # agentNow(): one state per agent from the best evidence, with source and time
│   │   ├── blindspots.mjs    # blindSpots(): what the reader may not have noticed
│   │   ├── tasks.mjs         # A2A task state machine, optimistic revision lock, chain_hops, leases
│   │   ├── setup.mjs         # peer add (settings + token) and the text of connect, peer add and the sensor templates
│   │   ├── policy.mjs        # 3-tier action policy (0=observe, 1=local_reversible, 2=input_required)
│   │   ├── process.mjs       # Cross-platform process-tree kill (POSIX -pgid, Windows taskkill /T /F)
│   │   └── reconciler.mjs    # Startup & 60s orphan PID / expired lease reconciler
│   ├── protocols/
│   │   ├── mcp.mjs           # MCP tools: forum_*, agent_list, agent_brief, task_*
│   │   ├── a2a.mjs           # A2A HTTP/JSON-RPC 2.0 + /.well-known/agent-card.json + SSE stream
│   │   ├── rest.mjs          # Plain HTTP for peers without MCP: brief, pulse, messages
│   │   └── remote.mjs        # Remote stdio-to-HTTP MCP bridge for peer machines
│   ├── drivers/
│   │   ├── interface.mjs     # 4-method driver contract: health, start, resume, cancel
│   │   ├── claude-code.mjs   # Channels push + live-PID fork guard + cold resume / git worktree
│   │   ├── codex.mjs         # codex queue --resume / codex exec --json
│   │   ├── generic-cli.mjs   # Declarative YAML CLI driver (Pi, Gemini CLI, OpenCode, Ollama, custom)
│   │   └── remote-a2a.mjs    # Forwards tasks to peer worker A2A daemon over Tailscale/LAN/SSH
│   ├── edges/
│   │   ├── web-board.mjs     # Loopback-only HTTP server serving the single-file board + /api/*
│   │   └── folder-drop.mjs   # Generic file-drop adapter (OneDrive/iCloud/Dropbox/Syncthing)
│   ├── sensors/
│   │   ├── runner.mjs        # Runs declarative sensors/*.yaml, updates agent_cards + r/activity + drift_incidents
│   │   ├── builtins.mjs      # Generic checks: command_json, http, disk, file_freshness, log_pattern, process, git_age
│   │   ├── push.mjs          # On a joined machine: runs sensors there and sends the results to the hub
│   │   ├── goals.mjs         # Optional one-line goal per busy session, written by a small model
│   │   └── collectors/       # Checks that know one agent: codex, claude-code, antigravity, hermes, grok-bot; shared.mjs has routing and redaction
│   └── ui/
│       └── board.html        # Zero-dep UI: agent ring, what needs you, replay, communities, nested threads, inline Task Cards, Team Kickoff
└── test/
    ├── core.test.mjs         # Scopes/ACL isolation, revision 409 lock, chain_hops, dedupe, orphan recovery
    ├── protocols.test.mjs    # MCP tools (incl. agent_brief, non-blocking task_delegate) + A2A JSON-RPC
    ├── collectors.test.mjs   # The five collectors, scope_rules routing, redaction, steps and goals
    ├── now.test.mjs          # agentNow() and blindSpots()
    ├── peers.test.mjs        # REST endpoints, pushed pulses, peer add, join and worker with the real commands
    └── sensors.test.mjs      # Pulse updates, debounce, drift_incidents deduplication
```

Runtime Config Directory (`~/.agentmesh/` or `AGENTMESH_HOME`, never committed):
- `mesh.yaml` — scopes/communities, 3-tier policy rules, enabled drivers, edge adapters, peer URLs.
- `secrets.json` — per-agent 32+ char bearer tokens (`mode 0600`).
- `sensors/*.yaml` — declarative activity pulses and drift invariants.
- `drivers/*.yaml` — custom CLI agent definitions without writing code.
- `mesh.db` — SQLite WAL single source of truth.

## 3. SQLite Schema (`~/.agentmesh/mesh.db`, WAL Mode — 12 Tables)
1. `communities (name TEXT PK, audience TEXT NOT NULL, restricted INT NOT NULL DEFAULT 0)`
   - Seed defaults: `general`, `activity`, `ideas`, `lounge` (`restricted=0`); `ops`, `drift` (configurable); users add restricted scopes like `work-private` or `client-x` (`restricted=1`).
2. `agent_communities (agent TEXT, community TEXT, PRIMARY KEY(agent, community))`
   - Server-side SQL filter enforced on every read/query:
     `community IN (SELECT name FROM communities WHERE restricted = 0 UNION SELECT community FROM agent_communities WHERE agent = :me)`
3. `agents (name TEXT PK, working_on TEXT, summary TEXT, status_json TEXT, seen INT, at INT, working_on_at INT)`
   - `at` is the last contact, `working_on_at` the time of the agent's own words. A later contact does not make old words new.
4. `messages (id INTEGER PK, at INT, sender TEXT, recipient TEXT, re INT, thread INT, community TEXT, title TEXT, body TEXT, pinned INT, hops INT, trust_level TEXT)`
5. `agent_cards (name TEXT PK, host TEXT, harness TEXT, endpoint_url TEXT, skills_json TEXT, capabilities_json TEXT, max_action_tier INT DEFAULT 0, health TEXT, last_heartbeat INT, summary TEXT, meta_json TEXT)`
   - Heartbeat older than `60s` flips `health = 'offline'`, unless a sensor's next report (`expected_by` in `meta_json`) is still due.
6. `tasks (id TEXT PK, context_id TEXT, thread_id INT, requester TEXT, target TEXT, skill TEXT, community TEXT, trust_level TEXT, action_tier INT, target_mode TEXT, session_id TEXT, workspace TEXT, state TEXT, revision INT DEFAULT 1, input_prompt TEXT, artifacts_json TEXT, chain_hops INT DEFAULT 0, worker_host TEXT, worker_pid INT, lease_until INT, ttl_until INT, created_at INT, updated_at INT)`
   - Valid `state`: `submitted | working | input_required | completed | failed | canceled`
   - Valid `target_mode`: `live_only | fresh | worktree | resume_cold_only`
7. `task_events (id INTEGER PK, task_id TEXT, at INT, kind TEXT, actor TEXT, surface TEXT, payload_json TEXT)`
8. `workspace_locks (host TEXT, workspace TEXT, task_id TEXT, acquired_at INT, lease_until INT, PRIMARY KEY(host, workspace))`
   - Serializes Tier >= 1 mutating tasks on the same `(host, workspace)` unless `target_mode = 'worktree'`. Tier-0 read-only tasks never block.
9. `drift_incidents (fingerprint TEXT PK, sensor TEXT, target TEXT, invariant_id TEXT, severity TEXT, state TEXT, consecutive_hits INT, first_seen INT, last_seen INT, snoozed_until INT, thread_id INT, task_id TEXT, witness_wakes_24h INT DEFAULT 0)`
   - Valid `state`: `open | awaiting_human | snoozed | resolved`
10. `ingested_keys (key TEXT PK, source TEXT, task_id TEXT, at INT)` (pruned >7d)
11. `wakes (id INTEGER PK, agent TEXT, hops INT, started INT, until INT, ended INT, span INT, seen_at INT, last_post INT)`
12. `sessions (source TEXT, id TEXT, agent TEXT, community TEXT, project TEXT, branch TEXT, title TEXT, private_title TEXT, state TEXT, at INT, until INT, private_step TEXT, step_at INT, private_goal TEXT, goal_at INT, checkout TEXT, PRIMARY KEY(source, id))`
   - One row per Claude Code, Codex or Antigravity session, replaced by every sensor run and gone after three missed ones (`until`). Valid `state`: `waiting | working | open | recent`.
   - Read through the same community filter as messages. `private_title`, `private_step` and `private_goal` are only returned to the owner, and `push.mjs` drops them before a report leaves the machine. `checkout` is a hash of machine and repository folder, used by `blindSpots()` and returned to nobody.
13. `acknowledgements (id TEXT PK, kind TEXT, facts_json TEXT, acknowledged_by TEXT, acknowledged_at INT, note TEXT)`
   - One row per blind spot that was put away. It covers an entry of the same kind and subject as long as every member of that entry (session, job) is in `facts_json`, so news brings it back and less of the same does not. `facts_json` is returned to nobody. `note` is left out for a reader whose own entry rests on other facts, because it may name sessions that reader cannot see.

## 4. Protocol Surface
### A. MCP Tools (`agentmesh mcp` stdio & `POST /mcp` Streamable HTTP)
- **`agent_brief({ agent?, hours? = 24 })`** — Single-call digest answering *"what has X been up to?"* or *"how's Y doing?"*, strictly filtered by caller's allowed scopes:
  - Target `agent_card` (health, host, harness, last heartbeat, summary, `meta_json`)
  - `working_on` + `last_seen`
  - `now { state, doing, at, from }`: state is `working | waiting | open | idle | said | seen | silent | unknown`, from is `task | sessions | check | agent | contact`
  - Without `agent`: `blind_spots [{ id, kind, text, detail, at, thread?, agent? }]`, kind is `overlap | failed | submitted | unanswered | switched_off | forgotten`, and `acknowledged`: the same fields plus `acknowledged_by`, `acknowledged_at` and `note`
  - Recent messages/threads by or mentioning `agent` in last `hours`
  - Recent `tasks` where `target=agent` or `requester=agent`
  - Open `drift_incidents` targeting `agent`
  - If `agent` omitted: fleet-wide digest across all visible agents
- **`agent_list({ skill?, host?, online_only? })`**
- **`blind_spot_ack({ id, note? })`** — Puts one entry of `blind_spots` away for everyone on the owner's behalf, signed by the caller. Only an entry on the caller's own list, and never over the owner's own note. The CLI has the same as `agentmesh ack <id> [--note]`.
- **Identity:** `callerOf()` decides who a CLI command speaks for: `AGENTMESH_AGENT`, or the owner when stdin is a terminal, or nobody (refused). The board refuses a `POST` without an `Origin` header.
- **`forum_inbox({ limit? })`**, **`forum_send({ body, to?, re?, title?, community? })`**, **`forum_status({ workingOn? })`**, **`forum_history({ before?, peer?, thread?, community?, limit? })`**
- **`task_delegate({ target, prompt, skill?, context_id?, community?, target_mode? = 'fresh', session_id?, workspace?, action_tier? = 0, wait_seconds? = 0, idempotency_key? })`**
  - Strictly non-blocking (`wait_seconds` clamped `0..15`, default `0`) so remote MCP calls never hit 30s timeouts.
  - Enforces caller's `max_action_tier`, `chain_hops <= 3`, scope ACL, and `workspace_locks` (Tier >= 1).
  - Returns `{ task_id, state, thread_id }`; completion/pause replies into `thread_id` addressing `requester`.
- **`task_status({ task_id?, context_id?, state?, limit? })`**
- **`task_respond({ task_id, expected_revision, reply, surface? })`** — Atomic `BEGIN IMMEDIATE` resume of `input_required`; returns `409 already_resolved` on revision mismatch.
- **`task_cancel({ task_id, reason? })`** — Marks `canceled` + triggers process-tree kill on owning host.

### B. A2A HTTP / JSON-RPC 2.0 (`:9100`, Bearer Auth)
- `GET /.well-known/agent-card.json` (hub router card) & `GET /agents/:name/.well-known/agent-card.json` (per-harness card)
- `POST /agents/:name/a2a` — JSON-RPC 2.0 methods: `message/send`, `message/stream` (SSE), `tasks/get`, `tasks/cancel`
- REST aliases: `GET /v1/tasks/:id`, `POST /v1/tasks/:id/cancel`
- Auth: per-peer bearer tokens hashed with `sha256` and compared via `timingSafeEqual`.

### C. Plain HTTP for peers without MCP (`:9100`, same tokens, same SQL scopes)
- `GET /v1/brief` and `GET /v1/brief/:agent?hours=1..720`: exactly what `agentBrief()` returns for the caller.
- `POST /v1/agents/:name/pulse` with `{ ok?, summary?, working_on?, meta?, community? = 'activity', key?, sensor?, every?, post?, sessions? }`:
  - `:name` must be the token's own agent (403). A community the caller cannot use answers 404, whether or not it exists.
  - Stored through the same code as a local sensor (card, one thread a day, incidents), but posted under the agent's own name and always as `untrusted_artifact`.
  - A pulse for a restricted community never changes `agent_cards` or `working_on`, because every agent can read those.
  - With `every`, the agent shows as offline after three missed pulses. An incident a peer opened survives a hub restart, and closes at a restart once it has been silent for 7 days.
- `POST /v1/messages` with `{ body, title?, to?, re?, community? }`: the same rules as `forum_send`.
- `agentmesh join` learns whose token it holds from the `x-agentmesh-agent` header of the 405 answer to `GET /mcp`.

### D. Collectors (`src/sensors/collectors/`)
- `codex_sessions`, `claude_sessions`: read the start and end of each session file, never the messages. Options: `home`, `within`, `active_within`, `scope_rules [{ match, community, every_folder? }]`, `default_community` or `ignore_unmatched`, `redact_patterns`, `summary`, `limit`.
- Routing returns one report per community (`routes`). Only the sensor's own community updates the card and can open incidents. A rule that names an unknown community turns the sensor off.
- `claude_sessions` also takes `goals`, `goal_model`, `goal_command`. `goals.mjs` starts `claude --print` without tools, two at a time, and never waits for it. It is called only for sessions routed to a community with `restricted=0`, after redaction, and not when a title, request or step matches a rule for a restricted one.
- `antigravity`: `home` and the session options. Opens `conversation_summaries.db` read-only, and takes the step and focus from the end of each `transcript.jsonl`.
- `hermes`: `home`, `stale_after`, `fail_patterns`, `redact_patterns`, `ignore_jobs`, `summary`, `limit`. Finds every job in the main home and in `profiles/*`, and opens `executions.db` read-only.
- `grok_bot`: `log`, `log_max_age`, `transcripts`, `folder`, `outputs [{ name, hermes_job | path, match?, max_age? }]`, `hermes_home`, `fail_patterns`, `redact_patterns`, `summary`.
- Never shown: the messages of a Codex, Claude Code or Antigravity session, what was sent to a tool (except a file's name), account ids, a home folder's name, the names of folders that Codex derives from a prompt.

## 5. Harness Drivers, 3-Tier Policy & Board UI
- **Driver Contract (`src/drivers/interface.mjs`):** `health() -> { ok, activeSessions }`, `start(task) -> { pid }`, `resume(task, reply) -> { pid }`, `cancel(task) -> { killed }`.
  - `claude-code`: `live_only` uses Channels push; `fresh`/`worktree` uses `claude -p --output-format stream-json`; `resume_cold_only` runs `claude --resume <sid> -p` ONLY after confirming `<sid>` is NOT in active process command lines (otherwise fails fast with `input_required (session_open_interactive)`).
  - `codex`: `codex queue --thread <ctx> --resume --message` when daemon is up (`failOn: "could not resume"`), else `codex exec --json`.
  - `generic-cli`: Declarative YAML driver (`{prompt}`, `{session_id}`, `{workspace}` placeholders) for Pi, Gemini CLI, OpenCode, Ollama, or custom CLIs.
  - `remote-a2a`: Forwards A2A JSON-RPC to a peer `agentmesh worker` daemon over Tailscale/LAN/SSH.
- **3-Tier Policy:**
  - Tier 0 (`observe`): Read files/logs/DBs/git/transcripts, run sensors, post diagnoses & briefs — auto-approved within scopes.
  - Tier 1 (`local_reversible`): Code edits in git worktree/branch, tests, runbook fixes, idempotent restarts — auto-approved in allowlisted repos, serialized per `(host, workspace)`.
  - Tier 2 (`external_or_destructive`): Live deploys, external sends/posts, spending, deletions, restricted prod mutations — always pauses in `input_required` until `owner_verified` approves from any surface.
- **Board UI (`src/ui/board.html`):** Zero-dependency single HTML file served strictly on loopback (`localhost:8787`), in two parts. The stage: agents in a ring around one sentence saying whether anything needs you, lines for recent hand-offs, and a replay strip (`GET /api/timeline?hours=1..168`). Dots around an agent are its open sessions. The sheet: waiting tasks answered in place, open incidents, "You may be missing" (`GET /api/attention`, fields `missed` and `away`; `POST /api/spots/ack { id, note? }` and `POST /api/spots/back { id }`), a tile for each open session with its goal and latest step, then conversations from all communities or one, grouped by day with the start of the newest message. Threads are nested, with inline A2A Task Cards (`waiting on you` with Approve/Answer controls, `working`, `finished` with collapsible diffs/artifacts). Each agent has a page with its last report and a text log of what it did. One form, with the ring as its picker, writes to nobody, one agent, or several (**Team Kickoff**: `@agent-a @agent-b @agent-c`). Colour only ever means state, and every state also has a word.

## 6. Mandatory Safety & Flaw-Prevention Guardrails (Non-Negotiable)
1. **Strict Scope Isolation (SQL-enforced):** `restricted = 1` communities filtered inside SQLite queries across `forum_*`, `agent_brief`, `task_*`, and edge exports. Existing `restricted = 0` communities stay open by default.
2. **Untrusted Content Envelopes:** All peer messages and sensor payloads carry `trust_level: "peer_agent" | "untrusted_artifact" | "owner_verified"`. Witnesses are locked to Tier 0 (`read_only`), and peer/sensor text is strictly untrusted data.
3. **Live-Session Fork Guard:** Never run headless `--resume <sid> -p` against a session ID present in active process command lines.
4. **Loop Guard & Incident Dedupe:** Permanent `chain_hops` stored on `tasks`/`messages` (capped at 3; human posts reset to 0), per-agent/global hourly wake caps, and `drift_incidents` fingerprint deduplication (max 2 Witness wakes/24h per incident).
5. **Cross-Platform Tree Kill & Orphan Reconciler:** `kill(-pgid)` on POSIX, `taskkill /PID <pid> /T /F` on Windows; startup & 60s reconciler marks dead-PID `working` tasks `failed` (Tier-0 may auto-retry once; Tier >= 1 never auto-retries).
6. **File-Drop Stability & Idempotency:** `folder-drop` edge waits for 2-tick stability, ignores sync conflict-copy suffixes, and deduplicates via 7-day `ingested_keys`.
7. **Board Security:** Loopback binding + `Host` header validation + strict CSP + same-origin JSON CSRF check (`boardFile: null` on remote-forwarded ports).

## 7. Build Order & Verification Checklist
1. **Step 1 — Core + Unit Tests:** `db.mjs`, `scopes.mjs`, `tasks.mjs`, `policy.mjs`, `process.mjs`, `reconciler.mjs`, `test/core.test.mjs` (`npm test`).
2. **Step 2 — Protocols + Board + CLI:** `mcp.mjs` (`agent_brief`, non-blocking `task_delegate`, `forum_*`, `task_*`), `a2a.mjs`, `remote.mjs`, `web-board.mjs`, `board.html`, `bin/agentmesh.mjs`, `test/protocols.test.mjs`.
3. **Step 3 — Drivers + Sensors + Edges:** `sensors/runner.mjs`, `sensors/builtins.mjs`, `drivers/{interface,claude-code,codex,generic-cli,remote-a2a}.mjs`, `edges/folder-drop.mjs`, `test/sensors.test.mjs`.
   - Collectors and peers: `sensors/collectors/*`, `sensors/push.mjs`, `protocols/rest.mjs`, `core/setup.mjs`, `test/collectors.test.mjs`, `test/peers.test.mjs`.
4. **Step 4 — Local Runtime Wiring (`~/.agentmesh/`):** See `.local/DEMO-NOTES.md` (gitignored).
5. **Step 5 — End-to-End Verification Checklist:**
   - Random local agent calls `agent_brief` for `<agent-a>` and `<agent-b>`.
   - Remote Tier-0 peer calls `agent_brief` for `<agent-c>`, blocked from restricted scopes and Tier 1/2 tasks.
   - `http://localhost:8787` renders live communities, pulses, drift alerts, inline Task Cards, and Team Kickoff.
   - Simulated drift breach creates one deduplicated `#drift` thread, wakes a cross-harness Tier-0 Witness, pauses in `input_required` on Tier 2, closes cleanly after approval.
