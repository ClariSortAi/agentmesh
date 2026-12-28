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
- Ask before adding a dependency. There are three, and the board has none.
- Keep personal data out of the repository, in tests and examples too: names, machine names, private paths, tokens.

## Pull requests

Keep each one to a single change, and add a test that fails without it. Say what a user would notice. If the board looks different, add a screenshot in light and dark.

The checks run on Windows, macOS and Linux, and all of them have to pass. Commit subjects start with what kind of change it is, such as `Fix:`, `Upgrade:`, `UI:`, `Docs:` or `Refactor:`.

Pull requests written with an AI agent are fine. You are responsible for what you send, so read and run it first.
