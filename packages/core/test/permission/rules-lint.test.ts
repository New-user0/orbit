import { describe, expect, setDefaultTimeout, test } from "bun:test"
import path from "path"
import { Effect, Layer } from "effect"
import type { Permission } from "@orbit/schema/permission"
import { PathRules } from "@orbit/core/permission/rules"
import { pathRules } from "../fixture/path-rules-module"
import { testEffect } from "../lib/effect"
import { fromDocument, inject, native, readAt, step, tokenFiles } from "../lib/path-rules"
import { runner } from "../lib/permission-runner"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

// permissions-3a-p1 (§2.5, §2a B, §4.3, §4.0 P10, §5 test 9, class 7): each bad native path rule is reported once and
// costs only itself. `PathRules.lint` gives the problems of one rule; permissions-17's parser calls it for every native
// `Read(…)` and `Edit(…)` entry, skips an entry that has one, and writes the diagnostic at the document and
// `permissions.<list>.<index>` (§2a B steps 1 and 3 to 5 are that parser's, which lands after this part). Here: one row
// per problem of §2.5 beside valid rules, and the runner row that a list holding every bad entry still decides by its
// valid deny. On the base there is no `PathRules`, and a native rule is a legacy wildcard.

const it = testEffect(Layer.empty)

// The runner row starts a server over a new git repository.
setDefaultTimeout(CORE_STALL_LIMIT)

const document = path.resolve("/orbit-lint/config/orbit.json")
const entry = (action: string, pattern: string) => native(action, pattern, "deny", fromDocument("user", document))

// Each bad entry, the problem of §2.5 it has, and text its report must hold where §2.5 says what to write instead.
const bad: ReadonlyArray<{
  readonly problem: string
  readonly action: string
  readonly pattern: string
  readonly says?: string
}> = [
  // Mutation: drop the empty check; the library makes no rule of it, so it is then reported as unreadable instead.
  { problem: "an empty pattern", action: "Read", pattern: "", says: "empty" },
  { problem: ":* in the pattern", action: "Read", pattern: "src:*" },
  { problem: "a * the reference calls misplaced", action: "Read", pattern: "a*b" },
  // Coordinator decision of 9 Dec (after review round 2): a pattern is skipped only when none of its `*`s starts or
  // ends it or sits in `**`, after `/` or before `.`, as the reference decides it for the whole pattern.
  { problem: "a * inside a name, before a folder", action: "Read", pattern: "x*y/z" },
  // Coordinator decision of 9 Dec (after review round 4): the reference reads the text as written, so an escaped `*`
  // inside a name is misplaced too.
  { problem: "an escaped * inside a name", action: "Read", pattern: "a\\*b" },
  // Mutation: drop the `#` check; this row then has no problem.
  { problem: "a leading #", action: "Read", pattern: "#secret", says: "\\#" },
  // Mutation: keep the backslashes after the drive in the suggestion.
  { problem: "a drive path with a backslash", action: "Read", pattern: "C:\\keys\\secret", says: "//c/keys/secret" },
  { problem: "a drive path with a slash", action: "Edit", pattern: "C:/secret", says: "//c//secret" },
  // Mutation: read only an upper-case drive letter; this row then has no problem.
  { problem: "a drive path with a lower-case letter", action: "Read", pattern: "c:/secret", says: "//c//secret" },
  // Coordinator decision of 9 Dec (after review round 4): a drive after an anchor or a `!` matches nothing on Windows
  // either, so it is reported with the `//c/` spelling, keeping the `!`. Mutation: look for the drive at the start of the
  // pattern only (round 3); these rows then have no problem.
  {
    problem: "a drive path after //",
    action: "Read",
    pattern: "//C:/Users/me/secret/**",
    says: "//c/Users/me/secret/**",
  },
  {
    problem: "a drive path after /",
    action: "Read",
    pattern: "/C:/Users/me/secret/**",
    says: "//c/Users/me/secret/**",
  },
  { problem: "a lower-case drive path after //", action: "Edit", pattern: "//c:/x", says: "//c//x" },
  { problem: "a drive path after !", action: "Read", pattern: "!C:/Users/me/secret", says: "!//c/Users/me/secret" },
  { problem: "a drive path after !//", action: "Read", pattern: "!//C:\\x", says: "!//c//x" },
  { problem: "a drive path after ./", action: "Read", pattern: "./C:/x", says: "//c//x" },
  // A folder of one part keeps its `/` after `//c//`, and the drive alone is everything on it (`//c/` matches nothing).
  // Mutations: count the trailing `/` as a second part (the folder row then says `//c/x/`); write `//c/` for the drive
  // alone.
  { problem: "a drive path of a folder", action: "Read", pattern: "C:/x/", says: "//c//x/" },
  { problem: "a drive path of the drive alone", action: "Read", pattern: "C:\\", says: "write //c/**" },
  { problem: "a backslash used as a separator", action: "Read", pattern: "src\\secret" },
  // The library writes `[\.-\+]` for it, which the engine refuses; before `Gitignore` caught that, the check of every
  // Read in the runner row below threw. Mutation: drop the `unreadable` check; these two rows then have no problem.
  { problem: "a range out of order", action: "Read", pattern: "[.-+]", says: "out of order" },
  { problem: "a blank pattern", action: "Edit", pattern: "   ", says: "blank" },
  { problem: "Write with a pattern", action: "Write", pattern: "src/x", says: "Edit(" },
  { problem: "NotebookEdit with a pattern", action: "NotebookEdit", pattern: "src/x.ipynb", says: "Edit(" },
  { problem: "Glob with a pattern", action: "Glob", pattern: "src/**", says: "Read(" },
  { problem: "Grep with a pattern", action: "Grep", pattern: "src/**", says: "Read(" },
]

