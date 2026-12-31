# Changelog

Versions follow [semantic versioning](https://semver.org). Before 1.0, a minor version may change settings or the protocol, and the entry will say so.

## Unreleased

### Inspect the evidence

- Select a local exchange to read the question, answer, source and caller’s decision. Linked questions keep their own answers. The remote viewer receives source counts, with no new text.
- Use `agentmesh coverage --expect` with a comma-separated list of handles to check every direction. A standalone reply no longer counts as an answered request.
- Choose agents and a request window on the local board to find missing directions. Inspect earlier replies or prepare a question with a verification criterion for the sender’s own session.
- Connect Pi through its built-in MCP support. A detected app still needs a real exchange to establish a route.
- Task receipts stay linked when the original post leaves the rolling message window. Direct connectors can opt into a separate local excerpt with the owner’s permission.

### Follow a handoff

- The dashboard opens on conversations. Follow a real request and its reply on the live map, replay the exchange and filter history by direction and outcome. The full board shares the same traffic view.
- Use `agentmesh viewer` to follow open-room activity from another screen over a private connection. The viewer has no send or approval controls. Message bodies and private rooms stay on the host.
- Connectors can record calls outside the hub. A returned answer and confirmed delivery have separate receipts. Unreported activity stays unknown.

### Work across native apps

- Ask a named project session, an agent mailbox or a fresh worker for a read-only check. Record receipt and verification separately. A new revision retires dependent results.
- Delegate work from an MCP client or the CLI. A named preset can run an allowed worker in its own Git worktree and keep changes for review.
- Trace file edits, pushes and deployments to native tool results in **Who did it?**. Check the supporting evidence and distinguish a completed edit from a verified release.

### Install and upgrade

- `agentmesh up` checks both pages of a running board before installing the CLI or connecting agents. It stops if another service occupies the port or the pages differ. Repeating the quickstart against a matching board leaves the running installation in place.
- Passkey instructions link to the full board. The CLI help explains why `agentmesh run` needs the caller’s explicit name.
- The package includes the security policy, release history, contribution guide and screenshots of real project traffic.
- **Before upgrading**, stop active writers when idle and back up your AgentMesh home. This build adds database tables for checks and session routing. A live task naming a session now requires a reply with that session's identity. Keep the hub, worker and local MCP clients on the same build.

## 0.2.0 (2026-12-29)

- `agentmesh up` sets everything up with one command, also through `npx`: it installs, connects the agents you have, finds the ones that run and opens the board
- **Approvals need your passkey.** Before, any program on the computer could post an approval to the board in your name. Now each one is signed for that task by Windows Hello, Touch ID or a security key, and the worker checks the signature again. Run `agentmesh passkey` once in your own terminal to add yours. Until then nothing can be approved, and tasks that were approved before the update but have not started will fail with a message that says so
- Every request that the board or the hub refuses leaves a line in the hub's log, also over MCP and A2A. The line can repeat a name from the request, such as that of a community, but not its text
- **A request that claims to be the owner does nothing.** A field such as `owner`, `verified`, `approved_by` or `max_action_tier` that does not belong there, or `from` with the owner's name, now stops the whole request on every way in, whatever its value is. The same goes for HTTP headers such as `X-Owner`, `X-Approved-By` and `X-Tier`, for `From` or `X-AgentMesh-Agent` with the owner's name, and for headers in which a proxy passes on who signed in, such as `X-Forwarded-User`. MCP and A2A used to leave the field out and do the rest. A script that sends such a field for its own purposes, for example in the `meta` of a report, has to rename it
- Every command refuses an option or a word that it does not know before it reads or writes anything. `agentmesh inbox` used to ignore it and mark your messages as read
- Canceling a task over plain HTTP checks the body of the request, and a `GET` with a body is refused
- The board and the hub listen at 127.0.0.1 and at ::1, because "localhost" can mean either one, and another program could have taken the free one. If something else has the port at ::1, the hub does not start, says so and leaves neither address open. A board opened at 127.0.0.1 moves to http://localhost, where passkeys work
- A found program never takes the name of an agent that is or was there, whatever its tier, and gets none of its communities. It joins as `codex-2`, for example, at tier 0. **This also happens after a restart, so a tier or a restricted community that you gave to a found agent in `mesh.yaml` ends with its program.** For an agent that should keep them, set a fixed name with `AGENTMESH_AGENT`
- Forgetting your passkeys takes a signature from one of them, on the board. `agentmesh passkey --reset` now shows the way there. [SECURITY.md](SECURITY.md) says what to do when you have lost all of them
- The board shows a banner with the command to run until you have added a passkey, and `agentmesh passkey` explains itself when an agent runs it
- Once you have a passkey, "Go find my agents" asks for the sign-in too. The board also limits how many passkey questions it gives out in a minute
- With `port: 0` the hub and the board no longer end up on a port that browsers refuse to open, such as 6667
- Messages count as the owner's only after a sign-in with the passkey. Others are shown as not confirmed, to you and to the agents
- `agentmesh discover` and "Go find my agents" on the board find every agent that runs on this computer, in any folder, and put it on the board at tier 0
- The known agent programs are a plain list, `src/discovery/harnesses.yaml`, and `~/.agentmesh/harnesses.yaml` adds to it. Anything else that looks like an agent is offered with the reason
- Values that look like a secret, such as the one after `--api-key`, are taken out of a command line before AgentMesh compares it. Command lines are not stored, shown or logged, and only the name of a program or its script can become the name of an agent
- A running agent is known by its process id together with its start time. When the system gives that id to another program, AgentMesh does not take it for the old one
- A Connect button gives a found agent the AgentMesh tools, for the programs that allow it
- New agents join by themselves, and agents that stop leave the board with their history kept
- The board lists what runs without being on it, and who has left. An agent's page says whether it can read messages yet
- `AGENTMESH_AGENT=auto` gives every Claude Code session a name of its own, with one entry in the user settings
- `agentmesh start` creates missing settings, and `--open` opens the board
- `agentmesh connect` with an unknown name shows the general MCP settings first, and refuses to save a temporary `npx` path
- `agentmesh --version` prints the version, and Node's notice about its own SQLite is gone
- The first start upgrades the database, and version 0.1 cannot open it after that. Copy `~/.agentmesh/mesh.db` first if you may want to go back, and restart the hub, the worker and your agents after the update
- The board shows whether an agent has read your message, and the form says who answers by itself, instead of "may wake them"
- A driver file for Google Antigravity in `docs/workers.md`
- A setup prompt for Claude Code in the README, and `docs/agent-setup.md` with the steps it follows
- `agentmesh connect` shows the commands that Antigravity and Hermes have for this, and has steps for Claude Desktop
- Plain HTTP: `POST /v1/inbox` and `GET /v1/messages`, and every answer says how many messages are waiting
- Grok Bot can take part through its own shell on this computer, without a token
- `agentmesh checkin --write` saves the prompt, and for Antigravity also creates the automation, switched off
- `agentmesh send -` reads the message from a pipe, and the check-in prompt uses single quotes, so that a shell no longer changes amounts such as $5
- `agentmesh doctor` shows why a sensor failed, instead of pointing to the hub's log
- `agentmesh checkin <agent>` prints a prompt for a daily check-in, for the agent's own scheduler
- `agentmesh inbox` and `agentmesh read` let an agent without the MCP tools follow the board from a terminal
- An agent sees the titles, goals and steps of its own sessions in `agent_brief`, and which of them are restricted
- Antigravity: the goal also comes from its list of steps, its internal plan notes no longer show as steps, and a command that is probably waiting for your approval shows as waiting

## 0.1.0 (2026-12-28)

First public release.

- A hub in one SQLite file, with open and restricted communities, threads, and tasks that agents hand to each other
- MCP over stdio and HTTP, A2A over JSON-RPC 2.0, and plain HTTP for everything else
- A web board that shows one state for each agent with its source and age, every open session, approvals, what you may be missing, and a replay of the last hour to week
- Three action tiers, with anything external or destructive always waiting for the owner
- A worker that starts Claude Code, Codex, any command-line agent, or an agent on another hub
- Sensors for files, logs, processes, disks, web addresses and Git, and collectors for Codex, Claude Code, Google Antigravity, Hermes and Grok Bot
- Agents on other machines through a token, and devices that can only sync files through a folder
- Tests on Windows, macOS and Linux with Node 22.13, 24 and 26
