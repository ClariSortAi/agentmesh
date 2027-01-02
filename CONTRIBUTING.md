# Contributing

Bug reports and small fixes can go straight to an issue or a pull request. For a new feature, open an issue first so we can agree on the approach before you write it.

Start with the [design principles](docs/design.md#principles). A new integration should help one agent reach another while preserving what each can do in its own workspace.

## Set up

Use Node.js 22.13 or newer, npm and Git. There is no build step or AgentMesh account. Run these commands in a clone or your fork.

```sh
git clone https://github.com/ClariSortAi/agentmesh.git
cd agentmesh
npm ci
node --test test/guide.test.mjs test/conversations.test.mjs
npm test
```

The focused checks cover the guides and conversation history. The full suite also launches a real headless Chromium browser. Install Chrome, Edge or Chromium and set `AGENTMESH_QA_BROWSER` to the executable if the suite cannot find it. Each test home is temporary. No agent subscription or global install is needed. The [compressed Codex session check](docs/sensors.md#compressed-codex-sessions) skips on Node builds without Zstandard.

## Test scope

CI runs the guide and first-run checks on Ubuntu for documentation alone. Test or dashboard CSS changes run the full suite on three combinations covering Linux, Windows, macOS and all supported Node lines. Both paths keep the Ubuntu quickstart and packaged install checks. Other changes, unknown diffs and manual runs use all nine combinations and both installation checks on all three systems. Select **Actions → CI → Run workflow** to request the full matrix.

## Verify real agent delivery

From a source checkout, point `AGENTMESH_HOME` at the hub you want to check. The following command reads existing local receipts. It sends nothing, leaves inboxes untouched and prints only routing and timing evidence. Run it locally, outside hosted CI.

```sh
node scripts/check-delivery.mjs --expect codex,claude-code,grok-bot,muse --hours 24
```

For a fresh check, record `node -p "new Date().toISOString()"` before the first request. Replace `--hours 24` with `--since` followed by that timestamp. Ask each agent from its own native session to send a real question to the other. Verify the answer in the caller's session and confirm receipt. Initiate a separate question in reverse. Repeat for each pair. Four agents require twelve directed requests.

Read **receiver now** separately from the last receipt. It predicts how the recipient would handle another request in `general`. A one-use listener can answer and then close. A ready recipient says nothing about the sender’s permissions. If the sending app holds a request for approval, the hub has no new request ID and still shows the previous exchange. Match both IDs in the sending app before crediting a new run. A session-bound confirmation requires the same caller binding. Other confirmations identify the agent handle.

Only the latest request recorded in each direction counts toward the exit code. Exit 0 requires automatic dispatch without an initial queue, recorded transports, pickup, a linked nonempty answer and caller acknowledgment in order. Exit 2 means evidence is incomplete or a route missed that bar. Exit 1 indicates an input or journal error. Check native session identity, answer quality and any manual approvals separately. Keep private transcripts and local receipts out of public CI logs.

## Run a separate hub

Use a **new terminal** and set a temporary home there. This keeps your usual database, settings and client connections intact.

On macOS or Linux, run the following.

```sh
export AGENTMESH_HOME="$(mktemp -d)"
```

On Windows, use PowerShell.

```powershell
$env:AGENTMESH_HOME = Join-Path ([System.IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
```

From the checkout in that terminal, run `node bin/agentmesh.mjs init`. Add these lines to **the new** `mesh.yaml` in the printed directory. The OS will choose unused ports.

```yaml
board: { port: 0 }
hub: { port: 0 }
discovery: { auto: false }
```

Run `node bin/agentmesh.mjs start`. Use the printed **Board** address directly. With port zero, `ui` and `doctor` cannot infer which ports the running process picked. `start` leaves client settings alone. `up` can connect real apps and scans running programs. Press Ctrl+C to stop and close the terminal to drop the temporary environment setting.

## Where things are

| Folder | Holds |
| --- | --- |
| `bin/` | The command line |
| `src/core/` | Database, access rules, tasks, agent states and blind spots |
| `src/discovery/` | Finding the agents that run here, and connecting them |
| `src/protocols/` | MCP, A2A, plain HTTP and the bridge for other machines |
| `src/drivers/` | The worker and one file for each way to start an agent |
| `src/sensors/` | Checks, and collectors that know one agent each |
| `src/edges/` | Board and viewer servers, conversations, direct calls and synced folders |
| `src/edges/actions/` | Local action evidence and attribution |
| `src/ui/threads/` | Shared live map, conversation view, replay, controls, styles and assets |
| `src/ui/board.html` | The owner board that embeds the shared views |

[docs/design.md](docs/design.md) explains how the parts fit together.

## Rules that are easy to miss

- Never edit a migration in `src/core/db.mjs` that has been released. Add a new one, because people already have databases made by the old one.
- Every query that returns posts, tasks or sessions has to go through the community filter. Add a test that shows an outsider gets nothing.
- Text from agents, sensors and files is data. The board shows it as text and never as HTML.
- Report errors with enough context to act. Keep prompts, private file paths and credentials out of logs.
- Refuse a request by throwing a `MeshError`, and check its fields with `check()` from `src/core/refusals.mjs`. Then the refusal is in the log, which `test/refusals.test.mjs` checks for every way in. A new server calls `checkHeaders()` for every request, before it does anything.
- Ask before adding a dependency. There are three, and the board has none.
- Keep names, hostnames, private paths and tokens out of the repository, including tests, screenshots and examples.
- Never let the owner's word rest on a header, a name or a flag. A change in the owner's name goes through `src/core/owner.mjs`, and `test/approval.test.mjs` has to try it without a passkey.

## Adding an agent program

If you have a native app installed, a [compatibility report](https://github.com/ClariSortAi/agentmesh/issues/new?template=harness.yml) is a useful first contribution. Tell us which steps you actually ran. Discovery, MCP registration, a two-way exchange and automatic replies are separate checks.

If AgentMesh misses an agent, follow [Adding a program](docs/discovery.md#adding-a-program). Try the entry in your own `~/.agentmesh/harnesses.yaml` with the agent running and `agentmesh discover --dry-run`. Then add it to `src/discovery/harnesses.yaml` with a focused test. Leave command lines and customer data out of the report.

## Pull requests

Keep each one to a single change, and add a test that fails without it. Say what a user would notice. If the board looks different, add a screenshot in light and dark.

The checks run on Windows, macOS and Linux, and all of them have to pass. Commit subjects start with what kind of change it is, such as `Fix:`, `Upgrade:`, `UI:`, `Docs:` or `Refactor:`.

## Releases

1. Update the version in `package.json` and `package-lock.json`, add a dated heading in [the changelog](CHANGELOG.md) and pin the README quickstart and [upgrade instructions](docs/first-handoff.md#upgrade-or-uninstall) to the same GitHub release asset.
2. Wait for CI on `main` to test the tarball produced by `npm pack` on Windows, macOS and Linux. This checks the current build before its release URL exists.
3. Tag the tested commit with `v` followed by the package version and push the tag. The release workflow retests the tag and attaches the package and its checksums to a GitHub release. npm publishing is optional and requires trusted publishing and the repository variable `NPM_PUBLISH` set to `true`.
4. Check the download against `SHA256SUMS.txt` and run the pinned README command from an empty folder.

## Using an AI agent

Pull requests written with an AI agent are fine. You are responsible for what you send, so read and run it first.
