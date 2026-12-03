import { joinPath } from './checks'

type Word = { kind: 'word'; text: string; hasDollar: boolean }
type Op = { kind: 'op'; text: string }
type Token = Word | Op

const SEPARATORS = new Set(['&&', '||', ';', ';;', '|', '|&', '&', '\n'])
/** Each wrapper and its options that take a value. */
const WRAPPERS: Record<string, readonly string[]> = {
  command: [], time: [], nohup: [], exec: ['-a'], sudo: ['-u', '-g', '-U', '-C', '-h', '-p', '-r', '-t', '-D'], env: ['-u', '-C', '-S'], timeout: ['-s', '-k'],
}
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
const DURATION = /^\d+(?:\.\d+)?[smhd]?$/
const GIT_ARGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env', '--super-prefix'])

class Unparsed extends Error {}

const HEREDOC_DELIMITER = /^(?:'([^']*)'|"([^"]*)"|\\?([^\s;&|<>()]+))/

/** The index just past the heredoc body whose delimiter line ends it, the body starting on the line after `from`. */
const pastHeredoc = (text: string, from: number, end: string, isIndented: boolean): number => {
  const first = text.indexOf('\n', from)
  if (first < 0) throw new Unparsed()
  let at = first + 1
  for (;;) {
    if (at >= text.length) throw new Unparsed()
    const stop = text.indexOf('\n', at)
    const line = text.slice(at, stop < 0 ? text.length : stop)
    at = stop < 0 ? text.length : stop + 1
    if ((isIndented ? line.replace(/^\t+/, '') : line).trim() === end) return at
  }
}

/** The index just past the `)` that closes the `(` before `from`; quotes and heredoc bodies inside are skipped. */
const pastParens = (text: string, from: number): number => {
  let depth = 1
  let at = from
  while (at < text.length && depth > 0) {
    const char = text[at]
    if (text.startsWith('<<', at) && !text.startsWith('<<<', at)) {
      const isIndented = text[at + 2] === '-'
      const rest = text.slice(at + (isIndented ? 3 : 2)).replace(/^[ \t]*/, '')
      const delimiter = HEREDOC_DELIMITER.exec(rest)
      if (delimiter !== null) {
        at = pastHeredoc(text, at, delimiter[1] ?? delimiter[2] ?? delimiter[3] ?? '', isIndented)
        continue
      }
    }
    if (char === '\\') at += 1
    else if (char === "'" || char === '"') {
      const close = text.indexOf(char, at + 1)
      if (close >= 0) at = close
    } else if (char === '(') depth += 1
    else if (char === ')') depth -= 1
    at += 1
  }
  if (depth > 0) throw new Unparsed()
  return at
}

