import { mock } from 'claude-code/testing'
import type { MockClock } from 'claude-code/testing'
import type { On } from 'claude-code'

export type Answer = { exitCode?: number; stdout?: string; stderr?: string; isStdoutTruncated?: boolean } | { reject: string }
export type Route = readonly [prefix: readonly string[], answer: Answer | ((argv: readonly string[], stdin?: string, cwd?: string) => Answer)]

export const TOOL = 'mcp__pr-pipeline__pipeline'
export const START = { cwd: '/repo', surface: 'desktop', isInteractive: true } as const
export const PANE = {
  plugin: 'pr-pipeline',
  component: 'Pane',
  requestId: 'pr-pipeline',
  props: { title: 'PR pipeline', isFocused: false, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 24 }, view: {} },
} as const

export const REPO_ROUTES: readonly Route[] = [
  [['git', 'remote', 'get-url', 'origin'], { stdout: 'git@github.com:o/r.git\n' }],
  [['git', 'branch', '--show-current'], { stdout: 'feature/current\n' }],
  [['which', 'gh'], { stdout: '/opt/homebrew/bin/gh\n' }],
  [['which'], { exitCode: 1 }],
  [['mkdir', '-p'], {}],
]

/** Answers `$.process.run` from the first route whose argv prefix matches; unmatched commands exit 1. */
export function fakeProcess(on: On, table: readonly Route[]): string[][] {
  const calls: string[][] = []
  on('process.run', (_$, e) => {
    const argv = [...e.argv]
    calls.push(argv)
    const route = table.find(([prefix]) => prefix.every((part, at) => argv[at] === part))
    const answer: Answer = route === undefined
      ? { exitCode: 1, stderr: `no fake for ${argv.join(' ')}` }
      : typeof route[1] === 'function' ? route[1](argv, e.init?.stdin, e.init?.cwd) : route[1]
    if ('reject' in answer) return { deny: answer.reject }
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false, ...answer } }
  })
  return calls
}

export type Booted = {
  clock: MockClock
  calls: string[][]
  prompts: string[]
  configs: Array<{ key: string; value: unknown }>
  toasts: string[]
  statuses: Array<string | undefined>
  /** Pane ids `$.ui.open` was called with */
  opened: string[]
  /** Pane ids `ui.close` was raised for */
  closed: string[]
  tools: Array<{ name: string; isDeferred?: boolean }>
}

export function boot(on: On, routes: readonly Route[] = [], options: { now?: number; cwd?: string; cwdDeny?: () => string | null; configDeny?: string; configPrefix?: string | null; sessionId?: string } = {}): Booted {
  const clock = mock.clock(on, { now: options.now ?? 1_000_000 })
  mock.env(on, { PATH: '/usr/bin', HOME: '/home/dev' })
  const prompts: string[] = []
  const configs: Array<{ key: string; value: unknown }> = []
  const toasts: string[] = []
  const statuses: Array<string | undefined> = []
  const opened: string[] = []
  const closed: string[] = []
  const tools: Array<{ name: string; isDeferred?: boolean }> = []
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => {
    const refusal = options.cwdDeny?.() ?? null
    return refusal === null ? { value: options.cwd ?? '/repo' } : { deny: refusal }
  })
  on('session.id', () => ({ value: options.sessionId ?? 'session-1' }))
  on('command.register', (_$, e) => ({ value: { command: e.name } }))
  on('tool.register', (_$, e) => {
    tools.push({ name: e.name, isDeferred: e.isDeferred })
    return { value: { tool: `mcp__pr-pipeline__${e.name}` } }
  })
  on('ui.open', (_$, e) => {
    opened.push(e.id)
    return { value: { isPlaced: true as const } }
  })
  on('ui.close', (_$, e) => {
    closed.push(e.id)
    return { value: undefined }
  })
  on('ui.status', (_$, e) => {
    statuses.push(e.text)
    return { value: undefined }
  })
  on('ui.toast', (_$, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('prompt.submit', (_$, e) => {
    prompts.push(e.text)
    return { text: e.text }
  })
  on('config.list', () => {
    const prefix = options.configPrefix === undefined ? 'pr-pipeline' : options.configPrefix
    if (prefix === null) return { value: [] }
    const fields = ['reviewer', 'review_model', 'review_command', 'review_effort', 'tracker', 'merge_method']
    return {
      value: fields.map(field => ({
        key: `${prefix}.${field}`, label: field, kind: 'text' as const, value: '', provider: { plugin: prefix, tier: 'user' as const }, isLocked: false,
      })),
    }
  })
  on('config.set', (_$, e) => {
    if (options.configDeny !== undefined) return { deny: options.configDeny }
    configs.push({ key: e.key, value: e.value })
    return { value: e.value }
  })
  const calls = fakeProcess(on, [...routes, ...REPO_ROUTES])
  return { clock, calls, prompts, configs, toasts, statuses, opened, closed, tools }
}

export const ran = (calls: string[][], ...prefix: string[]): string[][] =>
  calls.filter(argv => prefix.every((part, at) => argv[at] === part))

/** `gh pr view` with no PR named: the lookup of the open PR of the checkout's branch. */
export const isPrLookup = (argv: readonly string[]): boolean =>
  argv[0] === 'gh' && argv[1] === 'pr' && argv[2] === 'view' && (argv[3] === undefined || argv[3].startsWith('-'))

/** `gh pr view` calls that fetch a named PR. */
export const prFetches = (calls: string[][]): string[][] => ran(calls, 'gh', 'pr', 'view').filter(argv => !isPrLookup(argv))

export const PR_URL = 'https://github.com/o/r/pull/42'

export const prView = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  number: 42,
  title: 'Fix the thing',
  url: PR_URL,
  state: 'OPEN',
  isDraft: false,
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  reviewDecision: 'APPROVED',
  headRefName: 'feature/x',
  baseRefName: 'main',
  additions: 10,
  deletions: 3,
  changedFiles: 2,
  labels: [],
  statusCheckRollup: [
    { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://github.com/o/r/actions/runs/111/job/1' },
  ],
  reviews: [{ author: { login: 'ana' }, state: 'APPROVED', submittedAt: '2026-10-02T10:00:00Z' }],
  ...overrides,
})

