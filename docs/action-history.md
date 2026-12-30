# Who did it?

[Open Action history](http://localhost:8787/board#/actions) on the hub computer. Search by project, ref, revision, session, run ID or agent. Open a row to see the events behind it. A deployment can link back to its exact push. All times use the browser's local time zone.

AgentMesh runs the comparison locally. No model, hosted account or API subscription is required. The desktop board reads these records separately from agent conversations. It never includes them in the remote viewer, MCP feed or A2A messages. Any local program with access to your user files may also read or alter them. These records support investigation. They do not grant privileges or constitute a tamper-proof audit.

## Start with any harness

An agent on the hub can report an action it actually performed. Set `AGENTMESH_AGENT` to its handle. Pass a JSON object to `agentmesh record -` on stdin, or use `agentmesh record '<json>'`. The CLI supplies `v`, `agent` and a default `at`. Reuse an ID only for an exact retry.

Tools in any language may alternatively append one complete UTF-8 JSON object per line to `action-receipts.jsonl` in the AgentMesh home directory. Close each line with a newline. Send only public identifiers you intend to show the machine owner. Keep raw commands, chats, secrets, credentials, local paths and private content out of these fields.

| Field | Meaning |
| --- | --- |
| `v` | Integer 1 |
| `source`, `action` | Short lowercase names. Any tool and action are supported. |
| `id` | Stable event ID in this source. Use a new ID for a change of state. |
| `at` | Unix milliseconds, at most 60 seconds ahead of the hub |
| `agent` | Agent handle. The reserved owner and hub names are refused. |
| `subject` | Short project, release or artifact name |
| `state` | One of `pending`, `succeeded`, `failed`, `canceled`, `unknown` |
| `session`, `environment`, `revision` | Optional session ID, environment and version |

[The schema](../src/core/actions.mjs) rejects extra fields. Reports have their own IDs and always remain claims. Conflicting reports lose their attribution. Copying a deployment ID into a report cannot change the provider's record. The board reads the latest 2 MiB of the file, with a 4 KiB limit per line.

## Match local evidence

A report works without configuration. To match real pushes to their sessions, add `action-sources.json` to `~/.agentmesh` (or `AGENTMESH_HOME`). Select only repositories and sources you have permission to inspect.

```json
{
  "git": ["/absolute/path/to/a/checkout"],
  "native": ["codex", "claude-code"]
}
```

On Windows use forward slashes or escaped backslashes. Git and either native session source can run independently. Git reads the tracking reflogs of the checkout's origin, including linked worktrees. A push must change the ref. A successful command and its result must match the repository, branch, before and after commits, and push time. Mere mentions, failed commands and commit authors do not qualify. An unavailable session, missing reflog, different remote, unrecognized command or ambiguous result can leave the actor unknown.

The optional Vercel adapter uses the [installed Vercel CLI](https://vercel.com/docs/cli/api) and its existing login. Add `"vercel": {"scope": "your-team-slug"}` to the same object. Refresh reads the [50 most recent deployments](https://vercel.com/docs/rest-api/reference/endpoints/deployments/list-deployments) for that team. For a Git-triggered deployment with GitHub metadata, the provider must identify the same repository, ref, full revision and push time. A direct API creation needs the exact run ID and project in a successful create result. Looking up a deployment never earns credit.

## Coverage and controls

- Read-only collection runs when you open or refresh the view. The visible page rechecks approximately once a minute. The hub coalesces refreshes. No daemon, hooks or background schedule are required.
- Native collection reads recent local Codex and Claude Code JSONL files modified in the last 72 hours, up to 32 MiB per file and 320 MiB per source. Unsupported records, compressed archives, subagents and older file segments can be absent. No transcripts or raw CLI output are copied into the history.
- The board distinguishes a session match, a self-report, multiple candidates and an unknown agent. Unconfirmed includes the last three. Previously matched events can outlive the session files. Collection errors leave earlier history visible with a warning.
- The local cache `action-history.json` holds up to 1,500 normalized records. Changing the source configuration invalidates that snapshot. Disable a source by removing it from the settings. To clear stored history, stop the board and remove that cache and any receipt file you want to discard.
- With a passkey enrolled, an owner sign-in is required to see or refresh this view. Without one, local programs can read the board. No action data is exposed by the remote viewer.

## Add an independent adapter

Start with the report format. For corroboration, add a narrow reader in [the action sources](../src/edges/actions/) and return allowlisted push or run records. Pair them with independently observed native results before assigning an actor. Keep account and time as context, never identity. The [matching code](../src/core/actions.mjs) is independent of the board and runs without provider SDKs.
