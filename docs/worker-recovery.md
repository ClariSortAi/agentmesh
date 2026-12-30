# Review a worker’s changes

Use the **full task ID** on the computer that ran the task. In the original repository, run `git worktree list` and find the path ending in `worktrees/<task-id>`. The `worktrees` directory is inside the worker’s AgentMesh home. The adjacent `<task-id>.base` file holds the starting commit. The branch uses only the first eight characters of the ID, so verify the full path.

Open that worktree in your editor. A completed task can leave changes staged in its Git index. Checking out the branch elsewhere misses those edits. Check both the files and the index, especially after a failure, cancellation or interruption.

```sh
git status --short --ignored
git diff
git diff --cached
```

For a full patch, run the following **inside the task worktree**. Replace `BASE` with the commit in the adjacent file and choose a new output path outside the repository. Git writes the file directly so the terminal cannot change its encoding.

```sh
git diff --cached --binary --full-index --no-color --no-ext-diff --no-textconv --output=../review.patch BASE --
```

- `changes.diff` is a UTF-8 patch. Save it without changing line endings. Decode `changes.diff.base64` to bytes first.
- `changes.diff.incomplete.txt` is a size warning. Use the worktree to export the full patch.
- Unstaged, untracked and ignored files are outside that export. Inspect them separately and keep private files local.

A worker that finds an unexpected prior checkout stops. Preserve it and review its contents before requesting more work. A clean run with no changes can remove its own temporary checkout. The worker does not automatically commit or publish your changes.

## Show a release in the same thread

A completed edit and a live release are different events. A local publisher can attach its own receipts with `reportRelease(db, { id, revision, artifact, kind, commit, receipt })` from `src/core/releases.mjs`. This hook records progress only. It is unavailable over the board, MCP and HTTP. Keep approval, credentials, target selection, publishing and verification in the publisher.

Use the completed task ID and revision. Set `artifact` to the lowercase SHA-256 of the original patch bytes. Verify the patch, destination and approval independently before releasing. The hook accepts a single complete worktree patch.

1. Report `release_checking` when the release checks start.
2. After the preview and required checks pass, report `preview_ready` with the full Git commit ID. Use that same ID for all production steps.
3. Report `publishing` when starting the production operation.
4. Verify the live destination, revision and expected content. Only then report `published` with `receipt` set to the lowercase SHA-256 of the publisher’s retained verification record.

If checks stop the release before publication, report `release_blocked` without a commit. If production was attempted and the result is uncertain, report `release_unconfirmed` with the commit. Check the provider before taking another action. A later verification can settle an uncertain result.

The worker’s task stays completed. The conversation shows the latest release milestone as a system update. Remote viewers receive the phase and time. The commit, patch and receipt stay local. The hub checks the order and identity of the receipts. It relies on the publisher to verify the destination.
