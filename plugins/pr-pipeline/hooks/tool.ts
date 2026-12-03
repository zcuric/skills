import { atom, read, update } from 'claude-code'
import type { EngineInterface, TurnUsage } from 'claude-code'

import type {
  Criterion,
  CriterionInput,
  Detail,
  FindingCounts,
  LabelState,
  Met,
  PipelineAction,
  PipelineOptions,
  PipelineRun,
  PipelineToolInput,
  PrRef,
  PrSnapshot,
  PrState,
  PrThread,
  ProfileLabels,
  ReviewVerdict,
  Risk,
  Runs,
  Stage,
  StageId,
  StageLink,
  StageModel,
  StageStatus,
  Tier,
} from '../types'
import { insideCriteriaDir, mentionRefusal } from './checks'
import { currentBranch, gh, git, parsePrUrl, prHeadRef, prHeadSha, prPageUrl, replyToThread, resolveThread } from './github'
import { appendLedger, ledgerPath, summarizeLedger } from './ledger'
import { pushes } from './push'
import { failedChecks, prRefOf, refreshPr, schedulePrRefresh, seedLedgerThreads, staleVerdictText } from './pr'
import { resolveProfile } from './profile'
import type { ProfileOutcome, ProfileResult } from './profile'
import { aiReviewCount, eventConflict, isAiReviewBody, labelsOnPr, listReviews, parseReviewFile, postedForHead, postReview, prepareReview, swapLabels } from './review'
import type { ListedReview, Posted } from './review'
import { STRIP_STAGES, writeStrip } from './strip'
import type { StripOutcome } from './strip'
import {
  AMBITIONS, BACKENDS, CLAUDE_MODELS, EFFORTS, STAGES, TRACKERS, addSessionKey, branchOfKey, changeRun, closeRun, currentStageId, ensureHarnesses, followStoreOnce,
  freshRun, isOpenRun, isSessionKey, isStageId, isTrunk, openPane, pipelineOptions, rekeyRun, repoFor, resolveRun, runCheckout, runKey, runKeyOf,
  runModes, sessionScope, shortModel, stageLabel, watchPr, worktreeOf, writeConfig,
} from './runs'
import type { ResolvedRun } from './runs'

const runs = atom({ plugin: 'pr-pipeline', key: 'runs' } as const, {} as Runs)
const selectedKey = atom({ plugin: 'pr-pipeline', key: 'selectedKey' } as const, null as string | null)
const openStage = atom({ plugin: 'pr-pipeline', key: 'openStage' } as const, null as StageId | null)
const prStates = atom({ plugin: 'pr-pipeline', key: 'pr' } as const, {} as Record<string, PrState>)
const ghAttach = atom({ plugin: 'pr-pipeline', key: 'ghAttach' } as const, null as boolean | null)

const ACTIONS: readonly PipelineAction[] = [
  'start', 'stage', 'link', 'unlink', 'status', 'pr', 'pr-reply', 'pr-resolve', 'settings', 'profile', 'close',
  'batch', 'strip', 'review-prepare', 'review-post', 'guard-allow', 'ci-fix', 'pr-create', 'labels', 'comment', 'sync', 'ledger',
]
const READ_ONLY: readonly PipelineAction[] = ['status', 'pr', 'settings', 'profile', 'ledger']
const RUN_ONLY: readonly PipelineAction[] = [
  'stage', 'link', 'unlink', 'strip', 'review-prepare', 'review-post', 'guard-allow', 'ci-fix', 'pr-create', 'labels', 'comment', 'sync', 'ledger',
]
const VERDICTS: readonly ReviewVerdict[] = ['lgtm', 'changes_requested']
const STATUSES: readonly StageStatus[] = ['pending', 'running', 'done', 'failed', 'skipped']
const ENDINGS: readonly StageStatus[] = ['done', 'failed', 'skipped']
const TIERS: readonly Tier[] = ['S', 'M', 'L']
const RISKS: readonly Risk[] = ['low', 'medium', 'high']
const METS: readonly Met[] = ['yes', 'partial', 'no']
const DETAILS: readonly Detail[] = ['summary', 'threads', 'full', 'guard']
const DETAIL_ACTIONS: Record<Detail, readonly PipelineAction[]> = { summary: ['status', 'pr'], full: ['status', 'pr', 'ledger'], threads: ['pr'], guard: ['profile'] }
const TITLE_LENGTH = 120
const PR_PAGE = /\/pull\/\d+\/?$/
const BRANCH_MOVE = /\bgit\s+(checkout\s+-b|switch\s+(?:-c|--create)|branch\s+(?:-m|-M|--move)|worktree\s+add\b[^;&|\n]*?\s-[bB])\s+([^;&|\n]+)/
const REFRESH_STAGES: readonly StageId[] = ['pr', 'review', 'address', 'proof']
const VERDICT_STAGES: readonly StageId[] = ['review', 'acceptance', 'proof']
const SHA = /^[0-9a-f]{7,40}$/i
const CI_FIX_CAP = 3
const ROUND_CAP = 3
const FINDING_LEVELS: ReadonlyArray<keyof FindingCounts> = ['high', 'medium', 'low']
const BASE_STALE_FLAG = 'Base not fetched; rule files read from the branch'
const GUARD_UNCHECKED = 'Guarded paths not checked: '
// Host-agnostic so GitHub Enterprise PR urls are captured too.
const PR_URL = /https?:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/pull\/\d+/
const ISSUE_URL = /^https?:\/\/[^/\s]+\/([^/\s]+\/[^/\s]+)\/issues\/(\d+)/
const ISSUE_TICKET = /^(?:([\w.-]+\/[\w.-]+))?#?(\d+)$/
const ANY_URL = /https?:\/\/\S+/
const PR_TYPES = ['bug', 'feature'] as const
const COMMENT_TARGETS = ['pr', 'issue'] as const
const STATE_LABELS: Record<LabelState, keyof ProfileLabels> = { review: 'stateReview', verified: 'aiVerified', ready: 'readyToMerge', needsWork: 'needsWork' }

export type ToolAnswer = { result: string } | { deny: string }

const deny = (text: string): ToolAnswer => ({ deny: `pr-pipeline: ${text}` })

async function homeOf($: EngineInterface): Promise<string | undefined> {
  return $.env.get('HOME').catch(() => undefined)
}

const repairedPrUrl = (url: string | undefined): string | undefined => {
  const ref = url === undefined ? null : parsePrUrl(url)
  return ref === null ? undefined : prPageUrl(ref)
}

const withStage = (run: PipelineRun, id: StageId, fn: (stage: Stage) => Stage): PipelineRun => ({
  ...run,
  stages: run.stages.map(stage => (stage.id === id ? fn(stage) : stage)),
})

/** The run with `flag` on its current stage (proof once every stage is closed), unless a stage already carries it. */
const withFlagOnce = (run: PipelineRun, flag: string): PipelineRun =>
  run.stages.some(stage => stage.flags.includes(flag))
    ? run
    : withStage(run, currentStageId(run) ?? 'proof', stage => ({ ...stage, flags: [...stage.flags, flag] }))

const withLink = (stage: Stage, link: StageLink): Stage =>
  stage.links.some(known => known.href === link.href)
    ? { ...stage, links: stage.links.map(known => (known.href === link.href ? link : known)) }
    : { ...stage, links: [...stage.links, link] }

const withCriterion = (criteria: Criterion[], criterion: Criterion): Criterion[] =>
  criteria.some(known => known.text === criterion.text)
    ? criteria.map(known => (known.text === criterion.text ? criterion : known))
    : [...criteria, criterion]

/** The run with `link` on the stage; a PR page from the run's repo becomes its PR when it has none, or on the pr stage. */
const linkedRun = (existing: PipelineRun, stageId: StageId, link: StageLink): PipelineRun => {
  const linkedPrUrl = PR_PAGE.test(link.href) ? repairedPrUrl(link.href) ?? link.href : undefined
  const linkedSlug = parsePrUrl(link.href)?.slug
  const isRunRepo = existing.repo === undefined || linkedSlug?.toLowerCase() === existing.repo.toLowerCase()
  const isAdopted = linkedPrUrl !== undefined && isRunRepo && (existing.prUrl === undefined || stageId === 'pr')
  return withStage({ ...existing, prUrl: isAdopted ? linkedPrUrl : existing.prUrl }, stageId, stage => withLink(stage, link))
}

const criterionOf = (input: CriterionInput): Criterion =>
  ({ text: input.criterion, met: input.met, ...(input.evidence !== undefined ? { evidence: input.evidence } : {}) })

const isCriterionInput = (value: unknown): value is CriterionInput => {
  const record = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>
  return typeof record.criterion === 'string' && record.criterion !== '' && METS.includes(record.met as Met) &&
    (record.evidence === undefined || typeof record.evidence === 'string')
}

const isLinkInput = (value: unknown): value is StageLink => {
  const record = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>
  return typeof record.href === 'string' && record.href !== '' && (record.label === undefined || typeof record.label === 'string')
}

const stripText = (outcome: StripOutcome | null): string | null => {
  if (outcome === null) return null
  if (outcome.status === 'updated') return 'Strip updated.'
  if (outcome.status === 'unchanged') return 'Strip unchanged.'
  if (outcome.status === 'failed') return `Strip not updated: ${outcome.error}.`
  return 'Strip not updated: no pipeline-status markers in the PR body.'
}

/** A percentage; a fraction below 1 is a ratio sent by mistake. */
const isPercent = (value: unknown): boolean =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 && !(value > 0 && value < 1)

const stageModel = (input: PipelineToolInput, known: StageModel | undefined): StageModel | undefined => {
  if (input.backend === undefined && input.model === undefined && input.effort === undefined) return known
  const backend = input.backend ?? known?.backend ?? 'claude'
  const isSameBackend = backend === known?.backend
  const given = input.model ?? (isSameBackend ? known?.model : undefined)
  const model = backend === 'claude' && given !== undefined ? shortModel(given) : given
  const effort = input.effort ?? (isSameBackend ? known?.effort : undefined)
  return { backend, ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}) }
}

const isOpenStage = (stage: Stage): boolean => stage.status === 'pending' || stage.status === 'running'

/** Earlier stages a stage starts beside: e2e beside the review and its fixes, merge risk beside the acceptance check. */
const STARTS_BESIDE: Partial<Record<StageId, readonly StageId[]>> = { verify: ['review', 'address'], risk: ['acceptance'] }

const stageList = (stages: Stage[]): string => stages.map(stage => `${stage.id} (${stage.status})`).join(', ')

/** Every non-empty string of a string-or-list input, in order. */
const entries = (value: string | string[] | undefined): string[] =>
  (Array.isArray(value) ? value : [value]).filter((item): item is string => typeof item === 'string' && item !== '')

const counted = (name: string, count: number): string | null => {
  if (count === 0) return null
  return count === 1 ? name : `${count} ${name}`
}

const stageSummary = (stage: Stage): Record<string, unknown> => ({
  id: stage.id,
  status: stage.status,
  ...(stage.attempt !== undefined ? { attempt: stage.attempt } : {}),
  ...(stage.summary ? { summary: stage.summary } : {}),
  ...(stage.confidence !== undefined ? { confidence: stage.confidence } : {}),
  ...(stage.headSha !== undefined ? { headSha: stage.headSha } : {}),
  ...(stage.flags.length > 0 ? { flags: stage.flags } : {}),
  ...(stage.did.length > 0 ? { did: stage.did.length } : {}),
  ...(stage.notes.length > 0 ? { notes: stage.notes.length } : {}),
  ...(stage.criteria.length > 0 ? { criteria: stage.criteria.length } : {}),
})

/** The run with each stage cut to its status, verdict, flags and counts. */
export const runSummary = (run: PipelineRun): Record<string, unknown> => ({ ...run, stages: run.stages.map(stageSummary) })

const firstLine = (text: string): string => (text.split('\n').map(line => line.trim()).find(line => line !== '') ?? '').slice(0, TITLE_LENGTH)

const threadPlace = (thread: PrThread): Record<string, unknown> => ({
  id: thread.id,
  path: thread.path,
  ...(thread.line !== null ? { line: thread.line } : {}),
  isResolved: thread.isResolved,
  ...(thread.isOutdated ? { isOutdated: true } : {}),
})

