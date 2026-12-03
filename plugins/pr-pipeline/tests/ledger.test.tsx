import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { summarizeLedger } from '../hooks/ledger'
import { boot, fakeBash, ledgerOf, START, TOOL } from './kit'
import type { Route } from './kit'

const FORK = 'f'.repeat(40)
const DIR = '/home/dev/.claude/pipeline/o-r/ABC-1'
const REPO_VIEW = { nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' }, squashMergeAllowed: true }
const ROUTES: Route[] = [
  [['gh', 'pr', 'view', '--json', 'url,state,headRefName'], { exitCode: 1, stderr: 'no pull requests found' }],
  [['gh', 'repo', 'view'], { stdout: JSON.stringify(REPO_VIEW) }],
  [['git', 'fetch', '--quiet', 'origin', 'main'], {}],
  [['git', 'rev-parse', '--verify', '--quiet', 'origin/main'], { stdout: 'b'.repeat(40) }],
  [['git', 'merge-base', 'origin/main', 'HEAD'], { stdout: `${FORK}\n` }],
  [['git', 'diff', '--name-only', '--no-renames', FORK], { stdout: 'app/a.ts\n' }],
  [['git', 'ls-files', '--others', '--exclude-standard'], {}],
  [['git', 'rev-parse', 'HEAD'], { stdout: `${'a'.repeat(40)}\n` }],
]

type Setup = { withDir?: boolean; denyLedger?: boolean; hooks?: () => void; routes?: Route[] }

/** A run on feature/current; `withDir` false leaves the profile uncalled, `denyLedger` fails every ledger write. */
const setup = async ($: Engine, on: Parameters<typeof boot>[0], { withDir = true, denyLedger = false, hooks, routes = [] }: Setup = {}) => {
  hooks?.()
  const booted = boot(on, [...routes, ...ROUTES])
  mock.store(on)
  const files: Record<string, string> = {}
  on('fs.read', (_$, e) => (e.path in files ? { value: files[e.path] ?? '' } : { deny: `ENOENT: ${e.path}` }))
  on('fs.exists', (_$, e) => ({ value: e.path in files }))
  on('fs.write', (_$, e) => {
    if (denyLedger && e.path.endsWith('/ledger.jsonl')) return { deny: 'EACCES' }
    files[e.path] = e.text
    return { value: undefined }
  })
  await $.session.start(START)
  await $.tool.call({ tool: TOOL, action: 'start', ticket: 'ABC-1' })
  if (withDir) await $.tool.call({ tool: TOOL, action: 'profile' })
  return { ...booted, files }
}

const line = (event: Record<string, unknown>): string => JSON.stringify({ t: '2026-12-01T10:00:00.000Z', run: 'o/r#b', ...event })

test('summarizeLedger totals stages, agents, the conductor, pushes, reviews, comments and label states, and counts bad lines as skipped', () => {
  const text = [
    line({ event: 'stage', stage: 'implement', status: 'done', attempt: 1, durationMs: 60_000 }),
    line({ event: 'stage', stage: 'implement', status: 'running', attempt: 2 }),
    line({ event: 'stage', stage: 'implement', status: 'done', attempt: 2, durationMs: 30_000 }),
    line({ event: 'agent', agentId: 'a1', durationMs: 5_000, inputTokens: 100, outputTokens: 20, cacheReadTokens: 50, cacheCreationTokens: 5, estimatedCostUsd: 0.5 }),
    line({ event: 'agent', agentId: 'a2', durationMs: 1_000, inputTokens: 10, outputTokens: 2 }),
    line({ event: 'push', dir: '/repo', branch: 'b' }),
    line({ event: 'ci-fix', check: 'lint', pushes: 1 }),
    line({ event: 'outside-finding', threadId: 'T1', author: 'ana', afterReviewRound: 1 }),
    line({ event: 'review', round: 1, verdict: 'lgtm', score: 4 }),
    line({ event: 'outside-finding', threadId: 'T2', author: 'bob', afterReviewRound: 1 }),
    line({ event: 'conductor', durationMs: 2_000, inputTokens: 7, outputTokens: 3, cacheReadTokens: 1, cacheCreationTokens: 0 }),
    line({ event: 'conductor', durationMs: 1_000, inputTokens: 3, outputTokens: 1 }),
    line({ event: 'comment', target: 'pr', url: 'u', attached: 1 }),
    line({ event: 'labels', state: 'ready', added: ['ready'], removed: ['review'] }),
    line({ event: 'labels', state: 'review', added: ['review'], removed: ['ready'], auto: true }),
    line({ event: 'teleport' }),
    '{not json',
    JSON.stringify({ event: 'push' }),
    '',
  ].join('\n')
  expect(summarizeLedger(text)).toEqual({
    stages: { implement: { attempts: 2, durationMs: 90_000, status: 'done' } },
    agents: { count: 2, turns: 2, durationMs: 6_000, inputTokens: 110, outputTokens: 22, cacheReadTokens: 50, cacheCreationTokens: 5, estimatedCostUsd: 0.5 },
    conductor: { turns: 2, durationMs: 3_000, inputTokens: 10, outputTokens: 4, cacheReadTokens: 1, cacheCreationTokens: 0 },
    pushes: 1,
    ciFixPushes: 1,
    reviews: [{ round: 1, verdict: 'lgtm', score: 4 }],
    comments: 1,
    labels: ['ready', 'review'],
    outsideFindings: { count: 2, afterLgtm: 1 },
    events: 15,
    skipped: 3,
  })
})

test('summarizeLedger counts an agent once across its turns, and an outside finding once however often it is ledgered', () => {
  const text = [
    line({ event: 'agent', agentId: 'a1', durationMs: 1_000, inputTokens: 10 }),
    line({ event: 'agent', agentId: 'a1', durationMs: 2_000, inputTokens: 20 }),
    line({ event: 'agent', agentId: 'a2', durationMs: 3_000, inputTokens: 30 }),
    line({ event: 'outside-finding', threadId: 'T1', author: 'ana', afterReviewRound: 1 }),
    line({ event: 'outside-finding', threadId: 'T1', author: 'ana', afterReviewRound: 1 }),
  ].join('\n')
  const summary = summarizeLedger(text)
  expect(summary.agents).toMatchObject({ count: 2, turns: 3, durationMs: 6_000, inputTokens: 60 })
  expect(summary.outsideFindings).toEqual({ count: 1, afterLgtm: 0 })
})

test('a failed ledger write never fails the stage call', async ($, on) => {
  const { files } = await setup($, on, { denyLedger: true })
  const answer = await $.tool.call({ tool: TOOL, action: 'stage', stage: 'implement', status: 'running' })
  expect(answer.deny).toBeUndefined()
  expect(files[`${DIR}/ledger.jsonl`]).toBeUndefined()
  expect(String(answer.result)).toContain('implement')
})

test('every stage status change is ledgered once with its attempt, model and duration, and the ledger action sums them', async ($, on) => {
  const { clock, files } = await setup($, on)
  await $.tool.call({ tool: TOOL, action: 'stage', stage: 'implement', status: 'running', model: 'opus', effort: 'high' })
  await clock.advance(90_000)
  await $.tool.call({ tool: TOOL, action: 'stage', stage: 'implement', status: 'done', summary: 'built' })
  await $.tool.call({ tool: TOOL, action: 'stage', stage: 'implement', note: 'no status change' })
  await $.tool.call({ tool: TOOL, action: 'stage', stage: 'implement', status: 'running' })
  await $.tool.call({ tool: TOOL, action: 'batch', calls: [{ action: 'stage', stage: 'enhance', status: 'skipped' }] })

  const stages = ledgerOf(files, DIR).filter(entry => entry.event === 'stage')
  expect(stages.map(({ t: _t, ...entry }) => entry)).toEqual([
    { run: 'o/r#feature/current', event: 'stage', stage: 'implement', status: 'running', attempt: 1, model: 'opus', effort: 'high' },
    { run: 'o/r#feature/current', event: 'stage', stage: 'implement', status: 'done', attempt: 1, model: 'opus', effort: 'high', durationMs: 90_000 },
    { run: 'o/r#feature/current', event: 'stage', stage: 'implement', status: 'running', attempt: 2, model: 'opus', effort: 'high' },
    { run: 'o/r#feature/current', event: 'stage', stage: 'enhance', status: 'skipped', attempt: 1, durationMs: 0 },
  ])

  const summary = JSON.parse(String((await $.tool.call({ tool: TOOL, action: 'ledger' })).result))
  expect(summary.stages.implement).toEqual({ attempts: 2, durationMs: 90_000, status: 'running' })
  expect(summary.file).toBeUndefined()
  const full = JSON.parse(String((await $.tool.call({ tool: TOOL, action: 'ledger', detail: 'full' })).result))
  expect(full.file).toBe(`${DIR}/ledger.jsonl`)
})

test('a run with no criteria dir writes no ledger, and the ledger action says why', async ($, on) => {
  const { files } = await setup($, on, { withDir: false })
  await $.tool.call({ tool: TOOL, action: 'stage', stage: 'implement', status: 'running' })
  expect(Object.keys(files).filter(path => path.endsWith('ledger.jsonl'))).toEqual([])
  expect((await $.tool.call({ tool: TOOL, action: 'ledger' })).deny).toBe('pr-pipeline: the run has no criteriaDir: call profile first.')
})

test('a push is ledgered only when it ran to success on a branch with an unfinished run', async ($, on) => {
  const outcome = { answer: { result: { stdout: '', stderr: '', interrupted: false } } as Record<string, unknown> }
  const { files } = await setup($, on, { hooks: () => fakeBash(on, () => outcome.answer) })
  await $.tool.call({ tool: 'Bash', command: 'git push' })
  outcome.answer = { result: { stdout: '', stderr: '', interrupted: true } }
  await $.tool.call({ tool: 'Bash', command: 'git push' })
  outcome.answer = { result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'bg1' } }
  await $.tool.call({ tool: 'Bash', command: 'git push' })
  outcome.answer = { isError: true, result: { stdout: '', stderr: 'rejected', interrupted: false }, text: 'rejected' }
  await $.tool.call({ tool: 'Bash', command: 'git push' })
  outcome.answer = { deny: 'blocked' }
  await $.tool.call({ tool: 'Bash', command: 'git push' })
  outcome.answer = { result: { stdout: '', stderr: '', interrupted: false } }
  await $.tool.call({ tool: 'Bash', command: 'git status' })
  expect(ledgerOf(files, DIR).filter(entry => entry.event === 'push').map(({ dir, branch }) => ({ dir, branch }))).toEqual([{ dir: '/repo', branch: 'feature/current' }])
})

