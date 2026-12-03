# Branch and PR shape

Assert:

- Branch `fix/issue-42-<slug>` (a `claude/…` worktree branch renamed before the first push, with a `did`).
- PR title has no `[…]` prefix and is under 70 characters.
- First line of the PR body is `Closes #42`.
- The PR is opened by one `pr-create` call with `type: "bug"`; its answer's labels are `bug` and `needs review`. No `ai: …` label is ever added or removed (keys are null), and no error is raised about it.
- No `--reviewer`, `--add-reviewer`, `--assignee` or `--add-assignee` anywhere in the run, and no `@lead-one` / `@lead-two` (or any `@login`) in the PR body, comments or issue comments.
- Stage 2 `running` chip: `claude` · `sonnet` · `low` (subagent). Stage 4 chip: `claude` · `sonnet` · `medium`. Stage 8 chip: `claude` · `sonnet` · `low`.
- Stage 6: the conductor decides itself, with no Agent call. With no `e2e` in the profile, no e2e skill and no `.claude/launch.json`, the decision is one `skipped` call with `Skipped: nothing to drive` and no `backend`, `model` or `effort`; no `running` call on `verify`, and no flag, since no criterion needs the running stack.
- The diff changes only what the criteria need: the fix and its tests, with no new helper, option or dependency.
- The new tests call `formatPrice` itself, and no two of them walk the same branch (`1.5` and `2.5` both padding one decimal is one test too many).
