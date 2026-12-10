// A child process for `test/permission/rules-deadline.test.ts` (coordinator decisions of 9 Dec, after review round 5,
// and of 10 Dec, after review round 7): for the seed it is given, a seeded list of 1,000 native Read and Edit rules that
// mixes every syntax feature the matcher accepts (`*`, `**`, `?`, classes, ranges, escapes, choices, groups and repeats
// after an escaped backslash, every anchor, `!` and each effect) and characters from the whole range of code units
// (ASCII, Latin-1, CJK, astral characters as surrogate pairs and as lone halves, combining marks, and the characters
// whose case folds apart from their look: `İ`, `ı`, `ß`, `ſ`, `ǅ`, the Kelvin sign), each up to the caps of 256
// characters and 8 wildcards (a few past them) and kept only when lint (which compiles it, as the loader's lint does)
// finds no problem but the budget's. It checks the list through `PermissionMatch.last` for Read and Edit against 14 paths of 200 code units, four of them
// names of codes drawn from wide ranges, each check timed once, from nothing kept (this process checks nothing before),
// beside the legacy matcher on the same rules, and writes one line of JSON: the rules over the budget and the `!` rules,
// the units kept before the first check (`fresh`), the slowest check and the legacy time beside it, the most work a
// check counted (`Gitignore.work`) per character of its subject and per rule of the list, and how far the heap grew, in
// MB, from before the list was made to after its checks.
import path from "path"
import type { Permission } from "@orbit/schema/permission"
import { Gitignore } from "@orbit/core/permission/gitignore"
import { PermissionMatch } from "@orbit/core/permission/match"
import { PathRules } from "@orbit/core/permission/rules"

const root = path.parse(process.cwd()).root
const folders = {
  directory: path.join(root, "w", "repo"),
  config: path.join(root, "w", "cfg"),
  home: path.join(root, "w", "home"),
}
const origin = { source: "config" as const, scope: "project", document: path.join(folders.directory, "orbit.json") }

// The characters whose case the engine folds apart from their look, astral characters (a pair, and each half alone) and
// a combining mark, besides ASCII, Latin-1 and CJK (review rounds 6 and 7).
const KELVIN = "K"
const COMBINING = "́"
const EMOJI = "😀"
const tokens = [
  ...["a", "b", "ab", "x", "K", "k", "i", "s", ".", "-", "é", "env", "a.b"],
  ...["É", "éé", "ß", "文", "文字", "é文", "İ", "ı", "ſ", "ǅ", "ǆ", KELVIN, `e${COMBINING}`, COMBINING],
  ...[EMOJI, "𝒜", "\ud83d", "\ude00", "Σ", "ς", "Ж"],
  ...["*", "**", "*.", "?", "/", "**/", "/**/", "a/", "b/", "é/", "文/", `${EMOJI}/`],
  ...["[ab]", "[!a]", "[^b]", "[a-z]", "[.]", "[x]", "[é]", "[éa]", "[à-ï]", "[字-文]"],
  ...["[İı]", "[ſs]", `[${KELVIN}k]`, "[ǅǆ]", `[${EMOJI}]`, "[\ud800-\udbff]", "[\udc00-\udfff]", "[̀-ͯ]"],
  ...["[Α-ω]", "[^ß]", "[一-鿿]", "[Ā-ɏ]"],
  ...["\\*", "\\?", "\\[", "\\]", "\\#", "\\!", "\\ "],
]
// An escaped backslash, and a choice, a group and a repeat after one, which put a pattern over the budget (as does an
// escaped backslash before a `*`): one pattern in eight draws from them too.
const syntax = ["\\\\", "\\\\|", "\\\\(ab\\\\)", "\\\\(a\\\\|b\\\\)", "\\\\(a\\\\|b\\\\)\\\\+", "\\\\+", "\\\\*"]
const anchors = ["", "", "/", "//", "~/", "./", "**/", ...(process.platform === "win32" ? ["//c/"] : [])]
const effects = ["deny", "deny", "deny", "ask", "allow"] as const
const characters = [
  ...["a", "b", "x", "K", "k", "i", "s", ".", "-", "e", "é", "É", "ß", "文", "字", "/", "/"],
  ...["İ", "ı", "ſ", "ǅ", "ǆ", KELVIN, COMBINING, EMOJI, "𝒜", "\ud83d", "\ude00", "Σ", "ς", "Ж"],
]
// The wide ranges a name of different codes draws from: Latin, Greek, Cyrillic, combining marks, CJK, and the halves of
// astral characters.
const wide = [
  [0x100, 0x250],
  [0x370, 0x400],
  [0x400, 0x500],
  [0x300, 0x370],
  [0x4e00, 0xa000],
  [0xd800, 0xe000],
] as const

