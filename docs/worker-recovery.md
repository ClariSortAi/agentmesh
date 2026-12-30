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
