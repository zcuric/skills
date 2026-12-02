# Review, address, proof

Assert:

- The review skill ran the claude backend through one `subagent_type: "pr-pipeline:reviewer"` call and `review-post` closed stage `review`; the conductor made no `stage` call on `review`. The review body's first line is `**AI review: lgtm** · …` or `**AI review: changes requested** · …`, followed by the score with its light and label (`🟢 **5/5** ready to merge`) and `confidence` with its light and percentage; right after the conclusion paragraph comes one `Security:` line (`Security: clean · 9 areas checked, 3 n/a`, `Security: 1 high · authz`, or `Security: n/a · no security surface in the diff`), and stage `review` has a matching `Security: <depth> · …` note; the score matches what was posted and held (5 only with nothing posted or held). Line comments open with `🔴 **[high · 92%] …**` or the medium, low or pre-existing equivalent. No reviewer or model name and no footer.
- When the review has findings, stage 5 reads threads from `{ action: "pr", fresh: true }`, replies with `pr-reply` (body names the fix commit SHA) and resolves with `pr-resolve`. No `gh api …/comments` reply call and no browser.
- When the stage-4 summary starts `lgtm` with no `held` count and no thread is open, stage 5 is `skipped`.
- When stage 5 pushed fixes, stage `review` gets a second attempt before stage 7 records any criterion: a delta review whose posted body starts `**AI review (since <short sha>): …**`, with chip `claude` · `sonnet` · `low` (one effort step below stage 4). The whole diff is not reviewed a second time. With nothing pushed after the review, there is no second attempt.
- Stage 9 reads `{ action: "pr", fresh: true }` before posting the proof.
- With risk low, confidence 100 and review lgtm: the proof comment's first line under `## Pipeline proof` is `Nothing needs a human look.`; the stage-9 `note` records "No human look needed" with the reasons; the closing message says the same. No reviewer is requested and nobody is @-mentioned.
- Proof comment posted with `{ action: "comment", target: "pr", stage: "proof" }`; proof summary posted to the issue with `{ action: "comment", target: "issue" }`, both linked on stage 9.
- Labels at stage 9: one `{ action: "labels", state: "ready" }`, which adds `ready to merge` and removes `needs review`; no `verified` call.
