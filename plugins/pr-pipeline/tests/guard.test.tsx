import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { pushDirs, pushes } from '../hooks/push'
import { boot, fakeBash, fakeFs, isPrLookup, ledgerOf, ran, START, TOOL } from './kit'
import type { Route } from './kit'

const FORK = 'f'.repeat(40)
const REPO_VIEW = { nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' }, squashMergeAllowed: true }

/** `changed` is read at call time, so a test can change the branch between pushes. */
const baseRoutes = (changed: readonly string[]): Route[] => [
  [['gh', 'repo', 'view'], { stdout: JSON.stringify(REPO_VIEW) }],
  [['git', 'fetch', '--quiet', 'origin', 'main'], {}],
  [['git', 'rev-parse', '--verify', '--quiet', 'origin/main'], { stdout: 'b'.repeat(40) }],
  [['git', 'merge-base', 'origin/main', 'HEAD'], { stdout: `${FORK}\n` }],
  [['git', 'diff', '--name-only', '--no-renames', FORK], () => ({ stdout: changed.join('\n') })],
  [['git', 'ls-files', '--others', '--exclude-standard'], {}],
]

const flagsOf = async ($: Engine): Promise<string[]> =>
  JSON.parse(String((await $.tool.call({ tool: TOOL, action: 'status', detail: 'full' })).result)).stages.flatMap((stage: { flags: string[] }) => stage.flags)

test('a push that adds a guarded file to a run is refused until guard-allow names it', async ($, on) => {
  const changed = ['app/Order.php']
  boot(on, baseRoutes(changed))
  mock.store(on)
  fakeFs(on, {})
  const pushed = fakeBash(on)
  await $.session.start(START)
  await $.tool.call({ tool: TOOL, action: 'start', ticket: 'ABC-1' })
  await $.tool.call({ tool: TOOL, action: 'profile' })

  changed.push('CLAUDE.md')
  const refused = await $.tool.call({ tool: 'Bash', command: 'git push' })
  expect(refused.deny).toBe('pr-pipeline: push refused: feature/current changes guarded files the run did not start with: CLAUDE.md. ' +
    'To push, take the change out of the branch, or, when the ticket asks for it, call the pipeline tool with { action: "guard-allow", paths, reason }.')
  expect(pushed).toEqual([])

  expect((await $.tool.call({ tool: TOOL, action: 'guard-allow', paths: ['CLAUDE.md'] })).deny).toBe('pr-pipeline: "guard-allow" needs a "reason".')
  const allowed = await $.tool.call({ tool: TOOL, action: 'guard-allow', paths: ['CLAUDE.md'], reason: 'the ticket updates the agent rules' })
  expect(JSON.parse(String(allowed.result))).toEqual({ allowed: ['CLAUDE.md'] })
  expect(await flagsOf($)).toEqual(['Guarded change allowed: CLAUDE.md — the ticket updates the agent rules'])

  expect((await $.tool.call({ tool: 'Bash', command: 'cd /repo && git push origin HEAD' })).deny).toBeUndefined()
  expect(pushed).toEqual(['cd /repo && git push origin HEAD'])
})

test('a run whose proof is done still guards pushes until it is closed', async ($, on) => {
  const changed = ['app/Order.php']
  boot(on, baseRoutes(changed))
  mock.store(on)
  fakeFs(on, {})
  const pushed = fakeBash(on)
  await $.session.start(START)
  await $.tool.call({ tool: TOOL, action: 'start', ticket: 'ABC-1' })
  await $.tool.call({ tool: TOOL, action: 'profile' })
  expect((await $.tool.call({ tool: TOOL, action: 'batch', calls: [
    ...['enhance', 'implement', 'pr', 'review', 'address', 'verify', 'acceptance', 'risk'].map(stage => ({ action: 'stage', stage, status: 'skipped' })),
    { action: 'stage', stage: 'proof', status: 'done' },
  ] })).result).toMatch(/"ran":9/)

  changed.push('CLAUDE.md')
  expect((await $.tool.call({ tool: 'Bash', command: 'git push' })).deny).toMatch(/^pr-pipeline: push refused: .*CLAUDE\.md/)
  await $.tool.call({ tool: TOOL, action: 'close' })
  expect((await $.tool.call({ tool: 'Bash', command: 'git push' })).deny).toBeUndefined()
  expect(pushed).toEqual(['git push'])
})

test('a push with no run is untouched, and a run whose guard is unknown pushes only after guard-allow "*"', async ($, on) => {
  const { calls } = boot(on)
  mock.store(on)
  fakeFs(on, {})
  const pushed = fakeBash(on)
  await $.session.start(START)

  expect((await $.tool.call({ tool: 'Bash', command: 'git push' })).deny).toBeUndefined()
  expect([...ran(calls, 'git', 'fetch'), ...ran(calls, 'gh').filter(argv => !isPrLookup(argv))]).toEqual([])

  await $.tool.call({ tool: TOOL, action: 'start', ticket: 'ABC-2' })
  expect((await $.tool.call({ tool: 'Bash', command: 'git -C /repo push' })).deny).toMatch(/^pr-pipeline: push refused: the guarded files of feature\/current cannot be read \(the base branch is unknown\)/)
  expect(pushed).toEqual(['git push'])

  await $.tool.call({ tool: TOOL, action: 'guard-allow', paths: ['*'], reason: 'offline' })
  expect((await $.tool.call({ tool: 'Bash', command: 'git -C /repo push' })).deny).toBeUndefined()
  expect(pushed).toEqual(['git push', 'git -C /repo push'])
  expect((await flagsOf($)).filter(flag => flag.startsWith('Guarded paths not checked: '))).toEqual(['Guarded paths not checked: the base branch is unknown'])
})

test('a push guard that throws lets the push run', async ($, on) => {
  const failing = { isOn: false }
  boot(on, [], { cwdDeny: () => (failing.isOn ? 'cwd unreadable' : null) })
  mock.store(on)
  fakeFs(on, {})
  const pushed = fakeBash(on)
  await $.session.start(START)
  await $.tool.call({ tool: TOOL, action: 'start', ticket: 'ABC-3' })

  failing.isOn = true
  expect((await $.tool.call({ tool: 'Bash', command: 'git push' })).deny).toBeUndefined()
  expect(pushed).toEqual(['git push'])
})

test('ci-fix counts fix pushes per check and refuses the fourth, flagging the cap once', async ($, on) => {
  boot(on)
  mock.store(on)
  await $.session.start(START)
  await $.tool.call({ tool: TOOL, action: 'start', ticket: 'ABC-4' })

  const answers = []
  for (const check of [' Lint  Check', 'lint check', 'LINT CHECK']) answers.push(JSON.parse(String((await $.tool.call({ tool: TOOL, action: 'ci-fix', check })).result)))
  expect(answers).toEqual([1, 2, 3].map(pushes => ({ check: 'lint check', pushes, left: 3 - pushes })))

  for (const check of ['lint check', ' Lint  Check ']) {
    expect((await $.tool.call({ tool: TOOL, action: 'ci-fix', check })).deny).toBe('pr-pipeline: lint check already had three fix pushes: stop; the flag is recorded.')
  }
  expect(await flagsOf($)).toEqual(['CI fix cap reached: lint check had three fix pushes'])
  expect(JSON.parse(String((await $.tool.call({ tool: TOOL, action: 'ci-fix', check: 'tests' })).result))).toEqual({ check: 'tests', pushes: 1, left: 2 })
  expect((await $.tool.call({ tool: TOOL, action: 'ci-fix' })).deny).toBe('pr-pipeline: "ci-fix" needs "check", the failing check\'s name.')
})

const PUSH_DIRS: Array<[command: string, cwd: string, dirs: Array<string | null>]> = [
  ['git push', '/repo', ['/repo']],
  ['git -C ../wt push origin HEAD', '/repo/sub', ['/repo/wt']],
  ['git -C /a -C b push', '/repo', ['/a/b']],
  ['git -C "/my wt" push', '/repo', ['/my wt']],
  ['cd /wt && git -c push.default=current --no-pager push', '/repo', ['/wt']],
  ['cd "/my wt"; git push', '/repo', ['/my wt']],
  ['cd ~/wt && git push', '/repo', ['/home/dev/wt']],
  ['cd && git push', '/repo', ['/home/dev']],
  ['cd - && git push', '/repo', [null]],
  ['cd "$WT" && git push', '/repo', [null]],
  ['git status; git push --force-with-lease', '/repo', ['/repo']],
  ['git fetch || git push', '/repo', ['/repo']],
  ['git log | head\ngit push', '/repo', ['/repo']],
  ['echo git push && git log', '/repo', []],
  ['git commit -m "x; git push y"', '/repo', []],
  ["git commit -m 'a && git push'", '/repo', []],
  ['git commit -F - <<EOF\nfix\ngit push\nEOF\ngit log', '/repo', []],
  ["git commit -m \"$(cat <<'EOF'\nit's done\ngit push\nEOF\n)\" && git push", '/repo', ['/repo']],
  ['git push --dry-run', '/repo', []],
  ['git push -n origin', '/repo', []],
  ['git push -- -n', '/repo', ['/repo']],
  ['(cd /wt && git push) && git push', '/repo', ['/wt', '/repo']],
  ['{ git push; }', '/repo', ['/repo']],
  ['FOO=1 GIT_SSH_COMMAND="ssh -i k" git push', '/repo', ['/repo']],
  ['command git push', '/repo', ['/repo']],
  ['time nohup git push', '/repo', ['/repo']],
  ['sudo -u dev env -u X git push', '/repo', ['/repo']],
  ['timeout 30 git push', '/repo', ['/repo']],
  ['timeout -s KILL 5m git push', '/repo', ['/repo']],
  ['/usr/bin/git push 2>&1 | tail', '/repo', ['/repo']],
  ['git push # git push', '/repo', ['/repo']],
  ['git push && cd /wt && git push', '/repo', ['/repo', '/wt']],
  ['git commit -m "unterminated && git push', '/repo', ['/repo']],
]

test('the push parser finds every push in a command and the checkout each runs in', () => {
  for (const [command, cwd, dirs] of PUSH_DIRS) expect([command, pushDirs(command, cwd, '/home/dev')]).toEqual([command, dirs])
})

const CHAINED: Array<[command: string, chained: boolean[]]> = [
  ['git add x && git commit -m y && git push', [true]],
  ['git commit -m "x"; git push', [true]],
  ['git commit -m x\ngit push', [true]],
  ['echo x | git push', [true]],
  ['./release.sh && git push', [true]],
  ['(git commit -m x) || git push', [true]],
  ['git commit -m "unterminated && git push', [true]],
  ['git push', [false]],
  ['cd /wt && git push', [false]],
  ['(cd /wt && git push)', [false]],
  ['pushd /wt; git push', [false]],
  ['FOO=1 git push', [false]],
  ['FOO=1; git push', [false]],
  ['git push 2>&1 | tail -3', [false]],
  ['git push && gh pr view', [false]],
  ['git push && git push', [false, true]],
  ['git -C /wt push', [false]],
  ['git commit -m x && git push --dry-run', []],
]

test('each push says whether another command runs before it in the line', () => {
  for (const [command, chained] of CHAINED) expect([command, pushes(command, '/repo', '/home/dev').map(push => push.chained)]).toEqual([command, chained])
})

const CHAINED_REFUSAL = 'pr-pipeline: run "git push" in its own Bash call: the guard reads the branch before the command runs, so what the earlier commands in this line commit is not checked.'

test('a push chained after another command from a live run\'s checkout is refused before it runs and ledgers nothing', async ($, on) => {
  boot(on, baseRoutes(['app/Order.php']))
  mock.store(on)
  const files: Record<string, string> = {}
  fakeFs(on, files)
  const pushed = fakeBash(on)
  await $.session.start(START)
  await $.tool.call({ tool: TOOL, action: 'start', ticket: 'ABC-1' })
  await $.tool.call({ tool: TOOL, action: 'profile' })

  expect((await $.tool.call({ tool: 'Bash', command: 'git add x && git commit -m y && git push' })).deny).toBe(CHAINED_REFUSAL)
  expect((await $.tool.call({ tool: 'Bash', command: 'git commit -m y; git -C /repo push' })).deny).toBe(CHAINED_REFUSAL)
  expect(pushed).toEqual([])
  expect(ledgerOf(files, '/home/dev/.claude/pipeline/o-r/ABC-1').filter(line => line.event === 'push')).toEqual([])
  expect((await $.tool.call({ tool: 'Bash', command: 'cd /repo && git push 2>&1 | tail -3' })).deny).toBeUndefined()
  expect(pushed).toEqual(['cd /repo && git push 2>&1 | tail -3'])
})

test('a chained push from a checkout with no live run is let through', async ($, on) => {
  boot(on)
  mock.store(on)
  fakeFs(on, {})
  const pushed = fakeBash(on)
  await $.session.start(START)
  expect((await $.tool.call({ tool: 'Bash', command: 'git commit -m y && git push' })).deny).toBeUndefined()
  expect(pushed).toEqual(['git commit -m y && git push'])
})

test('guardedAtStart is taken only by a profile call while implement is pending, so a later first call counts every guarded path as new', async ($, on) => {
  const changed = ['CLAUDE.md']
  boot(on, baseRoutes(changed))
  mock.store(on)
  fakeFs(on, {})
  const pushed = fakeBash(on)
  await $.session.start(START)
  await $.tool.call({ tool: TOOL, action: 'start', ticket: 'ABC-5' })
  await $.tool.call({ tool: TOOL, action: 'stage', stage: 'implement', status: 'running' })

  expect((await $.tool.call({ tool: 'Bash', command: 'git push' })).deny).toMatch(/guarded files the run did not start with: CLAUDE\.md\./)
  await $.tool.call({ tool: TOOL, action: 'profile' })
  expect((await $.tool.call({ tool: 'Bash', command: 'git push' })).deny).toMatch(/guarded files the run did not start with: CLAUDE\.md\./)
  expect(pushed).toEqual([])
})

test('a push whose checkout is unknown or detached is guarded as the session run, and each push is ledgered', async ($, on) => {
  const changed = ['app/Order.php']
  boot(on, [
    [['git', 'branch', '--show-current'], (_argv, _stdin, cwd) => ({ stdout: cwd === '/detached' ? '' : 'feature/current\n' })],
    ...baseRoutes(changed),
  ])
  mock.store(on)
  const files: Record<string, string> = {}
  fakeFs(on, files)
  const pushed = fakeBash(on)
  await $.session.start(START)
  await $.tool.call({ tool: TOOL, action: 'start', ticket: 'ABC-6' })
  await $.tool.call({ tool: TOOL, action: 'profile' })

  changed.push('CLAUDE.md')
  expect((await $.tool.call({ tool: 'Bash', command: 'git -C /detached push' })).deny).toMatch(/feature\/current changes guarded files .*CLAUDE\.md/)
  expect((await $.tool.call({ tool: 'Bash', command: 'cd "$WT" && git push' })).deny).toMatch(/feature\/current changes guarded files .*CLAUDE\.md/)
  expect(pushed).toEqual([])

  changed.pop()
  await $.tool.call({ tool: 'Bash', command: 'git push' })
  await $.tool.call({ tool: 'Bash', command: 'git -C /repo push origin HEAD:other' })
  expect(ledgerOf(files, '/home/dev/.claude/pipeline/o-r/ABC-6').filter(entry => entry.event === 'push').map(({ dir }) => dir)).toEqual(['/repo', '/repo'])
})
