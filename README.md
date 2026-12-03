<h1 align="center">pr-pipeline</h1>

<p align="center">
  <b>From a ticket to a pull request ready to merge, in nine recorded stages.</b>
</p>

<p align="center">
  <a href="#the-nine-stages">Stages</a> ·
  <a href="#what-it-does-differently">Why</a> ·
  <a href="#starting-a-run">Start a run</a> ·
  <a href="#run-modes">Run modes</a> ·
  <a href="#repo-profile">Repo profile</a> ·
  <a href="#reviewer-backends">Reviewers</a> ·
  <a href="#settings">Settings</a> ·
  <a href="plugins/pr-pipeline/README.md">Full guide</a>
</p>

A Claude Code plugin that takes a ticket through spec, implementation, PR, AI review, address, end-to-end check, acceptance check, merge risk and final proof.

```
/plugin install pr-pipeline --marketplace zcuric/skills
```

```
/pipeline ABC-123
```

It needs the GitHub CLI (`gh`) logged in. Jira and Linear tickets need their MCP connector; Linear also works through the `linear` CLI.

Every stage is recorded in a pane beside the chat. The pane also shows the PR itself, with checks, review threads and a guarded Merge button, so there is nothing to open on GitHub. It works in any GitHub repo, with Jira, GitHub issues, Linear, or a task typed in words.

This repository is a Claude Code plugin marketplace. Today it holds one plugin, [`plugins/pr-pipeline`](plugins/pr-pipeline) (version 0.21.0, MIT). The full guide is [`plugins/pr-pipeline/README.md`](plugins/pr-pipeline/README.md).

## The nine stages

```mermaid
flowchart LR
    S1["1 Enhance"] --> S2["2 Implement"]
    S2 --> S3["3 Create PR"]
    S3 --> S4["4 AI review"]
    S3 --> S6["6 E2E verify"]
    S4 --> S5["5 Address"]
    S5 -.-> S6
    S5 --> S7["7 Acceptance"]
    S6 --> S7
    S5 --> S8["8 Merge risk"]
    S6 --> S8
    S7 -.-> S2
    S7 --> S9["9 Final proof"]
    S8 --> S9
```

The AI review and the e2e run start together on the same commit. Address follows the review. Acceptance and merge risk run side by side, and the proof comes last. The dotted lines are the two ways back: defects the e2e run found are fixed after the review fixes, and a gap found at acceptance goes back to implementation once.

| # | Stage | What it produces |
| --- | --- | --- |
| 1 | Enhance | Acceptance criteria and a spec, posted on the ticket; the task class and the models for each stage |
| 2 | Implement | A branch, a failing test first for a bug, the change, lint and tests, commits |
| 3 | Create PR | The PR with a skimmable body (link line, status strip, summary, one diagram, test plan), its type label and review label |
| 4 | AI review | One GitHub review: verdict, 1 to 5 score, confidence, a findings table, a line comment per confirmed defect |
| 5 | Address | Fixes, a reply in each thread with the commit, the thread resolved; a turned-down finding resolved with the reason and flagged |
| 6 | E2E verify | The real app driven through the repo's e2e skill, else a browser smoke from `.claude/launch.json`, else skipped with the reason |
| 7 | Acceptance | A delta review of commits since the AI review, then every criterion checked against evidence by a separate read-only agent |
| 8 | Merge risk | Verdicts on alignment, impact, verification, rollback cost and error detection, and an overall low, medium or high |
| 9 | Final proof | One evidence-only PR comment, a summary on the ticket, and whether a human needs to look |

## What it does differently

- **The run is recorded where you work.** Each stage row in the pane shows its time, attempt, the model that ran it, what it did and its warnings. The Pull request card shows checks, review decision and mergeability. The Threads card lets you reply, resolve, or press Fix to hand a thread to the pipeline. Merge appears only when the PR is open, not a draft, mergeable, approved, all checks are green and nothing is pending, and it asks before merging.
- **Criteria first, checked by someone else.** Stage 1 copies the ticket's acceptance criteria word for word, or derives and flags them. At stage 7 a fresh read-only agent that saw none of the build reads each criterion, opens the test or screenshot offered as proof, and answers yes, partial or no. The pipeline can point it at evidence it missed. It cannot raise a verdict.
- **Every review finding is checked before it is posted.** A separate checker confirms each finding in the code. Confirmed findings are posted, unsettled ones are held for stage 5 without a thread, and a finding is dropped only when the checker quotes the line that refutes it. Only defects are posted. Style, naming and "consider" never are. The review never approves; people do.
- **A security lane.** Any PR with security surface gets its own security agent inside stage 4. The diff decides the depth. Each finding names an attack and is verified against the whole guard stack before it is posted.
- **Guards enforced by the tool, not by the prompt.**
  - Guarded paths: rule files, `REVIEW.md`, `CODEOWNERS`, `.claude/`, `.github/`, git hooks, the profile and secret-shaped files stay out of the run's commits unless the ticket asks for the change.
  - Push guard: a `git push` that carries a guarded change the ticket did not ask for is refused.
  - Review round cap: a fourth AI review on a PR is refused and the run asks for a person.
  - CI fix cap: at most three fix pushes per failing check, then the pipeline lists what it tried and leaves the check red.
  - No pings: anything it posts with an `@login` or `@org/team` outside backticks is refused. It never requests reviewers or assigns the PR.
