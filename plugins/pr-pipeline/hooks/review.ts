import type { EngineInterface } from 'claude-code'

import type { PrRef, PrThread, ProfileLabels, RepoProfile, ReviewVerdict } from '../types'
import { gh, git, runCommand } from './github'

const AI_REVIEW = '**AI review'
const AI_FINDING = /^\S+\s+\*\*\[(?:high|medium|low|pre-existing)\b[^\]]*\]\s*(.*?)\*\*/
const GLOB_CHARS = /[*?[]/
const WHERE_CELL = /^`([^`]+):(\d+)`$/
const EVENTS = ['COMMENT', 'APPROVE', 'REQUEST_CHANGES'] as const
const DIFF_CAP_BYTES = 4 * 1024 * 1024
const TRUNCATED = /output over 4 MiB$/

type Options = { host: string; cwd?: string }

const optionsOf = (ref: PrRef, cwd: string | undefined): Options => ({ host: ref.host, ...(cwd !== undefined ? { cwd } : {}) })

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

const str = (value: unknown): string => (typeof value === 'string' ? value : '')

const lines = (text: string): string[] => text.split('\n').map(line => line.trim()).filter(line => line !== '')

const utf8Bytes = (text: string): number => {
  let bytes = 0
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
  }
  return bytes
}

/** `*` within a segment, `**` across them, `?` one character. */
export const globPattern = (glob: string): RegExp => {
  let pattern = ''
  for (let at = 0; at < glob.length; at++) {
    const char = glob[at] ?? ''
    if (char === '*' && glob[at + 1] === '*') {
      const isDir = glob[at + 2] === '/'
      pattern += isDir ? '(?:.*/)?' : '.*'
      at += isDir ? 2 : 1
    } else if (char === '*') pattern += '[^/]*'
    else if (char === '?') pattern += '[^/]'
    else pattern += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${pattern}$`)
}

const unticked = (cell: string): string => cell.trim().replace(/^`|`$/g, '').trim()

/** Rule files an index table (`| globs | rule file |`) maps to the given files. */
export function indexedRules(index: string, files: readonly string[]): string[] {
  const found: string[] = []
  for (const row of index.split('\n')) {
    const cells = row.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim())
    if (cells.length < 2 || cells.every(cell => /^:?-+:?$/.test(cell))) continue
    const globs = (cells[0] ?? '').split(',').map(unticked).filter(glob => glob !== '')
    const targets = (cells[cells.length - 1] ?? '').split(',').map(unticked).filter(target => target !== '')
    if (!globs.some(glob => files.some(file => globPattern(glob).test(file)))) continue
    found.push(...targets)
  }
  return found
}

/** `REVIEW.md` at the root and in every directory above a changed file. */
export const reviewFileCandidates = (files: readonly string[]): string[] => {
  const dirs = new Set<string>([''])
  for (const file of files) {
    const parts = file.split('/').slice(0, -1)
    for (let depth = 1; depth <= parts.length; depth++) dirs.add(parts.slice(0, depth).join('/'))
  }
  return [...dirs].map(dir => (dir === '' ? 'REVIEW.md' : `${dir}/REVIEW.md`))
}

/** Whether a thread's first comment is a finding an AI review posted. */
export const isAiFinding = (body: string): boolean => AI_FINDING.test(body.trim())

const findingTitle = (body: string): string | null => {
  const matched = AI_FINDING.exec(body.trim())
  return matched === null ? null : (matched[1] ?? '').trim()
}

/** `path:line · title · open|resolved` for each thread an AI review opened. */
export const postedFindings = (threads: readonly PrThread[]): string[] =>
  threads.flatMap(thread => {
    const title = findingTitle(thread.comments[0]?.body ?? '')
    if (title === null) return []
    const where = thread.line === null ? thread.path : `${thread.path}:${thread.line}`
    return [`${where} · ${title} · ${thread.isResolved ? 'resolved' : 'open'}`]
  })

