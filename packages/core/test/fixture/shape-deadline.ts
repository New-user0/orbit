// A Worker for `test/permission/rules-deadline.test.ts`: 1,000 native denies of each long shape, lint-clean or over the
// budget, checked through `PermissionMatch.last`, the matcher every list of rules is decided with. Each list starts with
// a deny of `*`, which every subject meets, so a check reads all 1,000 rules after it before it finds `*` (the last match
// decides, and a deny over the budget asks unless the rules before it deny).
// On `compile` it lints every rule, as the loader does (lint compiles the pattern and keeps it with the rule), and posts
// how long that took; on `check` it checks each list against subjects of the given length twice, and posts what each
// check found and how long it took. Loading the module is left out of what the test times.
import path from "path"
import type { Permission } from "@orbit/schema/permission"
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

// A shape repeated to the length lint keeps, then a name of the rule's own, so the 1,000 patterns differ.
const longest = (unit: string, tail: (n: number) => string) => (n: number) =>
  `${unit.repeat(Math.floor((PathRules.LENGTH - tail(n).length) / unit.length))}${tail(n)}`

// The shape families of the coordinator decision of 9 Dec (after review round 4) and of review round 4.
const families: ReadonlyArray<readonly [string, (n: number) => string]> = [
  ["a run of **/", longest("**/", (n) => `x${n}`)],
  ["**/a/ repeated", longest("**/a/", (n) => `x${n}`)],
  ["**/a/ forty times", (n) => `${"**/a/".repeat(40)}x${n}`],
  ["*. parts", longest("*.", (n) => `x${n}`)],
  ["*a parts", longest("*a", (n) => `*x${n}`)],
  ["one * then a long name", (n) => `*${"a".repeat(90)}x${n}`],
  ["a literal name", longest("a", (n) => `x${n}`)],
  ["? parts", longest("?", (n) => `x${n}`)],
  ["mixed **/a*/*. parts", longest("**/a*/*.", (n) => `x${n}`)],
  // Review round 5: 102 top-level choices of 7 characters of `a` and `b`, each after `\\|`, and groups of choices
  // repeated, each a pattern over the budget, which lint reports and the matcher never runs.
  [
    "top-level choices",
    (n) =>
      `${Array.from({ length: 102 }, (_, k) => `${k.toString(2).padStart(7, "0").replace(/0/g, "a").replace(/1/g, "b")}\\\\|`).join("")}x${n}`,
  ],
  ["groups of choices repeated", longest("\\\\(a\\\\|b\\\\)\\\\+", (n) => `x${n}`)],
  // Review round 6: a name of one character outside ASCII after a `*`, Latin-1 and CJK, a name of classes of one, and
  // `**/` then parts of one, which a check asked the engine about again at each place of a subject of that character;
  // and a name of `?` after a `*`, which a subject of different CJK characters asks about a new character at each place.
  ["one * then a long name of é", (n) => `*${"é".repeat(185)}x${n}`],
  ["one * then a long name of 文", (n) => `*${"文".repeat(185)}x${n}`],
  ["one * then a long name of [é]", (n) => `*${"[é]".repeat(185)}x${n}`],
  ["**/ then é/ parts", (n) => `**/${"é/".repeat(90)}x${n}`],
  ["one * then a long name of ?", (n) => `*${"?".repeat(185)}x${n}`],
]

const lists = families.map(([name, make]) => ({
  name,
  rules: [native("*"), ...Array.from({ length: 1_000 }, (_, n) => native(make(n)))],
}))

// Subjects of `length` characters below the session folder: a deep path of `a` folders, one long name of `a`, one long
// name of `.`, and one long name of `a` and `b` drawn from a fixed seed, as review round 5's subjects were; and (review
// round 6) one long name of `é` and one of `文`, a path of `é` folders, and one long name of different CJK characters.
const subjects = (length: number) => {
  const size = length - folders.directory.length - 1
  const folders2000 = "a/".repeat(Math.floor((size - 2) / 2))
  const state = { seed: 1 }
  const draw = () => {
    state.seed = (Math.imul(state.seed ^ (state.seed >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0
    return state.seed % 2 === 0 ? "a" : "b"
  }
  return {
    deep: path.join(folders.directory, `${"c".repeat(size - folders2000.length - 2)}${folders2000}zz`),
    name: path.join(folders.directory, "a".repeat(size)),
    dots: path.join(folders.directory, ".".repeat(size)),
    ab: path.join(folders.directory, Array.from({ length: size }, draw).join("")),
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
  // `families` and `subjects` name the lists and subjects to check (all when left out), and `pairs`, when given, the only
  // list and subject pairs to check; `passes` is how often each is checked; with `legacy`, each check is also timed with
  // the rules in the legacy syntax, for comparison.
  | {
      readonly type: "check"
      readonly length: number
      readonly families?: ReadonlyArray<string>
      readonly subjects?: ReadonlyArray<string>
      readonly pairs?: ReadonlyArray<readonly [string, string]>
      readonly passes: number
      readonly legacy?: true
    }

const time = <T>(work: () => T) => {
  const at = performance.now()
  const result = work()
  return { result, ms: performance.now() - at }
}

self.onmessage = (event: MessageEvent<Message>) => {
  const message = event.data
  if (message.type === "compile") {
    const linted = time(() => lists.flatMap((list) => list.rules.flatMap((rule) => PathRules.lint(rule))))
    postMessage({ type: "compiled", rules: lists.length * 1_001, problems: linted.result.length, ms: linted.ms })
    return
  }
  const places = Object.entries(subjects(message.length)).filter(([name]) => message.subjects?.includes(name) ?? true)
  const rows = lists
    .filter((list) => message.families?.includes(list.name) ?? true)
    .flatMap((list) =>
      places
        .filter(([subject]) => message.pairs?.some((pair) => pair[0] === list.name && pair[1] === subject) ?? true)
        .flatMap(([subject, place]) =>
          Array.from({ length: message.passes }, (_, pass) => {
            const checked = time(() => PermissionMatch.last("Read", [place], list.rules, folders))
            const legacy = message.legacy
              ? time(() =>
                  PermissionMatch.last(
                    "Read",
                    [place],
                    list.rules.map((rule) => ({ action: rule.action, resource: rule.resource, effect: rule.effect })),
                    folders,
                  ),
                ).ms
              : undefined
            return {
              family: list.name,
              subject,
              pass,
              length: place.length,
              found: checked.result?.resource ?? null,
              ms: checked.ms,
              legacy,
            }
          }),
        ),
    )
  postMessage({ type: "checked", rows })
}
postMessage({ type: "ready" })
