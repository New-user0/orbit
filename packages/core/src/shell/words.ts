export * as ShellWords from "./words.js"

// How a shell reads one word: its quotes taken away, its escapes undone, and whether anything in it is expanded as the
// command runs. The straight-line walk of bash (`ShellAnalysis`) reads each part of a word the tree hands it with the
// rules below, and the reading of input Orbit cannot place (`ShellGuard`) reads whole words of text with the same rules,
// so the two cannot disagree on what `s\.txt`, `s"".txt` or `"pl"ain` names (the coordinator's decision of 12 Dec after
// review round 7 of permissions-3a-p2; classes 3 and 4).

export type Word = {
  /** The word as written. */
  raw: string
  /** The word as the shell reads it. A part expanded as the command runs is kept as written. */
  value: string
  /** Nothing in the word is expanded as the command runs: no variable, substitution or brace expansion. */
  literal: boolean
  /** An unquoted, unescaped wildcard: the shell (or a PowerShell cmdlet) matches the word against the disk. */
  glob: boolean
}

/** A bash brace expansion (`{a,b}`, `{1..3}`), which turns one word into several. */
export const BRACE = /\{[^{}\s]*(?:,|\.\.)[^{}\s]*\}/

/** An unquoted bash word part with its backslash escapes undone. */
export const unescaped = (text: string) => text.replace(/\\(.)/gs, "$1")

/** The text of a bash double-quoted string with the escapes it honours undone: `\$`, `` \` ``, `\"`, `\\`. */
export const doubleQuoted = (text: string) => text.replace(/\\([$`"\\])/g, "$1")

/** Whether an unquoted bash word part holds a wildcard that no backslash escapes. */
export function globbed(text: string) {
  for (let index = 0; index < text.length; index++) {
    if (text[index] === "\\") index++
    else if ("*?[]".includes(text[index]!)) return true
  }
  return false
}

/**
 * The words of a piece of bash text, split at blanks outside quotes, each brace expansion made (`s{,}.txt` is two words
 * `s.txt`, `pl{a..a}in` is `plain`). A quote left open runs to the end of the text, as a piece cut out of a longer script
 * leaves it; a `$` at the very end is taken for an expansion that was cut.
 */
export function bash(text: string): Word[] {
  const raws = split(text)
  return raws.flatMap((raw, index) => {
    const expanded = expand(raw, 0)
    // Braces that make more words than this, or that bash would leave as they are, are not read as names; nor is a word
    // that ends the text with a `$`, which a cut took the rest of the expansion from (`pl$` of `pl$(x)`).
    const built = expanded === undefined || (index === raws.length - 1 && raw.endsWith("$") && !raw.endsWith("\\$"))
    return (expanded ?? [raw]).map((item) => (built ? { ...read(item), literal: false } : read(item)))
  })
}

// The words of bash text as written, split at blanks that no quote or expansion holds.
function split(text: string) {
  const words: string[] = []
  let at = 0
  while (at < text.length) {
    if (/\s/.test(text[at]!)) {
      at++
      continue
    }
    const start = at
    while (at < text.length && !/\s/.test(text[at]!)) at = part(text, at)
    words.push(text.slice(start, at))
  }
  return words
}

// One word of bash as written, read: each part by its kind. A tilde prefix other than `~` and `~/` (`~+`, `~-`, `~2`,
// `~user`) names a folder the shell knows as it runs (`$PWD`, `$OLDPWD`, the stack, a user's home), so the word is not a
// literal (the coordinator's decision of 13 Dec after review round 9 of permissions-3a-p2; class 4).
function read(raw: string): Word {
  const word = { raw, value: "", literal: !/^~(?!\/|$)/.test(raw), glob: false }
  for (let at = 0; at < raw.length; ) {
    const char = raw[at]!
    const end = part(raw, at)
    const piece = raw.slice(at, end)
    if (char === "'") word.value += piece.slice(1, piece.endsWith("'") && piece.length > 1 ? -1 : undefined)
    else if (char === '"' || (char === "$" && raw[at + 1] === '"')) {
      const body = piece.slice(char === "$" ? 2 : 1)
      const closed = body.endsWith('"') && !body.endsWith('\\"') ? body.slice(0, -1) : body
      if (expands(closed)) word.literal = false
      word.value += doubleQuoted(closed)
    } else if (char === "$" && raw[at + 1] === "'")
      word.value += ansi(piece.slice(2, piece.endsWith("'") && piece.length > 2 ? -1 : undefined))
    else if (char === "`" || (char === "$" && /[A-Za-z_{(0-9@*#?$!-]/.test(raw[at + 1] ?? ""))) {
      word.literal = false
      word.value += piece
    } else {
      word.value += unescaped(piece)
      word.glob ||= globbed(piece)
    }
    at = end
  }
  return word
}

