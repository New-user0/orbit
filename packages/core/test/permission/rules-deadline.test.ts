import { describe, expect, test } from "bun:test"
import path from "path"
import { Gitignore } from "@orbit/core/permission/gitignore"
import { PermissionMatch } from "@orbit/core/permission/match"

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
  // that each take one back, a read for each match walks the whole list 2,500 times. Mutation: read the `!` rules again
  // for each rule that matches (`??=` as `=` in `PathRules.list`); the deadline fires.
  test("a list of 2,500 rules and 2,500 ! rules, each match taken back, finishes inside the Worker deadline", async () => {
    expect(await run("list-deadline.ts")).toEqual({ type: "done", rules: 5_000, found: null })
  }, 90_000)
})

// Re-plan of review round 4 (class 7; coordinator decision of 9 Dec, after review round 4): `PermissionMatch.last` over
// 1,000 lint-clean native denies of up to the 1,024 characters lint keeps finishes within max(100 ms, 2x the legacy
// matcher on the same input) against a 200-character path, for runs of `**/`, `*` parts and mixed long shapes. Each list
// is linted first, as the loader does, which compiles each pattern once and keeps it with its rule; the checks then
// compile nothing. Each list starts with a deny of `*`, which every subject meets, so each check reads all 1,000 long
// rules before it finds `*`. The Worker posts each check's time, which the PR body reports beside the legacy matcher's.
// The deadlines are measured limits (each at least twice the worst time under load, rounded up to 5 s). Round 3's code
// fires them: one check of its `**/` list took 4.7 s at 200 characters, 100 of its rules took 9 s at 4,000, and the
// `ignore` library took 2.5 to 3.5 ms to compile each 1 KB pattern. Of this round's lines, letting no later loop stand
// in for a place (`drop` returning the list as it is) or not carrying an earlier loop's reach (`reach`) fires the 4,096
// deadline; the other reductions are pinned by the counted rows below, which do not depend on the machine's load.
// Measured on Windows, idle and beside 12 busy loops: linting the 9 lists 3.0 s and 11.1 s; the 200-character checks
// 0.4 s and 1.3 s; the 4,096-character checks 3.7 s and 16.1 s; writing the 128 KB patterns 0.4 s and 2.1 s. Round 5,
// with the two lists over the budget added: linting the 11 lists 3.5 s and 5.8 s, the 200-character checks 0.4 s and
// 0.7 s, the 4,096-character checks 3.9 s and 5.3 s.
const COMPILE = 30_000
const CHECK = 10_000
const LONG = 40_000
const WRITE = 5_000
// The 16 checks of the two lists over the budget (round 5). Measured on Windows, idle and beside 12 busy loops: 51 ms
// and 102 ms; with `bounded` always true they take 10.1 s.
const CHOICES = 5_000
// The 50 checks of the lists of characters outside ASCII against the subjects of their own characters (review round 6).
// Measured on Windows, idle and beside 12 busy loops: 2.1 s and 3.3 s (on the code before the round, 19.2 s idle).
const OUTSIDE = 10_000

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
  }, 120_000)
})

