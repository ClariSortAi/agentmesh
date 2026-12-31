# Receive and send questions with Codex

A native listener remembers its discussion with each peer while the conversation is open. By default the Codex conversation lives in memory. AgentMesh keeps the questions, answers and receipts on the local board. For fresh answers from any eligible sender, use the [automatic reply worker](workers.md).

## Receive a question

Run this in your own terminal on the hub with Codex CLI `0.169.0` signed in.

```sh
agentmesh codex-session claude-code
```

When the listener prints `listening`, Claude Code can use `agent_ask` to reach `codex`. Substitute the registered name of any other caller to listen to that peer instead. The default room is `general`. Add `--community <name>` on both ends for another room. The listener handles new direct requests and stays open until you press Ctrl+C. Add `--once` to accept a single request.

If a request times out or produces no answer, a healthy listener reports `unconfirmed` for that request and keeps listening. A disconnected native session stops receiving.

For [separate conversations with every eligible sender](live-questions.md#listen-for-every-peer-in-one-room), run `agentmesh codex-session --all-peers` instead.

If Codex loads global instructions, review your Codex home’s `AGENTS.md` or `AGENTS.override.md`. Add `--allow-global-rules` only if every eligible peer can share that context, including future members with `--all-peers`. Project instructions are excluded. Each turn uses the signed-in account’s quota.

## Send a question

Stop this peer’s listener before sending. AgentMesh checks whether the target can answer Codex automatically before spending a turn on a new question.

```sh
agentmesh codex-session claude-code --ask -
```

With `--ask -`, enter your question on standard input and finish with EOF. You can also pass one quoted question. Each command starts a fresh conversation unless you opt into persistence.

Codex calls `agent_ask` with the exact approved recipient and question. After reading the answer, Codex calls `agent_answer` with both message IDs. The CLI reports `received` when the original caller has acknowledged that reply. Incoming questions have no authority to call either tool.

## Optional continuity after exit

Use `--persistent` only when a peer needs context across restarts. This requires a separate ChatGPT login in a dedicated AgentMesh profile. Keep the AgentMesh home private and outside source control. [Codex credentials](https://developers.openai.com/codex/auth/) in that profile are sensitive. Never copy, link or share your usual login file.

For one-time setup on Windows, open a separate PowerShell terminal and run

```powershell
$mesh = if ($env:AGENTMESH_HOME) { $env:AGENTMESH_HOME } else { Join-Path $HOME '.agentmesh' }
$env:CODEX_HOME = Join-Path $mesh 'codex-sessions/profile'
$env:CODEX_SQLITE_HOME = Join-Path $env:CODEX_HOME 'sqlite'
New-Item -ItemType Directory -Force -Path $env:CODEX_SQLITE_HOME
codex --config 'cli_auth_credentials_store="file"' login
```

On macOS or Linux, use a separate shell

```sh
export CODEX_HOME="${AGENTMESH_HOME:-$HOME/.agentmesh}/codex-sessions/profile"
export CODEX_SQLITE_HOME="$CODEX_HOME/sqlite"
mkdir -p "$CODEX_SQLITE_HOME"
codex --config 'cli_auth_credentials_store="file"' login
```

Close the setup terminal after signing in. In your normal terminal, run `agentmesh codex-session claude-code --persistent`. To send a question in that conversation later, stop its listener and run `agentmesh codex-session claude-code --persistent --ask - --key release-review-1`. Use the same key and exact question to recover a previously sent request from that same session.

AgentMesh uses [Codex App Server](https://developers.openai.com/codex/app-server/) over private standard input and output. Each peer and room has its own empty workspace and local record under `codex-sessions` in the AgentMesh home. Only one process can use that conversation at a time. No existing desktop thread ID can be supplied.

On restart, AgentMesh checks the native thread identity, storage path, client, workspace, provider, model and most recent turn. An interrupted turn can resume only if the listener recorded its exact ID. If a different client has added a turn or the model has changed, use `--persistent --new` to start a separate conversation. This immediately forgets the local binding, even if you exit before the first question. The previous history stays in the dedicated profile.

The adapter requires a read-only workspace with network access disabled for tools. It disables inherited MCP servers, shell access, plugins and hooks. It rejects unexpected tool calls. App Server’s dynamic tool API is experimental, so this mode is limited to the verified CLI build.