// Valid native path rules, which have no problem: an escape is not a separator.
const good: ReadonlyArray<readonly [string, string]> = [
  ["Read", "*.env"],
  ["Read", "src/**"],
  ["Edit", "//c/secret"],
  ["Read", "~/.ssh/**"],
  ["Read", "/docs/*.md"],
  ["Read", "\\#a"],
  ["Read", "[!x]"],
  // At the caps: 256 characters, and 8 wildcards (a run of `*` is one, an escaped `*` none, a class one). Mutations:
  // count each `*` of a run, or an escaped `*`; the last row then reports the budget.
  ["Read", `${"a".repeat(256)}`],
  ["Read", `${"*a".repeat(8)}`],
  ["Read", "**/***/x\\*?[.][ab]*.?/*"],
  // One `*` in a place a path pattern takes keeps the pattern, whatever its other `*`s (coordinator decision of 9 Dec,
  // after review round 2). Mutation: test each `*` on its own (the earlier rule); these three rows then report a problem.
  ["Read", "docs/*draft*v2"],
  ["Read", "**/a*b"],
  ["Read", "src/*foo*"],
  // Kept by the reference's `**` and `*)` (coordinator decision of 9 Dec, after review round 4).
  ["Read", "a\\**b"],
  ["Read", "x(*)y"],
  // A drive spelled as the report says, after a `!` too.
  ["Read", "!//c/Users/me/secret"],
  // A group with no choice or repeat in it is its characters, and an escaped backslash before `.` is a backslash and one
  // character: both run, so the budget does not take in every escaped backslash before `(` or `.`.
  ["Read", "x\\\\(ab\\\\)y"],
  ["Read", "a\\\\.b"],
  // A trailing `/**` that a space follows is left for the library, which writes `\/.+` for it: a loop of the library's
  // own. Mutation: take a loop of `.` as one a person wrote (`fromLibrary`); this row then reports the budget.
  ["Read", "a/** "],
]

