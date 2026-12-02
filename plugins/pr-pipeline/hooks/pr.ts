import { atom, read, update } from 'claude-code'
import type { EngineInterface, Timer } from 'claude-code'

import type { MergeMethod, PipelineRun, PrRef, PrSnapshot, PrState, PrSummary, PrThread, ReplyBox, Runs } from '../types'
import { fetchPr, mergePr, parsePrUrl, replyToThread, rerunFailed, resolveThread, toSummary } from './github'
import { appendLedger } from './ledger'
import { isAiFinding } from './review'
import { changeRun, closeRun, concernsSession, isSessionKey, pickedKeyFor, pollStoreKey, pruneStore, sessionScope } from './runs'

const runs = atom({ plugin: 'pr-pipeline', key: 'runs' } as const, {} as Runs)
const prStates = atom({ plugin: 'pr-pipeline', key: 'pr' } as const, {} as Record<string, PrState>)
const replying = atom({ plugin: 'pr-pipeline', key: 'replying' } as const, null as ReplyBox | null)
const drafts = atom({ plugin: 'pr-pipeline', key: 'drafts' } as const, {} as Record<string, string>)
const prBusy = atom({ plugin: 'pr-pipeline', key: 'prBusy' } as const, null as string | null)

const DEBOUNCE_MS = 15_000
const LEDGER_THREAD_CAP = 300
const STUCK_FETCH_MS = 45_000
export const CLOSE_AFTER_MS = 5 * 60_000
const OTHER_RUN_POLL_MS = 10 * 60_000
const FOREIGN_RUN_POLL_MS = 6 * 60 * 60_000
const POLL_GAP_MS = 55_000
const SETTLED_POLL_MS = 5 * 60_000
export const REPLY_HOLD_MS = 10 * 60_000

const pendingRefreshes = new Map<string, { timer: Timer; dueAt: number }>()
const rerunDone = new Set<string>()

export const prRefOf = (run: PipelineRun | undefined): PrRef | null =>
  run?.prUrl === undefined ? null : parsePrUrl(run.prUrl)

const withoutFetchedAt = (summary: PrSummary | undefined): string =>
  summary === undefined ? '' : JSON.stringify({ ...summary, fetchedAt: 0 })

type Seen = Pick<PrSummary, 'counts' | 'reviewDecision'>

const isAllGreen = (seen: Seen): boolean =>
  seen.counts.checksFailed === 0 && seen.counts.checksPending === 0 && seen.counts.checksPassed > 0

function transitionToasts($: EngineInterface, before: Seen | undefined, after: PrSnapshot): void {
  if (before === undefined) return
  if (isAllGreen(after) && !isAllGreen(before)) $.ui.toast(`PR #${after.number}: all checks passed`)
  if (after.counts.threadsOpen > before.counts.threadsOpen) {
    const open = after.counts.threadsOpen
    $.ui.toast(`PR #${after.number}: ${open} open review thread${open === 1 ? '' : 's'}`)
  }
  if (after.reviewDecision === 'APPROVED' && before.reviewDecision !== 'APPROVED') $.ui.toast(`PR #${after.number} approved`)
}

