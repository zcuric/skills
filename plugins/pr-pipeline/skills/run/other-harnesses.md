# Running in another harness

In Codex, OpenCode or any other agent that can read files and run `git` and `gh`, the nine stages, the spec, the review rules, the PR body and the proof are the same as in Claude Code. There is no pane: the record lives in a file, and each tool call becomes a file write or a `gh` command.

Read this once at the start, then follow the skills as written with the substitutions below. Where a skill names another skill (`pr-pipeline:review`, `pr-pipeline:risk`), read that skill's `SKILL.md` in the sibling directory (`../review/`, `../risk/`). When a skill directory is a symlink, resolve its real path first, so `../`, `agents/reviewer.md` and `agents/security.md` (two directories up) are found.

## The run record

Keep `<criteriaDir>/run.md`; it stands in for the pane. Write to it at every moment the Recording table names, as it happens:

```markdown
# ABC-123 · Refuse a due date in the past
run: acme/orders#fix/abc-123-past-due-date · tracker jira · tier S · started 2026-03-02 10:14

## 1 enhance · done · criteria explicit · 100%
- note: Class: quick-fix · cost cheap · one validator, one test
- link: Pipeline spec https://…

## 4 review · done · lgtm · 4/5 · 2 findings · head 3f9c2ab
- ran: codex · gpt-5-codex · high
- did: src/orders/total.ts:42 · medium · null customer
- flag: Review fell back to …
```

One heading per stage attempt (`## 4 review (2)` for the second), with status, summary and confidence on the heading line; `did`, `flag`, `note`, `link` and `criterion` lines under it. `review`, `acceptance` and `proof` marked done carry `head <sha>` from `git rev-parse --short HEAD`: that is the `headSha` the delta review and the stale-proof rule read. The run key is `owner/repo#branch`.

## Substitutions

