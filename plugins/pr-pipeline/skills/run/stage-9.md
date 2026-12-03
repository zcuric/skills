# Stage 9: final proof

Read `{ action: "pr", fresh: true }` first: a failing check is handled as `ci.md` says before the proof is posted; pending checks are named under Not verified.

**Human look.** Yes when the merge risk is not low, a criterion is not `yes`, the AI review ended `changes requested`, an e2e defect is still open, the spec check was due and nobody confirmed it, the definition gate built a proposal nobody confirmed, `changedGuarded` is not empty (call `{ action: "profile", detail: "guard" }`), the run carries a `Guarded paths not checked` or `Guarded change allowed` flag, stage 5 escalated a person's thread, or a check hit the fix-push cap. The stage flags in `{ action: "status" }` show the definition, thread and push-cap cases. Record it as a `note` on stage 9 (`Needs a human look: risk medium` or `No human look needed: risk low, confidence 92%, review lgtm 5/5`). The person decides who to ask; the pipeline never requests reviewers.

Write the PR comment to `<criteriaDir>/e2e/proof-comment.md`, evidence only:

```markdown
## Pipeline proof

<one line: what a human must look at and why, or `Nothing needs a human look.`>

| Criterion | Evidence |
| --- | --- |
| ✅ Due date in the past is refused | `DueDateTest::past_date_refused` |
| ⚠️ Error shows under the field | screenshot below; mobile width not driven |

Security: clean · 9 areas checked, 3 n/a

**Risks**
- Rollback: files already uploaded stay after a revert. `app/Jobs/X.php:41`

**Not verified:** <lanes or criteria not driven live; pending checks; each `notVerified` entry in `security.json`>

<at most 3 screenshots, one per visual criterion; the rest stay in the linked artifact>
```

- **Risks** prints the stage-8 bullets of the categories that are not ✅, each prefixed with its category; omit the heading when all five are ✅. **Not verified** is omitted when empty.
- The `Security:` line is the latest review body's; when that reads `unchanged since <sha>`, take the last full line of an earlier review and append ` · unchanged since <sha>`.
- One test name or one live observation per row. A defect e2e found and fixed is one evidence row under its criterion.
- No badges, no emoji status line, no risk table, no Review section, no model or effort names, no finding counts outside the `Security:` line. Under 1200 characters before the screenshots.

Post it with `{ action: "comment", target: "pr", file, stage: "proof", label: "Pipeline proof", attach: [<screenshot paths>] }`, image references in the file are relative to the file's directory, and `attach` lists the same files. An answer with `attachSkipped` gets `flag: "Proof posted without screenshots: <attachSkipped>"`. Labels follow the human look, so the PR never says ready while the proof asks for a person: none needed, `{ action: "labels", state: "ready" }`; otherwise `stateReview` stays, and the proof's first line and the stage summary say why (`ready for review · 1 criterion partial`). A refused `ready` names the condition that failed, which becomes the why.

Post a short proof summary to the ticket where the tracker has comments (`trackers.md`): PR number and link, merge risk, confidence, acceptance `met/total`, review verdict and score (`lgtm 5/5`), and whether it needs a human look. Text tracker: write it to `<criteriaDir>/proof.md`. Mark the stage `done` last, with summary `ready to merge · risk low` (or `ready for review · <why>`) and the ticket comment as a link when its tool did not link it, in one `batch` with `{ action: "pr" }`; that closing call also rebuilds the status strip. A push after that (a late fix, a `sync`; the push guard holds until the run is closed) turns the proof stale: the tool swaps a ready label back to review (flag `Ready label removed: pushed after the proof`; on `Ready label not removed: <error>`, call `labels` with state `review` yourself), `status` carries `stale`, and the run needs the stage-7 delta review, then stage 9 again from the label step.

Then one short message to the person: PR #n, merge risk, confidence, whether it needs a human look and why (or `Merge from the pane when checks are green.`), what a reviewer should focus on, anything flagged or left running.
