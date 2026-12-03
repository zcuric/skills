const FENCE = /^\s{0,3}(`{3,}|~{3,})/
const CODE_SPAN = /(`+)[\s\S]*?\1/g
const MENTION = /(?<![\w.+\-/@`])@([A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?(?:\/[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?)?)(?![A-Za-z0-9_@/-])/

/** `to` resolved against `from`, `.` and `..` folded. */
export const joinPath = (from: string, to: string): string => {
  const parts: string[] = []
  for (const part of (to.startsWith('/') ? to : `${from}/${to}`).split('/')) {
    if (part === '..') parts.pop()
    if (part !== '' && part !== '.' && part !== '..') parts.push(part)
  }
  return `/${parts.join('/')}`
}

/** The text with fenced blocks and backtick spans blanked, so code never reads as prose. */
const proseOf = (text: string): string => {
  const kept: string[] = []
  let fence: string | null = null
  for (const line of text.split('\n')) {
    const opener = FENCE.exec(line)?.[1]
    if (fence === null && opener !== undefined) {
      fence = opener
      continue
    }
    if (fence !== null) {
      if (opener !== undefined && opener[0] === fence[0] && opener.length >= fence.length) fence = null
      continue
    }
    kept.push(line)
  }
  return kept.join('\n').replace(CODE_SPAN, ' ')
}

/** The first `@login` or `@org/team` GitHub would notify in the text; null when there is none. */
export const mentionIn = (text: string): string | null => {
  const found = MENTION.exec(proseOf(text))
  return found === null ? null : `@${found[1]}`
}

/** Why the texts may not be posted: the first one that mentions a login; null when none does. */
export const mentionRefusal = (texts: ReadonlyArray<readonly [name: string, text: string | undefined]>): string | null => {
  for (const [name, text] of texts) {
    const token = text === undefined ? null : mentionIn(text)
    if (token !== null) return `${name} mentions ${token}, which notifies that user: put it in backticks or drop the @.`
  }
  return null
}

export type InsidePath = { ok: true; path: string } | { ok: false; error: string }

/** `path` resolved against the criteria dir (a leading `~/` against `home`), refused when the dir is unknown or the path leaves it. */
export const insideCriteriaDir = (criteriaDir: string | undefined, path: string, home?: string): InsidePath => {
  if (criteriaDir === undefined) return { ok: false, error: 'the run has no criteriaDir: call profile first.' }
  if (path === '') return { ok: false, error: 'an empty path is not a file in the criteria dir.' }
  const dir = joinPath('/', criteriaDir)
  const resolved = joinPath(dir, home !== undefined && home !== '' && path.startsWith('~/') ? joinPath(home, path.slice(2)) : path)
  if (!resolved.startsWith(`${dir}/`)) return { ok: false, error: `${path} is outside the criteria dir ${dir}.` }
  return { ok: true, path: resolved }
}
