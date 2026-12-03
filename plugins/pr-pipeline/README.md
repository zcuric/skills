# pr-pipeline

Hand it a ticket and it takes the work all the way to a PR that is ready to merge: it writes the spec, implements, opens the PR, runs an AI review, answers the review, verifies end to end, checks every acceptance criterion and judges the merge risk. Each of those nine stages is recorded in a pane beside the chat, so you and your colleagues can see what was done, what was decided and what needs a human look. The pane also shows the PR itself (checks, review threads, a guarded Merge button), so there is nothing to open on GitHub.

It works with Jira, GitHub issues, Linear, or a task typed in words, in any GitHub repo. It is built for Claude Code; the same stages run in Codex, OpenCode and other agents without the pane (see [Other harnesses](#other-harnesses)).

## Install

```
/plugin install pr-pipeline --marketplace zcuric/skills
```

Needs the GitHub CLI (`gh`) logged in. Jira and Linear tickets need their MCP connector (Linear also works through the `linear` CLI).

To update an installed copy, refresh the marketplace, update the plugin, then restart Claude Code:

```bash
claude plugin marketplace update zcuric
claude plugin update pr-pipeline@zcuric
```

## What you see

- **This session's run**: the run of the checked-out branch, or one this session started, recorded to or opened a PR for. With two or more, a Runs card lists them with repo, branch and current stage. Runs from other sessions sit behind a collapsed `Other open runs · N` row; press one to look at it. Then the run header with ticket, tracker and repo, and the confidence and merge-risk lights. A run follows its branch through `git checkout -b`, `git switch -c` and `git branch -m`.
- **PR without a run**: when the checked-out branch has an open PR, or the session creates one for another branch or repo, the pane follows that PR with just the Pull request and Threads cards, a `Run pipeline on this PR` button and Dismiss.
- **When the pane shows**: it opens when the session has a run or a followed PR, and closes when the session's last one closes, unless you opened it yourself with `/pipeline`. A session with neither gets no pane.
- **Stages header**: stages done, and when the run last updated (its total time once every stage has finished). A run with a stage running and no update for 30 minutes shows "Stalled at <stage>" under Needs attention.
- **Pull request card**: checks, review decision and reviewers, mergeability, and the Merge button once checks, review and risk allow it.
- **Threads card**: unresolved review threads with their diff hunk, a reply box, Resolve, and Fix (hands the thread to the pipeline).
- **Stage rows**: elapsed time, the attempt number when a stage ran again; open one for what the stage did, its warnings, the model that ran it, and for the acceptance stage every criterion with its evidence.
- **Stale review**: commits pushed after the AI review show as `N commits since AI review · proof stale`; press it to have just those commits reviewed.
- **Settings**: `⚙ Settings` at the top opens its own view for the review backend with its model and effort, the tracker, the merge method, where runs stop and the ambition. Each is one click and applies to every run.

## Starting a run

| You type | It runs |
| --- | --- |
| `/pipeline ABC-123` | a Jira (or Linear) ticket |
| `/pipeline #123` | issue 123 in the current repo |
| `/pipeline owner/repo#123` | an issue in another repo |
| `/pipeline <issue or PR URL>` | that issue; a PR URL picks up the open PR from the review stage on |
| `/pipeline "add CSV export to the orders list"` | the task in words, no tracker |
| `/pipeline ABC-123 until=implement` | implement without a PR: spec and local commits, nothing pushed |

Two options may follow any of these: `until=<stage>` stops the run after that stage (`enhance`, `implement`, `pr` for the PR with no AI review, up to `proof`), and `ambition=minimal|open` sets this run's ambition. Saying it works too ("spec only", "no PR"). `/pipeline ABC-123 until=proof`, run from the stopped run's branch, carries it on from the first stage not done; run elsewhere, `start` names that branch.

At the start it asks you one question, at most, covering only what it cannot decide alone (a gap in the ticket, the spec on risky or under-specified work, the review backend the first time, whether to save the repo's conventions). Everything else it decides and writes down in the pane.

## The nine stages

| # | Stage | What happens |
| --- | --- | --- |
| 1 | Enhance | Reads the ticket, writes the acceptance criteria and a spec, posts the spec on the ticket, classifies the task and picks models; asks you to confirm the spec when the work is risky or the criteria had to be derived. A feature-sized ticket that does not say what to build, or has no design to follow, is explored first (see [Tickets that are not defined yet](#tickets-that-are-not-defined-yet)) |
| 2 | Implement | Branches, reproduces a bug with a failing test first, implements, lints, tests, commits |
| 3 | Create PR | Opens the PR through the tool with a skimmable body (link line, status strip, summary, one diagram, test plan), the type label and the review label |
| 4 | AI review | Posts one review: the verdict, a 1–5 score and the reviewer's confidence on top, a short conclusion, a findings table sorted by severity, and a line comment per confirmed defect; one reviewer walks the whole change, a rules lane holds the diff against the repo's written rules, a security lane reviews the security surface beside them (see [Security review](#security-review)), and a separate checker confirms every finding in the code before it is posted; swaps the AI label and closes the stage in the same call. Starts together with stage 6 |
| 5 | Address | Fixes findings, replies in each thread with the commit, resolves it; a finding it turns down is resolved with the reason and flagged |
| 6 | E2E verify | A quick check first (see below); then drives the real app in the background while stage 4 reviews: the repo's e2e skill, else a browser smoke from `.claude/launch.json`, else skipped with the reason. Defects it finds are fixed and driven again after stage 5 |
| 7 | Acceptance | First a delta review of any commits since the AI review (changes requested there stops the run); then a separate read-only agent checks every criterion against the evidence (test, screenshot, log line) and its verdicts are recorded as they stand; a gap loops back to stage 2 once |
| 8 | Merge risk | Verdicts on alignment, impact, verification, rollback cost, error detection, and an overall low / medium / high. Runs beside stage 7's check |
| 9 | Final proof | One evidence-only PR comment, a summary on the ticket, and the human-look decision; the ready-to-merge label goes on only when no human look is needed |

Four things keep a run honest and quick:

- **The spec is confirmed before code on work that can go badly wrong.** Sensitive, architecture and business-logic tickets, and mid-size ones whose criteria had to be derived, stop once at stage 1 with `Spec: Build it / Stop here`. Small fixes, style and copy never stop. A run nobody could ask goes on, flags it, and the proof asks for a human look.
- **Review and e2e run side by side.** Both read the same commit and the first e2e pass changes nothing, so the review does not wait for the slowest stage. Review findings are fixed first; then the e2e run, with the stack still up, fixes what it found and drives those screens again.
- **The builder does not grade its own work.** At stage 7 a fresh agent that saw none of the build reads each criterion literally, opens the test or screenshot offered as proof, and answers yes, partial or no. The pipeline may point it at evidence it missed; it cannot raise a verdict.
- **The conductor carries answers, not code.** The session that drives the run never reads the diff: the tool gathers the review context into one file, fresh agents read the code, and the tool opens the PR, posts the review and comments, swaps labels and keeps the PR's status strip current. A long run re-reads its own conversation on every step, so what stays out of it is what keeps the run cheap.

### When e2e is skipped

Not every change needs the running app. Before stage 6 starts, the pipeline checks the repo's `e2ePolicy`, then the changed files and the acceptance criteria. It skips e2e when there is nothing to drive (no e2e skill and no `.claude/launch.json`), or when every changed file is copy, style, docs, config, CI or a dependency manifest and no criterion needs the running stack; otherwise it runs. The reason shows on the stage row in the pane (`Skipped: <reason>`) and in the e2e slot of the PR's status strip (`e2e: skipped · <reason>`). To force e2e, set `"e2ePolicy": "always"` in the repo profile, or say "run e2e" in your answer to the start question; with nothing to drive it still skips, flagged `e2e required by policy, nothing to drive`.

### Tickets that are not defined yet

A ticket can be clear enough to start and still not say what to build. For feature, business-logic and architecture work (and sensitive work that adds behaviour), stage 1 checks eight things before it writes the spec: who the change is for, why, what done looks like, where the scope ends, and for user-facing or boundary changes the look and flow, the states, the shape of new data and whether one structure is the obvious fit. It looks in the ticket, its comments, linked tickets, attachments and the code before calling anything missing.

- Everything there: nothing happens, and nothing extra is spent.
- A detail missing: it is assumed, marked in the spec, and the spec check covers it.
- The why or the outcome missing: a short product exploration lays out two or three readings of the ticket, recommends one with its criteria and non-goals, and lists the questions only a person can answer.
- No design and no existing screen to follow: a design pass proposes the flow, the states and the shape from what the repo already has. A choice that running something can settle is settled with a throwaway prototype outside the branch; only preference is left for you.

The result is posted on the ticket as "Pipeline definition notes" and you get one question: build as proposed, or stop so the ticket can be defined. A run nobody can answer (headless) builds the proposal and flags it, which makes the proof ask for a human look. The profile's `product` and `design` fields name skills to run these two steps in place of the built-in ones.

## Getting the most out of it

**Write the criteria into the ticket.** Stage 1 copies the acceptance criteria word for word and every later stage checks against them. A ticket without criteria still runs, but they are derived and flagged, and the run's confidence drops. Three lines someone can test ("a due date in the past is refused, with the error under the field") do more than a paragraph of background.

**Ask for more in the criteria.** The pipeline builds the smallest change that meets the criteria, unless `ambition` is `open`. A ticket that wants more (a refactor, a second surface, old rows fixed) must say so in its criteria. The change is written the plainest way the code around it already works, with no class, generic, wrapper or config value the neighbours do not use for the same job. Its tests cover the behaviour that can break, one per criterion through the entry point a caller uses plus the new failure path, not framework behaviour, constants or a second input down a branch already tested.

**Read the spec, not the transcript.** In the first minutes the spec lands on the ticket as a "Pipeline spec" comment: the goal, what happens today with the files it opened, the expected behaviour, what stays as it is, how it will be verified. On risky or under-specified work the run stops there and asks you to confirm it; on anything else, if the spec has the wrong idea, stop the run and fix the ticket. That is the cheapest moment to correct it.

**Save the profile once per repo.** The first run discovers the lint and test commands, the labels and the rule files, and offers to save `.pr-pipeline.json`. Commit it, then add what discovery cannot know: the `e2e` skill, `siblings`, `e2ePolicy`.

**Tell the reviewer what matters in your code.** Put a `REVIEW.md` at the repo root or in a directory, written by the people who own that code: what a reviewer must always check there, what to skip, what a failure looks like. The reviewer reads every `REVIEW.md` above a changed file, and it wins over the reviewer's defaults. Rule files, `REVIEW.md`, the threat model and the profile are given to the pipeline and its reviewer as they are on the base branch, not as the PR has them; the pipeline never commits them unless the ticket asks for that change, never reverts one a person committed, and a PR that changes one always gets a human look. The review agents load no `CLAUDE.md` of their own, and the tool refuses a push that carries a guarded change the ticket did not ask for.

```markdown
# Review notes: billing/

- Money is integer cents everywhere. A float in an amount is a high finding.
- Every query filters by `firm_id`. A missing tenant filter is a high finding.
- Skip naming in `legacy/`; it is being deleted.
```

**Give stage 6 something to drive.** An e2e skill named in the profile gives the strongest proof: a screenshot per criterion against the real stack. Without one the pipeline falls back to a browser smoke, or skips with the reason.

**Review risky work with a second model family.** With Codex, OpenCode or another agent CLI installed, make it the reviewer. A reviewer that did not write the code and does not share the implementer's blind spots finds more.

**Know where it stops.** A failing check gets one rerun when the failure is outside the diff, and at most three fix pushes, counted by the tool; then the pipeline lists what it tried and leaves the check red. A person's review thread is fixed when the fix is small and in scope, and never resolved by the pipeline; a redesign, a scope change, an unresolved security issue or a disagreement stays open for a person.

**Read the flags before you approve.** Each ⚠ on a stage row is something the pipeline decided alone or could not do: a derived criterion, a finding it turned down, a lane it could not drive, a fallback. Together with the first line of the proof comment, they are what to read.

**Feed the results back.** Stage 5 records what happened to each finding (`fixed`, `rejected: wrong`, `rejected: intentional`, `left: pre-existing`) and a `Prevent at source` note when a rule would have stopped the defect. A reviewer that keeps being turned down on the same point needs a line in `REVIEW.md`. A defect that keeps coming back needs a lint rule or a line in the repo's rule files.

**Use the pieces alone.** `/pipeline <PR url>` picks up a PR someone already opened, from the review stage on. `/pr-pipeline:review <n>` posts only the AI review. `/pr-pipeline:risk <n>` returns only the merge risk.

## The AI review

What stage 4 does to keep its comments few and worth reading:

- It reviews the diff against the repo, not on its own. It opens the callers and callees of what changed, and holds the change against the ticket's criteria and the claims in the PR description. For a bug fix it checks that the cause is gone, not only the symptom.
- One reviewer walks the whole change, at high effort for features and anything riskier. Focused passes beside it were dropped: replayed on held-back PRs they added no defect the whole pass missed. The reviewer works through nine named questions (what stops half-way, what runs twice, old data and the way back, state that outlives the request, inputs at the edges, a check that says yes, a control a person operates, the tests, whether it could be smaller; the last is left out when the run's `ambition` is `open`) and reports what it checked, not only what it found.
- The repo's written rules get their own lane. A cheap read-only agent holds every added line against the rule files as they are at the base, quotes the rule it says is broken, and leaves bugs to the reviewers. A rule that guards behaviour can become a thread; a convention is fixed quietly at stage 5.
- Every finding is checked against the code before it is posted, by a separate checker that did not write it, for every class. A finding it confirms is posted; one it cannot settle is held for stage 5 without a thread; one is dropped only when the checker quotes the line that refutes it. The verdict and the score are computed from what survived.
- Only defects are posted: wrong behaviour, data exposure or loss, a broken contract, a test that cannot fail. Each is one line comment that opens with the consequence. Style, naming and "consider" are never posted.
- A defect that repeats is one thread with an `Also at` line, so the whole class is fixed in one round. A defect the PR did not write is marked `pre-existing` and never moves the verdict or the score.
- The review body reads at a glance: `**AI review: changes requested** · 🔴 **2/5** significant bugs · confidence 🟢 **86%**`, a one- or two-sentence conclusion, then one table row per line comment (severity, linked title, `path:line`, confidence). The score is computed from what survived verification, not taken from the reviewer. A clean review says what it checked instead of the table. Each line comment opens with its severity and confidence: `🔴 **[high · 92%] …**`.
- Later rounds review only the commits since the last review and do not repeat what was already posted. The third review of a PR is the last: the tool refuses a fourth and the run asks for a person, because further rounds mostly turn up older bugs in the same code.
- Every thread ends fixed, or resolved with a one-sentence reason. None is left open for you to chase.
- It never approves. The verdict is a comment and a label; people approve.

## Security review

Every PR with security surface gets a security review inside stage 4, beside the main review, in its own agent, and its findings land in the same posted review.

- **Depth comes from the diff, not the ticket.** Changes that touch only copy, style, docs, tests or static assets skip it. Entry points, data access, output shapes, input handling and outbound calls get a standard pass. Guards (auth, sessions, policies, tenant scoping), secrets and config, CI and infra, dependency manifests and cross-system boundaries get a deep one, and so does every sensitive ticket.
- **It compares and traces.** Each new entry point is compared with its nearest sibling's guards, each input followed to its sink, each changed guard or output shape followed to everything that relies on it.
- **Three impact rings.** This repo (every user of a changed middleware, scope or serializer), the first-party systems in the profile's `siblings` (read at their default branch, working tree untouched), and third parties (what data now leaves, how inbound calls are verified).
- **Every finding names an attack**: who, through which entry, gaining what. A separate verifier checks it against the whole guard stack before it is posted.
- **The review says what was covered.** One line under the conclusion: `Security: clean · 9 areas checked, 3 n/a`, or `Security: 1 high · authz`, plus what could not be checked (`not verified: first_party (billing-api is not checked out)`).

Give it your repo's rules with a threat model: copy [`profiles/security-review.example.md`](profiles/security-review.example.md) to `SECURITY-REVIEW.md` and fill in the actors, entry points, numbered invariants, sensitive data, connected systems, extra surface and accepted risks. The security lane checks the invariants first, and the implementer reads the file before writing code.

## What it costs

Stage 1 sorts the task into a class, and the class decides which model does each stage. Small things stay cheap; anything sensitive gets the strongest model on every lane.

| Class | Cost | Typical models |
| --- | --- | --- |
| copy | cheap | haiku throughout, e2e usually skipped |
| style | cheap | sonnet low, e2e with screenshots |
| quick-fix | cheap | sonnet low to implement, sonnet medium to review |
| feature | mid | opus low to implement and verify, opus high to review |
| query-perf | mid | opus, high-effort review, e2e with a measurement |
| business-logic | high | opus high |
| architecture | high | opus high |
| sensitive (auth, permissions, money, PII, migrations, contracts, infra, secrets, dependency bumps) | high | opus high everywhere, and the deep security review |

Each stage row in the pane carries a chip with the model that ran it (`opus·high`, `codex·gpt-5-codex`). The start question lets you switch a run to opus everywhere.

The pipeline's own instructions and tool answers are kept small, since every turn of a long run re-reads them. The run skill loads a core and reads each stage's file when that stage starts, so a skipped stage costs nothing. The tool answers with summaries by default (a run's stages as status, flags and counts; a PR as state, failing checks and one line per thread) and gives the full run or the thread bodies only when asked. A stage reports everything it did in one call.

## Nobody gets pinged

The pipeline never requests reviewers, assigns the PR, or @-mentions anyone, on the PR or on the ticket. The tool refuses an `@login` or `@org/team` in anything it posts. The proof comment opens with one plain line instead: what a human must look at and why when the merge risk is not low, a criterion is not fully met or the AI review asked for changes, otherwise `Nothing needs a human look.` Who to ask is your call.

## Nothing to open on GitHub

- **Pull request card**: checks passed, failed and pending, failing check names, review decision, reviewers, mergeability, additions and deletions.
- **Threads card**: every review thread with its hunk; reply, resolve, or press Fix to have the pipeline handle it.
- **Merge**: shown only when the PR is open, not a draft, mergeable, approved, all checks green and nothing pending; it asks before merging with the repo's merge method. Otherwise the card says what is missing.
- **Fix CI**: reads the failing check's log, fixes, pushes.
- **Sync with base**: appears when the branch is behind; merges the base and pushes.

The skills follow the same rule: they read checks and threads through the pane's tool, reply and resolve through it, and their final message names the PR by number and points at the pane.

## When the PR merges

The run closes itself and leaves the pane's run lists: five minutes after the pane sees the PR merged, as soon as it sees the PR closed without merge, after 3 idle days without a PR, or after 14 idle days with one. Press Close to put a run away sooner, merged or not. With no open run of its own, the pane shows the session's last closed run with a Reopen button.

## Reviewer backends

The AI review runs on claude by default (opus at low effort unless the task class routes otherwise). When Codex CLI or OpenCode is installed, the first run asks once which backend and model to use and saves the answer. Change it any time in the pane's Settings (`⚙ Settings` at the top of the pane) or with `/config` (`pr-pipeline.reviewer`, `pr-pipeline.review_model`, `pr-pipeline.review_effort`).

- **codex**: runs `codex exec` in a read-only sandbox; effort maps to `model_reasoning_effort` (low, medium, high).
- **opencode**: runs `opencode run --model provider/model`; effort is ignored; any file it touches is reverted and flagged.
- **custom**: any other agent CLI. Set `review_command` to a command that takes the review prompt on stdin and prints its answer, with `{model}` where the model name goes (`your-agent --print --model {model}`). Effort is ignored; any file it touches is reverted and flagged. The command is read from your own settings only, never from a repo file, a ticket or a PR, and the pipeline cannot set it for you: you type it in `/config` or the pane's Settings.

The security lane and the verifier run on the same backend as the review.

If the chosen backend is missing, has no command, fails, or answers with something that is not the review JSON after one retry, the review falls back to claude and the stage shows a warning saying so.

## Other harnesses

The pane, the `/pipeline` command and the Merge button need Claude Code. The stages are markdown skills plus `git` and `gh`, so an agent in Codex, OpenCode or any other harness that reads files and runs commands can drive them:

1. Clone this repo where the agent can read it.
2. Tell the agent: `Read <clone>/plugins/pr-pipeline/skills/run/SKILL.md and follow it for ABC-123.`

To save typing, put that line in the harness's own custom command, or link `skills/run`, `skills/review` and `skills/risk` into its skills directory (`~/.codex/skills/`, `~/.config/opencode/skills/`).

The skill notices the pane tool is missing and reads [`skills/run/other-harnesses.md`](skills/run/other-harnesses.md), which swaps the pane for a run record at `<criteriaDir>/run.md`, the tool calls for `gh` commands, and subagents for fresh runs of that harness's own CLI. The spec, the review rules, the PR body and the proof comment are the same. `AGENTS.md` is read as a rule file next to `CLAUDE.md`. What you give up: the live pane, the Merge, Fix CI and Sync buttons, and the run closing itself on merge.

A GUI that sits on top of an agent (T3 Code, for example) runs the pipeline through whichever agent it drives. With Claude Code as that agent and this plugin loaded, `/pipeline` works and only the pane is missing. With Codex, OpenCode or anything else, use the two steps above.

This path has not had a full end-to-end run yet. Expect rough edges.

The prompts also work on their own, in any agent or in CI: [`agents/reviewer.md`](agents/reviewer.md) (review rules and the JSON contract), [`agents/security.md`](agents/security.md) (security method, impact rings and the JSON contract), [`skills/review/verify-prompt.md`](skills/review/verify-prompt.md) and [`skills/run/spec-format.md`](skills/run/spec-format.md) each take a diff or a ticket and need nothing from the plugin.

## Settings

All in `/config` under `pr-pipeline`. `⚙ Settings` at the top of the pane opens a view that edits all of them: the reviewer with its model and effort (a list of claude models, or any model id for the other reviewers), the review command once the reviewer is `custom`, the tracker, the merge method, where runs stop and the ambition:

| Setting | Default | Meaning |
| --- | --- | --- |
| `reviewer` | `claude` | Backend for the AI review: `claude`, `codex`, `opencode`, `custom` |
| `review_model` | `opus` | Review model when routing does not pick one (always used for codex, opencode and custom) |
| `review_effort` | `low` | Review effort when routing does not pick one |
| `review_command` | empty | Shell command for the `custom` backend: prompt on stdin, answer on stdout, `{model}` replaced with `review_model` |
| `tracker` | `auto` | Force a tracker: `jira`, `github`, `linear`, `text` |
| `merge_method` | `squash` | What the Merge button does: `squash`, `merge`, `rebase` |
| `until` | `profile` | Stop after: `profile` follows the repo's `.pr-pipeline.json`, or one of the nine stage ids |
| `ambition` | `profile` | `profile`, `minimal` or `open` |

`until` and `ambition` resolve per run, first hit wins: the `/pipeline` option or `start` input, then your setting when it is not `profile`, then the repo profile, then the default (`proof`, `minimal`).

## The pipeline tool

The skills record and act through one tool, `mcp__pr-pipeline__pipeline`. Besides recording (`start`, `stage`, `link`, `status`, `batch`, `close`) and reading (`profile`, `settings`, `pr`), these actions do the PR work, so the conductor does not run `gh` by hand. `status` carries `stale` when the last PR fetch shows commits after the AI review. A path in `pr-create` or `comment` may start with `~/` when it resolves inside `<criteriaDir>`.

| Action | What it does |
| --- | --- |
| `start` | Opens a run, or updates the open run on the same branch. Takes `until` and `ambition` for this run; an invalid value is refused with the valid ones; a new run for a ticket with an open run on another branch answers `An open run for this ticket is on branch "<branch>" (stopped after <stage>): to carry it on, check that branch out and call start there.` `status` carries `until` when it is not `proof`, and `profile` answers with the resolved `until` and `ambition`, plus `invalid` (`["until: \"implemnt\""]`) when the profile file holds a value that is not valid |
| `stage` | A stage set `running` past the run's `until` is refused, naming the `start` call that carries the run on |
| `pr-create` | Opens the PR against the run's base from `<criteriaDir>/pr-body.md` and adds the type and review labels; never requests reviewers. Refused when `until` is `enhance` or `implement` |
| `review-prepare`, `review-post` | Gather the review context into one file; post the review, swap the AI label and close the review stage. A fourth AI review on a PR is refused, and both are refused when the run's `until` comes before `review`; a retried post reuses the review already on the head (`reused`), and `downgraded` marks an event that fell back to a comment |
| `labels` | Swaps the state label (`review`, `verified`, `ready`, `needsWork`). `ready` is refused unless the risk is low, every criterion is met (and one is recorded), the review is `lgtm` and of the current PR head, e2e is done or skipped, and no flag asks for a human look (`Guarded change allowed`, `Guarded paths not checked`, `CI fix cap reached`). `added` lists only labels the PR did not already have. A later push of another commit swaps `ready` back to `review` (flag `Ready label removed: pushed after the proof`); when it cannot, the flag is `Ready label not removed: <error>` and the next push tries again. A `null` profile label answers `skipped`, not an error |
| `comment` | Posts a file under `<criteriaDir>` as a PR or GitHub-issue comment, with attachments, and links it; `attached` echoes the `attach` paths as given once uploaded; `attachSkipped` says why none went up and `skippedPaths` lists them |
| `pr-reply`, `pr-resolve` | Answer and resolve review threads |
| `sync` | Merges the base into the branch (never a rebase); the push stays a plain `git push` |
| `ci-fix` | Counts fix pushes per failing check and refuses a fourth; `check` comes back trimmed, lower-cased, inner spaces collapsed |
| `guard-allow` | Allows a guarded path the ticket asks for. Without it, a `git push` from a branch with an open run, stage 9 done or not, is refused while it carries a new guarded change, or when a command other than `cd` comes before it in the same Bash call |
| `ledger` | Summarises the run ledger (below) |

Every PR body, comment, review and reply is refused when it holds an `@login` or `@org/team` outside backticks; write `@scope/package` in backticks.

### Run ledger

Each run appends one JSON line per event to `<criteriaDir>/ledger.jsonl`: stage status changes with attempt, model and duration, reviews with verdict and score, pushes (until the run is closed) with their `additions`, `deletions` and `files` (a push of a head already in the ledger writes no line), CI fix pushes, guard allowances, base syncs, label changes (`labels`, with `auto: true` on the swap back to `review` after a push), posted comments (`comment`), finished subagents with their token use and `estimatedCostUsd` where the host exposes it, the conductor's own turns until the proof is done (`conductor`), and review threads a person opened after an AI review (what the review missed). `{ action: "ledger" }` answers the totals, counting distinct agents beside their turns, with `comments`, `labels` (the states in order) `conductor` (`turns`, `durationMs` and the token totals), and `diff: { first, last }`, the size of the first and the last push; the file is for comparing runs.

## Repo profile

Each repo can describe its conventions in `.pr-pipeline.json` at the root (or `.claude/pr-pipeline.json`). Every field is optional. Stage 1 resolves the profile through the pane tool's `profile` action: it reads the file, or discovers the conventions when there is none, fills every default and creates the criteria directory. After discovery the start question offers once to save the result as `.pr-pipeline.json`; the saved file is left untracked for you to commit, or not. Schema: [`profiles/pr-pipeline.schema.json`](profiles/pr-pipeline.schema.json). A full example: [`profiles/example.json`](profiles/example.json).

| Field | Default | Meaning |
| --- | --- | --- |
| `tracker` | `auto` | Where tickets live: `auto`, `jira`, `github`, `linear`, `text`. `auto` detects from the `/pipeline` argument and the connectors present. |
| `branchPattern` | `{type}/{key}-{slug}` | Branch name. `{type}` is `fix` or `feature`, `{key}` the lowercased ticket key (`issue-42` for GitHub, empty for text), `{slug}` a few words of the title. |
| `titlePrefix` | `[{key}]` for Jira and Linear, none for GitHub and text | Prefix of the PR title. Empty string for none. |
| `linkLine` | `[{key}]({url})` for Jira and Linear, `Closes #{n}` for GitHub, none for text | First line of the PR body. Empty string for none. |
| `prBody` | `visual-pr` | `visual-pr`: status strip, summary, details, one change diagram, test plan. `plain`: link line, status strip, summary, test plan. |
| `until` | `proof` | The last stage a run does: `enhance`, `implement`, `pr`, `review`, `address`, `verify`, `acceptance`, `risk`, `proof`. Before `pr`, nothing is pushed. A run option or your setting wins over it. |
| `ambition` | `minimal` | `minimal`: the spec names the smallest change in its plainest form, stage 1 derives criteria only from what the ticket asks, the implementer builds that change with tests of what can break and names anything beyond it, and the reviewer asks whether it could be smaller. `open`: none of that, as before 0.21. |
| `labels` | every key `null` (discovery matches existing labels by name) | Label names for `typeBug`, `typeFeature`, `stateReview`, `aiChangesRequested`, `aiLgtm`, `aiVerified`, `readyToMerge`, `needsWork`. `null` skips that label. Labels are never created. |
| `lint` | discovered from `package.json`, `composer.json`, `Makefile`, `pyproject.toml`, `Cargo.toml`, `go.mod` | Lint command run before each push. |
| `test` | discovered, as for `lint` | Test command; narrowed to touched files where the runner allows. |
| `e2e` | `null` (`e2e-verify` when the repo has that skill) | Skill that drives the real stack at stage 6. Without one, a browser smoke from `.claude/launch.json`. |
| `product` | `null` | Skill that explores a ticket with no product definition at stage 1. Without one, a built-in exploration in a subagent. |
| `design` | `null` | Skill that proposes a design at stage 1 when a user-facing ticket has none to follow. Without one, a built-in design pass in a subagent. |
| `e2ePolicy` | `auto` | Whether stage 6 runs. `auto`: runs unless every changed file is copy, style, docs, config, CI or a manifest and no criterion needs the running stack. `always`: every run. `never`: never. |
| `securityAgent` | `null` | An agent that runs the security lane in place of the plugin's own, when the review backend is claude. It gets the whole security prompt, method and JSON contract included. Never discovered: set it only on purpose. |
| `threatModel` | `null` (the first of `SECURITY-REVIEW.md`, `.claude/security-review.md`, `docs/security-review.md` that exists) | The repo's threat model, repo-relative. The implementer reads it before writing code and the security lane checks its invariants first. |
| `siblings` | `[]` | Related repos as `{ name, path, contracts }`. Cross-repo work branches there too, and the security lane reads them at their default branch to check the effect on connected systems; `contracts: true` marks the repo that owns shared data contracts. |
| `rules` | whichever of `CLAUDE.md`, `AGENTS.md`, `.ai/rules/index.md` exist | Files the implementer and the reviewer must follow. |
| `criteriaDir` | `~/.claude/pipeline/{owner}-{repo}/{ticket}` | Where the run keeps acceptance criteria, the spec, review files and screenshots. Outside the checkout so worktrees and subagents share it. |
| `mergeMethod` | the repo's allowed method, squash first | Merge method for this repo. |

Discovery (the `profile` action, when there is no file) reads `gh repo view`, `gh label list` (matching `bug`, `feature`/`enhancement`, `review`, `ready to merge`, `needs (more) work` and the `ai: …` labels by name), the build files above, the repo's `.claude/skills`, recent branch names, the rule files, and the threat model files named under `threatModel`.

## Files

| Path | What |
| --- | --- |
| `hooks/` | The pane, the `mcp__pr-pipeline__pipeline` tool (run record, review context and posting, the PR status strip), PR polling, Merge and the other pane buttons |
| `skills/run/` | The conductor that drives the nine stages. `SKILL.md` holds what every stage needs; `stage-1.md`, `stage-5.md`, `stage-6.md`, `stage-7.md`, `stage-9.md`, `definition.md` (the definition gate) and `ci.md` (failing checks) are read only when their moment comes. Also the spec format, the acceptance-check prompt, tracker adapters, open-PR start, PR body template and the guide for other harnesses |
| `skills/review/` | The AI review and its backends, the verifier prompt, the rules lane (`rules.md` and its prompt) and the security lane's procedure (`security.md`) |
| `skills/risk/` | The merge-risk verdict |
| `agents/reviewer.md` | The read-only reviewer the review skill dispatches |
| `agents/security.md` | The read-only security reviewer the review skill dispatches beside the main reviewer; also the security prompt for other backends |
| `agents/checker.md` | The read-only checker that verifies review findings and checks the acceptance criteria |
| `profiles/` | Profile schema, a filled-in example, and a threat model skeleton (`security-review.example.md`) |
| `evals/` | What three end-to-end runs should show (GitHub issue without a profile, Jira with a profile, a task in words) |