/** Shell words and operators; heredoc bodies and comments are dropped, and `$` anywhere in a word is noted. */
const tokenize = (text: string): Token[] => {
  const tokens: Token[] = []
  const heredocs: Array<{ end: string; isIndented: boolean }> = []
  let word = ''
  let isWord = false
  let hasDollar = false
  let at = 0
  const flush = (): void => {
    if (isWord) tokens.push({ kind: 'word', text: word, hasDollar })
    word = ''
    isWord = false
    hasDollar = false
  }
  const skipHeredocs = (): void => {
    for (const { end, isIndented } of heredocs.splice(0)) {
      for (;;) {
        if (at >= text.length) throw new Unparsed()
        const stop = text.indexOf('\n', at)
        const line = text.slice(at, stop < 0 ? text.length : stop)
        at = stop < 0 ? text.length : stop + 1
        if ((isIndented ? line.replace(/^\t+/, '') : line).trim() === end) break
      }
    }
  }
  while (at < text.length) {
    const char = text[at] ?? ''
    const pair = text.slice(at, at + 2)
    if (char === '\n') {
      flush()
      tokens.push({ kind: 'op', text: '\n' })
      at += 1
      skipHeredocs()
      continue
    }
    if (char === ' ' || char === '\t' || char === '\r') {
      flush()
      at += 1
      continue
    }
    if (char === '#' && !isWord) {
      const stop = text.indexOf('\n', at)
      at = stop < 0 ? text.length : stop
      continue
    }
    if (char === '\\') {
      if (text[at + 1] !== '\n') {
        word += text[at + 1] ?? ''
        isWord = true
      }
      at += 2
      continue
    }
    if (char === "'") {
      const close = text.indexOf("'", at + 1)
      if (close < 0) throw new Unparsed()
      word += text.slice(at + 1, close)
      isWord = true
      at = close + 1
      continue
    }
    if (char === '"') {
      at += 1
      isWord = true
      while (text[at] !== '"') {
        if (at >= text.length) throw new Unparsed()
        if (text[at] === '\\' && '"\\$`'.includes(text[at + 1] ?? '')) {
          word += text[at + 1]
          at += 2
          continue
        }
        if (text[at] === '$') hasDollar = true
        if (text.slice(at, at + 2) === '$(') {
          const past = pastParens(text, at + 2)
          word += text.slice(at, past)
          at = past
          continue
        }
        word += text[at]
        at += 1
      }
      at += 1
      continue
    }
    if (pair === '$(') {
      const past = pastParens(text, at + 2)
      word += text.slice(at, past)
      isWord = true
      hasDollar = true
      at = past
      continue
    }
    if (char === '`') {
      const close = text.indexOf('`', at + 1)
      if (close < 0) throw new Unparsed()
      word += text.slice(at, close + 1)
      isWord = true
      hasDollar = true
      at = close + 1
      continue
    }
    if (char === '$') {
      word += char
      isWord = true
      hasDollar = true
      at += 1
      continue
    }
    if (text.startsWith('<<<', at)) {
      flush()
      tokens.push({ kind: 'op', text: '<' })
      at += 3
      continue
    }
    if (pair === '<<') {
      flush()
      at += 2
      const isIndented = text[at] === '-'
      if (isIndented) at += 1
      while (text[at] === ' ' || text[at] === '\t') at += 1
      const delimiter = HEREDOC_DELIMITER.exec(text.slice(at))
      if (delimiter === null) throw new Unparsed()
      heredocs.push({ end: delimiter[1] ?? delimiter[2] ?? delimiter[3] ?? '', isIndented })
      at += delimiter[0].length
      continue
    }
    if (char === '>' || char === '<') {
      flush()
      at += pair === '>>' || pair === '>&' || pair === '<&' || pair === '>|' || pair === '<>' ? 2 : 1
      if (/[0-9-]/.test(text[at] ?? '') && text[at - 1] === '&') {
        while (/[0-9-]/.test(text[at] ?? '')) at += 1
        continue
      }
      tokens.push({ kind: 'op', text: '<' })
      continue
    }
    const operator = ['&&', '||', ';;', '|&'].includes(pair) ? pair : ';|&()'.includes(char) ? char : null
    if (operator !== null) {
      flush()
      tokens.push({ kind: 'op', text: operator })
      at += operator.length
      continue
    }
    word += char
    isWord = true
    at += 1
  }
  flush()
  if (heredocs.length > 0) throw new Unparsed()
  return tokens
}

/** The words of one simple command, with redirection targets dropped. */
const commandWords = (tokens: readonly Token[]): Word[] => {
  const words: Word[] = []
  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at]
    if (token?.kind === 'op' && token.text === '<') {
      at += 1
      continue
    }
    if (token?.kind === 'word') words.push(token)
  }
  return words
}

/** The words after env assignments, braces and the `command`, `time`, `sudo`, `env`, `nohup` and `timeout <n>` wrappers. */
const unwrapped = (words: readonly Word[]): Word[] => {
  let at = 0
  for (;;) {
    const text = words[at]?.text
    if (text === undefined) return []
    if (text === '{' || text === '}' || text === '!' || ASSIGNMENT.test(text)) {
      at += 1
      continue
    }
    const valued = WRAPPERS[text]
    if (valued !== undefined && Object.hasOwn(WRAPPERS, text)) {
      at += 1
      while (words[at]?.text.startsWith('-') === true) at += valued.includes(words[at]?.text ?? '') ? 2 : 1
      if (text === 'timeout' && DURATION.test(words[at]?.text ?? '')) at += 1
      continue
    }
    return words.slice(at).filter(word => word.text !== '}')
  }
}

