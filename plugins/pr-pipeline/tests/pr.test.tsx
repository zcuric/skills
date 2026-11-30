import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { boot, PANE, PR_URL, prFetches, prRoutes, prThread, prView, ran, sharedStore, START, TOOL } from './kit'
import type { PrWorld, Route } from './kit'
import { splitImages } from '../hooks/pane-pr'

const failing = (name: string, runId: string) => ({
  __typename: 'CheckRun', name, status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: `https://github.com/o/r/actions/runs/${runId}/job/1`,
})

const blockedWorld = (): PrWorld => ({
  view: prView({
    reviewDecision: 'CHANGES_REQUESTED',
    mergeStateStatus: 'BLOCKED',
    statusCheckRollup: [failing('tests', '987')],
    reviews: [{ author: { login: 'ana' }, state: 'CHANGES_REQUESTED', submittedAt: '2026-10-02T10:00:00Z' }],
  }),
  threads: [prThread('T1', 'Please rename this helper')],
})

test('the pane shows the PR checks, review decision and open threads', async ($, on) => {
  boot(on, prRoutes(blockedWorld()))
  mock.store(on)
  await $.session.start(START)
  await $.tool.call({ tool: TOOL, action: 'start', branch: 'feature/show', ticket: 'HWEPD-10', prUrl: PR_URL })
  const fetched = JSON.parse(String((await $.tool.call({ tool: TOOL, action: 'pr', branch: 'feature/show', fresh: true })).result))
  expect(fetched.number).toBe(42)
  expect(fetched.counts.threadsOpen).toBe(1)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^o\/r · no tracker · feature\/show$/ })).toBeDefined()
  expect((await ui.find({ key: 'pr:checks' }))?.text).toMatch(/✗ 1/)
  expect(await ui.find({ type: 'Text', text: /^\s*Changes requested\s*$/ })).toBeDefined()
  expect((await ui.find({ key: 'thread:T1' }))?.text).toMatch(/app\/a\.ts:9\s+ana · 0 replies/)
  expect((await ui.find({ key: 'body:T1' }))?.text).toMatch(/Please rename this helper/)
  expect((await ui.find({ type: 'Link', text: /^GitHub ↗$/ }))?.props.href).toBe(`${PR_URL}#discussion_T1`)
  expect((await ui.find({ key: 'attn:ci' }))?.text).toMatch(/1 failing check/)
  expect(await ui.find({ type: 'Text', text: /^Changes requested by ana$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^1 open review thread$/ })).toBeDefined()
  expect(await ui.find({ key: 'pr:merge' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Merge: changes requested · 1 failing check · blocked by branch rules/ })).toBeDefined()
  await ui.unmount()
})

test('a reply is sent from the pane and the input clears', async ($, on) => {
  const { calls } = boot(on, prRoutes(blockedWorld()))
  mock.store(on)
  await $.session.start(START)
  await $.tool.call({ tool: TOOL, action: 'start', branch: 'feature/reply', prUrl: PR_URL })
  await $.tool.call({ tool: TOOL, action: 'pr', branch: 'feature/reply', fresh: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'reply:T1' })
  await ui.input({ key: 'replyText:T1', text: 'Renamed in abc123', kind: 'change' })
  await ui.input({ key: 'replyText:T1', text: 'Renamed in abc123' })

  const reply = ran(calls, 'gh', 'api', 'graphql').find(argv => argv.includes('threadId=T1'))
  expect(reply).toContain('body=Renamed in abc123')
  expect(await ui.find({ key: 'replyText:T1' })).toBeUndefined()
  expect(await ui.find({ key: 'reply:T1' })).toBeDefined()
  await ui.unmount()
})

test('resolve runs the resolve mutation', async ($, on) => {
  const { calls } = boot(on, prRoutes(blockedWorld()))
  mock.store(on)
  await $.session.start(START)
  await $.tool.call({ tool: TOOL, action: 'start', branch: 'feature/resolve', prUrl: PR_URL })
  await $.tool.call({ tool: TOOL, action: 'pr', branch: 'feature/resolve', fresh: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'resolve:T1' })
  const resolve = ran(calls, 'gh', 'api', 'graphql').find(argv => argv.some(part => part.includes('resolveReviewThread')))
  expect(resolve).toContain('threadId=T1')
  await ui.unmount()
})