export async function refreshPr(
  $: EngineInterface,
  key: string,
  options: { fresh?: boolean; reason?: string; seedThreads?: boolean } = {},
): Promise<PrState | undefined> {
  const run = (await read($, runs))[key]
  const ref = prRefOf(run)
  if (run === undefined || ref === null) return undefined
  const now = await $.clock.now()
  const current = (await read($, prStates))[key]
  if (!options.fresh && current?.isFetching) return current
  if (!options.fresh && current !== undefined && now - current.fetchedAt < DEBOUNCE_MS) return current
  await update($, prStates, all => ({ ...all, [key]: { ...all[key], fetchedAt: now, isFetching: true } }))
  await $.store.set(pollStoreKey(key), now)

  const fetched = await fetchPr($, ref, now, run.cwd)
  if (!fetched.ok) {
    await update($, prStates, all => ({ ...all, [key]: { ...all[key], error: fetched.error, fetchedAt: now, isFetching: false } }))
    return (await read($, prStates))[key]
  }

  const snapshot = fetched.snapshot
  const next: PrState = { snapshot, fetchedAt: now, isFetching: false }
  await update($, prStates, all => (JSON.stringify(all[key]) === JSON.stringify(next) ? all : { ...all, [key]: next }))
  const isOurs = await concernsSession($, key)
  if (isOurs) transitionToasts($, current?.snapshot ?? run.pr, snapshot)

  const summary = toSummary(snapshot)
  const isNewlyMerged = snapshot.state === 'MERGED' && run.mergedAt === undefined
  if (withoutFetchedAt(summary) !== withoutFetchedAt(run.pr) || isNewlyMerged) {
    await changeRun($, key, existing => ({
      ...existing,
      pr: summary,
      mergedAt: isNewlyMerged ? now : existing.mergedAt,
    }), { touch: false })
  }
  if (isNewlyMerged && isOurs) $.ui.toast(`PR #${snapshot.number} merged · run closes in 5 min`)
  if (options.seedThreads === true) await seedLedgerThreads($, key, snapshot.threads)
  else await ledgerOutsideFindings($, key, snapshot.threads)
  return next
}

const cappedThreads = (ids: readonly string[]): string[] => [...new Set(ids)].slice(-LEDGER_THREAD_CAP)

/** Marks every thread on the PR as seen when an AI review is posted, so only threads opened after it count as outside findings. */
export async function seedLedgerThreads($: EngineInterface, key: string, threads: readonly PrThread[]): Promise<void> {
  const known = (await read($, runs))[key]?.ledgerThreads
  const seeded = cappedThreads([...(known ?? []), ...threads.map(thread => thread.id)])
  if (known !== undefined && seeded.length === known.length && seeded.every((id, at) => id === known[at])) return
  await changeRun($, key, existing => ({ ...existing, ledgerThreads: seeded }), { touch: false })
}

/** Ledgers each review thread a person or another bot opened after the run's first AI review; the pipeline's own findings only join the seen list. */
async function ledgerOutsideFindings($: EngineInterface, key: string, threads: readonly PrThread[]): Promise<void> {
  const run = (await read($, runs))[key]
  const known = run?.ledgerThreads
  if (run === undefined || known === undefined) return
  const fresh = threads.filter(thread => !known.includes(thread.id))
  if (fresh.length === 0) return
  const saved = await changeRun($, key, existing => ({ ...existing, ledgerThreads: cappedThreads([...(existing.ledgerThreads ?? []), ...fresh.map(thread => thread.id)]) }), { touch: false })
  for (const thread of fresh.filter(candidate => !isAiFinding(candidate.comments[0]?.body ?? ''))) {
    await appendLedger($, saved, {
      event: 'outside-finding',
      threadId: thread.id,
      author: thread.comments[0]?.author ?? '',
      ...(thread.path !== '' ? { path: thread.path } : {}),
      ...(run.reviewRound !== undefined ? { afterReviewRound: run.reviewRound } : {}),
    })
  }
}

/** The run an open reply box holds back from refreshing, until ten minutes after the box opened. */
export async function heldKey($: EngineInterface, now: number): Promise<string | null> {
  const box = await read($, replying)
  if (box === null || now - box.openedAt >= REPLY_HOLD_MS) return null
  return box.key
}

/** Proof done and no check pending: nothing left to watch closely. */
const isSettled = (run: PipelineRun, snapshot: PrSnapshot | undefined): boolean => {
  const counts = snapshot?.counts ?? run.pr?.counts
  return run.stages.some(stage => stage.id === 'proof' && stage.status === 'done') && counts !== undefined && counts.checksPending === 0
}

/** When any session last fetched the run's PR. */
async function lastPolledAt($: EngineInterface, run: PipelineRun): Promise<number> {
  const shared = await $.store.get(pollStoreKey(run.key))
  const local = (await read($, prStates))[run.key]?.fetchedAt ?? 0
  return Math.max(typeof shared === 'number' ? shared : 0, local, run.pr?.fetchedAt ?? 0)
}

