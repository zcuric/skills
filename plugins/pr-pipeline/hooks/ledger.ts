import type { EngineInterface } from 'claude-code'

import type { PipelineRun } from '../types'

export type LedgerEvent = { event: string } & Record<string, unknown>

type StageTotal = { attempts: number; durationMs: number; status: string }

type Size = { additions: number; deletions: number; files: number }

type Tokens = { durationMs: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number }

export type LedgerSummary = {
  stages: Record<string, StageTotal>
  agents: { count: number; turns: number; estimatedCostUsd: number } & Tokens
  conductor: { turns: number } & Tokens
  pushes: number
  ciFixPushes: number
  reviews: Array<{ round: number | null; verdict: string; score: number | null }>
  comments: number
  labels: string[]
  outsideFindings: { count: number; afterLgtm: number }
  /** The branch size on the first and the last push line that carry one */
  diff?: { first: Size; last: Size }
  events: number
  skipped: number
}

const KNOWN = new Set(['stage', 'review', 'push', 'pr-create', 'ci-fix', 'guard-allow', 'sync', 'agent', 'outside-finding', 'labels', 'comment', 'conductor'])

let queue: Promise<void> = Promise.resolve()

export const ledgerPath = (criteriaDir: string): string => `${criteriaDir}/ledger.jsonl`

/** Appends one line to the run's ledger, in call order; a run with no criteria dir writes nothing, and no failure escapes. */
export function appendLedger($: EngineInterface, run: Pick<PipelineRun, 'key' | 'criteriaDir'> | undefined, event: LedgerEvent): Promise<void> {
  const dir = run?.criteriaDir
  if (run === undefined || dir === undefined) return Promise.resolve()
  const append = async (): Promise<void> => {
    const path = ledgerPath(dir)
    const line = JSON.stringify({ t: new Date(await $.clock.now()).toISOString(), run: run.key, ...event })
    const known = (await $.fs.exists(path)) ? await $.fs.read(path) : ''
    const text = typeof known === 'string' ? known : ''
    await $.fs.write(path, `${text}${text === '' || text.endsWith('\n') ? '' : '\n'}${line}\n`)
  }
  queue = queue.then(append).catch(() => undefined)
  return queue
}

const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0)

const parseLine = (line: string): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(line)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const record = parsed as Record<string, unknown>
    return typeof record.t === 'string' && typeof record.run === 'string' && typeof record.event === 'string' && KNOWN.has(record.event) ? record : null
  } catch {
    return null
  }
}

const addTokens = (total: Tokens, entry: Record<string, unknown>): void => {
  total.durationMs += num(entry.durationMs)
  total.inputTokens += num(entry.inputTokens)
  total.outputTokens += num(entry.outputTokens)
  total.cacheReadTokens += num(entry.cacheReadTokens)
  total.cacheCreationTokens += num(entry.cacheCreationTokens)
}

/**
 * Per-stage time and attempts, distinct agents and their turns' tokens, the conductor's turns and tokens, pushes and the branch's first and
 * last size, reviews, comments, label states and outside findings; a malformed or unknown line counts as skipped.
 */
export function summarizeLedger(text: string): LedgerSummary {
  const summary: LedgerSummary = {
    stages: {},
    agents: { count: 0, turns: 0, durationMs: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, estimatedCostUsd: 0 },
    conductor: { turns: 0, durationMs: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
    pushes: 0,
    ciFixPushes: 0,
    reviews: [],
    comments: 0,
    labels: [],
    outsideFindings: { count: 0, afterLgtm: 0 },
    events: 0,
    skipped: 0,
  }
  let lastVerdict: string | null = null
  const agentIds = new Set<string>()
  const findingIds = new Set<string>()
  for (const line of text.split('\n').filter(raw => raw.trim() !== '')) {
    const entry = parseLine(line)
    if (entry === null || (entry.event === 'stage' && typeof entry.stage !== 'string')) {
      summary.skipped += 1
      continue
    }
    summary.events += 1
    if (entry.event === 'stage') {
      const id = String(entry.stage)
      const known = summary.stages[id] ?? { attempts: 0, durationMs: 0, status: 'pending' }
      summary.stages[id] = {
        attempts: Math.max(known.attempts, num(entry.attempt) || 1),
        durationMs: known.durationMs + num(entry.durationMs),
        status: typeof entry.status === 'string' ? entry.status : known.status,
      }
    }
    if (entry.event === 'agent') {
      const agents = summary.agents
      agents.turns += 1
      agentIds.add(typeof entry.agentId === 'string' ? entry.agentId : `#${agents.turns}`)
      agents.count = agentIds.size
      addTokens(agents, entry)
      agents.estimatedCostUsd += num(entry.estimatedCostUsd)
    }
    if (entry.event === 'conductor') {
      summary.conductor.turns += 1
      addTokens(summary.conductor, entry)
    }
    if (entry.event === 'comment') summary.comments += 1
    if (entry.event === 'labels' && typeof entry.state === 'string') summary.labels.push(entry.state)
    if (entry.event === 'push') {
      summary.pushes += 1
      if (typeof entry.additions === 'number' && typeof entry.deletions === 'number' && typeof entry.files === 'number') {
        const size = { additions: entry.additions, deletions: entry.deletions, files: entry.files }
        summary.diff = { first: summary.diff?.first ?? size, last: size }
      }
    }
    if (entry.event === 'ci-fix') summary.ciFixPushes += 1
    if (entry.event === 'review') {
      lastVerdict = typeof entry.verdict === 'string' ? entry.verdict : null
      summary.reviews.push({
        round: typeof entry.round === 'number' ? entry.round : null,
        verdict: lastVerdict ?? 'unknown',
        score: typeof entry.score === 'number' ? entry.score : null,
      })
    }
    if (entry.event === 'outside-finding') {
      const threadId = typeof entry.threadId === 'string' ? entry.threadId : null
      if (threadId !== null && findingIds.has(threadId)) continue
      if (threadId !== null) findingIds.add(threadId)
      summary.outsideFindings.count += 1
      if (lastVerdict === 'lgtm') summary.outsideFindings.afterLgtm += 1
    }
  }
  return summary
}
