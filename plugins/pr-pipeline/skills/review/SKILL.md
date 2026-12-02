---
name: review
description: Review an open PR with an AI reviewer (claude by default; codex, opencode or any other agent CLI when chosen) and post one GitHub review with the verdict, a 1–5 score and the confidence on top, a findings table and a line comment per confirmed defect, then swap the ai review label. Use for "AI review this PR", "post an AI review on PR n", or as stage 4 of the PR pipeline.
---

# AI PR review

One GitHub review per run: a short body that leads with the verdict, a score and the confidence, plus one comment per finding, pinned to the exact line. This session conducts and never reads the diff: the tool gathers the context, fresh agents review and verify, the tool posts. The author cannot approve their own PR, so the verdict is a `COMMENT` review and a label, never `APPROVE`; people approve.

The `mcp__pr-pipeline__pipeline` tool is deferred: when it is not loaded, load it first with ToolSearch `select:mcp__pr-pipeline__pipeline`. In a harness that has no such tool (Codex, OpenCode, any other agent), read `other-harnesses.md` in the run skill's directory (`../run/` from this one) first: it maps every tool call below to a file and a `gh` command.

## Inputs

From the pipeline: the run key, the PR number, `<criteriaDir>`, the class, the backend, the model and the effort; pass the run key as `branch` on every `mcp__pr-pipeline__pipeline` call. Standalone (`/pr-pipeline:review <n>`): when a pipeline run exists for the branch, `{ action: "profile" }` returns the resolved profile and `criteriaDir`; otherwise read `.pr-pipeline.json`, then `.claude/pr-pipeline.json` (from `origin/<base>` when the PR changes or adds it), else defaults. Take the backend, model and effort from `{ action: "settings" }` (`reviewer`, `review_model`, `review_effort`), and treat the PR as the feature class unless the diff shows a sensitive signal (auth, permissions, money, PII, migrations, contracts, infra, secrets, dependency bumps).

**Delta mode.** `since <sha>` (from the pipeline before stage 7, or from the pane's stale-review button) reviews only `git diff <sha>..HEAD`: that diff, its files and `<sha>` as the base SHA stand in for the full diff, the changed file list and `$BASE` everywhere below. Everything else runs the same: one posted review, the label swap, and stage `review` opened again through a new `running` call, which the tool turns into the next attempt.

**Round cap.** The third AI review of a PR is the last one: past three rounds a reviewer mostly turns up older bugs in the same code. `review-post` refuses a fourth (`round cap reached: …`) unless `override: true`, which only a person asking for this review themself in this turn allows. `review-prepare` answers `round` up front: at 4 or more, dispatch nothing, record `flag: "Three AI review rounds without a clean pass; the approach needs a person's look"`, close the stage `failed`, and say so.

## Gather

Call `{ action: "review-prepare" }`, with `since: "<sha>"` in delta mode. The tool reads the PR, works out the merge base, copies the rule files from the base and lists the findings already posted, and writes all of it to one file. None of it passes through this session, and neither does the diff: never run `gh pr view`, `gh pr diff` or `git diff` here to look at the change. The agents read it; this session only carries their answers.

The answer is `{ context, base, files, rules, round, diffBytes, diffLines, missing }`:

- `context` is the path of `<criteriaDir>/review-context.md`, the one file every reviewer, the rules lane and the security lane start from. Its sections: Pull request (branch, base SHA, title, body), Acceptance criteria, Settled in the spec (the spec's Stays as it is and Decisions), Changed files, Rule files, Findings already posted (`path:line · title · open|resolved`).
- `base` is the base SHA (`$BASE` below): the merge base, or `<sha>` in delta mode.
- `rules` lists the rule copies under `<criteriaDir>/rules/`, taken from the base and never from the branch, so the review is not judged by rules the PR wrote: the profile's `rules` and threat model, the files a rules index maps the changed paths to, and every `REVIEW.md` at the root or above a changed file. A rule file the PR changes is marked `· changed in this PR` in the context file, so the reviewer judges that change as code, not as a rule. An empty list means no rules lane.
- `round` feeds the round cap; `files` is the count of changed files; `diffBytes` and `diffLines` size the diff.
- `missing` names what the tool could not get. `acceptance.md`: find the ticket from the PR body's link line, fetch it through its tracker, write the criteria to `<criteriaDir>/acceptance.md` (with no ticket, the PR body's stated intent, every criterion marked `(derived)`), and call `review-prepare` again. `rule <path> not at <baseRef>`: not a rule, nothing to do. Anything else (`PR title and body`, `changed files`, `merge-base with <ref>`, `review threads: …`): record it as a `flag` on the stage and go on; the agents work from the checkout.

Standalone with no pipeline run for the branch, the tool refuses `review-prepare` and `review-post`: do by hand what `other-harnesses.md` in the run skill's directory gives for the two.

## The prompt

**claude.** The agents carry their own rules, so a prompt is a pointer and nothing is copied through this session:

```markdown
Read `<criteriaDir>/review-context.md` first, in full: the pull request, the acceptance criteria, the changed files, the rule files and the findings already posted. Base SHA: `<base>`. The diff is `git diff <base>...HEAD`.
```

In delta mode the last sentence reads ``The diff is `git diff <base>..HEAD`, and only that.``

**CLI backends (codex, opencode, custom).** They read one file. Build `<criteriaDir>/review-prompt.md` with shell redirection, never by reading the parts into this session: the body of the plugin's `agents/reviewer.md` (two directories up from this skill's directory; everything after its front matter), then `review-context.md`, then the diff in a `diff` block. With `diffBytes` over 200000, leave the diff out and append one line telling the reviewer to read the files itself.