/** Due once no session fetched it for 55 s, or 5 min when settled. */
export async function isPollDue($: EngineInterface, run: PipelineRun, now: number): Promise<boolean> {
  const gap = isSettled(run, (await read($, prStates))[run.key]?.snapshot) ? SETTLED_POLL_MS : POLL_GAP_MS
  return now - (await lastPolledAt($, run)) >= gap
}

async function firePendingRefresh($: EngineInterface, key: string): Promise<void> {
  pendingRefreshes.delete(key)
  if ((await heldKey($, await $.clock.now())) === key) {
    await schedulePrRefresh($, key, 10_000)
    return
  }
  await refreshPr($, key, { fresh: true, reason: 'scheduled' })
}

/** One pending timer per run: a later request keeps the sooner one. */
export async function schedulePrRefresh($: EngineInterface, key: string, delayMs: number): Promise<void> {
  const run = (await read($, runs))[key]
  if (prRefOf(run) === null) return
  const dueAt = (await $.clock.now()) + delayMs
  const pending = pendingRefreshes.get(key)
  if (pending !== undefined && pending.dueAt <= dueAt) return
  pending?.timer.cancel()
  const timer = $.clock.after(Math.max(1, delayMs), () => {
    void firePendingRefresh($, key).catch(err => $.ui.toast(String(err)))
  })
  pendingRefreshes.set(key, { timer, dueAt })
}

async function resetStuckFetches($: EngineInterface, now: number): Promise<void> {
  const all = await read($, prStates)
  const stuck = Object.entries(all).filter(([, state]) => state.isFetching && now - state.fetchedAt >= STUCK_FETCH_MS)
  if (stuck.length === 0) return
  await update($, prStates, states => ({
    ...states,
    ...Object.fromEntries(stuck.map(([key, state]) => [key, { ...state, isFetching: false }])),
  }))
}

const DAY_MS = 86_400_000
export const IDLE_NO_PR_MS = 3 * DAY_MS
export const IDLE_WITH_PR_MS = 14 * DAY_MS

/** Why an open run should close now, or null: merged 5 min ago, PR closed unmerged, or idle too long. */
export function endReason(run: PipelineRun, now: number): string | null {
  if (run.closedAt !== undefined) return null
  if (run.mergedAt !== undefined) return now - run.mergedAt >= CLOSE_AFTER_MS ? 'closed' : null
  if (run.pr?.state === 'CLOSED' && run.pr.fetchedAt >= run.updatedAt) return 'closed · PR closed without merge'
  const idle = now - run.updatedAt
  if (run.prUrl === undefined && idle >= IDLE_NO_PR_MS) return 'closed · no PR, idle 3 days'
  if (idle >= IDLE_WITH_PR_MS) return 'closed · idle 14 days'
  return null
}

async function closeEndedRuns($: EngineInterface, now: number): Promise<void> {
  for (const run of Object.values(await read($, runs))) {
    const reason = endReason(run, now)
    if (reason === null) continue
    const isOurs = await concernsSession($, run.key)
    await closeRun($, run.key)
    if (isOurs) $.ui.toast(`Run ${run.ticket ?? run.branch} ${reason}`)
  }
}

const isPolled = (run: PipelineRun | undefined): run is PipelineRun =>
  run?.prUrl !== undefined && run.closedAt === undefined && run.pr?.state !== 'CLOSED'

/** The run in `candidates` whose PR was fetched longest ago, when that was at least `gap` ago. */
async function stalestRun($: EngineInterface, candidates: PipelineRun[], now: number, gap: number): Promise<PipelineRun | undefined> {
  const polled = await Promise.all(candidates.map(async run => ({ run, at: await lastPolledAt($, run) })))
  const stalest = polled.sort((a, b) => a.at - b.at)[0]
  if (stalest === undefined || now - stalest.at < gap) return undefined
  return stalest.run
}

/**
 * Polls the picked run, then the session's other run fetched longest ago, so its merge is seen and it closes;
 * another session's run only once no session fetched it for six hours.
 */
