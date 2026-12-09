import { describe, expect, setDefaultTimeout, test } from "bun:test"
import path from "path"
import { Effect, Layer } from "effect"
import { pathRules } from "../fixture/path-rules-module"
import { testEffect } from "../lib/effect"
import { fromDocument, inject, native, readAt, step, tokenFiles } from "../lib/path-rules"
import { runner } from "../lib/permission-runner"

// permissions-3a-p1 (§2.5, §2a B, §4.3, §4.0 P10, §5 test 9, class 7): each bad native path rule is reported once and
// costs only itself. `PathRules.lint` gives the problems of one rule; permissions-17's parser calls it for every native
// `Read(…)` and `Edit(…)` entry, skips an entry that has one, and writes the diagnostic at the document and
// `permissions.<list>.<index>` (§2a B steps 1 and 3 to 5 are that parser's, which lands after this part). Here: one row
// per problem of §2.5 beside valid rules, and the runner row that a list holding every bad entry still decides by its
// valid deny. On the base there is no `PathRules`, and a native rule is a legacy wildcard.

const it = testEffect(Layer.empty)

// The runner row starts a server over a new git repository.
setDefaultTimeout(120_000)

const document = path.resolve("/orbit-lint/config/orbit.json")
const entry = (action: string, pattern: string) =>
  native(action, pattern, "deny", fromDocument("user", document))

// Each bad entry, the problem of §2.5 it has, and text its report must hold where §2.5 says what to write instead.
const bad: ReadonlyArray<{ readonly problem: string; readonly action: string; readonly pattern: string; readonly says?: string }> = [
  // Mutation: drop the empty check; the library makes no rule of it, so it is then reported as unreadable instead.
  { problem: "an empty pattern", action: "Read", pattern: "", says: "empty" },
  { problem: "a pattern longer than 1,024 characters", action: "Read", pattern: `${"a/".repeat(512)}b` },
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
  { problem: "a drive path with a slash", action: "Edit", pattern: "C:/secret", says: "//c/" },
  // Mutation: read only an upper-case drive letter; this row then has no problem.
  { problem: "a drive path with a lower-case letter", action: "Read", pattern: "c:/secret", says: "//c/secret" },
  // Coordinator decision of 9 Dec (after review round 4): a drive after an anchor or a `!` matches nothing on Windows
  // either, so it is reported with the `//c/` spelling, keeping the `!`. Mutation: look for the drive at the start of the
  // pattern only (round 3); these rows then have no problem.
  { problem: "a drive path after //", action: "Read", pattern: "//C:/Users/me/secret/**", says: "//c/Users/me/secret/**" },
  { problem: "a drive path after /", action: "Read", pattern: "/C:/Users/me/secret/**", says: "//c/Users/me/secret/**" },
  { problem: "a lower-case drive path after //", action: "Edit", pattern: "//c:/x", says: "//c/x" },
  { problem: "a drive path after !", action: "Read", pattern: "!C:/Users/me/secret", says: "!//c/Users/me/secret" },
  { problem: "a drive path after !//", action: "Read", pattern: "!//C:\\x", says: "!//c/x" },
  { problem: "a drive path after ./", action: "Read", pattern: "./C:/x", says: "//c/x" },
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
  ["Read", `${"a".repeat(1_024)}`],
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
]

describe("permissions-3a test 9: each bad path rule is reported once and costs only itself (P10)", () => {
  for (const row of bad)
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
      expect(yield* step(s, names.map((name, index) => readAt(`r${index}`, s.root, name)))).toEqual({
        r0: "refused",
        r1: "ran",
        r2: "ran",
      })
    }),
  )
})