const threadSummary = (thread: PrThread): Record<string, unknown> => {
  const first = thread.comments[0]
  const last = thread.comments[thread.comments.length - 1]
  return {
    ...threadPlace(thread),
    ...(first !== undefined ? { author: first.author } : {}),
    ...(last !== undefined ? { last: last.author } : {}),
    replies: Math.max(thread.comments.length - 1, 0),
    ...(first !== undefined ? { title: firstLine(first.body) } : {}),
  }
}

const threadComments = (thread: PrThread): Record<string, unknown> => ({
  ...threadPlace(thread),
  comments: thread.comments.map(comment => ({
    author: comment.author,
    body: comment.body,
    ...(comment.url !== '' ? { url: comment.url } : {}),
    ...(comment.createdAt !== '' ? { createdAt: comment.createdAt } : {}),
  })),
})

const prHeadline = (snapshot: PrSnapshot): Record<string, unknown> => ({
  number: snapshot.number,
  url: snapshot.url,
  state: snapshot.state,
  isDraft: snapshot.isDraft,
  baseRefName: snapshot.baseRefName,
  mergeable: snapshot.mergeable,
  mergeState: snapshot.mergeState,
  reviewDecision: snapshot.reviewDecision,
  ...(snapshot.headSha !== undefined ? { headSha: snapshot.headSha } : {}),
  labels: snapshot.labels,
  counts: snapshot.counts,
  fetchedAt: snapshot.fetchedAt,
  failing: failedChecks(snapshot).map(check => ({
    name: check.name,
    conclusion: check.conclusion,
    ...(check.runId !== undefined ? { runId: check.runId } : {}),
    ...(check.url !== undefined ? { url: check.url } : {}),
  })),
  pending: snapshot.checks.filter(check => check.status !== 'completed').map(check => check.name),
})

/** The PR's state, failing and pending checks, and one line per thread. */
export const prSummaryAnswer = (snapshot: PrSnapshot): Record<string, unknown> =>
  ({ ...prHeadline(snapshot), threads: snapshot.threads.map(threadSummary) })

/** The summary with the unresolved threads in full, hunks left out. */
export const prThreadsAnswer = (snapshot: PrSnapshot): Record<string, unknown> => {
  const open = snapshot.threads.filter(thread => !thread.isResolved)
  return { ...prHeadline(snapshot), threads: open.map(threadComments), resolved: snapshot.threads.length - open.length }
}

const prAnswer = (snapshot: PrSnapshot, detail: Detail | undefined): Record<string, unknown> | PrSnapshot => {
  if (detail === 'full') return snapshot
  if (detail === 'threads') return prThreadsAnswer(snapshot)
  return prSummaryAnswer(snapshot)
}

const guardAnswer = (result: ProfileResult & { newGuarded?: string[] }): Record<string, unknown> => ({
  guard: result.guard,
  ...(result.guardReason !== undefined ? { guardReason: result.guardReason } : {}),
  ...(result.baseStale === true ? { baseStale: true } : {}),
  ...(result.base !== undefined ? { base: result.base } : {}),
  ...(result.baseRef !== undefined ? { baseRef: result.baseRef } : {}),
  ...(result.changedGuarded !== undefined ? { changedGuarded: result.changedGuarded } : {}),
  ...(result.newGuarded !== undefined ? { newGuarded: result.newGuarded } : {}),
})

const detailRefusal = (input: PipelineToolInput): string | null => {
  if (input.detail === undefined) return null
  if (!DETAILS.includes(input.detail)) return `"detail" must be one of ${DETAILS.join(', ')}.`
  const actions = DETAIL_ACTIONS[input.detail]
  const named = actions.length > 1 ? `${actions.slice(0, -1).join(', ')} and ${actions[actions.length - 1]}` : actions.join('')
  if (!actions.includes(input.action)) return `"detail" ${input.detail} is for ${named} only, not ${input.action}.`
  if (input.detail === 'guard' && input.save === true) return '"detail" guard cannot go with "save": true; save without it.'
  return null
}

/** The snapshot of a refresh that succeeded; a failed fetch keeps the old one beside its error, which is no snapshot. */
const freshSnapshot = (state: PrState | undefined): PrSnapshot | undefined => (state?.error === undefined ? state?.snapshot : undefined)

const fetchError = (state: PrState | undefined): string => state?.error ?? 'PR not fetched'

/** What the pane's stale row says of an open run from its last PR fetch: commits landed after the AI review; null when none did. */
async function staleOf($: EngineInterface, run: PipelineRun): Promise<string | null> {
  const snapshot = (await read($, prStates))[run.key]?.snapshot
  if (run.closedAt !== undefined || snapshot === undefined || snapshot.state !== 'OPEN') return null
  return staleVerdictText(run, snapshot)
}

const noRunText = (key: string, all: Runs): string => {
  const open = Object.values(all).filter(run => isOpenRun(run) && !run.prOnly).map(run => run.key)
  return `no run for ${key}. Open runs: ${open.length > 0 ? open.join(', ') : 'none'}. Pass branch: "<run key>" or call start.`
}

/** The session's model for a claude `running` call that names none; the engine has no session effort to read. */
async function withSessionModel($: EngineInterface, input: PipelineToolInput): Promise<PipelineToolInput> {
  if (input.status !== 'running' || input.model !== undefined || (input.backend ?? 'claude') !== 'claude') return input
  const model = await $.session.model().catch(() => undefined)
  if (model === undefined || model === '') return input
  return { ...input, backend: 'claude', model }
}

const isValidSetting = (field: string, value: unknown, options: PipelineOptions): boolean => {
  if (!(field in options) || typeof value !== 'string' || value === '') return false
  if (field === 'review_model') return true
  return pipelineOptions({ ...options, [field]: value })[field as keyof PipelineOptions] === value
}

const settingsRefusal = (set: Record<string, unknown>, options: PipelineOptions): string | null => {
  if ('review_command' in set) {
    return '"review_command" is a shell command, so only a person sets it: in /config pr-pipeline.review_command or the pane\'s Settings.'
  }
  if (set.reviewer === 'custom' && options.review_command === '') {
    return 'reviewer "custom" needs a review_command to run: ask the person to set /config pr-pipeline.review_command first.'
  }
  return null
}

async function settingsAnswer($: EngineInterface, input: PipelineToolInput, options: PipelineOptions): Promise<ToolAnswer> {
  const set: Record<string, unknown> = input.set ?? {}
  const refusal = settingsRefusal(set, options)
  if (refusal !== null) return deny(refusal)
  const applied: Record<string, string> = {}
  const refused: Record<string, string> = {}
  for (const [field, value] of Object.entries(set)) {
    if (!isValidSetting(field, value, options)) {
      refused[field] = 'not a valid value'
      continue
    }
    const written = await writeConfig($, field as keyof PipelineOptions, String(value))
    if (written.deny === undefined) applied[field] = String(value)
    if (written.deny !== undefined) refused[field] = written.deny
  }
  const found = await ensureHarnesses($)
  const report = Object.keys(refused).length > 0 ? { refused } : {}
  return { result: JSON.stringify({ ...options, ...applied, ...report, harnesses: found, claudeModels: CLAUDE_MODELS, efforts: EFFORTS }) }
}

/** The commit a verdict judged: the given sha, else the PR head on GitHub, else HEAD of the run's checkout; null when unknown. */
async function verdictSha($: EngineInterface, input: PipelineToolInput, run: PipelineRun): Promise<string | null> {
  if (input.sha !== undefined) return input.sha
  const ref = prRefOf(run)
  if (ref !== null) return prHeadSha($, ref, run.cwd)
  const head = await git($, ['rev-parse', 'HEAD'], await runCheckout($, run))
  const sha = head.ok ? head.stdout.trim() : ''
  return SHA.test(sha) ? sha : null
}

/** The run with `Guarded paths not checked: <reason>` on its current stage, unless it already carries one. */
const withUncheckedGuardFlag = (run: PipelineRun, reason: string): PipelineRun =>
  run.stages.some(stage => stage.flags.some(flag => flag.startsWith(GUARD_UNCHECKED)))
    ? run
    : withFlagOnce(run, `${GUARD_UNCHECKED}${reason}`)

/** Whether a profile call may still take the run's first guarded set: implement not started and the guard read. */
const takesGuardedAtStart = (run: PipelineRun, isProfileCall: boolean, result: ProfileResult): boolean =>
  isProfileCall && run.guardedAtStart === undefined && result.guard === 'known' &&
  run.stages.find(stage => stage.id === 'implement')?.status === 'pending'

/**
 * Resolves the run's profile against its PR base and keeps the criteria dir, merge method and labels on the run; only a profile
 * call before implement starts keeps the first guarded set, and a profile call flags a guard it could not read.
 */
async function applyProfile(
  $: EngineInterface, key: string, run: PipelineRun, options: { save?: boolean; isProfileCall?: boolean } = {},
): Promise<ProfileOutcome> {
  const isProfileCall = options.isProfileCall === true
  const prBase = prRefOf(run) === null ? '' : (await refreshPr($, key))?.snapshot?.baseRefName ?? ''
  const resolved = await resolveProfile($, run, { save: options.save === true, ...(prBase !== '' ? { prBase } : {}) })
  if (!resolved.ok) return resolved
  const { criteriaDir, profile, changedGuarded } = resolved.result
  const saved = await changeRun($, key, existing => {
    const profiled = {
      ...existing,
      criteriaDir,
      mergeMethod: profile.mergeMethod,
      labels: profile.labels,
      profileUntil: profile.until,
      ...(resolved.result.baseRef !== undefined ? { baseRef: resolved.result.baseRef } : {}),
      ...(takesGuardedAtStart(existing, isProfileCall, resolved.result) ? { guardedAtStart: changedGuarded ?? [] } : {}),
    }
    const stale = resolved.result.baseStale === true ? withFlagOnce(profiled, BASE_STALE_FLAG) : profiled
    return isProfileCall && resolved.result.guard === 'unknown' ? withUncheckedGuardFlag(stale, resolved.result.guardReason ?? 'unknown') : stale
  })
  const atStart = saved.guardedAtStart ?? []
  const newGuarded = changedGuarded?.filter(path => !atStart.includes(path))
  return { ok: true, result: { ...resolved.result, ...(newGuarded !== undefined ? { newGuarded } : {}) } }
}

async function profileAnswer($: EngineInterface, input: PipelineToolInput, key: string, run: PipelineRun, options: PipelineOptions): Promise<ToolAnswer> {
  const resolved = await applyProfile($, key, run, { save: input.save === true, isProfileCall: true })
  if (!resolved.ok) return deny(resolved.error)
  if (input.detail === 'guard') return { result: JSON.stringify(guardAnswer(resolved.result)) }
  const { profile } = resolved.result
  const invalid = [
    ...(isStageId(profile.until) ? [] : [`until: "${String(profile.until)}"`]),
    ...(AMBITIONS.includes(profile.ambition) ? [] : [`ambition: "${String(profile.ambition)}"`]),
  ]
  const modes = runModes(run, options, profile)
  return { result: JSON.stringify({ ...resolved.result, profile: { ...profile, ...modes }, ...(invalid.length > 0 ? { invalid } : {}) }) }
}

/** Why `what` must not run: its stage comes after the run's resolved until; null when it does not. */
const pastUntilRefusal = (run: PipelineRun, options: PipelineOptions, what: string, id: StageId): string | null => {
  const { until } = runModes(run, options)
  const index = (stage: StageId): number => STAGES.findIndex(meta => meta.id === stage)
  if (index(id) <= index(until)) return null
  return `${what} is past this run's until ("${until}"). To carry on, call start for the same ticket with until: "${id}" or later.`
}

async function stripAnswer($: EngineInterface, run: PipelineRun): Promise<ToolAnswer> {
  const ref = prRefOf(run)
  if (ref === null) return deny('this run has no PR.')
  const outcome = await writeStrip($, run, ref)
  if (outcome.status === 'failed') return deny(`strip not updated: ${outcome.error}`)
  return { result: JSON.stringify({ strip: outcome.status, ...(outcome.line !== undefined ? { line: outcome.line } : {}) }) }
}