type Copier = { copied: string[]; missing: string[] }

async function copyFromBase($: EngineInterface, root: string, baseRef: string, path: string, rulesDir: string): Promise<string | null> {
  const shown = await git($, ['show', `${baseRef}:${path}`], root)
  if (!shown.ok) return null
  const target = `${rulesDir}/${path}`
  await runCommand($, ['mkdir', '-p', target.slice(0, target.lastIndexOf('/'))], {})
  await $.fs.write(target, shown.stdout)
  return shown.stdout
}

async function baseTree($: EngineInterface, root: string, baseRef: string): Promise<string[] | null> {
  const listed = await git($, ['ls-tree', '-r', '--name-only', baseRef], root)
  return listed.ok ? lines(listed.stdout) : null
}

/** Copies the profile's rule files, the index's matches and the REVIEW.md files from the base into `rulesDir`. */
async function copyRules(
  $: EngineInterface,
  context: { root: string; baseRef: string; rulesDir: string; files: readonly string[]; entries: readonly string[] },
): Promise<Copier> {
  const { root, baseRef, rulesDir, files } = context
  const result: Copier = { copied: [], missing: [] }
  const seen = new Set<string>()
  const copy = async (path: string): Promise<string | null> => {
    if (seen.has(path)) return null
    seen.add(path)
    const text = await copyFromBase($, root, baseRef, path, rulesDir)
    if (text !== null) result.copied.push(path)
    return text
  }
  let tree: string[] | null | undefined
  for (const entry of context.entries) {
    if (GLOB_CHARS.test(entry)) {
      tree = tree === undefined ? await baseTree($, root, baseRef) : tree
      if (tree === null) result.missing.push(`rules ${entry}: base tree unreadable`)
      for (const path of (tree ?? []).filter(path => globPattern(entry).test(path))) await copy(path)
      continue
    }
    const text = await copy(entry)
    if (text === null && !result.copied.includes(entry)) {
      result.missing.push(`rule ${entry} not at ${baseRef}`)
      continue
    }
    if (text === null || !entry.endsWith('index.md')) continue
    const dir = entry.includes('/') ? entry.slice(0, entry.lastIndexOf('/') + 1) : ''
    for (const target of indexedRules(text, files)) {
      if ((await copy(target)) === null && dir !== '' && !seen.has(`${dir}${target}`)) await copy(`${dir}${target}`)
    }
  }
  for (const candidate of reviewFileCandidates(files)) await copy(candidate)
  return result
}

export type PrepareInput = {
  branch: string
  root: string
  criteriaDir: string
  profile: RepoProfile
  baseRef: string | undefined
  since: string | undefined
  ref: PrRef
  cwd: string | undefined
  threads: readonly PrThread[]
}

export type Prepared = {
  context: string
  base: string | null
  files: number
  rules: string[]
  round: number
  diffBytes: number | null
  diffLines: number
  missing: string[]
}

/** Added plus removed lines from `git diff --numstat`; binary files count none. */
async function diffLineCount($: EngineInterface, root: string, base: string): Promise<number | string> {
  const stat = await git($, ['diff', '--numstat', base, 'HEAD'], root)
  if (!stat.ok) return stat.error
  return lines(stat.stdout).reduce((total, row) => {
    const [added = '', removed = ''] = row.split('\t')
    return total + (Number(added) || 0) + (Number(removed) || 0)
  }, 0)
}

/** The diff's UTF-8 size; a diff over the read cap reports the cap. */
async function diffSize($: EngineInterface, root: string, base: string): Promise<{ bytes: number | null; missing?: string }> {
  const diff = await git($, ['diff', base, 'HEAD'], root)
  if (diff.ok) return { bytes: utf8Bytes(diff.stdout) }
  if (TRUNCATED.test(diff.error)) return { bytes: DIFF_CAP_BYTES, missing: 'diff size: over 4 MiB' }
  return { bytes: null, missing: `diff size: ${diff.error}` }
}

