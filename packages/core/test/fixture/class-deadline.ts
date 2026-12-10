// A child process for `test/permission/rules-deadline.test.ts` (review round 7, class 7): for the shape it is given, a
// deny of `*` and 1,000 lint-clean native denies of `*` then many character classes, checked through
// `PermissionMatch.last` against six names of 197 characters that no check before met, in a process of its own, so the
// first check starts from nothing its patterns kept. Each check runs once, timed beside the legacy matcher on the same
// rules, with its work counted (`Gitignore.work`), and the heap is weighed after the list is linted and after the six
// checks. It writes one line of JSON.
import path from "path"
import type { Permission } from "@orbit/schema/permission"
import { Gitignore } from "@orbit/core/permission/gitignore"
import { PermissionMatch } from "@orbit/core/permission/match"
import { PathRules } from "@orbit/core/permission/rules"

const root = path.parse(process.cwd()).root
const folders = { directory: path.join(root, "w"), config: path.join(root, "cfg"), home: path.join(root, "home") }
const native = (resource: string): Permission.Rule => ({
  action: "Read",
  resource,
  effect: "deny",
  origin: { source: "session", syntax: "native" },
})
const char = (code: number) => String.fromCharCode(code)
const size = 200 - folders.directory.length - 1
// A name of `size` code units from `code(k)`.
const name = (code: (k: number) => number) => Array.from({ length: size }, (_, k) => char(code(k))).join("")

// `count` ranges, each after a `*` of its own, that end at one of `ends` places of the CJK range 200 apart, so each is a
// run of its own whose row lists the classes below its end; and names that take a character of a different class at
// each place, new to each check.
const runs = (count: number, ends: number) => ({
  rule: (n: number) =>
    Array.from({ length: count }, (_, k) => `*[一-${char(0x4e00 + ((k + n) % ends) * 200 + 199)}]`).join(""),
  subject: (check: number) => name((k) => 0x4e00 + (k % ends) * 200 + check * 10 + (k % 7)),
})

// Each shape: the classes of rule `n` and the six subjects. The ranges reach every subject character, so each check
// reads every place of every rule; the subjects are new to each check.
const shapes: Record<string, { readonly rule: (n: number) => string; readonly subject: (check: number) => string }> = {
  // The reviewer's shape: 160 classes of a CJK range and one character each, no two alike in the list.
  "distinct ranges": {
    rule: (n) => Array.from({ length: 160 }, (_, k) => `[${char(0x3400 + ((n * 160 + k) % 0x9000))}一-鿿]`).join(""),
    subject: (check) => name((k) => 0x4e00 + check * size + k),
  },
  // The same 160 classes in every rule.
  "shared ranges": {
    rule: () => Array.from({ length: 160 }, (_, k) => `[${char(0x3400 + k)}一-鿿]`).join(""),
    subject: (check) => name((k) => 0x4e00 + check * size + k),
  },
  // 190 ranges that each end at another place, which cut the CJK range into 190 classes, and names that take a character
  // of a different class at each place.
  "split ranges": {
    rule: (n) => Array.from({ length: 190 }, (_, k) => `[一-${char(0x4e00 + ((k + n) % 190) * 100 + 99)}]`).join(""),
    subject: (check) => name((k) => 0x4e00 + (k % 190) * 100 + check * 10 + (k % 7)),
  },
  // 88 such ranges each after a `*` of its own, so each is a run of its own whose row lists the classes below its end:
  // about 3,900 entries, just under the table's cap.
  "split runs": runs(88, 88),
  // More such runs over fewer ends: 168 runs of 20 ends, 140 of 24 and 120 of 32, the longest of them near the 1,024
  // characters lint keeps.
  "168 runs of 20 ends": runs(168, 20),
  "140 runs of 24 ends": runs(140, 24),
  "120 runs of 32 ends": runs(120, 32),
  // 250 classes of `!` and one character each (the library reads `[!x]` and `[^x]` as such classes, not as all but `x`),
  // against names of those characters.
  "two-character classes": {
    rule: (n) => Array.from({ length: 250 }, (_, k) => `[!${char(0x4e00 + ((k + n) % 250))}]`).join(""),
    subject: (check) => name((k) => 0x4e00 + ((k * 7 + check) % 250)),
  },
  // 100 CJK classes, and names drawn from Latin, Greek, Cyrillic, CJK and the halves of astral characters, 197 codes no
  // two alike in each.
  "wide subjects": {
    rule: () => Array.from({ length: 100 }, (_, k) => `[${char(0x100 + k)}一-鿿\ud800-\udfff]`).join(""),
    subject: (check) => {
      const from = [0x100, 0x370, 0x400, 0x4e00 + check * 1_000, 0xd800 + check * 100, 0xdc00 + check * 100]
      return name((k) => from[k % from.length]! + Math.floor(k / from.length) + check * 40)
    },
  },
  // 300 astral characters of their own (two code units each), and names of astral characters.
  astral: {
    rule: (n) => Array.from({ length: 300 }, (_, k) => String.fromCodePoint(0x1f300 + ((k + n) % 600))).join(""),
    subject: (check) =>
      `${Array.from({ length: size >> 1 }, (_, k) => String.fromCodePoint(0x1f300 + ((k * 3 + check * 50) % 600))).join("")}${"a".repeat(size % 2)}`,
  },
  // Classes of the characters whose case folds apart from their look (`İ`, `ı`, `ß`, `ſ`, `ǅ`, the Kelvin sign, `µ`) and
  // ranges of Greek and Cyrillic letters, against names of upper and lower case letters of those ranges.
  "case folds": {
    rule: (n) => Array.from({ length: 80 }, (_, k) => `[İıßſǅKµ${char(0x391 + ((k + n) % 25))}-ώ]`).join(""),
    subject: (check) => name((k) => [0x391, 0x3b1, 0x410, 0x430][k % 4]! + ((k + check) % 25)),
  },
}