- **Models routed by task class.** Stage 1 sorts the task into a class, and the class picks the model and effort for each stage. Copy changes stay on haiku; sensitive work gets opus at high effort on every lane.
- **The smallest change, in its plainest form.** By default (`ambition: minimal`) the spec names the smallest change that meets the criteria, built the way the surrounding code already works, with no new class, wrapper or config value the neighbours do not use. Tests cover what can break: one per criterion through the entry point a caller uses, plus the new failure path.
- **A run ledger.** Each run appends one JSON line per event (stage changes, reviews, pushes with their size, CI fixes, labels, comments, subagent token use) to `ledger.jsonl` in its criteria directory, for comparing runs.

<details>
<summary>Models per task class</summary>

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

The start question lets you switch a run to opus everywhere.

</details>

<details>
<summary>When the run stops to ask</summary>

At the start it asks one question at most, covering only what it cannot decide alone: a gap in the ticket, the spec on risky or under-specified work, the review backend the first time, whether to save the repo's conventions. Sensitive, architecture and business-logic tickets, and mid-size ones whose criteria had to be derived, stop once at stage 1 with `Spec: Build it / Stop here`. Small fixes, style and copy never stop.

A feature-sized ticket that does not say what to build gets a short product exploration or design pass first, posted on the ticket as "Pipeline definition notes", and one question: build as proposed, or stop.

A person's review thread is fixed when the fix is small and in scope, and never resolved by the pipeline. A redesign, a scope change, an unresolved security issue or a disagreement stays open for a person.

</details>

## Starting a run

| You type | It runs |
| --- | --- |
| `/pipeline ABC-123` | a Jira or Linear ticket |
| `/pipeline #42` | issue 42 in the current repo |
| `/pipeline owner/repo#42` | an issue in another repo |
| `/pipeline <issue or PR URL>` | that issue; a PR URL picks up the open PR from the review stage on |
| `/pipeline "add CSV export to the orders list"` | the task in words, no tracker |

The review and the merge risk also run alone: `/pr-pipeline:review <n>` posts only the AI review, `/pr-pipeline:risk <n>` returns only the merge risk.

## Run modes

New in 0.21. Two options decide how far a run goes and how big the change is.

`until` stops the run after a stage. The stage ids are `enhance`, `implement`, `pr`, `review`, `address`, `verify`, `acceptance`, `risk`, `proof`. The default is `proof`, the whole pipeline.

| `until` | You get |
| --- | --- |
| `enhance` | the spec only |
| `implement` | the spec and local commits; nothing pushed, no PR |
| `pr` | the PR, with no AI review |
| `proof` | every stage (default) |

`ambition` is `minimal` (default) or `open`. `minimal` holds the run to the smallest change in its plainest form, with tests of what can break, and the reviewer asks whether the change could be smaller. `open` leaves the size to the run, as before 0.21. A ticket that wants more under `minimal` (a refactor, a second surface, old rows fixed) has to say so in its criteria.

Set them at three levels. The first one set wins:

1. Per run: `/pipeline ABC-123 until=implement ambition=open`, or in words ("spec only", "no PR").
2. Per person: the plugin settings in `/config` or the pane's `⚙ Settings`, when not left at `profile`.
3. Per repo: `until` and `ambition` in `.pr-pipeline.json`.

Then the defaults, `proof` and `minimal`.

To carry a stopped run on, run `/pipeline ABC-123 until=proof` from the run's branch. It resumes at the first stage not done.

## Repo profile

Each repo can describe its conventions in `.pr-pipeline.json` at the root (or `.claude/pr-pipeline.json`). Every field is optional. Without a file, stage 1 discovers the conventions from `gh`, the labels, the build files, the rule files and recent branch names, and offers once to save the result. The saved file is left untracked for you to commit.