// Coordinator decision of 9 Dec (after review round 5, class 7): a pattern whose expression holds a choice, a group or a
// repeat that the person wrote is over the budget, never run, and reported with what its rule does instead; the loader
// keeps it, so these are not in the runner row's list below (rules.test.ts drives what they do). The reviewer's list of
// round 5 is 1,000 rules of about 100 choices each (7 characters of `a` and `b`, then `\\|`), which took 1.3 to 3.8 s a
// check. Mutation: `bounded` always true in `Gitignore.compile`; these rows then have no problem.
const over: ReadonlyArray<{
  readonly problem: string
  readonly action: string
  readonly pattern: string
  readonly says?: string
}> = [
  { problem: "a choice after an escaped backslash", action: "Read", pattern: "a\\\\|b", says: "every Read path" },
  {
    problem: "top-level choices of 227 characters",
    action: "Read",
    pattern: `${Array.from({ length: 25 }, (_, k) => `${k.toString(2).padStart(7, "0").replace(/0/g, "a").replace(/1/g, "b")}\\\\|`).join("")}x0`,
    says: "a choice, a group or a repeat",
  },
  { problem: "a group with a choice", action: "Read", pattern: "x\\\\(a\\\\|b\\\\)y" },
  {
    problem: "a group of choices repeated",
    action: "Edit",
    pattern: "\\\\(a\\\\|b\\\\)\\\\+",
    says: "every Edit path",
  },
  { problem: "a + after an escaped backslash", action: "Read", pattern: "a\\\\+b" },
  { problem: "a * after an escaped backslash", action: "Read", pattern: "a\\\\*.txt" },
  { problem: "a * after a [ that is not closed before it", action: "Read", pattern: "x[a-z*.md" },
  // Coordinator decision of 10 Dec (after review round 9, class 7): a pattern over 256 characters or 8 wildcards is over
  // the budget. Among them the reviewer's `**/*a` 60 and 200 times, which took 745 ms and 61 s a check, and round 5's
  // top-level choices of 1,022 characters. Mutations: `LENGTH` of 257, or `WILDCARDS` of 9; the first or second row then
  // has no problem.
  { problem: "a pattern of 257 characters", action: "Read", pattern: "a".repeat(257), says: "longer than 256" },
  { problem: "a pattern of 9 wildcards", action: "Read", pattern: "*a".repeat(9), says: "more than 8 wildcards" },
  { problem: "**/*a 60 times", action: "Read", pattern: `${"**/*a".repeat(60)}x0`, says: "every Read path" },
  { problem: "**/*a 200 times", action: "Edit", pattern: `${"**/*a".repeat(200)}x0`, says: "every Edit path" },
  {
    problem: "top-level choices of 1,022 characters",
    action: "Read",
    pattern: `${Array.from({ length: 102 }, (_, k) => `${k.toString(2).padStart(7, "0").replace(/0/g, "a").replace(/1/g, "b")}\\\\|`).join("")}x0`,
    says: "longer than 256",
  },
]

describe("permissions-3a test 9: each bad path rule is reported once and costs only itself (P10)", () => {
  for (const row of [...bad, ...over])
    test(`lint reports ${row.problem} once`, async () => {
      const PathRules = await pathRules()
      const problems = PathRules.lint(entry(row.action, row.pattern))
      expect(problems).toHaveLength(1)
      if (row.says !== undefined) expect(JSON.stringify(problems)).toContain(JSON.stringify(row.says).slice(1, -1))
    })

  for (const [action, pattern] of good)
    test(`lint reports nothing for ${action}(${pattern.length > 40 ? `${pattern.slice(0, 12)}… (${pattern.length})` : pattern})`, async () => {
      const PathRules = await pathRules()
      expect(PathRules.lint(entry(action, pattern))).toEqual([])
    })

  // The list holds every bad entry before a valid deny, as a loader that did not skip them would leave it. The deny still
  // refuses its read, a `#` entry matches nothing, and nothing else in the list is refused. `secret.txt` has no slash, so
  // it matches at any depth: on the base the wildcard is anchored at the resource's start and the read runs, and the
  // wildcard takes `#secret` as a name and refuses its file.
  it.live("a list with every bad entry still refuses by its valid deny, and a # entry matches nothing", () =>
    Effect.gen(function* () {
      const names = ["repo/deep/secret.txt", "repo/#secret", "repo/src/x"]
      const s = yield* runner({ files: tokenFiles(names) })
      const user = fromDocument("user", path.join(s.config, "orbit.json"))
      yield* inject(s, [
        ...bad.map((row) => native(row.action, row.pattern, "deny", user)),
        native("Read", "secret.txt", "deny", user),
      ])
      expect(
        yield* step(
          s,
          names.map((name, index) => readAt(`r${index}`, s.root, name)),
        ),
      ).toEqual({
        r0: "refused",
        r1: "ran",
        r2: "ran",
      })
    }),
  )
})

