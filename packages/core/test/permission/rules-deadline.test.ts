import { describe, expect, test } from "bun:test"
import path from "path"
import { Gitignore } from "@orbit/core/permission/gitignore"
import { PermissionMatch } from "@orbit/core/permission/match"
import { PathRules } from "@orbit/core/permission/rules"
import type { Permission } from "@orbit/schema/permission"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

// permissions-3a-p1 (§4.0 P11, §5 test 10, forced timing, class 7): a pathological native path rule stays bounded.
// `compile` and `matches` run synchronously, so the test runner's own timeout cannot fire on a loop in them: they run in a
// Worker, and the test ends the Worker when the deadline passes. The deadline times the work only; loading the module is
// waited for apart. The rows are three shapes on which a backtracking matcher runs without bound, each against a path it
// does not match and one it does: `**/` eight times, the wildcard cap, against 4,096-character paths; `**/a/` seven
// times, groups that are not next to each other, against a path 60 folders deep; and `*.` eight times in one name
// against a 100-character name. A deny of `**/` 700 times is over the cap, so it matches every path as an ask, a path it
// would not match among them. The `ignore` library's own regular expression takes about 9 s for the `**/a/` row and
// over a minute for the `*.` row (measured on Windows), so the rows pin `Gitignore`'s automaton. On the base there is no
// `PathRules`, so the Worker fails to load. Mutations: test the subject with the library's `ignores` in
// `PathRules.matches` (the deadline fires); lift the wildcard cap (the row over it then matches nothing).

const DEADLINE = 2_000
// Loading a module in a new Worker is not what is timed; this only bounds a Worker that never says it is ready.
const LOAD = 60_000

// Starts the Worker `fixture` and waits for it to load; `ask` posts a message and returns what the Worker posts back
// within `limit` ms.
const open = async (fixture: string) => {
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
  } catch (error) {
    worker.terminate()
    throw error
  }
  return {
    ask: <T = unknown>(message: unknown, limit: number, what: string) => {
      const result = next(limit, what)
      worker.postMessage(message)
      return result as Promise<T>
    },
    close: () => worker.terminate(),
  }
}

// Starts the Worker `fixture`, posts "go" and returns what it posts within the deadline.
const run = async (fixture: string) => {
  const worker = await open(fixture)
  try {
    return await worker.ask("go", DEADLINE, "the rows")
  } finally {
    worker.close()
  }
}

describe("permissions-3a test 10: a pathological pattern stays bounded (P11)", () => {
  test("compile and matches finish inside the Worker deadline for three backtracking shapes, and the cap decides a pattern over it", async () => {
    expect(await run("path-rules-deadline.ts")).toEqual({
      type: "done",
      lengths: { capped: 28, subject: 4_096, dots: 17, name: 100 },
      rows: [
        { name: "capped, no match", matched: false },
        { name: "capped, a match", matched: true },
        { name: "over the cap", matched: true },
        { name: "*. parts, one long name, no match", matched: false },
        { name: "*. parts, one long name, a match", matched: true },
        { name: "**/a/ parts, a deep path, no match", matched: false },
        { name: "**/a/ parts, a deep path, a match", matched: true },
      ],
    })
  }, CORE_STALL_LIMIT)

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
  }, CORE_STALL_LIMIT)

  // A list's `!` rules are read once per list, not once for each rule that matches. With 2,500 denies and 2,500 `!` denies
  // that each take one back, a read for each match walks the whole list 2,500 times. Mutation: read the `!` rules again
  // for each rule that matches (`??=` as `=` in `PathRules.list`); the deadline fires.
  test("a list of 2,500 rules and 2,500 ! rules, each match taken back, finishes inside the Worker deadline", async () => {
    expect(await run("list-deadline.ts")).toEqual({ type: "done", rules: 5_000, found: null })
  }, CORE_STALL_LIMIT)
})

// The budgets of a check (class 7; coordinator decision of 10 Dec after review round 14: no single formula, each row
// pins its own). Counted work (`Gitignore.work`) is held to `K` a character of the subject and a rule of the list by the
// shape, generated, class and `!` rows, and to `K` × (length of the subject as given + length of what it resolves to) a
// rule by the rows of deep documents, folders and spellings, whose lists are linted and whose Location is met before the
// check (`bound`); the steps a first check takes once (a Location's folders, a document of a rule no lint compiled, the
// patterns let go at `HELD`) are pinned on their own. A pattern over the caps of 256 characters and 8 wildcards is never
// run, so under them the automaton has a bounded number of runs and loops and its work per character is a constant. `K`
// is set at about two and a half times the most a search found: a hill climb over patterns at the caps and subjects of
// `a`, `b`, `c`, `.` and `/` (16 seeds, up to 5,000 steps each) found at most 101 a character, for runs of `**/` against
// names of many short parts, and the fixed rows below count at most what they print. The count does not depend on the
// machine's load, so it holds on a loaded runner; the deadlines below only stop a check that has lost its budget.
const K = 256

// What a list of 1,000 rules over the caps counts past the deny of `**` before them: two steps a rule, the one it is asked
// about and the one read for the list's `!` rules once the deny matches (`PathRules.list`); no automaton runs for them.
// The deny is the path pattern `**`: a native rule of `*` is the whole tool (permissions-17 D1), which no path is read for.
const OVER_STEPS = 2 * 1_000

// Each list is linted first, as the loader does, which compiles each pattern once and keeps it with its rule; the checks
// then compile nothing. Each list starts with a deny of `**`, which every subject meets, so each check reads all 1,000
// rules before it finds `**`. The deadlines are measured limits, each at least twice the worst time measured under load,
// rounded up to 5 s: see the PR body for the numbers.
const COMPILE = 30_000
const CHECK = 10_000
const LONG = 40_000
const WRITE = 5_000
const OVER = 5_000

// Re-plan of review round 4 (class 7): `Gitignore.expression` writes the library's expression in one pass per replacer,
// and `Gitignore.compile` is linear in the pattern too, so patterns of 128 KB of each shape on which a library replacer
// backtracks are written and compiled in well under a second (about 0.4 s on Windows). A replacer that tried each start
// of a run again would take 128 squared times what it takes for 1 KB. Mutations, each firing the deadline: the library's
// own star replacer (`(^|[^\\]+)(\\\*)+(?=.+)`, about 33 s), its trailing-space replacer (about 20 s), its escaped-space
// replacer (`(\\+?)\s`, about 7.5 s), and its class replacer (about 25 s), each in place of the one pass.
describe("Gitignore: writing and compiling are linear in the pattern", () => {
  test("patterns of 128 KB of each backtracking shape are written and compiled inside the deadline", async () => {
    const worker = await open("expression-deadline.ts")
    try {
      const done = await worker.ask<{
        readonly rows: ReadonlyArray<{ readonly name: string; readonly written: boolean }>
      }>("go", WRITE, "writing the patterns")
      expect(done.rows.map((row) => [row.name, row.written])).toEqual([
        ["a run of names", true],
        ["a run of folders", true],
        ["a run of backslashes", true],
        ["a run of backslashes before a space", true],
        ["a run of [ before a /", true],
        ["stars between names", true],
        ["a run of **/", true],
        ["128 runs of backslashes of 8 KB", true],
      ])
    } finally {
      worker.close()
    }
  }, CORE_STALL_LIMIT)
})

