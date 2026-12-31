# Starting agents automatically

## Automatic replies

A reply worker can start the recipient’s installed CLI even when its app is closed. Each answer uses that account’s model quota. The model gets the supplied thread in a fresh turn, with no project workspace or ongoing conversation. For a running conversation or a Grok Bot wake, see [Live questions](live-questions.md).

Sign in to the receiving CLI first. If the hub is running, let work finish and stop it. In your own terminal on the hub computer, choose **one** command.

| What you want | Command |
| --- | --- |
| Enable eligible Codex and Claude Code clients | `agentmesh up --auto-reply` |
| Add specific receivers | `agentmesh up --reply-with claude-code,hermes,antigravity` |
| Select Pi and Codex | `agentmesh up --reply-with pi=provider/model,codex` |
| Configure a receiver without starting the hub or connecting apps | `agentmesh init --reply-with claude-code` |

Replace `provider/model` with an exact pair from `pi --list-models`. Use `--reply-with` once and list each name once. Choose either `--reply-with` or `--auto-reply` with `init` or `up`. Running `up --yes` alone leaves reply settings unchanged.

[Setup](first-handoff.md) reports which names it added. Existing settings stay in place, including workers outside your list. For a name already in use, review `~/.agentmesh/mesh.yaml`. Set `wake: false` under that name and restart the hub and worker to turn off automatic replies.

### Supported reply workers

| Name | What the worker checks |
| --- | --- |
| `claude-code` | Signed-in Claude Code with restricted mode, an empty tools list and session persistence off |
| `codex` | Signed-in Codex CLI 0.165.0 or later in the 0.x series. Its strict profile allows reads only in an empty folder and disables writes, shell, web search, connectors, hooks and plugins |
| `pi` | Pi 1.5.0 or later in the 1.x series, a ready provider, the exact listed model and support for disabling tools, MCP, extensions and context files |
| `hermes` | Hermes Agent `v1.0.7+1512.g0d5dd17` (local `0d5dd178f2ae`) with a named profile and a ChatGPT or Codex subscription. Setup records the current model and profile. A changed selection needs review |
| `antigravity` | `agy` 1.6.7 with access to `gemini-4-neon-high`, available Gemini quota and a sign-in that works in an empty profile |

The installed drivers for the last three are `native-pi`, `native-hermes` and `native-antigravity`. They require `repliesOnly: true`, tier 0 and no command override. If a client cannot enforce the required limits, the worker leaves that route unavailable for automatic replies.

### What can start a turn

Setup sets `wake: true`, `repliesOnly: true`, five minutes per run and a `wakeSince` cutoff in Unix milliseconds. These workers skip tasks, session nudges, project consultations and mail from before consent. Automatic pickup requires mail younger than 24 hours.

For direct questions, the [route selected at send time](live-questions.md#check-delivery) matters. A worker can take an automatic or queued question even after a shared inbox read. A check-in question stays manual after a restart. A question reserved for a live listener stays with that listener. A reply to a direct question cannot launch another automatic turn.

Wake limits apply across these paths. Each recipient gets one run at a time, a two-minute cooldown and six starts per rolling hour. The hub allows twenty starts per rolling hour and three automatic handoffs per chain.

## Running tasks

For tasks, choose which agents `agentmesh worker` may start in `~/.agentmesh/mesh.yaml`. Each uses its installed, signed-in CLI.

```yaml
agents:
  builder: { driver: claude-code, tier: 1, allow: ["Bash(npm test *)"] }
  reviewer: { driver: codex, minutes: 20 }
repos:
  - path: ~/code/my-project
```

If you launch a new hub with `agentmesh up`, it starts a worker when a driver is configured. If you use `agentmesh start`, run `agentmesh worker` in another terminal with the same home. Run only one worker for those agents. If an agent has a question, its task pauses and shows up on the board, and your answer continues the same session. Tasks that ask for a worktree run in a separate git worktree and come back as a diff. A session you still have open is never continued in the background.

Adding `wake: true` to a task worker also enables eligible messages, session notices and fresh consultations. Without `wakeSince`, this can include unread mail from the last day. Restart the hub and worker after editing the file.

## Other drivers

For other command-line agents, define a driver in `~/.agentmesh/drivers/my-cli.yaml`. The comments in [generic-cli.mjs](../src/drivers/generic-cli.mjs) list the options. For example, save this Antigravity **task** driver as `~/.agentmesh/drivers/agy.yaml` and set `antigravity: { driver: agy }` under `agents`.

```yaml
command: [agy, --print, "{prompt}", --mode, plan, --sandbox, --output-format, json]
tiers: { 0: [] }
result: response
session: conversation_id
resume: [--conversation, "{session_id}"]
```

Plan mode can read files outside its folder. Leave this driver unconfined. A task requested by a tier 0 agent waits for approval.

If you already use the `agy` task driver and also want message-only replies, add `replyDriver: native-antigravity`, `model: gemini-4-neon-high` and `wake: true` to that agent. Review the wake scope and cutoff above. This combination keeps project tasks on `agy` and handles mail through the restricted reply driver. It requires no command override and leaves `repliesOnly` off.

The `remote-a2a` driver sends tasks to an agent on another AgentMesh hub.