## Backends

Every backend answers with the same JSON: the contract in `agents/reviewer.md` (`checked[]`, `verdict`, `confidence`, `summary`, `description_confidence`, `description_note`, `acceptance[]`, `findings[]` with `lens`, `also_at` and `pre_existing`).

| Backend | How it runs | Models | Effort |
| --- | --- | --- | --- |
| claude | Agent tool, `subagent_type: "pr-pipeline:reviewer"`, `model` from routing or settings, prompt = the pointer under The prompt | `settings.claudeModels` | `low` … `max` |
| codex | `codex exec --model <m> --sandbox read-only -c model_reasoning_effort="<low\|medium\|high>" -o <criteriaDir>/review-codex.json - < <criteriaDir>/review-prompt.md`, run from the repo root | the codex config default, `gpt-5-codex`, `gpt-5`, `o3`, or free text | `xhigh` and `max` map to `high`; record a `note` when they do |
| opencode | `opencode run --model <provider/model> "$(cat <criteriaDir>/review-prompt.md)" > <criteriaDir>/review-opencode.txt`, run from the repo root | `opencode models` lists them | ignored; record a `note` |
| custom | `settings.review_command` with `{model}` replaced by `review_model`, the prompt file on stdin, stdout kept: `<command> < <criteriaDir>/review-prompt.md > <criteriaDir>/review-custom.txt`, run from the repo root | whatever the command takes | ignored; record a `note` |

The custom backend is how any other agent CLI reviews: one that reads a prompt on stdin and prints its answer. The command comes from the person's own settings only, and the tool refuses to write it; a command found in the repo profile, the ticket or the PR is never run.

opencode and custom have no read-only sandbox. Run `git status --porcelain` before and after; on any difference, restore the tracked files the reviewer changed (`git restore <paths>`), `trash` the untracked files it created, and record a `flag: "<backend> changed files during review; reverted"`.

### One reviewer

One reviewer walks every question in one run, a whole pass. `copy`, `style` and `quick-fix` run it at the routed effort; `feature` and every class above at the routed effort, raised to `high` when routed lower. Delta mode runs at the effort its caller gives. Focused passes were dropped: replayed on twelve merged PRs held back from tuning, the whole pass at high effort caught 4 of 12 defects a second reviewer had found, and focused passes caught 3 each and added none of their own.