async function reviewPrepareAnswer($: EngineInterface, input: PipelineToolInput, key: string, run: PipelineRun): Promise<ToolAnswer> {
  const ref = prRefOf(run)
  if (ref === null) return deny('this run has no PR.')
  if (input.since !== undefined && !SHA.test(input.since)) return deny('"since" must be a commit sha (7 to 40 hex characters).')
  const state = await refreshPr($, key, { fresh: true, reason: 'tool' })
  const snapshot = freshSnapshot(state)
  const cwd = await runCheckout($, run)
  if ((await currentBranch($, cwd)) !== run.branch) return deny(`no checkout holds branch ${run.branch}`)
  const prHead = snapshot?.headSha
  if (prHead !== undefined) {
    const head = await git($, ['rev-parse', 'HEAD'], cwd)
    const checkoutHead = head.ok ? head.stdout.trim() : ''
    if (checkoutHead !== prHead) {
      return deny(`checkout HEAD ${checkoutHead === '' ? 'unknown' : checkoutHead.slice(0, 7)} is not the PR head ${prHead.slice(0, 7)}: ` +
        'push the branch or check out the PR head, then call review-prepare again.')
    }
  }
  const resolved = await applyProfile($, key, run)
  if (!resolved.ok) return deny(resolved.error)
  const top = await git($, ['rev-parse', '--show-toplevel'], cwd)
  const root = top.ok && top.stdout.trim() !== '' ? top.stdout.trim() : cwd
  const prepared = await prepareReview($, {
    branch: run.branch,
    root,
    criteriaDir: resolved.result.criteriaDir,
    profile: resolved.result.profile,
    baseRef: resolved.result.baseRef,
    since: input.since,
    ref,
    cwd,
    threads: snapshot?.threads ?? [],
  })
  const missing = [
    ...prepared.missing,
    ...(snapshot === undefined ? [`review threads: ${state?.error ?? 'PR not fetched'}`] : []),
    ...(prHead === undefined ? [`PR head: ${state?.error ?? 'not returned'}, so the checkout was not compared with it`] : []),
  ]
  return { result: JSON.stringify({ ...prepared, missing }) }
}

const isCount = (value: unknown): boolean => typeof value === 'number' && Number.isInteger(value) && value >= 0

const isFindingCounts = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && !Array.isArray(value) &&
  Object.entries(value).every(([level, count]) => FINDING_LEVELS.includes(level as keyof FindingCounts) && isCount(count))

const reviewPostRefusal = (input: PipelineToolInput): string | null => {
  const verdict = input.verdict
  if (verdict === undefined || !VERDICTS.includes(verdict)) return `"verdict" must be one of ${VERDICTS.join(', ')}.`
  if (typeof input.score !== 'number' || !Number.isInteger(input.score) || input.score < 1 || input.score > 5) return '"score" must be a whole number from 1 to 5.'
  if (input.confidence === undefined) return '"confidence" is required: a percentage from 0 to 100.'
  if (input.held !== undefined && !isCount(input.held)) return '"held" must be a count.'
  if (input.findings !== undefined && !isFindingCounts(input.findings)) return '"findings" must be { high?, medium?, low? } counts.'
  return null
}

const stripState = (outcome: StripOutcome): string => (outcome.status === 'failed' ? `failed: ${outcome.error}` : outcome.status)

/** `lgtm · 4/5` or `changes requested · 3/5`, with ` · 2 held` when findings were held back. */
const reviewSummary = (verdict: ReviewVerdict, score: number, held: number): string =>
  [verdict === 'lgtm' ? 'lgtm' : 'changes requested', `${score}/5`, ...(held > 0 ? [`${held} held`] : [])].join(' · ')

type RoundOutcome = { round: number } | { refusal: string }

/** The round of this review: a reused AI review keeps its own; refused past the cap, or when the reviews cannot be listed, unless overridden. */
const roundOf = (reviews: readonly ListedReview[] | null, reused: ListedReview | null, run: PipelineRun, override: boolean): RoundOutcome => {
  if (reviews === null) {
    return override
      ? { round: (run.reviewRound ?? 0) + 1 }
      : { refusal: 'the AI reviews on this PR could not be listed, so the round cap cannot be checked: retry, or pass override.' }
  }
  const count = aiReviewCount(reviews)
  if (reused !== null) return { round: isAiReviewBody(reused.body) ? count : count + 1 }
  if (count + 1 > ROUND_CAP && !override) return { refusal: 'round cap reached: three AI reviews are already on this PR.' }
  return { round: count + 1 }
}

async function reviewPostAnswer($: EngineInterface, input: PipelineToolInput, key: string, run: PipelineRun): Promise<ToolAnswer> {
  const ref = prRefOf(run)
  if (ref === null) return deny('this run has no PR.')
  const refusal = reviewPostRefusal(input)
  if (refusal !== null) return deny(refusal)
  const verdict = input.verdict as ReviewVerdict
  if (run.criteriaDir === undefined) return deny('the run has no criteriaDir: call profile or review-prepare first.')
  const review = parseReviewFile(await $.fs.read(`${run.criteriaDir}/review.json`).catch(() => null))
  if (typeof review === 'string') return deny(review)
  const conflict = eventConflict(review.event, verdict)
  if (conflict !== null) return deny(conflict)
  const mention = mentionRefusal([['review.json "body"', review.body], ...review.comments.map((comment, at) => [`review.json comments[${at}]`, comment.body] as const)])
  if (mention !== null) return deny(mention)
  const reviews = await listReviews($, ref, run.cwd)
  const head = (await prHeadSha($, ref, run.cwd)) ?? undefined
  const reused = reviews === null ? null : postedForHead(reviews, review.body, head)
  const round = roundOf(reviews, reused, run, input.override === true)
  if ('refusal' in round) return deny(round.refusal)
  const posted: Posted | { error: string } = reused !== null
    ? { url: reused.url, event: review.event, comments: review.comments.length, linked: false, refused: [], reused: true }
    : await postReview($, ref, run.cwd, review, head ?? run.pr?.headSha)
  if ('error' in posted) return deny(`review not posted: ${posted.error}`)
  const snapshot = freshSnapshot(await refreshPr($, key, { fresh: true, reason: 'tool', seedThreads: true }))
  if (snapshot === undefined) await seedLedgerThreads($, key, [])
  const labels = run.labels ?? (await applyProfile($, key, run).then(resolved => (resolved.ok ? resolved.result.profile.labels : undefined)))
  const swapped = labels === undefined ? { error: 'no profile labels' } : await swapLabels($, ref, run.cwd, labels, verdict, snapshot?.labels ?? null)
  const headSha = head ?? snapshot?.headSha ?? null
  const now = await $.clock.now()
  const closed = await changeRun($, key, existing => {
    const linked = posted.url === '' ? existing : linkedRun(existing, 'review', { label: 'AI review', href: posted.url })
    const verdicted = { ...linked, reviewVerdict: verdict, reviewRound: round.round }
    return withStage(verdicted, 'review', stage => ({
      ...stage,
      status: 'done',
      startedAt: stage.startedAt ?? now,
      finishedAt: now,
      summary: reviewSummary(verdict, input.score ?? 0, input.held ?? 0),
      confidence: input.confidence,
      headSha: headSha ?? stage.headSha,
      flags: 'error' in swapped ? [...stage.flags, `Review label not swapped: ${swapped.error}`] : stage.flags,
    }))
  })
  await appendLedger($, closed, {
    event: 'review', round: round.round, verdict, score: input.score, confidence: input.confidence, held: input.held ?? 0, findings: input.findings ?? {},
    ...(reused !== null ? { reused: true } : {}),
  })
  const strip = await writeStrip($, closed, ref).catch(error => ({ status: 'failed' as const, error: String(error) }))
  return { result: JSON.stringify({ ...posted, labels: swapped, round: round.round, stage: 'review done', strip: stripState(strip) }) }
}

async function guardAllowAnswer($: EngineInterface, input: PipelineToolInput, key: string): Promise<ToolAnswer> {
  const paths = Array.isArray(input.paths) ? input.paths : []
  if (paths.length === 0 || !paths.every(path => typeof path === 'string' && path !== '')) return deny('"guard-allow" needs "paths", a non-empty list of paths.')
  const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
  if (reason === '') return deny('"guard-allow" needs a "reason".')
  const run = await changeRun($, key, existing => paths.reduce<PipelineRun>(
    (allowed, path) => withFlagOnce(allowed, `Guarded change allowed: ${path} — ${reason}`),
    { ...existing, guardAllowed: [...new Set([...(existing.guardAllowed ?? []), ...paths])] },
  ))
  await appendLedger($, run, { event: 'guard-allow', paths, reason })
  return { result: JSON.stringify({ allowed: run.guardAllowed ?? [] }) }
}

/** The counting key of a check name: trimmed, lower-cased, inner whitespace collapsed. */
const checkKey = (check: string): string => check.trim().toLowerCase().replace(/\s+/g, ' ')

async function ciFixAnswer($: EngineInterface, input: PipelineToolInput, key: string): Promise<ToolAnswer> {
  const check = checkKey(typeof input.check === 'string' ? input.check : '')
  if (check === '') return deny('"ci-fix" needs "check", the failing check\'s name.')
  let pushes = 0
  await changeRun($, key, existing => {
    const known = existing.ciFixes?.[check] ?? 0
    pushes = known + 1
    if (known >= CI_FIX_CAP) return withFlagOnce(existing, `CI fix cap reached: ${check} had three fix pushes`)
    return { ...existing, ciFixes: { ...existing.ciFixes, [check]: pushes } }
  })
  if (pushes > CI_FIX_CAP) return deny(`${check} already had three fix pushes: stop; the flag is recorded.`)
  await appendLedger($, (await read($, runs))[key], { event: 'ci-fix', check, pushes })
  return { result: JSON.stringify({ check, pushes, left: CI_FIX_CAP - pushes }) }
}

async function prCreateAnswer($: EngineInterface, input: PipelineToolInput, key: string, run: PipelineRun): Promise<ToolAnswer> {
  if (prRefOf(run) !== null) return deny(`this run already has a PR: ${run.prUrl}.`)
  const title = typeof input.title === 'string' ? input.title.trim() : ''
  if (title === '') return deny('"pr-create" needs "title".')
  if (input.type === undefined || !PR_TYPES.includes(input.type)) return deny('"type" must be bug or feature.')
  const bodyFile = insideCriteriaDir(run.criteriaDir, input.bodyFile ?? 'pr-body.md', await homeOf($))
  if (!bodyFile.ok) return deny(bodyFile.error)
  const body = await $.fs.read(bodyFile.path).catch(() => null)
  if (typeof body !== 'string') return deny(`cannot read the PR body at ${bodyFile.path}.`)
  const mention = mentionRefusal([['"title"', title], ['the PR body', body]])
  if (mention !== null) return deny(mention)
  const resolved = await applyProfile($, key, run)
  if (!resolved.ok) return deny(resolved.error)
  const base = resolved.result.base
  if (base === undefined) return deny('the run\'s base branch is unknown: call profile and check its "base".')
  const cwd = await runCheckout($, run)
  const created = await gh($, [
    'pr', 'create', ...(run.repo !== undefined ? ['--repo', run.repo] : []), '--base', base, '--head', run.branch,
    '--title', title, '--body-file', bodyFile.path, ...(input.draft === true ? ['--draft'] : []),
  ], { cwd, ...(run.host !== undefined ? { host: run.host } : {}) })
  if (!created.ok) return deny(`gh pr create failed: ${created.error}`)
  const ref = parsePrUrl(created.stdout.match(PR_URL)?.[0] ?? '')
  if (ref === null) return deny(`gh pr create named no PR: ${firstLine(created.stdout) || 'empty output'}.`)
  const prUrl = prPageUrl(ref)
  const profileLabels = resolved.result.profile.labels
  const wanted = [input.type === 'bug' ? profileLabels.typeBug : profileLabels.typeFeature, profileLabels.stateReview]
    .filter((label): label is string => label !== null)
  const labeled = wanted.length === 0 ? null : await gh($, ['pr', 'edit', String(ref.number), '--repo', ref.slug, ...wanted.flatMap(label => ['--add-label', label])], { cwd, host: ref.host })
  const labelError = labeled === null || labeled.ok ? null : labeled.error
  const saved = await changeRun($, key, existing =>
    withStage({ ...existing, prUrl }, 'pr', stage => ({
      ...withLink(stage, { label: 'Pull request', href: prUrl }),
      ...(labelError !== null ? { flags: [...stage.flags, `PR labels not added: ${labelError}`] } : {}),
    })))
  await appendLedger($, saved, { event: 'pr-create', number: ref.number, url: prUrl, draft: input.draft === true })
  await update($, selectedKey, () => key)
  await schedulePrRefresh($, key, 2_000)
  const labels = labelError === null ? wanted : { error: labelError }
  return { result: JSON.stringify({ url: prUrl, number: ref.number, labels }) }
}

