export * as Gitignore from "./gitignore.js"

// A `.gitignore` pattern means what `ignore` 7.0.5 makes of it (D1): the library writes a regular expression for the
// pattern and tests a path with it. Both steps cost more than linear time, and both would run on the event loop
// (class 7): writing the expression runs replacers that backtrack (a 1 KB pattern takes milliseconds, a list of them
// seconds), and the engine backtracks when it tests (`*.*.*.*.*.*.*.*.x` against one long name runs for minutes). So this
// writes the expression the library writes, each replacer in one pass over the text, and runs it as an automaton that
// keeps one set of places in the expression per character of the path (a Pike machine). Five things keep that work
// small for the loops the library writes: repeats of one loop side by side are one loop; a place is dropped while a later
// loop that can wait for anything it reads is live; the places in a run of plain characters, and of the `*` before them,
// are the bits of one number; the places of a match that starts again, the same at every character, are read without
// being kept; and a pattern that needs more characters, or more `/`, than the path has is not run. They do not reach a
// choice or a loop a person writes (`Pattern.bounded`), which `PathRules` never runs. What a place reaches without
// reading a character is worked out when the pattern is compiled (`followOf`), not each time it is reached.
// What a character of the expression reads is worked out once, when the pattern is compiled, and never asked of the
// engine while a path is tested: each set of characters the expression holds is read as the engine reads it, folded as
// its `i` flag folds case, and the code units that no set of the pattern tells apart are one class (`Alphabet`). Each run
// of the expression then has, for each class, the bits that read it (`Table`), so a character costs one look-up of its
// class and one per live run, on the first path as on any later one, whatever code it is. A table is capped at `ENTRIES`;
// a pattern whose sets would need more is over the budget. Each set of places is kept with the pattern once worked out
// (`State`), so a path that comes back to places it was at costs one look-up per character, and what every pattern keeps
// together is capped at `HELD` (class 7).
// `test/permission/rules-differential.test.ts` compares each expression with the library's and each result with the
// library's own; `test/permission/rules-units.test.ts` compares each set and the folding with the engine over every code
// unit; `test/permission/rules-deadline.test.ts` counts the work of the shapes, generated lists and classes it names, and
// times the backtracking shapes.

/** One pattern, compiled: whether it takes a match back (a leading `!`), and the automaton of its expression. */
export interface Pattern {
  readonly negative: boolean
  /** The fewest characters a match reads, and the fewest of them that are `/`. */
  readonly min: number
  readonly slashes: number
  readonly end: End
  readonly program: Program
  /**
   * Whether the reductions below bound the work of a check: the expression holds no choice, group or repeat but those the
   * library writes for `*`, `?`, `**` and the start of a part, each a loop that can stand in for places or one it needs
   * not. Another comes from an escaped backslash before `|`, `(`, `)`, `*` or `+` (`a\\|b` is the name `a\` or the name
   * `b`), or from a `*` after a `[` that is not closed before it (the class then takes in the `[^\/` written for the `*`,
   * and loops), and its places are ones no later loop stands in for: each choice of the whole expression starts again at
   * every character, so 1,000 rules of 100 choices took seconds a check (class 7). And its sets fit a table of
   * `ENTRIES` entries. `PathRules` never runs a pattern that is not bounded (`PathRules.over`).
   */
  readonly bounded: boolean
  /**
   * Why a pattern is not `bounded`: a choice, group or repeat that the person wrote (`choice`), or sets that need a table
   * of more than `ENTRIES` entries (`table`). Nothing for a bounded pattern.
   */
  readonly over?: "choice" | "table"
}

// How the expression ends: with nothing, with `$`, or with the library's `(?=$|\/$)` (the end, or a `/` that ends it).
type End = "none" | "end" | "tail"

type Node =
  | { readonly kind: "char"; readonly source: string }
  | { readonly kind: "start" }
  | { readonly kind: "seq"; readonly items: ReadonlyArray<Node> }
  | { readonly kind: "alt"; readonly options: ReadonlyArray<Node> }
  | { readonly kind: "repeat"; readonly node: Node; readonly min: 0 | 1; readonly many: boolean }

const CHAR = 0
const SPLIT = 1
const JUMP = 2
const START = 3
const DONE = 4

// The automaton: `code[pc]` is what the instruction does; for a character `x` is its set, for a choice `x` and `y` are
// where it goes, for a jump `x`, and for the end of a choice of the whole expression `x` is 1 when the end belongs to it.
// Characters that follow one another with no other way in are run together, up to `RUN` of them (`run`, `runStart`,
// `runLength`): the places live in a run are the bits of one number, so a long name after a `*`, which a match may have
// started at many of its characters, costs one step per character, not one per place. A loop of one character that a
// character follows (`X*Y`, as the library writes for each `*` before a name) begins the run of what follows it (`head`):
// its place stays live while it reads and lets the next one through, so `*[a]*[b]*[c]` is three runs, not six. `key[run]`
// marks a run whose first character shows a loop live (`loops`): the loop's index times two, plus which of its two
// characters it is. `x`, `y` and `run` hold numbers no larger than the count of instructions, so they take two bytes
// each below 32,768 of them (class 7; `test/permission/rules-units.test.ts` "a program's tables take two bytes a number
// below 32,768 instructions and four from there").
interface Program {
  readonly code: Uint8Array
  readonly x: Int16Array | Int32Array
  readonly y: Int16Array | Int32Array
  readonly run: Int16Array | Int32Array
  readonly runStart: Int32Array
  readonly runLength: Int32Array
  readonly head: Uint8Array
  // What a run reaches from past its last character without reading one (`followOf`): the runs it reaches and the bits
  // of their characters, `follow[followStart[r]]` and `followBits` up to `followStart[r + 1]`, and whether a choice of
  // the expression ends there (`ends[r]`: 1 for one without the end, 2 for the one with it). After the runs, the same
  // from the expression's start at a character after the first (`runs`), where a `^` lets nothing through, and at the
  // first (`runs + 1`).
  readonly follow: Int16Array | Int32Array
  readonly followBits: Int32Array
  readonly followStart: Int32Array
  readonly ends: Uint8Array
  readonly key: Int32Array
  readonly loops: ReadonlyArray<Loop>
  // Whether a match can begin after the first character; when none can and nothing is live, the rest is not read.
  readonly restarts: boolean
  readonly alphabet: Alphabet
  // The bits each run reads of each class; nothing for a pattern whose table is over `ENTRIES`, which `later` builds when
  // it is first run (`PathRules` never runs one).
  table: Table | undefined
  readonly later?: () => Table
  readonly cache: Cache
}

// The classes of code units: those below 128 by `low`, the others by the span they are in (`starts`, each span to the
// next start or to 65,536, of class `ids`).
interface Alphabet {
  readonly count: number
  readonly low: Int32Array
  readonly starts: Int32Array
  readonly ids: Int32Array
}

// For each run, the bits of its characters that read each class: the classes of run `r` whose bits differ from the run's
// `rest` are `rowClass[rowStart[r]]` up to `rowStart[r + 1]`, in order, with their bits in `rowBits`.
interface Table {
  readonly rest: Int32Array
  readonly rowStart: Int32Array
  readonly rowClass: Int32Array
  readonly rowBits: Int32Array
}

// The places live at a character, as met so far, by a hash of what they are (`State`), how many there are and the units
// they hold (`HELD`), and the places live at the first character of a subject. A pattern keeps at most `STATES`: when that
// many are kept, all go.
interface Cache {
  states: Map<number, State[]>
  kept: number
  units: number
  held: boolean
  first: State | undefined
}

// What is live at one character of a subject after the one before it is read: the runs and their bits, and whether a
// choice of the expression without the end, or the one with it, ends there. `next` is the state after a character, by its
// class, filled as each is first read. The same places always go on alike, so a subject that comes back to places it was
// at (a path of many folders) reads each character with one look-up.
interface State {
  readonly runs: ReadonlyArray<number>
  readonly bits: ReadonlyArray<number>
  readonly free: boolean
  readonly bound: boolean
  next: Map<number, State> | undefined
}

const RUN = 30
const STATES = 128
const FRESH = 16

// A loop that can wait for anything a place in `[low, start)` reads before it reaches the loop: `[^/]*` for anything
// without a `/`, `(?:\/[^\/]+)*` for whole parts. While it is live (`need`: the bits of its characters that are), a
// match from such a place is one the loop's own can make, so the place is dropped.
interface Loop {
  readonly low: number
  readonly start: number
  readonly need: number
}

const TAIL = "(?=$|\\/$)"

/**
 * The pattern `text` as one `.gitignore` line, or nothing when it is no rule (blank, a comment), when the library writes
 * an expression the engine refuses (a range out of order, such as `[.-+]`), or when it writes one this machine does not
 * run, which happens only for a backslash before a letter or digit. Lint reports each of those.
 */