export async function tick($: EngineInterface): Promise<void> {
  const now = await $.clock.now()
  await resetStuckFetches($, now)
  await closeEndedRuns($, now)
  await pruneStore($)
  const held = await heldKey($, now)
  const all = await read($, runs)
  const key = await pickedKeyFor($)
  const selected = key === null ? undefined : all[key]
  if (isPolled(selected) && selected.key !== held && (await isPollDue($, selected, now))) await refreshPr($, selected.key, { reason: 'poll' })
  const scope = await sessionScope($)
  const others = Object.values(all).filter(run => run.key !== key && run.key !== held && run.mergedAt === undefined && isPolled(run))
  const related = await stalestRun($, others.filter(run => isSessionKey(run.key, scope)), now, OTHER_RUN_POLL_MS)
  if (related !== undefined) await refreshPr($, related.key, { reason: 'poll-other' })
  const foreign = await stalestRun($, others.filter(run => !isSessionKey(run.key, scope)), now, FOREIGN_RUN_POLL_MS)
  if (foreign !== undefined) await refreshPr($, foreign.key, { reason: 'poll-foreign' })
}

export const failedChecks = (snapshot: PrSnapshot): PrSnapshot['checks'] =>
  snapshot.checks.filter(check => ['failure', 'error', 'timed_out', 'action_required', 'cancelled', 'startup_failure'].includes(check.conclusion ?? ''))

/** Failed runs not rerun yet for this snapshot. */
export const rerunnableIds = (key: string, snapshot: PrSnapshot): string[] => [
  ...new Set(
    failedChecks(snapshot)
      .map(check => check.runId)
      .filter((runId): runId is string => runId !== undefined && !rerunDone.has(`${key}|${snapshot.fetchedAt}|${runId}`)),
  ),
]

export const failingRunIds = (snapshot: PrSnapshot): string[] => [
  ...new Set(failedChecks(snapshot).map(check => check.runId).filter((runId): runId is string => runId !== undefined)),
]

const runContext = (run: PipelineRun, ref: PrRef): string =>
  `repo ${ref.slug}, ticket ${run.ticket ?? 'none'}${run.tier ? `, tier ${run.tier}` : ''}`

export const reviewPrompt = (run: PipelineRun, ref: PrRef): string =>
  `Run the pr-pipeline:review skill for PR #${ref.number} (${runContext(run, ref)}).`

export const riskPrompt = (run: PipelineRun, ref: PrRef): string =>
  `Run the pr-pipeline:risk skill for PR #${ref.number} (${runContext(run, ref)}).`

export const fixCiPrompt = (ref: PrRef, runIds: string[]): string => {
  const commands = runIds.map(runId => `\`gh run view ${runId} --log-failed --repo ${ref.slug}\``).join(', ')
  const source = commands === '' ? `the failing checks of PR #${ref.number}` : commands
  return `CI is failing on PR #${ref.number} (repo ${ref.slug}). Read the failing logs with ${source} first. ` +
    'A failure outside the code the branch changes (a timeout, a runner or network error, a test the diff cannot reach) gets one rerun (gh run rerun <runId> --failed), not a fix. ' +
    'Otherwise fix the cause, commit and push, without changing a workflow or rule file. After three fix pushes for the same check, stop and list what each one changed. ' +
    'Record a did on the address stage of the pipeline.'
}

export const syncPrompt = (ref: PrRef, snapshot: PrSnapshot): string =>
  `PR #${ref.number} (repo ${ref.slug}) is behind ${snapshot.baseRefName}. Merge ${snapshot.baseRefName} into ${snapshot.headRefName}, resolve any conflicts, run the affected tests, push, and record a did on the address stage of the pipeline.`

export const deltaReviewPrompt = (run: PipelineRun, ref: PrRef, reviewedSha: string, headSha: string): string =>
  `Run the pr-pipeline:review skill on PR #${ref.number} for the commits after ${reviewedSha} only (git diff ${reviewedSha}..${headSha}), passing branch "${run.key}". Then re-run the acceptance check and the proof if they were done.`

/** `3 commits since AI review · proof stale`; null while the review judged the current head or recorded no commit. */
export function staleVerdictText(run: PipelineRun, snapshot: PrSnapshot): string | null {
  const head = snapshot.headSha
  const reviewed = run.stages.find(stage => stage.id === 'review')?.headSha
  if (head === undefined || reviewed === undefined || reviewed === head) return null
  const at = snapshot.commitShas.indexOf(reviewed)
  const since = at < 0 ? null : snapshot.commitShas.length - 1 - at
  const proof = run.stages.find(stage => stage.id === 'proof')
  const isProofStale = proof?.status === 'done' && proof.headSha !== undefined && proof.headSha !== head
  const lead = since === null ? 'AI review predates a force-push' : `${since} commit${since === 1 ? '' : 's'} since AI review`
  return `${lead}${isProofStale ? ' · proof stale' : ''}`
}

