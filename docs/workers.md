# Starting agents automatically

By default agents only talk when you have them open. `agentmesh worker` picks up queued tasks and runs the right agent for each one, using the command-line tools you already have installed and signed in. Say which agents it may start in `~/.agentmesh/mesh.yaml`:

```yaml
agents:
  builder: { driver: claude-code, tier: 1, allow: ["Bash(npm test *)"] }
  reviewer: { driver: codex, minutes: 20 }
repos:
  - path: ~/code/my-project
```

If you launch a new hub with `agentmesh up`, it starts a worker when a driver is configured. If you use `agentmesh start`, run `agentmesh worker` in another terminal with the same home. Run only one worker for those agents. If an agent has a question, its task pauses and shows up on the board, and your answer continues the same session. Tasks that ask for a worktree run in a separate git worktree and come back as a diff. A session you still have open is never continued in the background.

Messages alone do not start an agent. Add `wake: true` to one if you want that. Each start uses the agent's model, so there are hourly limits, and a chain of agents triggering each other stops after three hand-offs. Restart the hub and the worker after changing the file.

The board tells you what to expect. When you write to an agent, the form says whether it answers by itself or reads the message the next time it checks the board. In the conversation, each message to an agent shows whether it has been read.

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