async function changedFiles($: EngineInterface, root: string, from: string): Promise<string[] | null> {
  const diff = await git($, ['diff', '--name-only', '--no-renames', from, 'HEAD'], root)
  return diff.ok ? lines(diff.stdout) : null
}

export type ListedReview = { id: string; body: string; commitId: string; url: string }

/** The reviews on the PR, oldest first; null when they cannot be listed. */
export async function listReviews($: EngineInterface, ref: PrRef, cwd: string | undefined): Promise<ListedReview[] | null> {
  const reviews = await gh($, ['api', `repos/${ref.slug}/pulls/${ref.number}/reviews?per_page=100`], optionsOf(ref, cwd))
  if (!reviews.ok) return null
  return asArray(parseJson(reviews.stdout)).map(asRecord)
    .map(review => ({ id: String(review.id ?? ''), body: str(review.body), commitId: str(review.commit_id), url: str(review.html_url) }))
}

export const isAiReviewBody = (body: string): boolean => body.startsWith(AI_REVIEW)

export const aiReviewCount = (reviews: readonly ListedReview[]): number => reviews.filter(review => isAiReviewBody(review.body)).length

/** The last review the pipeline already posted for this head (an AI review, or this body); body equality only when the head is unknown. */
export const postedForHead = (reviews: readonly ListedReview[], body: string, headSha: string | undefined): ListedReview | null =>
  reviews.filter(review => headSha === undefined
    ? review.body === body
    : review.commitId === headSha && (review.body === body || isAiReviewBody(review.body))).at(-1) ?? null

/** The round the next AI review would be: one more than the AI reviews on the PR; null when the reviews cannot be listed. */
export async function reviewRound($: EngineInterface, ref: PrRef, cwd: string | undefined): Promise<number | null> {
  const reviews = await listReviews($, ref, cwd)
  return reviews === null ? null : aiReviewCount(reviews) + 1
}

async function prFacts($: EngineInterface, ref: PrRef, options: Options): Promise<{ title: string; body: string; round: number } | null> {
  const [pr, round] = await Promise.all([gh($, ['api', `repos/${ref.slug}/pulls/${ref.number}`], options), reviewRound($, ref, options.cwd)])
  if (!pr.ok) return null
  const record = asRecord(parseJson(pr.stdout))
  return { title: str(record.title), body: str(record.body), round: round ?? 1 }
}

const SPEC_SECTIONS = ['goal', 'today', 'expected', 'design', 'acceptance criteria', 'where', 'stays as it is', 'constraints', 'verify', 'decisions']
const SETTLED_SECTIONS = ['Stays as it is', 'Decisions']

