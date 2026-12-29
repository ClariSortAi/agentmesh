# Changelog

Versions follow [semantic versioning](https://semver.org). Before 1.0, a minor version may change settings or the protocol, and the entry will say so.

## 0.2.0 (2026-12-29)

- `agentmesh up` sets everything up with one command, also through `npx`: it installs, connects the agents you have, finds the ones that run and opens the board
- **Approvals need your passkey.** Before, any program on the computer could post an approval to the board in your name. Now each one is signed for that task by Windows Hello, Touch ID or a security key, and the worker checks the signature again. Run `agentmesh passkey` once in your own terminal to add yours. Until then nothing can be approved, and tasks that were approved before the update but have not started will fail with a message that says so
- Every request that the board or the hub refuses leaves a line in the hub's log, also over MCP and A2A. A field that claims to be the owner, or asks for a higher tier, is named there as a refused owner claim. The line can repeat a name from the request, such as that of a community, but not its text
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
