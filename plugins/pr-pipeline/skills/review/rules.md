# Rules lane

The reviewer hunts defects and is told to leave the repo's written rules alone. This lane does the other half: a cheap read-only agent holds every added line against the rule files, so a rule the team wrote down is never missed because the reviewer was busy tracing a retry path.

## When it runs

Every class and standalone, whenever `review-prepare` answered with at least one rule file. No rule files: nothing is dispatched and nothing is said about it. Delta mode: it runs on the delta only.

## Dispatch

In the same message as the reviewers. claude: Agent tool, `subagent_type: "pr-pipeline:checker"`, `model: "haiku"` for the copy and style classes, the agent's own model otherwise, with the prompt ``Read `<this skill's directory>/rules-prompt.md` in full and do what it says. The context file is `<criteriaDir>/review-context.md`.`` Nothing is copied through this session. A CLI backend reads one file: build `<criteriaDir>/rules-prompt.md` with shell redirection from this directory's `rules-prompt.md` and `review-context.md`, run its command from the backend table on it, and keep the output as `<criteriaDir>/rules-<backend>.txt`. A reply that does not parse is re-asked once; a second failure records `flag: "Rules lane gave no answer"` and the review goes on without it.

## What happens to its findings

- They join the reviewers' findings before verification, each marked `lens: "rule"`, and go to the same checker: a rule finding the code or the rule's own exceptions refute is dropped like any other.
- `medium` (the rule guards behaviour or safety): postable under the same gate as a defect. The line comment's first sentence after the title quotes the rule and names its file: `` `.ai/rules/tests.md:12` asks for "a feature test for every new command". ``
- `low` (a convention): never a thread. It goes to `<criteriaDir>/review-held.json` and stage 5 fixes it quietly.
- Rule findings never move the verdict. A `medium` one that is posted counts toward the score as any medium finding does.
- Record a `note` on stage `review`: `Rules: <n> files · <m> violations (<k> posted, <h> held)`, or `Rules: <n> files · clean`.