// The word as written with every quoted, escaped or expanded character masked, so that what is left is what bash
// expands braces and wildcards in.
function mask(raw: string) {
  let out = ""
  for (let at = 0; at < raw.length; ) {
    const end = part(raw, at)
    const piece = raw.slice(at, end)
    const plain = !/^['"`]/.test(piece) && !(piece.startsWith("$") && /^[$]['"A-Za-z_{(0-9@*#?$!-]/.test(piece + " "))
    out += plain ? piece.replace(/\\./gs, "xx") : "x".repeat(piece.length)
    at = end
  }
  return out
}

// The words a brace expansion makes of `raw`, first group first, or undefined when bash would leave a group as written
// or the words pass 64.
function expand(raw: string, depth: number): string[] | undefined {
  const masked = mask(raw)
  const found = BRACE.exec(masked)
  if (found === null) return [raw]
  if (depth > 8) return undefined
  const inner = raw.slice(found.index + 1, found.index + found[0].length - 1)
  const choices = sequence(inner) ?? commas(inner, masked.slice(found.index + 1, found.index + found[0].length - 1))
  if (choices === undefined) return undefined
  const words = choices.map((choice) =>
    expand(raw.slice(0, found.index) + choice + raw.slice(found.index + found[0].length), depth + 1),
  )
  if (words.some((item) => item === undefined)) return undefined
  const all = words.flatMap((item) => item!)
  return all.length > 64 ? undefined : all
}

// `a,b,c`, split at the commas that no quote or escape holds.
function commas(inner: string, masked: string) {
  if (!masked.includes(",")) return undefined
  const cuts = [...masked].flatMap((char, at) => (char === "," ? [at] : []))
  return [-1, ...cuts].map((cut, index) => inner.slice(cut + 1, cuts[index] ?? inner.length))
}

// `a..e`, `1..10`, `01..10` and `1..10..2`: the letters or numbers between the ends, by the step.
function sequence(inner: string) {
  const numbers = /^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/.exec(inner)
  const letters = /^([A-Za-z])\.\.([A-Za-z])(?:\.\.(-?\d+))?$/.exec(inner)
  const match = numbers ?? letters
  if (match === null) return undefined
  const from = numbers ? Number(match[1]) : match[1]!.charCodeAt(0)
  const to = numbers ? Number(match[2]) : match[2]!.charCodeAt(0)
  const step = Math.abs(Number(match[3] ?? 1)) || 1
  const count = Math.floor(Math.abs(to - from) / step) + 1
  if (count > 64) return undefined
  const width = numbers && /^-?0\d/.test(match[1]! + match[2]!) ? Math.max(match[1]!.length, match[2]!.length) : 0
  return Array.from({ length: count }, (_, index) => {
    const value = from + (to >= from ? 1 : -1) * index * step
    return numbers ? String(value).padStart(width, "0") : String.fromCharCode(value)
  })
}

// The end of the part of a bash word that starts at `at`: a quoted string, an expansion, or a run of plain characters
// (with their backslash escapes) up to the next of those or a blank.
function part(text: string, at: number) {
  const char = text[at]!
  if (char === "'") return close(text, at + 1, "'", false)
  if (char === '"') return close(text, at + 1, '"', true)
  if (char === "`") return close(text, at + 1, "`", true)
  if (char === "$") {
    const next = text[at + 1]
    if (next === "'") return close(text, at + 2, "'", true)
    if (next === '"') return close(text, at + 2, '"', true)
    if (next === "(" || next === "{") return balanced(text, at + 1)
    if (next !== undefined && /[A-Za-z_]/.test(next)) return at + 1 + /^[A-Za-z0-9_]*/.exec(text.slice(at + 1))![0].length
    if (next !== undefined && /[0-9@*#?$!-]/.test(next)) return at + 2
    // A `$` before a blank or a character that starts nothing is itself; one at the end of the text was cut from an
    // expansion.
    if (next !== undefined) return plainRun(text, at + 1)
    return at + 1
  }
  return plainRun(text, at)
}

function plainRun(text: string, at: number) {
  let end = at
  while (end < text.length && !/[\s'"`$]/.test(text[end]!)) end += text[end] === "\\" ? 2 : 1
  return Math.min(end, text.length)
}

// The index after the closing `quote`, or the end of the text when it never closes.
function close(text: string, from: number, quote: string, escapes: boolean) {
  for (let at = from; at < text.length; at++) {
    if (escapes && text[at] === "\\") at++
    else if (text[at] === quote) return at + 1
  }
  return text.length
}

// The index after the bracket that closes the one at `at` (`$(…)`, `${…}`), or the end of the text.
function balanced(text: string, at: number) {
  const opening = text[at]!
  const closing = opening === "(" ? ")" : "}"
  let depth = 0
  for (let index = at; index < text.length; index++) {
    const char = text[index]!
    if (char === "\\") index++
    else if (char === "'" && opening === "(") index = close(text, index + 1, "'", false) - 1
    else if (char === opening) depth++
    else if (char === closing && --depth === 0) return index + 1
  }
  return text.length
}

// Whether double-quoted text expands anything as the command runs: an unescaped `$` before a name, `{`, `(` or a
// special parameter, or a backtick. A `$` before the closing quote is itself (`"a$"b` is `a$b`); a string a cut left
// open after a `$` ends the text, and `bash` takes that word as built.
function expands(text: string) {
  for (let at = 0; at < text.length; at++) {
    const char = text[at]!
    if (char === "\\") at++
    else if (char === "`") return true
    else if (char === "$" && /[A-Za-z_{(0-9@*#?$!-]/.test(text[at + 1] ?? "")) return true
  }
  return false
}

const ANSI: Record<string, string> = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" }

// The text of a bash `$'…'` string with its escapes undone.
function ansi(text: string) {
  return text.replace(/\\(x[0-9A-Fa-f]{1,2}|u[0-9A-Fa-f]{1,4}|U[0-9A-Fa-f]{1,8}|[0-7]{1,3}|c.|.)/gs, (_, code: string) => {
    if (/^[xuU]/.test(code)) return String.fromCodePoint(Number.parseInt(code.slice(1), 16))
    if (/^[0-7]/.test(code)) return String.fromCharCode(Number.parseInt(code, 8) & 0xff)
    if (code.startsWith("c")) return String.fromCharCode(code.charCodeAt(1) & 0x1f)
    return ANSI[code] ?? code
  })
}

// The closing quote of each opening quote that PowerShell accepts, curly ones included.
export const CLOSING: Record<string, string> = {
  '"': '"“”„',
  "'": "'‘’‚‛",
  "“": '"“”„',
  "”": '"“”„',
  "„": '"“”„',
  "‘": "'‘’‚‛",
  "’": "'‘’‚‛",
  "‚": "'‘’‚‛",
  "‛": "'‘’‚‛",
}

/**
 * The word a PowerShell parenthesised or array expression of one quoted string gives (`('a')`, `@("a")`), which a
 * parameter binds as it binds the quoted string itself; nothing for any other expression (permissions-3a-p2, the
 * coordinator's decision of 13 Dec after review round 8).
 */
export function parenthesised(text: string) {
  const list = parenthesisedList(text)
  return list && !list.array ? list.words[0] : undefined
}

// One level of (...) or @() with quoted literals, an optional leading comma and commas between elements.
// Nested expressions and statements separated by semicolons or newlines stay unreduced.
export function parenthesisedList(text: string) {
  const inner = /^@?\(\s*(,?)(.*)\)$/s.exec(text)
  if (!inner) return
  const words = walk(inner[2], true).words
  if (!words.length || !words.every((word) => word.literal)) return
  return { words, array: inner[1] === "," || words.length > 1 }
}

const POWERSHELL_ESCAPES: Record<string, string> = {
  "0": "\0",
  a: "\x07",
  b: "\b",
  e: "\x1b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
}

/**
 * The backtick escape at `start`, read as pwsh 7 reads it: Orbit's one reader of PowerShell escapes, which `ShellScan`,
 * `powershell` below and `ShellGuard`'s fragment cut all use (the coordinator's decision of 16 Dec after review round 11 of
 * permissions-3a-p2; class 4). Outside single quotes, in a bare word and inside double quotes alike:
 *
 * - `` `u{hex} `` is that character, for one to six hex digits up to U+10FFFF;
 * - `` `0 `a `b `e `f `n `r `t `v `` are NUL, bell, backspace, escape, form feed, line feed, carriage return, tab and
 *   vertical tab;
 * - a backtick before any other character is that character, a line break included: inside a word a backtick before a CR
 *   and LF escapes the CR alone, and the LF still ends the statement.
 *
 * Where no word has started (`boundary`), a backtick before a blank or a line break (a CR and LF together) continues the
 * line and reads as nothing; an escape that only decodes to a blank (`` `t ``, `` `u{20} ``) starts the word. Nothing at
 * the end of the input, or for a malformed `` `u{ `` (no closing brace, no digits, a digit that is not hex, more than six,
 * or past U+10FFFF), which pwsh refuses to parse. Windows PowerShell 5.1 reads `` `u `` and `` `e `` as `u` and `e`.
 */
export function powerShellEscape(input: string, start: number, boundary = false) {
  const char = input[start + 1]
  if (char === undefined) return
  if (boundary && /\s/.test(char)) return { value: "", end: start + (char === "\r" && input[start + 2] === "\n" ? 2 : 1) }
  if (char === "u" && input[start + 2] === "{") {
    const code = /^u\{([0-9a-f]{1,6})\}/i.exec(input.slice(start + 1))
    if (!code || Number.parseInt(code[1], 16) > 0x10ffff) return
    return { value: String.fromCodePoint(Number.parseInt(code[1], 16)), end: start + code[0].length }
  }
  return { value: POWERSHELL_ESCAPES[char] ?? char, end: start + 1 }
}

/**
 * The words of a piece of PowerShell text, as its argument mode reads them: quoted pieces and plain text next to each
 * other are one word (`a"b c"` is `ab c`), a doubled quote inside quotes is one quote character, and a backtick outside
 * single quotes is read by `powerShellEscape`, the reader the scanner (`ShellScan`) uses too (the coordinator's
 * decision of 16 Dec after review round 11 of permissions-3a-p2; class 4). An escape the reader refuses (a malformed
 * `` `u{ ``, which pwsh will not parse, or a backtick that ends the text) leaves the word not literal. A `$` outside single
 * quotes is expanded as the command runs, and a wildcard is matched against the disk by the cmdlets that take a path.
 */
export function powershell(text: string): Word[] {
  return walk(text).words
}

/**
 * A PowerShell command name as written (`` Get-Conten`u{74} ``, `"Get-Content"`, `'Get-Content'`), read as `powershell`
 * reads one word, so its escapes go through `powerShellEscape` as pwsh reads them when it looks the command up (pwsh runs
 * `` Get-Conten`u{74} `` as `Get-Content`: review round 14 of permissions-3a-p2; class 4). A name that is not one word, or
 * holds an escape the reader refuses (a malformed `` `u{ ``) or a `$`, is not literal: no command is known by it.
 */
export function powershellName(written: string): Word {
  const words = powershell(written)
  return words.length === 1 && words[0]!.raw === written ? words[0]! : { raw: written, value: written, literal: false, glob: false }
}

/**
 * PowerShell text with every backtick escape read by `powerShellEscape`, the one reader, where no word boundary is known
 * (the fragment scans of text no parse decides). An escape the reader refuses (a malformed `` `u{ ``, a backtick that ends
 * the text) loses only its backtick.
 */
export function unescapedPowerShell(text: string) {
  const out: string[] = []
  for (let at = 0; at < text.length; at++) {
    const escape = text[at] === "`" ? powerShellEscape(text, at) : undefined
    out.push(escape?.value ?? (text[at] === "`" ? "" : text[at]!))
    at = escape?.end ?? at
  }
  return out.join("")
}

/**
 * PowerShell text with the lines a backtick continues joined, as pwsh joins them: a backtick and the line break after it
 * (a CR and LF together) are taken out before a word starts, inside double quotes, and before an LF inside a bare word,
 * whose word goes on. Inside a bare word a backtick before a CR escapes the CR alone, and the LF after it ends the statement,
 * so that line break stays (`Write-Output x`, a backtick, CR, LF and `Set-Location sub` are two commands). The text
 * `ShellSafety.fragments` and `ShellGuard` cut into commands.
 */
export function continued(text: string) {
  return walk(text).joins.reduceRight((out, [from, to]) => out.slice(0, from) + out.slice(to), text)
}

function walk(text: string, list = false) {
  const words: Word[] = []
  const joins: [number, number][] = []
  let raw = ""
  let value = ""
  let literal = true
  let quote: string | undefined
  let expectComma = false
  const push = () => {
    if (raw !== "") words.push({ raw, value, literal, glob: /[*?[\]]/.test(value) })
    raw = ""
    value = ""
    literal = true
  }
  for (let at = 0; at < text.length; at++) {
    const char = text[at]!
    if (quote === undefined && /\s/.test(char)) {
      push()
      continue
    }
    if (list && quote === undefined) {
      if (expectComma ? char !== "," : !CLOSING[char]) return { words: [], joins }
      expectComma = !expectComma
      if (char === ",") continue
    }
    const single = quote !== undefined && CLOSING[quote]!.startsWith("'")
    const escape = char === "`" && !single ? powerShellEscape(text, at, quote === undefined && raw === "") : undefined
    if (escape !== undefined) {
      const lineBreak = text[at + 1] === "\r" || text[at + 1] === "\n"
      if (lineBreak && (quote !== undefined || raw === "" || text[at + 1] === "\n"))
        joins.push([at, at + (text.startsWith("\r\n", at + 1) ? 3 : 2)])
      // A line continued before a word starts belongs to no word.
      if (escape.value !== "") raw += text.slice(at, escape.end + 1)
      value += escape.value
      at = escape.end
      continue
    }
    raw += char
    if (char === "`" && !single) literal = false
    if (char === "$" && !single) literal = false
    if (quote === undefined) {
      if (CLOSING[char] === undefined) value += char
      else quote = char
      continue
    }
    if (!CLOSING[quote]!.includes(char)) {
      value += char
      continue
    }
    if (CLOSING[quote]!.includes(text[at + 1] ?? "\u0000")) {
      value += char
      raw += text[at + 1]
      at++
      continue
    }
    quote = undefined
    // A word that starts with a quote ends at its closing quote; one that starts unquoted keeps joining (`a'b'c`).
    if (CLOSING[raw[0]!] !== undefined) push()
  }
  if (list && (quote !== undefined || !expectComma)) return { words: [], joins }
  push()
  return { words, joins }
}