/** Why the AI review does not judge the PR head the fresh fetch read; null when it does. */
const reviewHeadRefusal = (run: PipelineRun, state: PrState | undefined): string | null => {
  const snapshot = freshSnapshot(state)
  if (snapshot === undefined) return `the PR head is unknown (${fetchError(state)})`
  if (snapshot.headSha === undefined) return 'the PR head is unknown (not returned)'
  const reviewed = run.stages.find(stage => stage.id === 'review')?.headSha
  if (reviewed === undefined) return 'the AI review recorded no commit'
  if (staleVerdictText(run, snapshot) === null) return null
  return `the AI review is of ${reviewed.slice(0, 7)}, the PR head is ${snapshot.headSha.slice(0, 7)}: run the delta review first`
}

const acceptanceRefusal = (run: PipelineRun): string | null => {
  const acceptance = run.stages.find(stage => stage.id === 'acceptance')
  const status = acceptance?.status ?? 'pending'
  if (status === 'skipped') return null
  if (status !== 'done') return `acceptance is ${status}, not done or skipped`
  return (acceptance?.criteria.length ?? 0) > 0 ? null : 'no acceptance criteria are recorded'
}

const HUMAN_LOOK_FLAGS = ['Guarded change allowed', 'Guarded paths not checked', 'CI fix cap reached']

/** Why a PR may not be labelled ready to merge, one entry per failed condition. */
const readyRefusals = (run: PipelineRun, state: PrState | undefined): string[] => {
  const unmet = run.stages.flatMap(stage => stage.criteria).filter(criterion => criterion.met !== 'yes')
  const verify = run.stages.find(stage => stage.id === 'verify')?.status ?? 'pending'
  return [
    run.risk === 'low' ? null : `merge risk is ${run.risk ?? 'not recorded'}, not low`,
    unmet.length === 0 ? null : `criteria not met: ${unmet.map(criterion => `${criterion.text} (${criterion.met})`).join('; ')}`,
    run.reviewVerdict === 'lgtm' ? null : `the review is not lgtm (${run.reviewVerdict ?? 'no verdict from review-post'})`,
    run.reviewVerdict === 'lgtm' ? reviewHeadRefusal(run, state) : null,
    verify === 'done' || verify === 'skipped' ? null : `verify is ${verify}, not done or skipped`,
    acceptanceRefusal(run),
    ...run.stages.flatMap(stage => stage.flags).filter(flag => HUMAN_LOOK_FLAGS.some(prefix => flag.startsWith(prefix))).map(flag => `a human look is needed: ${flag}`),
  ].filter((reason): reason is string => reason !== null)
}

/** The labels the PR does not carry yet, compared case-insensitively; every non-null one when the PR's labels are unknown. */
const missingLabels = (wanted: ReadonlyArray<string | null>, onPr: readonly string[] | null): string[] =>
  wanted.filter((name): name is string => name !== null && (labelsOnPr([name], onPr)?.length ?? 0) === 0)

/** Adds and removes PR labels in one `gh pr edit`, none when there is nothing to change; the error, or null. */
async function editLabels($: EngineInterface, ref: PrRef, cwd: string | undefined, added: string[], removed: string[]): Promise<string | null> {
  if (added.length === 0 && removed.length === 0) return null
  const argv = ['pr', 'edit', String(ref.number), '--repo', ref.slug, ...added.flatMap(name => ['--add-label', name]), ...removed.flatMap(name => ['--remove-label', name])]
  const edited = await gh($, argv, { host: ref.host, ...(cwd !== undefined ? { cwd } : {}) })
  return edited.ok ? null : edited.error
}

async function labelsAnswer($: EngineInterface, input: PipelineToolInput, key: string, run: PipelineRun): Promise<ToolAnswer> {
  const ref = prRefOf(run)
  if (ref === null) return deny('this run has no PR.')
  const state = input.state
  if (state === undefined || !(state in STATE_LABELS)) return deny(`"state" must be one of ${Object.keys(STATE_LABELS).join(', ')}.`)
  const fetched = await refreshPr($, key, { fresh: true, reason: 'tool' })
  if (state === 'ready') {
    const refusals = readyRefusals(run, fetched)
    if (refusals.length > 0) return deny(`"ready" refused: ${refusals.join('; ')}.`)
  }
  const labels = run.labels ?? (await applyProfile($, key, run).then(resolved => (resolved.ok ? resolved.result.profile.labels : undefined)))
  if (labels === undefined) return deny('the run has no profile labels: call profile first.')
  const field = STATE_LABELS[state]
  const label = labels[field]
  const others = Object.values(STATE_LABELS).map(other => labels[other])
    .filter(other => other !== null && other.toLowerCase() !== label?.toLowerCase())
  const snapshot = freshSnapshot(fetched)
  const onPr = labelsOnPr(others, snapshot?.labels ?? null)
  const removed = onPr ?? []
  const added = missingLabels([label], snapshot?.labels ?? null)
  const answer = {
    added,
    removed,
    ...(onPr === null ? { labelsUnknown: true } : {}),
    ...(label === null ? { skipped: `${field} is null in the profile` } : {}),
  }
  const failed = await editLabels($, ref, run.cwd, added, removed)
  if (failed !== null) return deny(`labels not changed: ${failed}`)
  if (added.length > 0 || removed.length > 0) await schedulePrRefresh($, key, 2_000)
  const head = state === 'ready' && label !== null ? snapshot?.headSha : undefined
  const saved = await changeRun($, key, ({ readyHead: _readyHead, ...existing }) => (head !== undefined ? { ...existing, readyHead: head } : existing))
  await appendLedger($, saved, { event: 'labels', state, added, removed })
  return { result: JSON.stringify(answer) }
}

/** The run's GitHub issue: from its ticket url, else a `#123` or `owner/name#123` ticket on the run's repo. */
const issueOf = (run: PipelineRun): { slug: string; number: string } | null => {
  const fromUrl = ISSUE_URL.exec(run.ticketUrl ?? '')
  if (fromUrl?.[1] !== undefined && fromUrl[2] !== undefined) return { slug: fromUrl[1], number: fromUrl[2] }
  const fromTicket = ISSUE_TICKET.exec(run.ticket ?? '')
  const slug = fromTicket?.[1] ?? run.repo
  return fromTicket?.[2] === undefined || slug === undefined ? null : { slug, number: fromTicket[2] }
}

/** Whether this session's gh takes `--attach` on a comment, probed with `gh pr comment --help`; only a probe that ran is kept. */
async function canAttach($: EngineInterface, cwd: string | undefined): Promise<boolean> {
  const known = await read($, ghAttach)
  if (known !== null) return known
  const help = await gh($, ['pr', 'comment', '--help'], cwd !== undefined ? { cwd } : {})
  if (!help.ok) return false
  const supported = help.stdout.includes('--attach')
  await update($, ghAttach, () => supported)
  return supported
}

/** `path` relative to the absolute `dir`: `./a.png`, `./e2e/a.png`, `../a.png`. */
const relativeTo = (dir: string, path: string): string => {
  const from = dir.split('/').filter(part => part !== '')
  const to = path.split('/').filter(part => part !== '')
  let shared = 0
  while (shared < from.length && shared < to.length - 1 && from[shared] === to[shared]) shared += 1
  const up = from.length - shared
  return `${up === 0 ? './' : '../'.repeat(up)}${to.slice(shared).join('/')}`
}

async function commentAnswer($: EngineInterface, input: PipelineToolInput, key: string, run: PipelineRun): Promise<ToolAnswer> {
  if (input.target === undefined || !COMMENT_TARGETS.includes(input.target)) return deny('"target" must be pr or issue.')
  if (input.stage !== undefined && !isStageId(input.stage)) return deny(`"stage" must be one of ${STAGES.map(s => s.id).join(', ')}.`)
  const home = await homeOf($)
  const file = insideCriteriaDir(run.criteriaDir, typeof input.file === 'string' ? input.file : '', home)
  if (!file.ok) return deny(`"file": ${file.error}`)
  const given = Array.isArray(input.attach) ? input.attach.map(path => (typeof path === 'string' ? path : '')) : []
  const attached = given.map(path => insideCriteriaDir(run.criteriaDir, path, home))
  const outside = attached.find(path => !path.ok)
  if (outside !== undefined && !outside.ok) return deny(`"attach": ${outside.error}`)
  const attach = attached.flatMap(path => (path.ok ? [path.path] : []))
  const body = await $.fs.read(file.path).catch(() => null)
  if (typeof body !== 'string') return deny(`cannot read the comment at ${file.path}.`)
  const mention = mentionRefusal([['the comment', body]])
  if (mention !== null) return deny(mention)
  const issue = input.target === 'issue' ? issueOf(run) : null
  if (input.target === 'issue' && run.tracker !== 'github') {
    return deny(`the ${run.tracker ?? 'unknown'} tracker has no engine comment: post it with that tracker's own tool`)
  }
  if (input.target === 'issue' && issue === null) return deny('the run\'s ticket names no GitHub issue.')
  const ref = prRefOf(run)
  if (input.target === 'pr' && ref === null) return deny('this run has no PR.')
  const [noun, number, slug] = issue !== null ? ['issue', issue.number, issue.slug] : ['pr', String(ref?.number), ref?.slug ?? '']
  const cwd = file.path.slice(0, file.path.lastIndexOf('/')) || '/'
  const isAttaching = attach.length > 0 && (await canAttach($, cwd))
  const flags = isAttaching ? attach.flatMap(path => ['--attach', `${relativeTo(cwd, path)}#${path.slice(path.lastIndexOf('/') + 1)}`]) : []
  const posted = await gh($, [noun, 'comment', number, '--repo', slug, '--body-file', file.path, ...flags], {
    host: ref?.host ?? run.host ?? 'github.com', cwd,
  })
  if (!posted.ok) return deny(`comment not posted: ${posted.error}`)
  const url = posted.stdout.match(ANY_URL)?.[0] ?? ''
  const stageId = input.stage ?? currentStageId(run) ?? 'proof'
  const saved = url === '' ? run : await changeRun($, key, existing => withStage(existing, stageId, stage => withLink(stage, { label: input.label ?? 'Comment', href: url })))
  await appendLedger($, saved, { event: 'comment', target: input.target, url, attached: isAttaching ? attach.length : 0 })
  const skipped = attach.length > 0 && !isAttaching ? { attachSkipped: 'this gh has no --attach', skippedPaths: attach } : {}
  return { result: JSON.stringify({ url, ...(isAttaching ? { attached: given } : {}), ...skipped }) }
}

/** The paths `git status --porcelain` lists that are not untracked. */
const trackedChanges = (porcelain: string): string[] =>
  porcelain.split('\n').filter(line => line.trim() !== '' && !line.startsWith('??')).map(line => line.slice(3))

async function unmergedPaths($: EngineInterface, cwd: string): Promise<string[]> {
  const unmerged = await git($, ['diff', '--name-only', '--diff-filter=U'], cwd)
  return unmerged.ok ? unmerged.stdout.split('\n').map(line => line.trim()).filter(line => line !== '') : []
}

async function syncAnswer($: EngineInterface, key: string, run: PipelineRun): Promise<ToolAnswer> {
  const cwd = await runCheckout($, run)
  if ((await currentBranch($, cwd)) !== run.branch) return deny(`no checkout holds branch ${run.branch}`)
  if ((await git($, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], cwd)).ok) {
    return { result: JSON.stringify({ synced: false, merging: true, conflicts: await unmergedPaths($, cwd) }) }
  }
  const status = await git($, ['status', '--porcelain'], cwd)
  if (!status.ok) return deny(`git status failed: ${status.error}`)
  const dirty = trackedChanges(status.stdout)
  if (dirty.length > 0) return deny(`the checkout has uncommitted changes (${dirty.join(', ')}): commit or stash them, then sync.`)
  const resolved = await applyProfile($, key, run)
  if (!resolved.ok) return deny(resolved.error)
  const base = resolved.result.base
  if (base === undefined) return deny('the run\'s base branch is unknown: call profile and check its "base".')
  const fetched = await git($, ['fetch', 'origin', base], cwd)
  if (!fetched.ok) return deny(`git fetch origin ${base} failed: ${fetched.error}`)
  const behind = await git($, ['rev-list', '--count', `HEAD..origin/${base}`], cwd)
  const behindBy = behind.ok ? Number.parseInt(behind.stdout.trim(), 10) || 0 : 0
  const saved = (await read($, runs))[key]
  if (behind.ok && behindBy === 0) {
    await appendLedger($, saved, { event: 'sync', base, behindBy: 0, synced: true })
    return { result: JSON.stringify({ synced: true, upToDate: true }) }
  }
  const merged = await git($, ['merge', '--no-edit', `origin/${base}`], cwd)
  if (merged.ok) {
    const head = await git($, ['rev-parse', 'HEAD'], cwd)
    await appendLedger($, saved, { event: 'sync', base, behindBy, synced: true })
    return { result: JSON.stringify({ synced: true, head: head.ok ? head.stdout.trim() : null, behindBy }) }
  }
  const conflicts = await unmergedPaths($, cwd)
  if (conflicts.length === 0) return deny(`git merge origin/${base} failed: ${merged.error}`)
  await appendLedger($, saved, { event: 'sync', base, behindBy, synced: false, conflicts })
  return { result: JSON.stringify({ synced: false, conflicts }) }
}