describe("permissions-3a: 1,000 long rules of each shape (coordinator decision of 9 Dec, after review round 4)", () => {
  const families = [
    "a run of **/",
    "**/a/ repeated",
    "**/a/ forty times",
    "*. parts",
    "*a parts",
    "one * then a long name",
    "a literal name",
    "? parts",
    "mixed **/a*/*. parts",
  ]
  // Review round 5 (coordinator decision of 9 Dec, after review round 5): the reviewer's list of 102 top-level choices in
  // each of 1,000 rules took 1.3 to 3.8 s a check against a name of `a` and `b`; both lists are over the budget, so lint
  // reports each of their 2,000 rules and no check runs them, and their 16 checks against 1,000-character paths, a name
  // of `a` and `b` among them, take milliseconds. Mutation: `bounded` always true in `Gitignore.compile`; lint then
  // reports nothing, and with that assertion left out the `CHOICES` deadline fires (the two checks of the name of `a`
  // and `b` take about 5 s each).
  const choices = ["top-level choices", "groups of choices repeated"]
  // Review round 6 (class 7): a character outside ASCII was asked of the engine again at each place of each check, so the
  // reviewer's lists of 1,000 lint-clean rules took about 500 ms a check against a long name of `é` or `文` (legacy 13 to
  // 39 ms). Each list is checked against each of the four subjects outside ASCII (1.0 s idle and 1.7 s loaded for the 40
  // checks), and then, ten times each, against the subject of its own characters (`pairs`), where `OUTSIDE` is the
  // deadline. Mutation: the code before this round, on which those 50 checks take 19.2 s idle; the counted rows further
  // down pin each line of the fix on its own.
  const outside = [
    "one * then a long name of é",
    "one * then a long name of 文",
    "one * then a long name of [é]",
    "**/ then é/ parts",
    "one * then a long name of ?",
  ]
  const letters = ["é name", "文 name", "é/ parts", "CJK name"]
  const OWN: ReadonlyArray<readonly [string, string]> = [
    ["one * then a long name of é", "é name"],
    ["one * then a long name of 文", "文 name"],
    ["one * then a long name of [é]", "é name"],
    ["**/ then é/ parts", "é/ parts"],
    ["one * then a long name of ?", "CJK name"],
  ]
  type Row = {
    readonly family: string
    readonly subject: string
    readonly pass: number
    readonly length: number
    readonly found: string | null
  }

  test("linting compiles 16 lists of 1,001 rules inside the deadline, and checks against 200-character paths read every rule", async () => {
    const worker = await open("shape-deadline.ts")
    try {
      expect(await worker.ask({ type: "compile" }, COMPILE, "linting the lists")).toMatchObject({
        type: "compiled",
        rules: 16_016,
        problems: 2_000,
      })
      const checked = await worker.ask<{ readonly rows: ReadonlyArray<Row> }>(
        { type: "check", length: 200, passes: 2, families, subjects: ["deep", "name", "dots"] },
        CHECK,
        "checking the lists",
      )
      expect(checked.rows.map((row) => [row.family, row.subject, row.pass, row.length, row.found])).toEqual(
        families.flatMap((family) =>
          ["deep", "name", "dots"].flatMap((subject) => [0, 1].map((pass) => [family, subject, pass, 200, "*"])),
        ),
      )
      const over = await worker.ask<{ readonly rows: ReadonlyArray<Row> }>(
        { type: "check", length: 1_000, passes: 2, families: choices, subjects: ["deep", "name", "dots", "ab"] },
        CHOICES,
        "checking the lists of choices",
      )
      expect(over.rows.map((row) => [row.family, row.subject, row.pass, row.length, row.found])).toEqual(
        choices.flatMap((family) =>
          ["deep", "name", "dots", "ab"].flatMap((subject) =>
            [0, 1].map((pass) => [family, subject, pass, 1_000, "*"]),
          ),
        ),
      )
      const letter = await worker.ask<{ readonly rows: ReadonlyArray<Row> }>(
        { type: "check", length: 200, passes: 2, families: outside, subjects: letters },
        CHECK,
        "checking the lists of characters outside ASCII",
      )
      expect(letter.rows.map((row) => [row.family, row.subject, row.pass, row.length, row.found])).toEqual(
        outside.flatMap((family) =>
          letters.flatMap((subject) => [0, 1].map((pass) => [family, subject, pass, 200, "*"])),
        ),
      )
      const own = await worker.ask<{ readonly rows: ReadonlyArray<Row> }>(
        { type: "check", length: 200, passes: 10, families: outside, subjects: letters, pairs: OWN },
        OUTSIDE,
        "checking the lists of characters outside ASCII against their own characters",
      )
      expect(own.rows.map((row) => [row.family, row.subject, row.length, row.found])).toEqual(
        OWN.flatMap((pair) => Array.from({ length: 10 }, () => [...pair, 200, "*"])),
      )
    } finally {
      worker.close()
    }
  }, 120_000)

  // The shapes of review round 4 against 4,096-character paths.
  test("checks of the **/ run, **/a/ repeated and *. lists against 4,096-character paths read every rule", async () => {
    const worker = await open("shape-deadline.ts")
    try {
      await worker.ask({ type: "compile" }, COMPILE, "linting the lists")
      const checked = await worker.ask<{ readonly rows: ReadonlyArray<Row> }>(
        {
          type: "check",
          length: 4_096,
          passes: 2,
          families: families.slice(0, 2).concat("*. parts"),
          subjects: ["deep", "name", "dots"],
        },
        LONG,
        "checking the lists",
      )
      expect(checked.rows.map((row) => [row.family, row.subject, row.pass, row.length, row.found])).toEqual(
        ["a run of **/", "**/a/ repeated", "*. parts"].flatMap((family) =>
          ["deep", "name", "dots"].flatMap((subject) => [0, 1].map((pass) => [family, subject, pass, 4_096, "*"])),
        ),
      )
    } finally {
      worker.close()
    }
  }, 120_000)
})

