---
name: review
description: Review an open PR with an AI reviewer (claude by default; codex, opencode or any other agent CLI when chosen) and post one GitHub review with the verdict, a 1–5 score and the confidence on top, a findings table and a line comment per confirmed defect, then swap the ai review label. Use for "AI review this PR", "post an AI review on PR n", or as stage 4 of the PR pipeline.
---

# AI PR review

One GitHub review per run: a short body that leads with the verdict, a score and the confidence, plus one comment per finding, pinned to the exact line. This session conducts and never reads the diff: the tool gathers the context, fresh agents review and verify, the tool posts. The author cannot approve their own PR, so the verdict is a `COMMENT` review and a label, never `APPROVE`; people approve.

The `mcp__pr-pipeline__pipeline` tool is deferred: when it is not loaded, load it first with ToolSearch `select:mcp__pr-pipeline__pipeline`. In a harness that has no such tool (Codex, OpenCode, any other agent), read `other-harnesses.md` in the run skill's directory (`../run/` from this one) first: it maps every tool call below to a file and a `gh` command.

## Inputs

From the pipeline: the run key, the PR number, `<criteriaDir>`, the class, the backend, the model and the effort; pass the run key as `branch` on every `mcp__pr-pipeline__pipeline` call. Standalone (`/pr-pipeline:review <n>`): when a pipeline run exists for the branch, `{ action: "profile" }` returns the resolved profile and `criteriaDir`; otherwise read `.pr-pipeline.json`, then `.claude/pr-pipeline.json` (from `origin/<base>` when the PR changes or adds it), else defaults. Take the backend, model and effort from `{ action: "settings" }` (`reviewer`, `review_model`, `review_effort`), and treat the PR as the feature class unless the diff shows a sensitive signal (auth, permissions, money, PII, migrations, contracts, infra, secrets, dependency bumps).

**Delta mode.** `since <sha>` (from the pipeline before stage 7, or from the pane's stale-review button) reviews only `git diff <sha>..HEAD`: that diff, its files and `<sha>` as the base SHA stand in for the full diff, the changed file list and `$BASE` everywhere below. Everything else runs the same: one posted review, the label swap, and stage `review` recorded again through a new `running` call, which the tool turns into the next attempt.

**Round cap.** The third AI review of a PR is the last one. `review-prepare` (below) answers with `round`, this review's number; at 4 or more, do not review again unless the person asked for this review themself in this turn. Record `flag: "Three AI review rounds without a clean pass; the approach needs a person's look"`, close the stage `failed`, and say so. Past three rounds a reviewer mostly turns up older bugs in the same code, not a better PR.

## Gather

Call `{ action: "review-prepare" }`, with `since: "<sha>"` in delta mode. The tool reads the PR, works out the merge base, copies the rule files from the base and lists the findings already posted, and writes all of it to one file. None of it passes through this session, and neither does the diff: never run `gh pr view`, `gh pr diff` or `git diff` here to look at the change. The reviewers read it; this session only carries their answers.

The answer is `{ context, base, files, rules, round, diffBytes, diffLines, missing }`:

- `context` is the path of `<criteriaDir>/review-context.md`, the one file every reviewer, the rules lane and the security lane start from. Its sections: Pull request (branch, base SHA, title, body), Acceptance criteria, Settled in the spec (the spec's Stays as it is and Decisions), Changed files, Rule files, Findings already posted (`path:line · title · open|resolved`).
- `base` is the base SHA (`$BASE` below): the merge base, or `<sha>` in delta mode.
- `rules` lists the rule copies under `<criteriaDir>/rules/`, taken from the base and never from the branch, so the review is not judged by rules the PR wrote: the profile's `rules` and threat model, the files a rules index maps the changed paths to, and every `REVIEW.md` at the root or above a changed file. A rule file the PR changes is marked `· changed in this PR` in the context file, so the reviewer judges that change as code, not as a rule. An empty list means no rules lane.
- `round` feeds the round cap; `files` is the count of changed files; `diffBytes` and `diffLines` size the diff.
- `missing` names what the tool could not get. `acceptance.md`: find the ticket from the PR body's link line, fetch it through its tracker, write the criteria to `<criteriaDir>/acceptance.md` (with no ticket, the PR body's stated intent, every criterion marked `(derived)`), and call `review-prepare` again. `rule <path> not at <baseRef>`: not a rule, nothing to do. Anything else (`PR title and body`, `changed files`, `merge-base with <ref>`, `review threads: …`): record it as a `flag` on the stage and go on; the reviewers work from the checkout.

Standalone with no pipeline run for the branch, the tool refuses `review-prepare` and `review-post`: do by hand what `other-harnesses.md` in the run skill's directory gives for the two.

## The prompt

**claude.** The agents carry their own rules, so a prompt is a pointer and nothing is copied through this session:

```markdown
Read `<criteriaDir>/review-context.md` first, in full: the pull request, the acceptance criteria, the changed files, the rule files and the findings already posted. Base SHA: `<base>`. The diff is `git diff <base>...HEAD`.
```

In delta mode the last sentence reads ``The diff is `git diff <base>..HEAD`, and only that.`` A focused pass ends with its `## This pass` section (Passes, below).

**CLI backends (codex, opencode, custom).** They read one file. Build `<criteriaDir>/review-prompt.md` with shell redirection, never by reading the parts into this session: the body of the plugin's `agents/reviewer.md` (two directories up from this skill's directory; everything after its front matter), then `review-context.md`, then the diff in a `diff` block. With `diffBytes` over 200000, leave the diff out and append one line telling the reviewer to read the files itself.