// `shape-deadline.ts` holds 1,000 native denies of each shape (coordinator decisions of 9 Dec after review round 4, and
// of 10 Dec after review round 9): at the caps, runs of `**/`, `**/a/`, `**/*a`, `**/a*`, `*.`, `*a` and `?`, a long
// name after a `*`, a literal name, mixed parts, the costliest pattern a search found, names outside ASCII and literals;
// over the caps, the reviewer's `**/*a` and `**/a*` 60 and 200 times, `**/a/` forty times, top-level choices and
// repeated groups of choices. A list past the caps counts what the deny of `**` alone counts and two steps a rule more
// (`OVER_STEPS`). Mutation: no caps in `build`; lint then reports only the 2,000 rules of choices, and the lists past the
// caps run (the `**/*a` 200 times list took 61 s a check at 1,000 characters in review round 9). That the count covers
// every step is the exact count rows', below.
describe("permissions-3a: 1,000 rules of each shape, at the caps and over them (class 7)", () => {
  const capped = [
    "a run of **/",
    "**/a/ repeated",
    "**/*a repeated",
    "**/a* repeated",
    "*. parts",
    "*a parts",
    "one * then a long name",
    "a literal name",
    "? parts",
    "mixed **/a*/*. parts",
    "the costliest found",
    "literals",
  ]
  const outside = [
    "one * then a long name of é",
    "one * then a long name of 文",
    "[é] then a long name of é",
    "**/ then é/ parts",
    "? then a long name of 文",
  ]
  const over = [
    "**/*a 60 times",
    "**/*a 200 times",
    "**/a* 60 times",
    "**/a/ forty times",
    "top-level choices",
    "groups of choices repeated",
  ]
  const plain = ["deep", "name", "dots", "ab", "parts"]
  const letters = ["é name", "文 name", "é/ parts", "CJK name"]
  type Row = {
    readonly family: string
    readonly subject: string
    readonly pass: number
    readonly length: number
    readonly found: string | null
    readonly ms: number
    readonly work: number
    readonly extra: number
  }
  // For the PR: the most a list's check counted per character and rule, and the slowest check.
  const report = (name: string, rows: ReadonlyArray<Row>) =>
    console.log(
      `${name}: work at most ${Math.max(...rows.map((row) => row.work)).toFixed(2)} a character and rule; the slowest check ${Math.max(...rows.map((row) => row.ms))} ms`,
    )
  // Each check found the deny of `**`, counted no more than `K`, and, over the caps, no more than the deny of `**` alone.
  const shape = (row: Row) => ({
    family: row.family,
    subject: row.subject,
    length: row.length,
    found: row.found,
    bounded: row.work <= K,
    ...(over.includes(row.family) ? { extra: row.extra } : {}),
  })
  const expected = (families: ReadonlyArray<string>, subjects: ReadonlyArray<string>, length: number, passes: number) =>
    families.flatMap((family) =>
      subjects.flatMap((subject) =>
        Array.from({ length: passes }, () => ({
          family,
          subject,
          length,
          found: "**",
          bounded: true,
          ...(over.includes(family) ? { extra: OVER_STEPS } : {}),
        })),
      ),
    )

  test("each check against 200- and 1,000-character paths counts no more than K, and a rule over the caps is never run", async () => {
    const worker = await open("shape-deadline.ts")
    try {
      expect(await worker.ask({ type: "compile" }, COMPILE, "linting the lists")).toMatchObject({
        type: "compiled",
        rules: 23_023,
        problems: 6_000,
        budget: 6_000,
      })
      const checked = await worker.ask<{ readonly rows: ReadonlyArray<Row> }>(
        { type: "check", length: 200, passes: 2, families: capped, subjects: plain },
        CHECK,
        "checking the lists",
      )
      report("200 characters", checked.rows)
      expect(checked.rows.map(shape)).toEqual(expected(capped, plain, 200, 2))
      const letter = await worker.ask<{ readonly rows: ReadonlyArray<Row> }>(
        { type: "check", length: 200, passes: 2, families: outside, subjects: letters },
        CHECK,
        "checking the lists of characters outside ASCII",
      )
      report("outside ASCII", letter.rows)
      expect(letter.rows.map(shape)).toEqual(expected(outside, letters, 200, 2))
      const past = await worker.ask<{ readonly rows: ReadonlyArray<Row> }>(
        { type: "check", length: 1_000, passes: 1, families: over, subjects: plain },
        OVER,
        "checking the lists over the caps",
      )
      report("over the caps", past.rows)
      expect(past.rows.map(shape)).toEqual(expected(over, plain, 1_000, 1))
    } finally {
      worker.close()
    }
  }, CORE_STALL_LIMIT)

  test("each check against 4,096-character paths counts no more than K, and a rule over the caps is never run", async () => {
    const worker = await open("shape-deadline.ts")
    const long = ["a run of **/", "**/a/ repeated", "**/*a repeated", "*. parts", "the costliest found", "literals"]
    try {
      await worker.ask({ type: "compile" }, COMPILE, "linting the lists")
      const checked = await worker.ask<{ readonly rows: ReadonlyArray<Row> }>(
        { type: "check", length: 4_096, passes: 1, families: [...long, ...over], subjects: ["deep", "name", "parts"] },
        LONG,
        "checking the lists",
      )
      report("4,096 characters", checked.rows)
      expect(checked.rows.map(shape)).toEqual(expected([...long, ...over], ["deep", "name", "parts"], 4_096, 1))
    } finally {
      worker.close()
    }
  }, CORE_STALL_LIMIT)
})

// The bound holds for generated lists, not only for named shapes (coordinator decisions of 9 Dec after review round 5,
// and of 10 Dec after review rounds 7 to 9). `generated-deadline.ts` makes a seeded list of 1,000 native Read and Edit
// rules that mixes every syntax feature the matcher accepts (`*`, `**`, `?`, classes, ranges, escapes, choices, groups
// and repeats after an escaped backslash, every anchor, `!`, each effect) and characters from the whole range (ASCII,
// Latin-1, CJK, astral pairs and lone halves, a combining mark, `İ`, `ı`, `ß`, `ſ`, `ǅ`, the Kelvin sign), each up to the
// caps of 256 characters and 8 wildcards (one in sixteen past the wildcard cap) and kept only when lint finds no
// problem but the budget's, and checks it through `PermissionMatch.last` for Read and Edit against 14 paths of 200 code
// units, four of them names of codes drawn from wide ranges. Each of 50 seeds runs in a child process of its own, three at
// a time; each check runs once, from nothing kept (`fresh`: the units kept before the
// first check, 0), counts no more than `K` (`Gitignore.work` per character of its subject and per rule of the list) and
// takes no more than `SANE`, at most a fifth of the rules are over the budget (so the budget is the work of rules that
// run), and the heap grows by no more than 20 MB from before the list is made to after its checks. Mutation: run two
// seeds in one process, sharing what the first kept (the second's `fresh` is then above 0).
// `SANE` is the loose wall-clock deadline of one check, a measured limit: twice the worst check measured under load,
// rounded up to 5 s (see the PR body). `SEED` only stops a child that has lost its budget, which fails on `K` and `SANE`
// first; the child's start waits on the runner's C: disk, so it is 10 s under the stall limit (fixture/runner-stall.ts).
const SEED = CORE_STALL_LIMIT - 10_000
const SANE = 5_000

describe("permissions-3a: 50 generated lists of 1,000 rules (coordinator decision of 9 Dec, after review round 5)", () => {
  type Seed = {
    readonly seed: number
    readonly rules: number
    readonly over: number
    readonly negative: number
    readonly fresh: number
    readonly lengths: ReadonlyArray<number>
    readonly checks: number
    readonly slowest: { readonly ms: number; readonly legacy: number }
    readonly work: number
    readonly heap: number
  }
  const fixture = path.join(import.meta.dir, "..", "fixture", "generated-deadline.ts")
  const child = async (seed: number) => {
    const at = performance.now()
    const proc = Bun.spawn([process.execPath, fixture, String(seed)], { stdout: "pipe", stderr: "pipe" })
    const timer = setTimeout(() => proc.kill(), SEED)
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    clearTimeout(timer)
    if (code !== 0)
      throw new Error(`seed ${seed} ended with ${code} (over ${SEED} ms when killed): ${err.slice(0, 500)}`)
    return { ...(JSON.parse(out.trim().split("\n").at(-1)!) as Seed), process: Math.round(performance.now() - at) }
  }

  test("each check counts no more than K and takes no more than SANE, and each heap grows by no more than 20 MB", async () => {
    const seeds = Array.from({ length: 50 }, (_, index) => index + 1)
    const results: Array<Seed & { readonly process: number }> = []
    const next = { at: 0 }
    await Promise.all(
      Array.from({ length: 3 }, async () => {
        while (next.at < seeds.length) results.push(await child(seeds[next.at++]!))
      }),
    )
    // For the PR: the seed with the slowest check, the most a heap grew, and the longest a process took.
    const slowest = results.reduce((worst, result) => (result.slowest.ms > worst.slowest.ms ? result : worst))
    console.log(
      `the slowest seed: ${JSON.stringify(slowest)}; the most a heap grew: ${Math.max(...results.map((result) => result.heap))} MB; the longest process: ${Math.max(...results.map((result) => result.process))} ms`,
    )
    expect(
      results
        .toSorted((a, b) => a.seed - b.seed)
        .map((result) => ({
          seed: result.seed,
          rules: result.rules,
          mixed: result.over > 0 && result.negative > 0,
          fresh: result.fresh,
          lengths: result.lengths,
          checks: result.checks,
          work: result.work <= K,
          run: result.over <= 200,
          sane: result.slowest.ms <= SANE,
          heap: result.heap <= 20,
        })),
    ).toEqual(
      seeds.map((seed) => ({
        seed,
        rules: 1_000,
        mixed: true,
        fresh: 0,
        lengths: [200],
        checks: 28,
        work: true,
        run: true,
        sane: true,
        heap: true,
      })),
    )
  }, 600_000)
})