test('merge is offered without approval once risk is low and confidence is at least 80', async ($, on) => {
  boot(on, prRoutes({ view: prView({ reviewDecision: 'REVIEW_REQUIRED' }), threads: [] }))
  mock.store(on)
  await $.session.start(START)
  await $.tool.call({ tool: TOOL, action: 'start', branch: 'feature/guard', prUrl: PR_URL })
  await $.tool.call({ tool: TOOL, action: 'pr', branch: 'feature/guard', fresh: true })

  const before = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await before.find({ key: 'pr:merge' })).toBeUndefined()
  expect(await before.find({ type: 'Text', text: /Merge: needs a human approval \(risk not assessed\) — request one on GitHub/ })).toBeDefined()
  await before.unmount()

  await $.tool.call({ tool: TOOL, action: 'stage', branch: 'feature/guard', stage: 'acceptance', status: 'done', confidence: 85 })
  await $.tool.call({ tool: TOOL, action: 'stage', branch: 'feature/guard', stage: 'risk', status: 'done', risk: 'low' })

  const after = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await after.find({ key: 'pr:merge' })).toBeDefined()
  expect(await after.find({ type: 'Text', text: /no approval needed · risk low · confidence 85%/ })).toBeDefined()
  await after.unmount()
})

test('merge asks first, then runs gh pr merge with the configured method', async ($, on) => {
  const { calls } = boot(on, prRoutes({ view: prView(), threads: [] }))
  mock.store(on)
  const asked: unknown[] = []
  on('tool.call', { tool: 'AskUserQuestion' }, (_$, e) => {
    asked.push(e)
    return { result: { answers: { 'Merge #42 with squash?': 'Merge' } } }
  })
  await $.session.start(START)
  await $.tool.call({ tool: TOOL, action: 'start', branch: 'feature/merge', prUrl: PR_URL })
  await $.tool.call({ tool: TOOL, action: 'pr', branch: 'feature/merge', fresh: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'pr:merge' })
  expect(asked).toHaveLength(1)
  expect(ran(calls, 'gh', 'pr', 'merge')).toEqual([['gh', 'pr', 'merge', '42', '--repo', 'o/r', '--squash']])
  await ui.unmount()
})

test('failed CI runs are rerun once per run id', async ($, on) => {
  const { calls } = boot(on, prRoutes({
    view: prView({ statusCheckRollup: [failing('unit', '987'), failing('feature', '987'), failing('build', '555')] }),
    threads: [],
  }))
  mock.store(on)
  await $.session.start(START)
  await $.tool.call({ tool: TOOL, action: 'start', branch: 'feature/rerun', prUrl: PR_URL })
  await $.tool.call({ tool: TOOL, action: 'pr', branch: 'feature/rerun', fresh: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'pr:rerun' })
  expect(ran(calls, 'gh', 'run', 'rerun')).toEqual([
    ['gh', 'run', 'rerun', '987', '--failed', '--repo', 'o/r'],
    ['gh', 'run', 'rerun', '555', '--failed', '--repo', 'o/r'],
  ])
  expect(await ui.find({ key: 'pr:rerun' })).toBeUndefined()
  expect(await ui.find({ key: 'fix:ci' })).toBeDefined()
  await ui.unmount()
})

test('without gh the PR card says why and stages still record', async ($, on) => {
  boot(on, [[['gh'], { reject: 'spawn gh ENOENT' }]])
  mock.store(on)
  await $.session.start(START)
  await $.tool.call({ tool: TOOL, action: 'start', branch: 'feature/nogh', prUrl: PR_URL })
  await $.tool.call({ tool: TOOL, action: 'pr', branch: 'feature/nogh', fresh: true })
  const recorded = await $.tool.call({ tool: TOOL, action: 'stage', branch: 'feature/nogh', stage: 'review', status: 'done', summary: 'lgtm' })
  expect(recorded.result).toBe('Stage review done: lgtm. (no running call was recorded) Strip not updated: gh not found on PATH.')

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /PR view unavailable: gh not found on PATH/ })).toBeDefined()
  await ui.unmount()
})