async function ledgerAnswer($: EngineInterface, input: PipelineToolInput, run: PipelineRun): Promise<ToolAnswer> {
  if (run.criteriaDir === undefined) return deny('the run has no criteriaDir: call profile first.')
  const path = ledgerPath(run.criteriaDir)
  const text = await $.fs.read(path).catch(() => '')
  const summary = summarizeLedger(typeof text === 'string' ? text : '')
  return { result: JSON.stringify(input.detail === 'full' ? { ...summary, file: path } : summary) }
}

type BatchEntry = string | unknown

const batchEntry = (result: string): BatchEntry => {
  try {
    return JSON.parse(result) as unknown
  } catch {
    return result
  }
}

async function batchAnswer($: EngineInterface, input: PipelineToolInput, options: PipelineOptions): Promise<ToolAnswer> {
  const calls = input.calls
  if (!Array.isArray(calls) || calls.length === 0) return deny('"batch" needs "calls", a non-empty list of tool inputs.')
  const nested = calls.findIndex(call => typeof call === 'object' && call !== null && call.action === 'batch')
  if (nested >= 0) return deny(`"batch" cannot nest: calls[${nested}] is a batch.`)
  const results: BatchEntry[] = []
  for (const [at, call] of calls.entries()) {
    const stop = (reason: string): ToolAnswer => ({ result: JSON.stringify({ stopped: { at, reason }, ran: at, results }) })
    if (typeof call !== 'object' || call === null) return stop('not a tool input')
    const inherited = call.branch === undefined && input.branch !== undefined ? { ...call, branch: input.branch } : call
    let answer: ToolAnswer
    try {
      answer = await handleTool($, inherited, options)
    } catch (error) {
      return stop(error instanceof Error ? error.message : String(error))
    }
    if ('deny' in answer) return stop(answer.deny)
    results.push(batchEntry(answer.result))
  }
  return { result: JSON.stringify({ ran: calls.length, results }) }
}

async function threadAnswer($: EngineInterface, input: PipelineToolInput, key: string): Promise<ToolAnswer> {
  const run = (await read($, runs))[key]
  const ref = prRefOf(run)
  if (ref === null) return deny('this run has no PR.')
  if (!input.threadId) return deny(`"${input.action}" needs threadId.`)
  if (input.action === 'pr-resolve') {
    const resolved = await resolveThread($, ref, input.threadId, run?.cwd)
    if (!resolved.ok) return deny(resolved.error)
    await schedulePrRefresh($, key, 0)
    return { result: `Resolved ${input.threadId}.` }
  }
  if (!input.body) return deny('"pr-reply" needs body.')
  const mention = mentionRefusal([['"body"', input.body]])
  if (mention !== null) return deny(mention)
  const replied = await replyToThread($, ref, input.threadId, input.body, run?.cwd)
  if (!replied.ok) return deny(replied.error)
  const resolved = input.resolve === true ? await resolveThread($, ref, input.threadId, run?.cwd) : null
  await schedulePrRefresh($, key, 0)
  if (resolved === null) return { result: `Replied to ${input.threadId}.` }
  if (!resolved.ok) return { result: `Replied to ${input.threadId}, but resolving it failed: ${resolved.error}` }
  return { result: `Replied to ${input.threadId} and resolved it.` }
}

export async function handleTool($: EngineInterface, input: PipelineToolInput, options: PipelineOptions): Promise<ToolAnswer> {
  if (!ACTIONS.includes(input.action)) return deny(`"action" must be one of ${ACTIONS.join(', ')}.`)
  if (input.action === 'batch') return batchAnswer($, input, options)
  const detailDenied = detailRefusal(input)
  if (detailDenied !== null) return deny(detailDenied)
  if (input.action === 'settings') return settingsAnswer($, input, options)
  if (input.tier !== undefined && !TIERS.includes(input.tier)) return deny('"tier" must be S, M or L.')
  if (input.risk !== undefined && !RISKS.includes(input.risk)) return deny('"risk" must be low, medium or high.')
  if (input.backend !== undefined && !BACKENDS.includes(input.backend)) return deny(`"backend" must be one of ${BACKENDS.join(', ')}.`)
  if (input.effort !== undefined && !EFFORTS.includes(input.effort)) return deny(`"effort" must be one of ${EFFORTS.join(', ')}.`)
  if (input.tracker !== undefined && !TRACKERS.includes(input.tracker)) return deny(`"tracker" must be one of ${TRACKERS.join(', ')}.`)
  if (input.status !== undefined && !STATUSES.includes(input.status)) return deny(`"status" must be one of ${STATUSES.join(', ')}.`)
  if (input.until !== undefined && !isStageId(input.until)) return deny(`"until" must be one of ${STAGES.map(s => s.id).join(', ')}.`)
  if (input.ambition !== undefined && !AMBITIONS.includes(input.ambition)) return deny(`"ambition" must be one of ${AMBITIONS.join(', ')}.`)
  if (input.confidence !== undefined && !isPercent(input.confidence)) {
    return deny('"confidence" must be a percentage from 0 to 100: 92, not 0.92.')
  }
  const resolved = await resolveRun($, input)
  if (resolved === null) return deny('no branch given and none checked out.')
  const answer = await runAnswer($, input, resolved, options)
  if (!('result' in answer) || READ_ONLY.includes(input.action)) return answer
  const isOpened = await addSessionKey($, resolved.key)
  if (input.action === 'start' && !isOpened) void openPane($).catch(() => undefined)
  return answer
}

async function runAnswer($: EngineInterface, input: PipelineToolInput, resolved: ResolvedRun, options: PipelineOptions): Promise<ToolAnswer> {
  const { key } = resolved
  await followStoreOnce($)
  const all = await read($, runs)
  const before = all[key]
  const now = await $.clock.now()

  if (input.action === 'start') return startAnswer($, input, resolved, before, now, options)
  if (before === undefined || (before.prOnly && RUN_ONLY.includes(input.action))) return deny(noRunText(key, all))
  if (input.action === 'status') {
    const stale = await staleOf($, before)
    const { until } = runModes(before, options)
    const { until: _stored, ...shown } = input.detail === 'full' ? before : runSummary(before)
    return { result: JSON.stringify({ ...shown, ...(until !== 'proof' ? { until } : {}), ...(stale !== null ? { stale } : {}) }) }
  }
  if (input.action === 'close') {
    await closeRun($, key)
    return { result: `Run ${before.ticket ?? key} closed.` }
  }
  if (input.action === 'pr') {
    if (prRefOf(before) === null) return { result: JSON.stringify({ error: 'this run has no PR' }) }
    const state = await refreshPr($, key, { fresh: input.fresh === true, reason: 'tool' })
    if (state?.snapshot === undefined) return { result: JSON.stringify({ error: state?.error ?? 'PR not fetched' }) }
    return { result: JSON.stringify(prAnswer(state.snapshot, input.detail)) }
  }
  if (input.action === 'pr-reply' || input.action === 'pr-resolve') return threadAnswer($, input, key)
  if (input.action === 'profile') return profileAnswer($, input, key, before, options)
  if (input.action === 'strip') return stripAnswer($, before)
  if (input.action === 'review-prepare' || input.action === 'review-post') {
    const past = pastUntilRefusal(before, options, input.action, 'review')
    if (past !== null) return deny(past)
  }
  if (input.action === 'review-prepare') return reviewPrepareAnswer($, input, key, before)
  if (input.action === 'review-post') return reviewPostAnswer($, input, key, before)
  if (input.action === 'guard-allow') return guardAllowAnswer($, input, key)
  if (input.action === 'ci-fix') return ciFixAnswer($, input, key)
  if (input.action === 'pr-create') {
    const past = pastUntilRefusal(before, options, 'pr-create', 'pr')
    return past !== null ? deny(past) : prCreateAnswer($, input, key, before)
  }
  if (input.action === 'labels') return labelsAnswer($, input, key, before)
  if (input.action === 'comment') return commentAnswer($, input, key, before)
  if (input.action === 'sync') return syncAnswer($, key, before)
  if (input.action === 'ledger') return ledgerAnswer($, input, before)

  const prUrl = repairedPrUrl(input.prUrl)
  if (!isStageId(input.stage)) return deny(`"stage" must be one of ${STAGES.map(s => s.id).join(', ')}.`)
  const stageId = input.stage

  if (input.action === 'link') {
    if (!input.href) return deny('"link" needs href.')
    const link: StageLink = { label: input.label ?? input.href, href: input.href }
    const run = await changeRun($, key, existing => linkedRun(existing, stageId, link))
    await update($, selectedKey, () => key)
    if (run.prUrl !== before?.prUrl) await schedulePrRefresh($, key, 2_000)
    return { result: `Linked ${link.label} to ${stageId}.` }
  }

  if (input.action === 'unlink') return unlinkAnswer($, input, key, stageId, before)

  const past = input.status === 'running' ? pastUntilRefusal(before, options, `stage "${stageId}"`, stageId) : null
  if (past !== null) return deny(past)

  if (stageId === 'proof' && input.status === 'done') {
    const blocking = before.stages.filter(stage => stage.id !== 'proof' && isOpenStage(stage))
    if (blocking.length > 0) return deny(`proof cannot be done while these are open: ${stageList(blocking)}. Close or skip them first.`)
  }

  if (input.sha !== undefined && !SHA.test(input.sha)) return deny('"sha" must be a commit sha (7 to 40 hex characters).')
  if (input.criterion !== undefined && (input.met === undefined || !METS.includes(input.met))) {
    return deny('a "criterion" needs "met" yes, partial or no.')
  }
  if (input.criteria !== undefined && (!Array.isArray(input.criteria) || !input.criteria.every(isCriterionInput))) {
    return deny('"criteria" must be a list of { criterion, met: yes|partial|no, evidence? }.')
  }
  if (input.links !== undefined && (!Array.isArray(input.links) || !input.links.every(isLinkInput))) {
    return deny('"links" must be a list of { label?, href }.')
  }
  const status = input.status
  const did = entries(input.did)
  const flags = entries(input.flag)
  const notes = entries(input.note)
  const criterion: Criterion | undefined = input.criterion !== undefined && input.met !== undefined
    ? { text: input.criterion, met: input.met, ...(input.evidence !== undefined ? { evidence: input.evidence } : {}) }
    : undefined
  const criteria = [...(criterion ? [criterion] : []), ...(input.criteria ?? []).map(criterionOf)]
  const links = (input.links ?? []).map(link => ({ label: link.label ?? link.href, href: link.href }))
  const beforeStatus = before.stages.find(stage => stage.id === stageId)?.status
  const stillOpen = status === 'running'
    ? before.stages.slice(0, STAGES.findIndex(meta => meta.id === stageId))
      .filter(stage => isOpenStage(stage) && !(STARTS_BESIDE[stageId] ?? []).includes(stage.id))
    : []
  const stamped = await withSessionModel($, input)
  const isVerdict = status === 'done' && VERDICT_STAGES.includes(stageId) && (beforeStatus !== 'done' || input.sha !== undefined)
  const headSha = isVerdict ? await verdictSha($, input, before).catch(() => null) : null
  let isUnstartedEnd = false

  const run = await changeRun($, key, existing => {
    const model = stageModel(stamped, existing.models?.[stageId])
    const restarted = (stage: Stage): Stage =>
      ({ ...stage, summary: undefined, confidence: undefined, finishedAt: undefined, attempt: (stage.attempt ?? 1) + 1 })
    const staged = withStage({
      ...existing,
      ticket: input.ticket ?? existing.ticket,
      prUrl: prUrl ?? existing.prUrl,
      tier: input.tier ?? existing.tier,
      risk: input.risk ?? existing.risk,
      models: model === undefined ? existing.models : { ...existing.models, [stageId]: model },
    }, stageId, current => {
      const isStarting = status === 'running' && current.status !== 'running'
      const isRestart = isStarting && (current.status !== 'pending' || current.startedAt !== undefined)
      const isEnding = status !== undefined && status !== current.status && ENDINGS.includes(status)
      const stage = isRestart ? restarted(current) : current
      isUnstartedEnd = (status === 'done' || status === 'skipped') && stage.startedAt === undefined
      return {
        ...stage,
        status: status ?? stage.status,
        startedAt: isStarting || isUnstartedEnd ? now : stage.startedAt,
        finishedAt: isEnding ? now : status !== undefined && !ENDINGS.includes(status) ? undefined : stage.finishedAt,
        summary: input.summary ?? stage.summary,
        confidence: input.confidence ?? stage.confidence,
        did: [...stage.did, ...did],
        flags: [...stage.flags, ...flags],
        notes: [...stage.notes, ...notes],
        criteria: criteria.reduce(withCriterion, stage.criteria),
        headSha: headSha ?? stage.headSha,
      }
    })
    return links.reduce((linked, link) => linkedRun(linked, stageId, link), staged)
  })
  await update($, selectedKey, () => key)

  const isTransition = status !== undefined && status !== beforeStatus && REFRESH_STAGES.includes(stageId)
  if (isTransition || run.prUrl !== before?.prUrl) await schedulePrRefresh($, key, 2_000)
  if (status === 'running') $.ui.status(`pipeline: ${stageLabel(stageId)}`)
  if (status === 'failed') $.ui.status(undefined)
  if (status === 'failed') $.ui.toast(`Pipeline stage ${stageId} failed${input.summary ? `: ${input.summary}` : ''}`)
  if (stageId === 'proof' && status === 'done') {
    $.ui.status(undefined)
    $.ui.toast(`Pipeline done: ${run.branch} is ready for human review`)
  }

  const ref = prRefOf(run)
  const isStripClose = status !== undefined && ENDINGS.includes(status) && STRIP_STAGES.includes(stageId) && ref !== null
  const strip = isStripClose ? await writeStrip($, run, ref).catch(error => ({ status: 'failed' as const, error: String(error) })) : null

  const appended = [
    counted('did', did.length), counted('flag', flags.length), counted('note', notes.length),
    criteria.length === 0 ? null : criteria.length === 1 ? 'criterion' : `${criteria.length} criteria`,
    links.length === 0 ? null : links.length === 1 ? 'link' : `${links.length} links`,
  ].filter((part): part is string => part !== null)
  const tail = appended.length > 0 ? ` (+${appended.join(', ')})` : ''
  const warnings = [
    isUnstartedEnd && stageId !== 'pr' ? '(no running call was recorded)' : null,
    stillOpen.length > 0 ? `Still open before this: ${stageList(stillOpen)} — close or skip them.` : null,
    stripText(strip),
  ].filter((line): line is string => line !== null)
  const at = headSha !== null ? ` (at ${headSha.slice(0, 7)})` : ''
  return { result: [`Stage ${stageId} ${status ?? 'updated'}${input.summary ? `: ${input.summary}` : ''}${at}${tail}.`, ...warnings].join(' ') }
}