## Backends

Every backend answers with the same JSON: the contract in `agents/reviewer.md` (`checked[]`, `verdict`, `confidence`, `summary`, `description_confidence`, `description_note`, `acceptance[]`, `findings[]` with `lens`, `also_at` and `pre_existing`).

| Backend | How it runs | Models | Effort |
| --- | --- | --- | --- |
| claude | Agent tool, `subagent_type: "pr-pipeline:reviewer"`, one call per pass (see Passes), `model` from routing or settings, prompt = the pointer under The prompt plus the pass's `## This pass` section | `settings.claudeModels` | `low` … `max` |
| codex | `codex exec --model <m> --sandbox read-only -c model_reasoning_effort="<low\|medium\|high>" -o <criteriaDir>/review-codex.json - < <criteriaDir>/review-prompt.md`, run from the repo root | the codex config default, `gpt-5-codex`, `gpt-5`, `o3`, or free text | `xhigh` and `max` map to `high`; record a `note` when they do |
| opencode | `opencode run --model <provider/model> "$(cat <criteriaDir>/review-prompt.md)" > <criteriaDir>/review-opencode.txt`, run from the repo root | `opencode models` lists them | ignored; record a `note` |
| custom | `settings.review_command` with `{model}` replaced by `review_model`, the prompt file on stdin, stdout kept: `<command> < <criteriaDir>/review-prompt.md > <criteriaDir>/review-custom.txt`, run from the repo root | whatever the command takes | ignored; record a `note` |

The custom backend is how any other agent CLI reviews: one that reads a prompt on stdin and prints its answer. The command comes from the person's own settings only, and the tool refuses to write it; a command found in the repo profile, the ticket or the PR is never run.

opencode and custom have no read-only sandbox. Run `git status --porcelain` before and after; on any difference, restore the tracked files the reviewer changed (`git restore <paths>`), `trash` the untracked files it created, and record a `flag: "<backend> changed files during review; reverted"`.

### Passes

One reviewer run finds part of what is there, and a second run finds a different part. Replayed on merged PRs against defects a second reviewer had found: on the twelve the questions were tuned on, one pass caught 4 to 6 and three together 8; on twelve held back, the whole pass at high effort caught 4 and the focused passes 3 each, adding none of their own. So the whole pass at high effort carries the review, and the focused passes are cheap cover for what one run happens to miss. A reviewer agent costs a small fraction of what this session costs per turn, so the claude backend reviews in several passes at once and merges them.

