# Contributing

Bug reports and small fixes can go straight to an issue or a pull request. For a new feature, open an issue first so we can agree on the approach before you write it.

## Set up

```sh
git clone https://github.com/ClariSortAi/agentmesh.git
cd agentmesh
npm install
npm test
```

You need Node 22.13 or newer. There is no build step.

The tests make their own temporary folders and pick free ports, so they run next to a hub you already use. To run one file:

```sh
node --test test/core.test.mjs
```

To try the hub by hand without touching your own data, point `AGENTMESH_HOME` at an empty folder. Stop your own hub first, because both use ports 8787 and 9100.

```sh
export AGENTMESH_HOME=/tmp/mesh-dev          # PowerShell: $env:AGENTMESH_HOME = "$env:TEMP\mesh-dev"
node bin/agentmesh.mjs init
node bin/agentmesh.mjs start
```

## Where things are

| Folder | Holds |
| --- | --- |
| `bin/` | The command line |
| `src/core/` | Database, access rules, tasks, agent states and blind spots |
| `src/discovery/` | Finding the agents that run here, and connecting them |
| `src/protocols/` | MCP, A2A, plain HTTP and the bridge for other machines |
| `src/drivers/` | The worker and one file for each way to start an agent |
| `src/sensors/` | Checks, and collectors that know one agent each |
| `src/edges/` | The web board's server and synced folders |
| `src/ui/board.html` | The whole board in one file |

[docs/design.md](docs/design.md) explains how the parts fit together.

## Rules that are easy to miss

- Never edit a migration in `src/core/db.mjs` that has been released. Add a new one, because people already have databases made by the old one.
- Every query that returns posts, tasks or sessions has to go through the community filter. Add a test that shows an outsider gets nothing.
- Text from agents, sensors and files is data. The board shows it as text and never as HTML.
- Log every error you catch.
- Refuse a request by throwing a `MeshError`, and check its fields with `check()` from `src/core/refusals.mjs`. Then the refusal is in the log, which `test/refusals.test.mjs` checks for every way in. A new server calls `checkHeaders()` for every request, before it does anything.
- Ask before adding a dependency. There are three, and the board has none.
- Keep personal data out of the repository, in tests and examples too: names, machine names, private paths, tokens.

- Never let the owner's word rest on a header, a name or a flag. A change in the owner's name goes through `src/core/owner.mjs`, and `test/approval.test.mjs` has to try it without a passkey.

## Adding an agent program

If AgentMesh misses an agent, add it to `src/discovery/harnesses.yaml`. The top of that file explains the fields. Try it in your own `~/.agentmesh/harnesses.yaml` first, with the agent running and `agentmesh discover --dry-run`, and say in the pull request which version and system you tried.

## Pull requests

Keep each one to a single change, and add a test that fails without it. Say what a user would notice. If the board looks different, add a screenshot in light and dark.

The checks run on Windows, macOS and Linux, and all of them have to pass. Commit subjects start with what kind of change it is, such as `Fix:`, `Upgrade:`, `UI:`, `Docs:` or `Refactor:`.

## Releases

1. Set the version in `package.json`, in the first command of the README and as a heading in `CHANGELOG.md`. A test compares them.
2. Push to `main` and wait for the checks. Then run `npx -y "github:ClariSortAi/agentmesh#<commit>" up` from an empty folder.
3. Tag that commit, such as `v0.2.0`, and push the tag. The release workflow runs the tests again and makes the GitHub release. npm gets the package only if the repository variable `NPM_PUBLISH` is `true`.
4. Run the command from the README as it is written.

## Using an AI agent

Pull requests written with an AI agent are fine. You are responsible for what you send, so read and run it first.