test('mobile shows threads without a reply box', async ($, on) => {
  boot(on, prRoutes(blockedWorld()))
  mock.store(on)
  await $.session.start(START)
  await $.tool.call({ tool: TOOL, action: 'start', branch: 'feature/mobile', prUrl: PR_URL })
  await $.tool.call({ tool: TOOL, action: 'pr', branch: 'feature/mobile', fresh: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'mobile' })
  expect(await ui.find({ type: 'Text', text: /Reply from the desktop app/ })).toBeDefined()
  expect(await ui.find({ key: 'reply:T1' })).toBeUndefined()
  await ui.unmount()
})

test('polling pauses while a reply is open', async ($, on) => {
  const { calls, clock } = boot(on, prRoutes(blockedWorld()))
  mock.store(on)
  await $.session.start(START)
  await $.tool.call({ tool: TOOL, action: 'start', branch: 'feature/poll', prUrl: PR_URL })
  await clock.advance(2_000)
  const views = () => prFetches(calls).length
  expect(views()).toBe(1)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'reply:T1' })
  await clock.advance(120_000)
  expect(views()).toBe(1)

  await ui.press({ key: 'replyCancel:T1' })
  await clock.advance(60_000)
  expect(views()).toBe(2)
  await ui.unmount()
})

test('a review-stage transition schedules a PR refresh two seconds later', async ($, on) => {
  const { calls, clock } = boot(on, prRoutes({ view: prView(), threads: [] }))
  mock.store(on)
  await $.session.start(START)
  await $.tool.call({ tool: TOOL, action: 'start', branch: 'feature/transition', prUrl: PR_URL })
  await clock.advance(2_000)
  const views = () => prFetches(calls).length
  expect(views()).toBe(1)

  await $.tool.call({ tool: TOOL, action: 'stage', branch: 'feature/transition', stage: 'review', status: 'running' })
  await clock.advance(1_000)
  expect(views()).toBe(1)
  await clock.advance(1_000)
  expect(views()).toBe(2)

  await $.tool.call({ tool: TOOL, action: 'stage', branch: 'feature/transition', stage: 'review', did: 'Posted 2 comments' })
  await clock.advance(2_000)
  expect(views()).toBe(2)
})

test('a skipped stage shows who skipped it and why', async ($, on) => {
  boot(on)
  mock.store(on)
  await $.session.start(START)
  await $.tool.call({ tool: TOOL, action: 'start', branch: 'feature/skip', ticket: 'HWEPD-11' })
  await $.tool.call({
    tool: TOOL, action: 'stage', branch: 'feature/skip', stage: 'verify', status: 'skipped',
    summary: 'no UI change in this diff', backend: 'claude', model: 'opus', effort: 'low',
  })
  await $.tool.call({ tool: TOOL, action: 'stage', branch: 'feature/skip', stage: 'review', status: 'done', backend: 'claude', model: 'opus', effort: 'high' })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const row = (await ui.find({ key: 'stage:verify' }))?.text
  expect(row).toMatch(/skipped/)
  expect(row).toMatch(/no UI change in this diff/)
  expect(await ui.find({ type: 'Text', text: /^opus·low$/ })).toBeDefined()

  await ui.press({ key: 'stage:verify' })
  expect(await ui.find({ type: 'Text', text: /^Skipped by claude·opus·low: no UI change in this diff$/ })).toBeDefined()
  await ui.press({ key: 'stage:review' })
  expect(await ui.find({ type: 'Text', text: /^Ran on opus·high$/ })).toBeDefined()
  await ui.unmount()
})