export const prThread = (id: string, body: string, overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id,
  isResolved: false,
  isOutdated: false,
  path: 'app/a.ts',
  line: 9,
  comments: {
    nodes: [{ id: `C${id}`, author: { login: 'ana' }, body, diffHunk: '@@ -1 +1 @@\n-old\n+new', createdAt: '2026-10-01T10:00:00Z', url: `${PR_URL}#discussion_${id}` }],
  },
  ...overrides,
})

export type PrWorld = { view: Record<string, unknown>; threads: unknown[] }

/** `gh pr view` and the threads query read `world` at call time, so a test can change the PR between fetches. */
export const prRoutes = (world: PrWorld): Route[] => [
  [['gh', 'pr', 'view'], () => ({ stdout: JSON.stringify(world.view) })],
  [['gh', 'api', 'repos/o/r/pulls/42'], () => ({ stdout: JSON.stringify(world.view) })],
  [['gh', 'api', 'graphql'], argv => argv.some(part => part.startsWith('query=mutation'))
    ? { stdout: '{}' }
    : { stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: world.threads } } } } }) }],
]

/** One store shared by every session on the machine: a test writes to it as another session would. */
export function sharedStore(on: On, entries: Record<string, unknown> = {}): Record<string, unknown> {
  const shared: Record<string, unknown> = { ...entries }
  on('store.get', (_$, e) => ({ value: shared[e.key] }))
  on('store.set', (_$, e) => {
    shared[e.key] = JSON.parse(JSON.stringify(e.value))
    return { value: undefined }
  })
  on('store.delete', (_$, e) => {
    delete shared[e.key]
    return { value: undefined }
  })
  on('store.keys', () => ({ value: Object.keys(shared) }))
  return shared
}

/** The runs in a store, by run key. */
export const storedRuns = (shared: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(shared).filter(([key]) => key.startsWith('run:')).map(([key, run]) => [key.slice(4), run]))

/** Answers `$.fs.read`, `exists` and `write` from `files` by absolute path; a write lands in `files`. */
export function fakeFs(on: On, files: Record<string, string>): { writes: Array<{ path: string; text: string }> } {
  const writes: Array<{ path: string; text: string }> = []
  on('fs.read', (_$, e) => (e.path in files ? { value: files[e.path] ?? '' } : { deny: `ENOENT: ${e.path}` }))
  on('fs.exists', (_$, e) => ({ value: e.path in files }))
  on('fs.write', (_$, e) => {
    writes.push({ path: e.path, text: e.text })
    files[e.path] = e.text
    return { value: undefined }
  })
  return { writes }
}

/** Answers every Bash call that gets past the plugin's hook with `answer`, and records the commands. */
export function fakeBash(on: On, answer: (command: string) => Record<string, unknown> = () => ({ result: { stdout: '', stderr: '', interrupted: false } })): string[] {
  const commands: string[] = []
  on('tool.call', { tool: 'Bash' }, (_$, e) => {
    commands.push(e.command)
    return answer(e.command) as never
  })
  return commands
}

/** The parsed lines of the ledger in `dir`, from a `fakeFs` file map. */
export const ledgerOf = (files: Record<string, string>, dir: string): Array<Record<string, unknown>> =>
  (files[`${dir}/ledger.jsonl`] ?? '').split('\n').filter(line => line !== '').map(line => JSON.parse(line) as Record<string, unknown>)
