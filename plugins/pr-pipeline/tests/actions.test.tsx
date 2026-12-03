import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { insideCriteriaDir, mentionIn } from '../hooks/checks'
import { boot, fakeFs, ledgerOf, PR_URL, prRoutes, prView, ran, START, TOOL } from './kit'
import type { PrWorld, Route } from './kit'

const FORK = 'f'.repeat(40)
const DIR = '/home/dev/.claude/pipeline/o-r/ABC-1'
const REPO_VIEW = { nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' }, squashMergeAllowed: true }
const LABELS = { typeBug: 'bug', typeFeature: 'feature', stateReview: 'review', aiVerified: 'verified', readyToMerge: 'ready', needsWork: 'needs work' }
const PROFILE = { labels: LABELS, criteriaDir: '~/.claude/pipeline/{owner}-{repo}/{ticket}' }
const NO_PR: Route = [['gh', 'pr', 'view', '--json', 'url,state,headRefName'], { exitCode: 1, stderr: 'no pull requests found for branch "feature/current"' }]

const baseRoutes: Route[] = [
  [['gh', 'repo', 'view'], { stdout: JSON.stringify(REPO_VIEW) }],
  [['git', 'fetch', '--quiet', 'origin', 'main'], {}],
  [['git', 'rev-parse', '--verify', '--quiet', 'origin/main'], { stdout: 'b'.repeat(40) }],
  [['git', 'merge-base', 'origin/main', 'HEAD'], { stdout: `${FORK}\n` }],
  [['git', 'diff', '--name-only', '--no-renames', FORK], { stdout: 'app/a.ts\n' }],
  [['git', 'ls-files', '--others', '--exclude-standard'], {}],
  [['gh', 'pr', 'edit'], {}],
]

type World = { calls: string[][]; files: Record<string, string>; world: PrWorld }

/** A run on feature/current with its profile resolved; `prUrl` gives it a PR. */
const setup = async ($: Engine, on: Parameters<typeof boot>[0], routes: Route[] = [], files: Record<string, string> = {}, start: Record<string, unknown> = {}): Promise<World> => {
  const world: PrWorld = { view: prView({ headRefName: 'feature/current' }), threads: [] }
  const { calls } = boot(on, [...routes, NO_PR, ...baseRoutes, ...prRoutes(world)])
  mock.store(on)
  const all = { '/repo/.pr-pipeline.json': JSON.stringify(PROFILE), ...files }
  fakeFs(on, all)
  await $.session.start(START)
  await $.tool.call({ tool: TOOL, action: 'start', ticket: 'ABC-1', ...start })
  await $.tool.call({ tool: TOOL, action: 'profile' })
  return { calls, files: all, world }
}

const call = async ($: Engine, input: Record<string, unknown>): Promise<{ deny?: string; answer?: Record<string, unknown> }> => {
  const answered = await $.tool.call({ tool: TOOL, ...input })
  return answered.deny !== undefined ? { deny: String(answered.deny) } : { answer: JSON.parse(String(answered.result)) as Record<string, unknown> }
}

const runOf = async ($: Engine): Promise<Record<string, any>> =>
  JSON.parse(String((await $.tool.call({ tool: TOOL, action: 'status', detail: 'full' })).result))

const CREATED: Route = [['gh', 'pr', 'create'], { stdout: `${PR_URL}\n` }]

test('a mention is an @login or @org/team outside code, never an email or a bare @', () => {
  expect(mentionIn('thanks @ana, merged')).toBe('@ana')
  expect(mentionIn('(@bo-b) said so')).toBe('@bo-b')
  expect(mentionIn('ask @octo_acme')).toBe('@octo_acme')
  expect(mentionIn('cc @o/reviewers please')).toBe('@o/reviewers')
  expect(mentionIn('install @types/node')).toBe('@types/node')
  expect(mentionIn('mail ana@example.com, a bare @ and @!')).toBeNull()
  expect(mentionIn('run `@ana` here\n```\n@bob\n```\n~~~\n@carl\n~~~')).toBeNull()
  expect(mentionIn('`@ana` then @dan')).toBe('@dan')
})

test('a criteria-dir path cannot leave the dir, and an unknown dir refuses every path', () => {
  expect(insideCriteriaDir(DIR, 'shots/a.png')).toEqual({ ok: true, path: `${DIR}/shots/a.png` })
  expect(insideCriteriaDir(DIR, `${DIR}/pr-body.md`)).toEqual({ ok: true, path: `${DIR}/pr-body.md` })
  expect(insideCriteriaDir(DIR, '../ABC-2/pr-body.md').ok).toBe(false)
  expect(insideCriteriaDir(DIR, 'a/../../../../etc/passwd').ok).toBe(false)
  expect(insideCriteriaDir(DIR, '/etc/hosts').ok).toBe(false)
  expect(insideCriteriaDir(DIR, `${DIR}-evil/x`).ok).toBe(false)
  expect(insideCriteriaDir(undefined, 'pr-body.md')).toEqual({ ok: false, error: 'the run has no criteriaDir: call profile first.' })
})

test('start on a trunk branch says the run key moves with the ticket branch, and on a ticket branch does not', async ($, on) => {
  const checkout = { branch: 'main' }
  boot(on, [[['git', 'branch', '--show-current'], () => ({ stdout: `${checkout.branch}\n` })], NO_PR, ...baseRoutes])
  mock.store(on)
  fakeFs(on, { '/repo/.pr-pipeline.json': JSON.stringify(PROFILE) })
  await $.session.start(START)
  const moves = 'its key changes with it: read the key from "status" after branching'
  expect(String((await $.tool.call({ tool: TOOL, action: 'start', ticket: 'ABC-9' })).result)).toContain(moves)
  checkout.branch = 'feature/current'
  expect(String((await $.tool.call({ tool: TOOL, action: 'start', ticket: 'ABC-1' })).result)).not.toContain(moves)
})

test('pr-create opens the PR on the run base with the body file, adds the type and review labels and records the PR', async ($, on) => {
  const { calls, files } = await setup($, on, [CREATED], { [`${DIR}/pr-body.md`]: 'Body with `@ana` in code' })
  const created = await call($, { action: 'pr-create', title: 'Fix the thing', type: 'feature', draft: true })
  expect(created.answer).toEqual({ url: PR_URL, number: 42, labels: ['feature', 'review'] })
  expect(ran(calls, 'gh', 'pr', 'create')).toEqual([[
    'gh', 'pr', 'create', '--repo', 'o/r', '--base', 'main', '--head', 'feature/current', '--title', 'Fix the thing', '--body-file', `${DIR}/pr-body.md`, '--draft',
  ]])
  expect(ran(calls, 'gh', 'pr', 'edit')).toEqual([['gh', 'pr', 'edit', '42', '--repo', 'o/r', '--add-label', 'feature', '--add-label', 'review']])
  const run = await runOf($)
  expect(run.prUrl).toBe(PR_URL)
  const prStage = run.stages.find((stage: { id: string }) => stage.id === 'pr')
  expect(prStage).toMatchObject({ status: 'pending', links: [{ label: 'Pull request', href: PR_URL }] })
  expect(ledgerOf(files, DIR).filter(line => line.event === 'pr-create')).toEqual([expect.objectContaining({ run: 'o/r#feature/current', number: 42, draft: true })])

  expect((await call($, { action: 'pr-create', title: 'Again', type: 'bug' })).deny).toBe(`pr-pipeline: this run already has a PR: ${PR_URL}.`)
  expect(ran(calls, 'gh', 'pr', 'create')).toHaveLength(1)
})

test('pr-create is refused on a run that stops at implement', async ($, on) => {
  const { calls } = await setup($, on, [CREATED], { [`${DIR}/pr-body.md`]: 'Body' }, { until: 'implement' })
  expect((await call($, { action: 'pr-create', title: 'Fix', type: 'bug' })).deny).toBe(
    'pr-pipeline: pr-create is past this run\'s until ("implement"). To carry on, call start for the same ticket with until: "pr" or later.',
  )
  expect(ran(calls, 'gh', 'pr', 'create')).toEqual([])
})

test('pr-create refuses a mention, a body file outside the criteria dir, and passes a gh failure through', async ($, on) => {
  const failing = { isOn: false }
  const { calls } = await setup($, on, [
    [['gh', 'pr', 'create'], () => (failing.isOn ? { exitCode: 1, stderr: 'aborted: you must first push the current branch to a remote' } : { stdout: PR_URL })],
  ], { [`${DIR}/pr-body.md`]: 'Thanks @ana for the report', [`${DIR}/plain.md`]: 'Plain body' })

  expect((await call($, { action: 'pr-create', title: 'Fix', type: 'bug' })).deny)
    .toBe('pr-pipeline: the PR body mentions @ana, which notifies that user: put it in backticks or drop the @.')
  expect((await call($, { action: 'pr-create', title: 'Fix', type: 'bug', bodyFile: '../ABC-2/pr-body.md' })).deny).toMatch(/is outside the criteria dir/)
  expect((await call($, { action: 'pr-create', title: 'Fix', type: 'chore', bodyFile: 'plain.md' })).deny).toBe('pr-pipeline: "type" must be bug or feature.')
  failing.isOn = true
  expect((await call($, { action: 'pr-create', title: 'Fix', type: 'bug', bodyFile: 'plain.md' })).deny)
    .toBe('pr-pipeline: gh pr create failed: aborted: you must first push the current branch to a remote')
  expect(ran(calls, 'gh', 'pr', 'create')).toHaveLength(1)
  expect((await runOf($)).prUrl).toBeUndefined()
})

test('pr-create flags labels it could not add on the pr stage, and still answers the PR', async ($, on) => {
  await setup($, on, [CREATED, [['gh', 'pr', 'edit'], { exitCode: 1, stderr: 'HTTP 403: Resource not accessible' }]], { [`${DIR}/pr-body.md`]: 'Body' })
  expect((await call($, { action: 'pr-create', title: 'Fix', type: 'bug' })).answer).toEqual({ url: PR_URL, number: 42, labels: { error: 'HTTP 403: Resource not accessible' } })
  expect((await runOf($)).stages.find((stage: { id: string }) => stage.id === 'pr').flags).toEqual([expect.stringMatching(/^PR labels not added: .*403/)])
})

test('labels sets one state label and removes only the other state labels the PR has', async ($, on) => {
  const { calls, world } = await setup($, on, [], {}, { prUrl: PR_URL })
  world.view = prView({ headRefName: 'feature/current', labels: [{ name: 'review' }, { name: 'bug' }] })
  expect((await call($, { action: 'labels', state: 'verified' })).answer).toEqual({ added: ['verified'], removed: ['review'] })
  expect(ran(calls, 'gh', 'pr', 'edit')).toEqual([['gh', 'pr', 'edit', '42', '--repo', 'o/r', '--add-label', 'verified', '--remove-label', 'review']])
  expect((await call($, { action: 'labels', state: 'merged' })).deny).toBe('pr-pipeline: "state" must be one of review, verified, ready, needsWork.')
})

test('labels matches label names in any case, skips a null profile label, and removes nothing when the PR cannot be fetched', async ($, on) => {
  const fetching = { isFailing: false }
  const profile = { ...PROFILE, labels: { ...LABELS, aiVerified: null } }
  const { calls, world } = await setup($, on, [
    [['gh', 'pr', 'view', '42'], () => (fetching.isFailing ? { exitCode: 1, stderr: 'HTTP 502' } : { stdout: JSON.stringify(world.view) })],
  ], { '/repo/.pr-pipeline.json': JSON.stringify(profile) }, { prUrl: PR_URL })
  world.view = prView({ headRefName: 'feature/current', labels: [{ name: 'Review' }, { name: 'Needs Work' }] })

  expect((await call($, { action: 'labels', state: 'verified' })).answer)
    .toEqual({ added: [], removed: ['Review', 'Needs Work'], skipped: 'aiVerified is null in the profile' })
  expect((await call($, { action: 'labels', state: 'needsWork' })).answer).toEqual({ added: [], removed: ['Review'] })
  fetching.isFailing = true
  expect((await call($, { action: 'labels', state: 'review' })).answer).toEqual({ added: ['review'], removed: [], labelsUnknown: true })
  expect(ran(calls, 'gh', 'pr', 'edit')).toEqual([
    ['gh', 'pr', 'edit', '42', '--repo', 'o/r', '--remove-label', 'Review', '--remove-label', 'Needs Work'],
    ['gh', 'pr', 'edit', '42', '--repo', 'o/r', '--remove-label', 'Review'],
    ['gh', 'pr', 'edit', '42', '--repo', 'o/r', '--add-label', 'review'],
  ])
})

test('labels adds only what the PR lacks, edits nothing when it already has the state, and ledgers each call', async ($, on) => {
  const { calls, files, world } = await setup($, on, [], {}, { prUrl: PR_URL })
  world.view = prView({ headRefName: 'feature/current', labels: [{ name: 'Review' }, { name: 'bug' }] })
  expect((await call($, { action: 'labels', state: 'review' })).answer).toEqual({ added: [], removed: [] })
  expect(ran(calls, 'gh', 'pr', 'edit')).toEqual([])
  world.view = prView({ headRefName: 'feature/current', labels: [{ name: 'Needs Work' }, { name: 'review' }] })
  expect((await call($, { action: 'labels', state: 'needsWork' })).answer).toEqual({ added: [], removed: ['review'] })
  expect(ledgerOf(files, DIR).filter(line => line.event === 'labels').map(({ state, added, removed }) => ({ state, added, removed }))).toEqual([
    { state: 'review', added: [], removed: [] },
    { state: 'needsWork', added: [], removed: ['review'] },
  ])
})

test('labels ready names every failed condition, and a stage summary cannot stand in for the review verdict', async ($, on) => {
  const { calls } = await setup($, on, [], {}, { prUrl: PR_URL })
  await $.tool.call({ tool: TOOL, action: 'stage', stage: 'acceptance', criterion: 'Saves the order', met: 'partial' })
  expect((await call($, { action: 'labels', state: 'ready' })).deny).toBe('pr-pipeline: "ready" refused: merge risk is not recorded, not low; ' +
    'criteria not met: Saves the order (partial); the review is not lgtm (no verdict from review-post); verify is pending, not done or skipped; ' +
    'acceptance is pending, not done or skipped.')
  expect(ran(calls, 'gh', 'pr', 'edit')).toHaveLength(0)

  await $.tool.call({ tool: TOOL, action: 'batch', calls: [
    { action: 'stage', stage: 'acceptance', criterion: 'Saves the order', met: 'yes' },
    { action: 'stage', stage: 'acceptance', status: 'done' },
    { action: 'stage', stage: 'review', status: 'done', summary: 'lgtm · 5/5', sha: 'a'.repeat(40) },
    { action: 'stage', stage: 'verify', status: 'skipped' },
    { action: 'stage', stage: 'risk', risk: 'low' },
  ] })
  expect((await call($, { action: 'labels', state: 'ready' })).deny).toBe('pr-pipeline: "ready" refused: the review is not lgtm (no verdict from review-post).')
  expect(ran(calls, 'gh', 'pr', 'edit')).toHaveLength(0)
})

const COMMENT_URL = `${PR_URL}#issuecomment-9`
const commentRoutes = (help: string): Route[] => [
  [['gh', 'pr', 'comment', '--help'], { stdout: help }],
  [['gh', 'pr', 'comment'], { stdout: `${COMMENT_URL}\n` }],
  [['gh', 'issue', 'comment'], { stdout: 'https://github.com/o/r/issues/7#issuecomment-3\n' }],
]

test('comment posts a criteria-dir file with attachments, probing --attach once, and links it on the current stage', async ($, on) => {
  const { calls } = await setup($, on, commentRoutes('Flags:\n  --attach file   attach a file\n'), { [`${DIR}/proof.md`]: 'Proof', [`${DIR}/shot.png`]: 'png' }, { prUrl: PR_URL })
  await $.tool.call({ tool: TOOL, action: 'stage', stage: 'verify', status: 'running' })
  expect((await call($, { action: 'comment', target: 'pr', file: 'proof.md', attach: ['shot.png'] })).answer).toEqual({ url: COMMENT_URL, attached: ['shot.png'] })
  expect((await call($, { action: 'comment', target: 'pr', file: `${DIR}/proof.md`, stage: 'proof', label: 'Proof', attach: [] })).answer).not.toHaveProperty('attached')
  expect(ran(calls, 'gh', 'pr', 'comment', '--help')).toHaveLength(1)
  expect(ran(calls, 'gh', 'pr', 'comment', '42')).toEqual([
    ['gh', 'pr', 'comment', '42', '--repo', 'o/r', '--body-file', `${DIR}/proof.md`, '--attach', './shot.png#shot.png'],
    ['gh', 'pr', 'comment', '42', '--repo', 'o/r', '--body-file', `${DIR}/proof.md`],
  ])
  const run = await runOf($)
  expect(run.stages.find((stage: { id: string }) => stage.id === 'verify').links).toEqual([{ label: 'Comment', href: COMMENT_URL }])
  expect(run.stages.find((stage: { id: string }) => stage.id === 'proof').links).toEqual([{ label: 'Proof', href: COMMENT_URL }])
})

test('comment runs gh in the posted file\'s directory with attachments relative to it, and probes again after a failed probe', async ($, on) => {
  const probe = { isFailing: true }
  const commented: Array<{ argv: readonly string[]; cwd?: string }> = []
  const { calls } = await setup($, on, [
    [['gh', 'pr', 'comment', '--help'], () => (probe.isFailing ? { exitCode: 1, stderr: 'gh: command failed' } : { stdout: '  --attach file\n' })],
    [['gh', 'pr', 'comment'], (argv, _stdin, cwd) => {
      commented.push({ argv, cwd })
      return { stdout: `${COMMENT_URL}\n` }
    }],
  ], { [`${DIR}/proof.md`]: 'Proof ![a](./e2e/a.png)', [`${DIR}/e2e/a.png`]: 'png' }, { prUrl: PR_URL })

  expect((await call($, { action: 'comment', target: 'pr', file: 'proof.md', attach: ['e2e/a.png'] })).answer).toMatchObject({ attachSkipped: 'this gh has no --attach' })
  probe.isFailing = false
  expect((await call($, { action: 'comment', target: 'pr', file: 'proof.md', attach: ['e2e/a.png'] })).answer).toEqual({ url: COMMENT_URL, attached: ['e2e/a.png'] })
  expect(ran(calls, 'gh', 'pr', 'comment', '--help')).toHaveLength(2)
  expect(commented.at(-1)).toEqual({ argv: ['gh', 'pr', 'comment', '42', '--repo', 'o/r', '--body-file', `${DIR}/proof.md`, '--attach', './e2e/a.png#a.png'], cwd: DIR })
})

test('comment takes a ~/ path inside the criteria dir, refuses one outside it, and ledgers what it posted', async ($, on) => {
  const { calls, files } = await setup($, on, commentRoutes('  --attach file\n'), { [`${DIR}/proof.md`]: 'Proof', [`${DIR}/shot.png`]: 'png', '/home/dev/notes.md': 'Notes' }, { prUrl: PR_URL })
  expect((await call($, { action: 'comment', target: 'pr', file: '~/notes.md' })).deny).toMatch(/^pr-pipeline: "file": ~\/notes\.md is outside the criteria dir/)
  expect((await call($, { action: 'comment', target: 'pr', file: '~/.claude/pipeline/o-r/ABC-1/proof.md', attach: ['~/.claude/pipeline/o-r/ABC-1/shot.png'] })).answer)
    .toEqual({ url: COMMENT_URL, attached: ['~/.claude/pipeline/o-r/ABC-1/shot.png'] })
  expect(ran(calls, 'gh', 'pr', 'comment', '42')).toEqual([['gh', 'pr', 'comment', '42', '--repo', 'o/r', '--body-file', `${DIR}/proof.md`, '--attach', './shot.png#shot.png']])
  expect(ledgerOf(files, DIR).filter(line => line.event === 'comment').map(({ target, url, attached }) => ({ target, url, attached })))
    .toEqual([{ target: 'pr', url: COMMENT_URL, attached: 1 }])
})

test('comment without --attach posts the text and says which files it skipped', async ($, on) => {
  const { calls } = await setup($, on, commentRoutes('Flags:\n  --body-file file\n'), { [`${DIR}/proof.md`]: 'Proof' }, { prUrl: PR_URL })
  expect((await call($, { action: 'comment', target: 'pr', file: 'proof.md', attach: ['shot.png'] })).answer)
    .toEqual({ url: COMMENT_URL, attachSkipped: 'this gh has no --attach', skippedPaths: [`${DIR}/shot.png`] })
  expect(ran(calls, 'gh', 'pr', 'comment', '42')).toEqual([['gh', 'pr', 'comment', '42', '--repo', 'o/r', '--body-file', `${DIR}/proof.md`]])
})

test('comment refuses paths outside the criteria dir and a mention, and an issue comment off a github tracker', async ($, on) => {
  const { calls } = await setup($, on, commentRoutes(''), { [`${DIR}/proof.md`]: 'cc @ana', [`${DIR}/plain.md`]: 'Plain' }, { prUrl: PR_URL, tracker: 'jira' })
  expect((await call($, { action: 'comment', target: 'pr', file: '../../../../etc/passwd' })).deny).toMatch(/^pr-pipeline: "file": .* is outside the criteria dir/)
  expect((await call($, { action: 'comment', target: 'pr', file: 'plain.md', attach: ['/etc/hosts'] })).deny).toMatch(/^pr-pipeline: "attach": \/etc\/hosts is outside/)
  expect((await call($, { action: 'comment', target: 'pr', file: 'proof.md' })).deny).toBe('pr-pipeline: the comment mentions @ana, which notifies that user: put it in backticks or drop the @.')
  expect((await call($, { action: 'comment', target: 'issue', file: 'plain.md' })).deny)
    .toBe('pr-pipeline: the jira tracker has no engine comment: post it with that tracker\'s own tool')
  expect(ran(calls, 'gh', 'pr', 'comment')).toHaveLength(0)
  expect(ran(calls, 'gh', 'issue', 'comment')).toHaveLength(0)
})

test('comment on a github tracker posts to the ticket issue', async ($, on) => {
  const { calls } = await setup($, on, commentRoutes(''), { [`${DIR}/plan.md`]: 'Plan' }, { tracker: 'github', ticketUrl: 'https://github.com/o/r/issues/7' })
  expect((await call($, { action: 'comment', target: 'issue', file: 'plan.md' })).answer).toEqual({ url: 'https://github.com/o/r/issues/7#issuecomment-3' })
  expect(ran(calls, 'gh', 'issue', 'comment')).toEqual([['gh', 'issue', 'comment', '7', '--repo', 'o/r', '--body-file', `${DIR}/plan.md`]])
})

test('pr-reply refuses a reply that mentions a login', async ($, on) => {
  const { calls } = await setup($, on, [], {}, { prUrl: PR_URL })
  expect((await $.tool.call({ tool: TOOL, action: 'pr-reply', threadId: 'T1', body: 'Fixed, thanks @ana' })).deny)
    .toBe('pr-pipeline: "body" mentions @ana, which notifies that user: put it in backticks or drop the @.')
  expect(ran(calls, 'gh', 'api', 'graphql').filter(argv => argv.some(part => part.startsWith('query=mutation')))).toHaveLength(0)
})

const syncRoutes = (state: { porcelain: string; behind: string; merge: Route[1] }): Route[] => [
  [['git', 'status', '--porcelain'], () => ({ stdout: state.porcelain })],
  [['git', 'fetch', 'origin', 'main'], {}],
  [['git', 'rev-list', '--count', 'HEAD..origin/main'], () => ({ stdout: state.behind })],
  [['git', 'merge', '--no-edit', 'origin/main'], (argv, stdin, cwd) => (typeof state.merge === 'function' ? state.merge(argv, stdin, cwd) : state.merge)],
  [['git', 'diff', '--name-only', '--diff-filter=U'], { stdout: 'app/a.ts\napp/b.ts\n' }],
  [['git', 'rev-parse', 'HEAD'], { stdout: `${'c'.repeat(40)}\n` }],
]

test('sync refuses a tree with tracked changes, and merges the base into a clean one', async ($, on) => {
  const state = { porcelain: ' M app/a.ts\n?? notes.txt\n', behind: '3\n', merge: {} as Route[1] }
  const { calls, files } = await setup($, on, syncRoutes(state))
  expect((await call($, { action: 'sync' })).deny).toBe('pr-pipeline: the checkout has uncommitted changes (app/a.ts): commit or stash them, then sync.')
  expect(ran(calls, 'git', 'merge')).toHaveLength(0)

  state.porcelain = '?? notes.txt\n'
  expect((await call($, { action: 'sync' })).answer).toEqual({ synced: true, head: 'c'.repeat(40), behindBy: 3 })
  state.behind = '0\n'
  expect((await call($, { action: 'sync' })).answer).toEqual({ synced: true, upToDate: true })
  expect(ran(calls, 'git', 'merge')).toEqual([['git', 'merge', '--no-edit', 'origin/main']])
  expect(calls.filter(argv => argv[0] === 'git' && ['push', 'rebase'].includes(argv[1] ?? ''))).toEqual([])
  expect(ledgerOf(files, DIR).filter(line => line.event === 'sync').map(line => line.synced)).toEqual([true, true])
})

test('sync leaves a conflicted merge in progress and names the conflicts', async ($, on) => {
  const state = { porcelain: '', behind: '2\n', merge: { exitCode: 1, stdout: 'CONFLICT (content): Merge conflict in app/a.ts' } as Route[1] }
  const { calls } = await setup($, on, syncRoutes(state))
  expect((await call($, { action: 'sync' })).answer).toEqual({ synced: false, conflicts: ['app/a.ts', 'app/b.ts'] })
  expect(calls.filter(argv => argv.includes('--abort'))).toEqual([])
})

test('sync with a merge already in progress names its conflicts instead of refusing the dirty tree', async ($, on) => {
  const state = { porcelain: 'UU app/a.ts\n', behind: '2\n', merge: {} as Route[1] }
  const { calls } = await setup($, on, [[['git', 'rev-parse', '-q', '--verify', 'MERGE_HEAD'], { stdout: `${'d'.repeat(40)}\n` }], ...syncRoutes(state)])
  expect((await call($, { action: 'sync' })).answer).toEqual({ synced: false, merging: true, conflicts: ['app/a.ts', 'app/b.ts'] })
  expect(ran(calls, 'git', 'merge')).toHaveLength(0)
})
