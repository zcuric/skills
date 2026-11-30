import type { EngineInterface } from 'claude-code'

import type { PipelineRun, PrRef, Risk, StageId } from '../types'
import { gh } from './github'

export const STRIP_STAGES: readonly StageId[] = ['review', 'verify', 'acceptance', 'risk', 'proof']
const OPEN = '<!-- pipeline-status -->'
const CLOSE = '<!-- /pipeline-status -->'
const LIGHTS: Record<Risk, string> = { low: '🟢', medium: '🟡', high: '🔴' }
const STRIP_LINE = /^(.*?Merge risk:.*?)\s+·\s+Review:\s*(.*?)\s+·\s+Acceptance:\s*(.*?)\s+·\s+e2e:\s*(.*)$/
const REVIEW_SUMMARY = /^(lgtm|changes[ _]requested)(?:\s*·\s*([1-5]\/5))?/i
const LANES = /\b(\d+)\s+lanes?\b/

type Slots = { risk: string; review: string; acceptance: string; e2e: string }

export type StripOutcome = { status: 'updated' | 'unchanged' | 'no markers'; line?: string } | { status: 'failed'; error: string }

const PENDING: Slots = { risk: '⚪ Merge risk: pending', review: 'pending', acceptance: 'pending', e2e: 'pending' }

const keptSlots = (line: string): Slots => {
  const matched = STRIP_LINE.exec(line.trim())
  if (matched === null) return PENDING
  const [, risk = PENDING.risk, review = 'pending', acceptance = 'pending', e2e = 'pending'] = matched
  return { risk, review, acceptance, e2e }
}

const stageOf = (run: PipelineRun, id: StageId) => run.stages.find(stage => stage.id === id)

const reviewSlot = (run: PipelineRun): string | null => {
  const matched = REVIEW_SUMMARY.exec(stageOf(run, 'review')?.summary ?? '')
  if (matched === null) return null
  const verdict = (matched[1] ?? '').toLowerCase().replace('_', ' ')
  return matched[2] === undefined ? verdict : `${verdict} ${matched[2]}`
}

const acceptanceSlot = (run: PipelineRun): string | null => {
  const criteria = stageOf(run, 'acceptance')?.criteria ?? []
  if (criteria.length === 0) return null
  return `${criteria.filter(criterion => criterion.met === 'yes').length}/${criteria.length}`
}

const e2eSlot = (run: PipelineRun): string | null => {
  const verify = stageOf(run, 'verify')
  const summary = verify?.summary?.trim() ?? ''
  if (verify?.status === 'skipped') {
    const reason = summary.replace(/^skipped\s*:?\s*/i, '').replace(/\s+/g, ' ').trim()
    return reason === '' ? 'skipped' : `skipped · ${reason}`
  }
  const lanes = verify?.status === 'done' ? LANES.exec(summary) : null
  if (lanes === null) return null
  return `${lanes[1]} lane${lanes[1] === '1' ? '' : 's'}`
}

/** The strip line from run state; a slot the run cannot fill keeps its text from `current`. */
export function stripLine(run: PipelineRun, current: string): string {
  const kept = keptSlots(current)
  const risk = run.risk === undefined ? kept.risk : `${LIGHTS[run.risk]} Merge risk: ${run.risk}`
  return `${risk} · Review: ${reviewSlot(run) ?? kept.review} · Acceptance: ${acceptanceSlot(run) ?? kept.acceptance} · e2e: ${e2eSlot(run) ?? kept.e2e}`
}

/** The body with only the marked block rebuilt; null when the body has no markers. */
export function withStrip(body: string, run: PipelineRun): { body: string; line: string } | null {
  const open = body.indexOf(OPEN)
  const close = body.indexOf(CLOSE)
  const isBalanced = open >= 0 && close > open && body.indexOf(OPEN, open + 1) < 0 && body.indexOf(CLOSE, close + 1) < 0
  if (!isBalanced) return null
  const newline = body.includes('\r\n') ? '\r\n' : '\n'
  const line = stripLine(run, body.slice(open + OPEN.length, close))
  return { body: `${body.slice(0, open + OPEN.length)}${newline}${line}${newline}${body.slice(close)}`, line }
}

const prPath = (ref: PrRef): string => `repos/${ref.slug}/pulls/${ref.number}`

/** Reads the PR body fresh, rebuilds the strip from the run and writes the body back when it changed. */
export async function writeStrip($: EngineInterface, run: PipelineRun, ref: PrRef): Promise<StripOutcome> {
  const options = { host: ref.host, ...(run.cwd !== undefined ? { cwd: run.cwd } : {}) }
  const read = await gh($, ['api', prPath(ref)], options)
  if (!read.ok) return { status: 'failed', error: read.error }
  let body: unknown
  try {
    body = (JSON.parse(read.stdout) as { body?: unknown }).body
  } catch {
    return { status: 'failed', error: 'unreadable PR JSON' }
  }
  const rebuilt = withStrip(typeof body === 'string' ? body : '', run)
  if (rebuilt === null) return { status: 'no markers' }
  if (rebuilt.body === body) return { status: 'unchanged', line: rebuilt.line }
  const written = await gh($, ['api', '-X', 'PATCH', prPath(ref), '--input', '-'], { ...options, stdin: JSON.stringify({ body: rebuilt.body }) })
  if (!written.ok) return { status: 'failed', error: written.error }
  return { status: 'updated', line: rebuilt.line }
}