// Lists of character classes, against names of characters no check met before (class 7; coordinator decisions of 10 Dec
// after review rounds 7 and 9). `class-deadline.ts` lints a deny of `**` and 1,000 native denies of `*` then the shape's
// classes, then checks the list through `PermissionMatch.last` against six names of 197 characters new to each check, in
// a process of its own, so the first check starts from nothing its patterns kept (`kept`: `Gitignore.cached()` is 0 before
// anything runs); 300 other rules of the shape's own kind run first, so the runtime has compiled the code the checks run. The shapes: classes
// of a CJK range and one character each, no two alike in the list, and the same in every rule; ranges whose ends cut the
// CJK range apart, against names that take a different class at each place; such ranges each after a `*` over 88, 20 and
// 32 ends; classes of `!` and one character; classes against names of Latin, Greek, Cyrillic, CJK and the halves of
// astral characters; astral characters; and classes of `İ`, `ı`, `ß`, `ſ`, `ǅ`, the Kelvin sign and `µ` with Greek
// ranges, against names of Greek and Cyrillic letters of both cases. Each shape runs twice, one child at a time. At the
// caps each rule holds as many classes as 256 characters and 8 wildcards take, and each check counts no more than `K`.
// Over them each rule holds the classes the reviews found (160 of a CJK range, 190 ranges, 88 runs, …), so lint reports
// each and no check runs it: the check counts what the deny of `**` alone counts and two steps a rule more (`extra` is
// `OVER_STEPS`). In both, each check takes no
// more than `SANE` and the heap grows by no more than 20 MB over the six. Mutation: no caps in `build` (the rows over
// the caps then run every rule, and `extra` is millions). `CLASS_CHILD` only stops a child that has lost its budget, 10 s
// under the stall limit, as `SEED` does.
const CLASS_CHILD = CORE_STALL_LIMIT - 10_000

describe("permissions-3a: 1,000 rules of character classes, the first check from nothing their patterns kept (class 7)", () => {
  type Shape = {
    readonly problems: number
    readonly budget: number
    readonly longest: number
    readonly kept: number
    readonly checks: ReadonlyArray<{
      readonly ms: number
      readonly work: number
      readonly extra: number
      readonly found: string | null
      readonly length: number
    }>
    readonly heap: number
  }
  const shapes = [
    "distinct ranges",
    "shared ranges",
    "split ranges",
    "split runs",
    "runs of 20 ends",
    "runs of 32 ends",
    "two-character classes",
    "wide subjects",
    "astral",
    "case folds",
  ]
  const fixture = path.join(import.meta.dir, "..", "fixture", "class-deadline.ts")
  const child = async (shape: string, mode: "cap" | "over") => {
    const proc = Bun.spawn([process.execPath, fixture, shape, mode], { stdout: "pipe", stderr: "pipe" })
    const timer = setTimeout(() => proc.kill(), CLASS_CHILD)
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    clearTimeout(timer)
    if (code !== 0)
      throw new Error(`${shape} ended with ${code} (over ${CLASS_CHILD} ms when killed): ${err.slice(0, 500)}`)
    return { shape, mode, ...(JSON.parse(out.trim().split("\n").at(-1)!) as Shape) }
  }

  test("each check counts no more than K at the caps and two steps a rule past the deny of ** over them, and the heap grows by no more than 20 MB", async () => {
    const results: Array<Shape & { readonly shape: string; readonly mode: "cap" | "over" }> = []
    for (const shape of shapes) for (const mode of ["cap", "over"] as const) results.push(await child(shape, mode))
    // For the PR: each shape's checks, its work, and how far its heap grew.
    console.log(
      results
        .map(
          (result) =>
            `${result.shape} (${result.mode}): ${result.checks.map((check) => check.ms).join(" ")} ms, work ${Math.max(...result.checks.map((check) => check.work))}, heap ${result.heap} MB`,
        )
        .join("\n"),
    )
    expect(
      results.map((result) => ({
        shape: result.shape,
        mode: result.mode,
        problems: [result.problems, result.budget],
        capped: result.longest <= 256,
        kept: result.kept,
        checks: result.checks.map((check) => ({
          found: check.found,
          length: check.length,
          work: check.work <= K,
          ...(result.mode === "over" ? { extra: check.extra } : {}),
          sane: check.ms <= SANE,
        })),
        heap: result.heap <= 20,
      })),
    ).toEqual(
      shapes.flatMap((shape) =>
        (["cap", "over"] as const).map((mode) => ({
          shape,
          mode,
          problems: mode === "cap" ? [0, 0] : [1_000, 1_000],
          capped: mode === "cap",
          kept: 0,
          checks: Array.from({ length: 6 }, () => ({
            found: "**",
            length: 200,
            work: true,
            ...(mode === "over" ? { extra: OVER_STEPS } : {}),
            sane: true,
          })),
          heap: true,
        })),
      ),
    )
  }, CORE_STALL_LIMIT)
})