export const fixThreadPrompt = (thread: PrThread): string => {
  const first = thread.comments[0]
  const where = `${thread.path}${thread.line !== null ? `:${thread.line}` : ''}`
  return `Address the review comment at ${first?.url ?? where} (${where}, by ${first?.author ?? 'unknown'}): fix it, commit, reply in the thread with what changed and the SHA, record a did on the address stage. ` +
    'Resolve the thread only when it is an AI review finding; a thread a person opened stays open for its author. ' +
    'When the fix would need a workflow, rule or settings file, change no code and reply with what it needs instead.'
}

async function claimBusy($: EngineInterface, key: string): Promise<boolean> {
  if ((await read($, prBusy)) !== null) return false
  await update($, prBusy, () => key)
  return true
}

async function releaseBusy($: EngineInterface): Promise<void> {
  await update($, prBusy, () => null)
}

export async function mergeFromPane($: EngineInterface, key: string, method: MergeMethod): Promise<void> {
  const run = (await read($, runs))[key]
  const ref = prRefOf(run)
  if (run === undefined || ref === null || !(await claimBusy($, key))) return
  try {
    const chosen = run.mergeMethod ?? method
    const answer = await $.ui.ask(`Merge #${ref.number} with ${chosen}?`, ['Merge', 'Cancel']).catch(() => 'Cancel')
    if (answer !== 'Merge') return
    const merged = await mergePr($, ref, chosen, run.cwd)
    if (!merged.ok) {
      $.ui.toast(`Merge failed: ${merged.error}`)
      return
    }
  } finally {
    await releaseBusy($)
  }
  await refreshPr($, key, { fresh: true, reason: 'merged' })
}

export async function rerunFromPane($: EngineInterface, key: string): Promise<void> {
  const run = (await read($, runs))[key]
  const ref = prRefOf(run)
  const snapshot = (await read($, prStates))[key]?.snapshot
  if (run === undefined || ref === null || snapshot === undefined || !(await claimBusy($, key))) return
  try {
    for (const runId of rerunnableIds(key, snapshot)) {
      rerunDone.add(`${key}|${snapshot.fetchedAt}|${runId}`)
      const rerun = await rerunFailed($, ref, runId, run.cwd)
      if (!rerun.ok) $.ui.toast(`Rerun failed: ${rerun.error}`)
    }
  } finally {
    await releaseBusy($)
  }
  await schedulePrRefresh($, key, 5_000)
}

export async function replyFromPane($: EngineInterface, key: string, threadId: string, body: string): Promise<void> {
  const run = (await read($, runs))[key]
  const ref = prRefOf(run)
  if (run === undefined || ref === null || body.trim() === '' || !(await claimBusy($, key))) return
  try {
    const replied = await replyToThread($, ref, threadId, body, run.cwd)
    if (!replied.ok) {
      $.ui.toast(`Reply failed: ${replied.error}`)
      return
    }
    await update($, drafts, all => Object.fromEntries(Object.entries(all).filter(([id]) => id !== threadId)))
    await update($, replying, () => null)
  } finally {
    await releaseBusy($)
  }
  await refreshPr($, key, { fresh: true, reason: 'replied' })
}

export async function resolveFromPane($: EngineInterface, key: string, threadId: string): Promise<void> {
  const run = (await read($, runs))[key]
  const ref = prRefOf(run)
  if (run === undefined || ref === null || !(await claimBusy($, key))) return
  try {
    const resolved = await resolveThread($, ref, threadId, run.cwd)
    if (!resolved.ok) {
      $.ui.toast(`Resolve failed: ${resolved.error}`)
      return
    }
  } finally {
    await releaseBusy($)
  }
  await refreshPr($, key, { fresh: true, reason: 'resolved' })
}