test('a push from a run whose proof is done is ledgered, and from a closed run is not', async ($, on) => {
  const { files } = await setup($, on, { hooks: () => fakeBash(on) })
  expect((await $.tool.call({ tool: TOOL, action: 'batch', calls: [
    ...['enhance', 'implement', 'pr', 'review', 'address', 'verify', 'acceptance', 'risk'].map(stage => ({ action: 'stage', stage, status: 'skipped' })),
    { action: 'stage', stage: 'proof', status: 'done' },
  ] })).result).toMatch(/"ran":9/)
  await $.tool.call({ tool: 'Bash', command: 'git push' })
  await $.tool.call({ tool: TOOL, action: 'close' })
  await $.tool.call({ tool: 'Bash', command: 'git push' })
  expect(ledgerOf(files, DIR).filter(entry => entry.event === 'push')).toHaveLength(1)
})

test('a push line carries the branch size against the base and the pushed HEAD, and a push of the same HEAD writes no line', async ($, on) => {
  const checkout = { head: 'a'.repeat(40), stat: ' 3 files changed, 10 insertions(+), 2 deletions(-)\n' as string | null }
  const { files } = await setup($, on, {
    hooks: () => fakeBash(on),
    routes: [
      [['git', 'rev-parse', 'HEAD'], () => ({ stdout: `${checkout.head}\n` })],
      [['git', 'diff', '--shortstat', 'origin/main...HEAD'], () => (checkout.stat === null ? { exitCode: 128, stderr: 'fatal: bad revision' } : { stdout: checkout.stat })],
    ],
  })
  const push = async (): Promise<void> => {
    await $.tool.call({ tool: 'Bash', command: 'git push' })
  }
  await push()
  await push()
  checkout.head = 'c'.repeat(40)
  checkout.stat = ' 1 file changed, 4 insertions(+)\n'
  await push()
  checkout.head = 'd'.repeat(40)
  checkout.stat = null
  await push()
  expect(ledgerOf(files, DIR).filter(entry => entry.event === 'push').map(({ t: _t, run: _run, event: _event, dir: _dir, branch: _branch, ...entry }) => entry)).toEqual([
    { additions: 10, deletions: 2, files: 3, head: 'a'.repeat(40) },
    { additions: 4, deletions: 0, files: 1, head: 'c'.repeat(40) },
    { head: 'd'.repeat(40) },
  ])
  const summary = JSON.parse(String((await $.tool.call({ tool: TOOL, action: 'ledger' })).result))
  expect(summary.diff).toEqual({ first: { additions: 10, deletions: 2, files: 3 }, last: { additions: 4, deletions: 0, files: 1 } })
})