// Coordinator decision of 9 Dec (after review round 5): the report of a pattern over the budget says what its rule does
// instead, by its effect and its `!`. Mutation: say the deny's outcome for every rule; the allow rows then fail.
describe("PathRules.lint: what a rule over the budget does instead", () => {
  const rows: ReadonlyArray<readonly [string, Permission.Effect, string]> = [
    ["a\\\\|b", "allow", "so this allow is not applied"],
    ["!a\\\\|b", "allow", "so it takes back every path the allows before it match"],
    ["a\\\\|b", "deny", "so it asks for every Read path instead of denying, unless the rules before it deny"],
    ["a\\\\|b", "ask", "so it asks for every Read path, unless the rules before it deny"],
    ["!a\\\\|b", "deny", "so it takes nothing back"],
    ["!a\\\\|b", "ask", "so it takes nothing back"],
  ]
  for (const [pattern, effect, says] of rows)
    test(`${effect} ${pattern}`, () => {
      const problems = PathRules.lint(native("Read", pattern, effect, fromDocument("user", document)))
      expect(problems.map((problem) => [problem.kind, problem.message.endsWith(says)])).toEqual([["budget", true]])
    })

  // Coordinator decision of 10 Dec (after review round 9, class 7): a pattern over a cap is reported with the caps, and
  // review round 7's 170 ranges each after a `*` of its own (a table past 4,096 entries) is over them. Mutation: report a
  // choice's cause for every pattern over the budget (`own.over` unread in `lint`).
  test("a pattern over a cap says so", () => {
    const ranges = `*${Array.from({ length: 170 }, (_, k) => `*[一-${String.fromCharCode(0x4e00 + k * 100 + 99)}]`).join("")}x`
    const problems = PathRules.lint(native("Read", ranges, "deny", fromDocument("user", document)))
    expect(problems.map((problem) => [problem.kind, problem.message])).toEqual([
      [
        "budget",
        "the pattern is longer than 256 characters or holds more than 8 wildcards (each * or run of them, ?, or class), which a path rule does not run, so it asks for every Read path instead of denying, unless the rules before it deny",
      ],
    ])
  })

  // How many wildcards a pattern holds, as the library reads it (`PathRules.wildcards`). A reading that counted fewer than
  // the library runs would let a pattern past the cap; one that counts more only asks sooner. Mutations: count each `*`
  // of a run (`\*` for `\*+`); count an escaped character (no filter); read a class as its characters (no class
  // alternative); each fails a row.
  test("wildcards are counted as the library reads them", () => {
    const rows: ReadonlyArray<readonly [string, number]> = [
      ["*", 1],
      ["**", 1],
      ["***/a", 1],
      ["**/*a", 2],
      ["a/**/b", 1],
      ["?", 1],
      ["??", 2],
      ["\\*", 0],
      ["\\?", 0],
      ["\\[a]", 0],
      ["\\\\*", 1],
      ["[*]", 1],
      ["[?*]", 1],
      ["[a\\]*]", 1],
      ["[ab][!c]", 2],
      ["x[a-z*.md", 2],
      ["[", 1],
      ["~/.ssh/**", 1],
      ["!//c/x/*.env", 1],
    ]
    expect(rows.map((row): readonly [string, number] => [row[0], PathRules.wildcards(row[0])])).toEqual([...rows])
  })
})

// Coordinator decision of 10 Dec (after review round 9, class 8): a literal rule (`=`, as `exact` writes it) names one
// place from the root. One that names none would match nothing, so it is reported and skipped, never kept as a deny that
// never applies; no glob problem is asked of a literal, whose characters are a name's. Mutations: accept every literal
// (no `literal` check in `build`); read a literal as a glob in lint (the `*` rows then report a misplaced `*`).
describe("PathRules.lint: a literal names one place", () => {
  const windows = process.platform === "win32"
  const rows: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
    [windows ? "=/c/Users/me/x" : "=/home/me/x", []],
    [windows ? "=/c/Users/me/" : "=/home/me/", []],
    [windows ? "!=/c/Users/me/x" : "!=/home/me/x", []],
    [windows ? "=/c/a*b/notes*" : "=/home/a*b/notes*", []],
    [windows ? "=/c/x:*/#y" : "=/x:*/#y\\.", []],
    [windows ? "=/C/x" : "=/C/x", []],
    ["=", ["literal"]],
    ["=x", ["literal"]],
    ["=ab/c", ["literal"]],
    ["=./x", ["literal"]],
    ["=/", ["literal"]],
    ["=//x", ["literal"]],
    ["=/x//y", ["literal"]],
    ["=/x/./y", ["literal"]],
    ["=/x/../y", ["literal"]],
    ["=/x/..", ["literal"]],
    ["=/x//", ["literal"]],
    ["!=x", ["literal"]],
    // On Windows the first part is a drive's letter, and a `\` is a separator, which the place never holds.
    ["=/home/x", windows ? ["literal"] : []],
    ["=/c/a\\b", windows ? ["literal"] : []],
    ["=C:/x", ["literal"]],
  ]
  for (const [pattern, kinds] of rows)
    test(pattern, () => {
      expect(
        PathRules.lint(native("Read", pattern, "deny", fromDocument("user", document))).map(
          (problem): string => problem.kind,
        ),
      ).toEqual([...kinds])
    })
})

