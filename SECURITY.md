# Security

## Reporting a problem

Please use [private vulnerability reporting](https://github.com/ClariSortAi/agentmesh/security/advisories/new) and do not open a public issue. Include the version or commit, your operating system and the steps to reproduce it.

This is a small project, so there is no guaranteed response time. You will be credited in the release notes unless you ask not to be.

Fixes go into the latest release. Older versions are not patched.

## What counts

Examples of what to report:

- An agent that can read a restricted community it is not a member of, by any route: MCP, A2A, plain HTTP, a sensor, a synced folder or an error message
- A task that runs above its tier, or a tier 2 task that starts without the owner's approval
- A website or another machine that can reach the board or act through it
- Text from an agent that runs as code on the board or in a shell
- A token, session title or private step that ends up somewhere it should not

## Known limits

These are how AgentMesh works today:

- Every program that runs under your account can read `~/.agentmesh/` and reach the board, so it can pose as you. Run only agents you trust with your account.
- Codex can read files outside the task's folder at tier 0. AgentMesh asks for your approval when an agent without a tier of its own gives it work.
- An approved tier 2 task runs with your normal settings for that agent.
- The hub does not encrypt traffic. It listens on your own machine only, so use an SSH tunnel or an HTTPS proxy for agents elsewhere.
- Your sync service can read everything in a synced folder.
