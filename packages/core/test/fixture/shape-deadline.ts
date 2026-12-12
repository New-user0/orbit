// A Worker for `test/permission/rules-deadline.test.ts`: 1,000 native denies of each shape, at the caps of 256
// characters and 8 wildcards or over them, checked through `PermissionMatch.last`, the matcher every list of rules is
// decided with. Each list starts with a deny of `**`, which every subject meets, so a check reads all 1,000 rules after it
// before it finds `*` (the last match decides, and a deny over the budget asks unless the rules before it deny).
// On `compile` it lints every rule, as the loader does (lint compiles the pattern and keeps it with the rule), and posts
// how many problems it found; on `check` it checks each list against subjects of the given length, and posts what each
// check found, how long it took, its work (`Gitignore.work`) per character of the subject and per rule of the list, and
// how much more it worked than a check of the deny of `**` alone (`extra`). Loading the module is left out of what the
// test times.
import path from "path"
import type { Permission } from "@orbit/schema/permission"
import { Gitignore } from "@orbit/core/permission/gitignore"
import { PermissionMatch } from "@orbit/core/permission/match"
import { PathRules } from "@orbit/core/permission/rules"

declare const self: Worker

const root = path.parse(process.cwd()).root
const folders = { directory: path.join(root, "w"), config: path.join(root, "cfg"), home: path.join(root, "home") }

const native = (resource: string): Permission.Rule => ({
  action: "Read",
  resource,
  effect: "deny",
  origin: { source: "session", syntax: "native" },
})

// A shape repeated as often as the caps take it (`PathRules.LENGTH`, `PathRules.WILDCARDS`) with the longest tail, then a
// name of the rule's own, so the 1,000 patterns differ.
const capped = (unit: string, tail: (n: number) => string) => {
  const fits = (count: number) =>
    `${unit.repeat(count)}${tail(999)}`.length <= PathRules.LENGTH &&
    PathRules.wildcards(`${unit.repeat(count)}${tail(999)}`) <= PathRules.WILDCARDS
  const count = Array.from({ length: PathRules.LENGTH }, (_, k) => k + 1).findLast(fits) ?? 0
  return (n: number) => `${unit.repeat(count)}${tail(n)}`
}
// A name of `char` after a `*`, as long as the length cap takes it.
const long =
  (char: string, head = "*") =>
  (n: number) =>
    `${head}${char.repeat(Math.floor((PathRules.LENGTH - head.length - `x${n}`.length) / char.length))}x${n}`

// The shapes at the caps: review round 4's runs of `**/`, `**/a/`, `*.`, `*a`, `?`, a long name and mixed parts; review
// round 9's `**/*a` and `**/a*`; the most work per character a search found for a pattern at the caps (about 100 a
// character, against names of many short parts); review round 6's names outside ASCII; and literals (`PathRules.exact`).
const families: ReadonlyArray<readonly [string, (n: number) => string]> = [
  ["a run of **/", capped("**/", (n) => `x${n}`)],
  ["**/a/ repeated", capped("**/a/", (n) => `x${n}`)],
  ["**/*a repeated", capped("**/*a", (n) => `x${n}`)],
  ["**/a* repeated", capped("**/a*", (n) => `x${n}`)],
  ["*. parts", capped("*.", (n) => `x${n}`)],
  ["*a parts", capped("*a", (n) => `*x${n}`)],
  ["one * then a long name", long("a")],
  ["a literal name", long("a", "")],
  ["? parts", capped("?", (n) => `x${n}`)],
  ["mixed **/a*/*. parts", capped("**/a*/*.", (n) => `x${n}`)],
  ["the costliest found", (n) => `**/**/**/***/**/***/**//**//ba/c${n}`],
  ["one * then a long name of é", long("é")],
  ["one * then a long name of 文", long("文")],
  ["[é] then a long name of é", (n) => `${"*[é]".repeat(4)}${"é".repeat(200)}x${n}`],
  ["**/ then é/ parts", long("é/", "**/")],
  ["? then a long name of 文", (n) => `*${"?".repeat(7)}${"文".repeat(200)}x${n}`],
  ["literals", (n) => PathRules.exact(path.join(folders.directory, `${"a".repeat(150)}${n}`))],
  // Over the caps, so lint reports each rule and no check runs it: round 9's `**/*a` and `**/a*` 60 and 200 times (240
  // and 800 wildcards; the first took 745 ms a check at 200 characters, the second 61 s at 1,000), round 4's `**/a/` 40
  // times, and round 5's 102 top-level choices (1,022 characters) and groups of choices repeated.
  ["**/*a 60 times", (n) => `${"**/*a".repeat(60)}x${n}`],
  ["**/*a 200 times", (n) => `${"**/*a".repeat(200)}x${n}`],
  ["**/a* 60 times", (n) => `${"**/a*".repeat(60)}x${n}`],
  ["**/a/ forty times", (n) => `${"**/a/".repeat(40)}x${n}`],
  [
    "top-level choices",
    (n) =>
      `${Array.from({ length: 102 }, (_, k) => `${k.toString(2).padStart(7, "0").replace(/0/g, "a").replace(/1/g, "b")}\\\\|`).join("")}x${n}`,
  ],
  ["groups of choices repeated", (n) => `${"\\\\(a\\\\|b\\\\)\\\\+".repeat(20)}x${n}`],
]