test('comment images become links and HTML links become markdown', () => {
  const body = 'See this\n\n<img width="300" alt="Before" src="https://github.com/user-attachments/assets/1" />\n\n\n![](https://x.test/2.png) and <a href="https://x.test/doc">the doc</a>'
  expect(splitImages(body)).toEqual({
    text: 'See this\n\n and [the doc](https://x.test/doc)',
    images: [{ alt: '', url: 'https://x.test/2.png' }, { alt: 'Before', url: 'https://github.com/user-attachments/assets/1' }],
  })
})

const RUN_KEY = 'o/r#feature/polled'
const SESSION_OWNS_RUN = { 'session:session-1': { keys: [RUN_KEY], at: 1_000_000 } }
const storedRun = (overrides: Record<string, unknown> = {}) => ({
  key: RUN_KEY, branch: 'feature/polled', repo: 'o/r', prUrl: PR_URL, updatedAt: 1_000_000, stages: [], ...overrides,
})

test('a session does not fetch a PR another session fetched within 55 s', async ($, on) => {
  const { calls, clock } = boot(on, prRoutes({ view: prView(), threads: [] }))
  const shared = sharedStore(on, { [`run:${RUN_KEY}`]: storedRun(), [`poll:${RUN_KEY}`]: 1_000_000, ...SESSION_OWNS_RUN })
  await $.session.start(START)
  const views = () => prFetches(calls).length

  await clock.advance(30_000)
  shared[`poll:${RUN_KEY}`] = clock.now()
  await clock.advance(30_000)
  expect(views()).toBe(0)

  await clock.advance(60_000)
  expect(views()).toBe(1)
  expect(shared[`poll:${RUN_KEY}`]).toBe(clock.now())

  shared[`poll:${RUN_KEY}`] = clock.now()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'pr:refresh' })
  expect(views()).toBe(2)
  await ui.unmount()
})

test('a run with its proof done and no pending check polls every five minutes', async ($, on) => {
  const world: PrWorld = { view: prView(), threads: [] }
  const { calls, clock } = boot(on, prRoutes(world))
  sharedStore(on, { [`run:${RUN_KEY}`]: storedRun({ stages: [{ id: 'proof', status: 'done' }] }), ...SESSION_OWNS_RUN })
  await $.session.start(START)
  const views = () => prFetches(calls).length

  await clock.advance(60_000)
  expect(views()).toBe(1)
  await clock.advance(4 * 60_000)
  expect(views()).toBe(1)

  world.view = prView({ statusCheckRollup: [{ __typename: 'CheckRun', name: 'e2e', status: 'IN_PROGRESS', conclusion: null }] })
  await clock.advance(60_000)
  expect(views()).toBe(2)
  await clock.advance(60_000)
  expect(views()).toBe(3)
})

const twoPrRoutes = (): Route[] => [
  [['gh', 'pr', 'view'], argv => ({
    stdout: JSON.stringify(argv.includes('43') ? prView({ number: 43, url: 'https://github.com/o/r/pull/43' }) : prView()),
  })],
  ...prRoutes({ view: prView(), threads: [prThread('T1', 'Rename this')] }).slice(1),
]

test('a reply box open on one run does not hold back polling of another', async ($, on) => {
  const { calls, clock } = boot(on, twoPrRoutes())
  mock.store(on)
  await $.session.start(START)
  await $.tool.call({ tool: TOOL, action: 'start', branch: 'feature/a', prUrl: PR_URL })
  await $.tool.call({ tool: TOOL, action: 'start', branch: 'feature/b', prUrl: 'https://github.com/o/r/pull/43' })
  await clock.advance(2_000)
  const viewsOf = (number: string) => prFetches(calls).filter(argv => argv.includes(number)).length

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'run:o/r#feature/a' })
  await $.tool.call({ tool: TOOL, action: 'pr', branch: 'feature/a', fresh: true })
  await ui.press({ key: 'reply:T1' })
  await ui.press({ key: 'run:o/r#feature/b' })
  const before = { a: viewsOf('42'), b: viewsOf('43') }

  await clock.advance(120_000)
  expect(viewsOf('43')).toBe(before.b + 2)
  expect(viewsOf('42')).toBe(before.a)
  await ui.unmount()
})