```json
{
  "branchPattern": "{type}/{key}-{slug}",
  "titlePrefix": "[{key}]",
  "labels": {
    "typeBug": "bug",
    "typeFeature": "enhancement",
    "readyToMerge": "ready to merge"
  },
  "lint": "npm run lint",
  "test": "npm test",
  "e2e": "e2e-verify",
  "e2ePolicy": "auto",
  "rules": ["CLAUDE.md"],
  "until": "proof",
  "ambition": "minimal"
}
```

After the first run, add what discovery cannot know: the `e2e` skill, `siblings`, `e2ePolicy`. Labels are never created; a `null` label is skipped.

Schema: [`profiles/pr-pipeline.schema.json`](plugins/pr-pipeline/profiles/pr-pipeline.schema.json). Full example: [`profiles/example.json`](plugins/pr-pipeline/profiles/example.json). Every field with its default is in the guide's [Repo profile](plugins/pr-pipeline/README.md#repo-profile) section.

<details>
<summary>Telling the reviewer what matters</summary>

Put a `REVIEW.md` at the repo root or in a directory: what a reviewer must always check there, what to skip, what a failure looks like. The reviewer reads every `REVIEW.md` above a changed file, and it wins over the reviewer's defaults.

```markdown
# Review notes: billing/

- Money is integer cents everywhere. A float in an amount is a high finding.
- Every query filters by `tenant_id`. A missing tenant filter is a high finding.
- Skip naming in `legacy/`; it is being deleted.
```

For the security lane, copy [`profiles/security-review.example.md`](plugins/pr-pipeline/profiles/security-review.example.md) to `SECURITY-REVIEW.md` and fill in the actors, entry points, invariants, sensitive data and connected systems. The security lane checks the invariants first, and the implementer reads the file before writing code.

Rule files, `REVIEW.md`, the threat model and the profile are read as they are on the base branch, not as the PR has them.

</details>

## Reviewer backends

The AI review runs on claude by default. When Codex CLI or OpenCode is installed, the first run asks once which backend and model to use.

| Backend | How it runs |
| --- | --- |
| `claude` | default; opus at low effort unless the task class routes otherwise |
| `codex` | `codex exec` in a read-only sandbox; effort maps to `model_reasoning_effort` |
| `opencode` | `opencode run --model provider/model`; any file it touches is reverted and flagged |
| `custom` | any agent CLI: `review_command` takes the prompt on stdin, prints the answer, `{model}` marks the model; read only from your own settings |

The security lane and the verifier run on the same backend. If the backend is missing or fails after one retry, the review falls back to claude and the stage shows a warning.

### Other agent CLIs

The pane, `/pipeline` and the Merge button need Claude Code. The stages are markdown skills plus `git` and `gh`, so Codex, OpenCode or any agent that reads files and runs commands can follow them:

1. Clone this repo where the agent can read it.
2. Tell the agent: `Read <clone>/plugins/pr-pipeline/skills/run/SKILL.md and follow it for ABC-123.`

The skill then reads [`skills/run/other-harnesses.md`](plugins/pr-pipeline/skills/run/other-harnesses.md), which keeps the run record in a `run.md` file in place of the pane and uses `gh` in place of the pane's tool. You lose the live pane, the Merge, Fix CI and Sync buttons, and the run closing itself on merge. This path has not had a full end-to-end run yet.

## Settings

All under `pr-pipeline` in `/config`, or in the pane's `⚙ Settings`.

| Setting | Default | Meaning |
| --- | --- | --- |
| `reviewer` | `claude` | `claude`, `codex`, `opencode`, `custom` |
| `review_model` | `opus` | review model when routing does not pick one |
| `review_effort` | `low` | review effort when routing does not pick one |
| `review_command` | empty | command for the `custom` backend |
| `tracker` | `auto` | `auto`, `jira`, `github`, `linear`, `text` |
| `merge_method` | `squash` | what Merge does: `squash`, `merge`, `rebase` |
| `until` | `profile` | `profile` follows the repo, or a stage id |
| `ambition` | `profile` | `profile`, `minimal`, `open` |

## Updating

Refresh the marketplace, update the plugin, then restart Claude Code:

```bash
claude plugin marketplace update zcuric
claude plugin update pr-pipeline@zcuric
```

## More

The [full guide](plugins/pr-pipeline/README.md) covers the rest: the pane in detail, when e2e is skipped, how the AI review keeps comments few, the security review's impact rings, the pipeline tool's actions, the run ledger fields, and the plugin's files.