const lists = families.map(([name, make]) => ({
  name,
  rules: [native("**"), ...Array.from({ length: 1_000 }, (_, n) => native(make(n)))],
}))
// The deny of `**` a list starts with, alone.
const alone = (list: (typeof lists)[number]) => list.rules.slice(0, 1)

// Subjects of `length` characters below the session folder: a deep path of `a` folders, one long name of `a`, one long
// name of `.`, one long name of `a` and `b` drawn from a fixed seed, and a path of many short parts of `a`, `b`, `c` and
// `.`; and (review round 6) one long name of `é` and one of `文`, a path of `é` folders, and one long name of different
// CJK characters.
const subjects = (length: number) => {
  const size = length - folders.directory.length - 1
  const deep = "a/".repeat(Math.floor((size - 2) / 2))
  const state = { seed: 1 }
  const draw = () => {
    state.seed = (Math.imul(state.seed ^ (state.seed >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0
    return state.seed % 2 === 0 ? "a" : "b"
  }
  return {
    deep: path.join(folders.directory, `${"c".repeat(size - deep.length - 2)}${deep}zz`),
    name: path.join(folders.directory, "a".repeat(size)),
    dots: path.join(folders.directory, ".".repeat(size)),
    ab: path.join(folders.directory, Array.from({ length: size }, draw).join("")),
    // Parts of two characters, none of dots alone, so the path keeps its length.
    parts: path.join(
      folders.directory,
      ...Array.from({ length: Math.ceil(size / 3) + 1 }, (_, k) => `${"abc"[(k * 7) % 3]}${"abc."[(k * 3) % 4]}`)
        .join("/")
        .slice(0, size)
        .replace(/\/$/, "a")
        .split("/"),
    ),
    "é name": path.join(folders.directory, "é".repeat(size)),
    "文 name": path.join(folders.directory, "文".repeat(size)),
    "é/ parts": path.join(folders.directory, `${"é/".repeat(Math.floor((size - 1) / 2))}${"é".repeat(2 - (size % 2))}`),
    "CJK name": path.join(
      folders.directory,
      Array.from({ length: size }, (_, k) => String.fromCharCode(0x4e00 + k * 7)).join(""),
    ),
  }
}

type Message =
  | { readonly type: "compile" }
  // `families` and `subjects` name the lists and subjects to check, and `pairs`, when given, the only list and subject
  // pairs to check; `passes` is how often each is checked.
  | {
      readonly type: "check"
      readonly length: number
      readonly families: ReadonlyArray<string>
      readonly subjects: ReadonlyArray<string>
      readonly pairs?: ReadonlyArray<readonly [string, string]>
      readonly passes: number
    }

// What a check finds, how long it takes, and the work it counts.
const counted = (subject: string, rules: ReadonlyArray<Permission.Rule>) => {
  const work = Gitignore.work()
  const at = performance.now()
  const found = PermissionMatch.last("Read", [subject], rules, folders)
  return { found, ms: performance.now() - at, work: Gitignore.work() - work }
}

self.onmessage = (event: MessageEvent<Message>) => {
  const message = event.data
  if (message.type === "compile") {
    const problems = lists.flatMap((list) => list.rules.flatMap((rule) => PathRules.lint(rule)))
    postMessage({
      type: "compiled",
      rules: lists.length * 1_001,
      problems: problems.length,
      budget: problems.filter((problem) => problem.kind === "budget").length,
      longest: Math.max(...lists.flatMap((list) => list.rules.map((rule) => rule.resource.length))),
    })
    return
  }
  const places = Object.entries(subjects(message.length)).filter(([name]) => message.subjects.includes(name))
  const rows = lists
    .filter((list) => message.families.includes(list.name))
    .flatMap((list) =>
      places
        .filter(([subject]) => message.pairs?.some((pair) => pair[0] === list.name && pair[1] === subject) ?? true)
        .flatMap(([subject, place]) =>
          Array.from({ length: message.passes }, (_, pass) => {
            // The deny of `**` alone, first, so it has kept its states for the subject when the list is checked and
            // again after it.
            counted(place, alone(list))
            const checked = counted(place, list.rules)
            return {
              family: list.name,
              subject,
              pass,
              length: place.length,
              found: checked.found?.resource ?? null,
              ms: Math.round(checked.ms * 10) / 10,
              work: checked.work / place.length / list.rules.length,
              extra: checked.work - counted(place, alone(list)).work,
            }
          }),
        ),
    )
  postMessage({ type: "checked", rows })
}
postMessage({ type: "ready" })
