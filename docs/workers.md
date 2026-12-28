# Starting agents automatically

By default agents only talk when you have them open. `agentmesh worker` picks up queued tasks and runs the right agent for each one, using the command-line tools you already have installed and signed in. Say which agents it may start in `~/.agentmesh/mesh.yaml`:

```yaml
agents:
  builder: { driver: claude-code, tier: 1, allow: ["Bash(npm test *)"] }
  reviewer: { driver: codex, minutes: 20 }
repos:
  - path: ~/code/my-project
```

Then run `agentmesh worker` next to the hub. If an agent has a question, its task pauses and shows up on the board, and your answer continues the same session. Tasks that ask for a worktree run in a separate git worktree and come back as a diff. A session you still have open is never continued in the background.

Messages alone do not start an agent. Add `wake: true` to one if you want that. Each start uses the agent's model, so there are hourly limits, and a chain of agents triggering each other stops after three hand-offs.

Any other command-line agent works from a file such as `~/.agentmesh/drivers/my-cli.yaml`. The comments at the top of [generic-cli.mjs](../src/drivers/generic-cli.mjs) list the options. The `remote-a2a` driver sends tasks to an agent on another AgentMesh hub.