test('a reply box holds back its run for ten minutes at most, scheduled refreshes included', async ($, on) => {
  const { calls, clock } = boot(on, prRoutes(blockedWorld()))
  mock.store(on)
  await $.session.start(START)
  await $.tool.call({ tool: TOOL, action: 'start', branch: 'feature/held', prUrl: PR_URL })
  await clock.advance(2_000)
  const views = () => prFetches(calls).length
  expect(views()).toBe(1)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'reply:T1' })
  await $.tool.call({ tool: TOOL, action: 'stage', branch: 'feature/held', stage: 'review', status: 'running' })
  await clock.advance(9 * 60_000)
  expect(views()).toBe(1)

  await clock.advance(70_000)
  expect(views()).toBeGreaterThan(1)
  const afterLapse = views()
  await clock.advance(30_000)
  expect(views()).toBe(afterLapse)
  expect(await ui.find({ key: 'replyText:T1' })).toBeDefined()
  await ui.unmount()
})

const shapeWorld = (): PrWorld => ({
  view: prView({
    labels: [{ name: 'bug' }],
    statusCheckRollup: [
      failing('tests', '987'),
      { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' },
      { __typename: 'CheckRun', name: 'e2e', status: 'IN_PROGRESS', conclusion: null },
    ],
  }),
  threads: [
    prThread('T1', '\n  Please rename this helper  \nIt reads as a getter.', {
      comments: {
        nodes: [
          { id: 'C1', author: { login: 'ana' }, body: '\n  Please rename this helper  \nIt reads as a getter.', diffHunk: '@@ -1 +1 @@', createdAt: '2026-10-01T10:00:00Z', url: `${PR_URL}#discussion_T1` },
          { id: 'C2', author: { login: 'dev' }, body: 'Renamed in abc123', diffHunk: '@@ -1 +1 @@', createdAt: '2026-10-01T11:00:00Z', url: `${PR_URL}#discussion_C2` },
        ],
      },
    }),
    prThread('T2', 'x'.repeat(200), { isResolved: true, line: null }),
  ],
})

const prAnswerOf = async ($: Engine, branch: string, detail?: string) =>
  JSON.parse(String((await $.tool.call({ tool: TOOL, action: 'pr', branch, ...(detail !== undefined ? { detail } : {}) })).result))

test('pr answers a summary by default: failing and pending checks and one line per thread, resolved ones too', async ($, on) => {
  boot(on, prRoutes(shapeWorld()))
  mock.store(on)
  await $.session.start(START)
  await $.tool.call({ tool: TOOL, action: 'start', branch: 'feature/shape', prUrl: PR_URL })

  const summary = await prAnswerOf($, 'feature/shape')
  expect(Object.keys(summary)).toEqual([
    'number', 'url', 'state', 'isDraft', 'baseRefName', 'mergeable', 'mergeState', 'reviewDecision', 'labels', 'counts', 'fetchedAt', 'failing', 'pending', 'threads',
  ])
  expect(summary.labels).toEqual(['bug'])
  expect(summary.failing).toEqual([{ name: 'tests', conclusion: 'failure', runId: '987', url: 'https://github.com/o/r/actions/runs/987/job/1' }])
  expect(summary.pending).toEqual(['e2e'])
  expect(summary.threads).toEqual([
    { id: 'T1', path: 'app/a.ts', line: 9, isResolved: false, author: 'ana', last: 'dev', replies: 1, title: 'Please rename this helper' },
    { id: 'T2', path: 'app/a.ts', isResolved: true, author: 'ana', last: 'ana', replies: 0, title: 'x'.repeat(120) },
  ])
})

test('pr detail threads carries the unresolved threads in full, without hunks, and counts the resolved', async ($, on) => {
  boot(on, prRoutes(shapeWorld()))
  mock.store(on)
  await $.session.start(START)
  await $.tool.call({ tool: TOOL, action: 'start', branch: 'feature/threads', prUrl: PR_URL })

  const answer = await prAnswerOf($, 'feature/threads', 'threads')
  expect(answer.failing).toHaveLength(1)
  expect(answer.resolved).toBe(1)
  expect(answer.threads).toEqual([{
    id: 'T1',
    path: 'app/a.ts',
    line: 9,
    isResolved: false,
    comments: [
      { author: 'ana', body: '\n  Please rename this helper  \nIt reads as a getter.', url: `${PR_URL}#discussion_T1`, createdAt: '2026-10-01T10:00:00Z' },
      { author: 'dev', body: 'Renamed in abc123', url: `${PR_URL}#discussion_C2`, createdAt: '2026-10-01T11:00:00Z' },
    ],
  }])
  expect(JSON.stringify(answer)).not.toContain('diffHunk')
})

test('pr detail full is the whole snapshot', async ($, on) => {
  boot(on, prRoutes(shapeWorld()))
  mock.store(on)
  await $.session.start(START)
  await $.tool.call({ tool: TOOL, action: 'start', branch: 'feature/full', prUrl: PR_URL })

  const full = await prAnswerOf($, 'feature/full', 'full')
  expect(full.title).toBe('Fix the thing')
  expect(full.checks).toHaveLength(3)
  expect(full.reviews).toHaveLength(1)
  expect(full.threads[0].comments[0].diffHunk).toBe('@@ -1 +1 @@')
  expect(full.threads).toHaveLength(2)
})

test('pr-reply with resolve replies, then resolves the thread', async ($, on) => {
  const { calls } = boot(on, prRoutes(blockedWorld()))
  mock.store(on)
  await $.session.start(START)
  await $.tool.call({ tool: TOOL, action: 'start', branch: 'feature/both', prUrl: PR_URL })

  const answer = await $.tool.call({ tool: TOOL, action: 'pr-reply', branch: 'feature/both', threadId: 'T1', body: 'Fixed in abc123', resolve: true })
  expect(answer.result).toBe('Replied to T1 and resolved it.')
  const mutations = ran(calls, 'gh', 'api', 'graphql').filter(argv => argv.some(part => part.startsWith('query=mutation')))
  expect(mutations.map(argv => argv.some(part => part.includes('resolveReviewThread')))).toEqual([false, true])
})

test('pr-reply with resolve says so when the resolve fails, and never resolves after a failed reply', async ($, on) => {
  let isReplyRefused = false
  const { calls } = boot(on, [
    [['gh', 'api', 'graphql'], argv => {
      if (argv.some(part => part.includes('resolveReviewThread'))) return { exitCode: 1, stderr: 'GraphQL: Resource not accessible by integration' }
      if (isReplyRefused && argv.some(part => part.includes('addPullRequestReviewThreadReply'))) return { exitCode: 1, stderr: 'GraphQL: thread is locked' }
      return { stdout: '{}' }
    }],
    ...prRoutes(blockedWorld()),
  ])
  mock.store(on)
  await $.session.start(START)
  await $.tool.call({ tool: TOOL, action: 'start', branch: 'feature/half', prUrl: PR_URL })

  const half = await $.tool.call({ tool: TOOL, action: 'pr-reply', branch: 'feature/half', threadId: 'T1', body: 'Fixed', resolve: true })
  expect(half.result).toBe('Replied to T1, but resolving it failed: GraphQL: Resource not accessible by integration')

  isReplyRefused = true
  const resolves = () => ran(calls, 'gh', 'api', 'graphql').filter(argv => argv.some(part => part.includes('resolveReviewThread'))).length
  const before = resolves()
  const refused = await $.tool.call({ tool: TOOL, action: 'pr-reply', branch: 'feature/half', threadId: 'T1', body: 'Fixed', resolve: true })
  expect(refused.deny).toBe('pr-pipeline: GraphQL: thread is locked')
  expect(resolves()).toBe(before)
})