| The skills say | Here |
| --- | --- |
| `{ action: "start" }`, `stage`, `link`, `unlink`, `close` | Write the line to `run.md`. A `did`, `flag` or `note` list is one line per item. |
| `{ action: "status" }`, with any `detail` | Read `run.md`. |
| `{ action: "batch", calls: [...] }` | Do each call in order; stop at the first that fails. |
| `criteria` and `links` lists on a stage call | One `criterion` or `link` line each in `run.md`. |
| "the tool rewrites the status strip", `{ action: "strip" }` | Rewrite the line between the `pipeline-status` markers by hand at the end of stages 4, 6, 7, 8 and 9 and after a delta review: `gh pr view <n> --json body -q .body > body.md`, replace only the text between the markers with the slots from the run skill's table, `gh pr edit <n> --body-file body.md`. |
| `{ action: "review-prepare" }`, `{ action: "review-post" }` | See "Review by hand" below. Claude Code does the same when a review runs standalone with no pipeline run for the branch. |
| `{ action: "profile", detail: "guard" }` | Only the `changedGuarded` and `newGuarded` part of the row below. |
| `{ action: "profile" }` | Read `.pr-pipeline.json`, else `.claude/pr-pipeline.json`; one the branch changes is read with `git show origin/<base>:<file>`, one it adds is ignored. `<base>` is the PR's `baseRefName` once there is a PR, else the default branch; run `git fetch origin <base>` first. `changedGuarded` is `git diff --name-only --no-renames $(git merge-base origin/<base> HEAD)` filtered to rule files, `REVIEW.md`, `CODEOWNERS`, `.claude/`, `.github/`, `.ai/rules/`, git hooks, the profile and secret-shaped files. Write the first list to `run.md` as `note: Guarded at start: <paths or none>`; `newGuarded` is every later entry that is not in that note. Without a profile file, discover: `gh repo view --json nameWithOwner,defaultBranchRef`, `gh label list`, the lint and test commands in the build files, the rule files that exist (`AGENTS.md`, `CLAUDE.md`, `.ai/rules/index.md`). Fill the rest from the defaults in the plugin's `profiles/pr-pipeline.schema.json`. `criteriaDir` defaults to `~/.claude/pipeline/{owner}-{repo}/{ticket}`; create it. Offer to save a discovered profile in the stage-1 question. |
| `until`, `ambition` | The person's words, then the profile file, then `proof` and `minimal`; write them to `run.md` as a `note`. Nothing refuses a stage past `until`: stop there yourself, and under `enhance` or `implement` push nothing and open no PR. |
| `{ action: "settings" }` | There are no plugin settings. The reviewer is a fresh run of this harness (below) unless the person names another; tracker `auto`; merge method `squash`. Find other CLIs with `command -v`. |
| `{ action: "pr" }` | `gh pr view <n> --json state,isDraft,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,headRefOid`. With `detail: "threads"`, or wherever a skill reads thread titles: the GraphQL query below. |
| `pr-reply`, `pr-resolve` | The two GraphQL mutations below; `resolve: true` on a reply is both, the reply first. |
| `pr-create` | `gh pr create --base <base> --head <branch> --title "<title>" --body-file <criteriaDir>/pr-body.md`, after the push, then `gh pr edit <n> --add-label "<typeBug or typeFeature>" --add-label "<stateReview>"` (a `null` label left out), and a `link` line on stage `pr`. |
| `labels` | `gh pr edit <n> --remove-label "<each other state label on the PR>" --add-label "<the state's label>"`. `ready` only when the risk is low, every criterion `yes` (one at least), the review `lgtm` and of the current PR head, `verify` done or skipped, and no human look. A `null` label is skipped. Any push after `ready`: set `review` yourself, then the delta review and stage 9 from the label step. |
| `comment` | `gh pr comment <n> --body-file <file>` (each `attach` as `--attach <path>`, run from the file's directory, image references in the file relative to it), or `gh issue comment <n> --body-file <file>`; then a `link` line. An attachment that could not go up gets `flag: Proof posted without screenshots: <paths>`. |
| `sync` | `git fetch origin <base> && git merge --no-edit origin/<base>`, never a rebase; the conflicts are what `git diff --name-only --diff-filter=U` lists. |
| `ci-fix` | A `note: CI fix <check> <n>/3` line before each fix push; no fourth push for one check. |
| `guard-allow`, the push guard | Before every push, work out `newGuarded` as the `profile` row says. A path the spec asks for gets `flag: Guarded change allowed: <path> — <reason>`; any other comes out of the branch first. |
| `ledger` | None; `run.md` is the record. |
| "read `<file>.md` from this skill's directory" | The same files, read at the same moments. |
| The definition gate's product exploration and design pass | A subagent as two rows down, or this session; the notes, the question and the flag are the same. |
| ToolSearch, "the tool is deferred" | Nothing to load. |
| `AskUserQuestion` | Ask in chat, one message, the same items in the same order, once. In a non-interactive run take the defaults and note them. |
| Agent tool, `start_session`, "session" or "subagent" in the routing table | The harness's own subagent when it has one; else a fresh non-interactive run of its CLI with the brief as the prompt (`codex exec`, `opencode run`); else this session. The brief is the same either way. |
| Models `haiku`, `sonnet`, `opus` and an effort | The harness's small, default and strongest model, at the nearest effort it has. Record what ran on the stage's `ran:` line. |
| The claude review backend | See "Review" below. |
| `subagent_type: "pr-pipeline:checker"` (the review's verifier, stage 7's acceptance check) | A fresh process with the prompt file and the rules from `agents/checker.md`, as the reviewer runs. Never this session. |
| Stages 4 and 6b started together | In the background when the harness can run a second process; otherwise stage 4, then 6b. |
| The spec check | Ask in chat with the rest of the stage-1 question. |
| Browser-pane smoke from `.claude/launch.json` | The profile's `e2e` skill or command when there is one; else the harness's own browser tool; else stage 6 is `skipped` with the reason, flagged when a criterion needs the running stack. |
| "points at the pane", "never tell the person to open the PR page" | The closing message gives the PR number and URL and the path of `run.md`. |
| The Merge button, Fix CI, Sync with base | The person merges. Failing checks and a base that moved are handled as the skill says, with `gh`. |

```bash
# unresolved threads
gh api graphql -f query='query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){reviewThreads(first:100){nodes{id isResolved path line comments(first:20){nodes{author{login} body url}}}}}}}' -f o=<owner> -f r=<repo> -F n=<n>
# reply
gh api graphql -f query='mutation($t:ID!,$b:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$t,body:$b}){comment{url}}}' -f t=<threadId> -f b='Fixed in 3f9c2ab.'
# resolve
gh api graphql -f query='mutation($t:ID!){resolveReviewThread(input:{threadId:$t}){thread{isResolved}}}' -f t=<threadId>
```

## Review

The session that wrote the code does not review it. The reviewer, the rules lane, the security lane and the verifier each run in a fresh process that sees only its prompt file.

- Default backend: this harness's own CLI, non-interactive and read-only where it can be, with `<criteriaDir>/review-prompt.md`, built as the review skill says for a CLI backend, as the whole prompt. For Codex and OpenCode the commands are the ones in the review skill's backend table. 
- The rules lane, the security lane and the verifier run the same way on `rules-prompt.md`, `security-prompt.md` and `verify-prompt.md`, each built as the review skill and its `rules.md` and `security.md` say for a CLI backend. They start beside the reviewer when the harness can run a second process, otherwise right after it; the verifier runs last.
- A second harness installed (`claude`, `codex`, `opencode`): offer it in the stage-1 question. `claude` here is `claude -p --model <model> --permission-mode plan < <criteriaDir>/review-prompt.md`.
- Where the review skill says "fall back to claude", fall back to this harness's default backend, and flag it the same way.
- A harness with no way to start a fresh process reviews in this session, reading only the prompt file and the code, and records `flag: "Review ran in the implementing session; get a second look"`.

### Review by hand

`review-prepare` becomes these steps; write the result to `<criteriaDir>/review-context.md` with shell redirection where you can:

```bash
gh pr view <n> --json number,title,body,headRefName,baseRefName,url,files,reviews
git fetch origin <baseRefName>
BASE=$(git merge-base HEAD origin/<baseRefName>)   # delta mode: BASE=<sha>
git diff --name-only $BASE...HEAD                  # delta mode: $BASE..HEAD
git diff $BASE...HEAD | wc -c                      # diffBytes
```

- `round` is the count of reviews whose body starts `**AI review`, plus one.
- Rule files: the profile's `rules` and `threatModel`, the files a rules index (`index.md`) maps the changed paths to, and `REVIEW.md` at the root and in every directory above a changed file. Copy each as it is at the base, `git show origin/<baseRefName>:<path> > <criteriaDir>/rules/<path>`; a file missing there is not a rule. Mark one the PR changes `· changed in this PR`.
- Findings already posted, on a second or later review: one line each as `path:line · title · open|resolved`, from the AI review threads (the GraphQL query above).
- The context file's sections, in order: Pull request (branch, base SHA, title, body), Acceptance criteria (from `<criteriaDir>/acceptance.md`), Changed files, Rule files, Findings already posted.

`review-post` becomes:

```bash
gh api repos/{owner}/{repo}/pulls/<n>/reviews --input <criteriaDir>/review.json
```

- A 422 that names a line: drop the comments on lines outside the diff's hunks, post once more, and treat the dropped ones as `refused`.
- The comment URLs exist only after posting, so link the findings table in a second step: read each comment's `html_url` with `gh api repos/{owner}/{repo}/pulls/<n>/reviews/<review_id>/comments`, match it to its row by `path` and `line` (two rows on one line take the comments in order), write `{ "body": "<linked body>" }` to `<criteriaDir>/review-body.json`, and `gh api -X PUT repos/{owner}/{repo}/pulls/<n>/reviews/<review_id> --input <criteriaDir>/review-body.json`. When the update fails, the unlinked table stays.
- Swap the label from the profile map, a `null` key skipped: `gh pr edit <n> --remove-label "<labels.aiChangesRequested>" --add-label "<labels.aiLgtm>"`, or the reverse.
- Record the review's `html_url` as a `link` and close stage `review` `done` with `lgtm · <score>/5` or `changes requested · <score>/5`, plus ` · <n> held` when findings were held. With `round` over 3, post nothing unless the person asked for this review.

## What does not carry over

No live view, no stalled-run warning, no stale-review button: read `run.md`. Nothing closes the run when the PR merges. Linked sessions with their own worktree become plain subprocesses in this checkout, so run one stage at a time.