// Coordinator decisions of 9 Dec, after review round 5, and of 10 Dec, after review round 7 (class 7): the bound holds
// for generated lists, not only for named shapes. `generated-deadline.ts` makes a seeded list of 1,000 native Read and
// Edit rules that mixes every syntax feature the matcher accepts (`*`, `**`, `?`, classes, ranges, escapes, choices,
// groups and repeats after an escaped backslash, every anchor, `!`, each effect) and characters from the whole range
// (ASCII, Latin-1, CJK, astral pairs and lone halves, a combining mark, `İ`, `ı`, `ß`, `ſ`, `ǅ`, the Kelvin sign), each up
// to the 1,024 characters lint keeps and kept only when lint finds no problem but the budget's, and checks it through
// `PermissionMatch.last` for Read and Edit against 14 paths of 200 code units, four of them names of codes drawn from
// wide ranges, timing the legacy matcher on the same rules beside each. Each of 50 seeds runs in a child process of its
// own, three at a time, and must finish inside `SEED`; each check runs once, from nothing kept (`fresh`: the units
// kept before the first check, 0), counts no more work than `SEED_WORK` (`Gitignore.work` per character of its
// subject and per rule of the list) and takes no more than `SANE`, and the heap grows by no more than 20 MB from
// before the list is made to after its checks. Round 6 took each check's least of three runs over the caches the
// first had filled, which hid the first check; mutation: run two seeds in one process, sharing what the first kept (the
// second's `fresh` is then above 0).
// Measured on Windows, idle and beside 12 busy loops: see the PR body. The lists' rules over the budget hold a few
// choices each and would be cheap to run; the reviewer's costly shape is the fixed rows above. Mutation: run patterns
// over the budget (`bounded` always true); no list then holds a rule over the budget (`mixed`).
// The bound on a check is its counted work, which does not depend on the machine's load (coordinator decision of 10 Dec,
// after review round 8: a 100 ms deadline on a loaded runner is a flake). The most a seed's check counted is 0.036 (seed
// 47); `SEED_WORK` is 0.05. Mutation: no head run (`after[pc] === 1` never true in `runsOf`): seed 47 then counts
// 0.069.
// `SANE` is the loose wall-clock deadline of one check, a measured limit: the worst check measured under load
// (review round 8's 200 loaded rounds of the class row below) took 128.3 ms; twice that, rounded up to 5 s.
const SEED = 20_000
const SEED_WORK = 0.05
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

  test("each check counts no more than SEED_WORK and takes no more than SANE, and each heap grows by no more than 20 MB", async () => {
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
          work: result.work <= SEED_WORK,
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
        sane: true,
        heap: true,
      })),
    )
  }, 600_000)
})