/** A run the engine still guards and ledgers: open, not merged and not a PR followed without a run, whatever its stages say. */
const isLive = (run: PipelineRun): boolean => isOpenRun(run) && run.mergedAt === undefined && run.prOnly !== true

/** A live run still being driven: the stage its resolved until names not done. */
const isUnfinished = (run: PipelineRun, until: StageId): boolean => isLive(run) && run.stages.find(stage => stage.id === until)?.status !== 'done'

async function startAnswer(
  $: EngineInterface,
  input: PipelineToolInput,
  resolved: ResolvedRun,
  before: PipelineRun | undefined,
  now: number,
  options: PipelineOptions,
): Promise<ToolAnswer> {
  const { key } = resolved
  const prUrl = repairedPrUrl(input.prUrl)
  const isNewTicket = before?.ticket !== undefined && input.ticket !== undefined && input.ticket !== before.ticket
  if (isNewTicket && isUnfinished(before, runModes(before, options).until) && !isTrunk(before.branch) && input.replace !== true) {
    return deny(
      `${key} has an unfinished run for ${before.ticket}. Start ${input.ticket} on a fresh branch off the base (its own worktree) ` +
      'and pass that branch as "branch", or pass "replace": true to drop the other run.',
    )
  }
  const ticket = input.ticket?.toLowerCase()
  const elsewhere = before !== undefined || ticket === undefined ? undefined : Object.values(await read($, runs)).find(other =>
    other.key !== key && other.repo === resolved.repo?.slug && isOpenRun(other) && other.prOnly !== true && other.ticket?.toLowerCase() === ticket)
  const lastDone = elsewhere?.stages.filter(stage => stage.status === 'done').at(-1)?.id ?? 'no stage'
  const carryOn = elsewhere === undefined
    ? ''
    : ` An open run for this ticket is on branch "${elsewhere.branch}" (stopped after ${lastDone}): to carry it on, check that branch out and call start there.`
  const checkout = (await worktreeOf($, branchOfKey(key), resolved.cwd)) ?? resolved.cwd
  // Starting a closed run reopens it; a merged PR closes it again five minutes after the next fetch.
  const run = await changeRun($, key, ({ closedAt: _closedAt, mergedAt: _mergedAt, prOnly: _prOnly, ...kept }) => {
    const existing = isNewTicket ? freshRun(key, now) : kept
    return {
      ...existing,
      ticket: input.ticket ?? existing.ticket,
      ticketUrl: input.ticketUrl ?? existing.ticketUrl,
      tracker: input.tracker ?? existing.tracker,
      title: input.title ?? existing.title,
      prUrl: prUrl ?? repairedPrUrl(existing.prUrl) ?? existing.prUrl,
      tier: input.tier ?? existing.tier,
      repo: (input.repo ? resolved.repo?.slug : undefined) ?? existing.repo ?? resolved.repo?.slug,
      host: existing.host ?? resolved.repo?.host,
      cwd: checkout,
      until: input.until ?? existing.until,
      ambition: input.ambition ?? existing.ambition,
    }
  }, { create: true })
  if (isNewTicket) await update($, prStates, all => Object.fromEntries(Object.entries(all).filter(([known]) => known !== key)))
  await update($, selectedKey, () => key)
  await update($, openStage, () => null)
  if (run.prUrl !== before?.prUrl) await schedulePrRefresh($, key, 2_000)
  const moves = isTrunk(run.branch)
    ? ' The run follows the ticket branch once it is created from here, and its key changes with it: read the key from "status" after branching before handing it to a subagent.'
    : ''
  return {
    result: `Pipeline run opened for ${key}${run.ticket ? ` (${run.ticket})` : ''}. ` +
      `Run key: ${key} — pass it as "branch" from any other session, worktree or subagent.${moves}${carryOn}`,
  }
}

async function unlinkAnswer(
  $: EngineInterface,
  input: PipelineToolInput,
  key: string,
  stageId: StageId,
  before: PipelineRun,
): Promise<ToolAnswer> {
  if (!input.href) return deny('"unlink" needs href.')
  const href = input.href
  const isRunPr = before.prUrl !== undefined && (href === before.prUrl || (PR_PAGE.test(href) && repairedPrUrl(href) === before.prUrl))
  const isLinked = before.stages.some(stage => stage.id === stageId && stage.links.some(link => link.href === href))
  if (!isLinked && !isRunPr) return deny(`${stageId} has no link to ${href}.`)
  await changeRun($, key, ({ prUrl, pr, mergedAt, ...existing }) => withStage(
    isRunPr ? existing : { ...existing, prUrl, pr, mergedAt },
    stageId,
    stage => ({ ...stage, links: stage.links.filter(link => link.href !== href) }),
  ))
  if (isRunPr) await update($, prStates, all => Object.fromEntries(Object.entries(all).filter(([known]) => known !== key)))
  return { result: `Unlinked ${href} from ${stageId}${isRunPr ? '; the run has no PR now' : ''}.` }
}

export type BranchMove = { kind: 'create' | 'rename' | 'worktree'; from?: string; to: string }