export function compile(text: string): Pattern | undefined {
  const written = expression(text)
  if (written === undefined) return undefined
  const regex = engine(written.source)
  if (regex === undefined) return undefined
  const source = regex.source
  const [body, end]: readonly [string, End] = source.endsWith(TAIL)
    ? [source.slice(0, -TAIL.length), "tail"]
    : /(?:^|[^\\])(?:\\\\)*\$$/.test(source)
      ? [source.slice(0, -1), "end"]
      : [source, "none"]
  const node = parse(body)
  if (node === undefined) return undefined
  // The end belongs to the last choice of the whole expression only: for the name `a\|b` the library writes `a\\|b`, so
  // the `|` there is a choice, and `x|y$` is `x`, or `y` at the end.
  const options = (node.kind === "alt" ? node.options : [node]).map(simplify)
  const made = program(options)
  const over =
    options.length !== 1 || !items(options[0]!).every(fromLibrary)
      ? ("choice" as const)
      : made.table === undefined
        ? ("table" as const)
        : undefined
  return {
    negative: written.negative,
    min: Math.min(...options.map((option) => least(option, () => 1))),
    slashes: Math.min(...options.map((option) => least(option, (source) => (source === "\\/" ? 1 : 0)))),
    end,
    program: made,
    bounded: over === undefined,
    ...(over === undefined ? {} : { over }),
  }
}

// Whether a part of the expression is one the library writes for `*`, `?`, `**` and the start of a part: a character, a
// `^`, `(?:^|\/)`, a loop of any character but `/` (`[^/]*`, `[^/]+`) or of any character (the `.+` of a trailing
// `/**`), the `(?:\/[^\/]+)*` of a `/**/` and the `(?:.*\/)?` of a leading `**/`. Any other choice or loop is one a
// person wrote: a loop of a backslash (`\\*`, `\\+`) or of a class that took in the library's `[^\/`, or a choice.
function fromLibrary(node: Node) {
  if (node.kind === "alt")
    return node.options.length === 2 && node.options.every((option, at) => same(option, PART[at]!))
  if (node.kind !== "repeat") return true
  if (node.node.kind === "char") return NAME.has(node.node.source) || node.node.source === "."
  return same(node.node, PARTS) || same(node.node, FOLDERS)
}

const items = (node: Node) => (node.kind === "seq" ? node.items : [node])

// The two choices of `(?:^|\/)`, and what `(?:.*\/)?` reads.
const PART: ReadonlyArray<Node> = [
  { kind: "seq", items: [{ kind: "start" }] },
  { kind: "seq", items: [{ kind: "char", source: "\\/" }] },
]
const FOLDERS: Node = {
  kind: "seq",
  items: [
    { kind: "repeat", node: { kind: "char", source: "." }, min: 0, many: true },
    { kind: "char", source: "\\/" },
  ],
}

// The library builds the expression when it is first read, and the engine throws for one it refuses; that pattern is
// the only one it costs (class 7).
function engine(source: string) {
  try {
    return new RegExp(source, "i")
  } catch {
    return undefined
  }
}

/**
 * The expression the library writes for the pattern `text` (`ignore().add({ pattern: text })`, default options), and
 * whether the pattern takes a match back; nothing for what the library makes no rule of. The replacers are the library's,
 * in its order; the four that backtrack on a long pattern are written here as one pass each.
 */