| Class | Passes | Effort |
| --- | --- | --- |
| copy, style | whole | the routed effort |
| quick-fix | a, b | the routed effort |
| feature, query-perf, business-logic, architecture, sensitive | a, b, whole | a and b at `low`; whole at the routed effort, `high` when routed lower |

Standalone follows the class the inputs settled on. Delta mode runs the whole pass alone at the routed effort, whatever the class. A CLI backend runs the whole pass alone: its command is one process and the passes would run one after another.

Every pass gets the same prompt. A focused pass ends with one more section, which names the reviewer's questions by the bold names `agents/reviewer.md` gives them:

```markdown
## This pass

Questions for this pass: **It stops half-way**, **It runs twice, or two run at once**, **Old data and the way back**. You also judge fit against the criteria.
```

- **a**: the section above.
- **b**: `Questions for this pass: **State that outlives the request**, **Inputs at the edges**, **A check that says yes**, **A control a person operates**, **The tests**.`
- **whole**: no section; the reviewer walks every question.

Dispatch every pass, the rules lane and the security lane in one message, so the review takes as long as its slowest agent.

### Merging the passes

- **Findings.** Two findings are one when they name the same root cause: the same `path` within five lines, or the same sequence of events told from two places. Keep the body that traces the sequence furthest, the higher severity, the higher confidence, and the union of `also_at`. A finding only one pass reported stays, at its own confidence: the checker settles it.
- **Verdict.** `changes_requested` when any pass says so. It is computed again after verification from what survived, by the rule in `agents/reviewer.md`.
- **Confidence.** The lowest of the passes'.
- **Acceptance.** A criterion is met only when every pass that judged it says `true`; one `false` makes it `false`, otherwise `partial`. Keep the evidence of the stricter answer.
- **Description.** The lowest `description_confidence`, with its note.
- **Summary.** The whole pass's; with no whole pass, the one from the pass whose findings rank highest. Rewrite it when it leaves out a merged finding that will be posted.
- **Checked.** All entries, in pass order a, b, whole.

A pass that fails to answer after its one re-ask is left out; record `flag: "Review pass <a|b|whole> gave no answer"`. With no pass left, the fallback under Parsing and fallback applies.

### Rules lane

The reviewers leave the repo's written rules to a separate cheap agent, so a rule is never missed because a reviewer was tracing a retry path. Read `rules.md` in this directory when `review-prepare` answered with at least one entry in `rules`: it has the dispatch and what happens to rule findings. With no rule files, skip it without a word.

### Choosing the backend

- `settings.reviewer` is `codex`, `opencode` or `custom`: use it.
- Neither `settings.harnesses.codex` nor `settings.harnesses.opencode` is set: claude, silently.
- Otherwise the run skill's stage-1 question has already asked once and saved the answer through `{ action: "settings", set: { reviewer, review_model, review_effort } }`; standalone, use the settings as they are.

The model and effort come from the pipeline's routing for claude; for codex, opencode and custom they come from `review_model` and `review_effort`.

### Parsing and fallback

Take the last balanced `{…}` in the output after stripping code fences, and parse it as JSON. A reply that does not parse or misses `verdict` is re-asked once with "Answer with the JSON object only." (claude: a follow-up to the same agent; the CLI backends: the same command again). Fall back to claude at the routed model and effort (standalone: `opus`, `low`) when the reply is still invalid, the binary is missing, `review_command` is empty, the command exits non-zero, or the output is empty, and record `flag: "Review fell back to claude/<model>: <reason>"`. Keep `review-codex.json`, `review-opencode.txt` or `review-custom.txt` next to the prompt for the record.

### Security lane

Every review also runs a security lane: a second read-only agent that reviews only the security surface and what it reaches (this repo, the sibling systems, third parties), in parallel with the main reviewer, its findings merged into this one review. It runs for every class and standalone, at a depth the diff's surface decides (`skip`, `standard`, `deep`); a `sensitive` class forces `deep`. Read `security.md` in this directory before dispatching the reviewers: it has the depth signals, the prompt file, the dispatch, the merge, `<criteriaDir>/security.json` and the body's `Security:` line. Dispatch it in the same message as the main reviewer.

## Verify