// Review round 10: a name that starts with `=` is written `\=`, as the report of a literal that names no place says; a
// backslash before `=` is an escape and no separator, so lint keeps it, and the rule matches the name, `!` taking it back.
// Mutations: leave `=` out of the escapes lint takes out (the `\=` rows then report a backslash); drop the spelling from
// the literal report (the first row's `says` fails).
describe("PathRules.lint: a name that starts with =", () => {
  const folders = {
    directory: path.resolve("/orbit-lint/work"),
    config: path.resolve("/orbit-lint/config"),
    home: path.resolve("/orbit-lint/home"),
  }
  const rule = (pattern: string) => native("Read", pattern, "deny", fromDocument("user", document))
  const subject = path.join(folders.directory, "=notes.txt")
  const rows = [
    { pattern: "=notes.txt", kinds: ["literal"], says: true, matches: false },
    { pattern: "\\=notes.txt", kinds: [], says: false, matches: true },
    { pattern: "!\\=notes.txt", kinds: [], says: false, matches: false },
  ]
  for (const row of rows)
    test(row.pattern, () => {
      const problems = PathRules.lint(rule(row.pattern))
      expect({
        kinds: problems.map((problem): string => problem.kind),
        says: problems.some((problem) => problem.message.includes("write \\=")),
        matches: PathRules.matches(rule(row.pattern), subject, folders),
      }).toEqual({ kinds: row.kinds, says: row.says, matches: row.matches })
    })

  test("a ! rule of \\= takes back the name a rule before it matched", () => {
    expect({
      alone: PathRules.matches(rule("*.txt"), subject, folders),
      taken: PathRules.matches(rule("*.txt"), subject, folders, [rule("!\\=notes.txt")]),
      other: PathRules.matches(rule("*.txt"), path.join(folders.directory, "notes.txt"), folders, [
        rule("!\\=notes.txt"),
      ]),
    }).toEqual({ alone: true, taken: false, other: true })
  })
})

// Coordinator decision of 9 Dec (after review round 5, class 8): what the report of a drive path says to write matches
// the place the person wrote and what is below it, and not the same name deeper on the drive. On Windows `//c/<rest>`
// names `<rest>` at any depth of the drive when it is one part, so one part is written after `//c//`; a longer rest is
// anchored already. A folder (`C:/x/`) matches what is below it and not a
// file of its name, and the drive alone matches everything on it (the root is no path below it). Mutation: write `//c/<name>` for one part (round 4's
// advice); the one-part rows then match `C:\Users\x\<name>`.
describe("PathRules.lint: the spelling a drive path's report gives covers only the place written", () => {
  const drives = bad.filter((row) => row.problem.startsWith("a drive path") || row.problem.includes("drive path after"))
  for (const row of drives)
    test.skipIf(process.platform !== "win32")(`${row.pattern}`, () => {
      const message = PathRules.lint(entry(row.action, row.pattern))[0]!.message
      const advised = message.slice(message.indexOf("write ") + "write ".length).replace(/^!/, "")
      // The place the pattern wrote: the drive and what follows it, without a trailing `/**`.
      const place = row.pattern.replace(/^!?(?:\/\/?|\.\/)?/, "").replace(/\/\*\*$/, "")
      const rest = place.slice(3).replaceAll("\\", "/")
      const rule = native(row.action, advised, "deny", fromDocument("user", document))
      expect({
        place: PathRules.matches(rule, place),
        below: PathRules.matches(rule, path.join(place, "f.txt")),
        deeper: PathRules.matches(rule, path.join("C:\\Users\\x", rest)),
        deeperBelow: PathRules.matches(rule, path.join("C:\\Users\\x", rest, "f.txt")),
      }).toEqual({
        place: rest !== "" && !rest.endsWith("/"),
        below: true,
        deeper: rest === "",
        deeperBelow: rest === "",
      })
    })
})