export function expression(text: string) {
  if (text === "" || /^\s+$/.test(text) || /(?:[^\\]|^)\\$/.test(text) || text.startsWith("#")) return undefined
  const negative = text.startsWith("!")
  const body = (negative ? text.slice(1) : text).replace(/^\\!/, "!").replace(/^\\#/, "#")
  // A pattern with a `/` before its end is matched from the start of the path, any other at the start of any part.
  const start = /\/(?!$)/.test(body) ? "^" : "(?:^|\\/)"
  const steps: ReadonlyArray<(text: string) => string> = [
    (s) => (s.startsWith(BOM) ? s.slice(1) : s),
    trailingSpaces,
    // `(\\+?)\s`: a run of backslashes before whitespace keeps its pairs and a space. A match starts where a run starts,
    // so this one does not try each backslash of a long run.
    (s) => s.replace(/(?<!\\)\\+\s/g, (match) => `${"\\".repeat(match.length - 1 - ((match.length - 1) % 2))} `),
    (s) => s.replace(/[\\$.|*+(){^]/g, "\\$&"),
    (s) => s.replace(/(?!\\)\?/g, "[^/]"),
    (s) => s.replace(/^\//, "^"),
    (s) => s.replace(/\//g, "\\/"),
    (s) => s.replace(/^\^*\\\*\\\*\\\//, "^(?:.*\\/)?"),
    (s) => s.replace(/^(?=[^^])/, start),
    (s) =>
      s.replace(/\\\/\\\*\\\*(?=\\\/|$)/g, (_match, index: number, all: string) =>
        index + 6 < all.length ? "(?:\\/[^\\/]+)*" : "\\/.+",
      ),
    stars,
    (s) => s.replace(/\\\\\\(?=[$.|*+(){^])/g, "\\"),
    (s) => s.replace(/\\\\/g, "\\"),
    ranges,
    (s) => s.replace(/(?:[^*])$/, (match) => (match === "/" ? `${match}$` : `${match}${TAIL}`)),
  ]
  const prefix = steps.reduce((written, step) => step(written), body)
  const source = prefix.replace(
    /(^|\\\/)?\\\*$/,
    (_match, slash: string | undefined) => `${slash ? `${slash}[^/]+` : "[^/]*"}${TAIL}`,
  )
  return { negative, source }
}

const BOM = String.fromCharCode(0xfeff)
const BACKSLASH = 92
const STAR = 42
// What `.` does not match: the line feed, the carriage return, and the line and paragraph separators.
const BREAK = new Set(["\n", "\r", String.fromCharCode(0x2028), String.fromCharCode(0x2029)])

// `((?:\\\\)*?)(\\?\s+)$`: the whitespace that ends the text goes, and the backslashes before it keep their pairs and
// become a space when one is left over.
function trailingSpaces(text: string) {
  let white = text.length
  while (white > 0 && /\s/.test(text[white - 1]!)) white--
  if (white === text.length) return text
  let slashes = white
  while (slashes > 0 && text[slashes - 1] === "\\") slashes--
  const count = white - slashes
  return `${text.slice(0, slashes)}${"\\".repeat(count - (count % 2))}${count % 2 === 1 ? " " : ""}`
}

// `(^|[^\\]+)(\\\*)+(?=.+)`, each match written as its first group and one `[^\/]*`: a run of escaped `*`s after a run
// of characters other than `\` (or at the very start), followed by a character `.` reads. When none follows, the run
// gives back its last `\*`, which then stays for the trailing wildcard. A match that fails fails for every start in the
// same run, so the next start is after the run.
function stars(text: string) {
  if (!text.includes("\\*")) return text
  let out = ""
  let copied = 0
  let at = 0
  while (at < text.length) {
    if (text.charCodeAt(at) === BACKSLASH && !(at === 0 && text.charCodeAt(1) === STAR)) {
      at++
      continue
    }
    const found = text.indexOf("\\", at)
    const name = found === -1 ? text.length : found
    let after = name
    while (text.charCodeAt(after) === BACKSLASH && text.charCodeAt(after + 1) === STAR) after += 2
    const end = after < text.length && !BREAK.has(text[after]!) ? after : after - 2
    if (end > name) {
      out += `${text.slice(copied, name)}[^\\/]*`
      copied = end
      at = end
      continue
    }
    at = name === at ? at + 1 : name
  }
  return out + text.slice(copied)
}

// `(\\)?\[([^\]/]*?)(\\*)($|\])`, each match written as the library writes it: a class runs from `[` to the first `]`
// (or the end) with no `/` before it. One that meets a `/` first is no class, and nor is any `[` before that `/`, so the
// next start is the `/`.
function ranges(text: string) {
  if (!text.includes("[")) return text
  let out = ""
  let copied = 0
  let at = 0
  for (;;) {
    const open = text.indexOf("[", at)
    if (open === -1) return out + text.slice(copied)
    const escaped = open - 1 >= at && text[open - 1] === "\\"
    const found = classEnd(text, open + 1)
    if (found.slash !== undefined) {
      at = found.slash
      continue
    }
    const range = text.slice(open + 1, found.start)
    const slashes = text.slice(found.start, found.close)
    const close = found.close < text.length ? "]" : ""
    const written = escaped
      ? `\\[${range}${slashes.slice(0, slashes.length - (slashes.length % 2))}${close}`
      : close === "]" && slashes.length % 2 === 0
        ? `[${range.replace(/([0-z])-([0-z])/g, (match, from: string, to: string) => (from.charCodeAt(0) <= to.charCodeAt(0) ? match : ""))}${slashes}]`
        : "[]"
    out += `${text.slice(copied, escaped ? open - 1 : open)}${written}`
    copied = at = found.close + close.length
  }
}

// From `from`, the first place where a run of backslashes (maybe none) ends at a `]` or at the end, with no `]` or `/`
// before it: `start` is where that run begins and `close` where it ends; or the `/` met first.
function classEnd(text: string, from: number): { start: number; close: number; slash?: undefined } | { slash: number } {
  let at = from
  for (;;) {
    let run = at
    while (text[run] === "\\") run++
    if (run === text.length || text[run] === "]") return { start: at, close: run }
    if (text[run] === "/") return { slash: run }
    at = run + 1
  }
}

// The expression as a tree. Nothing for what the library writes only for a backslash before a letter or a digit (an
// assertion such as `\b`, a reference, a code), and for anything else it never writes.
// A class, which runs to the first `]` that is not escaped (one right after `[` or `[^` closes it, so `[]` is empty),
// and a count. Each is read where the parser stands.
const CLASS = /\[\^?(?:\\[^]|[^\\\]])*\]/y
const COUNT = /\{\d+(?:,\d*)?\}/y
// What a backslash before it makes an assertion, a reference or a code.
const REFUSED = new Set([..."bBcxuk0123456789"])

function parse(source: string): Node | undefined {
  let at = 0
  const alternation = (): Node | undefined => {
    const options: Node[] = []
    for (;;) {
      const option = sequence()
      if (option === undefined) return undefined
      options.push(option)
      if (source[at] !== "|") return options.length === 1 ? options[0] : { kind: "alt", options }
      at++
    }
  }
  const sequence = (): Node | undefined => {
    const items: Node[] = []
    while (at < source.length && source[at] !== "|" && source[at] !== ")") {
      const item = atom()
      if (item === undefined) return undefined
      items.push(quantified(item))
    }
    return { kind: "seq", items }
  }
  const quantified = (node: Node): Node => {
    const char = source[at]
    if (char !== "*" && char !== "+" && char !== "?") return node
    at++
    return { kind: "repeat", node, min: char === "+" ? 1 : 0, many: char !== "?" }
  }
  const atom = (): Node | undefined => {
    const char = source[at]
    if (char === "^") {
      at++
      return { kind: "start" }
    }
    if (char === "(") {
      // The library writes `(?:` for its own groups, and a bare `(` for one after an escaped backslash (`\\(x\\)` is the
      // name `\` and the group `x\`); both group alike. Any other `(?` leaves a `?` that no atom reads.
      at += source.startsWith("(?:", at) ? 3 : 1
      const inner = alternation()
      if (inner === undefined || source[at] !== ")") return undefined
      at++
      return inner
    }
    if (char === "[") {
      CLASS.lastIndex = at
      const close = CLASS.exec(source)
      if (close === null) return undefined
      at += close[0].length
      return { kind: "char", source: close[0] }
    }
    if (char === "\\") {
      const next = source[at + 1]
      if (next === undefined || REFUSED.has(next)) return undefined
      at += 2
      return { kind: "char", source: `\\${next}` }
    }
    // A `{` is a name unless it reads as a count (`{2}`, `{2,}`, `{2,3}`), which the library writes only for `\\{` and
    // which this machine does not run.
    COUNT.lastIndex = at
    if (char === undefined || "$*+?".includes(char) || (char === "{" && COUNT.test(source))) return undefined
    at++
    return { kind: "char", source: char }
  }
  const node = alternation()
  return at === source.length ? node : undefined
}

// What the library writes for `*` and `?`: any one character but `/`.
const NAME = new Set(["[^\\/]", "[^/]"])

// A group with no count is its parts, and two loops of one thing side by side are one loop (`X*X*` is `X*`, `X*X+` and
// `X+X*` are `X+`), so a run of `**/` or `*` keeps one place live, not one per repeat.
function simplify(node: Node): Node {
  if (node.kind === "alt") return { kind: "alt", options: node.options.map(simplify) }
  if (node.kind === "repeat") return { ...node, node: simplify(node.node) }
  if (node.kind !== "seq") return node
  const items = node.items.map(simplify).flatMap((item) => (item.kind === "seq" ? item.items : [item]))
  return {
    kind: "seq",
    items: items.reduce<Node[]>((out, item) => {
      const last = out.at(-1)
      if (
        last?.kind === "repeat" &&
        item.kind === "repeat" &&
        last.many &&
        item.many &&
        (last.min === 0 || item.min === 0) &&
        same(last.node, item.node)
      ) {
        out[out.length - 1] = {
          kind: "repeat",
          node: last.node,
          min: last.min === 1 || item.min === 1 ? 1 : 0,
          many: true,
        }
        return out
      }
      out.push(item)
      return out
    }, []),
  }
}

function same(a: Node, b: Node): boolean {
  if (a.kind === "char" && b.kind === "char") return a.source === b.source || (NAME.has(a.source) && NAME.has(b.source))
  if (a.kind === "seq" && b.kind === "seq")
    return a.items.length === b.items.length && a.items.every((item, index) => same(item, b.items[index]!))
  // The library never writes a loop of a choice, so two choices are left apart.
  if (a.kind === "repeat" && b.kind === "repeat") return a.min === b.min && a.many === b.many && same(a.node, b.node)
  return a.kind === "start" && b.kind === "start"
}

// The fewest characters the node reads that `counts` counts (1 for a character it counts, 0 for one it does not).
function least(node: Node, counts: (source: string) => number): number {
  if (node.kind === "char") return counts(node.source)
  if (node.kind === "start") return 0
  if (node.kind === "seq") return node.items.reduce((sum, item) => sum + least(item, counts), 0)
  if (node.kind === "alt") return Math.min(...node.options.map((option) => least(option, counts)))
  return node.min * least(node.node, counts)
}

interface Op {
  readonly code: number
  x: number
  y: number
}

// One part of a choice of the whole expression, and the first instruction it was written as.
interface Item {
  readonly node: Node
  readonly first: number
}

function program(options: ReadonlyArray<Node>): Program {
  const ops: Op[] = []
  const readers: Reader[] = []
  const indexes = new Map<string, number>()
  const setOf = (source: string) => {
    const known = indexes.get(source)
    if (known !== undefined) return known
    indexes.set(source, readers.length)
    readers.push(readerOf(source))
    return readers.length - 1
  }
  const choices = options.map((option, index) => {
    const last = index === options.length - 1
    const split = last ? undefined : { code: SPLIT, x: ops.length + 1, y: 0 }
    if (split !== undefined) ops.push(split)
    const items = (option.kind === "seq" ? option.items : [option]).map((node) => {
      const first = ops.length
      emit(node, ops, setOf)
      return { node, first }
    })
    ops.push({ code: DONE, x: last ? 1 : 0, y: 0 })
    if (split !== undefined) split.y = ops.length
    return items
  })
  const runs = runsOf(ops)
  const groups = groupsOf(ops, runs)
  const loops: Loop[] = []
  const key = new Int32Array(runs.start.length).fill(-1)
  choices.forEach((items) => {
    const lows = new Map<number, number>()
    items.forEach((item, index) => {
      const kind = loopKind(item.node)
      if (kind === undefined) return
      const low = reach(items, index, kind, lows)
      lows.set(index, low)
      if (low === item.first) return
      const at = loops.length
      loops.push({ low, start: item.first, need: kind === "name" ? 1 : 3 })
      // The loop's characters, each the first of a run: `[^/]` of a `[^/]*`, the head of the run of what follows it;
      // the `\/` and the `[^\/]` of a `(?:\/[^\/]+)*`, each a run of its own.
      key[runs.of[item.first + 1]!] = at * 2
      if (kind === "parts") key[runs.of[item.first + 2]!] = at * 2 + 1
    })
  })
  const classes = classesOf(readers)
  const table = tableOf(readers, classes, groups, runs.start.length, ENTRIES)
  const follow = followOf(ops, runs)
  return {
    code: new Uint8Array(ops.map((op) => op.code)),
    x: small(ops.map((op) => op.x)),
    y: small(ops.map((op) => op.y)),
    run: small(Array.from(runs.of)),
    runStart: new Int32Array(runs.start),
    runLength: new Int32Array(runs.length),
    head: Uint8Array.from(runs.head),
    follow: small(follow.runs),
    followBits: Int32Array.from(follow.bits),
    followStart: Int32Array.from(follow.start),
    ends: Uint8Array.from(follow.ends),
    key,
    loops,
    restarts: restarts(ops),
    alphabet: classes.alphabet,
    table,
    // A pattern whose table is over `ENTRIES` keeps what building it needs, for a run that `PathRules` never makes.
    ...(table === undefined ? { later: later(readers, classes, groups, runs.start.length) } : {}),
    cache: { states: new Map(), kept: 0, units: 0, held: false, first: undefined },
  }
}

// Numbers that are each at most their count, two bytes each when that fits.
const small = (values: ReadonlyArray<number>) =>
  values.length < 32_768 ? new Int16Array(values) : new Int32Array(values)

// The runs of characters: a character starts one when it can be reached otherwise than from the character before it, or
// when the run before it is full; the character after a loop of one character (`X*Y`: a choice, the loop's character, a
// jump back, and `Y`) goes on the loop's run, since the loop leads to it only from its own place (`head`). `of[pc]` is
// the run a character starts, -1 for any other instruction; `runOf[pc]` the run of any character, and `bit[pc]` its place
// in it, whose instruction is `runStart + bit`, one more past the head's jump.
function runsOf(ops: ReadonlyArray<Op>) {
  const entered = new Uint8Array(ops.length + 1)
  entered[0] = 1
  ops.forEach((op, pc) => {
    if (op.code === SPLIT) entered[op.x] = entered[op.y] = 1
    if (op.code === JUMP) entered[op.x] = 1
    if (op.code !== CHAR) entered[pc + 1] = 1
  })
  // `Y` of each `X*Y`: the instruction after a jump back over one character to the choice of its loop (`emit`).
  // Whatever else leads to `Y` reaches it as a place of the loop's run (`followOf`).
  const after = new Uint8Array(ops.length + 1)
  ops.forEach((op, pc) => {
    if (op.code === JUMP && op.x === pc - 2) after[pc + 1] = 1
  })
  const of = new Int32Array(ops.length).fill(-1)
  const runOf = new Int32Array(ops.length).fill(-1)
  const bit = new Int32Array(ops.length)
  const start: number[] = []
  const length: number[] = []
  const head: number[] = []
  ops.forEach((op, pc) => {
    if (op.code !== CHAR) return
    const last = start.length - 1
    if (after[pc] === 1) head[last] = 1
    else if (entered[pc] === 1 || length[last] === RUN) {
      of[pc] = start.length
      runOf[pc] = start.length
      start.push(pc)
      length.push(1)
      head.push(0)
      return
    }
    runOf[pc] = last
    bit[pc] = length[last]!
    length[last] = length[last]! + 1
  })
  return { of, runOf, bit, start, length, head }
}

// The instruction of the place `bit` of run `run`.
const placeOf = (runs: ReturnType<typeof runsOf>, run: number, bit: number) =>
  runs.start[run]! + bit + (runs.head[run] === 1 && bit > 0 ? 1 : 0)

// For each run, then from the expression's start at a character after the first and at the first, the runs reached
// without reading a character, with the bits of their characters reached, and the ends of choices met on the way
// (`Program.follow`). Worked out once, when the pattern is compiled, so a step joins a list instead of walking the
// instructions each time a place leaves its run. A run cut at `RUN` reaches the next one alone. Each walk stops at a
// character, so it is at most as long as the program between two characters; `simplify` keeps loops of one thing from
// standing side by side, so few runs are reached.
function followOf(ops: ReadonlyArray<Op>, runs: ReturnType<typeof runsOf>) {
  const seen = new Int32Array(ops.length).fill(-1)
  // The walk a run was last reached in, and where.
  const reached = new Int32Array(runs.start.length).fill(-1)
  const where = new Int32Array(runs.start.length)
  const found = { runs: [] as number[], bits: [] as number[], start: [0], ends: [] as number[] }
  const walk = (first: number, mark: number, atStart: boolean) => {
    const stack = [first]
    let ends = 0
    while (stack.length > 0) {
      const pc = stack.pop()!
      if (seen[pc] === mark) continue
      seen[pc] = mark
      const op = ops[pc]!
      if (op.code === CHAR) {
        // A head and the character after it are one run reached at two places.
        const run = runs.runOf[pc]!
        if (reached[run] === mark) found.bits[where[run]!] = found.bits[where[run]!]! | (1 << runs.bit[pc]!)
        else {
          reached[run] = mark
          where[run] = found.runs.length
          found.runs.push(run)
          found.bits.push(1 << runs.bit[pc]!)
        }
      }
      if (op.code === SPLIT) stack.push(op.y, op.x)
      if (op.code === JUMP) stack.push(op.x)
      if (op.code === START && atStart) stack.push(pc + 1)
      if (op.code === DONE) ends |= op.x === 1 ? 2 : 1
    }
    found.start.push(found.runs.length)
    found.ends.push(ends)
  }
  runs.start.forEach((_, run) => walk(placeOf(runs, run, runs.length[run]! - 1) + 1, run, false))
  walk(0, runs.start.length, false)
  walk(0, runs.start.length + 1, true)
  return found
}

// For each run, its sets, each once, with the bits of the characters each is the set of.
function groupsOf(ops: ReadonlyArray<Op>, runs: ReturnType<typeof runsOf>) {
  const start: number[] = []
  const set: number[] = []
  const mask: number[] = []
  runs.start.forEach((_, run) => {
    start.push(set.length)
    const at = new Map<number, number>()
    Array.from({ length: runs.length[run]! }, (_, bit) => ops[placeOf(runs, run, bit)]!.x).forEach((x, bit) => {
      const known = at.get(x)
      if (known !== undefined) return void (mask[known] = mask[known]! | (1 << bit))
      at.set(x, set.length)
      set.push(x)
      mask.push(1 << bit)
    })
  })
  start.push(set.length)
  return { start, set, mask }
}

// The tree as instructions, each `char` reading one character and going on to the next instruction.
function emit(node: Node, ops: Op[], setOf: (source: string) => number) {
  if (node.kind === "char") return void ops.push({ code: CHAR, x: setOf(node.source), y: 0 })
  if (node.kind === "start") return void ops.push({ code: START, x: 0, y: 0 })
  if (node.kind === "seq") return node.items.forEach((item) => emit(item, ops, setOf))
  if (node.kind === "alt") {
    const jumps = node.options.slice(0, -1).map((option) => {
      const split = { code: SPLIT, x: ops.length + 1, y: 0 }
      ops.push(split)
      emit(option, ops, setOf)
      const jump = { code: JUMP, x: 0, y: 0 }
      ops.push(jump)
      split.y = ops.length
      return jump
    })
    emit(node.options.at(-1)!, ops, setOf)
    return jumps.forEach((jump) => (jump.x = ops.length))
  }
  if (node.min === 1) {
    const top = ops.length
    emit(node.node, ops, setOf)
    return void ops.push({ code: SPLIT, x: top, y: ops.length + 1 })
  }
  const top = ops.length
  const split = { code: SPLIT, x: top + 1, y: 0 }
  ops.push(split)
  emit(node.node, ops, setOf)
  if (node.many) ops.push({ code: JUMP, x: top, y: 0 })
  split.y = ops.length
}

// Whether a match can begin at a character after the first: the expression's start reaches a character or an end
// without passing a `^`.
function restarts(ops: ReadonlyArray<Op>) {
  const seen = new Set<number>()
  const stack = [0]
  while (stack.length > 0) {
    const pc = stack.pop()!
    if (seen.has(pc)) continue
    seen.add(pc)
    const op = ops[pc]!
    if (op.code === CHAR || op.code === DONE) return true
    if (op.code === SPLIT) stack.push(op.x, op.y)
    if (op.code === JUMP) stack.push(op.x)
  }
  return false
}

// --- What the characters of the expression read ---
//
// A character of the expression is a set of code units: one code unit, an escape, a class or `.`. The engine reads the
// expression without its `u` flag, so a subject is read a code unit at a time (an astral character is two), and with its
// `i` flag, so a code unit `c` is in a set when some code unit of the set has the same fold as `c` (`fold`), the other
// way round for a class that starts with `^`. Each set is read here as the engine reads it; the rows in
// `test/permission/rules-units.test.ts` compare each kind of set and the folding with the engine over every code unit.

/**
 * A set as written: the code units it names, as sorted ranges `[from, to)` with no two touching, and whether a `^` takes
 * it the other way round.
 */
export interface Reader {
  readonly ranges: ReadonlyArray<number>
  readonly invert: boolean
}

const UNITS = 65_536
const DIGITS = [48, 58]
const WORD = [48, 58, 65, 91, 95, 96, 97, 123]
// What `\s` reads: white space and line ends.
const SPACE = [
  9, 14, 32, 33, 160, 161, 5_760, 5_761, 8_192, 8_203, 8_232, 8_234, 8_239, 8_240, 8_287, 8_288, 12_288, 12_289, 65_279,
  65_280,
]
// What `.` does not read: the line feed, the carriage return, and the line and paragraph separators.
const BREAKS = [10, 11, 13, 14, 8_232, 8_234]
const SETS: Readonly<Record<string, ReadonlyArray<number>>> = {
  d: DIGITS,
  D: complement(DIGITS),
  w: WORD,
  W: complement(WORD),
  s: SPACE,
  S: complement(SPACE),
}
const CONTROLS: Readonly<Record<string, number>> = { f: 12, n: 10, r: 13, t: 9, v: 11 }

/** The set one character of an expression reads, as the engine reads it. */
export function readerOf(source: string): Reader {
  if (source === ".") return { ranges: BREAKS, invert: true }
  if (source[0] === "[") return classReader(source)
  // A backslash outside a class before one of `bBcxuk` or a digit never reaches here (`REFUSED`).
  if (source[0] === "\\")
    return { ranges: SETS[source[1]!] ?? one(CONTROLS[source[1]!] ?? source.charCodeAt(1)), invert: false }
  return { ranges: one(source.charCodeAt(0)), invert: false }
}

/** Whether the set `reader` reads the code unit `code`, folded as the engine folds it. */
export function reads(reader: Reader, code: number) {
  const group = folds().group[code]!
  if (group === -1) return inside(reader.ranges, code) !== reader.invert
  const members = folds().members
  for (let at = folds().start[group]!; at < folds().start[group + 1]!; at++)
    if (inside(reader.ranges, members[at]!)) return !reader.invert
  return reader.invert
}

/** The code units that fold as `code` does, itself among them, in order. */
export function folded(code: number) {
  const group = folds().group[code]!
  if (group === -1) return [code]
  return Array.from(folds().members.subarray(folds().start[group]!, folds().start[group + 1]!))
}

function one(code: number) {
  return [code, code + 1]
}

function inside(ranges: ReadonlyArray<number>, code: number) {
  let low = 0
  let high = ranges.length >> 1
  while (low < high) {
    const middle = (low + high) >> 1
    if (ranges[middle * 2 + 1]! <= code) low = middle + 1
    else high = middle
  }
  return low < ranges.length >> 1 && ranges[low * 2]! <= code
}

function complement(ranges: ReadonlyArray<number>) {
  const out: number[] = []
  const end = ranges.reduce((from, value, index) => {
    if (index % 2 === 1) return value
    if (value > from) out.push(from, value)
    return from
  }, 0)
  if (end < UNITS) out.push(end, UNITS)
  return out
}

// The ranges in order, those that touch or overlap made one.
function normalize(ranges: ReadonlyArray<number>) {
  const pairs = Array.from(
    { length: ranges.length >> 1 },
    (_, index) => [ranges[index * 2]!, ranges[index * 2 + 1]!] as const,
  )
  return pairs
    .toSorted((a, b) => a[0] - b[0])
    .reduce<number[]>((out, [from, to]) => {
      if (out.length > 0 && from <= out[out.length - 1]!) {
        out[out.length - 1] = Math.max(out[out.length - 1]!, to)
        return out
      }
      out.push(from, to)
      return out
    }, [])
}

// A class, read as the engine reads it without its `u` flag: its atoms and ranges, where a range with a class escape at
// either end (`[\d-z]`) is both ends and the `-`.
function classReader(source: string): Reader {
  const invert = source[1] === "^"
  const end = source.length - 1
  const ranges: number[] = []
  let at = invert ? 2 : 1
  while (at < end) {
    const left = classAtom(source, at)
    if (source[left.next] === "-" && left.next + 1 < end) {
      const right = classAtom(source, left.next + 1)
      if (left.code !== undefined && right.code !== undefined) ranges.push(left.code, right.code + 1)
      else ranges.push(...left.ranges, 45, 46, ...right.ranges)
      at = right.next
      continue
    }
    ranges.push(...left.ranges)
    at = left.next
  }
  return { ranges: normalize(ranges), invert }
}

// One atom of a class from `at`: the code unit it is (`code`) or the set of a class escape, and where the next starts.
function classAtom(source: string, at: number) {
  const unit = (code: number, next: number) => ({ code, ranges: one(code), next })
  if (source[at] !== "\\") return unit(source.charCodeAt(at), at + 1)
  const escaped = source[at + 1]!
  const set = SETS[escaped]
  if (set !== undefined) return { code: undefined, ranges: set, next: at + 2 }
  const control = escaped === "b" ? 8 : CONTROLS[escaped]
  if (control !== undefined) return unit(control, at + 2)
  if (escaped === "c") {
    // `\c` before a letter, a digit or `_` is that character's code modulo 32; before anything else the backslash is
    // itself, and the `c` the next atom.
    const letter = source.charCodeAt(at + 2)
    return /[A-Za-z0-9_]/.test(source[at + 2] ?? "") ? unit(letter % 32, at + 3) : unit(92, at + 1)
  }
  const digits = (count: number) =>
    /^[0-9A-Fa-f]+$/.test(source.slice(at + 2, at + 2 + count)) && at + 2 + count <= source.length - 1
  if (escaped === "x" && digits(2)) return unit(Number.parseInt(source.slice(at + 2, at + 4), 16), at + 4)
  if (escaped === "u" && digits(4)) return unit(Number.parseInt(source.slice(at + 2, at + 6), 16), at + 6)
  // An octal escape: up to three digits from `0` to `7` while the value stays below 256.
  const octal = /^[0-3][0-7]{0,2}|^[4-7][0-7]?/.exec(source.slice(at + 1, Math.min(at + 4, source.length - 1)))
  if (octal !== null) return unit(Number.parseInt(octal[0], 8), at + 1 + octal[0].length)
  return unit(source.charCodeAt(at + 1), at + 2)
}

// The engine's case folding without its `u` flag, which reads case from tables of its own, not always those of
// `toUpperCase`. Code units of one fold are a group; `group[c]` is the group of `c`, -1 for a code unit alone in its fold,
// and the members of group `g` are `members[start[g]]` up to `start[g + 1]`. A code unit can fold with another only when
// the runtime gives it a case, so each one with a case is asked of the engine once, against the others with a case.
// Worked out once, when a pattern is first compiled.
const foldTable: { table?: { readonly group: Int32Array; readonly start: Int32Array; readonly members: Int32Array } } =
  {}

function folds() {
  if (foldTable.table !== undefined) return foldTable.table
  const cased = new Set<number>()
  for (let code = 0; code < UNITS; code++) {
    const char = String.fromCharCode(code)
    const upper = char.toUpperCase()
    const lower = char.toLowerCase()
    if (upper === char && lower === char) continue
    cased.add(code)
    if (upper.length === 1) cased.add(upper.charCodeAt(0))
    if (lower.length === 1) cased.add(lower.charCodeAt(0))
  }
  const text = String.fromCharCode(...[...cased].toSorted((a, b) => a - b))
  const group = new Int32Array(UNITS).fill(-1)
  const start = [0]
  const members: number[] = []
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at)
    if (group[code] !== -1) continue
    const found = Array.from(text.matchAll(new RegExp(`[\\u${code.toString(16).padStart(4, "0")}]`, "gi")), (match) =>
      text.charCodeAt(match.index),
    )
    if (found.length < 2) continue
    found.forEach((member) => (group[member] = start.length - 1))
    members.push(...found)
    start.push(members.length)
  }
  foldTable.table = { group, start: Int32Array.from(start), members: Int32Array.from(members) }
  return foldTable.table
}

// --- The classes of a pattern ---
//
// The ends of every range of every set of the pattern cut the code units into spans, and a span's sets are those whose
// ranges hold it (a bit per set: its signature). A code unit alone in its fold reads as its span does. A fold group whose
// members are in different spans reads each set any of them is in, so its members take the union of their spans'
// signatures. Code units of one signature are one class, so a pattern has no more classes than its sets tell apart,
// whatever code units its subjects hold (class 7).

interface Classes {
  readonly alphabet: Alphabet
  // The signature of each class: `words` numbers each.
  readonly signatures: Int32Array
  readonly words: number
}

// The span of each code unit, written afresh by each pattern compiled.
const spanOf = new Int32Array(UNITS)

function classesOf(readers: ReadonlyArray<Reader>): Classes {
  const words = (readers.length + 31) >>> 5
  const cuts = Int32Array.from(new Set([0, UNITS, ...readers.flatMap((reader) => reader.ranges)])).sort()
  const spans = cuts.length - 1
  const index = (value: number) => {
    let low = 0
    let high = spans
    while (low < high) {
      const middle = (low + high) >> 1
      if (cuts[middle]! < value) low = middle + 1
      else high = middle
    }
    return low
  }
  // Each range sets its set's bit at its first span and clears it after its last; the signatures are then the running
  // sums (as exclusive or) from the first span on.
  const raw = new Int32Array((spans + 1) * words)
  readers.forEach((reader, set) => {
    for (let at = 0; at < reader.ranges.length; at += 2) {
      raw[index(reader.ranges[at]!) * words + (set >>> 5)]! ^= 1 << (set & 31)
      raw[index(reader.ranges[at + 1]!) * words + (set >>> 5)]! ^= 1 << (set & 31)
    }
  })
  for (let span = 1; span < spans; span++)
    for (let word = 0; word < words; word++) raw[span * words + word]! ^= raw[(span - 1) * words + word]!
  for (let span = 0; span < spans; span++) spanOf.fill(span, cuts[span]!, cuts[span + 1]!)
  const found = signatures(words)
  const spanClass = Int32Array.from({ length: spans }, (_, span) => found.id(raw, span * words))
  // The fold groups whose members are in different spans.
  const table = folds()
  const union = new Int32Array(words)
  const apart: number[] = []
  for (let group = 0; group + 1 < table.start.length; group++) {
    const first = spanOf[table.members[table.start[group]!]!]!
    let mixed = false
    for (let at = table.start[group]! + 1; at < table.start[group + 1]!; at++)
      if (spanOf[table.members[at]!] !== first) mixed = true
    if (!mixed) continue
    union.fill(0)
    for (let at = table.start[group]!; at < table.start[group + 1]!; at++)
      for (let word = 0; word < words; word++) union[word]! |= raw[spanOf[table.members[at]!]! * words + word]!
    const id = found.id(union, 0)
    for (let at = table.start[group]!; at < table.start[group + 1]!; at++) apart.push(table.members[at]!, id)
  }
  // The spans of the alphabet: each span of the cuts, with the members of a mixed group cut out of it as code units of
  // their own; spans of one class side by side are one.
  const order = Array.from({ length: apart.length >> 1 }, (_, at) => at).toSorted(
    (a, b) => apart[a * 2]! - apart[b * 2]!,
  )
  const starts: number[] = []
  const ids: number[] = []
  const put = (from: number, id: number) => {
    if (ids.length > 0 && ids[ids.length - 1] === id) return
    starts.push(from)
    ids.push(id)
  }
  const next = { at: 0 }
  for (let span = 0; span < spans; span++) {
    let from = cuts[span]!
    while (next.at < order.length && apart[order[next.at]! * 2]! < cuts[span + 1]!) {
      const code = apart[order[next.at]! * 2]!
      if (code > from) put(from, spanClass[span]!)
      put(code, apart[order[next.at]! * 2 + 1]!)
      from = code + 1
      next.at++
    }
    if (from < cuts[span + 1]!) put(from, spanClass[span]!)
  }
  const alphabet = {
    count: found.count(),
    low: new Int32Array(128),
    starts: Int32Array.from(starts),
    ids: Int32Array.from(ids),
  }
  for (let code = 0; code < 128; code++) alphabet.low[code] = search(alphabet, code)
  return { alphabet, signatures: found.all(), words }
}

// The class of each signature met, by a hash of its words.
function signatures(words: number) {
  const buckets = new Map<number, number[]>()
  const all: number[] = []
  return {
    id: (source: Int32Array, from: number) => {
      let hash = 0
      for (let word = 0; word < words; word++) hash = Math.imul(hash ^ source[from + word]!, 0x9e3779b1) | 0
      const bucket = buckets.get(hash)
      const known = bucket?.find((id) => {
        for (let word = 0; word < words; word++) if (all[id * words + word] !== source[from + word]) return false
        return true
      })
      if (known !== undefined) return known
      const id = all.length / words
      for (let word = 0; word < words; word++) all.push(source[from + word]!)
      if (bucket === undefined) buckets.set(hash, [id])
      else bucket.push(id)
      return id
    },
    count: () => all.length / words,
    all: () => Int32Array.from(all),
  }
}

/** The class of a code unit in a pattern's alphabet. */
function classOf(alphabet: Alphabet, code: number) {
  return code < 128 ? alphabet.low[code]! : search(alphabet, code)
}

function search(alphabet: Alphabet, code: number) {
  let low = 0
  let high = alphabet.starts.length - 1
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if (alphabet.starts[middle]! <= code) low = middle
    else high = middle - 1
  }
  return alphabet.ids[low]!
}

// --- The table of a pattern ---
//
// For each run and class, the bits of the run's characters that read the class. A set that reads more than half the code
// units (`.`, `[^/]`, `\S`) is listed by the classes it does not read, any other by those it reads, and each run keeps
// the bits of its sets of the first kind as its `rest`: so a row holds only the classes some set of the run sets apart,
// and a path pattern's table holds about one entry per character. A table of more than `limit` entries is not built.

/** The most entries a pattern's table may hold; a pattern that needs more is over the budget (`Pattern.over`). */
export const ENTRIES = 4_096

function tableOf(
  readers: ReadonlyArray<Reader>,
  classes: Classes,
  groups: ReturnType<typeof groupsOf>,
  runs: number,
  limit: number,
): Table | undefined {
  const words = classes.words
  const wide = readers.map((reader) => {
    const count = reader.ranges.reduce((sum, value, index) => sum + (index % 2 === 0 ? -value : value), 0)
    return (reader.invert ? UNITS - count : count) > UNITS / 2
  })
  // A set's bit in a signature says that one of the set's code units folds like the class; the set reads the class when
  // that differs from `invert`, and lists it when that differs from `wide`.
  const flip = new Int32Array(words)
  readers.forEach((reader, set) => {
    if (reader.invert !== wide[set]) flip[set >>> 5]! |= 1 << (set & 31)
  })
  const runOf = new Int32Array(groups.set.length)
  for (let run = 0; run < runs; run++) runOf.fill(run, groups.start[run]!, groups.start[run + 1]!)
  const bySet = Map.groupBy(
    groups.set.map((set, group) => ({ set, group })),
    (item) => item.set,
  )
  const rest = new Int32Array(runs)
  groups.set.forEach((set, group) => {
    if (wide[set]) rest[runOf[group]!]! |= groups.mask[group]!
  })
  const entries = { run: [] as number[], id: [] as number[], read: [] as number[], unread: [] as number[] }
  const last = new Int32Array(runs).fill(-1)
  const slot = new Int32Array(runs)
  for (let id = 0; id < classes.alphabet.count; id++)
    for (let word = 0; word < words; word++) {
      let listed = classes.signatures[id * words + word]! ^ flip[word]!
      while (listed !== 0) {
        const set = word * 32 + 31 - Math.clz32(listed & -listed)
        listed &= listed - 1
        for (const item of bySet.get(set) ?? []) {
          const run = runOf[item.group]!
          if (last[run] !== id) {
            if (entries.run.length >= limit) return undefined
            last[run] = id
            slot[run] = entries.run.length
            entries.run.push(run)
            entries.id.push(id)
            entries.read.push(0)
            entries.unread.push(0)
          }
          if (wide[set]) entries.unread[slot[run]!]! |= groups.mask[item.group]!
          else entries.read[slot[run]!]! |= groups.mask[item.group]!
        }
      }
    }
  // The entries by run, each run's in the order of their classes.
  const rowStart = new Int32Array(runs + 1)
  entries.run.forEach((run) => rowStart[run + 1]!++)
  for (let run = 0; run < runs; run++) rowStart[run + 1] = rowStart[run + 1]! + rowStart[run]!
  const at = rowStart.slice(0, runs)
  const rowClass = new Int32Array(entries.run.length)
  const rowBits = new Int32Array(entries.run.length)
  entries.run.forEach((run, entry) => {
    rowClass[at[run]!] = entries.id[entry]!
    rowBits[at[run]!++] = entries.read[entry]! | (rest[run]! & ~entries.unread[entry]!)
  })
  return { rest, rowStart, rowClass, rowBits }
}

function later(readers: ReadonlyArray<Reader>, classes: Classes, groups: ReturnType<typeof groupsOf>, runs: number) {
  return () => tableOf(readers, classes, groups, runs, Number.POSITIVE_INFINITY)!
}

// The bits of `run` that read class `id`.
function bitsOf(table: Table, run: number, id: number) {
  let low = table.rowStart[run]!
  let high = table.rowStart[run + 1]!
  while (low < high) {
    const middle = (low + high) >> 1
    const known = table.rowClass[middle]!
    if (known === id) return table.rowBits[middle]!
    if (known < id) low = middle + 1
    else high = middle
  }
  return table.rest[run]!
}

// --- Which places a later loop can stand in for ---
//
// A place inside a choice is dropped while a later loop of the same choice is live when whatever the place can read
// before it reaches the loop, the loop can read too and stay a loop: for `[^/]*` (a `name` loop) text with no `/`, for
// `(?:\/[^\/]+)*` (a `parts` loop, live after a character of a part) text with no `//` that does not end in `/`. That
// text is checked on a two-state machine (`A`: anything may follow; `B`: after a `/`, a character but `/` must follow);
// a part of the choice is a function from the states it may start in to the states it may end in, `NOWHERE` for text
// the loop cannot read.

type Kind = "name" | "parts"
// Where `A`, `B` and `NOWHERE` go.
type Transfer = readonly [number, number, number]

const A = 1
const B = 2
const NOWHERE = 4
const SAME: Transfer = [A, B, NOWHERE]
const NONE: Transfer = [0, 0, 0]
const apply = (transfer: Transfer, states: number) =>
  (states & A ? transfer[0] : 0) | (states & B ? transfer[1] : 0) | (states & NOWHERE ? transfer[2] : 0)
const then = (first: Transfer, next: Transfer): Transfer => [
  apply(next, first[0]),
  apply(next, first[1]),
  apply(next, first[2]),
]
const union = (a: Transfer, b: Transfer): Transfer => [a[0] | b[0], a[1] | b[1], a[2] | b[2]]
const star = (body: Transfer) => {
  let all = SAME
  for (;;) {
    const more = union(all, then(all, body))
    if (more[0] === all[0] && more[1] === all[1] && more[2] === all[2]) return all
    all = more
  }
}

// What a character but `/` does, what `/` does, and what the parts the library writes most do, worked out once.
const symbolsOf = (other: Transfer, slash: Transfer) => ({
  other,
  slash,
  any: union(other, slash),
  // `[^/]*` and `[^/]+`.
  loop: star(other),
  names: then(other, star(other)),
})
const symbols: Record<Kind, ReturnType<typeof symbolsOf>> = {
  name: symbolsOf([A, A, NOWHERE], [NOWHERE, NOWHERE, NOWHERE]),
  parts: symbolsOf([A, A, NOWHERE], [B, NOWHERE, NOWHERE]),
}

function loopKind(node: Node): Kind | undefined {
  if (node.kind !== "repeat" || node.min !== 0 || !node.many) return undefined
  if (node.node.kind === "char" && NAME.has(node.node.source)) return "name"
  return same(node.node, PARTS) ? "parts" : undefined
}

// What a `(?:\/[^\/]+)*` loops over: a `/`, then a character but `/` and as many more as follow.
const PARTS: Node = {
  kind: "seq",
  items: [
    { kind: "char", source: "\\/" },
    { kind: "repeat", node: { kind: "char", source: "[^\\/]" }, min: 1, many: true },
  ],
}

// The lowest instruction from which every place up to the loop of `items[index]` is one the loop stands in for. The walk
// goes back from the loop to the loop of the same kind before it; once that loop is taken, so is every place it stands
// in for (`lows`, by item), since what it can wait for the later loop can too. Each part is walked once per kind.
function reach(items: ReadonlyArray<Item>, index: number, kind: Kind, lows: ReadonlyMap<number, number>) {
  let after = SAME
  let low = items[index]!.first
  for (let at = index - 1; at >= 0; at--) {
    const item = items[at]!
    const rests = restsOf(item.node, kind)
    if (rests === undefined || rests.some((rest) => (apply(after, apply(rest, A)) & ~A) !== 0)) return low
    low = item.first
    after = then(transfer(item.node, kind), after)
    if (loopKind(item.node) === kind) return Math.min(low, lows.get(at) ?? low)
  }
  return low
}

// For each place of a part where a character is read, what the part reads from there on; nothing for a part whose
// places this does not follow.
function restsOf(node: Node, kind: Kind): Transfer[] | undefined {
  if (node.kind === "start") return []
  if (node.kind === "char") return [transfer(node, kind)]
  if (node.kind !== "repeat") return undefined
  if (node.node.kind === "char") {
    const one = transfer(node.node, kind)
    return [node.many ? then(one, star(one)) : one]
  }
  if (loopKind(node) !== "parts") return undefined
  const loop = transfer(node, kind)
  return [then(then(symbols[kind].slash, symbols[kind].names), loop), then(symbols[kind].names, loop)]
}

function transfer(node: Node, kind: Kind): Transfer {
  if (node.kind === "start") return SAME
  if (node.kind === "char") {
    // A class reads `/` when its set holds it, and anything else unless it is the `/` itself.
    const slash = reads(readerOf(node.source), 47)
    const other = node.source !== "\\/" && node.source !== "/"
    return other ? (slash ? symbols[kind].any : symbols[kind].other) : slash ? symbols[kind].slash : NONE
  }
  if (node.kind === "seq") return node.items.reduce((all, item) => then(all, transfer(item, kind)), SAME)
  if (node.kind === "alt") return node.options.reduce((all, option) => union(all, transfer(option, kind)), NONE)
  if (node.node.kind === "char" && NAME.has(node.node.source))
    return node.many ? (node.min === 1 ? symbols[kind].names : symbols[kind].loop) : union(SAME, symbols[kind].other)
  const body = transfer(node.node, kind)
  if (!node.many) return union(SAME, body)
  return node.min === 1 ? then(body, star(body)) : star(body)
}

// --- Running the automaton ---

/**
 * How many steps checks have taken since the process started: each character looked up in a kept state or worked out
 * (each place of the list read, each way followed from a place, each live loop tested against each place, each place
 * hashed and compared when a state is kept), each code unit of the subject scanned and marked, each pattern whose kept
 * states are let go at `HELD`, each code unit a literal folds and compares (`fold`, `literal`), and the steps
 * `PathRules.list` takes around them (`spend`). The halving that finds a class's bits in a place's row (`bitsOf`) is
 * part of reading the place and is not counted apart. The loop of `PermissionMatch.last` that visits each rule once and
 * compares its action, and a legacy rule's wildcard, are not counted. `test/permission/rules-deadline.test.ts` pins the
 * exact count of one check in "the counter counts every step of a check" and "the counter counts every step of a list",
 * and a budget for each family of checks it runs (class 7).
 */
export const work = () => room.work

/** Counts `steps` in `work`: the steps `PathRules.list` takes around the engine for a check (class 7). */
export function spend(steps: number) {
  room.work += steps
}

/**
 * `text` with each code unit written as the first code unit that folds as it does (`folded`), so two texts are equal
 * once folded exactly when the engine's `i` flag reads each character of one as the character of the other. Each code
 * unit is a step of `work`.
 */
export function fold(text: string) {
  const table = folds()
  room.work += text.length
  return Array.from({ length: text.length }, (_, at) => {
    const group = table.group[text.charCodeAt(at)]!
    return group === -1 ? text[at]! : String.fromCharCode(table.members[table.start[group]!]!)
  }).join("")
}

/**
 * For each folder above `subject` and then for `subject` itself (as `hits` lists them), whether it is the place `key`
 * names, both folded (`fold`) and relative to one root. A key that ends in `/` names a folder: the level that is that
 * folder, and the subject when it is the folder itself. Any other key names the subject alone. Only a level as long as
 * the key is compared, and no further than the subject goes, so a check counts a step for each code unit and each level
 * of the subject, and one for each code unit of the key it compares, at most the subject's length and one, however long
 * the key is (`work`, class 7; `test/permission/rules-deadline.test.ts` "the counter counts every step of a check" and
 * "a literal of 100,000 characters").
 */
export function literal(key: string, subject: string) {
  const ends = levels(subject)
  room.work += subject.length + ends.length + Math.min(key.length, subject.length + 1)
  const folder = key.endsWith("/")
  // A level above the subject ends in `/`, so only a folder's key can be one.
  return ends.map((end) =>
    end === subject.length
      ? subject.length === key.length - (folder ? 1 : 0) && key.startsWith(subject)
      : end === key.length && subject.slice(0, end) === key,
  )
}

// Where each level of `subject` ends: after each `/`, and at its end.
function levels(subject: string) {
  const ends: number[] = []
  for (let at = subject.indexOf("/"); at !== -1; at = subject.indexOf("/", at + 1)) ends.push(at + 1)
  ends.push(subject.length)
  return ends
}

/**
 * The units every pattern's kept states hold together: a state counts two and two per run live in it, a way from one
 * state to the next by a class two. When keeping a state would pass `HELD`, every pattern that keeps states lets them
 * go first (class 7). `test/permission/rules-deadline.test.ts` pins that the units stay at or under `HELD` for 1,000
 * patterns each led through six names ("the states every pattern keeps stay under one cap"), and that every other
 * pattern's states go ("what each pattern keeps is counted once, and passing the cap lets every other pattern's go").
 */
export const cached = () => held.units

/** The most units the kept states of every pattern hold together (`cached`). */
export const HELD = 65_536

/** How many patterns keep states, each listed once until the cap lets them all go (`cached`). */
export const holders = () => held.caches.length

// The units kept, and the caches that keep them.
const held = { units: 0, caches: [] as Cache[] }

function hold(cache: Cache, units: number) {
  if (held.units + units > HELD) {
    room.work += held.caches.length
    held.caches.forEach((each) => {
      each.states = new Map()
      each.kept = 0
      each.units = 0
      each.held = false
      each.first = undefined
    })
    held.caches = []
    held.units = 0
  }
  if (!cache.held) {
    cache.held = true
    held.caches.push(cache)
  }
  cache.units += units
  held.units += units
}

/**
 * For each folder above `subject` (`a/`, `a/b/`, …) and then for `subject` itself, whether `pattern` matches it, as the
 * library tests each in turn. `subject` is relative, with `/` between its parts.
 */
export function hits(pattern: Pattern, subject: string) {
  // `free[at]` and `bound[at]`: a choice of the expression without the end, or the one with it before its end, matches a
  // part of the subject that ends before character `at`.
  const free = new Uint8Array(subject.length + 1)
  const bound = new Uint8Array(subject.length + 1)
  const ends = levels(subject)
  // The scan for `/`, the two marks cleared and searched, and the levels.
  room.work += subject.length + 4 * (subject.length + 1) + ends.length
  // A pattern that needs more characters, or more `/`, than the subject has matches none of it.
  if (subject.length >= pattern.min && ends.length > pattern.slashes) {
    pattern.program.table ??= pattern.program.later!()
    walk(pattern.program, subject, free, bound)
  }
  // With no end, a match anywhere in the text tested is one.
  const firstFree = free.indexOf(1)
  const firstBound = bound.indexOf(1)
  return ends.map((length) => {
    if (firstFree !== -1 && firstFree <= length) return true
    if (pattern.end === "end") return bound[length] === 1
    if (pattern.end === "tail") return bound[length] === 1 || (subject[length - 1] === "/" && bound[length - 1] === 1)
    return firstBound !== -1 && firstBound <= length
  })
}

// Reads the subject a character at a time, from state to state, working out a state the first time it is reached. A
// subject that meets more new states than `FRESH` reads on without keeping any more (`read` to its end), so a check
// keeps at most `FRESH` new states (`test/permission/rules-deadline.test.ts` "a check keeps at most 16 new states, and
// a pattern at most 128").
function walk(program: Program, subject: string, free: Uint8Array, bound: Uint8Array) {
  fit(program)
  let state = program.cache.first ?? start(program)
  let fresh = 0
  for (let at = 0; ; at++) {
    room.work++
    if (state.free) free[at] = 1
    if (state.bound) bound[at] = 1
    if (at === subject.length || (state.runs.length === 0 && !program.restarts)) return
    const id = classOf(program.alphabet, subject.charCodeAt(at))
    const known = state.next?.get(id)
    if (known !== undefined) {
      state = known
      continue
    }
    if (fresh++ === FRESH) return void read(program, subject, at, subject.length, state, free, bound)
    const next = keep(program, read(program, subject, at, at + 1, state, free, bound))
    state.next ??= new Map()
    state.next.set(id, next)
    hold(program.cache, 2)
    state = next
  }
}

// The state at the first character: the places reachable from the start, where a `^` lets a match through.
function start(program: Program) {
  const state = keep(program, read(program, "", -1, 0, undefined, UNMARKED, UNMARKED))
  program.cache.first = state
  return state
}

/**
 * Reads the characters of `subject` from `from` up to `to` with the places of `state`, keeping no state, and gives the
 * length of the list it ends with, in `room.runs` and `room.bits`. Each character's places go on from the places before
 * it: each place that reads it goes on, a match may start again, as `RegExp.test` tries each character, and each place
 * that a live loop stands in for (`Loop`) is left out. From -1 (with no state) it reads nothing and gives the places at
 * the first character, where a `^` lets a match through. One function works out every list, so a check runs one piece
 * of code whether it keeps states or not.
 */
function read(
  program: Program,
  subject: string,
  from: number,
  to: number,
  state: State | undefined,
  free: Uint8Array,
  bound: Uint8Array,
) {
  const table = program.table!
  const runStart = program.runStart
  const runLength = program.runLength
  const head = program.head
  const follow = program.follow
  const followBits = program.followBits
  const followStart = program.followStart
  const ends = program.ends
  const key = program.key
  const loops = program.loops
  const restartAt = followStart[runStart.length]!
  const restart = followStart[runStart.length + 1]! - restartAt
  const placed = room.placed
  const marks = room.marks
  const loopMarks = room.loopMarks
  const loopBits = room.loopBits
  const live = room.live
  // The list read (`runs`, `bits`, the first `length`) and the list written (`list`, `listBits`), which the next
  // character reads.
  let runs = room.runs
  let bits = room.bits
  let list = room.list
  let listBits = room.listBits
  let length = 0
  if (state !== undefined) {
    runs.set(state.runs)
    bits.set(state.bits)
    length = state.runs.length
  }
  // A class whose character left the list as it was, and whether a choice ended there: another character of that class
  // leaves it so again (a long name of one class after places that all read it, such as a run of classes after a `*`).
  let steady = -1
  let steadyEnds = 0
  let work = 0
  for (let at = from; at < to && (at === -1 || length > 0 || program.restarts); at++) {
    work++
    const id = at === -1 ? -1 : classOf(program.alphabet, subject.charCodeAt(at))
    if (id === steady && id !== -1) {
      if ((steadyEnds & 1) !== 0) free[at + 1] = 1
      if ((steadyEnds & 2) !== 0) bound[at + 1] = 1
      continue
    }
    const stamp = ++room.stamp
    let count = 0
    let met = 0
    // The places of a match that starts again at this character are the same at every character, so they are read here
    // as if they were in the list (`again` of them, before it), and never kept in it; at the first character the list
    // holds them too.
    const again = at === -1 ? 0 : restart
    for (let index = 0; index <= again + length; index++) {
      work++
      // Past the list, the expression's start: at the first character the places it reaches, and at any other whether a
      // choice ends where a match starts again.
      if (index === again + length && at !== -1) {
        met |= ends[runStart.length]!
        continue
      }
      let source = runStart.length + 1
      if (index < again + length) {
        const run = index < again ? follow[restartAt + index]! : runs[index - again]!
        const read = (index < again ? followBits[restartAt + index]! : bits[index - again]!) & bitsOf(table, run, id)
        if (read === 0) continue
        const size = runLength[run]!
        // A place goes on to the next character of its run, and one at its end past it; a head that reads also stays.
        const on = ((read << 1) | (read & head[run]!)) & ((1 << size) - 1)
        if (on !== 0) {
          if (marks[run] === stamp) placed[run] = placed[run]! | on
          else {
            marks[run] = stamp
            placed[run] = on
            list[count++] = run
          }
        }
        if ((read & (1 << (size - 1))) === 0) continue
        source = run
      }
      // What `source` reaches without reading a character (`Program.follow`).
      met |= ends[source]!
      const last = followStart[source + 1]!
      work += last - followStart[source]!
      for (let place = followStart[source]!; place < last; place++) {
        const next = follow[place]!
        if (marks[next] === stamp) placed[next] = placed[next]! | followBits[place]!
        else {
          marks[next] = stamp
          placed[next] = followBits[place]!
          list[count++] = next
        }
      }
    }
    // The loops live in the list written: a loop's characters each begin a run, so a loop is live once the first place
    // of each of its runs is.
    let alive = 0
    // This pass, and the next one over the list written.
    work += 2 * count
    for (let index = 0; index < count; index++) {
      const run = list[index]!
      const mark = key[run]!
      if (mark < 0 || (placed[run]! & 1) === 0) continue
      const loop = mark >> 1
      loopBits[loop] = (loopMarks[loop] === stamp ? loopBits[loop]! : 0) | (1 << (mark & 1))
      loopMarks[loop] = stamp
      if (loopBits[loop] === loops[loop]!.need) live[alive++] = loop
    }
    // The list written without the places the live loops stand in for, and whether it is the list read. Place `bit` of a
    // run is its instruction `runStart + bit`, one more past a head's jump.
    let kept = 0
    let same = true
    for (let index = 0; index < count; index++) {
      const run = list[index]!
      let left = placed[run]!
      if (alive > 0) {
        const first = runStart[run]!
        const skip = head[run]!
        for (let each = 0; each < alive && left !== 0; each++) {
          work++
          const loop = loops[live[each]!]!
          const lower = Math.max(loop.low - first - skip, skip)
          const upper = Math.min(loop.start - first - skip, runLength[run]!)
          if (lower < upper) left &= ~(((1 << (upper - lower)) - 1) << lower)
          if (skip === 1 && first >= loop.low && first < loop.start) left &= ~1
        }
        placed[run] = left
        if (left === 0) continue
      }
      if (runs[kept] !== run || bits[kept] !== left) same = false
      list[kept] = run
      listBits[kept++] = left
    }
    if (at !== -1) {
      if ((met & 1) !== 0) free[at + 1] = 1
      if ((met & 2) !== 0) bound[at + 1] = 1
    }
    steady = same && kept === length ? id : -1
    steadyEnds = met
    const read = runs
    const readBits = bits
    runs = list
    bits = listBits
    list = read
    listBits = readBits
    length = kept
  }
  room.runs = runs
  room.bits = bits
  room.list = list
  room.listBits = listBits
  room.work += work
  room.met = steadyEnds
  return length
}

// Where the state at the first character marks no end: it reads no character.
const UNMARKED = new Uint8Array(0)

// Room the machine reuses from one call to the next; a call never runs inside another. Two lists of live runs (`runs`
// and `list`, with the bits live in each in `bits` and `listBits`), which `read` reads and writes in turn; while it
// writes one, `placed` holds the bits of each run (by run) and `marks` the mark of the list a run is in (by run). The
// marks are stamps that only grow, held as doubles: they stay exact for 2^53 lists, more than any process makes, so no
// mark is ever cleared. `met` says whether a choice of the expression without the end (1), or the one with it (2), ends
// at the last list written.
const room = {
  runs: new Int32Array(0),
  bits: new Int32Array(0),
  list: new Int32Array(0),
  listBits: new Int32Array(0),
  placed: new Int32Array(0),
  marks: new Float64Array(0),
  loopMarks: new Float64Array(0),
  loopBits: new Int32Array(0),
  live: new Int32Array(0),
  stamp: 0,
  work: 0,
  met: 0,
}

function fit(program: Program) {
  const runs = program.runStart.length
  if (room.runs.length < runs) {
    room.runs = new Int32Array(runs)
    room.bits = new Int32Array(runs)
    room.list = new Int32Array(runs)
    room.listBits = new Int32Array(runs)
    room.placed = new Int32Array(runs)
    room.marks = new Float64Array(runs)
  }
  const loops = program.loops.length
  if (room.loopMarks.length < loops) {
    room.loopMarks = new Float64Array(loops)
    room.loopBits = new Int32Array(loops)
    room.live = new Int32Array(loops)
  }
}

// The state the list `read` ended with is (the first `count` of `room.runs`), kept with the program so the next time it
// is reached it is read, not worked out again.
function keep(program: Program, count: number) {
  const stamp = room.stamp
  const list = room.runs
  const bits = room.bits
  const free = (room.met & 1) !== 0
  const bound = (room.met & 2) !== 0
  // A hash that does not depend on the order of the list, and a state that is the list when each of its runs is in the
  // list (`room.marks`) with the same bits. The bits are in the hash, so the states of one long name after a `*`, which
  // differ only in their bits, do not share a bucket; checking them again only guards against two lists that collide.
  let hash = (free ? 1 : 0) | (bound ? 2 : 0) | (count << 2)
  // The hash, and the copy kept when no state is the list.
  room.work += 2 * count
  for (let index = 0; index < count; index++)
    hash = (hash + Math.imul(Math.imul(list[index]! + 1, 0x9e3779b1) ^ bits[index]!, 0x85ebca6b)) | 0
  const cache = program.cache
  for (const state of cache.states.get(hash) ?? []) {
    room.work++
    if (state.free !== free || state.bound !== bound || state.runs.length !== count) continue
    room.work += count
    let index = 0
    while (
      index < count &&
      room.marks[state.runs[index]!] === stamp &&
      room.placed[state.runs[index]!] === state.bits[index]
    )
      index++
    if (index === count) return state
  }
  // A program keeps a bounded number of states: once it holds `STATES`, it lets them all go and starts again.
  if (cache.kept >= STATES) {
    cache.states = new Map()
    cache.kept = 0
    cache.first = undefined
    held.units -= cache.units
    cache.units = 0
  }
  const runs: number[] = []
  const live: number[] = []
  for (let index = 0; index < count; index++) {
    runs.push(list[index]!)
    live.push(bits[index]!)
  }
  const state: State = { runs, bits: live, free, bound, next: undefined }
  hold(cache, 2 + 2 * count)
  const bucket = cache.states.get(hash)
  if (bucket === undefined) cache.states.set(hash, [state])
  else bucket.push(state)
  cache.kept++
  return state
}
