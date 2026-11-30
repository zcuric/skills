import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { boot, fakeFs, PR_URL, prRoutes, prThread, prView, ran, START, TOOL } from './kit'
import type { PrWorld, Route } from './kit'

const FORK = 'f'.repeat(40)
const DIR = '/home/dev/.claude/pipeline/o-r/ABC-1'
const REPO_VIEW = { nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' }, squashMergeAllowed: true, rebaseMergeAllowed: false, mergeCommitAllowed: false }
const PROFILE = {
  rules: ['.ai/rules/index.md', 'CLAUDE.md', 'docs/missing.md'],
  labels: { aiLgtm: 'ai: lgtm', aiChangesRequested: 'ai: changes' },
  criteriaDir: '~/.claude/pipeline/{owner}-{repo}/{ticket}',
}
const AT_BASE: Record<string, string> = {
  '.ai/rules/index.md': '| Applies to | Rule file |\n| --- | --- |\n| app/**/*.php | .ai/rules/app.md |\n| resources/** | .ai/rules/js.md |\n',
  '.ai/rules/app.md': '# app rules',
  '.ai/rules/js.md': '# js rules',
  'CLAUDE.md': '# claude',
  'REVIEW.md': '# review',
  'app/REVIEW.md': '# app review',
}

const stageOf = async ($: Engine, branch: string, id: string) =>
  JSON.parse(String((await $.tool.call({ tool: TOOL, action: 'status', branch, detail: 'full' })).result)).stages.find((stage: { id: string }) => stage.id === id)

const repoRoutes = (extra: Route[] = []): Route[] => [
  ...extra,
  [['gh', 'repo', 'view'], { stdout: JSON.stringify(REPO_VIEW) }],
  [['git', 'rev-parse', '--show-toplevel'], { stdout: '/repo\n' }],
  [['git', 'fetch', '--quiet', 'origin', 'main'], {}],
  [['git', 'rev-parse', '--verify', '--quiet', 'origin/main'], { stdout: 'b'.repeat(40) }],
  [['git', 'merge-base', 'origin/main', 'HEAD'], { stdout: `${FORK}\n` }],
  [['git', 'diff', '--name-only', '--no-renames', 'abc1234', 'HEAD'], { stdout: 'app/Http/Foo.php\n' }],
  [['git', 'diff', '--name-only', '--no-renames', FORK], { stdout: 'app/Http/Foo.php\n.ai/rules/app.md\n' }],
  [['git', 'diff', '--numstat'], { stdout: '3\t1\tapp/Http/Foo.php\n-\t-\timg.png\n' }],
  [['git', 'diff'], { stdout: 'diff --git a/x b/x\n+y\n' }],
  [['git', 'show'], argv => {
    const text = AT_BASE[String(argv[2]).replace('origin/main:', '')]
    return text === undefined ? { exitCode: 128, stderr: 'fatal: path not in origin/main' } : { stdout: text }
  }],
]

test('a stage call takes lists of criteria and links, and refuses a malformed one', async ($, on) => {
  boot(on)
  mock.store(on)
  await $.session.start(START)
  const branch = 'feature/lists'
  await $.tool.call({ tool: TOOL, action: 'start', branch })

  const recorded = await $.tool.call({
    tool: TOOL, action: 'stage', branch, stage: 'enhance', status: 'running',
    criterion: 'first', met: 'no',
    criteria: [{ criterion: 'first', met: 'yes', evidence: 'test a' }, { criterion: 'second', met: 'partial' }],
    links: [{ label: 'Report', href: 'https://x.test/r' }, { href: 'https://x.test/s' }],
  })
  expect(recorded.result).toBe('Stage enhance running (+3 criteria, 2 links).')
  const stage = await stageOf($, branch, 'enhance')
  expect(stage.criteria).toEqual([{ text: 'first', met: 'yes', evidence: 'test a' }, { text: 'second', met: 'partial' }])
  expect(stage.links).toEqual([{ label: 'Report', href: 'https://x.test/r' }, { label: 'https://x.test/s', href: 'https://x.test/s' }])

  const badCriteria = await $.tool.call({ tool: TOOL, action: 'stage', branch, stage: 'enhance', criteria: [{ criterion: 'x', met: 'maybe' }] })
  expect(badCriteria.deny).toMatch(/"criteria" must be a list/)
  const badLinks = await $.tool.call({ tool: TOOL, action: 'stage', branch, stage: 'enhance', links: [{ label: 'no href' }] })
  expect(badLinks.deny).toMatch(/"links" must be a list/)
  expect((await stageOf($, branch, 'enhance')).criteria).toHaveLength(2)
})

test('a batch runs its calls in order on the outer branch and stops at the first refusal', async ($, on) => {
  boot(on)
  mock.store(on)
  await $.session.start(START)
  const branch = 'feature/batch'
  await $.tool.call({ tool: TOOL, action: 'start', branch })

  const whole = JSON.parse(String((await $.tool.call({
    tool: TOOL, action: 'batch', branch,
    calls: [{ action: 'stage', stage: 'enhance', status: 'done', summary: 'clear' }, { action: 'status' }],
  })).result))
  expect(whole.ran).toBe(2)
  expect(whole.stopped).toBeUndefined()
  expect(whole.results[0]).toBe('Stage enhance done: clear. (no running call was recorded)')
  expect(whole.results[1].branch).toBe(branch)

  const stopped = JSON.parse(String((await $.tool.call({
    tool: TOOL, action: 'batch', branch,
    calls: [{ action: 'stage', stage: 'implement', status: 'running' }, { action: 'stage', stage: 'nope' }, { action: 'stage', stage: 'pr', status: 'done' }],
  })).result))
  expect(stopped.ran).toBe(1)
  expect(stopped.results).toEqual(['Stage implement running.'])
  expect(stopped.stopped.at).toBe(1)
  expect(stopped.stopped.reason).toMatch(/"stage" must be one of/)
  expect((await stageOf($, branch, 'pr')).status).toBe('pending')

  expect((await $.tool.call({ tool: TOOL, action: 'batch', branch, calls: [{ action: 'status' }, { action: 'batch', calls: [] }] })).deny)
    .toBe('pr-pipeline: "batch" cannot nest: calls[1] is a batch.')
  expect((await $.tool.call({ tool: TOOL, action: 'batch', branch, calls: [] })).deny).toMatch(/non-empty list/)
})

test('stages the skill starts side by side, and a pr stage closed without running, raise no warning', async ($, on) => {
  boot(on)
  mock.store(on)
  await $.session.start(START)
  const branch = 'feature/beside'
  await $.tool.call({ tool: TOOL, action: 'start', branch })
  for (const stage of ['enhance', 'implement']) await $.tool.call({ tool: TOOL, action: 'stage', branch, stage, status: 'done' })

  expect((await $.tool.call({ tool: TOOL, action: 'stage', branch, stage: 'pr', status: 'done', summary: 'PR #42' })).result).toBe('Stage pr done: PR #42.')
  expect((await $.tool.call({ tool: TOOL, action: 'stage', branch, stage: 'verify', status: 'running' })).result).toBe('Stage verify running.')
  expect((await $.tool.call({ tool: TOOL, action: 'stage', branch, stage: 'acceptance', status: 'running' })).result)
    .toBe('Stage acceptance running. Still open before this: review (pending), address (pending), verify (running) — close or skip them.')
  expect((await $.tool.call({ tool: TOOL, action: 'stage', branch, stage: 'risk', status: 'running' })).result)
    .toBe('Stage risk running. Still open before this: review (pending), address (pending), verify (running) — close or skip them.')
})

test('closing a strip stage rebuilds only the marked block, keeping what the run cannot tell', async ($, on) => {
  const pr = { body: 'Intro\n<!-- pipeline-status -->\n⚪ Merge risk: pending · Review: pending · Acceptance: 0/4 · e2e: pending\n<!-- /pipeline-status -->\nRest' }
  const world: PrWorld = { view: prView({ headRefOid: 'a'.repeat(40) }), threads: [] }
  const { calls } = boot(on, [
    [['gh', 'api', 'repos/o/r/pulls/42'], () => ({ stdout: JSON.stringify({ ...world.view, body: pr.body }) })],
    [['gh', 'api', '-X', 'PATCH', 'repos/o/r/pulls/42'], (_argv, stdin) => {
      pr.body = String(JSON.parse(stdin ?? '{}').body)
      return { stdout: '{}' }
    }],
    ...prRoutes(world),
  ])
  mock.store(on)
  await $.session.start(START)
  const branch = 'feature/strip'
  await $.tool.call({ tool: TOOL, action: 'start', branch, prUrl: PR_URL })

  const review = await $.tool.call({ tool: TOOL, action: 'stage', branch, stage: 'review', status: 'done', summary: 'lgtm · 5/5 · 90% confident' })
  expect(review.result).toMatch(/Strip updated\.$/)
  expect(pr.body).toBe('Intro\n<!-- pipeline-status -->\n⚪ Merge risk: pending · Review: lgtm 5/5 · Acceptance: 0/4 · e2e: pending\n<!-- /pipeline-status -->\nRest')

  await $.tool.call({ tool: TOOL, action: 'stage', branch, stage: 'verify', status: 'done', summary: '2 lanes green' })
  await $.tool.call({
    tool: TOOL, action: 'stage', branch, stage: 'acceptance', status: 'done',
    criteria: [{ criterion: 'a', met: 'yes' }, { criterion: 'b', met: 'yes' }, { criterion: 'c', met: 'partial' }],
  })
  await $.tool.call({ tool: TOOL, action: 'stage', branch, stage: 'risk', status: 'done', risk: 'medium' })
  expect(pr.body).toBe('Intro\n<!-- pipeline-status -->\n🟡 Merge risk: medium · Review: lgtm 5/5 · Acceptance: 2/3 · e2e: 2 lanes\n<!-- /pipeline-status -->\nRest')

  const patches = ran(calls, 'gh', 'api', '-X', 'PATCH').length
  expect(JSON.parse(String((await $.tool.call({ tool: TOOL, action: 'strip', branch })).result)))
    .toEqual({ strip: 'unchanged', line: '🟡 Merge risk: medium · Review: lgtm 5/5 · Acceptance: 2/3 · e2e: 2 lanes' })
  expect(ran(calls, 'gh', 'api', '-X', 'PATCH')).toHaveLength(patches)
  for (const stage of ['enhance', 'implement', 'pr', 'address']) await $.tool.call({ tool: TOOL, action: 'stage', branch, stage, status: 'skipped' })
  const proof = await $.tool.call({ tool: TOOL, action: 'stage', branch, stage: 'proof', status: 'done', summary: 'ready for review' })
  expect(proof.result).toMatch(/ Strip unchanged\.$/)

  await $.tool.call({ tool: TOOL, action: 'stage', branch, stage: 'verify', status: 'skipped', summary: 'Skipped: no UI change' })
  expect(pr.body).toContain('· e2e: skipped · no UI change\n')

  await $.tool.call({ tool: TOOL, action: 'stage', branch, stage: 'verify', status: 'skipped', summary: 'Skipped: no UI\n  change here' })
  expect(pr.body).toContain('· e2e: skipped · no UI change here\n')
  await $.tool.call({ tool: TOOL, action: 'stage', branch, stage: 'review', status: 'done', summary: 'Changes_Requested · 3/5' })
  expect(pr.body).toContain('· Review: changes requested 3/5 ·')

  pr.body = 'Intro\r\n<!-- pipeline-status -->\r\nold\r\n<!-- /pipeline-status -->\r\nRest'
  await $.tool.call({ tool: TOOL, action: 'strip', branch })
  expect(pr.body).toMatch(/^Intro\r\n<!-- pipeline-status -->\r\n🟡 Merge risk: medium .*\r\n<!-- \/pipeline-status -->\r\nRest$/)
  expect(pr.body).not.toMatch(/[^\r]\n/)
})

test('a body without markers is left alone, and a failed strip write never fails the stage', async ($, on) => {
  const pr = { body: 'No strip here' }
  const world: PrWorld = { view: prView(), threads: [] }
  const { calls } = boot(on, [
    [['gh', 'api', 'repos/o/r/pulls/42'], () => ({ stdout: JSON.stringify({ body: pr.body }) })],
    [['gh', 'api', '-X', 'PATCH'], { exitCode: 1, stderr: 'HTTP 403: Resource not accessible' }],
    ...prRoutes(world),
  ])
  mock.store(on)
  await $.session.start(START)
  const branch = 'feature/nostrip'
  await $.tool.call({ tool: TOOL, action: 'start', branch, prUrl: PR_URL })

  expect(JSON.parse(String((await $.tool.call({ tool: TOOL, action: 'strip', branch })).result))).toEqual({ strip: 'no markers' })
  const quiet = await $.tool.call({ tool: TOOL, action: 'stage', branch, stage: 'review', status: 'done', summary: 'lgtm · 4/5' })
  expect(quiet.result).toBe('Stage review done: lgtm · 4/5. (no running call was recorded) Strip not updated: no pipeline-status markers in the PR body.')
  expect(ran(calls, 'gh', 'api', '-X', 'PATCH')).toHaveLength(0)

  pr.body = '<!-- pipeline-status -->\nA\n<!-- pipeline-status -->\nB\n<!-- /pipeline-status -->'
  expect(JSON.parse(String((await $.tool.call({ tool: TOOL, action: 'strip', branch })).result))).toEqual({ strip: 'no markers' })
  expect(ran(calls, 'gh', 'api', '-X', 'PATCH')).toHaveLength(0)

  pr.body = '<!-- pipeline-status -->\nold\n<!-- /pipeline-status -->'
  const failed = await $.tool.call({ tool: TOOL, action: 'stage', branch, stage: 'risk', status: 'done', risk: 'low' })
  expect(failed.result).toMatch(/^Stage risk done\. \(no running call was recorded\) Strip not updated: .*403/)
  expect((await stageOf($, branch, 'risk')).status).toBe('done')
  expect((await $.tool.call({ tool: TOOL, action: 'strip', branch })).deny).toMatch(/strip not updated: .*403/)

  await $.tool.call({ tool: TOOL, action: 'start', branch: 'feature/nopr' })
  expect((await $.tool.call({ tool: TOOL, action: 'strip', branch: 'feature/nopr' })).deny).toBe('pr-pipeline: this run has no PR.')
})

test('review-prepare writes the context file and copies the rules from the base, never answering the diff', async ($, on) => {
  const world: PrWorld = {
    view: prView(),
    threads: [prThread('T1', '🔴 **[high] Null check missing**\n\nDetails'), prThread('T2', 'plain remark', { isResolved: true })],
  }
  const { calls } = boot(on, repoRoutes([
    [['gh', 'api', 'repos/o/r/pulls/42'], { stdout: JSON.stringify({ title: 'Fix the thing', body: 'PR body text' }) }],
    [['gh', 'api', 'repos/o/r/pulls/42/reviews?per_page=100'], { stdout: JSON.stringify([{ body: '**AI review** · lgtm' }, { body: 'looks fine' }]) }],
    ...prRoutes(world),
  ]))
  mock.store(on)
  const files: Record<string, string> = {
    '/repo/.pr-pipeline.json': JSON.stringify(PROFILE),
    '/repo/.ai/rules/app.md': '# app rules, edited on the branch',
    [`${DIR}/acceptance.md`]: '- [ ] It works',
    [`${DIR}/spec.md`]: '**Goal:** x\n\n**Stays as it is:** Stored answers are not re-validated.\n\n**Constraints:** none\n\n## Decisions\n- Nine digits only (assumed)\n',
  }
  fakeFs(on, files)
  await $.session.start(START)
  const branch = 'feature/abc-1'
  await $.tool.call({ tool: TOOL, action: 'start', branch, ticket: 'ABC-1', prUrl: PR_URL })

  const answer = JSON.parse(String((await $.tool.call({ tool: TOOL, action: 'review-prepare', branch })).result))
  expect(answer).toEqual({
    context: `${DIR}/review-context.md`,
    base: FORK,
    files: 2,
    rules: ['.ai/rules/index.md', '.ai/rules/app.md', 'CLAUDE.md', 'REVIEW.md', 'app/REVIEW.md'],
    round: 2,
    diffBytes: 'diff --git a/x b/x\n+y\n'.length,
    diffLines: 4,
    missing: ['rule docs/missing.md not at origin/main'],
  })
  expect(files[`${DIR}/rules/.ai/rules/app.md`]).toBe('# app rules')
  expect(files[`${DIR}/rules/.ai/rules/js.md`]).toBeUndefined()
  const context = files[`${DIR}/review-context.md`] ?? ''
  expect(context).toContain(`Base SHA: ${FORK}\n`)
  expect(context).toContain('PR #42: Fix the thing\n\nPR body text')
  expect(context).toContain('## Acceptance criteria\n\n- [ ] It works\n\n## Settled in the spec\n\n' +
    '**Stays as it is:** Stored answers are not re-validated.\n\n**Decisions:**\n- Nine digits only (assumed)\n\n## Changed files')
  expect(context).not.toContain('Constraints')
  expect(context).toContain('- app/Http/Foo.php\n- .ai/rules/app.md\n')
  expect(context).toContain(`- ${DIR}/rules/.ai/rules/app.md · changed in this PR\n`)
  expect(context).toContain(`- ${DIR}/rules/CLAUDE.md\n`)
  expect(context).toContain('## Findings already posted\n\n- app/a.ts:9 · Null check missing · open\n')
  expect(context).not.toContain('plain remark')
  expect(ran(calls, 'git', 'show').map(argv => argv[2])).toContain('origin/main:.ai/rules/app.md')

  const delta = JSON.parse(String((await $.tool.call({ tool: TOOL, action: 'review-prepare', branch, since: 'abc1234' })).result))
  expect(delta.base).toBe('abc1234')
  expect(delta.files).toBe(1)
  const deltaContext = files[`${DIR}/review-context.md`] ?? ''
  expect(deltaContext).toContain('Base SHA: abc1234 (delta review: only the commits after it)')
  expect(deltaContext).toContain('## Changed files\n\n- app/Http/Foo.php\n\n')
  expect(deltaContext).toContain(`- ${DIR}/rules/.ai/rules/app.md · changed in this PR\n`)

  expect((await $.tool.call({ tool: TOOL, action: 'review-prepare', branch, since: 'HEAD~1' })).deny).toMatch(/"since" must be a commit sha/)
})

test('review-prepare reports a diff over the read cap at the cap, with its line count', async ($, on) => {
  const world: PrWorld = { view: prView(), threads: [] }
  boot(on, repoRoutes([
    [['git', 'diff', FORK, 'HEAD'], { stdout: 'partial', isStdoutTruncated: true }],
    ...prRoutes(world),
  ]))
  mock.store(on)
  fakeFs(on, { '/repo/.pr-pipeline.json': JSON.stringify(PROFILE) })
  await $.session.start(START)
  const branch = 'feature/abc-1'
  await $.tool.call({ tool: TOOL, action: 'start', branch, ticket: 'ABC-1', prUrl: PR_URL })

  const answer = JSON.parse(String((await $.tool.call({ tool: TOOL, action: 'review-prepare', branch })).result))
  expect(answer.diffBytes).toBe(4194304)
  expect(answer.diffLines).toBe(4)
  expect(answer.missing).toContain('diff size: over 4 MiB')
})

test('review-post posts one review, retries without a refused comment, links the table and swaps the labels', async ($, on) => {
  const world: PrWorld = { view: prView({ labels: [{ name: 'ai: lgtm' }] }), threads: [] }
  const posts: Array<{ comments: unknown[] }> = []
  const puts: string[] = []
  const reviewUrl = `${PR_URL}#pullrequestreview-77`
  const { calls } = boot(on, repoRoutes([
    [['gh', 'api', '-X', 'POST', 'repos/o/r/pulls/42/reviews'], (_argv, stdin) => {
      const payload = JSON.parse(stdin ?? '{}') as { comments: unknown[] }
      posts.push(payload)
      return payload.comments.length > 1
        ? { exitCode: 1, stderr: 'HTTP 422: Line could not be resolved' }
        : { stdout: JSON.stringify({ id: 77, html_url: reviewUrl }) }
    }],
    [['gh', 'api', 'repos/o/r/pulls/42/files?per_page=100'], { stdout: JSON.stringify([{ filename: 'app/a.ts', patch: '@@ -8,2 +8,3 @@\n ctx\n+new\n+more' }]) }],
    [['gh', 'api', 'repos/o/r/pulls/42/reviews/77/comments?per_page=100'], {
      stdout: JSON.stringify([{ path: 'app/a.ts', line: 9, html_url: `${PR_URL}#discussion_r1` }]),
    }],
    [['gh', 'api', '-X', 'PUT', 'repos/o/r/pulls/42/reviews/77'], (_argv, stdin) => {
      puts.push(String(JSON.parse(stdin ?? '{}').body))
      return { stdout: '{}' }
    }],
    [['gh', 'pr', 'edit'], { stdout: '' }],
    ...prRoutes(world),
  ]))
  mock.store(on)
  const body = [
    '**AI review** · changes requested · 3/5',
    '',
    '| # | Severity | Finding | Where |',
    '| --- | --- | --- | --- |',
    '| 1 | high | Null check missing | `app/a.ts:9` |',
    '| 2 | low | Typo | `app/b.ts:3` |',
  ].join('\n')
  const files: Record<string, string> = { '/repo/.pr-pipeline.json': JSON.stringify(PROFILE) }
  fakeFs(on, files)
  await $.session.start(START)
  const branch = 'feature/abc-1'
  await $.tool.call({ tool: TOOL, action: 'start', branch, ticket: 'ABC-1', prUrl: PR_URL })

  expect((await $.tool.call({ tool: TOOL, action: 'review-post', branch, verdict: 'changes_requested' })).deny)
    .toBe('pr-pipeline: the run has no criteriaDir: call profile or review-prepare first.')
  await $.tool.call({ tool: TOOL, action: 'profile', branch })
  expect((await $.tool.call({ tool: TOOL, action: 'review-post', branch, verdict: 'changes_requested' })).deny).toBe('pr-pipeline: review.json not found')
  expect((await $.tool.call({ tool: TOOL, action: 'review-post', branch, verdict: 'maybe' })).deny).toMatch(/"verdict" must be one of lgtm, changes_requested/)

  files[`${DIR}/review.json`] = JSON.stringify({
    event: 'COMMENT',
    body,
    comments: [{ path: 'app/a.ts', line: 9, side: 'RIGHT', body: 'Null check' }, { path: 'app/b.ts', line: 3, body: 'Typo' }],
  })
  const answer = JSON.parse(String((await $.tool.call({ tool: TOOL, action: 'review-post', branch, verdict: 'changes_requested' })).result))
  expect(answer).toEqual({
    url: reviewUrl,
    event: 'COMMENT',
    comments: 1,
    linked: true,
    refused: ['app/b.ts:3'],
    labels: { added: ['ai: changes'], removed: ['ai: lgtm'] },
  })
  expect(posts.map(post => post.comments.length)).toEqual([2, 1])
  expect(puts).toHaveLength(1)
  expect(puts[0]).toContain(`| 1 | high | [Null check missing](${PR_URL}#discussion_r1) | \`app/a.ts:9\` |`)
  expect(puts[0]).toContain('| 2 | low | Typo | `app/b.ts:3` |')
  expect(ran(calls, 'gh', 'pr', 'edit')).toEqual([['gh', 'pr', 'edit', '42', '--repo', 'o/r', '--add-label', 'ai: changes', '--remove-label', 'ai: lgtm']])
  expect((await stageOf($, branch, 'review')).links).toEqual([{ label: 'AI review', href: reviewUrl }])
})

test('review-post reports a review GitHub refuses outright, and swaps nothing', async ($, on) => {
  const world: PrWorld = { view: prView(), threads: [] }
  const { calls } = boot(on, repoRoutes([
    [['gh', 'api', '-X', 'POST', 'repos/o/r/pulls/42/reviews'], { exitCode: 1, stderr: 'HTTP 422: Unprocessable' }],
    [['gh', 'api', 'repos/o/r/pulls/42/files?per_page=100'], { stdout: JSON.stringify([{ filename: 'app/a.ts', patch: '@@ -1 +1 @@\n-a\n+b' }]) }],
    ...prRoutes(world),
  ]))
  mock.store(on)
  fakeFs(on, {
    '/repo/.pr-pipeline.json': JSON.stringify(PROFILE),
    [`${DIR}/review.json`]: JSON.stringify({ body: 'x', comments: [{ path: 'app/a.ts', line: 1, body: 'fine line' }] }),
  })
  await $.session.start(START)
  const branch = 'feature/abc-1'
  await $.tool.call({ tool: TOOL, action: 'start', branch, ticket: 'ABC-1', prUrl: PR_URL })
  await $.tool.call({ tool: TOOL, action: 'profile', branch })

  expect((await $.tool.call({ tool: TOOL, action: 'review-post', branch, verdict: 'lgtm' })).deny).toMatch(/^pr-pipeline: review not posted: .*422/)
  expect(ran(calls, 'gh', 'api', '-X', 'POST')).toHaveLength(1)
  expect(ran(calls, 'gh', 'pr', 'edit')).toHaveLength(0)
})

type PostCall = { event: string; comments: Array<{ path: string }> }
type PostAnswer = (payload: PostCall) => { exitCode?: number; stdout?: string; stderr?: string }

const postWorld = async ($: Engine, on: Parameters<typeof boot>[0], review: Record<string, unknown>, answer: PostAnswer, routes: Route[] = [], view = prView()) => {
  const world: PrWorld = { view, threads: [] }
  const posts: PostCall[] = []
  const puts: string[] = []
  const { calls } = boot(on, repoRoutes([
    [['gh', 'api', '-X', 'POST', 'repos/o/r/pulls/42/reviews'], (_argv, stdin) => {
      const payload = JSON.parse(stdin ?? '{}') as PostCall
      posts.push(payload)
      return answer(payload)
    }],
    [['gh', 'api', '-X', 'PUT', 'repos/o/r/pulls/42/reviews/77'], (_argv, stdin) => {
      puts.push(String(JSON.parse(stdin ?? '{}').body))
      return { stdout: '{}' }
    }],
    [['gh', 'pr', 'edit'], { stdout: '' }],
    ...routes,
    ...prRoutes(world),
  ]))
  mock.store(on)
  fakeFs(on, { '/repo/.pr-pipeline.json': JSON.stringify(PROFILE), [`${DIR}/review.json`]: JSON.stringify(review) })
  await $.session.start(START)
  const branch = 'feature/abc-1'
  await $.tool.call({ tool: TOOL, action: 'start', branch, ticket: 'ABC-1', prUrl: PR_URL })
  await $.tool.call({ tool: TOOL, action: 'profile', branch })
  return { calls, posts, puts, branch }
}

const POSTED = { stdout: JSON.stringify({ id: 77, html_url: `${PR_URL}#pullrequestreview-77` }) }

test('review-post refuses an event outside COMMENT, APPROVE and REQUEST_CHANGES', async ($, on) => {
  const { calls, branch } = await postWorld($, on, { event: 'MERGE', body: 'x', comments: [] }, () => POSTED)
  expect((await $.tool.call({ tool: TOOL, action: 'review-post', branch, verdict: 'lgtm' })).deny)
    .toBe('pr-pipeline: review.json "event" must be COMMENT, APPROVE or REQUEST_CHANGES.')
  expect(ran(calls, 'gh', 'api', '-X', 'POST')).toHaveLength(0)
})

test('review-post refuses an event that contradicts the verdict', async ($, on) => {
  const { calls, branch } = await postWorld($, on, { event: 'APPROVE', body: 'x', comments: [] }, () => POSTED)
  expect((await $.tool.call({ tool: TOOL, action: 'review-post', branch, verdict: 'changes_requested' })).deny)
    .toBe('pr-pipeline: review.json "event" APPROVE contradicts verdict changes_requested.')
  expect(ran(calls, 'gh', 'api', '-X', 'POST')).toHaveLength(0)
})

test('review-post downgrades an own-PR refusal to COMMENT and keeps every comment', async ($, on) => {
  const comments = [{ path: 'app/a.ts', line: 9, body: 'one' }, { path: 'app/b.ts', line: 3, body: 'two' }]
  const world = await postWorld($, on, { event: 'REQUEST_CHANGES', body: 'x', comments }, payload => payload.event === 'COMMENT'
    ? POSTED
    : { exitCode: 1, stderr: 'gh: Can not request changes on your own pull request (HTTP 422)' })
  const answer = JSON.parse(String((await $.tool.call({ tool: TOOL, action: 'review-post', branch: world.branch, verdict: 'changes_requested' })).result))
  expect(answer).toMatchObject({ event: 'COMMENT', downgraded: true, comments: 2, refused: [] })
  expect(world.posts.map(post => [post.event, post.comments.length])).toEqual([['REQUEST_CHANGES', 2], ['COMMENT', 2]])
  expect(ran(world.calls, 'gh', 'api', 'repos/o/r/pulls/42/files?per_page=100')).toHaveLength(0)
})

test('review-post links two findings on one line to two comments, and keeps $& in a title', async ($, on) => {
  const body = [
    '| # | Severity | Finding | Where |',
    '| --- | --- | --- | --- |',
    '| 1 | high | First $& thing | `app/a.ts:9` |',
    '| 2 | low | Second | `app/a.ts:9` |',
  ].join('\n')
  const world = await postWorld($, on, { body, comments: [{ path: 'app/a.ts', line: 9, body: 'a' }, { path: 'app/a.ts', line: 9, body: 'b' }] }, () => POSTED, [
    [['gh', 'api', 'repos/o/r/pulls/42/reviews/77/comments?per_page=100'], {
      stdout: JSON.stringify([{ path: 'app/a.ts', line: 9, html_url: `${PR_URL}#discussion_r1` }, { path: 'app/a.ts', line: 9, html_url: `${PR_URL}#discussion_r2` }]),
    }],
  ])
  const answer = JSON.parse(String((await $.tool.call({ tool: TOOL, action: 'review-post', branch: world.branch, verdict: 'changes_requested' })).result))
  expect(answer).toMatchObject({ event: 'COMMENT', linked: true })
  expect(answer.downgraded).toBeUndefined()
  expect(world.puts[0]).toContain(`| 1 | high | [First $& thing](${PR_URL}#discussion_r1) | \`app/a.ts:9\` |`)
  expect(world.puts[0]).toContain(`| 2 | low | [Second](${PR_URL}#discussion_r2) | \`app/a.ts:9\` |`)
})

test('review-post keeps a comment on a file GitHub shows without a patch when it drops a refused one', async ($, on) => {
  const comments = [{ path: 'app/a.ts', line: 50, body: 'off the diff' }, { path: 'big/data.bin', line: 1, body: 'binary' }]
  const world = await postWorld($, on, { body: 'x', comments }, payload => (payload.comments.length > 1 ? { exitCode: 1, stderr: 'HTTP 422: Line could not be resolved' } : POSTED), [
    [['gh', 'api', 'repos/o/r/pulls/42/files?per_page=100'], {
      stdout: JSON.stringify([{ filename: 'app/a.ts', patch: '@@ -1 +1 @@\n-a\n+b' }, { filename: 'big/data.bin' }]),
    }],
  ])
  const answer = JSON.parse(String((await $.tool.call({ tool: TOOL, action: 'review-post', branch: world.branch, verdict: 'lgtm' })).result))
  expect(answer).toMatchObject({ comments: 1, refused: ['app/a.ts:50'] })
  expect(world.posts[1]?.comments.map(comment => comment.path)).toEqual(['big/data.bin'])
})

test('review-post keeps a review that landed despite a failed POST instead of posting it twice', async ($, on) => {
  const head = 'a'.repeat(40)
  const world = await postWorld($, on, { body: 'x', comments: [{ path: 'app/a.ts', line: 9, body: 'a' }] }, () => ({ exitCode: 1, stderr: 'gh timed out after 30 s' }), [
    [['gh', 'api', 'repos/o/r/pulls/42/reviews?per_page=100'], {
      stdout: JSON.stringify([
        { id: 70, body: 'x', commit_id: 'c'.repeat(40), html_url: `${PR_URL}#pullrequestreview-70` },
        { id: 77, body: 'x', commit_id: head, html_url: `${PR_URL}#pullrequestreview-77` },
        { id: 71, body: 'x', commit_id: 'd'.repeat(40), html_url: `${PR_URL}#pullrequestreview-71` },
      ]),
    }],
    [['gh', 'api', 'repos/o/r/pulls/42/reviews/77/comments?per_page=100'], { stdout: '[]' }],
  ], prView({ headRefOid: head }))
  const answer = JSON.parse(String((await $.tool.call({ tool: TOOL, action: 'review-post', branch: world.branch, verdict: 'lgtm' })).result))
  expect(answer).toMatchObject({ url: `${PR_URL}#pullrequestreview-77`, comments: 1, refused: [] })
  expect(world.posts).toHaveLength(1)
  expect(ran(world.calls, 'gh', 'api', 'repos/o/r/pulls/42/files?per_page=100')).toHaveLength(0)
})

test('review-post links a comment GitHub lists without its line, and removes only a label the PR has', async ($, on) => {
  const comment = '🟡 **[low] Old answers still submit**\n\nDetails'
  const body = ['| | Finding | Where | Confidence |', '| --- | --- | --- | --- |', '| 🟡 low | Old answers still submit | `app/a.ts:9` | 75% |'].join('\n')
  const world = await postWorld($, on, { body, comments: [{ path: 'app/a.ts', line: 9, side: 'RIGHT', body: comment }] }, () => POSTED, [
    [['gh', 'api', 'repos/o/r/pulls/42/reviews/77/comments?per_page=100'], {
      stdout: JSON.stringify([{ path: 'app/a.ts', position: 3, original_position: 3, body: comment, html_url: `${PR_URL}#discussion_r5` }]),
    }],
  ])
  const answer = JSON.parse(String((await $.tool.call({ tool: TOOL, action: 'review-post', branch: world.branch, verdict: 'lgtm' })).result))
  expect(answer).toMatchObject({ linked: true, labels: { added: ['ai: lgtm'], removed: [] } })
  expect(world.puts[0]).toContain(`| 🟡 low | [Old answers still submit](${PR_URL}#discussion_r5) | \`app/a.ts:9\` | 75% |`)
  expect(ran(world.calls, 'gh', 'pr', 'edit')).toEqual([['gh', 'pr', 'edit', '42', '--repo', 'o/r', '--add-label', 'ai: lgtm']])
})