const homed = (path: string, home: string | undefined): string | null => {
  if (path !== '~' && !path.startsWith('~/')) return path
  return home === undefined ? null : `${home}${path.slice(1)}`
}

/** The directory after `cd <args>` from `dir`; null when it cannot be known. */
const cdTarget = (args: readonly Word[], dir: string | null, home: string | undefined): string | null => {
  const target = args.find(arg => !/^-[LPe@]+$/.test(arg.text))
  if (target === undefined) return home ?? null
  if (target.text === '-' || target.hasDollar) return null
  const path = homed(target.text, home)
  if (path === null) return null
  if (path.startsWith('/')) return joinPath('/', path)
  return dir === null ? null : joinPath(dir, path)
}

const isDryRun = (arg: string): boolean => arg === '--dry-run' || /^-[a-zA-Z]*n[a-zA-Z]*$/.test(arg)

/** The directory a `git … push` runs in, `undefined` when the words are no push, null when the directory is unknown. */
const gitPushDir = (words: readonly Word[], dir: string | null, home: string | undefined): string | null | undefined => {
  const program = words[0]?.text ?? ''
  if (program !== 'git' && !program.endsWith('/git')) return undefined
  let at = 1
  let pushDir = dir
  while (words[at]?.text.startsWith('-') === true) {
    const option = words[at]
    const name = option?.text ?? ''
    if (name === '-C') {
      const target = words[at + 1]
      pushDir = target === undefined || target.hasDollar ? null : cdTarget([target], pushDir, home)
    }
    at += GIT_ARGS.has(name) ? 2 : 1
  }
  if (words[at]?.text !== 'push') return undefined
  const args = words.slice(at + 1).map(word => word.text)
  const options = args.slice(0, args.includes('--') ? args.indexOf('--') : args.length)
  return options.some(isDryRun) ? undefined : pushDir
}

export type Push = { dir: string | null; chained: boolean }

/**
 * Every `git push` in the command, in order, with the checkout it runs in and whether a command other than `cd`/`pushd` runs before it
 * in the line: `cd` moves the directory for the commands after it, `git -C` composes, quoted text and heredoc bodies are not commands.
 * A null dir is a push whose directory cannot be known; a command that cannot be parsed but says git and push is a chained push from `cwd`.
 */
export const pushes = (command: string, cwd: string, home?: string): Push[] => {
  if (!/\bpush\b/.test(command)) return []
  try {
    const found: Push[] = []
    const stack: Array<string | null> = []
    let dir: string | null = cwd
    let hasRunOther = false
    let segment: Token[] = []
    const run = (): void => {
      const words = unwrapped(commandWords(segment))
      segment = []
      if (words.length === 0) return
      if (words[0]?.text === 'cd' || words[0]?.text === 'pushd') {
        dir = cdTarget(words.slice(1), dir, home)
        return
      }
      const pushed = gitPushDir(words, dir, home)
      if (pushed !== undefined) found.push({ dir: pushed, chained: hasRunOther })
      hasRunOther = true
    }
    for (const token of tokenize(command)) {
      if (token.kind === 'word' || token.text === '<') {
        segment.push(token)
        continue
      }
      run()
      if (token.text === '(') stack.push(dir)
      if (token.text === ')') dir = stack.length > 0 ? stack.pop() ?? null : dir
    }
    run()
    return found
  } catch (error) {
    if (!(error instanceof Unparsed)) throw error
    return /\bgit\b/.test(command) ? [{ dir: cwd, chained: true }] : []
  }
}

/** The checkout of each push in the command, as `pushes` finds them. */
export const pushDirs = (command: string, cwd: string, home?: string): Array<string | null> => pushes(command, cwd, home).map(push => push.dir)