// What each of `Gitignore`'s reductions saves, counted rather than timed, so a row fails on the line it pins whatever the
// machine's load. `Gitignore.work` counts every step of a check: about 5 a character to scan the subject and mark where a
// match ends, one to look a character up in a kept state, and for a character the machine works out a state for, each
// place read, each way followed, each live loop tested and each place hashed. Each row bounds that count per character
// of the subject, on the first check and on a second check of the same subject. The rows run the engine itself, on
// patterns past the caps too, which `PathRules` never runs. Mutations (measured on Windows; each row's own count is
// deterministic): leave runs of one loop apart (`simplify`; the `**/` row reads 629 a character); let no later loop stand
// in for a place (the list `read` writes left as it is; the `**/a/` forty times row reads 345, the `**/a/` repeated row
// 2,039, the `*.` and `*a` rows 135 and the 88 ranges 244); read the places of a run two at a time (`RUN` of 2; the `*`
// then 90 `a` and 1,018 `a` rows read 51 and 261); run a pattern the subject is too short for or has too few `/` for
// (`min`, `slashes`; the last two rows read 6.6 and 6); keep no state (`FRESH` of 0; the second check of the `**/` row
// reads 28.5); give each `*` a run of its own (no head in `runsOf`; the 88 ranges row reads 23.8, the `*` then 1,018 `a`
// row 24.9).
describe("Gitignore: the work of a check, per character of the subject", () => {
  const longest = (unit: string, tail = "x") => `${unit.repeat(Math.floor((1_024 - tail.length) / unit.length))}${tail}`
  const deep = (length: number) => {
    const folders = "a/".repeat(Math.floor((length - 2) / 2))
    return `${"c".repeat(length - folders.length - 2)}${folders}zz`
  }
  const rows: ReadonlyArray<{
    readonly name: string
    readonly pattern: string
    readonly subject: string
    readonly first: number
    readonly again: number
  }> = [
    { name: "a run of **/, a deep path", pattern: longest("**/"), subject: deep(200), first: 7.5, again: 6.6 },
    {
      name: "**/a/ forty times, a deep path",
      pattern: `${"**/a/".repeat(40)}x`,
      subject: deep(200),
      first: 37,
      again: 34,
    },
    {
      name: "one * then 90 a, a long name",
      pattern: `*${"a".repeat(90)}x`,
      subject: "a".repeat(200),
      first: 10.7,
      again: 10.3,
    },
    { name: "**/a/ repeated, a deep path", pattern: longest("**/a/"), subject: deep(4_096), first: 30.2, again: 30 },
    {
      name: "*. parts, a long name of dots",
      pattern: longest("*."),
      subject: ".".repeat(4_096),
      first: 7.6,
      again: 7.5,
    },
    { name: "*a parts, a long name", pattern: longest("*a", "*x"), subject: "a".repeat(4_096), first: 7.6, again: 7.5 },
    {
      name: "one * then 1,018 a, a long name",
      pattern: `*${"a".repeat(1_018)}x`,
      subject: "a".repeat(4_096),
      first: 24,
      again: 24,
    },
    { name: "a literal name, a long name", pattern: longest("a"), subject: "a".repeat(4_096), first: 7.3, again: 7.3 },
    // A character of the class that left the list as it was is skipped (`read`). Mutation: read each such character
    // again (`steady` always -1); the row then reads 34.4, and the `*` then 1,018 `a` row 127.
    {
      name: "200 [a-z] after a *, a long name of one letter",
      pattern: `*${"[a-z]".repeat(200)}x`,
      subject: "q".repeat(4_096),
      first: 6.9,
      again: 6.9,
    },
    { name: "? parts, a long name of dots", pattern: longest("?"), subject: ".".repeat(4_096), first: 7.3, again: 7.3 },
    // 88 ranges each after a `*` of its own, against a name that takes a character of a different class at each place.
    // Each `*` begins the run of the range after it, and the places of a match that starts again are read without being
    // kept, so one run is live past a place.
    {
      name: "88 ranges each after a *, a name of a different class at each place",
      pattern: `*${Array.from({ length: 88 }, (_, k) => `*[一-${String.fromCharCode(0x4e00 + k * 200 + 199)}]`).join("")}x`,
      subject: Array.from({ length: 197 }, (_, k) => String.fromCharCode(0x4e00 + (k % 88) * 200 + (k % 7))).join(""),
      first: 15.1,
      again: 14.1,
    },
    // Not run, so only the scan counts: the first pattern needs 1,024 characters, and the second 204 `/`.
    {
      name: "a literal name, a path too short for it",
      pattern: longest("a"),
      subject: deep(400),
      first: 5.52,
      again: 5.52,
    },
    {
      name: "**/a/ repeated, a long name",
      pattern: longest("**/a/"),
      subject: "a".repeat(4_096),
      first: 5.01,
      again: 5.01,
    },
  ]
  for (const row of rows)
    test(row.name, () => {
      const pattern = Gitignore.compile(row.pattern)!
      const counted = () => {
        const before = Gitignore.work()
        Gitignore.hits(pattern, row.subject)
        return (Gitignore.work() - before) / row.subject.length
      }
      const first = counted()
      const again = counted()
      expect({ first, again }).toEqual({ first: Math.min(first, row.first), again: Math.min(again, row.again) })
    })

  // The counter counts every step (coordinator decision of 10 Dec, after review round 9): the count of one check is the
  // same on every run and every platform, so a step left out changes it. `**/*a` four times (the caps' 8 wildcards)
  // against a deep path of 200 characters, from a pattern compiled anew, and a literal of 40 characters folded and
  // compared with a path of 200. Mutations: count no live loop tested against a place (`work++` out of the loop that
  // drops places in `read`; the first count falls to 1,564), no way followed (1,592), no character looked up in a kept
  // state (`room.work++` out of `walk`), no scan of the subject (`hits`), no folded code unit (`fold`); each fails a cell.
  test("the counter counts every step of a check", () => {
    const pattern = Gitignore.compile(`${"**/*a".repeat(4)}x`)!
    const counted = (check: () => unknown) => {
      const before = Gitignore.work()
      check()
      return Gitignore.work() - before
    }
    const subject = deep(200)
    const key = Gitignore.fold(`${"A/".repeat(20)}x`)
    const folded = Gitignore.fold(subject)
    expect({
      first: counted(() => Gitignore.hits(pattern, subject)),
      again: counted(() => Gitignore.hits(pattern, subject)),
      fold: counted(() => Gitignore.fold(subject)),
      literal: counted(() => Gitignore.literal(key, folded)),
    }).toEqual({ first: 1_615, again: 1_305, fold: 200, literal: 341 })
  })

  // Letting every pattern's states go when the kept units pass `HELD` is a step for each pattern let go. A check of `*`
  // against an empty subject keeps one state, the first, so its one `hold` is where the cap is passed. Patterns of `*` are each checked so: first until the cap is passed, so that only they are kept, then until
  // one more would pass it, and the next check lets them all go before it lists its own pattern. Its state is new, so it
  // works as a check of the same pattern from nothing kept, but for the patterns it lets go. Mutation: count nothing when
  // the cap lets the states go (`room.work += held.caches.length` in `hold`).
  test("letting the kept states go at the cap is a step for each pattern let go", () => {
    const check = () => {
      const before = Gitignore.work()
      Gitignore.hits(Gitignore.compile("*")!, "")
      return Gitignore.work() - before
    }
    const grow = () => {
      const before = Gitignore.cached()
      check()
      return Gitignore.cached() - before
    }
    while (grow() > 0);
    const units = grow()
    while (Gitignore.cached() + units <= Gitignore.HELD) check()
    const listed = Gitignore.holders()
    const passing = check()
    const fresh = check()
    expect({ units, many: listed > 1_000, extra: passing - fresh }).toEqual({ units: 6, many: true, extra: listed })
  })

  // A check keeps at most `FRESH` (16) new states, and a pattern at most `STATES` (128), however many states its
  // subjects pass through. Mutations: keep every new state of a check (the forty row then keeps about 120); keep every state
  // (the pattern then keeps 300 or more).
  test("a check keeps at most 16 new states, and a pattern at most 128", () => {
    // A path of 60 folders leads `**/a/` forty times through about 120 states.
    const forty = Gitignore.compile(`${"**/a/".repeat(40)}x`)!
    Gitignore.hits(forty, `${"a/".repeat(60)}zz`)
    const pattern = Gitignore.compile(longest("**/a/"))!
    Array.from({ length: 300 }, (_, index) => Gitignore.hits(pattern, `${"a/".repeat(index + 210)}zz`))
    expect({ one: forty.program.cache.kept, all: pattern.program.cache.kept <= 128 }).toEqual({
      one: Math.min(forty.program.cache.kept, 17),
      all: true,
    })
  })

  // Review round 7 (class 7): a check reads a character by its class, and never asks the engine or learns an answer.
  // The code units no set of a pattern tells apart are one class (`Alphabet`), so a pattern has as many classes as its
  // sets tell apart, whatever its subjects hold: 200 codes no check met before cost what one code does. Mutations: give
  // each span of the ends of the ranges a class of its own (no `signatures` in `classesOf`; the counts rise, 164 to 330
  // for the shared row); give each fold group that its sets put apart no class of its own (the `[k]` and `[İı]i` rows then
  // match a case they do not, in `rules-units.test.ts`).
  const char = (code: number) => String.fromCharCode(code)
  const classRows: ReadonlyArray<readonly [string, string, number]> = [
    ["90 é", `*${"é".repeat(90)}x`, 4],
    ["90 文", `*${"文".repeat(90)}x`, 4],
    ["90 [é]", `*${"[é]".repeat(90)}x`, 4],
    ["é/ parts", `**/${"é/".repeat(90)}x`, 5],
    ["90 ?", `*${"?".repeat(90)}x`, 3],
    [
      "160 classes of a CJK range",
      `*${Array.from({ length: 160 }, (_, k) => `[${char(0x3400 + k)}一-鿿]`).join("")}x`,
      164,
    ],
    [
      "190 ranges that end apart",
      `*${Array.from({ length: 190 }, (_, k) => `[一-${char(0x4e00 + k * 100 + 99)}]`).join("")}x`,
      193,
    ],
    ["[a-z] and a name", "*[a-z]*.txt", 6],
    ["[k]", "[k]", 3],
  ]
  test("a pattern has as many classes as its sets tell apart", () => {
    expect(classRows.map((row) => [row[0], Gitignore.compile(row[1])!.program.alphabet.count])).toEqual(
      classRows.map((row) => [row[0], row[2]]),
    )
  })

  // Six names of 197 characters no check met before, against the 160 classes: each character is read with one class
  // look-up and one row look-up per live run, and the characters of each name are one class, so a later name goes
  // through the states the first one kept, and works less than the first. The round-6 code asked the engine 18 million
  // times for the first check of the reviewer's list of these rules (1.5 s). Mutation: keep a state's next state by code
  // (`walk`); each later name then works as much as the first.
  test("names of characters no check met go through the states the first kept", () => {
    const pattern = Gitignore.compile(classRows[5]![1])!
    const work = Array.from({ length: 6 }, (_, check) => {
      const before = Gitignore.work()
      Gitignore.hits(pattern, Array.from({ length: 197 }, (_, k) => char(0x4e00 + check * 197 + k)).join(""))
      return Math.round(((Gitignore.work() - before) / 197) * 10) / 10
    })
    expect({ first: work[0]! <= 18, later: work.slice(1).every((each) => each < work[0]!) }).toEqual({
      first: true,
      later: true,
    })
  })

  // What every pattern keeps is capped: 1,000 patterns of the 160 classes, each led through new states by six names, keep
  // more than `HELD` units in all, so the cap lets every pattern's states go, and what is kept stays at or under it.
  // Mutation: never let them go (`hold` without its first branch); the units then pass `HELD`.
  test("the states every pattern keeps stay under one cap", () => {
    const patterns = Array.from({ length: 1_000 }, (_, n) => Gitignore.compile(`${classRows[5]![1]}${n}`)!)
    const most = Array.from({ length: 6 }, (_, check) => {
      const subject = Array.from({ length: 197 }, (_, k) => char(0x4e00 + check * 197 + k)).join("")
      return Math.max(...patterns.map((pattern) => (Gitignore.hits(pattern, subject), Gitignore.cached())))
    })
    expect({ under: most.every((units) => units > 0 && units <= Gitignore.HELD) }).toEqual({ under: true })
  })

  // A table holds at most `ENTRIES` (4,096) entries: 170 ranges that end apart, each after a `*` of its own, list about
  // 14,000, so the pattern is over the budget for its table (lint reports it, `rules-lint.test.ts`) and `PathRules` never
  // runs it; `Gitignore.hits` still builds it when asked, and matches. 88 such ranges list 4,006 and are kept. At the
  // edge, 89 ranges then `x` list 4,096 and are kept, and 89 then `xy` list 4,097 and are over. Mutations: build every
  // table whatever its size (`tableOf` with no `limit`); the first row is then bounded. Cap the table one entry lower, or
  // one entry higher (`>` for `>=` in `tableOf`); the edge rows then swap.
  test("a pattern whose table would pass 4,096 entries is over the budget", () => {
    const ranges = (count: number, tail = "x") =>
      `*${Array.from({ length: count }, (_, k) => `*[一-${char(0x4e00 + k * 100 + 99)}]`).join("")}${tail}`
    const over = Gitignore.compile(ranges(170))!
    const kept = Gitignore.compile(ranges(88))!
    const edge = Gitignore.compile(ranges(89))!
    const past = Gitignore.compile(ranges(89, "xy"))!
    expect({
      over: [over.bounded, over.over, over.program.table === undefined],
      matched: Gitignore.hits(over, `${Array.from({ length: 170 }, (_, k) => char(0x4e00 + k * 100)).join("")}x`),
      kept: [kept.bounded, kept.over, kept.program.table!.rowClass.length],
      edge: [edge.bounded, edge.over, edge.program.table!.rowClass.length],
      past: [past.bounded, past.over, past.program.table, past.program.later!().rowClass.length],
    }).toEqual({
      over: [false, "table", true],
      matched: [true],
      kept: [true, undefined, 4_006],
      edge: [true, undefined, Gitignore.ENTRIES],
      past: [false, "table", undefined, Gitignore.ENTRIES + 1],
    })
  })

  // Under the caps a table stays far under its own: 256 characters, 8 of them `*` and each other a character no other is,
  // need 257 entries.
  test("a pattern at the caps of characters each a set of its own needs 257 entries", () => {
    const text = Array.from(
      { length: 8 },
      (_, k) => `*${Array.from({ length: 31 }, (_, j) => char(0x4e00 + k * 40 + j)).join("")}`,
    ).join("")
    const pattern = Gitignore.compile(text)!
    expect({
      length: text.length,
      wildcards: PathRules.wildcards(text),
      over: pattern.over,
      entries: (pattern.program.table ?? pattern.program.later!()).rowClass.length,
    }).toEqual({ length: 256, wildcards: 8, over: undefined, entries: 257 })
  })

  // What the patterns keep is counted where it is kept: a pattern's `units` are two for each of its states, two for each
  // run live in one, and two for each way from one state to the next, and `Gitignore.cached()` is the sum over the
  // patterns listed as keeping any (`Gitignore.holders()`). Passing the cap lets every other pattern's states go and
  // lists it no more. Mutations: count no way between states (`walk`), or a state as two whatever its runs (`keep`); add
  // nothing to a pattern's own count (`hold`); leave the sum as it was when a pattern lets its states go at `STATES`
  // (`keep`); leave another pattern's count of states or of units, or the list, as it was when the cap is passed (`hold`).
  test("what each pattern keeps is counted once, and passing the cap lets every other pattern's go", () => {
    const fillers = Array.from({ length: 1_000 }, (_, n) => Gitignore.compile(`${classRows[5]![1]}${n}`)!)
    const name = (check: number) => Array.from({ length: 197 }, (_, k) => char(0x4e00 + check * 197 + k)).join("")
    // The fillers are led through new states until the sum falls, which a filler alone does not do before it keeps 128
    // states: the cap was passed, and from then on only the patterns of this test keep anything.
    const passed = (() => {
      for (let check = 0; check < 6; check++)
        for (const [index, pattern] of fillers.entries()) {
          const before = Gitignore.cached()
          Gitignore.hits(pattern, name(check))
          if (Gitignore.cached() < before) return index
        }
      return -1
    })()
    const left = fillers.filter(
      (pattern, index) =>
        index !== passed &&
        (pattern.program.cache.kept !== 0 ||
          pattern.program.cache.units !== 0 ||
          pattern.program.cache.held ||
          pattern.program.cache.first !== undefined ||
          pattern.program.cache.states.size !== 0),
    ).length
    // 300 paths lead `**/a/` repeated through more than `STATES` (128) states, so it lets its own go.
    const own = Gitignore.compile(longest("**/a/"))!
    const kept = Array.from({ length: 300 }, (_, index) => {
      Gitignore.hits(own, `${"a/".repeat(index + 210)}zz`)
      return own.program.cache.kept
    })
    const small = Gitignore.compile("*.txt")!
    Gitignore.hits(small, "a.txt")
    Gitignore.hits(small, "b/c.txt")
    const units = (pattern: Gitignore.Pattern) =>
      [...pattern.program.cache.states.values()]
        .flat()
        .reduce((sum, state) => sum + 2 + 2 * state.runs.length + 2 * (state.next?.size ?? 0), 0)
    const mine = [...fillers, own, small]
    expect({
      passed: passed > 0,
      left,
      reset: kept.some((count, index) => index > 0 && count < kept[index - 1]!),
      small: small.program.cache.units,
      sum: Gitignore.cached(),
      listed: Gitignore.holders(),
    }).toEqual({
      passed: true,
      left: 0,
      reset: true,
      small: units(small),
      sum: mine.reduce((sum, pattern) => sum + pattern.program.cache.units, 0),
      listed: mine.filter((pattern) => pattern.program.cache.held).length,
    })
  })

  // Review round 5 (class 7): the reviewer's list, 1,000 rules of 102 top-level choices of 7 characters of `a` and `b`
  // after a deny of `**`, checked against the session folder and 190 characters of `a` and `b`, through
  // `PermissionMatch.last`. Each pattern is over the budget, so no automaton runs for them and the check reads only what
  // the deny of `**` alone reads, and two steps for each of them: the one it is asked about, and the one read for the
  // list's `!` rules once the deny of `**` matches (`PathRules.list`). That deny still decides. Mutation: `bounded` always
  // true in `Gitignore.compile`; the check then reads about 39 million places more (and takes seconds).
  test("1,000 rules of top-level choices are read with no work of the automaton", () => {
    const folders = {
      directory: path.resolve("/orbit-work/repo"),
      config: path.resolve("/orbit-work/cfg"),
      home: path.resolve("/orbit-work/home"),
    }
    const deny = (resource: string) => ({
      action: "Read",
      resource,
      effect: "deny" as const,
      origin: { source: "session" as const, syntax: "native" as const },
    })
    const ab = (k: number) => k.toString(2).padStart(7, "0").replace(/0/g, "a").replace(/1/g, "b")
    const rules = [
      deny("**"),
      ...Array.from({ length: 1_000 }, (_, n) =>
        deny(`${Array.from({ length: 102 }, (_, k) => `${ab((k + n) % 128)}\\\\|`).join("")}x${n}`),
      ),
    ]
    const subject = path.join(folders.directory, Array.from({ length: 190 }, (_, k) => ab(k * 37)[k % 7]).join(""))
    const counted = (list: ReadonlyArray<ReturnType<typeof deny>>) => {
      const before = Gitignore.work()
      const found = PermissionMatch.last("Read", [subject], list, folders)
      return { found: found?.resource, effect: found?.effect, work: Gitignore.work() - before }
    }
    // The first check that meets the Location works out its folders (`PathRules.list`); both counts are of later ones.
    counted([deny("**")])
    const alone = counted([deny("**")])
    expect(counted(rules)).toEqual({ found: "**", effect: "deny", work: alone.work + 2 * 1_000 })
  })
})