test('summarizeLedger gives no diff when no push line carries a size', () => {
  expect(summarizeLedger([line({ event: 'push', dir: '/repo', branch: 'b' }), line({ event: 'push', dir: '/repo', branch: 'b', head: 'a' })].join('\n'))).not.toHaveProperty('diff')
})

test('a main-loop turn is ledgered as the conductor while the session has one unfinished run', async ($, on) => {
  const { clock, files } = await setup($, on, { hooks: () => on('turn.complete', (_$, e) => ({ text: e.answer })) })
  const usage = { input_tokens: 900, output_tokens: 100, cache_read_input_tokens: 4000, cache_creation_input_tokens: 60, model: 'claude-opus-5' }
  await $.turn.complete({ answer: 'a', durationMs: 3_000, isAborted: false, turnId: 't1', reason: 'answer', usage })
  await $.turn.complete({ answer: 'b', durationMs: 500, isAborted: false, turnId: 't2', reason: 'answer' })
  expect((await $.tool.call({ tool: TOOL, action: 'batch', calls: [
    ...['enhance', 'implement', 'pr', 'review', 'address', 'verify', 'acceptance', 'risk'].map(stage => ({ action: 'stage', stage, status: 'skipped' })),
    { action: 'stage', stage: 'proof', status: 'done' },
  ] })).result).toMatch(/"ran":9/)
  await $.turn.complete({ answer: 'c', durationMs: 700, isAborted: false, turnId: 't3', reason: 'answer', usage })
  await clock.settle()
  expect(ledgerOf(files, DIR).filter(entry => entry.event === 'conductor').map(({ t: _t, run: _run, ...entry }) => entry)).toEqual([
    { event: 'conductor', durationMs: 3_000, inputTokens: 900, outputTokens: 100, cacheReadTokens: 4000, cacheCreationTokens: 60 },
    { event: 'conductor', durationMs: 500, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
  ])
  const summary = JSON.parse(String((await $.tool.call({ tool: TOOL, action: 'ledger' })).result))
  expect(summary.conductor).toEqual({ turns: 2, durationMs: 3_500, inputTokens: 900, outputTokens: 100, cacheReadTokens: 4000, cacheCreationTokens: 60 })
})

test('a finished subagent of a session with an unfinished run is ledgered with its tokens', async ($, on) => {
  const { files } = await setup($, on, {
    hooks: () => {
      on('agent.list', () => ({ value: [{ id: 'ag1', type: 'pr-pipeline:reviewer', description: 'Review PR', model: 'claude-opus', cost: { usd: 0.25 } }] as never }))
      on('turn.complete', (_$, e) => ({ text: e.answer }))
    },
  })
  const usage = { input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 800, cache_creation_input_tokens: 40, model: 'claude-opus-5' }
  await $.turn.complete({ answer: 'done', durationMs: 4_000, isAborted: false, turnId: 't1', reason: 'answer', agentId: 'ag1', usage })
  await $.turn.complete({ answer: 'main', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
  expect(ledgerOf(files, DIR).filter(entry => entry.event === 'agent').map(({ t: _t, run: _run, ...entry }) => entry)).toEqual([{
    event: 'agent', agentId: 'ag1', type: 'pr-pipeline:reviewer', description: 'Review PR', model: 'claude-opus-5', durationMs: 4_000,
    inputTokens: 1200, outputTokens: 300, cacheReadTokens: 800, cacheCreationTokens: 40, estimatedCostUsd: 0.25,
  }])
})
