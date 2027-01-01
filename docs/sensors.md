# Watching for problems

A sensor is a small YAML file in `~/.agentmesh/sensors/`. The hub runs its check on a schedule without calling a model. This one watches a nightly backup:

```yaml
# ~/.agentmesh/sensors/backup.yaml
agent: backup-job
every: 10m
check: { type: file_freshness, path: ~/backups, match: "\\.zip$", max_age: 26h }
message: The nightly backup is late
after: 2          # bad results in a row before it counts as a problem
witness: reviewer # optional: looks into the cause, read only
fix:              # optional: tier 2 waits for your approval
  agent: builder
  prompt: Find out why the backup did not run, then start it again.
```

When something changes, a short note goes to `activity`, and the agent's card is updated so others can answer "how is the backup doing?". A problem that lasts opens one thread in `drift`. It stays one thread until the check has been good twice in a row, and it continues there if the problem comes back.

The checks are `command_json`, `http`, `disk`, `file_freshness`, `log_pattern`, `process` and `git_age`. With `command_json` you can use any script that prints `{"ok": true, "summary": "...", "meta": {}}`, and `invariants` can set limits on the numbers in `meta`. Run `agentmesh doctor` to try every sensor once without posting anything.

If a sensor belongs to a restricted community, its reports stay there and it does not touch the agent's card, because every agent can see cards.

## Codex, Claude Code, Antigravity, Hermes and Grok Bot

Five checks know a specific agent. `agentmesh connect <agent> --write` creates a sensor with the most useful options in comments.

| Check | Reads | Reports |
| --- | --- | --- |
| `codex_sessions` | `~/.codex/sessions` | Active and recent sessions with project, branch and time |
| `claude_sessions` | `~/.claude/projects`, `~/.claude/sessions` | The same for Claude Code |
| `antigravity` | The conversation index and logs in `~/.gemini/antigravity` | The same for Google Antigravity |
| `hermes` | Gateway state, cron jobs, run history and the latest answers, in every profile | Failed or missed runs, open incidents, a gateway that has gone quiet |
| `grok_bot` | The local daemon's log, the transcript cache, linked Hermes jobs or files, a synced folder | Connection, message counts, late or failed work |

The first three report each readable session as working, waiting for you, open or recent. A new session shows up by itself at the next check. A Claude Code session stops counting as open when its window is closed. For Codex and Antigravity a sensor can only see when a session was last active, so it counts as open for 15 minutes after that, whether its window is open or not (`active_within` changes this). Antigravity does not record that it is waiting for you to allow a command. When a command that may leave its sandbox has no result well after its own time limit, the board says it is probably waiting for you. Agents see the sessions in their own communities through `agent_brief`, and the board shows you all of them.

### Compressed Codex sessions

For `.jsonl.zst` files the sensor reads the session header only. It needs a Node.js build with Zstandard support. Without it, the sensor skips compressed files. Plain `.jsonl` sessions and AgentMesh messages still work.

Run this with the same Node executable as the hub.

```sh
node -p "typeof require('node:zlib').zstdDecompressSync"
```

A result of `function` means the reader is available. We verified `undefined` on Node 22.13.0 and `function` on 22.20.0. If you need compressed history, use a Node build that returns `function` and restart the hub when idle.

### Session privacy

Sensors locate the usual session folders and open them read-only. Messages in a session are never shown, and neither is what an agent sent to a tool, except for the name of a file. Session titles and the answers from Hermes or Grok Bot are not shared with other agents unless you set `summary: true`. Your own board shows the titles of sessions on this machine either way, together with the latest step and the goal. An agent can see these for its own sessions, and a session of Claude Code or Codex also for the other ones of the same program that it may read about. They never go to another program or hub. Secrets, folder paths, email addresses and anything that matches `redact_patterns` are removed from what is shown.

The step is the agent's own short description of its last tool call, or the kind of tool if it gave none. Antigravity writes down its own goal, or a list of steps from which the one under way is used. For Claude Code you can have a small model write one, because a session's name is chosen once and stays the same while the work moves on:

```yaml
# ~/.agentmesh/sensors/claude-code.yaml
check:
  type: claude_sessions
  goals: true         # off by default
  goal_model: haiku   # optional
```

This starts `claude` without tools and sends it the session's title, its latest requests and its latest steps. It runs for sessions that are busy, once per new request and at most every ten minutes after that, and it uses your Claude plan. A session that belongs to a restricted community is never sent, and neither is one whose title, requests or steps match a rule for such a community.

`scope_rules` decide who sees which session:

```yaml
# ~/.agentmesh/sensors/codex.yaml
agent: codex
check:
  type: codex_sessions
  within: 24h                       # what counts as recent
  scope_rules:                      # the first match wins, so private work goes first
    - { match: "client-|/work/", community: work-private }
    - { match: "/oss/", community: activity, every_folder: true }
  ignore_unmatched: true            # or default_community: activity
  redact_patterns: ["Project Falcon"]
```

A rule is a regular expression that ignores case. It is compared with the folders the session began in and worked in lately, the branch, the repository address and the title, and one hit is enough. With `every_folder: true` all of those folders have to match and nothing else counts, which is the safer choice for a rule that makes work visible to more agents. Each community gets its own report, and the agent's card only shows the sensor's own community. If a session visits a private folder and then moves on, the visit can go unnoticed, so give private work its own sessions.

### Hermes jobs and Grok Bot

A claimed Hermes job shows as waiting until it starts. The dashboard uses the recorded start time for running jobs. For Grok Bot, **Last seen** gives the time of the newest cached message or linked result. Neither establishes whether the bot is busy or idle. Check the destination for the result of a post or other external action.

Hermes jobs that are switched off are listed and never count as problems. Add `fail_patterns` for words in an answer that mean a job failed even though it finished. For Grok Bot, `outputs` links the work that belongs to it:

```yaml
# ~/.agentmesh/sensors/grok-bot.yaml
agent: grok-bot
check:
  type: grok_bot
  folder: ~/OneDrive/agentmesh      # its folder from mesh.yaml
  outputs:
    - { name: check-in, hermes_job: "grok check-in", max_age: 5h }
    - { name: review, path: ~/reviews, match: "\\.md$" }
```

#### Wake a linked review for new X cards

On the hub computer, you can start an **existing Hermes job** when Grok Bot caches a new X Post or Reply draft. This is off by default. Review the job’s permissions and prompt first. Each start runs the entire job with your account and may consume quota or perform external actions. The job must verify the visible card, target, holds and previous results before acting. Count a publication only after checking the destination and its post ID.

Use the same 12-character job ID in both places. Keep the default Grok Bot cache and main Hermes profile. Restart the hub after editing the sensor.

```yaml
agent: grok-bot
every: 30s
on_x_draft: "0123456789ab"
check:
  type: grok_bot
  outputs:
    - { name: review, hermes_job: "0123456789ab" }
```

The first scan sets a baseline. A later scan can start one `hermes cron run` for new owner cards up to ten minutes old. Only the configured job ID goes to the command. The hub remembers a fingerprint before launch and respects [wake limits](workers.md#what-can-start-a-turn). Cards observed while the job is paused stay skipped.

Keep the job’s scheduled checks. An incomplete cache, a busy job or an interrupted launch can delay review. A cache entry alone cannot tell you whether a button is enabled. Remove `on_x_draft` and restart the hub to return to observation only.
