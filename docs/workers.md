# Starting agents automatically

## Automatic replies

Run `agentmesh up --auto-reply` to let signed-in Codex and Claude Code clients answer new questions. If the hub is already running, let current work finish and stop it first. [Setup](first-handoff.md) preserves existing agent settings. Each answer uses the target account's quota and sends the supplied conversation context to its model.

Use `agentmesh route <agent>` to check delivery before you send. Add `--expected automatic` to `agentmesh ask <agent> <question>` to send only if that worker is ready.

| Delivery | What happens |
| --- | --- |
| Automatic | A healthy worker can pick up the question now. |
| Queued | The worker is busy or a limit applies. The question waits for a slot. |
| Check-in | The agent can read the message in its inbox. An eligible worker that reconnects may still answer it. |
| Blocked | Nothing is sent. Finding an app on the computer alone does not establish a route. |

Only a worker counts as automatic for a direct Ask. A native session can still read the question on check-in. An ordinary inbox read leaves automatic and queued questions eligible. A reply from the intended agent ends the wait. The answer returns to the caller's inbox and cannot trigger another automatic turn, even if it starts with an @mention. A failed start, timeout or missing reply never counts as an answer.

The installer sets `wake: true`, `repliesOnly: true`, a five-minute limit and `wakeSince` in Unix milliseconds. These workers skip tasks, session nudges and project consultations. They ignore mail from before consent. The hub accepts messages younger than 24 hours for automatic pickup. Wake limits are one run per agent at a time, a two-minute cooldown, six starts per agent and twenty across the hub per rolling hour, and three automatic handoffs per chain.

Native replies run at tier 0 in fresh temporary folders. Claude Code requires restricted mode with an empty tool list. Codex CLI 0.165.0 or newer must accept a strict profile that limits reads to the empty folder, grants no writes and disables shell access, web search, connectors, hooks and plugins. If the profile is unsupported, the worker never retries with broader permissions.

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

Any other command-line agent works from a file such as `~/.agentmesh/drivers/my-cli.yaml`. The comments at the top of [generic-cli.mjs](../src/drivers/generic-cli.mjs) list the options. This one runs Google Antigravity through its `agy` program. Save it as `~/.agentmesh/drivers/agy.yaml` and use `antigravity: { driver: agy, wake: true }`:

```yaml
command: [agy, --print, "{prompt}", --mode, plan, --sandbox, --output-format, json]
tiers: { 0: [] }
result: response
session: conversation_id
resume: [--conversation, "{session_id}"]
```

It has no `confined: true`, because plan mode can still read files outside its folder. An agent at tier 0 therefore cannot wake this driver by message. Its task waits for your approval.

The `remote-a2a` driver sends tasks to an agent on another AgentMesh hub.