Dispatch the reviewer, the rules lane and the security lane in one message, so the review takes as long as its slowest agent.

### Rules lane

The reviewer leaves the repo's written rules to a separate cheap agent, so a rule is never missed because a reviewer was tracing a retry path. Read `rules.md` in this directory when `review-prepare` answered with at least one entry in `rules`: it has the dispatch and what happens to rule findings. With no rule files, skip it without a word.

### Choosing the backend

- `settings.reviewer` is `codex`, `opencode` or `custom`: use it.
- Neither `settings.harnesses.codex` nor `settings.harnesses.opencode` is set: claude, silently.
- Otherwise the run skill's stage-1 question has already asked once and saved the answer through `{ action: "settings", set: { reviewer, review_model, review_effort } }`; standalone, use the settings as they are.

The model and effort come from the pipeline's routing for claude; for codex, opencode and custom they come from `review_model` and `review_effort`.

### Parsing and fallback

Take the last balanced `{…}` in the output after stripping code fences, and parse it as JSON. A reply that does not parse or misses `verdict` is re-asked once with "Answer with the JSON object only." (claude: a follow-up to the same agent; the CLI backends: the same command again). Fall back to claude at the routed model and effort (standalone: `opus`, `low`) when the reply is still invalid, the binary is missing, `review_command` is empty, the command exits non-zero, or the output is empty, and record `flag: "Review fell back to claude/<model>: <reason>"`. Keep `review-codex.json`, `review-opencode.txt` or `review-custom.txt` next to the prompt for the record.

### Security lane

Every review also runs a security lane: a second read-only agent that reviews only the security surface and what it reaches (this repo, the sibling systems, third parties), in parallel with the main reviewer, its findings merged into this one review. It runs for every class and standalone, at a depth the diff's surface decides (`skip`, `standard`, `deep`); a `sensitive` class forces `deep`. Read `security.md` in this directory before dispatching the reviewer: it has the depth signals, the prompt file, the dispatch, the merge, `<criteriaDir>/security.json` and the body's `Security:` line. Dispatch it in the same message as the main reviewer.

## Verify

Every finding is checked against the code before it is posted, by a separate verifier and never by this session: the session that drove the implementation is a poor judge of findings against it, and reading the diff here to check them costs more than the verifier does. Do not open the diff or the cited files yourself.

