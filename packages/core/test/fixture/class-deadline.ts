// A child process for `test/permission/rules-deadline.test.ts` (class 7): for the shape and the mode it is given, a deny
// of `*` and 1,000 native denies of `*` then character classes, checked through `PermissionMatch.last` against six names
// of 197 characters that no check before met, in a process of its own, so the first check starts from nothing its
// patterns kept. In the mode `cap` each rule holds as many classes as the caps of 256 characters and 8 wildcards take;
// in the mode `over` it holds the many classes of the shape as reviews found it, which puts it over the caps. Each check
// runs once, with its work counted (`Gitignore.work`) and the work of the deny of `**` alone beside it, and the heap is
// weighed after the list is linted and after the six checks. It writes one line of JSON.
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

// Ranges, each after a `*` of its own, that end at one of `ends` places of the CJK range 200 apart, so each is a run of
// its own whose row lists the classes below its end; and names that take a character of a different class at each place,
// new to each check.
const runs = (ends: number, over: number) => ({
  rule: (n: number, count: number) =>
    Array.from({ length: count }, (_, k) => `*[一-${char(0x4e00 + ((k + n) % ends) * 200 + 199)}]`).join(""),
  subject: (check: number) => name((k) => 0x4e00 + (k % ends) * 200 + check * 10 + (k % 7)),
  // Each `*[…]` is two wildcards: three of them and the leading `*` are seven.
  counts: { cap: 3, over },
})

// Each shape: the classes of rule `n` (`count` of them) and the six subjects, and how many classes it has at the caps and
// over them. The ranges reach every subject character, so each check reads every place of every rule; the subjects are
// new to each check.
const shapes: Record<
  string,
  {
    readonly rule: (n: number, count: number) => string
    readonly subject: (check: number) => string
    readonly counts: { readonly cap: number; readonly over: number }
  }
> = {
  // Classes of a CJK range and one character each, no two alike in the list (the reviewer's shape had 160).
  "distinct ranges": {
    rule: (n, count) =>
      Array.from({ length: count }, (_, k) => `[${char(0x3400 + ((n * 160 + k) % 0x9000))}一-鿿]`).join(""),
    subject: (check) => name((k) => 0x4e00 + check * size + k),
    counts: { cap: 7, over: 160 },
  },
  // The same classes in every rule.
  "shared ranges": {
    rule: (_, count) => Array.from({ length: count }, (_, k) => `[${char(0x3400 + k)}一-鿿]`).join(""),
    subject: (check) => name((k) => 0x4e00 + check * size + k),
    counts: { cap: 7, over: 160 },
  },
  // Ranges that each end at another place, which cut the CJK range into classes, and names that take a character of a
  // different class at each place.
  "split ranges": {
    rule: (n, count) =>
      Array.from({ length: count }, (_, k) => `[一-${char(0x4e00 + ((k + n) % 190) * 100 + 99)}]`).join(""),
    subject: (check) => name((k) => 0x4e00 + (k % 190) * 100 + check * 10 + (k % 7)),
    counts: { cap: 7, over: 190 },
  },
  "split runs": runs(88, 88),
  "runs of 20 ends": runs(20, 168),
  "runs of 32 ends": runs(32, 120),
  // Classes of `!` and one character each (the library reads `[!x]` and `[^x]` as such classes, not as all but `x`),
  // against names of those characters.
  "two-character classes": {
    rule: (n, count) => Array.from({ length: count }, (_, k) => `[!${char(0x4e00 + ((k + n) % 250))}]`).join(""),
    subject: (check) => name((k) => 0x4e00 + ((k * 7 + check) % 250)),
    counts: { cap: 7, over: 250 },
  },
  // CJK classes, and names drawn from Latin, Greek, Cyrillic, CJK and the halves of astral characters, 197 codes no two
  // alike in each.
  "wide subjects": {
    rule: (_, count) => Array.from({ length: count }, (_, k) => `[${char(0x100 + k)}一-鿿\ud800-\udfff]`).join(""),
    subject: (check) => {
      const from = [0x100, 0x370, 0x400, 0x4e00 + check * 1_000, 0xd800 + check * 100, 0xdc00 + check * 100]
      return name((k) => from[k % from.length]! + Math.floor(k / from.length) + check * 40)
    },
    counts: { cap: 7, over: 100 },
  },
  // Astral characters of their own (two code units each, no wildcard), and names of astral characters: as many as the
  // length cap takes, and 300.
  astral: {
    rule: (n, count) =>
      Array.from({ length: count }, (_, k) => String.fromCodePoint(0x1f300 + ((k + n) % 600))).join(""),
    subject: (check) =>
      `${Array.from({ length: size >> 1 }, (_, k) => String.fromCodePoint(0x1f300 + ((k * 3 + check * 50) % 600))).join("")}${"a".repeat(size % 2)}`,
    counts: { cap: 125, over: 300 },
  },
  // Classes of the characters whose case folds apart from their look (`İ`, `ı`, `ß`, `ſ`, `ǅ`, the Kelvin sign, `µ`) and
  // ranges of Greek and Cyrillic letters, against names of upper and lower case letters of those ranges.
  "case folds": {
    rule: (n, count) => Array.from({ length: count }, (_, k) => `[İıßſǅKµ${char(0x391 + ((k + n) % 25))}-ώ]`).join(""),
    subject: (check) => name((k) => [0x391, 0x3b1, 0x410, 0x430][k % 4]! + ((k + check) % 25)),
    counts: { cap: 7, over: 80 },
  },
}