// Review round 7 (class 7; coordinator decision of 10 Dec): lists of many character classes, against names of
// characters no check met before. `class-deadline.ts` lints a deny of `*` and 1,000 native denies of `*` then the shape's
// classes, then checks the list through `PermissionMatch.last` against six names of 197 characters new to each check, in
// a process of its own, so the first check starts from nothing kept (`kept`: `Gitignore.cached()` is 0 before it); 300
// other rules of the shape's own kind run first, so the runtime has compiled the code the checks run, as in a process
// that has checked before (review round 8: they were of another kind before). Each check runs once and must count no
// more work than its shape's bound in `CLASS_WORK` (`Gitignore.work` per character of its subject and per rule of the
// list) and take no more than `SANE`; the heap may grow by no more than 20 MB over the six. Its time and the legacy
// matcher's beside it are printed for the PR. The shapes: the reviewer's 160 classes of a CJK range and one character each, no two alike in the
// list, and the same 160 in every rule; 190 ranges whose ends cut the CJK range apart, against names that take a
// different class at each place; 88 such ranges each after a `*` (a table of 4,007 entries, just under the cap), and
// 168 of them over 20 ends, 140 over 24 and 120 over 32 (review round 8); 250 classes of `!` and one character; 100
// classes against names of Latin, Greek, Cyrillic, CJK and the halves of astral characters; 300 astral characters; and
// classes of `İ`, `ı`, `ß`, `ſ`, `ǅ`, the Kelvin sign and `µ` with Greek ranges, against names of Greek and Cyrillic
// letters of both cases. The children run one at a time.
// Mutation: the code at fe4aaee8 (answers kept by code point): the first shape's first check takes 1.5 s and its heap
// grows by gigabytes. The work per character of the runs after a `*` is pinned by count in the next describe. Measured
// on Windows and on Linux in Docker, idle and loaded: see the PR body.
const CLASS_CHILD = 30_000
// Each shape's bound on the work of a check, a little above what it counts (coordinator decision of 10 Dec, after review
// round 8: the bound is counted work, not time; at review round 8 the split runs shape's first check took 99.8 ms of the
// 100 ms it was held to on Linux CI, and up to 128.3 ms in loaded rounds). Counted on Windows: distinct and shared ranges
// 5.23, split ranges 4.29, each runs shape 1.95, wide subjects 0.98, case folds 0.07, the others 0. Mutations: no head run
// (`after[pc] === 1` never true in `runsOf`): 6.79, 6.21, 3.9, 1.96 and 0.13; no live loop standing in for a place
// (`left` not masked in `read`): split runs 2.82; no steady class (`steady` always -1 in `read`): distinct ranges
// 7.27 and wide subjects 1.15; no state kept (`FRESH` of 0): wide subjects 1.66 and case folds 1.95.
const CLASS_WORK: Record<string, number> = {
  "distinct ranges": 5.5,
  "shared ranges": 5.5,
  "split ranges": 4.5,
  "split runs": 2.2,
  "168 runs of 20 ends": 2.2,
  "140 runs of 24 ends": 2.2,
  "120 runs of 32 ends": 2.2,
  "two-character classes": 0.1,
  "wide subjects": 1.1,
  astral: 0.1,
  "case folds": 0.1,
}

