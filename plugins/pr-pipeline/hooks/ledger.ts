import type { EngineInterface } from 'claude-code'

import type { PipelineRun } from '../types'

export type LedgerEvent = { event: string } & Record<string, unknown>

type StageTotal = { attempts: number; durationMs: number; status: string }

export type LedgerSummary = {
  stages: Record<string, StageTotal>
  agents: { count: number; turns: number; durationMs: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number; estimatedCostUsd: number }
  pushes: number
  ciFixPushes: number
  reviews: Array<{ round: number | null; verdict: string; score: number | null }>
  outsideFindings: { count: number; afterLgtm: number }
  events: number
  skipped: number
}

const KNOWN = new Set(['stage', 'review', 'push', 'pr-create', 'ci-fix', 'guard-allow', 'sync', 'agent', 'outside-finding'])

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

/** Per-stage time and attempts, distinct agents and their turns' tokens, pushes, reviews and outside findings; a malformed or unknown line counts as skipped. */
export function summarizeLedger(text: string): LedgerSummary {
  const summary: LedgerSummary = {
    stages: {},
    agents: { count: 0, turns: 0, durationMs: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, estimatedCostUsd: 0 },
    pushes: 0,
    ciFixPushes: 0,
    reviews: [],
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
      agents.durationMs += num(entry.durationMs)
      agents.inputTokens += num(entry.inputTokens)
      agents.outputTokens += num(entry.outputTokens)
      agents.cacheReadTokens += num(entry.cacheReadTokens)
      agents.cacheCreationTokens += num(entry.cacheCreationTokens)
      agents.estimatedCostUsd += num(entry.estimatedCostUsd)
    }
    if (entry.event === 'push') summary.pushes += 1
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