const shape = shapes[process.argv[2]!]!
const count = shape.counts[process.argv[3] === "over" ? "over" : "cap"]
const rules = [native("**"), ...Array.from({ length: 1_000 }, (_, n) => native(`*${shape.rule(n, count)}x${n}`))]
const alone = rules.slice(0, 1)
const heap = () => {
  Bun.gc(true)
  return process.memoryUsage().heapUsed
}
const counted = (subject: string, list: ReadonlyArray<Permission.Rule>) => {
  const work = Gitignore.work()
  const at = performance.now()
  const found = PermissionMatch.last("Read", [subject], list, folders)
  return { found, ms: performance.now() - at, work: Gitignore.work() - work }
}

const problems = rules.flatMap((rule) => PathRules.lint(rule))
const lengths = rules.slice(1).map((rule) => rule.resource.length)
// Nothing has run yet, so no pattern keeps anything.
const kept = Gitignore.cached()
// The runtime compiles the code a check runs once it has run a while, as in any process that has checked before. So 300
// other rules of the shape's own kind run first, against four other names of its kind. The shape's own patterns keep
// nothing from them.
const warm = [
  native("**"),
  ...Array.from({ length: 300 }, (_, n) => native(`*${shape.rule(1_000 + n, count)}x${1_000 + n}`)),
]
Array.from({ length: 4 }, (_, check) =>
  PermissionMatch.last("Read", [path.join(folders.directory, shape.subject(6 + check))], warm, folders),
)
const before = heap()
// Each check once, with the heap collected just before it, so it is not charged for the garbage of the work before it.
// The deny of `**` alone runs before and after it: before, so it has kept its states for the subject, and after, for the
// work the list's other rules added (`extra`).
const checks = Array.from({ length: 6 }, (_, check) => {
  const subject = path.join(folders.directory, shape.subject(check))
  counted(subject, alone)
  Bun.gc(true)
  const checked = counted(subject, rules)
  return {
    ms: Math.round(checked.ms * 10) / 10,
    // The work of the check per character of the subject and per rule of the list (`Gitignore.work`).
    work: Math.round((checked.work / subject.length / rules.length) * 100) / 100,
    extra: checked.work - counted(subject, alone).work,
    found: checked.found?.resource ?? null,
    length: subject.length,
  }
})
console.log(
  JSON.stringify({
    problems: problems.length,
    budget: problems.filter((problem) => problem.kind === "budget").length,
    longest: Math.max(...lengths),
    kept,
    checks,
    heap: Math.round(((heap() - before) / 1_048_576) * 10) / 10,
  }),
)