// The deadline of a check of the lists in `takers-deadline.ts`, a measured limit (see its row).
const TAKERS = 10_000
// Only stops a child that has lost its budget; the row fails on `TAKERS` first. 10 s under the stall limit, as `SEED` is.
const TAKERS_CHILD = CORE_STALL_LIMIT - 10_000

// The steps `PathRules.list` takes around the engine (class 7; review round 10). The counter counts every step a check of
// a native path rule takes (`Gitignore.work`), including those of the list: one for each rule it is asked about, one for
// each rule read for the `!` rules, each character of a key it builds (the anchor's short name and the subject, a group
// with its document block's short name, a group and its place), each character of an anchor's folder it compares a
// subject with (a drive's root, on Windows), each level of a subject it reads (twice for a rule that matches, once for
// each `!` rule tested) and each halving of the search for the first `!` rule after a match. The rows use literals and a
// `!` allow over the caps, whose counts are the same on every run however much the engine keeps, so the count is exact;
// the Location is met once before them, so its folders are already worked out. The short name of a document block is of
// one width, so the count does not depend on the blocks named before. Mutations, each changing a count: drop any one
// `Gitignore.spend` of `PathRules.list`, `after`, `takenFrom` or `takersOf`; find the first `!` rule with `findIndex`
// again (no halving counted).
describe("PathRules.list: the steps of a check around the engine (class 7)", () => {
  const windows = process.platform === "win32"
  const root = path.parse(process.cwd()).root
  const folders = { directory: path.join(root, "s"), config: path.join(root, "cfg"), home: path.join(root, "home") }
  const subject = path.join(folders.directory, "x")
  const rule = (
    resource: string,
    effect: Permission.Effect,
    origin: Omit<Permission.Origin, "syntax"> = { source: "session" },
  ): Permission.Rule => ({ action: "Read", resource, effect, origin: { ...origin, syntax: "native" } })
  PermissionMatch.last("Read", [subject], [rule("x", "deny")], folders)
  const counted = (rules: ReadonlyArray<Permission.Rule>) => {
    rules.forEach((each) => PathRules.lint(each))
    const before = Gitignore.work()
    const found = PermissionMatch.last("Read", [subject], rules, folders)
    return { found: found?.resource ?? null, work: Gitignore.work() - before }
  }

  test("the counter counts every step of a list", () => {
    const literal = PathRules.exact(subject)
    // A deny taken back by the `!` literal after it, beside a `!` rule of the person's own document, which stands for
    // another folder and so is only read; and an allow taken back by a `!` allow over the caps, which takes every level.
    const user = { source: "config" as const, scope: "user", document: path.join(folders.config, "orbit.json") }
    expect({
      deny: counted([rule(literal, "deny"), rule(`!${literal}`, "deny"), rule("!/y", "deny", user)]),
      allow: counted([
        rule(literal, "allow"),
        rule(`!${windows ? `//${literal[2]}/` : "//"}${"a".repeat(300)}`, "allow"),
      ]),
    }).toEqual({ deny: { found: null, work: windows ? 172 : 141 }, allow: { found: null, work: windows ? 138 : 107 } })
  })

  // Coordinator decision of 9 Dec (after review round 2): a list's `!` rules must not multiply the cost of a check. In
  // `takers-deadline.ts`, a child process, each rule of a list matches and the `!` rule after it takes it back, so the
  // check walks every rule: 20,000 of each, then 160,000 of each. Each check counts no more than `K` per character of
  // the subject and per rule, and takes no more than `TAKERS`, a measured limit: the worst of 12 checks of the larger list
  // measured with four at once beside four busy loops was 1,270 ms (about 880 ms idle) on Windows, and `TAKERS` is
  // rounded up past twice that for runners slower than that machine. Mutation: find the first `!` rule after a match by
  // a scan (`takers.findIndex((taker) => taker.index > index)`, round 9): the larger list then takes 25.5 s.
  test("a list whose every rule is taken back by the ! rule after it costs no more than K and TAKERS", async () => {
    const proc = Bun.spawn([process.execPath, path.join(import.meta.dir, "..", "fixture", "takers-deadline.ts")], {
      stdout: "pipe",
      stderr: "pipe",
    })
    const timer = setTimeout(() => proc.kill(), TAKERS_CHILD)
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    clearTimeout(timer)
    if (code !== 0)
      throw new Error(`the child ended with ${code} (killed after ${TAKERS_CHILD} ms): ${err.slice(0, 500)}`)
    const rows = JSON.parse(out.trim().split("\n").at(-1)!) as ReadonlyArray<{
      readonly name: string
      readonly rules: number
      readonly found: string | null
      readonly ms: number
      readonly work: number
    }>
    console.log(`the lists of ! rules that take back the rule before them: ${JSON.stringify(rows)}`)
    expect(
      rows.map((row) => ({
        name: row.name,
        rules: row.rules,
        found: row.found,
        work: row.work <= K,
        ms: row.ms <= TAKERS,
      })),
    ).toEqual([
      { name: "20,000 pairs", rules: 40_000, found: null, work: true, ms: true },
      { name: "160,000 pairs", rules: 320_000, found: null, work: true, ms: true },
    ])
  }, CORE_STALL_LIMIT)
})

// Review round 11 (class 7): what a rule supplies besides its pattern (the document it came from, at any depth; a
// literal of any length; how its action is spelled) and the folders of the Location are worked out once, for the rule
// when it is compiled and for the Location the first time a check meets it, and never again for a check. So the work of
// a later check through `PermissionMatch.last` stays within its budget (`bound`), whatever the depth of the documents: each
// anchor kind and each scope of document, against a subject of a few characters outside the anchor's folder and one
// inside it. A relative subject is taken from the session folder, so what it resolves to holds that folder (review
// round 12). Each list is linted first, as the loader does, and the Location met once before it is counted. Mutations:
// work out the document's folder again in each check (the round-10 walk in `list`), or name an anchor in a check's keys
// by its folder (`origin\0${root}`); the deep rows then pass the budget. Count a literal's whole length (`key.length` in
// `Gitignore.literal`); the long literal row passes it.
describe("PathRules.list: a check's budget in the subject as given and as resolved, its list linted and its Location met (class 7)", () => {
  const windows = process.platform === "win32"
  const root = path.parse(process.cwd()).root
  const deep = (depth: number, from = root) => path.join(from, ...Array.from({ length: depth }, () => "a"))
  const short = path.join(root, "y")
  const rule = (resource: string, effect: Permission.Effect, origin: Omit<Permission.Origin, "syntax">) =>
    ({ action: "Read", resource, effect, origin: { ...origin, syntax: "native" } }) as Permission.Rule
  const project = (depth: number, name = "orbit.json") => ({
    source: "config" as const,
    scope: "project",
    document: path.join(deep(depth), ".orbit", name),
  })
  const agent = {
    source: "agent" as const,
    scope: "project",
    document: path.join(deep(1_000), ".orbit", "agents", "team", "x.md"),
  }
  const session = { source: "session" as const }
  const near = { directory: path.join(root, "s"), config: path.join(root, "cfg"), home: path.join(root, "home") }
  const far = {
    directory: deep(1_000),
    config: deep(1_000, path.join(root, "c")),
    home: deep(1_000, path.join(root, "h")),
  }
  const drive = windows ? `//${root[0]!.toLowerCase()}/` : "//"
  // The budget these rows pin for a check of `subjects` against `rules` rules, its list linted and its Location met
  // before it: K × (length of the subject as given + length of the resolved subject), a rule, for each subject. A
  // subject resolves to nothing when it is relative and there is no Location; an empty one with no Location counts as
  // one character.
  const bound = (subjects: ReadonlyArray<string>, folders: PathRules.Folders | undefined, rules: number) =>
    K *
    rules *
    subjects.reduce((sum, subject) => {
      const resolved =
        folders !== undefined
          ? path.resolve(folders.directory, subject).length
          : path.isAbsolute(subject)
            ? path.resolve(subject).length
            : 0
      return sum + Math.max(1, subject.length + resolved)
    }, 0)
  const rows: ReadonlyArray<{
    readonly name: string
    readonly rules: ReadonlyArray<Permission.Rule>
    readonly subject: string
    readonly folders: PathRules.Folders
    readonly found: string | null
  }> = [
    ...[300, 500, 1_000].map((depth) => ({
      name: `a project document ${depth} deep, a subject outside it`,
      rules: [rule("/x", "deny", project(depth))],
      subject: short,
      folders: near,
      found: null,
    })),
    {
      name: "a project document 1,000 deep, a subject inside it",
      rules: [rule("/x", "deny", project(1_000))],
      subject: path.join(deep(1_000), "x"),
      folders: near,
      found: "/x",
    },
    {
      name: "1,000 rules of a document 300 deep, a subject outside it",
      rules: Array.from({ length: 1_000 }, (_, n) => rule(`/x${n}`, "deny", project(300))),
      subject: short,
      folders: near,
      found: null,
    },
    {
      name: "1,000 documents 300 deep, a rule each, a subject outside them",
      rules: Array.from({ length: 1_000 }, (_, n) =>
        rule("/x", "deny", { ...project(300), document: path.join(deep(300), `p${n}`, ".orbit", "orbit.json") }),
      ),
      subject: short,
      folders: near,
      found: null,
    },
    {
      name: "a local document 1,000 deep",
      rules: [rule("/x", "deny", { ...project(1_000, "orbit.local.json"), scope: "local" })],
      subject: short,
      folders: near,
      found: null,
    },
    {
      name: "a settings file named on the command line, 1,000 deep",
      rules: [rule("/x", "deny", { source: "config", scope: "flag", document: path.join(deep(1_000), "s.json") })],
      subject: short,
      folders: near,
      found: null,
    },
    {
      name: "an agent file 1,000 deep",
      rules: [rule("/x", "deny", agent)],
      subject: short,
      folders: near,
      found: null,
    },
    {
      name: "an agent file 1,000 deep, a subject inside its project",
      rules: [rule("/x", "deny", agent)],
      subject: path.join(deep(1_000), "x"),
      folders: near,
      found: "/x",
    },
    {
      name: "the person's own document in a config folder 1,000 deep",
      rules: [rule("/x", "deny", { source: "config", scope: "user", document: path.join(far.config, "orbit.json") })],
      subject: short,
      folders: far,
      found: null,
    },
    {
      name: "inline config, a session folder 1,000 deep",
      rules: [rule("/x", "deny", { source: "config", scope: "inline" })],
      subject: short,
      folders: far,
      found: null,
    },
    {
      name: "a home folder 1,000 deep",
      rules: [rule("~/x", "deny", session)],
      subject: short,
      folders: far,
      found: null,
    },
    {
      name: "a session rule, a session folder 1,000 deep",
      rules: [rule("x", "deny", session)],
      subject: short,
      folders: far,
      found: null,
    },
    {
      name: "a session rule, a relative subject outside it in a session folder 1,000 deep",
      rules: [rule("x", "deny", session)],
      subject: "y",
      folders: far,
      found: null,
    },
    {
      name: "a session rule, a relative subject it matches in a session folder 1,000 deep",
      rules: [rule("x", "deny", session)],
      subject: "x",
      folders: far,
      found: "x",
    },
    {
      name: "the filesystem root",
      rules: [rule("//y", "deny", session)],
      subject: short,
      folders: far,
      found: windows ? null : "//y",
    },
    {
      name: "a drive's root",
      rules: [rule(`${drive}y`, "deny", session)],
      subject: short,
      folders: far,
      found: `${drive}y`,
    },
    {
      name: "a literal of 100,000 characters",
      rules: [rule(PathRules.exact(path.join(deep(50_000), "x")), "deny", session)],
      subject: short,
      folders: near,
      found: null,
    },
    {
      name: "a ! rule of a document 1,000 deep takes back a rule of it",
      rules: [rule("/x", "deny", project(1_000)), rule("!/x", "deny", project(1_000))],
      subject: path.join(deep(1_000), "x"),
      folders: near,
      found: null,
    },
    {
      name: "1,000 ! rules of documents 1,000 deep after a rule that matches",
      rules: [
        rule(`${drive}y`, "deny", session),
        ...Array.from({ length: 1_000 }, (_, n) => rule(`!/x${n}`, "deny", project(1_000))),
      ],
      subject: short,
      folders: near,
      found: `${drive}y`,
    },
  ]
  for (const row of rows)
    test(row.name, () => {
      row.rules.forEach((each) => PathRules.lint(each))
      // The Location is worked out the first time a check meets it, as `permission.ts` keeps one for each Location.
      PermissionMatch.last("Read", [path.join(root, "warm")], [rule("x", "deny", session)], row.folders)
      const before = Gitignore.work()
      const found = PermissionMatch.last("Read", [row.subject], row.rules, row.folders)
      const work = Gitignore.work() - before
      expect({
        found: found?.resource ?? null,
        within: work <= bound([row.subject], row.folders, row.rules.length),
      }).toEqual({ found: row.found, within: true })
    })

  // Coordinator decision of 10 Dec (after review round 13): the budget holds for a subject as given, in each spelling
  // below, and not only for one already resolved. A subject with `.` or `..` parts, repeated or trailing separators,
  // a drive-relative or UNC-shaped spelling is read as given before it resolves, so it can be far longer than what it
  // resolves to, and a short relative one far shorter. Each spelling is checked through `PermissionMatch.last` in a
  // Location whose session folder is 2,000 deep (the reviewer's), against two lists. The first holds a rule of every
  // anchor kind (a drive, or the root outside Windows; home; the session folder; a project document's folder; the
  // session folder a `/x` rule of inline config stands for; and `//q`), an ask of `<root>/w/x` that a `!` ask after it
  // takes back, a deny literal of `<root>/w/x` that a `!` literal takes back, and a deny over the caps that asks for
  // every subject, so every rule is asked about. The second is the first without the `!` literal and the deny over the
  // caps, which shows where the subject resolved: the literal of `<root>/w/x`, the session folder (the `/x` rule of
  // inline config), or neither. Mutations: count the subject as given 512 times for each rule that places it
  // (`Gitignore.spend(512 * key.length)` in `below` of `PathRules.list`); the rows of a long spelling pass the budget.
  // Count what it resolves to 512 times for each rule that places it (`relative`); the rows of a short relative
  // subject and of an empty one pass it. Count each rule asked about 300 times; the row of an empty subject with no
  // Location passes it.
  describe("the budget holds for each spelling these rows list (review round 13)", () => {
    const top = path.join(root, "w")
    const directory = path.join(top, ...Array.from({ length: 2_000 }, () => "a"))
    const folders = { directory, config: path.join(root, "cfg"), home: path.join(root, "home") }
    const target = path.join(top, "x")
    const literal = PathRules.exact(target)
    const over = `${"**/".repeat(9)}q`
    const kept = [
      rule(`${drive}w/x`, "ask", session),
      rule(literal, "deny", session),
      rule(`!${drive}w/x`, "ask", session),
      rule("~/x", "deny", session),
      rule("x", "deny", session),
      rule("/x", "deny", project(1_000)),
      rule("/x", "deny", { source: "config", scope: "inline" }),
      rule("//q", "deny", session),
    ]
    const taken = [...kept, rule(`!${literal}`, "deny", session), rule(over, "deny", session)]
    // What each spelling resolves to in the Location: `<root>/w/x`, the session folder's `x`, or somewhere else.
    const spellings: ReadonlyArray<{
      readonly name: string
      readonly subjects: ReadonlyArray<string>
      readonly folders?: PathRules.Folders
      readonly kept: string | null
    }> = [
      { name: "a relative lead that climbs out", subjects: [`${"../".repeat(2_000)}x`], kept: literal },
      { name: "./ parts", subjects: [`${"./".repeat(2_000)}x`], kept: "/x" },
      { name: "an absolute subject with .. parts", subjects: [`${top}${"/b/..".repeat(2_000)}/x`], kept: literal },
      { name: "an absolute subject with . parts", subjects: [`${top}${"/.".repeat(2_000)}/x`], kept: literal },
      { name: "repeated separators", subjects: [`${top}${"/".repeat(2_000)}x`], kept: literal },
      { name: "trailing separators", subjects: [`${target}${"/".repeat(2_000)}`], kept: literal },
      { name: "backslash separators", subjects: [`${"..\\".repeat(2_000)}x`], kept: windows ? literal : null },
      { name: "a drive-relative spelling", subjects: [windows ? `${root[0]}:x` : "C:x"], kept: windows ? "/x" : null },
      {
        name: "a UNC-shaped spelling",
        subjects: [`\\\\srv\\share\\${"..\\".repeat(2_000)}x`],
        kept: null,
      },
      { name: "a short relative subject", subjects: ["y"], kept: null },
      { name: "an empty subject", subjects: [""], kept: null },
      { name: "an empty subject with no Location", subjects: [""], folders: undefined, kept: null },
      { name: "a lead with no Location", subjects: [`${"../".repeat(2_000)}x`], folders: undefined, kept: null },
      {
        name: "two spellings in one check",
        subjects: [`${"../".repeat(2_000)}x`, `${"./".repeat(2_000)}x`],
        kept: "/x",
      },
    ]
    const counted = (
      list: ReadonlyArray<Permission.Rule>,
      subjects: ReadonlyArray<string>,
      at: PathRules.Folders | undefined,
    ) => {
      list.forEach((each) => PathRules.lint(each))
      PermissionMatch.last("Read", [path.join(root, "warm")], [rule("x", "deny", session)], folders)
      const before = Gitignore.work()
      const found = PermissionMatch.last("Read", subjects, list, at)
      return {
        found: found === undefined ? null : `${found.effect} ${found.resource}`,
        within: Gitignore.work() - before <= bound(subjects, at, list.length),
      }
    }
    for (const row of spellings)
      test(row.name, () => {
        const at = "folders" in row ? row.folders : folders
        expect({ taken: counted(taken, row.subjects, at), kept: counted(kept, row.subjects, at) }).toEqual({
          // The `/x` deny of inline config, at the session folder, is a deny no `!` rule takes back, so it holds over
          // the ask.
          taken: { found: row.kept === "/x" ? "deny /x" : `ask ${over}`, within: true },
          kept: { found: row.kept === null ? null : `deny ${row.kept}`, within: true },
        })
      })
  })

  // Coordinator decision of 10 Dec (after review round 12): a relative subject is resolved against the session folder
  // once per check, however many anchors its rules stand at, so each further anchor costs a check the same whatever the
  // session folder's length. The anchors are the folders of 50 project documents, each deeper than the subject resolves
  // to, so placing the subject below one costs its key alone. Mutation: resolve the subject again for each anchor (no
  // `resolved` map in `PathRules.list`); each further anchor then costs the session folder's length too, and the far row
  // counts about 2,000 a rule more than the near one.
  test("a relative subject is resolved once per check, however many anchors its rules stand at", () => {
    const rules = Array.from({ length: 50 }, (_, n) =>
      rule("/x", "deny", { ...project(1_100), document: path.join(deep(1_100), `p${n}`, ".orbit", "orbit.json") }),
    )
    rules.forEach((each) => PathRules.lint(each))
    const counted = (list: ReadonlyArray<Permission.Rule>, folders: PathRules.Folders) => {
      PermissionMatch.last("Read", [path.join(root, "warm")], [rule("x", "deny", session)], folders)
      const before = Gitignore.work()
      expect(PermissionMatch.last("Read", ["y"], list, folders)).toBeUndefined()
      return Gitignore.work() - before
    }
    // What each anchor after the first adds to a check.
    const each = (folders: PathRules.Folders) => (counted(rules, folders) - counted(rules.slice(0, 1), folders)) / 49
    expect(each(far)).toBe(each(near))
  })

  // Resolving a relative subject is counted, a step a character of what it resolves to. The rule's anchor is the folder
  // of a project document deeper than the subject resolves to, so placing the subject below it costs its key alone, and a
  // session folder 1,000 deep adds to a check exactly what it adds to the resolved subject. Mutation: count the subject
  // as written (`subject.length` in `resolve` of `PathRules.list`); the far check then counts what the near one does.
  test("resolving a relative subject costs a step a character of what it resolves to", () => {
    const rules = [rule("/x", "deny", project(1_100))]
    rules.forEach((each) => PathRules.lint(each))
    const counted = (folders: PathRules.Folders) => {
      PermissionMatch.last("Read", [path.join(root, "warm")], [rule("x", "deny", session)], folders)
      const before = Gitignore.work()
      expect(PermissionMatch.last("Read", ["y"], rules, folders)).toBeUndefined()
      return Gitignore.work() - before
    }
    expect(counted(far) - counted(near)).toBe(
      path.resolve(far.directory, "y").length - path.resolve(near.directory, "y").length,
    )
  })

  // The Location's folders are worked out once, the first time a check meets them: a step for each of their characters,
  // then none. Mutation: work them out again for each check (no `locations` WeakMap in `PathRules`); the second check
  // then counts as many as the first.
  test("a Location's folders are worked out once, a step a character", () => {
    const folders = { ...far }
    const check = () => {
      const before = Gitignore.work()
      PermissionMatch.last("Read", [short], [rule("~/x", "deny", session)], folders)
      return Gitignore.work() - before
    }
    const first = check()
    const again = check()
    expect(first - again).toBe(folders.directory.length + folders.config.length + folders.home.length)
  })

  // A rule's document is read once, when the rule is compiled: a step a character, beside what compiling its pattern
  // costs, and nothing in a check. Mutation: count nothing for it (`documentOf`); compiling a rule recompiled for each check
  // then counts nothing a check would show, and this row fails.
  test("a rule's document is read once, when it is compiled, a step a character", () => {
    const document = project(1_000).document
    const counted = (origin: Omit<Permission.Origin, "syntax">) => {
      const before = Gitignore.work()
      PathRules.compile(rule("/x", "deny", origin))
      return Gitignore.work() - before
    }
    counted(session)
    expect(counted(project(1_000)) - counted(session)).toBe(document.length)
  })

  // Review round 14 (class 15; coordinator decision of 10 Dec after it: the docs state the budget each row pins, and no
  // single formula). Three steps a check through `PermissionMatch.last` can take once, on top of the budget the rows
  // above give a check of its subject (`bound`): the first check of a Location works out its folders, a step a character
  // (here 1,000 deep, against a subject of two or three characters); the first check of a rule no lint compiled reads its
  // document, a step a character, beside compiling its pattern (a project document 1,000 deep); and the check whose kept
  // states pass `HELD` lets every pattern's states go, a step for each (thousands of one-rule lists of `*` against `a`).
  // Each row counts the first check and the same check again, which takes none of them, and pins that the difference is
  // that step exactly and the check again stays within `bound`. Mutations: work the Location out for each check (no
  // `locations` WeakMap in `PathRules`), count nothing for a document (`Gitignore.spend` in `documentOf`), count nothing
  // for the patterns let go (`room.work += held.caches.length` in `hold`); each fails its row.
  describe("the steps a check takes once, beyond the budget of its subject (review round 14)", () => {
    const counted = (subject: string, rules: ReadonlyArray<Permission.Rule>, folders: PathRules.Folders) => {
      const before = Gitignore.work()
      PermissionMatch.last("Read", [subject], rules, folders)
      return Gitignore.work() - before
    }
    const linted = (resource: string) => {
      const made = rule(resource, "deny", session)
      PathRules.lint(made)
      return [made]
    }
    const rows: ReadonlyArray<{
      readonly name: string
      readonly subject: string
      readonly folders: () => PathRules.Folders
      // Makes the state the first check meets, and returns what makes the rules of a check and, asked right after the
      // first check, the step it took once.
      readonly ready: (folders: PathRules.Folders) => {
        readonly rules: () => ReadonlyArray<Permission.Rule>
        readonly once: () => number
      }
    }> = [
      {
        name: "the first check of a Location 1,000 deep: a step a character of its folders",
        subject: path.join(root, "a"),
        folders: () => ({ ...far }),
        ready: (folders) => {
          const rules = linted(`${drive}a`)
          // The rule's states are kept in a Location met before, so the first check works out only the Location.
          counted(path.join(root, "a"), rules, near)
          return {
            rules: () => rules,
            once: () => folders.directory.length + folders.config.length + folders.home.length,
          }
        },
      },
      {
        name: "the first check of a rule no lint compiled: a step a character of its document 1,000 deep, and its pattern",
        subject: short,
        folders: () => near,
        ready: (folders) => {
          counted(short, linted("/x"), folders)
          // What compiling the pattern `/x` of a rule of the session costs, once one like it was compiled.
          const pattern = (() => {
            const before = Gitignore.work()
            PathRules.compile(rule("/x", "deny", session))
            return Gitignore.work() - before
          })()
          const rules = [rule("/x", "deny", project(1_000))]
          return { rules: () => rules, once: () => project(1_000).document.length + pattern }
        },
      },
      {
        name: "the check that passes HELD: a step for each pattern let go",
        subject: "a",
        folders: () => near,
        ready: (folders) => {
          const grow = () => {
            const before = Gitignore.cached()
            counted("a", linted("**"), folders)
            return Gitignore.cached() - before
          }
          // First until the cap is passed, so that only these patterns are kept, then until one more would pass it.
          while (grow() > 0);
          const units = grow()
          while (Gitignore.cached() + units <= Gitignore.HELD) counted("a", linted("**"), folders)
          const listed = Gitignore.holders()
          // A check lists its pattern when it first keeps a state of it. When a later state of the same check passes the
          // cap, the pattern is among those let go, and what is kept after the check is less than a whole check keeps.
          return { rules: () => linted("**"), once: () => listed + (Gitignore.cached() < units ? 1 : 0) }
        },
      },
    ]
    for (const row of rows)
      test(row.name, () => {
        const folders = row.folders()
        const ready = row.ready(folders)
        const first = counted(row.subject, ready.rules(), folders)
        const once = ready.once()
        const again = counted(row.subject, ready.rules(), folders)
        expect({ once: first - again, within: again <= bound([row.subject], folders, 1) }).toEqual({
          once,
          within: true,
        })
      })
  })

  // A subject shorter than an anchor's folder is not below it (`relative`), which holds because the platform's `relative`
  // folds the case of ASCII letters alone, so case changes no length: a folder of three `i̇` (two code units each) is not
  // the folder of three `İ`, whose lower case they are, and `É` is not `é`. Should the platform start to fold those, this
  // row fails before the length check could leave out a subject that is below its folder.
  test("an anchor's folder and a subject differ in case outside ASCII", () => {
    const home = path.join(root, "i̇".repeat(3))
    const folders = { ...near, home, directory: path.join(root, "É") }
    expect([
      PathRules.matches(rule("~/x", "deny", session), path.join(root, "İ".repeat(3), "x"), folders),
      PathRules.matches(rule("x", "deny", session), path.join(root, "é", "x"), folders),
      PathRules.matches(rule("~/x", "deny", session), path.join(home, "x"), folders),
    ]).toEqual([false, false, true])
  })
})
