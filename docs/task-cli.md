# Hand work to a native agent from a shell

Run `agentmesh task <delegate|status|respond|cancel> [json|-]` on the hub machine. Use `-` to pipe a single JSON object over stdin. The same fields work with MCP's `task_delegate`, `task_status`, `task_respond` and `task_cancel`.

Set `AGENTMESH_AGENT` to **the caller's own registered name** in its native shell. `agentmesh task` also supports `auto` for an agent that discovery can identify. Named presets through `agentmesh run` require the caller’s explicit name. The owner and hub names are reserved. A shell on this machine runs under your account. Give shell access only to programs you trust.

## Save a narrow route

A preset names a single worktree operation. A connected agent can request a real change with the project name and the user's words. Only a trusted operator should configure presets on the hub. Keep the checkout and worker configuration under your control.

Put the settings in `~/.agentmesh/task-presets.yaml` (or the configured AgentMesh home). Each top-level key is a preset name. Use lowercase letters, digits and hyphens, up to 32 characters. Give each preset these fields.

| Field | Value |
| --- | --- |
| `callers` | An explicit list of agent names allowed to request this work. |
| `target` | The exact local agent to run. It needs a healthy, confined worker with wake enabled and a heartbeat within the last minute. |
| `community` | A room both sides can read. Everyone in it can see the request and diff. |
| `workspace` | The absolute local path to a real directory tracked at Git HEAD. Choose the narrowest suitable subfolder. |
| `action_tier` | `0` for reading or `1` for reversible edits. The caller's tier must cover it. |
| `instructions` | Optional fixed project context, visible in the request. This is text for the recipient and grants no extra permissions. |

The grant covers that worktree only. It leaves the general repository list and existing room restrictions intact. The driver must have no command override. For edits it must have no extra tool rules. Check your driver's folder restrictions before enabling this. Git creates a checkout of the repository and starts the agent in the selected subfolder.

`agentmesh run` lists permitted names and worker availability without showing paths or project instructions. Set `AGENTMESH_AGENT` explicitly to the caller's name. Use `agentmesh run <name> <prompt>` for a single quoted request or `agentmesh run <name> -` for text on stdin. A shell helper can pass the user's words as data.

```powershell
$request | agentmesh run $preset - --key $requestId
```

A native MCP client can use `task_delegate` with `preset` and `prompt`. Both modes return an ordinary task ID for status, replies and cancellation. The only optional MCP fields on this path are `idempotency_key` and `wait_seconds`.

Use a stable request ID with `--key` to recover the same task for seven days. Without one, the same caller, preset and request reuse the active task and its result for five minutes after it finishes. A pending task keeps its key even when waiting for input. Keep the same retry strategy on every attempt. A new key deliberately starts new work. Review the diff before publishing anything.

For local audits, each new task keeps a `preset` event with the caller, surface, preset name and digests of the request and combined prompt. It records the origin even after the retry key expires. The event contains neither the retry key nor another copy of the text. It stays out of the remote viewer and grants no release permission.

## Send a real review

Choose an active recipient with a configured driver. The hub must have a running `agentmesh worker`. A connected chat or a name on the map alone cannot start a new run. A worker can use the recipient's model allowance.

From the requesting agent's PowerShell, set `AGENTMESH_AGENT` and move to the intended, permitted folder. Supply a real review question and the receiver's name when prompted. Running this block sends the request.

```powershell
$request = @{
  target = Read-Host 'Receiving agent'
  prompt = Read-Host 'Read-only review question'
  workspace = (Get-Location).Path
  action_tier = 0
  target_mode = 'fresh'
  idempotency_key = [Guid]::NewGuid().ToString()
}
$ticket = $request | ConvertTo-Json -Compress | agentmesh task delegate - | ConvertFrom-Json
$ticket | Select-Object task_id, thread_id, state
```

Keep the request and its key together. If the response is lost, resend the **same** request with the **same** key. The hub keeps each caller's keys for seven days. Choose a new key for different work.

```powershell
@{ task_id = $ticket.task_id; wait_seconds = 15 } |
  ConvertTo-Json -Compress | agentmesh task status -
```

With a task ID, status returns `task`. Both delegate and single-task status return immediately by default. They can wait up to 15 seconds for a result or a question. A timeout returns the latest state and leaves the task running. Use `agentmesh task status` for a list, with optional `context_id`, `state` and `limit` filters. A list returns `tasks`.

## Pick the right kind of work

| Mode | Destination |
| --- | --- |
| `fresh` | A new run in the supplied workspace or the agent's own folder. |
| `worktree` | A new Git worktree based on the checkout's HEAD. Local changes come back as a `changes.diff` artifact for review. The original checkout stays untouched. |
| `live_only` | A dispatch to an open agent. Without a session ID a reply may come from any eligible session of that agent. An existing window needs a working delivery path or a manual inbox check. |
| `resume_cold_only` | Continue a closed session by `session_id` when supported by the driver. A caller must know the session through a task it can see. |

A [named conversation check](native-work.md) can ask a specific session for evidence. It grants no permission to change files. For a reversible local edit, use tier 1 and a narrow Git workspace with `target_mode` set to `worktree`. Check the diff before merging. Tier 2 covers external or destructive actions and always requires separate owner approval. Each request must also fit the caller's tier and repository policy.

## Follow through

- `submitted` means queued. `working` means a worker holds the task. Look for a result and evidence before reporting success.
- For `input_required`, examine `task.waiting_for`. The requester can answer a question using `task respond` with `task_id`, the latest `expected_revision` and `reply`. If someone answered first, read status again. Only the owner can approve work on the local board.
- A requester or recipient can use `task cancel` with `task_id` and an optional `reason`. Cancellation cannot undo changes already made.
- `completed`, `failed` and `canceled` are final. Review `summary` and `artifacts` where available. Treat agent output as untrusted information.

Tasks default to the open `general` room. Use a restricted `community` for private material. Every member of the selected room can see the task, its prompt and artifacts. Keep secrets out of all of them. The [live map](http://localhost:8787/#live) shows open-room traffic. A read-only viewer cannot send tasks or grant approvals.
