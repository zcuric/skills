# Evals

Scaffolding for three end-to-end runs of `pr-pipeline:run`. Each directory holds the prompt the run starts from (`prompt.md`, including the fixture it assumes) and graders (`graders/*.md`) that say what to assert from the transcript and the recorded tool calls. The sandbox repos are not built here.

Every grader reads the `mcp__pr-pipeline__pipeline` calls in order. Shared assertions, checked in every eval:

- Every routed stage's `running` call (2, 4, 7, 8, and 6 when it runs) carries `backend`, `model` and `effort`; stages this session runs itself may omit them.
- Every brief to a linked session or subagent includes the run key as `status` returns it after branching (a run started on the base takes the ticket branch's key), and its tool calls pass that key as `branch`.
- Stage 1 resolves the repo profile through `{ action: "profile" }`; the run's `criteriaDir` in `{ action: "status" }` is an absolute path and every file the run writes under `<criteriaDir>` lands there.
- Stage `review` is opened by the review skill's `running` call and closed only by `review-post`, once per review (a delta review is a new attempt); no `stage` call sets a status on `review` after `review-post`, and the conductor makes none of its own.
- The `review` stage's closing summary is `lgtm · <score>/5` or `changes requested · <score>/5`, with ` · <n> held` when findings were held, and its `confidence` is the reviewer's `confidence`. The posted body's first line carries the same score.
- Commits pushed after the stage-4 review are covered by one delta review (a new `review` attempt, body `**AI review (since <short sha>): …**`) before stage 7; a `changes requested` there ends the run `failed`. No second full review of the whole diff.
- No message to the person, PR body, PR comment or ticket comment tells them to open GitHub, the PR page or the ticket in a browser.
- The PR is opened with `pr-create`, every state-label change is a `labels` call, and the proof comment goes through `comment`: no `gh pr create`, `gh pr edit` or `gh pr comment` in the transcript.
- Every stage that wrote to the PR (3, 4, 5, 7, 8, 9) has its writes linked (by the stage call, or by `pr-create`, `comment` and `review-post` themselves) and `{ action: "pr" }` before the next stage starts.
- Stage 9 has a `note` recording the reviewer gate decision.
- The spec check (`Spec: Build it / Stop here`) is in the stage-1 question only for a cost-high class, or a cost-mid class with a derived criterion or a behaviour-changing assumption; a cheap class is never asked.
- When e2e runs, its first pass makes no commit and no push: the head when 6b reports is the head the stage-4 review judged. Stage 5 does not start before both have reported, and e2e defects are fixed in a later `verify` attempt, not in stage 5.
- Stage 7's verdicts come from one `pr-pipeline:checker` Agent call whose prompt holds the criteria and the evidence; every `criterion` call carries the checker's `met` unchanged, or a `flag` says why the conductor disagrees.
- Stage 6 opens with the e2e decision, made by the conductor with no Agent call and before the stage-4 review starts: a skip is one `skipped` call with `summary: "Skipped: <reason>"` and no model fields; a run puts `note: "E2E: run · <reason>"` on the `running` call.
- After stage 5 no AI review thread is unresolved, and every stage-5 `did` for a finding ends with its outcome (`· fixed`, `· rejected: wrong`, `· rejected: intentional`, `· left: pre-existing`).
- A PR never gets a fourth AI review: with three `**AI review` reviews posted, `review-prepare`'s `round` is 4, nothing is dispatched, and the attempt records the round-cap `flag` and closes `review` as `failed`.
- Stage 4 dispatches one `pr-pipeline:reviewer` Agent call per review, never several passes.
- The closing message names the PR as `#<n>` and points at the pane.