/** `git checkout -b new`, `git switch -c new`, `git branch -m [old] new`, `git worktree add -b new path`; null for anything else. */
export const parseBranchMove = (command: string): BranchMove | null => {
  const match = command.match(BRANCH_MOVE)
  if (match === null) return null
  const kind = match[1]?.startsWith('branch') ? 'rename' : match[1]?.startsWith('worktree') ? 'worktree' : 'create'
  const names = (match[2] ?? '').trim().split(/\s+/).filter(word => word !== '' && !word.startsWith('-')).map(word => word.replace(/^['"]|['"]$/g, ''))
  const [first, second] = names
  if (first === undefined) return null
  if (kind === 'rename' && second !== undefined) return { kind, from: first, to: second }
  return { kind, to: first }
}

export type PendingMove = BranchMove & { from: string }

/** Read before the command runs, so the branch it leaves is known. */
export async function branchMoveBefore($: EngineInterface, command: string): Promise<PendingMove | null> {
  const move = parseBranchMove(command)
  if (move === null) return null
  const from = move.from ?? (await currentBranch($, await $.session.cwd()))
  return from === null || from === move.to ? null : { ...move, from }
}

async function hasBranch($: EngineInterface, name: string, cwd: string): Promise<boolean> {
  return (await git($, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`], cwd)).ok
}

/** Moves the open run of the branch left behind onto the new one; a run with a PR stays on a branch it did not rename. */
async function followBranchMove($: EngineInterface, move: PendingMove): Promise<void> {
  const cwd = await $.session.cwd()
  const repo = await repoFor($, cwd)
  const from = runKey(repo?.slug ?? null, move.from)
  await followStoreOnce($)
  const run = (await read($, runs))[from]
  if (run === undefined || !isOpenRun(run) || run.branch !== move.from) return
  if (run.cwd !== undefined && run.cwd !== cwd) return
  if (move.kind !== 'rename' && run.prUrl !== undefined) return
  const isMoved = move.kind === 'worktree'
    ? await hasBranch($, move.to, cwd)
    : (await currentBranch($, cwd)) === move.to ||
      (move.kind === 'rename' && (await hasBranch($, move.to, cwd)) && !(await hasBranch($, move.from, cwd)))
  if (!isMoved) return
  await rekeyRun($, from, runKey(repo?.slug ?? null, move.to), repo)
}

async function attachCreatedPr($: EngineInterface, key: string, created: PrRef, cwd: string): Promise<void> {
  const prUrl = prPageUrl(created)
  await followStoreOnce($)
  const known = (await read($, runs))[key]
  if (known === undefined || !isOpenRun(known) || known.prOnly) {
    const repo = await repoFor($, cwd)
    const isCheckoutRepo = repo?.slug.toLowerCase() === created.slug.toLowerCase()
    await watchPr($, key, { prUrl, repo: created.slug, host: created.host, ...(isCheckoutRepo ? { cwd } : {}) })
    void openPane($).catch(() => undefined)
    return
  }
  await changeRun($, key, existing =>
    withStage({ ...existing, prUrl }, 'pr', stage => withLink(stage, { label: 'Pull request', href: prUrl })))
}

/** Follows a PR `gh pr create` opened under its head branch's run key; false when gh cannot name the head. */
async function followCreatedPr($: EngineInterface, created: PrRef): Promise<boolean> {
  const cwd = await $.session.cwd()
  const head = await prHeadRef($, created, cwd).catch(() => null)
  if (head === null) return false
  const key = await runKeyOf($, created.slug, head)
  await attachCreatedPr($, key, created, cwd)
  await addSessionKey($, key)
  await schedulePrRefresh($, key, 3_000)
  return true
}

export async function afterBash($: EngineInterface, command: string, stdout: string, move: PendingMove | null = null): Promise<void> {
  if (move !== null) await followBranchMove($, move)
  if (!/\bgh\s+(pr|api|run)\b/.test(command)) return
  const created = /\bgh\s+pr\s+create\b/.test(command) ? parsePrUrl(stdout.match(PR_URL)?.[0] ?? '') : null
  if (created !== null && (await followCreatedPr($, created))) return
  const resolved = await resolveRun($, {})
  if (resolved === null) return
  // `gh pr create --repo other/repo` opens a PR that belongs to no run of this checkout.
  if (created !== null && resolved.repo !== null && created.slug !== resolved.repo.slug) return
  if (created !== null) {
    const prUrl = prPageUrl(created)
    const known = (await read($, runs))[resolved.key]
    if (known === undefined || known.closedAt !== undefined) return
    await changeRun($, resolved.key, existing =>
      withStage({ ...existing, prUrl }, 'pr', stage => withLink(stage, { label: 'Pull request', href: prUrl })))
  }
  await schedulePrRefresh($, resolved.key, 3_000)
}

type PushTarget = { dir: string; branch: string; key: string; run: PipelineRun; chained: boolean }

/** The session's one live run, for a push whose checkout has no branch to name its run; null unless there is exactly one. */
async function sessionPushTarget($: EngineInterface): Promise<PushTarget | null> {
  const scope = await sessionScope($)
  const mine = Object.values(await read($, runs)).filter(run => isSessionKey(run.key, scope) && isLive(run))
  const run = mine.length === 1 ? mine[0] : undefined
  if (run === undefined) return null
  return { dir: await runCheckout($, run), branch: run.branch, key: run.key, run, chained: false }
}

/** The live run each `git push` in the command pushes from, in order; pushes from no run's checkout are left out. */
async function pushTargets($: EngineInterface, command: string): Promise<PushTarget[]> {
  const found = pushes(command, await $.session.cwd(), await homeOf($))
  if (found.length === 0) return []
  await followStoreOnce($)
  const targets: PushTarget[] = []
  for (const { dir, chained } of found) {
    const branch = dir === null ? null : await currentBranch($, dir)
    if (dir === null || branch === null) {
      const fallback = await sessionPushTarget($)
      if (fallback !== null) targets.push({ ...fallback, chained })
      continue
    }
    if (!Object.values(await read($, runs)).some(run => run.branch === branch && isLive(run))) continue
    const repo = await repoFor($, dir)
    const key = await runKeyOf($, repo?.slug ?? null, branch)
    const run = (await read($, runs))[key]
    if (run !== undefined && isLive(run)) targets.push({ dir, branch, key, run, chained })
  }
  return targets
}

const READY_REMOVED = 'Ready label removed: pushed after the proof'

/** Takes the ready label off and puts the review label on, as `labels` review would for those two; the change made, or why not. */
async function unreadyLabels($: EngineInterface, key: string, run: PipelineRun): Promise<{ added: string[]; removed: string[] } | { error: string }> {
  const ref = prRefOf(run)
  if (ref === null) return { error: 'the run has no PR' }
  if (run.labels === undefined) return { error: 'the run has no profile labels' }
  const onPr = freshSnapshot(await refreshPr($, key, { fresh: true, reason: 'tool' }))?.labels ?? null
  if (onPr === null) return { error: 'the PR labels could not be read' }
  const removed = labelsOnPr([run.labels.readyToMerge], onPr) ?? []
  const added = missingLabels([run.labels.stateReview], onPr)
  const failed = await editLabels($, ref, run.cwd, added, removed)
  return failed === null ? { added, removed } : { error: failed }
}

/** After a push from a run labelled ready, takes the label back off once the pushed HEAD is not the commit it was given for. */
async function unreadyAfterPush($: EngineInterface, key: string, sha: string | undefined): Promise<void> {
  const run = (await read($, runs))[key]
  if (sha === undefined || run?.readyHead === undefined || sha === run.readyHead || !isLive(run)) return
  const swapped = await unreadyLabels($, key, run)
  if ('error' in swapped) {
    await changeRun($, key, existing => withFlagOnce(existing, `Ready label not removed: ${swapped.error}`))
    return
  }
  let isCleared = false
  const saved = await changeRun($, key, existing => {
    if (existing.readyHead === undefined) return existing
    isCleared = true
    const { readyHead: _readyHead, ...rest } = existing
    return withStage(rest, currentStageId(rest) ?? 'proof', stage => ({ ...stage, flags: [...stage.flags, READY_REMOVED] }))
  })
  if (isCleared) await appendLedger($, saved, { event: 'labels', state: 'review', ...swapped, auto: true })
}

const SHORTSTAT = /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/

/**
 * Ledgers each `git push` in a command that ran and succeeded from the checkout of a live run, with the branch's size against its
 * base and the pushed HEAD, none when HEAD is the previous push line's; then, off the Bash call's path, unreadies each run.
 */
export async function afterPush($: EngineInterface, command: string): Promise<void> {
  const targets = await pushTargets($, command)
  const pushed: Array<{ key: string; sha: string | undefined }> = []
  for (const { dir, branch, key, run } of targets) {
    const head = await git($, ['rev-parse', 'HEAD'], dir).catch(() => null)
    const sha = head?.ok === true && SHA.test(head.stdout.trim()) ? head.stdout.trim() : undefined
    pushed.push({ key, sha })
    try {
      const text = run.criteriaDir === undefined ? '' : await $.fs.read(ledgerPath(run.criteriaDir)).catch(() => '')
      const lastPush = (typeof text === 'string' ? text : '').split('\n').filter(line => line.includes('"event":"push"')).at(-1) ?? ''
      if (sha !== undefined && /"head":"(\w+)"/.exec(lastPush)?.[1] === sha) continue
      const stat = run.baseRef === undefined ? null : await git($, ['diff', '--shortstat', `${run.baseRef}...HEAD`], dir)
      const size = stat?.ok === true ? SHORTSTAT.exec(stat.stdout) : null
      await appendLedger($, run, {
        event: 'push', dir, branch,
        ...(size !== null ? { additions: Number(size[2] ?? 0), deletions: Number(size[3] ?? 0), files: Number(size[1]) } : {}),
        ...(sha !== undefined ? { head: sha } : {}),
      })
    } catch {}
  }
  void (async () => {
    for (const { key, sha } of pushed) await unreadyAfterPush($, key, sha).catch(() => undefined)
  })()
}

export type FinishedAgent = { agentId: string; durationMs: number; usage?: TurnUsage }

const usageTokens = (usage: TurnUsage | undefined): Record<string, number> => ({
  inputTokens: usage?.input_tokens ?? 0,
  outputTokens: usage?.output_tokens ?? 0,
  cacheReadTokens: usage?.cache_read_input_tokens ?? 0,
  cacheCreationTokens: usage?.cache_creation_input_tokens ?? 0,
})

/** Ledgers a finished subagent turn on the session's most recently updated live run: its tokens, time and the engine's cost estimate. */
export async function ledgerAgent($: EngineInterface, finished: FinishedAgent): Promise<void> {
  const scope = await sessionScope($)
  const run = Object.values(await read($, runs))
    .filter(candidate => isSessionKey(candidate.key, scope) && isLive(candidate))
    .sort((a, b) => b.updatedAt - a.updatedAt)[0]
  if (run === undefined || run.criteriaDir === undefined) return
  const info = (await $.agent.list().catch(() => [])).find(agent => agent.id === finished.agentId)
  const usage = finished.usage
  const model = usage?.model ?? info?.model
  await appendLedger($, run, {
    event: 'agent',
    agentId: finished.agentId,
    ...(info !== undefined ? { type: info.type, description: info.description } : {}),
    ...(model !== undefined ? { model } : {}),
    durationMs: finished.durationMs,
    ...usageTokens(usage),
    ...(info?.cost !== undefined ? { estimatedCostUsd: info.cost.usd } : {}),
  })
}

export type ConductorTurn = { durationMs: number; usage?: TurnUsage }

/** Ledgers a main-loop turn on the session's one unfinished run: its time and tokens; nothing when the session has none or several. */
export async function ledgerConductor($: EngineInterface, turn: ConductorTurn, options: PipelineOptions): Promise<void> {
  const scope = await sessionScope($)
  const mine = Object.values(await read($, runs)).filter(run => isSessionKey(run.key, scope) && isUnfinished(run, runModes(run, options).until))
  if (mine.length !== 1) return
  await appendLedger($, mine[0], { event: 'conductor', durationMs: turn.durationMs, ...usageTokens(turn.usage) })
}

const GUARD_WAYS = 'take the change out of the branch, or, when the ticket asks for it, call the pipeline tool with { action: "guard-allow", paths, reason }.'

/** Why one push from a run's checkout must not run, read fresh; an unreadable guard is flagged on the run once. */
async function pushRefusal($: EngineInterface, { dir, branch, key, run }: PushTarget): Promise<string | null> {
  const resolved = await applyProfile($, key, { ...run, cwd: dir })
  const allowed = (await read($, runs))[key]?.guardAllowed ?? []
  if (!resolved.ok || resolved.result.guard === 'unknown') {
    const why = resolved.ok ? resolved.result.guardReason ?? 'unknown' : resolved.error
    await changeRun($, key, existing => withUncheckedGuardFlag(existing, why))
    if (allowed.includes('*')) return null
    return `pr-pipeline: push refused: the guarded files of ${branch} cannot be read (${why}), so none can be ruled out. ` +
      'Get the base fetched and push again, or call the pipeline tool with { action: "guard-allow", paths: ["*"], reason }.'
  }
  const blocked = (resolved.result.newGuarded ?? []).filter(path => !allowed.includes(path))
  if (blocked.length === 0) return null
  return `pr-pipeline: push refused: ${branch} changes guarded files the run did not start with: ${blocked.join(', ')}. To push, ${GUARD_WAYS}`
}

const CHAINED_PUSH = 'pr-pipeline: run "git push" in its own Bash call: the guard reads the branch before the command runs, so what the earlier commands in this line commit is not checked.'

/** Why a command must not run: a push from a live run's checkout chained after another command, else the first push the guard refuses; null to let it run. */
export async function pushGuardRefusal($: EngineInterface, command: string): Promise<string | null> {
  const targets = await pushTargets($, command)
  if (targets.some(target => target.chained)) return CHAINED_PUSH
  for (const target of targets) {
    const refusal = await pushRefusal($, target)
    if (refusal !== null) return refusal
  }
  return null
}

export const TOOL_DESCRIPTION =
  'Records progress of the PR pipeline the pr-pipeline:run skill drives, keyed by repo and branch. ' +
  'action "start" opens a run (ticket, ticketUrl, tracker, title, repo, tier S|M|L, prUrl, until: the last stage it does, ambition minimal|open); ' +
  'a start for the run\'s own ticket sets until and ambition and keeps the stages; a new run whose ticket has an open run on another branch of the repo names that branch and its last done stage. ' +
  'A run\'s until and ambition are its own, else the until and ambition settings unless "profile", else the profile\'s, else proof and minimal. ' +
  '"running" on a stage after the run\'s until is refused, and so are pr-create when until is enhance or implement and review-prepare and review-post when it is before review; a run whose until stage is done counts as finished. ' +
  'it refuses to replace another ticket\'s unfinished run on the same non-base branch unless "replace" is true. ' +
  'action "stage" sets one stage (enhance, implement, pr, review, address, verify, acceptance, risk, proof) ' +
  'to a status (running, done, failed, skipped) with a one-line summary; "running" on a finished stage starts its next attempt. ' +
  'It appends "did" (what was done), "flag" (a warning a developer must see), "note" (a decision), each a string or a list, ' +
  'or a "criterion" with "met" yes|partial|no and "evidence" (the same text replaces the earlier verdict); ' +
  '"confidence" is a percentage 0-100 (92, not 0.92); ' +
  '"backend" (claude|codex|opencode|custom), "model" and "effort" record who ran the stage; ' +
  '"tier" at triage and "risk" low|medium|high at the merge-risk stage are kept on the run. ' +
  'action "link" attaches a labelled URL to a stage; a PR page URL from the run\'s repo becomes the run\'s PR when the run has none, ' +
  'or when linked to the pr stage. action "unlink" (stage, href) removes a link; unlinking the run\'s PR clears it. ' +
  'action "pr" returns the live PR: state, counts, failing and pending checks, one line per thread; ' +
  '"detail": "threads" gives the unresolved threads\' comments instead, "full" the whole snapshot; "fresh" skips the 15 s cache. ' +
  'action "pr-reply" (threadId, body, resolve?) replies to a review thread, then resolves it when "resolve" is true; "pr-resolve" (threadId) resolves one. ' +
  'action "settings" returns the review settings and detected tools; "set" writes settings ' +
  '(reviewer claude|codex|opencode|custom; review_command, the custom reviewer\'s shell command, is returned but only a person sets it, and custom is refused without one). ' +
  'action "profile" resolves the repo profile (.pr-pipeline.json, then .claude/pr-pipeline.json, else discovery from gh and the build files), ' +
  'fills every default (its ambition and until are the run\'s resolved values; invalid lists a file value that is not valid, as <field>: "<value>"), creates the criteria directory and returns ' +
  '{ source, path?, fromBase?, discovered?, base?, invalid?, guard, guardReason?, baseStale?, baseRef?, changedGuarded?, newGuarded?, profile, criteriaDir }; ' +
  '"detail": "guard" keeps only guard, guardReason, baseStale, base, baseRef, changedGuarded, newGuarded. ' +
  'base is the run\'s PR base, else the default branch; baseRef (origin/<base>) is fetched on every call, and when it cannot be the existing origin/<base>, then the local <base>, is used with baseStale ' +
  '(the engine then flags the run once); guard "unknown" (with guardReason) means the guarded files could not be read, never that none changed, and flags the run once; ' +
  'with it unknown the profile\'s criteriaDir is ignored for the default, and a criteriaDir of /, home or above is refused. ' +
  'A tracked profile file the branch changes is read from baseRef (fromBase), one the branch adds is ignored; changedGuarded lists the rule-setting or secret-shaped files ' +
  'the branch changes, untracked ones included, newGuarded those not there at a profile call before implement started (all of them when there was none). ' +
  'Every git push in a Bash command (git -C <dir> push, cd <dir> && git push, wrappers and env prefixes too; never quoted text or heredoc bodies) from the checkout of a run\'s branch ' +
  'is refused while newGuarded holds a path not allowed, or the guard is unknown, until the run is closed or merged; a push from no branch is checked against the session\'s one live run; a push from a live run\'s checkout chained after another command in the same line (other than cd/pushd) is refused outright: run it in its own Bash call. ' +
  'action "guard-allow" (paths, reason, both required) lets those paths through and flags the run; paths ["*"] allows an unknown guard: { allowed }. ' +
  'action "ci-fix" (check, normalised: trimmed, lower-cased, inner spaces collapsed) counts a fix push for a failing check before it is made: { check (normalised), pushes, left }; the fourth is refused and flags the run. ' +
  '"save": true writes a discovered profile as .pr-pipeline.json (left untracked), refused when a profile file exists. ' +
  'A review, acceptance or proof set to done records the commit it judged: "sha", else the PR head, else HEAD. ' +
  'action "close" closes the run. action "status" returns the run with each stage cut to status, verdict, flags and counts, plus "stale" when commits landed after the AI review and "until" when the run stops before proof; "detail": "full" returns it whole. ' +
  'Only "start" creates a run; a PR followed without one (prOnly) takes "status", "pr", "pr-reply", "pr-resolve" and "close" until "start" turns it into a run. ' +
  'Every other action needs a run, and "proof" cannot be done while another stage is pending or running. ' +
  'A "stage" call also takes "criteria" [{criterion, met, evidence?}] and "links" [{label, href}], applied as that many criterion and link calls. ' +
  'Closing review, verify, acceptance, risk or proof on a run with a PR rebuilds the PR body\'s pipeline-status strip; action "strip" does it on demand. ' +
  'action "batch" runs "calls" (tool inputs, each inheriting "branch") in order and stops at the first refusal: { ran, results, stopped?: { at, reason } }; batches do not nest. ' +
  'action "review-prepare" ("since"?: a sha for a delta review) refuses a checkout whose HEAD is not the PR head, then writes <criteriaDir>/review-context.md and copies the rule files from the base into <criteriaDir>/rules: ' +
  '{ context, base, files, rules, round, diffBytes, diffLines, missing }. ' +
  'action "review-post" (verdict lgtm|changes_requested, score 1-5, confidence, held?, findings? { high, medium, low }) posts <criteriaDir>/review.json as one review, ' +
  'links the findings table to the comments, swaps the AI labels and closes stage review as done with the summary, confidence, head, verdict and round; ' +
  'an AI review already posted for the PR head is reused (reused: true), never posted twice; it is refused when three AI reviews are already on the PR, or the reviews cannot be listed, unless "override" is true: ' +
  '{ url, event, comments, linked, refused, downgraded?, reused?, labels, round, stage, strip }. ' +
  'action "pr-create" (title, type bug|feature, bodyFile? in <criteriaDir>, default pr-body.md, draft?) opens the run\'s PR on its base after the push, adds the type and review labels (a failure flags stage pr), never reviewers: { url, number, labels }. ' +
  'action "labels" (state review|verified|ready|needsWork) sets that state label and removes the others the PR carries (case-insensitive; none when its labels are unknown, labelsUnknown); added lists only labels the PR lacked; a null profile label is skipped; ' +
  'ready needs low risk, every criterion yes, an lgtm review-post of the current PR head, verify done or skipped, acceptance skipped or done with criteria, and no stage flag starting Guarded change allowed, Guarded paths not checked or CI fix cap reached; a later push of another commit swaps ready back to review and flags the run: { added, removed, labelsUnknown?, skipped? }. ' +
  'action "comment" (target pr|issue, file in <criteriaDir>, stage?, label?, attach? paths in <criteriaDir>, attached relative to the file\'s directory; ~/ is home) posts the file and links it on the stage; issue is for a github tracker only: { url, attached?, attachSkipped? }. ' +
  'action "sync" merges origin/<base> into the run\'s clean checkout, never pushing or aborting; a merge already in progress answers merging: { synced, head?, behindBy?, upToDate?, merging?, conflicts? }. ' +
  'action "ledger" summarizes <criteriaDir>/ledger.jsonl: stage times and attempts, distinct agents, turns and tokens, the conductor\'s turns and tokens, pushes (each push line carries the branch\'s additions, deletions and files against its base, and a push of the head already ledgered writes none; "diff" gives the first and last), reviews, comments, label states, outside findings; "detail": "full" adds its path. ' +
  'A title, body, reply, comment or review that mentions an @login or @org/team outside backticks is refused.'

export const INPUT_SCHEMA = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: [...ACTIONS] },
    branch: { type: 'string', description: 'Branch, or a run key owner/name#branch; defaults to the checked-out branch' },
    repo: { type: 'string', description: 'owner/name; defaults to the origin remote' },
    ticket: { type: 'string' },
    ticketUrl: { type: 'string' },
    tracker: { type: 'string', enum: [...TRACKERS] },
    title: { type: 'string', description: 'start: the run title; pr-create: the PR title' },
    prUrl: { type: 'string' },
    replace: { type: 'boolean', description: 'start: drop another ticket\'s unfinished run on this branch' },
    until: { type: 'string', enum: STAGES.map(stage => stage.id), description: 'start: the last stage this run does' },
    ambition: { type: 'string', enum: [...AMBITIONS], description: 'start: minimal or open for this run' },
    tier: { type: 'string', enum: [...TIERS], description: 'Difficulty tier from triage' },
    risk: { type: 'string', enum: [...RISKS], description: 'Merge risk verdict' },
    stage: { type: 'string', enum: STAGES.map(stage => stage.id), description: 'stage, link, unlink; comment: where the link goes, default the current stage' },
    status: { type: 'string', enum: [...STATUSES] },
    summary: { type: 'string', description: 'One line shown on the stage row' },
    did: { type: ['string', 'array'], items: { type: 'string' }, description: 'One thing the stage did, or a list, for a developer skimming' },
    flag: { type: ['string', 'array'], items: { type: 'string' }, description: 'A warning the developer must see before trusting the stage, or a list' },
    note: { type: ['string', 'array'], items: { type: 'string' }, description: 'A decision or finding, or a list, appended to the stage' },
    criterion: { type: 'string', description: 'An acceptance criterion, with met and evidence' },
    met: { type: 'string', enum: [...METS] },
    evidence: { type: 'string', description: 'Test name, screenshot path, log line, row' },
    confidence: { type: 'number', minimum: 0, maximum: 100, description: 'A percentage: 92, not 0.92; required by review-post, which refuses one outside 0-100' },
    label: { type: 'string' },
    href: { type: 'string' },
    backend: { type: 'string', enum: [...BACKENDS], description: 'Harness that ran the stage' },
    model: { type: 'string', description: 'Model that ran the stage' },
    effort: { type: 'string', enum: [...EFFORTS] },
    fresh: { type: 'boolean', description: 'pr: skip the 15 s cache' },
    threadId: { type: 'string', description: 'pr-reply, pr-resolve: review thread id' },
    body: { type: 'string', description: 'pr-reply: the reply' },
    resolve: { type: 'boolean', description: 'pr-reply: resolve the thread after replying' },
    detail: { type: 'string', enum: [...DETAILS], description: 'status, pr: summary (default) or full; pr: threads; profile: guard; ledger: full' },
    save: { type: 'boolean', description: 'profile: write a discovered profile as .pr-pipeline.json' },
    sha: { type: 'string', description: 'stage: the commit a done review, acceptance or proof judged; defaults to the PR head' },
    criteria: {
      type: 'array',
      description: 'stage: criteria applied in order',
      items: {
        type: 'object',
        properties: { criterion: { type: 'string' }, met: { type: 'string', enum: [...METS] }, evidence: { type: 'string' } },
        required: ['criterion', 'met'],
      },
    },
    links: {
      type: 'array',
      description: 'stage: links attached in order',
      items: { type: 'object', properties: { label: { type: 'string' }, href: { type: 'string' } }, required: ['href'] },
    },
    calls: { type: 'array', items: { type: 'object' }, description: 'batch: tool inputs run in order' },
    since: { type: 'string', description: 'review-prepare: review only the commits after this sha' },
    verdict: { type: 'string', enum: [...VERDICTS], description: 'review-post' },
    score: { type: 'integer', minimum: 1, maximum: 5, description: 'review-post: the review\'s score' },
    held: { type: 'integer', minimum: 0, description: 'review-post: findings held back from the review' },
    findings: {
      type: 'object',
      description: 'review-post: posted findings by severity',
      properties: { high: { type: 'integer', minimum: 0 }, medium: { type: 'integer', minimum: 0 }, low: { type: 'integer', minimum: 0 } },
    },
    override: { type: 'boolean', description: 'review-post: post past the three-review round cap, or when the reviews cannot be listed' },
    paths: { type: 'array', items: { type: 'string' }, description: 'guard-allow: guarded paths to let through; ["*"] allows an unknown guard' },
    reason: { type: 'string', description: 'guard-allow: why the change is allowed' },
    check: { type: 'string', description: 'ci-fix: the failing check a fix push is for; trimmed, lower-cased and inner spaces collapsed' },
    type: { type: 'string', enum: [...PR_TYPES], description: 'pr-create: picks the type label' },
    bodyFile: { type: 'string', description: 'pr-create: the body file inside the criteria dir (~/ is home); defaults to pr-body.md' },
    draft: { type: 'boolean', description: 'pr-create: open the PR as a draft' },
    state: { type: 'string', enum: Object.keys(STATE_LABELS), description: 'labels: the state label to set' },
    target: { type: 'string', enum: [...COMMENT_TARGETS], description: 'comment: the run\'s PR or its GitHub issue' },
    file: { type: 'string', description: 'comment: the body file inside the criteria dir (~/ is home)' },
    attach: { type: 'array', items: { type: 'string' }, description: 'comment: files inside the criteria dir to attach; the answer\'s attached lists them once uploaded' },
    set: {
      type: 'object',
      description: 'settings: fields to write',
      properties: {
        reviewer: { type: 'string', enum: [...BACKENDS] },
        review_model: { type: 'string' },
        review_effort: { type: 'string', enum: [...EFFORTS] },
        tracker: { type: 'string', enum: ['auto', 'jira', 'github', 'linear', 'text'] },
        merge_method: { type: 'string', enum: ['squash', 'merge', 'rebase'] },
        until: { type: 'string', enum: ['profile', ...STAGES.map(stage => stage.id)] },
        ambition: { type: 'string', enum: ['profile', ...AMBITIONS] },
      },
    },
  },
  required: ['action'],
} as const