/** The spec's "Stays as it is" and "Decisions" entries under their bold labels; empty when it has neither. */
export function settledInSpec(spec: string): string {
  const kept: string[] = []
  let isKept = false
  for (const line of spec.split('\n')) {
    const heading = /^#{1,6}\s+(.*)$/.exec(line.trim())
    const bold = /^\*\*([^*]+?)\*\*:?\s*(.*)$/.exec(line.trim())
    const boldName = bold?.[1]?.replace(/:$/, '').trim() ?? ''
    const name = heading !== null
      ? (heading[1] ?? '').replace(/[*:#]/g, '').trim()
      : SPEC_SECTIONS.includes(boldName.toLowerCase()) ? boldName : null
    if (name === null) {
      if (isKept) kept.push(line)
      continue
    }
    const settled = SETTLED_SECTIONS.find(section => section.toLowerCase() === name.toLowerCase())
    isKept = settled !== undefined
    if (settled !== undefined) kept.push('', `**${settled}:** ${heading === null ? bold?.[2] ?? '' : ''}`.trimEnd())
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

const contextText = (parts: {
  branch: string
  base: string | null
  since: string | undefined
  ref: PrRef
  title: string
  body: string
  criteria: string | null
  criteriaPath: string
  settled: string
  files: readonly string[]
  rules: readonly string[]
  rulesDir: string
  prChanged: ReadonlySet<string>
  findings: readonly string[]
}): string => [
  '## Pull request',
  '',
  `Branch: ${parts.branch}`,
  `Base SHA: ${parts.base ?? 'unknown'}${parts.since !== undefined ? ' (delta review: only the commits after it)' : ''}`,
  `PR #${parts.ref.number}: ${parts.title}`,
  '',
  parts.body.trim() === '' ? '(empty body)' : parts.body.trim(),
  '',
  '## Acceptance criteria',
  '',
  parts.criteria?.trim() || `None in ${parts.criteriaPath}.`,
  '',
  ...(parts.settled !== '' ? ['## Settled in the spec', '', parts.settled, ''] : []),
  '## Changed files',
  '',
  ...(parts.files.length > 0 ? parts.files.map(file => `- ${file}`) : ['(none found)']),
  '',
  '## Rule files (as they are at the base)',
  '',
  ...(parts.rules.length > 0
    ? parts.rules.map(path => `- ${parts.rulesDir}/${path}${parts.prChanged.has(path) ? ' · changed in this PR' : ''}`)
    : ['(none)']),
  ...(parts.findings.length > 0 ? ['', '## Findings already posted', '', ...parts.findings.map(line => `- ${line}`)] : []),
  '',
].join('\n')

/** Gathers the review's inputs and writes `<criteriaDir>/review-context.md`, the prompt file's sections 2–6. */
export async function prepareReview($: EngineInterface, input: PrepareInput): Promise<Prepared> {
  const { root, criteriaDir, baseRef, since, ref } = input
  const options = optionsOf(ref, input.cwd)
  const missing: string[] = []
  const mergeBaseRun = baseRef === undefined ? null : await git($, ['merge-base', baseRef, 'HEAD'], root)
  const mergeBase = mergeBaseRun?.ok === true ? mergeBaseRun.stdout.trim() : null
  if (baseRef === undefined) missing.push('baseRef: base branch unknown')
  if (baseRef !== undefined && mergeBase === null) missing.push(`merge-base with ${baseRef}`)
  const base = since ?? mergeBase
  const [facts, prFiles, files, criteria, spec] = await Promise.all([
    prFacts($, ref, options),
    mergeBase === null ? Promise.resolve(null) : changedFiles($, root, mergeBase),
    base === null ? Promise.resolve(null) : changedFiles($, root, base),
    $.fs.read(`${criteriaDir}/acceptance.md`).catch(() => null),
    $.fs.read(`${criteriaDir}/spec.md`).catch(() => null),
  ])
  if (facts === null) missing.push('PR title and body')
  if (files === null) missing.push('changed files')
  if (criteria === null) missing.push('acceptance.md')
  const size = base === null ? { bytes: null } : await diffSize($, root, base)
  if (size.missing !== undefined) missing.push(size.missing)
  const diffLines = base === null ? 0 : await diffLineCount($, root, base)
  if (typeof diffLines === 'string') missing.push(`diff lines: ${diffLines}`)
  const rulesDir = `${criteriaDir}/rules`
  const entries = [...input.profile.rules, ...(input.profile.threatModel !== null ? [input.profile.threatModel] : [])]
  const copied = baseRef === undefined ? { copied: [], missing: [] } : await copyRules($, { root, baseRef, rulesDir, files: files ?? [], entries })
  missing.push(...copied.missing)
  const context = `${criteriaDir}/review-context.md`
  await $.fs.write(context, contextText({
    branch: input.branch,
    base,
    since,
    ref,
    title: facts?.title ?? '',
    body: facts?.body ?? '',
    criteria,
    criteriaPath: `${criteriaDir}/acceptance.md`,
    settled: spec === null ? '' : settledInSpec(spec),
    files: files ?? [],
    rules: copied.copied,
    rulesDir,
    prChanged: new Set([...(prFiles ?? []), ...(files ?? [])]),
    findings: postedFindings(input.threads),
  }))
  return {
    context,
    base,
    files: files?.length ?? 0,
    rules: copied.copied,
    round: facts?.round ?? 1,
    diffBytes: size.bytes,
    diffLines: typeof diffLines === 'number' ? diffLines : 0,
    missing,
  }
}

type ReviewComment = { path: string; line: number; side?: string; body: string } & Record<string, unknown>

export type ReviewEvent = (typeof EVENTS)[number]

export type ReviewFile = { event: ReviewEvent; body: string; comments: ReviewComment[] } & Record<string, unknown>

/** review.json, or why it cannot be posted. */
export function parseReviewFile(text: string | null): ReviewFile | string {
  if (text === null) return 'review.json not found'
  const record = asRecord(parseJson(text))
  if (typeof record.body !== 'string') return 'review.json needs a "body" string'
  const comments = asArray(record.comments)
  const isValid = comments.every(item => {
    const comment = asRecord(item)
    return typeof comment.path === 'string' && typeof comment.line === 'number' && typeof comment.body === 'string'
  })
  if (!isValid) return 'review.json "comments" need path, line and body'
  const event = record.event === undefined || record.event === '' ? 'COMMENT' : record.event
  if (!EVENTS.some(known => known === event)) return 'review.json "event" must be COMMENT, APPROVE or REQUEST_CHANGES.'
  return { ...record, event: event as ReviewEvent, body: record.body, comments: comments as ReviewComment[] }
}

/** Why review.json's event contradicts the verdict, or null. */
export function eventConflict(event: ReviewEvent, verdict: ReviewVerdict): string | null {
  const isConflict = (event === 'APPROVE' && verdict === 'changes_requested') || (event === 'REQUEST_CHANGES' && verdict === 'lgtm')
  return isConflict ? `review.json "event" ${event} contradicts verdict ${verdict}.` : null
}

/** Lines a review comment may land on, per path and side, from the PR's patches. */
export function commentableLines(patch: string): { LEFT: Set<number>; RIGHT: Set<number> } {
  const sides = { LEFT: new Set<number>(), RIGHT: new Set<number>() }
  let left = 0
  let right = 0
  for (const line of patch.split('\n')) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (hunk !== null) {
      left = Number(hunk[1])
      right = Number(hunk[2])
      continue
    }
    if (line.startsWith('\\')) continue
    if (line.startsWith('-')) sides.LEFT.add(left++)
    else if (line.startsWith('+')) sides.RIGHT.add(right++)
    else {
      sides.LEFT.add(left++)
      sides.RIGHT.add(right++)
    }
  }
  return sides
}

async function refusedComments($: EngineInterface, ref: PrRef, options: Options, comments: readonly ReviewComment[]): Promise<ReviewComment[]> {
  const listed = await gh($, ['api', `repos/${ref.slug}/pulls/${ref.number}/files?per_page=100`], options)
  if (!listed.ok) return []
  const files = asArray(parseJson(listed.stdout)).map(asRecord)
  const patches = new Map(files.map(file => [str(file.filename), typeof file.patch === 'string' ? commentableLines(file.patch) : null]))
  const isPartial = files.length >= 100
  return comments.filter(comment => {
    const sides = patches.get(comment.path)
    if (sides === undefined) return !isPartial
    if (sides === null) return false
    return !sides[comment.side === 'LEFT' ? 'LEFT' : 'RIGHT'].has(comment.line)
  })
}

/** The findings table with each title cell linked to its line comment. */
export function linkedTable(body: string, links: ReadonlyArray<{ path: string; line: number; url: string }>): string {
  const unused = [...links]
  return body.split('\n').map(row => {
    if (!row.trim().startsWith('|')) return row
    const cells = row.split('|')
    const whereAt = cells.findIndex(cell => WHERE_CELL.test(cell.trim()))
    if (whereAt < 2) return row
    const [, path, line] = WHERE_CELL.exec((cells[whereAt] ?? '').trim()) ?? []
    const title = (cells[whereAt - 1] ?? '').trim()
    if (title === '' || /^\[.*\]\(.*\)$/.test(title)) return row
    const linkAt = unused.findIndex(known => known.path === path && known.line === Number(line))
    if (linkAt < 0) return row
    const [link] = unused.splice(linkAt, 1)
    cells[whereAt - 1] = (cells[whereAt - 1] ?? '').replace(title, () => `[${title}](${link?.url ?? ''})`)
    return cells.join('|')
  }).join('\n')
}

export type Posted = { url: string; event: ReviewEvent; comments: number; linked: boolean; refused: string[]; downgraded?: true; reused?: true }

/** A review's comments list carries no `line`, so each returned comment takes the line of the posted one with its path and body. */
async function linkFindings(
  $: EngineInterface, ref: PrRef, options: Options, reviewId: string, body: string, posted: readonly ReviewComment[],
): Promise<boolean> {
  const listed = await gh($, ['api', `repos/${ref.slug}/pulls/${ref.number}/reviews/${reviewId}/comments?per_page=100`], options)
  if (!listed.ok) return false
  const unmatched = [...posted]
  const postedLine = (comment: Record<string, unknown>): number => {
    const at = unmatched.findIndex(sent => sent.path === str(comment.path) && sent.body.trim() === str(comment.body).trim())
    return at < 0 ? 0 : unmatched.splice(at, 1)[0]?.line ?? 0
  }
  const links = asArray(parseJson(listed.stdout)).map(asRecord).map(comment => ({
    path: str(comment.path),
    line: typeof comment.line === 'number' ? comment.line : typeof comment.original_line === 'number' ? comment.original_line : postedLine(comment),
    url: str(comment.html_url),
  })).filter(link => link.url !== '')
  const linked = linkedTable(body, links)
  if (linked === body) return false
  const updated = await gh($, ['api', '-X', 'PUT', `repos/${ref.slug}/pulls/${ref.number}/reviews/${reviewId}`, '--input', '-'], {
    ...options,
    stdin: JSON.stringify({ body: linked }),
  })
  return updated.ok
}

const loginOf = (text: string, pick: (record: Record<string, unknown>) => unknown): string => str(pick(asRecord(parseJson(text))))

/** GitHub refuses APPROVE and REQUEST_CHANGES from the PR's author; gh may keep the reason off the first error line. */
async function isOwnPrRefusal($: EngineInterface, ref: PrRef, options: Options, error: string): Promise<boolean> {
  if (/your own pull request/i.test(error)) return true
  if (!/\b422\b/.test(error)) return false
  const [viewer, pr] = await Promise.all([gh($, ['api', 'user'], options), gh($, ['api', `repos/${ref.slug}/pulls/${ref.number}`], options)])
  if (!viewer.ok || !pr.ok) return false
  const login = loginOf(viewer.stdout, record => record.login)
  return login !== '' && login === loginOf(pr.stdout, record => asRecord(record.user).login)
}

/** A review GitHub already holds with this body (and this head, when known): a failed POST that landed anyway. */
async function alreadyPosted($: EngineInterface, ref: PrRef, options: Options, body: string, headSha: string | undefined): Promise<Record<string, unknown> | null> {
  const listed = await gh($, ['api', `repos/${ref.slug}/pulls/${ref.number}/reviews?per_page=100`], options)
  if (!listed.ok) return null
  const matches = asArray(parseJson(listed.stdout)).map(asRecord)
    .filter(review => str(review.body) === body && (headSha === undefined || str(review.commit_id) === headSha))
  return matches[matches.length - 1] ?? null
}

/** Posts review.json as one review: an own-PR refusal is posted again as COMMENT, a review that landed despite an error is kept, a refused line comment is dropped once and the rest posted again. */
export async function postReview(
  $: EngineInterface,
  ref: PrRef,
  cwd: string | undefined,
  review: ReviewFile,
  headSha?: string,
): Promise<Posted | { error: string }> {
  const options = optionsOf(ref, cwd)
  const post = (payload: ReviewFile) =>
    gh($, ['api', '-X', 'POST', `repos/${ref.slug}/pulls/${ref.number}/reviews`, '--input', '-'], { ...options, stdin: JSON.stringify(payload) })
  let payload = review
  let refused: ReviewComment[] = []
  let downgraded = false
  let posted = await post(payload)
  if (!posted.ok && payload.event !== 'COMMENT' && (await isOwnPrRefusal($, ref, options, posted.error))) {
    payload = { ...payload, event: 'COMMENT' }
    downgraded = true
    posted = await post(payload)
  }
  const landed = posted.ok ? null : await alreadyPosted($, ref, options, payload.body, headSha)
  if (!posted.ok && landed === null && payload.comments.length > 0) {
    refused = await refusedComments($, ref, options, payload.comments)
    if (refused.length === 0) return { error: posted.error }
    payload = { ...payload, comments: payload.comments.filter(comment => !refused.includes(comment)) }
    posted = await post(payload)
  }
  if (!posted.ok && landed === null) return { error: posted.error }
  const record = landed ?? asRecord(parseJson(posted.ok ? posted.stdout : ''))
  const reviewId = String(record.id ?? '')
  const linked = reviewId !== '' && payload.comments.length > 0 ? await linkFindings($, ref, options, reviewId, payload.body, payload.comments) : false
  return {
    url: str(record.html_url),
    event: payload.event,
    comments: payload.comments.length,
    linked,
    refused: refused.map(comment => `${comment.path}:${comment.line}`),
    ...(downgraded ? { downgraded: true as const } : {}),
  }
}

export type LabelSwap = { added: string[]; removed: string[]; labelsUnknown?: true } | { error: string }

/** The PR's own spelling of each wanted label it carries, compared case-insensitively; null when the PR's labels are unknown. */
export const labelsOnPr = (wanted: ReadonlyArray<string | null>, onPr: readonly string[] | null): string[] | null => {
  if (onPr === null) return null
  const names = new Set(wanted.filter((name): name is string => name !== null).map(name => name.toLowerCase()))
  return [...new Set(onPr.filter(name => names.has(name.toLowerCase())))]
}

/**
 * Swaps the AI review labels by verdict; a null label is skipped, one the PR already carries is not added again, only a label on the PR is
 * removed, and none when `onPr` is null (unread).
 */
export async function swapLabels(
  $: EngineInterface, ref: PrRef, cwd: string | undefined, labels: ProfileLabels, verdict: ReviewVerdict, onPr: readonly string[] | null,
): Promise<LabelSwap> {
  const [add, remove] = verdict === 'lgtm' ? [labels.aiLgtm, labels.aiChangesRequested] : [labels.aiChangesRequested, labels.aiLgtm]
  const added = add === null || (labelsOnPr([add], onPr)?.length ?? 0) > 0 ? [] : [add]
  const removed = (labelsOnPr([remove], onPr) ?? []).filter(name => add === null || name.toLowerCase() !== add.toLowerCase())
  const unknown = onPr === null ? { labelsUnknown: true as const } : {}
  if (added.length === 0 && removed.length === 0) return { added, removed, ...unknown }
  const argv = ['pr', 'edit', String(ref.number), '--repo', ref.slug, ...added.flatMap(name => ['--add-label', name]), ...removed.flatMap(name => ['--remove-label', name])]
  const edited = await gh($, argv, optionsOf(ref, cwd))
  return edited.ok ? { added, removed, ...unknown } : { error: edited.error }
}
