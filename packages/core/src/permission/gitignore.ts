export * as Gitignore from "./gitignore.js"

import ignore from "ignore"

// A `.gitignore` pattern means what `ignore` 7.0.5 makes of it (D1), but the library tests a path with a JavaScript
// regular expression, and that engine backtracks: a short pattern such as `*.*.*.*.*.*.*.*.x` against one long name, or
// `**/a/` written seven times against a deep path, runs for seconds to minutes, and it runs on the event loop (class 7).
// So the library only writes the expression, and this runs it as an automaton that keeps one set of places in the
// expression per character of the path (a Pike machine): the time is the path's length times the expression's size,
// whatever the pattern.

/** One pattern, compiled: whether it takes a match back (a leading `!`), and the automaton of its expression. */
export interface Pattern {
  readonly negative: boolean
  readonly ops: ReadonlyArray<Op>
  readonly end: End
}

// How the expression ends: with nothing, with `$`, or with the library's `(?=$|\/$)` (the end, or a `/` that ends it).
type End = "none" | "end" | "tail"

type Op =
  | { readonly op: "char"; readonly test: (char: string) => boolean }
  | Split
  | Jump
  | { readonly op: "start" }
  // The end of one choice of the whole expression; `bound` when the expression's end belongs to it.
  | { readonly op: "done"; readonly bound: boolean }

type Split = { readonly op: "split"; a: number; b: number }
type Jump = { readonly op: "jump"; to: number }

type Node =
  | { readonly kind: "char"; readonly source: string }
  | { readonly kind: "start" }
  | { readonly kind: "seq"; readonly items: ReadonlyArray<Node> }
  | { readonly kind: "alt"; readonly options: ReadonlyArray<Node> }
  | { readonly kind: "repeat"; readonly node: Node; readonly min: 0 | 1; readonly many: boolean }

// The library keeps its reading of a pattern on the manager it returns. The version is pinned, and
// `test/permission/rules-differential.test.ts` compares every result with the library's own.
interface Parsed {
  readonly _rules: { readonly _rules: ReadonlyArray<{ readonly negative: boolean; readonly regex: RegExp }> }
}

const TAIL = "(?=$|\\/$)"

/**
 * The pattern `text` as one `.gitignore` line, or nothing when it is no rule (blank, a comment), when the library writes
 * an expression the engine refuses (a range out of order, such as `[.-+]`), or when it writes one this machine does not
 * run, which happens only for a backslash before a letter or digit. Lint reports each of those.
 */
export function compile(text: string): Pattern | undefined {
  // As one pattern, so a line break in it does not make it several.
  const rule = (ignore().add({ pattern: text }) as unknown as Parsed)._rules._rules[0]
  if (rule === undefined) return undefined
  const regex = expression(rule)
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
  const options = node.kind === "alt" ? node.options : [node]
  const ops: Op[] = []
  const tester = testers(regex.flags)
  options.slice(0, -1).forEach((option) => {
    const split: Split = { op: "split", a: ops.length + 1, b: 0 }
    ops.push(split)
    emit(option, ops, tester)
    ops.push({ op: "done", bound: false })
    split.b = ops.length
  })
  emit(options.at(-1)!, ops, tester)
  ops.push({ op: "done", bound: true })
  return { negative: rule.negative, ops, end }
}

// The library builds the expression when it is first read, and the engine throws for one it refuses; that pattern is
// the only one it costs (class 7).
function expression(rule: Parsed["_rules"]["_rules"][number]) {
  try {
    return rule.regex
  } catch {
    return undefined
  }
}

/**
 * For each folder above `subject` (`a/`, `a/b/`, …) and then for `subject` itself, whether `pattern` matches it, as the
 * library tests each in turn. `subject` is relative, with `/` between its parts.
 */
