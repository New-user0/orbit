// A child process for `test/permission/rules-deadline.test.ts` (coordinator decision of 9 Dec, after review round 5):
// for the seed it is given, a seeded list of 1,000 native Read and Edit rules that mixes every syntax feature the
// matcher accepts (`*`, `**`, `?`, classes, escapes, choices, groups and repeats after an escaped backslash, every
// anchor, `!` and each effect), each up to the 1,024 characters lint keeps and kept only when lint (which compiles it,
// as the loader's lint does) finds no problem but the budget's. It checks the list through `PermissionMatch.last` for
// Read and Edit against 14 paths of 200 characters, each check timed beside the legacy matcher on the same rules, and
// writes one line of JSON: the rules over the budget and the `!` rules, the slowest check and the legacy time beside
// it, how many checks went over max(100 ms, 2x legacy), and how far the heap grew, in MB, from before the list was made
// to after its checks.
import path from "path"
import type { Permission } from "@orbit/schema/permission"
import { PermissionMatch } from "@orbit/core/permission/match"
import { PathRules } from "@orbit/core/permission/rules"

const root = path.parse(process.cwd()).root
const folders = { directory: path.join(root, "w", "repo"), config: path.join(root, "w", "cfg"), home: path.join(root, "w", "home") }
const origin = { source: "config" as const, scope: "project", document: path.join(folders.directory, "orbit.json") }

// Characters outside ASCII (review round 6), Latin-1 and CJK, alone, repeated and in classes, in names and in subjects.
const tokens = [
  ...["a", "b", "ab", "x", "K", ".", "-", "é", "env", "a.b"],
  ...["É", "éé", "ß", "文", "文字", "é文"],
  ...["*", "**", "*.", "?", "/", "**/", "/**/", "a/", "b/", "é/", "文/"],
  ...["[ab]", "[!a]", "[^b]", "[a-z]", "[.]", "[x]", "[é]", "[éa]", "[à-ï]", "[字-文]"],
  ...["\\*", "\\?", "\\[", "\\]", "\\#", "\\!", "\\ "],
]
// An escaped backslash, and a choice, a group and a repeat after one, which put a pattern over the budget (as does an
// escaped backslash before a `*`): one pattern in eight draws from them too.
const syntax = ["\\\\", "\\\\|", "\\\\(ab\\\\)", "\\\\(a\\\\|b\\\\)", "\\\\(a\\\\|b\\\\)\\\\+", "\\\\+", "\\\\*"]
const anchors = ["", "", "/", "//", "~/", "./", "**/", ...(process.platform === "win32" ? ["//c/"] : [])]
const effects = ["deny", "deny", "deny", "ask", "allow"] as const
const characters = ["a", "b", "x", "K", ".", "-", "e", "é", "É", "ß", "文", "字", "/", "/"]

const generate = (seed: number) => {
  const state = { seed }
  const random = (bound: number) => {
    state.seed = (Math.imul(state.seed ^ (state.seed >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0
    return state.seed % bound
  }
  // Half the patterns run to the longest length lint keeps; the others to a length drawn up to it.
  const pattern = () => {
    const target = random(2) === 0 ? PathRules.LENGTH : 1 + random(PathRules.LENGTH)
    const head = `${random(5) === 0 ? "!" : ""}${anchors[random(anchors.length)]}`
    const drawn = random(8) === 0 ? [...tokens, ...syntax] : tokens
    const parts = [head]
    for (let length = head.length; length < target; ) {
      const token = drawn[random(drawn.length)]!
      if (length + token.length > PathRules.LENGTH) break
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
  const below = (folder: string) => {
    const size = 200 - folder.length - 1
    const text = Array.from({ length: size }, () => characters[random(characters.length)]).join("")
    // No empty part, no part of dots alone, and no `/` at either end, so the path keeps its length.
    const parts = text
      .replace(/\/(?=\/)/g, "a")
      .replace(/^\/|\/$/g, "a")
      .split("/")
      .map((part) => (/^\.+$/.test(part) ? `a${part.slice(1)}` : part))
    return path.join(folder, ...parts)
  }
  const subjects = [
    ...Array.from({ length: 12 }, () => below(folders.directory)),
    below(folders.home),
    below(folders.config),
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

// Each check of the list, timed beside the legacy matcher on the same rules.
const checksOf = (rules: ReadonlyArray<Permission.Rule>, subjects: ReadonlyArray<string>) => {
  const legacy = rules.map((rule) => ({ action: rule.action, resource: rule.resource, effect: rule.effect }))
  return subjects.flatMap((subject) =>
    ["Read", "Edit"].map((action) => ({
      ms: time(() => PermissionMatch.last(action, [subject], rules, folders)).ms,
      legacy: time(() => PermissionMatch.last(action, [subject], legacy, folders)).ms,
      length: subject.length,
    })),
  )
}

const seed = Number(process.argv[2])
const before = heap()
const made = generate(seed)
const first = checksOf(made.rules, made.subjects)
const grown = heap() - before
// The checks again, twice, on fresh copies of the rules linted as the first were, so each check starts from no state
// again. A check's time is the least of its three, so a moment the machine spends on other work is not taken for the
// check's own; the legacy time beside it is its first.
const again = [1, 2].map(() => {
  const rules = made.rules.map((rule) => ({ ...rule }))
  rules.forEach((rule) => PathRules.lint(rule))
  return made.subjects.flatMap((subject) =>
    ["Read", "Edit"].map((action) => time(() => PermissionMatch.last(action, [subject], rules, folders)).ms),
  )
})
const checks = first.map((check, index) => ({
  ...check,
  ms: Math.min(check.ms, ...again.map((runs) => runs[index]!)),
}))
const slowest = checks.reduce((worst, check) => (check.ms > worst.ms ? check : worst))
console.log(
  JSON.stringify({
    seed,
    rules: made.rules.length,
    over: made.rules.filter((rule) => PathRules.over(rule)).length,
    negative: made.rules.filter((rule) => rule.resource.startsWith("!")).length,
    lengths: [...new Set(checks.map((check) => check.length))],
    checks: checks.length,
    slowest: { ms: round(slowest.ms), legacy: round(slowest.legacy) },
    beyond: checks.filter((check) => check.ms > Math.max(100, 2 * check.legacy)).length,
    heap: round(grown / 1_048_576),
  }),
)