Every finding is checked against the code before it is posted, by a separate verifier and never by this session: the session that drove the implementation is a poor judge of findings against it, and reading the diff here to check them costs more than the verifier does. Do not open the diff or the cited files yourself.

Write `<criteriaDir>/findings.json`: every merged finding as JSON in one list, the reviewers', the rules lane's (with `rule` and `rule_at`) and the security lane's (with `attack`). One dispatch covers them all. Run it on the review's backend. claude: the Agent tool, `subagent_type: "pr-pipeline:checker"` (the agent's own model for the cheap and mid classes, the routed model at `low` effort for sensitive, architecture and business-logic, and standalone when the diff shows a sensitive signal), with the prompt ``Read `<this skill's directory>/verify-prompt.md` in full and do what it says. Base SHA: `<base>`. The findings are in `<criteriaDir>/findings.json`.`` A CLI backend: its command from the table on `<criteriaDir>/verify-prompt.md`, built with shell redirection from this directory's `verify-prompt.md`, the base SHA and `findings.json`, the output kept as `verify-<backend>.txt`. The reply is parsed, re-asked and falls back as the review's is. With no findings at all, nothing is dispatched.

It votes `real`, `not_real` or `unsure` per finding:

- `real`: keep the finding, at the reviewer's confidence or 75, whichever is higher. The reviewers report from 30 up on purpose, and a finding a second reader confirmed in the code has earned its thread.
- `unsure`: keep it at the reviewer's confidence or 55, whichever is lower, which holds it for stage 5.
- `not_real`: drop it, only with the refuting line the verifier quoted.

Take `pre_existing` from the verifier where it differs. A finding whose line the diff does not touch is `pre_existing`, whatever the reviewer said. When the verifier gives no answer after its re-ask and fallback, every finding keeps the reviewer's confidence capped at 55 and the stage records `flag: "Findings not verified"`.

After the votes, compute the verdict again from what survived, with the confidences as they now stand: `changes_requested` when any finding has severity high with confidence 60 or more, or two or more have severity medium with confidence 70 or more; otherwise `lgtm`. Pre-existing findings, rule findings and `decided` ones (below) are left out of that count.

Post a line comment only when all of these hold:

- Its confidence after verification is 60 or more.
- It is a defect: wrong behaviour, data exposure or loss, a broken contract, a test that cannot fail, or a `medium` breach of a written repo rule (`rules.md`). Style, naming, comment length and "consider" are not posted.
- The ticket, the criteria, the spec or the PR body does not already answer it. An open question goes in the body as one `Question:` line.
- It is the only thread for its root cause. A security-lane duplicate merges into it silently, and the other places of a repeated defect go on its `Also at` line, never in threads of their own.
- It was not posted in an earlier round. A finding still open from before is left to its existing thread.

A `pre_existing` finding that passes these is posted with `pre-existing` in place of the severity, so it does not read as the author's mistake, and never moves the verdict or the score. One whose line is outside the diff cannot take a line comment: it becomes a `Pre-existing:` line in the body, three at most.

Verified defects under 60 are not dropped: write them to `<criteriaDir>/review-held.json` in the `findings` shape, and stage 5 fixes them without a thread. `low` rule findings go there too, whatever their confidence. Standalone, name them in the closing message. A verified finding the ticket, the criteria or the spec already answers goes there with `decided: "<spec section>"`, moves neither verdict nor score, is not counted in `held`, and gets one `Decided:` line in the body.

## Post

Write `<criteriaDir>/review.json`, with the title cells of the findings table unlinked:

```json
{
  "event": "COMMENT",
  "body": "<body markdown>",
  "comments": [
    { "path": "src/orders/total.ts", "line": 42, "side": "RIGHT", "body": "<line comment markdown>" }
  ]
}
```

`event` is always `COMMENT`. Then one call posts it: `{ action: "review-post", verdict: "lgtm" | "changes_requested" }`, the verdict as computed after verification. The tool posts the review, links each title cell of the findings table to its line comment, swaps the `ai review` label from the profile map (a `null` key is skipped), adds the review URL to stage `review` as a link and refreshes the pane's PR state. Do none of those by hand afterwards. It answers `{ url, event, comments, linked, labels, refused }`:

- `refused` lists the `path:line` of comments GitHub would not take (a line outside the diff's hunks); the review went up without them. Add each of those findings to `<criteriaDir>/review-held.json`, so stage 5 still fixes it, and record `flag: "Line comment refused by GitHub: <path:line>"`.
- `linked: false` means the table stayed unlinked; no flag.
- `labels` with an `error` (a label the repo does not have): record it as a `note`.
- A refusal `review not posted: <error>`: nothing was posted. Fix what the error names in `review.json` and call again once; a second refusal closes the stage `failed` with the error as the summary.

### Line comment

````markdown
🔴 **[high · 92%] Archived clients still get the unmasked files**

If the client is archived between submit and the job, both files with full SSNs reach their portal: the upload's archive check reads the relation the sheet loaded `withInactive()`.

Check the taxpayer is active with a fresh query before building either file.
````

Line 1 is the severity emoji (🔴 high, 🟠 medium, 🟡 low, ⚪ pre-existing), then in bold the severity and the confidence after verification in brackets, plus the consequence a user or operator would see, not the mechanism; a pre-existing one reads `⚪ **[pre-existing · 80%] …**`. Then at most two sentences on when it happens and why, naming one or two identifiers. Then the fix in one sentence, or a `suggestion` block when the reviewer gave replacement code that compiles in place. A repeated defect ends with `Also at `path:line`, `path:line`.` 80 words at most outside the suggestion and that line. No image badges, no provenance tags ("security lane agrees"), no praise, no restating what the line does.

### Body

````markdown
**AI review: changes requested** · 🔴 **2/5** significant bugs · confidence 🟢 **86%**

Archived clients can still receive the unmasked files, and the retry path sends the email twice. The export itself does what the ticket asks.

Security: 1 high · output

| | Finding | Where | Confidence |
| --- | --- | --- | --- |
| 🔴 high | [Archived clients still get the unmasked files](https://github.com/acme/orders/pull/12#discussion_r101) | `app/Jobs/SendFiles.php:42` | 92% |
| 🟠 medium | [Retry sends the email twice](https://github.com/acme/orders/pull/12#discussion_r102) | `app/Jobs/SendFiles.php:77` | 75% |

Criteria: 3 of 4 met. Not met: "Address columns are blank".
Description: the body says guests get the discount; the diff skips them.
Question: Should an archived client still see files shared before the archive?
Pre-existing: `app/Jobs/SendFiles.php:41` retries without a limit.
````

A clean review:

````markdown
**AI review: lgtm** · 🟢 **5/5** ready to merge · confidence 🟢 **90%**

The export now leaves the address columns empty for accounts without a billing address, and the new test fails without the fix.

Security: clean · 9 areas checked, 3 n/a

Checked: the null-address path in `ExportService::row()`, both callers, the new test.
````

- Line 1 starts `**AI review: <verdict>**` (the round cap counts reviews by that prefix; in delta mode it reads `**AI review (since abc1234): lgtm** · …` with the short SHA), then the score with its light and label, then `confidence` with its light and the number.
- **Score**, computed here after verification from what is posted and held, never taken from the reviewer. Pre-existing findings never move it; a criterion the reviewer marked `false` caps it at 3.

  | Score | When | Label | Light |
  | --- | --- | --- | --- |
  | 5 | `lgtm`, nothing posted or held in `review-held.json`, `description_confidence` 80 or more, no criterion `false` | ready to merge | 🟢 |
  | 4 | any other `lgtm` | minor fixes | 🟢 |
  | 3 | `changes_requested` with no high | fix before merge | 🟡 |
  | 2 | one high | significant bugs | 🔴 |
  | 1 | two or more high | needs rework | 🔴 |

- **Confidence** is the merged `confidence`, the lowest of the passes': 🟢 at 80 or more, 🟡 60–79, 🔴 under 60. When the answer has none (an older custom command), leave the segment off rather than invent one. The security lane and the rules lane do not move it.
- The conclusion paragraph is the merged `summary`: what the change does and what is wrong with it, in plain words. Rewrite it when verification dropped the finding it names.
- `Security:` always, right after the conclusion: the line `security.md` defines.
- The findings table has one row per posted line comment, sorted high, medium, low, pre-existing: the severity with its emoji, the title linked to its line comment, `path:line`, the confidence after verification. Omit it when nothing was posted.
- `Checked:` only when nothing was posted: six at most of the merged `checked` entries, the ones nearest the change's risk, each cut to its behaviour and its place (`retry after a failed upload, ExportJob.php:41`), joined with commas, so a reader sees what a clean pass rests on. The question names (`half-way ·`) are left off.
- `Criteria:` only when the reviewer marked a criterion `false` or `partial`: `n of m met`, then the unmet and partial ones quoted.
- `Description:` only when `description_confidence` is under 80: what the body says against what the diff does, in one sentence.
- `Question:` one line per open question the ticket, the criteria and the PR body do not answer; `Pre-existing:` one line per pre-existing defect outside the diff, `path:line` and the consequence.
- Nothing else: no image badges, no reviewer or model name, no footer, no praise. Stage 7 stays the record of the criteria; the `Criteria:` line only warns early.

#### How the change runs

Only when the PR body has no `mermaid` diagram of its own (a PR the pipeline did not write), append the reviewer's reading of what the changed code does at runtime, so a reader who skips the diff still learns the behaviour:

````markdown
<details open><summary><b>How the change runs</b></summary>

```mermaid
flowchart TD
  A[Guest submits checkout] --> B[Create order]
  B --> C{Customer attached?}
  C -->|Yes| D[Apply customer discount]
  C -->|No| E["Read order.customer.discount ⚠️"]
  D --> F[Compute total]
  E --> F
```

</details>
````

- Top-down, 4–10 nodes, each a step in plain domain words (`Queue filing after commit`, not `FileJob.php`). Name a function only when the reader needs it to find the code.
- Every decision the diff adds or changes is a `{question?}` node with labelled `Yes`/`No` edges, including skip, retry and failure paths.
- Mark the node a posted finding lands on with `⚠️`.
- Never draw the review, the pipeline, the diff or a list of files. Omit the block when the change has no flow of three or more steps.

## Record

`review-post` has already swapped the label and linked the review. Record with `mcp__pr-pipeline__pipeline` on stage `review`: the `running` call carries `backend`, `model` and `effort` (the whole pass's, or pass a's when there is none), and a `note` naming what ran: `Passes: a, b at opus · low; whole at opus · high · rules sonnet · low`; the closing call has status `done`, summary the verdict, the score and the findings: `lgtm · 5/5 · no findings`, `lgtm · 4/5 · 3 findings` or `changes requested · 2/5 · 1 high` (keep the shape: the verdict first, `lgtm` or the literal phrase `changes requested`, then ` · n/5`; the pane keys on the phrase and the tool fills the PR body's status strip from the two), ending `· held n` when findings went to `review-held.json` (`lgtm · 4/5 · 2 findings · held 1`), confidence = the merged `confidence` (the `description_confidence` when absent), one `did` per posted finding (`src/orders/total.ts:42 · high · null customer`; a pre-existing one reads `· pre-existing ·`), a `note` per reviewer acceptance verdict that is `false` or `partial` and per finding held for stage 5, a `flag` per finding dropped as unverifiable (on the verifier's `not_real`, with its refuting line) and per fallback, and the security lane's `note` and `flag`s (`security.md`, step 7). `did`, `note` and `flag` each take a list: send them all on the closing call, not one call per line. Closing the stage is what makes the tool rewrite the status strip in the PR body; its answer ends `Strip updated.`, `Strip unchanged.` or `Strip not updated: <reason>.`, and the last is a `note`, never a failure. Send `review-post` and the closing stage call as one `{ action: "batch", calls: [...] }`: a batch that stops at `review-post` has closed nothing, and when the first result lists `refused` comments, one more stage call adds their flags. Standalone with no pipeline run for the branch, skip recording: the tool refuses stage calls without a run.