const shape = shapes[process.argv[2]!]!
const rules = [native("*"), ...Array.from({ length: 1_000 }, (_, n) => native(`*${shape.rule(n)}x${n}`))]
const legacy = rules.map((rule) => ({ action: rule.action, resource: rule.resource, effect: rule.effect }))
const time = (work: () => unknown) => {
  const at = performance.now()
  const found = work()
  return { found, ms: performance.now() - at }
}
const heap = () => {
  Bun.gc(true)
  return process.memoryUsage().heapUsed
}

const problems = rules.flatMap((rule) => PathRules.lint(rule))
const lengths = rules.slice(1).map((rule) => rule.resource.length)
// Nothing has run yet, so no pattern keeps anything.
const kept = Gitignore.cached()
// The runtime compiles the code a check runs once it has run a while, as in any process that has checked before. So 300
// other rules of the shape's own kind run first, against four other names of its kind, with the legacy matcher beside
// them (review round 8: the list that ran here before was of another kind, so it ran code the shape's checks do not).
// The shape's own patterns keep nothing from them.
const warm = [native("*"), ...Array.from({ length: 300 }, (_, n) => native(`*${shape.rule(1_000 + n)}x${1_000 + n}`))]
Array.from({ length: 4 }, (_, check) => {
  const subject = path.join(folders.directory, shape.subject(6 + check))
  PermissionMatch.last("Read", [subject], warm, folders)
  PermissionMatch.last(
    "Read",
    [subject],
    warm.map((rule) => ({ action: rule.action, resource: rule.resource, effect: rule.effect })),
    folders,
  )
})
const before = heap()
// Each check once, beside the legacy matcher before and after it (the slower of the two is the one compared), with the
// heap collected just before the check, so it is not charged for the garbage of the work before it.
const checks = Array.from({ length: 6 }, (_, check) => {
  const subject = path.join(folders.directory, shape.subject(check))
  const earlier = time(() => PermissionMatch.last("Read", [subject], legacy, folders)).ms
  Bun.gc(true)
  const work = Gitignore.work()
  const checked = time(() => PermissionMatch.last("Read", [subject], rules, folders))
  const counted = Gitignore.work() - work
  const later = time(() => PermissionMatch.last("Read", [subject], legacy, folders)).ms
  return {
    ms: Math.round(checked.ms * 10) / 10,
    legacy: Math.round(Math.max(earlier, later) * 10) / 10,
    // The work of the check per character of the subject and per rule of the list (`Gitignore.work`).
    work: Math.round((counted / subject.length / rules.length) * 100) / 100,
    found: (checked.found as Permission.Rule | undefined)?.resource ?? null,
    length: subject.length,
  }
})
console.log(
  JSON.stringify({
    problems: problems.length,
    longest: Math.max(...lengths),
    kept,
    checks,
    heap: Math.round(((heap() - before) / 1_048_576) * 10) / 10,
  }),
)
