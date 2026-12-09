export * as Gitignore from "./gitignore.js"

// A `.gitignore` pattern means what `ignore` 7.0.5 makes of it (D1): the library writes a regular expression for the
// pattern and tests a path with it. Both steps cost more than linear time, and both would run on the event loop
// (class 7): writing the expression runs replacers that backtrack (a 1 KB pattern takes milliseconds, a list of them
// seconds), and the engine backtracks when it tests (`*.*.*.*.*.*.*.*.x` against one long name runs for minutes). So this
// writes the expression the library writes, each replacer in one pass over the text, and runs it as an automaton that
// keeps one set of places in the expression per character of the path (a Pike machine). Four things keep that work
// small for the loops the library writes: repeats of one loop side by side are one loop; a place is dropped while a later
// loop that can wait for anything it reads is live; the places in a run of plain characters are the bits of one number;
// and a pattern that needs more characters, or more `/`, than the path has is not run. They do not reach a choice or a
// loop a person writes (`Pattern.bounded`), which `PathRules` never runs. Each set of places is kept with the pattern
// once worked out (`State`), so a path that comes back to places it was at costs one look-up per character. A character
// of the path is asked of the engine once per tester of the expression, outside ASCII as well as in it (`matches`), and
// a run asks only the testers of its live places, each once (`reads`).
// `test/permission/rules-differential.test.ts` compares each expression with the library's and each result with the
// library's own; `test/permission/rules-deadline.test.ts` times the shapes and generated lists.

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
   * library writes for `*`, `?`, `**` and the start of a part, each a loop that `drop` can stand in for or one it needs
   * not. Another comes from an escaped backslash before `|`, `(`, `)`, `*` or `+` (`a\\|b` is the name `a\` or the name
   * `b`), or from a `*` after a `[` that is not closed before it (the class then takes in the `[^\/` written for the `*`,
   * and loops), and its places are ones no later loop stands in for: each choice of the whole expression starts again at
   * every character, so 1,000 rules of 100 choices took seconds a check (class 7). `PathRules` never runs a pattern that
   * is not bounded (`PathRules.over`).
   */
  readonly bounded: boolean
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

// The automaton: `code[pc]` is what the instruction does; for a character `x` is its tester, for a choice `x` and `y` are
// where it goes, for a jump `x`, and for the end of a choice of the whole expression `x` is 1 when the end belongs to it.
// Characters that follow one another with no other way in are run together, up to `RUN` of them (`run`, `runStart`,
// `runLength`): the places live in a run are the bits of one number, so a long name after a `*`, which a match may have
// started at many of its characters, costs one step per character, not one per place. `key[run]` marks a run of one
// character that shows a loop live (`loops`): the loop's index times two, plus which of its two characters it is. `x`,
// `y` and `run` hold numbers no larger than the count of instructions, so they take two bytes each below 32,768 of them,
// which keeps the automata of a list of 1,000 long rules small (class 7).
interface Program {
  readonly code: Uint8Array
  readonly x: Int16Array | Int32Array
  readonly y: Int16Array | Int32Array
  readonly testers: ReadonlyArray<Tester>
  readonly run: Int16Array | Int32Array
  readonly runStart: Int32Array
  readonly runLength: Int32Array
  // The testers of each run, each once, with the bits of the run's characters it is the tester of: those of run `r` are
  // `[groupStart[r], groupStart[r + 1])`. A run of one character repeated (`?` or `é` many times) asks one tester.
  readonly groupStart: Int32Array
  readonly groupTester: Int32Array
  readonly groupMask: Int32Array
  // For each run, the bits of its characters that read an ASCII character, filled as each is first asked.
  readonly reads: Array<Int32Array | undefined>
  readonly other: Other
  readonly key: Int32Array
  readonly loops: ReadonlyArray<Loop>
  // Whether a match can begin after the first character; when none can and nothing is live, the rest is not read.
  readonly restarts: boolean
  readonly cache: Cache
}

// What the runs answered for characters outside ASCII, of which a subject can hold more than a table by code could:
// `slots` gives the place of a run and a code (`run * 65_536 + code`) in `known` (the bits asked so far, only ever those
// live when it was asked) and `bits` (those of them that read the character). It holds at most `OTHER`, and lets all go
// when it is full, so the characters of the subjects a pattern meets cannot grow it without limit.
interface Other {
  readonly slots: Map<number, number>
  known: Int32Array
  bits: Int32Array
}

// The places live at a character, as met so far, by a hash of what they are (`State`), how many there are, and the
// places live at the first character of a subject. A pattern keeps at most `STATES`: when that many are kept, all go.
interface Cache {
  states: Map<number, State[]>
  kept: number
  first: State | undefined
}

// What is live at one character of a subject after the one before it is read: the runs and their bits, and whether a
// choice of the expression without the end, or the one with it, ends there. `next` is the state after a character, by its
// code, filled as each is first read. The same places always go on alike, so a subject that comes back to places it was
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

interface Tester {
  readonly regex: RegExp
  // 1 for a match, 2 for none, 0 for not asked yet.
  readonly ascii: Uint8Array
  // The answers for characters outside ASCII, by code, as asked: at most `OTHER`, all let go when that many are kept.
  readonly other: Map<number, boolean>
  // The last character outside ASCII it was asked about (-1 for none) and its answer: the runs of a pattern ask a tester
  // about the same character in turn.
  last: number
  answer: boolean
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
  return {
    negative: written.negative,
    min: Math.min(...options.map((option) => least(option, () => 1))),
    slashes: Math.min(...options.map((option) => least(option, (source) => (source === "\\/" ? 1 : 0)))),
    end,
    program: program(options),
    bounded: options.length === 1 && items(options[0]!).every(fromLibrary),
  }
}

// Whether a part of the expression is one the library writes for `*`, `?`, `**` and the start of a part: a character, a
// `^`, `(?:^|\/)`, a loop of any character but `/` (`[^/]*`, `[^/]+`) or of any character (the `.+` of a trailing
// `/**`), the `(?:\/[^\/]+)*` of a `/**/` and the `(?:.*\/)?` of a leading `**/`. Any other choice or loop is one a
// person wrote: a loop of a backslash (`\\*`, `\\+`) or of a class that took in the library's `[^\/`, or a choice.
function fromLibrary(node: Node) {
  if (node.kind === "alt") return node.options.length === 2 && node.options.every((option, at) => same(option, PART[at]!))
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
        out[out.length - 1] = { kind: "repeat", node: last.node, min: last.min === 1 || item.min === 1 ? 1 : 0, many: true }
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
  const testers: Tester[] = []
  const indexes = new Map<string, number>()
  const tester = (source: string) => {
    const known = indexes.get(source)
    if (known !== undefined) return known
    indexes.set(source, testers.length)
    testers.push(testerOf(source))
    return testers.length - 1
  }
  const choices = options.map((option, index) => {
    const last = index === options.length - 1
    const split = last ? undefined : { code: SPLIT, x: ops.length + 1, y: 0 }
    if (split !== undefined) ops.push(split)
    const items = (option.kind === "seq" ? option.items : [option]).map((node) => {
      const first = ops.length
      emit(node, ops, tester)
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
      // The loop's characters, each a run of its own: `[^/]` of a `[^/]*`; the `\/` and the `[^\/]` of a
      // `(?:\/[^\/]+)*`.
      key[runs.of[item.first + 1]!] = at * 2
      if (kind === "parts") key[runs.of[item.first + 2]!] = at * 2 + 1
    })
  })
  return {
    code: new Uint8Array(ops.map((op) => op.code)),
    x: small(ops.map((op) => op.x)),
    y: small(ops.map((op) => op.y)),
    testers,
    run: small(Array.from(runs.of)),
    runStart: new Int32Array(runs.start),
    runLength: new Int32Array(runs.length),
    groupStart: new Int32Array(groups.start),
    groupTester: new Int32Array(groups.tester),
    groupMask: new Int32Array(groups.mask),
    reads: runs.start.map(() => undefined),
    other: { slots: new Map(), known: new Int32Array(0), bits: new Int32Array(0) },
    key,
    loops,
    restarts: restarts(ops),
    cache: { states: new Map(), kept: 0, first: undefined },
  }
}

// Numbers that are each at most their count, two bytes each when that fits.
const small = (values: ReadonlyArray<number>) =>
  values.length < 32_768 ? new Int16Array(values) : new Int32Array(values)

// The runs of characters: a character starts one when it can be reached otherwise than from the character before it, or
// when the run before it is full. `of[pc]` is the run a character starts, -1 for any other instruction.
function runsOf(ops: ReadonlyArray<Op>) {
  const entered = new Uint8Array(ops.length + 1)
  entered[0] = 1
  ops.forEach((op, pc) => {
    if (op.code === SPLIT) entered[op.x] = entered[op.y] = 1
    if (op.code === JUMP) entered[op.x] = 1
    if (op.code !== CHAR) entered[pc + 1] = 1
  })
  const of = new Int32Array(ops.length).fill(-1)
  const start: number[] = []
  const length: number[] = []
  ops.forEach((op, pc) => {
    if (op.code !== CHAR) return
    const last = start.length - 1
    if (entered[pc] === 1 || length[last] === RUN) {
      of[pc] = start.length
      start.push(pc)
      length.push(1)
      return
    }
    length[last] = length[last]! + 1
  })
  return { of, start, length }
}

// For each run, its testers, each once, with the bits of the characters each is the tester of.
function groupsOf(ops: ReadonlyArray<Op>, runs: ReturnType<typeof runsOf>) {
  const start: number[] = []
  const tester: number[] = []
  const mask: number[] = []
  runs.start.forEach((first, run) => {
    start.push(tester.length)
    const at = new Map<number, number>()
    Array.from({ length: runs.length[run]! }, (_, bit) => ops[first + bit]!.x).forEach((x, bit) => {
      const known = at.get(x)
      if (known !== undefined) return void (mask[known] = mask[known]! | (1 << bit))
      at.set(x, tester.length)
      tester.push(x)
      mask.push(1 << bit)
    })
  })
  start.push(tester.length)
  return { start, tester, mask }
}

// The tree as instructions, each `char` reading one character and going on to the next instruction.
function emit(node: Node, ops: Op[], tester: (source: string) => number) {
  if (node.kind === "char") return void ops.push({ code: CHAR, x: tester(node.source), y: 0 })
  if (node.kind === "start") return void ops.push({ code: START, x: 0, y: 0 })
  if (node.kind === "seq") return node.items.forEach((item) => emit(item, ops, tester))
  if (node.kind === "alt") {
    const jumps = node.options.slice(0, -1).map((option) => {
      const split = { code: SPLIT, x: ops.length + 1, y: 0 }
      ops.push(split)
      emit(option, ops, tester)
      const jump = { code: JUMP, x: 0, y: 0 }
      ops.push(jump)
      split.y = ops.length
      return jump
    })
    emit(node.options.at(-1)!, ops, tester)
    return jumps.forEach((jump) => (jump.x = ops.length))
  }
  if (node.min === 1) {
    const top = ops.length
    emit(node.node, ops, tester)
    return void ops.push({ code: SPLIT, x: top, y: ops.length + 1 })
  }
  const top = ops.length
  const split = { code: SPLIT, x: top + 1, y: 0 }
  ops.push(split)
  emit(node.node, ops, tester)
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

// What one character of the expression matches, asked of the engine itself with the library's flag (so case is folded
// as the library folds it), once per source, and for each character once per character (class 7: a subject of one
// character outside ASCII, asked again at each place, cost a list of 1,000 long rules half a second a check). Testers
// are shared by every pattern; the table is emptied when it fills, which costs only a new tester for a source seen again.
const shared = new Map<string, Tester>()
const OTHER = 1_024

function testerOf(source: string) {
  const known = shared.get(source)
  if (known !== undefined) return known
  if (shared.size >= 4_096) shared.clear()
  const made = {
    regex: new RegExp(`^(?:${source})$`, "i"),
    ascii: new Uint8Array(128),
    other: new Map(),
    last: -1,
    answer: false,
  }
  shared.set(source, made)
  return made
}

function matches(tester: Tester, code: number, char: string) {
  if (code < 128) {
    room.testers++
    if (tester.ascii[code] === 0) tester.ascii[code] = ask(tester, char) ? 1 : 2
    return tester.ascii[code] === 1
  }
  if (tester.last === code) return tester.answer
  room.testers++
  const answer = tester.other.get(code) ?? learn(tester, code, char)
  tester.last = code
  tester.answer = answer
  return answer
}

function learn(tester: Tester, code: number, char: string) {
  if (tester.other.size >= OTHER) tester.other.clear()
  const answer = ask(tester, char)
  tester.other.set(code, answer)
  return answer
}

function ask(tester: Tester, char: string) {
  room.engine++
  return tester.regex.test(char)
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
    // A class reads `/` when the engine says so, and anything else unless it is the `/` itself.
    const slash = matches(testerOf(node.source), 47, "/")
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
 * How many live runs the machine has read and reached, over every character it worked out a state for, since it
 * started: the work that a check costs beyond one look-up per character. `test/permission/rules-deadline.test.ts`
 * bounds it per character for each long shape (class 7).
 */
export const work = () => room.work

/**
 * How many times since it started the machine has looked up in a tester's answers whether a character of an expression
 * reads a character of a subject (`testers`; a tester asked again about the character it was last asked about outside
 * ASCII answers without a look-up), and how many of those it asked the engine (`engine`).
 * `test/permission/rules-deadline.test.ts` bounds both per character of subjects outside ASCII (class 7).
 */
export const asked = () => ({ testers: room.testers, engine: room.engine })

/**
 * For each folder above `subject` (`a/`, `a/b/`, …) and then for `subject` itself, whether `pattern` matches it, as the
 * library tests each in turn. `subject` is relative, with `/` between its parts.
 */
export function hits(pattern: Pattern, subject: string) {
  // `free[at]` and `bound[at]`: a choice of the expression without the end, or the one with it before its end, matches a
  // part of the subject that ends before character `at`.
  const free = new Uint8Array(subject.length + 1)
  const bound = new Uint8Array(subject.length + 1)
  const ends: number[] = []
  for (let at = subject.indexOf("/"); at !== -1; at = subject.indexOf("/", at + 1)) ends.push(at + 1)
  ends.push(subject.length)
  // A pattern that needs more characters, or more `/`, than the subject has matches none of it.
  if (subject.length >= pattern.min && ends.length > pattern.slashes) walk(pattern.program, subject, free, bound)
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
// subject that meets more new states than `FRESH` reads on without keeping any more (`loose`), so one path that leads
// through many states neither costs more than the automaton itself nor pushes out the states other paths come back to.
function walk(program: Program, subject: string, free: Uint8Array, bound: Uint8Array) {
  let state = program.cache.first ?? start(program)
  let fresh = 0
  for (let at = 0; ; at++) {
    if (state.free) free[at] = 1
    if (state.bound) bound[at] = 1
    if (at === subject.length || (state.runs.length === 0 && !program.restarts)) return
    const code = subject.charCodeAt(at)
    const known = state.next?.get(code)
    if (known !== undefined) {
      state = known
      continue
    }
    if (fresh++ === FRESH) return loose(program, subject, at, state, free, bound)
    const next = keep(program, step(program, state.runs, state.bits, state.runs.length, subject[at]!, code))
    state.next ??= new Map()
    state.next.set(code, next)
    state = next
  }
}

// Reads the subject on from character `from` with the places of `state`, keeping no state.
function loose(program: Program, subject: string, from: number, state: State, free: Uint8Array, bound: Uint8Array) {
  // Two lists, each with room for every run, read from and written to in turn.
  const size = program.runStart.length
  let runs = new Int32Array(size)
  let bits = new Int32Array(size)
  runs.set(state.runs)
  bits.set(state.bits)
  let spare = { runs: new Int32Array(size), bits: new Int32Array(size) }
  let length = state.runs.length
  for (let at = from; at < subject.length && (length > 0 || program.restarts); at++) {
    length = step(program, runs, bits, length, subject[at]!, subject.charCodeAt(at))
    if (room.free) free[at + 1] = 1
    if (room.bound) bound[at + 1] = 1
    for (let index = 0; index < length; index++) {
      spare.runs[index] = room.list[index]!
      spare.bits[index] = room.bits[room.list[index]!]!
    }
    const used = { runs, bits }
    runs = spare.runs
    bits = spare.bits
    spare = used
  }
}

// Room the machine reuses from one call to the next; a call never runs inside another. A list of live runs is the runs
// (`list`), the bits live in each (`bits`, by run) and the mark of the list a run is in (`marks`, by run). The marks are
// stamps that only grow, held as doubles: they stay exact for 2^53 lists, more than any process makes, so no mark is
// ever cleared.
const room = {
  seen: new Float64Array(0),
  stack: new Int32Array(0),
  list: new Int32Array(0),
  bits: new Int32Array(0),
  marks: new Float64Array(0),
  loopMarks: new Float64Array(0),
  loopBits: new Int32Array(0),
  live: new Int32Array(0),
  stamp: 0,
  work: 0,
  testers: 0,
  engine: 0,
  free: false,
  bound: false,
}

function fit(program: Program) {
  const size = program.code.length
  if (room.seen.length < size) {
    room.seen = new Float64Array(size)
    room.stack = new Int32Array(size * 2 + 2)
  }
  const runs = program.runStart.length
  if (room.list.length < runs) {
    room.list = new Int32Array(runs)
    room.bits = new Int32Array(runs)
    room.marks = new Float64Array(runs)
  }
  const loops = program.loops.length
  if (room.loopMarks.length < loops) {
    room.loopMarks = new Float64Array(loops)
    room.loopBits = new Int32Array(loops)
    room.live = new Int32Array(loops)
  }
  room.free = false
  room.bound = false
  return ++room.stamp
}

// The state at the first character: the places reachable from the start, where a `^` lets a match through.
function start(program: Program) {
  const stamp = fit(program)
  const state = keep(program, drop(program, add(program, 0, 0, true, stamp), stamp))
  program.cache.first = state
  return state
}

// The places after the live `runs` (with their `bits`, the first `length` of them) read `char`, in `room.list`: each
// place that reads it goes on, and a match may start again, as `RegExp.test` tries each character. Gives the list's
// length.
function step(program: Program, runs: ArrayLike<number>, bits: ArrayLike<number>, length: number, char: string, code: number) {
  const stamp = fit(program)
  let count = 0
  for (let index = 0; index < length; index++) {
    const run = runs[index]!
    const live = bits[index]!
    const read = live & reads(program, run, live, code, char)
    if (read === 0) continue
    const size = program.runLength[run]!
    // A place at the end of its run goes on past it; the others go on to the next character of the run.
    if ((read & (1 << (size - 1))) !== 0) count = add(program, count, program.runStart[run]! + size, false, stamp)
    const on = (read << 1) & ((1 << size) - 1)
    if (on !== 0) count = join(count, run, on, stamp)
  }
  const reached = drop(program, add(program, count, 0, false, stamp), stamp)
  room.work += length + reached
  return reached
}

// Adds to the list the places reachable from `first` without reading a character, each once per list: a character as
// the first bit of its run, and the end of a choice as `room.free` or `room.bound`. A `^` lets a match through only at
// the subject's first character (`atStart`).
function add(program: Program, length: number, first: number, atStart: boolean, stamp: number) {
  const code = program.code
  const x = program.x
  const seen = room.seen
  const stack = room.stack
  let count = length
  let top = 0
  stack[top++] = first
  while (top > 0) {
    const pc = stack[--top]!
    if (seen[pc] === stamp) continue
    seen[pc] = stamp
    const op = code[pc]
    if (op === CHAR) count = join(count, program.run[pc]!, 1, stamp)
    else if (op === SPLIT) {
      stack[top++] = program.y[pc]!
      stack[top++] = x[pc]!
    } else if (op === JUMP) stack[top++] = x[pc]!
    else if (op === START) {
      if (atStart) stack[top++] = pc + 1
    } else if (x[pc] === 1) room.bound = true
    else room.free = true
  }
  return count
}

// Adds the bits `on` of `run` to the list, the run itself if it is not in the list yet; gives the list's new length.
function join(count: number, run: number, on: number, stamp: number) {
  if (room.marks[run] === stamp) {
    room.bits[run] = room.bits[run]! | on
    return count
  }
  room.marks[run] = stamp
  room.bits[run] = on
  room.list[count] = run
  return count + 1
}

// The state the list is, kept with the program so the next time it is reached it is read, not worked out again.
function keep(program: Program, count: number) {
  const stamp = room.stamp
  const free = room.free
  const bound = room.bound
  // A hash that does not depend on the order of the list, and a state that is the list when each of its runs is in the
  // list (`room.marks`) with the same bits. The bits are in the hash, so the states of one long name after a `*`, which
  // differ only in their bits, do not share a bucket; checking them again only guards against two lists that collide.
  let hash = (free ? 1 : 0) | (bound ? 2 : 0) | (count << 2)
  for (let index = 0; index < count; index++) {
    const run = room.list[index]!
    hash = (hash + Math.imul(Math.imul(run + 1, 0x9e3779b1) ^ room.bits[run]!, 0x85ebca6b)) | 0
  }
  const cache = program.cache
  const known = cache.states
    .get(hash)
    ?.find(
      (state) =>
        state.free === free &&
        state.bound === bound &&
        state.runs.length === count &&
        state.runs.every((run, index) => room.marks[run] === stamp && room.bits[run] === state.bits[index]),
    )
  if (known !== undefined) return known
  // A program keeps a bounded number of states: once it holds `STATES`, it lets them all go and starts again.
  if (cache.kept >= STATES) {
    cache.states = new Map()
    cache.kept = 0
    cache.first = undefined
  }
  const runs: number[] = []
  const bits: number[] = []
  for (let index = 0; index < count; index++) {
    runs.push(room.list[index]!)
    bits.push(room.bits[room.list[index]!]!)
  }
  const state: State = { runs, bits, free, bound, next: undefined }
  const bucket = cache.states.get(hash)
  if (bucket === undefined) cache.states.set(hash, [state])
  else bucket.push(state)
  cache.kept++
  return state
}

// Of the bits of `run`, at least those `live`, the ones whose character reads `char`. For an ASCII character a run asks
// all its testers, and a run of more than `SHORT` characters keeps the answer by code. A character outside ASCII may be
// one of 200 different ones in a subject, so a run asks only the testers of its live bits, and a run of more than
// `SHORT` testers keeps what it was told by run and code (`Other`), asking again only for bits that were not live before.
function reads(program: Program, run: number, live: number, charCode: number, char: string) {
  if (charCode >= 128)
    return program.groupStart[run + 1]! - program.groupStart[run]! > SHORT
      ? outside(program, run, live, charCode, char)
      : answers(program, run, live, charCode, char)
  const size = program.runLength[run]!
  const known = size > SHORT ? program.reads[run] : undefined
  if (known !== undefined && known[charCode] !== -1) return known[charCode]!
  const read = answers(program, run, -1, charCode, char)
  if (size > SHORT) (program.reads[run] ??= new Int32Array(128).fill(-1))[charCode] = read
  return read
}

function outside(program: Program, run: number, live: number, charCode: number, char: string) {
  const other = program.other
  const slot = other.slots.get(run * 65_536 + charCode) ?? place(other, run * 65_536 + charCode)
  const need = live & ~other.known[slot]!
  if (need === 0) return other.bits[slot]!
  other.bits[slot] = other.bits[slot]! | answers(program, run, need, charCode, char)
  other.known[slot] = other.known[slot]! | need
  return other.bits[slot]!
}

// A new place in `other` for `key`, nothing asked yet; when it is full, all its places go first.
function place(other: Other, key: number) {
  if (other.slots.size >= OTHER) other.slots.clear()
  const slot = other.slots.size
  if (slot === other.known.length) {
    // `OTHER` is 16 times a power of two, so the table grows to it and no further.
    const size = Math.max(16, slot * 2)
    const known = new Int32Array(size)
    const bits = new Int32Array(size)
    known.set(other.known)
    bits.set(other.bits)
    other.known = known
    other.bits = bits
  }
  other.known[slot] = 0
  other.bits[slot] = 0
  other.slots.set(key, slot)
  return slot
}

// The bits of `run` whose tester reads `char`, of the testers that are the tester of a bit in `need`.
function answers(program: Program, run: number, need: number, charCode: number, char: string) {
  let read = 0
  for (let group = program.groupStart[run]!; group < program.groupStart[run + 1]!; group++) {
    const mask = program.groupMask[group]!
    if ((mask & need) !== 0 && matches(program.testers[program.groupTester[group]!]!, charCode, char)) read |= mask
  }
  return read
}

const SHORT = 8

// Leaves out of the list each place that a live loop stands in for (`Loop`), and gives the list's new length.
function drop(program: Program, count: number, stamp: number) {
  if (program.loops.length === 0) return count
  const list = room.list
  const bits = room.bits
  let live = 0
  for (let index = 0; index < count; index++) {
    const run = list[index]!
    const key = program.key[run]!
    if (key < 0 || (bits[run]! & 1) === 0) continue
    const loop = key >> 1
    if (room.loopMarks[loop] !== stamp) {
      room.loopMarks[loop] = stamp
      room.loopBits[loop] = 0
    }
    room.loopBits[loop] = room.loopBits[loop]! | (1 << (key & 1))
    if (room.loopBits[loop] === program.loops[loop]!.need) room.live[live++] = loop
  }
  if (live === 0) return count
  let kept = 0
  for (let index = 0; index < count; index++) {
    const run = list[index]!
    const start = program.runStart[run]!
    const end = start + program.runLength[run]!
    let left = bits[run]!
    for (let at = 0; at < live && left !== 0; at++) {
      const loop = program.loops[room.live[at]!]!
      const from = Math.max(loop.low, start)
      const to = Math.min(loop.start, end)
      if (from < to) left &= ~(((1 << (to - from)) - 1) << (from - start))
    }
    bits[run] = left
    if (left !== 0) list[kept++] = run
  }
  return kept
}