export function hits(pattern: Pattern, subject: string) {
  const ops = pattern.ops
  const seen = new Int32Array(ops.length).fill(-1)
  // `free[at]` and `bound[at]`: a choice of the expression without the end, or the one with it before its end, matches a
  // part of the subject that ends before character `at`.
  const free = new Uint8Array(subject.length + 1)
  const bound = new Uint8Array(subject.length + 1)
  // The places in the expression reachable at character `at` without reading one, each once per character.
  const add = (list: number[], first: number, at: number) => {
    const stack = [first]
    while (stack.length > 0) {
      const pc = stack.pop()!
      if (seen[pc] === at) continue
      seen[pc] = at
      const op = ops[pc]!
      if (op.op === "char") list.push(pc)
      if (op.op === "split") stack.push(op.b, op.a)
      if (op.op === "jump") stack.push(op.to)
      if (op.op === "start" && at === 0) stack.push(pc + 1)
      if (op.op === "done") (op.bound ? bound : free)[at] = 1
    }
  }
  let current: number[] = []
  for (let at = 0; at <= subject.length; at++) {
    // A match may start at any character, as `RegExp.test` tries each.
    add(current, 0, at)
    const char = subject[at]
    if (char === undefined) break
    const next: number[] = []
    for (const pc of current) {
      const op = ops[pc]!
      if (op.op === "char" && op.test(char)) add(next, pc + 1, at + 1)
    }
    current = next
  }
  // With no end, a match anywhere in the text tested is one.
  const firstFree = free.indexOf(1)
  const firstBound = bound.indexOf(1)
  return [...subject.matchAll(/\//g)]
    .map((slash) => slash.index + 1)
    .concat(subject.length)
    .map((length) => {
      if (firstFree !== -1 && firstFree <= length) return true
      if (pattern.end === "end") return bound[length] === 1
      if (pattern.end === "tail") return bound[length] === 1 || (subject[length - 1] === "/" && bound[length - 1] === 1)
      return firstBound !== -1 && firstBound <= length
    })
}

// The expression as a tree. Nothing for what the library writes only for a backslash before a letter or a digit (an
// assertion such as `\b`, a reference, a code), and for anything else it never writes.
// A class, which runs to the first `]` that is not escaped (one right after `[` or `[^` closes it, so `[]` is empty),
// and a count. Each is read where the parser stands.
const CLASS = /\[\^?(?:\\[^]|[^\\\]])*\]/y
const COUNT = /\{\d+(?:,\d*)?\}/y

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
      if (next === undefined || /[bBcxuk0-9]/.test(next)) return undefined
      at += 2
      return { kind: "char", source: `\\${next}` }
    }
    // A `{` is a name unless it reads as a count (`{2}`, `{2,}`, `{2,3}`), which the library writes only for `\\{` and
    // which this machine does not run.
    COUNT.lastIndex = at
    if (char === undefined || "$*+?".includes(char) || COUNT.test(source)) return undefined
    at++
    return { kind: "char", source: char }
  }
  const node = alternation()
  return at === source.length ? node : undefined
}

// The tree as instructions, each `char` reading one character and going on to the next instruction.
function emit(node: Node, ops: Op[], tester: (source: string) => (char: string) => boolean) {
  if (node.kind === "char") return void ops.push({ op: "char", test: tester(node.source) })
  if (node.kind === "start") return void ops.push({ op: "start" })
  if (node.kind === "seq") return node.items.forEach((item) => emit(item, ops, tester))
  if (node.kind === "alt") {
    const jumps = node.options.slice(0, -1).map((option) => {
      const split: Split = { op: "split", a: ops.length + 1, b: 0 }
      ops.push(split)
      emit(option, ops, tester)
      const jump: Jump = { op: "jump", to: 0 }
      ops.push(jump)
      split.b = ops.length
      return jump
    })
    emit(node.options.at(-1)!, ops, tester)
    return jumps.forEach((jump) => (jump.to = ops.length))
  }
  if (node.min === 1) {
    const top = ops.length
    emit(node.node, ops, tester)
    return void ops.push({ op: "split", a: top, b: ops.length + 1 })
  }
  const top = ops.length
  const split: Split = { op: "split", a: top + 1, b: 0 }
  ops.push(split)
  emit(node.node, ops, tester)
  if (node.many) ops.push({ op: "jump", to: top })
  split.b = ops.length
}

// What one character of the expression matches, asked of the engine itself with the library's flags (so case is folded
// as the library folds it), once per source, and for an ASCII character once per character.
function testers(flags: string) {
  const made = new Map<string, (char: string) => boolean>()
  return (source: string) => {
    const known = made.get(source)
    if (known !== undefined) return known
    const regex = new RegExp(`^(?:${source})$`, flags)
    // 1 for a match, 2 for none, 0 for not asked yet.
    const ascii = new Uint8Array(128)
    const test = (char: string) => {
      const code = char.charCodeAt(0)
      if (code >= 128) return regex.test(char)
      if (ascii[code] === 0) ascii[code] = regex.test(char) ? 1 : 2
      return ascii[code] === 1
    }
    made.set(source, test)
    return test
  }
}
