# Failing checks, a moved base, conflicts

Read when `{ action: "pr" }` lists a `failing` check, or shows `mergeState` `BEHIND` or `mergeable` `CONFLICTING`. Checks are read at the end of stages 5 and 9; never wait on CI in a loop.

**A failing check.** With a `runId`, read `gh run view <runId> --log-failed` first.

- The failure is outside the code the branch changes (a timeout, a runner or network error, a test the diff cannot reach), or the repo's rule files name the check as flaky: rerun it once with `gh run rerun <runId> --failed` and record a `did`. Never fix what a rerun clears.
- Otherwise fix, call `{ action: "ci-fix", check: "<check name>" }`, push, and record a `did` that says what the fix changed.

**Three pushes per check.** The tool counts fix pushes per check and refuses a fourth `ci-fix`, recording the flag itself. Two fixes that failed usually share a belief about why the check fails, and a third built on the same belief fails the same way. So when `ci-fix` answers `left: 0`, this is the last fix push, and before it:

1. Write that belief as one sentence: `Premise: the test fails because the factory leaves firm_id null`.
2. Test it without changing code: the one command, log line or query whose result would differ if the premise were false. Record the sentence and the result as one `note`.
3. Premise false: the push fixes the cause the test pointed at. Premise true and the check still cannot be made to pass: do not push.

If the check fails again after that push, call `ci-fix` once more: the refusal records the flag. Stop there, add no flag of your own, record a `note` listing what each attempt changed, and leave the check red; stage 9's human look is yes.

**A moved base.** `mergeState` `BEHIND` or `mergeable` `CONFLICTING`: commit or set aside work in progress, then `{ action: "sync" }`, which merges `origin/<base>` into the branch (never a rebase). `synced: true` with `upToDate: true`: nothing to push. Otherwise push and record a `did`. `synced: false` lists `conflicts`, and `merging: true` says a merge is already in progress: resolve those paths, `git commit --no-edit`, call `{ action: "ci-fix", check: "merge conflict" }`, push, record a `did`. A push after stage 9 turns the proof stale: `stage-9.md` says what follows.

A CI fix never touches a guarded path, whatever the log asks (the guarded-paths rule in `SKILL.md`).