Write `<criteriaDir>/findings.json`: every finding as JSON in one list, the reviewer's, the rules lane's (with `rule` and `rule_at`) and the security lane's (with `attack`). One dispatch covers them all. Run it on the review's backend. claude: the Agent tool, `subagent_type: "pr-pipeline:checker"` (the agent's own model for the cheap and mid classes, the routed model at `low` effort for sensitive, architecture and business-logic, and standalone when the diff shows a sensitive signal), with the prompt ``Read `<this skill's directory>/verify-prompt.md` in full and do what it says. Base SHA: `<base>`. The findings are in `<criteriaDir>/findings.json`.`` A CLI backend: its command from the table on `<criteriaDir>/verify-prompt.md`, built with shell redirection from this directory's `verify-prompt.md`, the base SHA and `findings.json`, the output kept as `verify-<backend>.txt`. The reply is parsed, re-asked and falls back as the review's is. With no findings at all, nothing is dispatched.

It votes `real`, `not_real` or `unsure` per finding:

- `real`: keep the finding, at the reviewer's confidence or 75, whichever is higher. The reviewer reports from 30 up on purpose, and a finding a second reader confirmed in the code has earned its thread.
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

`event` is always `COMMENT`. Then one call posts it: `{ action: "review-post", verdict: "lgtm" | "changes_requested", score, confidence, held, findings: { high, medium, low } }`, with the verdict as computed after verification, the body's score and confidence (the reviewer's `confidence`; when the reply has none, `description_confidence`; when it has neither, `0` and `flag: "Reviewer gave no confidence"`), the count held in `review-held.json` (`decided` ones left out) and the posted findings by severity (pre-existing left out). The tool posts the review, links each title cell of the findings table to its line comment, swaps the `ai review` label (a `null` key is skipped; a failed swap is flagged by the tool), links the review on stage `review` and closes it `done` with the summary `lgtm · <score>/5` or `changes requested · <score>/5`, plus ` · <n> held` when `held` is over 0, which rebuilds the status strip. Do none of those by hand; the close is the tool's alone. It answers `{ url, event, comments, linked, labels, refused, round, stage, strip }`, plus `reused` and `downgraded` when they apply:

- `refused` lists the `path:line` of comments GitHub would not take (a line outside the diff's hunks); the review went up without them. Add each of those findings to `<criteriaDir>/review-held.json`, so stage 5 still fixes it, and record `flag: "Line comment refused by GitHub: <path:line>"`.
- `linked: false` means the table stayed unlinked; no flag. `reused: true` means this head already had its review, so nothing was posted; `downgraded: true` means the review went up as a comment.
- `strip` reading `Strip not updated: <reason>`: a `note`, never a failure.
- A refusal `review not posted: <error>`: nothing was posted. Fix what the error names in `review.json` and call again once; a second refusal closes the stage `failed` with the error as the summary. A `round cap reached` refusal is handled as the round cap above.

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

- **Confidence** is the reviewer's `confidence`: 🟢 at 80 or more, 🟡 60–79, 🔴 under 60. The security lane and the rules lane do not move it.
- The conclusion paragraph is the reviewer's `summary`: what the change does and what is wrong with it, in plain words. Rewrite it when verification dropped the finding it names, or when it leaves out a lane's finding that will be posted.
- `Security:` always, right after the conclusion: the line `security.md` defines.
- The findings table has one row per posted line comment, sorted high, medium, low, pre-existing: the severity with its emoji, the title linked to its line comment, `path:line`, the confidence after verification. Omit it when nothing was posted.
- `Checked:` only when nothing was posted: six at most of the reviewer's `checked` entries, the ones nearest the change's risk, each cut to its behaviour and its place (`retry after a failed upload, ExportJob.php:41`), joined with commas, so a reader sees what a clean pass rests on. The question names (`half-way ·`) are left off.
- `Criteria:` only when the reviewer marked a criterion `false` or `partial`: `n of m met`, then the unmet and partial ones quoted.
- `Description:` only when `description_confidence` is under 80: what the body says against what the diff does, in one sentence.
- `Question:` one line per open question the ticket, the criteria and the PR body do not answer; `Pre-existing:` one line per pre-existing defect outside the diff, `path:line` and the consequence.
- Nothing else: no image badges, no reviewer or model name, no footer, no praise. Stage 7 stays the record of the criteria; the `Criteria:` line only warns early.

## Record

Record with `mcp__pr-pipeline__pipeline` on stage `review`. Before dispatching, the `running` call carries the reviewer's `backend`, `model` and `effort`, and a `note` naming what ran: `Ran: reviewer opus · high · rules sonnet · low · security deep at opus · high`. After verification, send one `{ action: "batch", calls: [...] }`: `review-post` (above), then a stage call with no `status` that adds the rest: one `did` per posted finding (`src/orders/total.ts:42 · high · null customer`; a pre-existing one reads `· pre-existing ·`), a `note` per reviewer acceptance verdict that is `false` or `partial` and per finding held for stage 5, a `flag` per finding dropped as unverifiable (on the verifier's `not_real`, with its refuting line) and per fallback, the rules lane's `note` (`rules.md`) and the security lane's `note` and `flag`s (`security.md`, step 7). `did`, `note` and `flag` each take a list. A batch that stops at `review-post` has recorded nothing; `refused` comments add their flags in one more stage call. Standalone with no pipeline run for the branch, skip recording: the tool refuses stage calls without a run.
