import { describe, expect, test } from "bun:test"
import path from "path"

// permissions-3a-p1 (§4.0 P11, §5 test 10, forced timing, class 7): a pathological native path rule stays bounded.
// `compile` and `matches` run synchronously, so the test runner's own timeout cannot fire on a loop in them: they run in a
// Worker, and the test ends the Worker when the deadline passes. The deadline times the work only; loading the module is
// waited for apart. The rows are three shapes on which a backtracking matcher runs without bound, each against a path it
// does not match and one it does: a 1,024-character pattern of repeated `**/` against 4,096-character paths; `**/a/`
// seven times, groups that are not next to each other, against a path 60 folders deep; and `*.` eight times in one name
// against a 100-character name. A pattern over the 1,024-character cap that would match its path matches nothing.
// The `ignore` library's own regular expression takes about 9 s for the `**/a/` row and over a minute for the `*.` row
// (measured on Windows), so the rows pin `Gitignore`'s automaton. On the base there is no `PathRules`, so the Worker
// fails to load. Mutations: test the subject with the library's `ignores` in `PathRules.matches` (the deadline fires);
// lift the 1,024 cap (the row over it then matches, or the deadline fires).

const DEADLINE = 2_000
// Loading a module in a new Worker is not what is timed; this only bounds a Worker that never says it is ready.
const LOAD = 60_000

// Starts the Worker `fixture`, waits for it to load, then posts "go" and returns what it posts within the deadline.
const run = async (fixture: string) => {
  const worker = new Worker(path.join(import.meta.dir, "..", "fixture", fixture))
  const next = (limit: number, what: string) =>
    new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${what} took over ${limit} ms`)), limit)
      worker.onmessage = (event: MessageEvent<unknown>) => {
        clearTimeout(timer)
        resolve(event.data)
      }
      worker.onerror = (event) => {
        clearTimeout(timer)
        reject(new Error(`the Worker failed: ${event.message}`))
      }
    })
  try {
    expect(await next(LOAD, "loading the module")).toEqual({ type: "ready" })
    const result = next(DEADLINE, "the rows")
    worker.postMessage("go")
    return await result
  } finally {
    worker.terminate()
  }
}

describe("permissions-3a test 10: a pathological pattern stays bounded (P11)", () => {
  test("compile and matches finish inside the Worker deadline for three backtracking shapes, and the cap decides a pattern over it", async () => {
    expect(await run("path-rules-deadline.ts")).toEqual({
      type: "done",
      lengths: { capped: 1_024, subject: 4_096, dots: 17, name: 100 },
      rows: [
        { name: "capped, no match", matched: false },
        { name: "capped, a match", matched: true },
        { name: "over the cap", matched: false },
        { name: "*. parts, one long name, no match", matched: false },
        { name: "*. parts, one long name, a match", matched: true },
        { name: "**/a/ parts, a deep path, no match", matched: false },
        { name: "**/a/ parts, a deep path, a match", matched: true },
      ],
    })
  }, 90_000)

  // Coordinator decision of 9 Dec (after review round 2): a list's `!` rules add to the cost of a check and do not
  // multiply it, and the legacy wildcard is matched in time linear in the path (FU-M6-012). Through
  // `PermissionMatch.last`, the matcher every list is decided with, against a subject 20 folders deep: 1,000 native denies
  // and 1,000 `!` denies when none matches, when each match is taken back and when the last is kept; and a legacy deny of
  // six `*` parts against a 400-character path (the regular expression took 11.7 s at 240 characters). Mutations: test
  // every later `!` rule of the group before the rule's own pattern (the "none matches" row then runs a million tests and
  // the deadline fires); test the `!` rules again for each rule before them instead of once per subject (the "taken back"
  // row fires it); match the legacy wildcard with one regular expression again (the six-part row fires it).
  test("1,000 rules and 1,000 ! rules, and a legacy deny of six * parts, finish inside the Worker deadline", async () => {
    expect(await run("match-deadline.ts")).toEqual({
      type: "done",
      rows: [
        { name: "1,000 rules and 1,000 ! rules, none matches", length: expect.any(Number), found: null },
        { name: "1,000 rules and 1,000 ! rules, each match taken back", length: expect.any(Number), found: null },
        {
          name: "1,000 rules and 1,000 ! rules, the last match kept",
          length: expect.any(Number),
          found: "src/**/[k999]eep.txt",
        },
        { name: "1,000 long ! rules after a rule that does not match", length: expect.any(Number), found: null },
        { name: "a legacy deny with six * parts, no match", length: 400, found: null },
        { name: "a legacy deny with six * parts, a match", length: 401, found: "*/*/*/*/*/*b" },
      ],
    })
  }, 90_000)

  // A list's `!` rules are read once per list, not once for each rule that matches. With 2,500 denies and 2,500 `!` denies
  // that each take one back, the list holds more patterns than the table of compiled patterns keeps. The row took 150 to
  // 190 ms on Windows. Mutation: read the `!` rules again for each rule that matches (`??=` as `=` in `PathRules.list`);
  // each read then compiles the patterns the table let go, and the row took over 4 minutes at 3,000 and 3,000.
  test("a list of 2,500 rules and 2,500 ! rules, each match taken back, finishes inside the Worker deadline", async () => {
    expect(await run("list-deadline.ts")).toEqual({ type: "done", rules: 5_000, found: null })
  }, 90_000)
})