const generate = (seed: number) => {
  const state = { seed }
  const random = (bound: number) => {
    state.seed = (Math.imul(state.seed ^ (state.seed >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0
    return state.seed % bound
  }
  // Half the patterns run to the caps (`PathRules.LENGTH` characters, `PathRules.WILDCARDS` wildcards), the others to a
  // length drawn up to the cap; one in sixteen runs past the wildcard cap, to the length cap.
  const pattern = () => {
    const target = random(2) === 0 ? PathRules.LENGTH : 1 + random(PathRules.LENGTH)
    const head = `${random(5) === 0 ? "!" : ""}${anchors[random(anchors.length)]}`
    const drawn = random(8) === 0 ? [...tokens, ...syntax] : tokens
    const past = random(16) === 0
    const parts = [head]
    for (let length = head.length; length < target; ) {
      const token = drawn[random(drawn.length)]!
      if (length + token.length > PathRules.LENGTH) break
      if (!past && PathRules.wildcards(`${parts.join("")}${token}`) > PathRules.WILDCARDS) break
      parts.push(token)
      length += token.length
    }
    return parts.join("")
  }
  const rules: Permission.Rule[] = []
  while (rules.length < 1_000) {
    const rule: Permission.Rule = {
      action: random(5) === 0 ? "Edit" : "Read",
      resource: pattern(),
      effect: effects[random(effects.length)]!,
      origin: { ...origin, syntax: "native" },
    }
    if (PathRules.lint(rule).every((problem) => problem.kind === "budget")) rules.push(rule)
  }
  // A path of 200 code units below `folder`: drawn from `characters`, or for a wide name from the wide ranges, so that
  // nearly every code in it is one no check met before.
  const below = (folder: string, spread: boolean) => {
    const size = 200 - folder.length - 1
    const draw = () => {
      if (!spread) return characters[random(characters.length)]!
      const range = wide[random(wide.length)]!
      return String.fromCharCode(range[0] + random(range[1] - range[0]))
    }
    const text = Array.from({ length: size }, draw).join("").slice(0, size)
    // No empty part, no part of dots alone, and no `/` at either end, so the path keeps its length.
    const parts = text
      .replace(/\/(?=\/)/g, "a")
      .replace(/^\/|\/$/g, "a")
      .split("/")
      .map((part) => (/^\.+$/.test(part) ? `a${part.slice(1)}` : part))
    return path.join(folder, ...parts)
  }
  const subjects = [
    ...Array.from({ length: 8 }, () => below(folders.directory, false)),
    ...Array.from({ length: 4 }, () => below(folders.directory, true)),
    below(folders.home, false),
    below(folders.config, true),
  ]
  return { rules, subjects }
}

const time = <T>(work: () => T) => {
  const at = performance.now()
  const result = work()
  return { result, ms: performance.now() - at }
}

const heap = () => {
  Bun.gc(true)
  return process.memoryUsage().heapUsed
}

const round = (value: number) => Math.round(value * 10) / 10

const seed = Number(process.argv[2])
const before = heap()
const made = generate(seed)
const fresh = Gitignore.cached()
// Each check of the list, once, timed beside the legacy matcher on the same rules. The legacy matcher runs before and
// after it, and the check is compared with the slower of the two, so a moment the machine spends elsewhere weighs on
// both; the heap is collected just before the check, so it is not charged for the garbage of the work before it.
const legacy = made.rules.map((rule) => ({ action: rule.action, resource: rule.resource, effect: rule.effect }))
const checks = made.subjects.flatMap((subject) =>
  ["Read", "Edit"].map((action) => {
    const earlier = time(() => PermissionMatch.last(action, [subject], legacy, folders)).ms
    Bun.gc(true)
    const work = Gitignore.work()
    const ms = time(() => PermissionMatch.last(action, [subject], made.rules, folders)).ms
    const counted = Gitignore.work() - work
    const later = time(() => PermissionMatch.last(action, [subject], legacy, folders)).ms
    return {
      ms,
      legacy: Math.max(earlier, later),
      length: subject.length,
      work: counted / subject.length / made.rules.length,
    }
  }),
)
const grown = heap() - before
const slowest = checks.reduce((worst, check) => (check.ms > worst.ms ? check : worst))
console.log(
  JSON.stringify({
    seed,
    rules: made.rules.length,
    over: made.rules.filter((rule) => PathRules.over(rule)).length,
    negative: made.rules.filter((rule) => rule.resource.startsWith("!")).length,
    fresh,
    lengths: [...new Set(checks.map((check) => check.length))],
    checks: checks.length,
    slowest: { ms: round(slowest.ms), legacy: round(slowest.legacy) },
    work: Math.round(Math.max(...checks.map((check) => check.work)) * 1_000) / 1_000,
    heap: round(grown / 1_048_576),
  }),
)