describe("permissions-3a: 1,000 rules of character classes, each check from nothing kept (review round 7)", () => {
  type Shape = {
    readonly problems: number
    readonly longest: number
    readonly kept: number
    readonly checks: ReadonlyArray<{
      readonly ms: number
      readonly legacy: number
      readonly work: number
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
    "168 runs of 20 ends",
    "140 runs of 24 ends",
    "120 runs of 32 ends",
    "two-character classes",
    "wide subjects",
    "astral",
    "case folds",
  ]
  const fixture = path.join(import.meta.dir, "..", "fixture", "class-deadline.ts")
  const child = async (shape: string) => {
    const proc = Bun.spawn([process.execPath, fixture, shape], { stdout: "pipe", stderr: "pipe" })
    const timer = setTimeout(() => proc.kill(), CLASS_CHILD)
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    clearTimeout(timer)
    if (code !== 0)
      throw new Error(`${shape} ended with ${code} (over ${CLASS_CHILD} ms when killed): ${err.slice(0, 500)}`)
    return { shape, ...(JSON.parse(out.trim().split("\n").at(-1)!) as Shape) }
  }

  test("each check from nothing kept counts no more than its shape's bound and takes no more than SANE, and the heap grows by no more than 20 MB", async () => {
    const results: Array<Shape & { readonly shape: string }> = []
    for (const shape of shapes) results.push(await child(shape))
    // For the PR: each shape's checks beside the legacy matcher's, and how far its heap grew.
    console.log(
      results
        .map(
          (result) =>
            `${result.shape}: ${result.checks.map((check) => `${check.ms}/${check.legacy}`).join(" ")} ms, work ${Math.max(...result.checks.map((check) => check.work))}, heap ${result.heap} MB`,
        )
        .join("\n"),
    )
    expect(
      results.map((result) => ({
        shape: result.shape,
        problems: result.problems,
        longest: result.longest <= 1_024,
        kept: result.kept,
        checks: result.checks.map((check) => ({
          found: check.found,
          length: check.length,
          work: check.work <= CLASS_WORK[result.shape]!,
          sane: check.ms <= SANE,
        })),
        heap: result.heap <= 20,
      })),
    ).toEqual(
      shapes.map((shape) => ({
        shape,
        problems: 0,
        longest: true,
        kept: 0,
        checks: Array.from({ length: 6 }, () => ({ found: "*", length: 200, work: true, sane: true })),
        heap: true,
      })),
    )
  }, 300_000)
})

// Re-plan of review round 4 (class 7): what each of `Gitignore`'s reductions saves, counted rather than timed, so a row
// fails on the line it pins whatever the machine's load. `Gitignore.work` counts the live runs read and reached for each
// character the machine works out a state for; a character it has a state for costs one look-up and counts nothing. Each
// row bounds that count per character of the subject, on the first check and on a second check of the same subject.
// Mutations (measured again in review round 8): leave runs of one loop apart (`simplify`; the `**/` row reads 5.3 per
// character); let no later loop stand in for a place (the list `read` writes left as it is; the `**/a/` forty times row
// reads 160, and the `*.` and `*a` rows 64); read the places of a run two at a time (`RUN` of 2, the least that holds a
// `*` and the character after it; the `*` then 90 `a` and 1,018 `a` rows read 21.8 and 127); run a pattern the subject
// is too short for or has too few `/` for (`min`, `slashes`;
// those rows read more than 0); keep no state (`FRESH` of 0; the second check of the `**/` row reads again).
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
    { name: "a run of **/, a deep path", pattern: longest("**/"), subject: deep(200), first: 1, again: 0 },
    {
      name: "**/a/ forty times, a deep path",
      pattern: `${"**/a/".repeat(40)}x`,
      subject: deep(200),
      first: 16,
      again: 16,
    },
    {
      name: "one * then 90 a, a long name",
      pattern: `*${"a".repeat(90)}x`,
      subject: "a".repeat(200),
      first: 16,
      again: 16,
    },
    { name: "**/a/ repeated, a deep path", pattern: longest("**/a/"), subject: deep(4_096), first: 16, again: 16 },
    { name: "*. parts, a long name of dots", pattern: longest("*."), subject: ".".repeat(4_096), first: 8, again: 8 },
    { name: "*a parts, a long name", pattern: longest("*a", "*x"), subject: "a".repeat(4_096), first: 8, again: 8 },
    {
      name: "one * then 1,018 a, a long name",
      pattern: `*${"a".repeat(1_018)}x`,
      subject: "a".repeat(4_096),
      first: 80,
      again: 80,
    },
    { name: "a literal name, a long name", pattern: longest("a"), subject: "a".repeat(4_096), first: 4, again: 4 },
    // A character of the class that left the list as it was is skipped (`read`): 0.4 per character. Mutation: read
    // each such character again; the row then reads 13.7.
    {
      name: "200 [a-z] after a *, a long name of one letter",
      pattern: `*${"[a-z]".repeat(200)}x`,
      subject: "q".repeat(4_096),
      first: 2,
      again: 2,
    },
    { name: "? parts, a long name of dots", pattern: longest("?"), subject: ".".repeat(4_096), first: 4, again: 4 },
    // Review round 8: 88 ranges each after a `*` of its own (the class row's split runs), against a name that takes a
    // character of a different class at each place. Each `*` begins the run of the range after it, and the places of a
    // match that starts again are read without being kept, so one run is live past a place and the work is 2 per
    // character. Mutations: give each `*` a run of its own (no `after` in `runsOf`); keep the places of a match that
    // starts again in the list, as the code before round 8 did; either row then reads 4.
    {
      name: "88 ranges each after a *, a name of a different class at each place",
      pattern: `*${Array.from({ length: 88 }, (_, k) => `*[一-${String.fromCharCode(0x4e00 + k * 200 + 199)}]`).join("")}x`,
      subject: Array.from({ length: 197 }, (_, k) => String.fromCharCode(0x4e00 + (k % 88) * 200 + (k % 7))).join(""),
      first: 2.1,
      again: 2.1,
    },
    // Not run: the first pattern needs 1,024 characters, and the second 204 `/`.
    { name: "a literal name, a path too short for it", pattern: longest("a"), subject: deep(400), first: 0, again: 0 },
    { name: "**/a/ repeated, a long name", pattern: longest("**/a/"), subject: "a".repeat(4_096), first: 0, again: 0 },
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
    expect({ first: work[0]! <= 12, later: work.slice(1).every((each) => each < work[0]!) }).toEqual({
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
  // after a deny of `*`, checked against the session folder and 190 characters of `a` and `b`, through
  // `PermissionMatch.last`. Each pattern is over the budget, so no automaton runs for them and the check reads only what
  // the deny of `*` alone reads; that deny still decides. Mutation: `bounded` always true in `Gitignore.compile`; the
  // check then reads about 39 million places more (and takes seconds).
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
      deny("*"),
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
    const alone = counted([deny("*")])
    expect(counted(rules)).toEqual({ found: "*", effect: "deny", work: alone.work })
  })
})
