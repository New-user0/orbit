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
      const done = await worker.ask<{ readonly rows: ReadonlyArray<{ readonly name: string; readonly written: boolean }> }>(
        "go",
        WRITE,
        "writing the patterns",
      )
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
  type Row = { readonly family: string; readonly subject: string; readonly pass: number; readonly length: number; readonly found: string | null }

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
          ["deep", "name", "dots", "ab"].flatMap((subject) => [0, 1].map((pass) => [family, subject, pass, 1_000, "*"])),
        ),
      )
      const letter = await worker.ask<{ readonly rows: ReadonlyArray<Row> }>(
        { type: "check", length: 200, passes: 2, families: outside, subjects: letters },
        CHECK,
        "checking the lists of characters outside ASCII",
      )
      expect(letter.rows.map((row) => [row.family, row.subject, row.pass, row.length, row.found])).toEqual(
        outside.flatMap((family) => letters.flatMap((subject) => [0, 1].map((pass) => [family, subject, pass, 200, "*"]))),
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

// Coordinator decision of 9 Dec, after review round 5 (class 7): the bound holds for generated lists, not only for named
// shapes. `generated-deadline.ts` makes a seeded list of 1,000 native Read and Edit rules that mixes every syntax feature
// the matcher accepts (`*`, `**`, `?`, classes, escapes, choices, groups and repeats after an escaped backslash, every
// anchor, `!`, each effect), each up to the 1,024 characters lint keeps and kept only when lint finds no problem but the
// budget's, and checks it through `PermissionMatch.last` for Read and Edit against 14 paths of 200 characters, timing
// the legacy matcher on the same rules beside each. Each check's time is the least of three runs, each on a fresh copy
// of the list, so a moment the machine spends elsewhere is not taken for the check's own. Each of 50 seeds runs in a
// child process of its own, three at a time, and must finish inside `SEED`; in each, every check stays within
// max(100 ms, 2x legacy) and the heap grows by no more than 20 MB from before the list is made to after its checks.
// Measured on Windows, idle and beside 12 busy loops: the slowest check of any seed 6.4 ms and 39.7 ms (100 ms is more
// than twice that), the most a heap grew 12.2 MB both times, the longest process 2.8 s and 7.8 s (so `SEED` is 20 s).
// Review round 6 adds Latin-1 and CJK characters to the tokens and the paths, alone, repeated and in classes and ranges;
// measured again the same way: the slowest check 4.8 ms and 8.7 ms, the most a heap grew 15.5 MB both times, the
// longest process 2.3 s and 5.9 s. Random lists rarely keep a run of one character outside ASCII live for long, so the
// shapes that cost the most on such characters are the fixed rows above and the counted rows below.
// The lists' rules over the budget hold a few choices each and would be cheap to run; the reviewer's costly shape is the
// fixed rows above. Mutation: run patterns over the budget (`bounded` always true); no list then holds a rule over the
// budget (`mixed`).
const SEED = 20_000

describe("permissions-3a: 50 generated lists of 1,000 rules (coordinator decision of 9 Dec, after review round 5)", () => {
  type Seed = {
    readonly seed: number
    readonly rules: number
    readonly over: number
    readonly negative: number
    readonly lengths: ReadonlyArray<number>
    readonly checks: number
    readonly slowest: { readonly ms: number; readonly legacy: number }
    readonly beyond: number
    readonly heap: number
  }
  const fixture = path.join(import.meta.dir, "..", "fixture", "generated-deadline.ts")
  const child = async (seed: number) => {
    const at = performance.now()
    const proc = Bun.spawn([process.execPath, fixture, String(seed)], { stdout: "pipe", stderr: "pipe" })
    const timer = setTimeout(() => proc.kill(), SEED)
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
    clearTimeout(timer)
    if (code !== 0) throw new Error(`seed ${seed} ended with ${code} (over ${SEED} ms when killed): ${err.slice(0, 500)}`)
    return { ...(JSON.parse(out.trim().split("\n").at(-1)!) as Seed), process: Math.round(performance.now() - at) }
  }

  test("each check stays within max(100 ms, 2x legacy), and each heap grows by no more than 20 MB", async () => {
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
          lengths: result.lengths,
          checks: result.checks,
          beyond: result.beyond,
          heap: result.heap <= 20,
        })),
    ).toEqual(
      seeds.map((seed) => ({ seed, rules: 1_000, mixed: true, lengths: [200], checks: 28, beyond: 0, heap: true })),
    )
  }, 600_000)
})

// Re-plan of review round 4 (class 7): what each of `Gitignore`'s reductions saves, counted rather than timed, so a row
// fails on the line it pins whatever the machine's load. `Gitignore.work` counts the live runs read and reached for each
// character the machine works out a state for; a character it has a state for costs one look-up and counts nothing. Each
// row bounds that count per character of the subject, on the first check and on a second check of the same subject.
// Mutations: leave runs of one loop apart (`simplify`; the `**/` row reads 5.4 per character); let no later loop stand
// in for a place (`drop` returning the list as it is; the `**/a/` forty times row reads 142, and the `*.` and `*a` rows
// 266); read each place of a run on its own (`RUN` of 1; the long-name rows read about 1,000); run a pattern the subject
// is too short for or has too few `/` for (`min`, `slashes`; those rows read more than 0); keep no state (`FRESH` of 0;
// the second check of the `**/` row reads again).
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
    { name: "**/a/ forty times, a deep path", pattern: `${"**/a/".repeat(40)}x`, subject: deep(200), first: 16, again: 16 },
    { name: "one * then 90 a, a long name", pattern: `*${"a".repeat(90)}x`, subject: "a".repeat(200), first: 16, again: 16 },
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
    { name: "? parts, a long name of dots", pattern: longest("?"), subject: ".".repeat(4_096), first: 4, again: 4 },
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

  // Review round 6 (class 7): a character outside ASCII may be any of 65,536 codes, so a subject can hold 200 different
  // ones, and a check once asked the engine about one again at each place. Now a tester keeps its answer for each such
  // character and answers the character it was last asked about without a look-up; a run asks only the testers of its
  // live bits, each tester once however many of the run's characters it is; and a run of more than 8 testers keeps its
  // bits by code. `Gitignore.asked` counts the look-ups in a tester's answers and the questions put to the engine; each
  // row bounds both per character of the subject, on the first check and on a second check of the same subject.
  // Mutations, each failing the rows named: ask the engine for each character outside ASCII (`matches` with no table;
  // the three rows of different characters); keep no last answer (`matches`; the rows of one character); keep no run's
  // bits (`reads` always `answers`; the rows of 90 different CJK characters and of classes against different Latin
  // characters); ask every tester of a run with a live bit (`answers` with `need` of -1; the row of 8 different CJK
  // characters for a short run, and the two rows before it for a long one); ask a tester once for each of its characters
  // in the run (no `groupsOf`; the `**/` row).
  const distinct = (from: number, length: number, step: number) =>
    Array.from({ length }, (_, k) => String.fromCharCode(from + k * step)).join("")
  const classes = Array.from({ length: 90 }, (_, k) => `[é${"abcdefghijklmnopqrstuvwxyz0123456789"[k % 36]}]`).join("")
  const outside: ReadonlyArray<{
    readonly name: string
    readonly pattern: string
    readonly subject: string
    readonly testers: readonly [number, number]
    readonly engine: readonly [number, number]
  }> = [
    { name: "one * then 90 é, a long name of é", pattern: `*${"é".repeat(90)}x`, subject: "é".repeat(200), testers: [0.05, 0], engine: [0.05, 0] },
    { name: "one * then 90 文, a long name of 文", pattern: `*${"文".repeat(90)}x`, subject: "文".repeat(200), testers: [0.05, 0], engine: [0.05, 0] },
    { name: "one * then 90 [é], a long name of é", pattern: `*${"[é]".repeat(90)}x`, subject: "é".repeat(200), testers: [0.05, 0], engine: [0.05, 0] },
    { name: "**/ then 90 é/, a path of é folders", pattern: `**/${"é/".repeat(90)}x`, subject: `${"é/".repeat(99)}é`, testers: [1.5, 1.5], engine: [0.05, 0] },
    { name: "one * then 90 classes that read é, a long name of é", pattern: `*${classes}x`, subject: "é".repeat(200), testers: [0.2, 0], engine: [0.2, 0] },
    { name: "one * then 90 ?, 200 different CJK characters", pattern: `*${"?".repeat(90)}x`, subject: distinct(0x4e00, 200, 7), testers: [3, 3], engine: [3, 0] },
    { name: "one * then 90 different CJK characters, 200 others", pattern: `*${distinct(0x6000, 90, 3)}x`, subject: distinct(0x4e00, 200, 7), testers: [3, 2], engine: [1, 0] },
    { name: "one * then 90 classes that read é, 200 different Latin characters", pattern: `*${classes}x`, subject: distinct(0x100, 200, 1), testers: [3, 2], engine: [3, 0] },
    { name: "one * then 8 different CJK characters 11 times, 200 others", pattern: `*${"一二三四五六七八".repeat(11)}x`, subject: distinct(0x6000, 200, 3), testers: [3, 3], engine: [3, 0] },
  ]
  for (const row of outside)
    test(row.name, () => {
      const pattern = Gitignore.compile(row.pattern)!
      const counted = () => {
        const before = Gitignore.asked()
        Gitignore.hits(pattern, row.subject)
        const after = Gitignore.asked()
        return {
          testers: (after.testers - before.testers) / row.subject.length,
          engine: (after.engine - before.engine) / row.subject.length,
        }
      }
      const first = counted()
      const again = counted()
      // Each check looks up some answer, so a count that stays at 0 counts nothing.
      expect({ counts: first.testers > 0, first, again }).toEqual({
        counts: true,
        first: { testers: Math.min(first.testers, row.testers[0]), engine: Math.min(first.engine, row.engine[0]) },
        again: { testers: Math.min(again.testers, row.testers[1]), engine: Math.min(again.engine, row.engine[1]) },
      })
    })

  // What a tester and a pattern keep for characters outside ASCII is bounded, however many different ones their subjects
  // hold: a tester at most 1,024 answers, a pattern the bits of at most 1,024 runs and codes, and a run of at most 8
  // testers none. The subjects hold 3,000 different characters, each read by the pattern's first run, so the pattern's
  // table is let go twice, and a name of `é` that the pattern matches is then read in places used before. Mutations: never
  // let a tester's answers go (`matches`), or a pattern's bits (`place`), or keep a place's bits from before the table
  // was let go (`place`), each fails the first assertion; keep the bits of every run (`reads`) fails the second.
  test("a tester keeps at most 1,024 answers for characters outside ASCII, and a pattern at most 1,024 runs' bits", () => {
    const pattern = Gitignore.compile(`*${classes}x`)!
    const before = Gitignore.asked().engine
    Array.from({ length: 15 }, (_, index) => Gitignore.hits(pattern, distinct(0x100 + index * 200, 200, 1)))
    // Each of the 3,000 characters is new to the tester of the pattern's first character, so the engine is asked of each.
    const asked = Gitignore.asked().engine - before
    const most = Math.max(...pattern.program.testers.map((tester) => tester.other.size))
    const other = pattern.program.other
    expect({
      asked: asked >= 3_000,
      testers: most > 0 && most <= 1_024,
      slots: other.slots.size > 0 && other.slots.size <= 1_024,
      table: other.known.length,
      matched: Gitignore.hits(pattern, `${"é".repeat(90)}x`).at(-1),
    }).toEqual({ asked: true, testers: true, slots: true, table: 1_024, matched: true })
    const short = Gitignore.compile(`*${"é".repeat(90)}x`)!
    Gitignore.hits(short, "é".repeat(200))
    expect(short.program.other.slots.size).toBe(0)
  })

  // The tester of a class no other row reads starts with no answers, so 1,025 different characters each ask it once and
  // the 1,025th lets the first 1,024 go. Mutation: let its answers go only once it holds more than 1,024 (`>` for `>=`
  // in `learn`); it then keeps 1,025.
  test("a tester asked about 1,025 different characters outside ASCII keeps at most 1,024 answers", () => {
    const pattern = Gitignore.compile("*[☃☄]x")!
    Gitignore.hits(pattern, distinct(0x3400, 1_025, 1))
    const tester = pattern.program.testers.find((item) => item.regex.source.includes("☃"))!
    expect(tester.other.size).toBeLessThanOrEqual(1_024)
  })

  // An ASCII character is looked up in a tester's answers too, and counted, while the engine is asked of it only once.
  // Mutation: count no look-up for an ASCII character (`matches`); the first check then counts none.
  test("one * then 90 a, a long name of a: each ASCII look-up counts, and the engine is not asked again", () => {
    const pattern = Gitignore.compile(`*${"a".repeat(90)}x`)!
    const counted = () => {
      const before = Gitignore.asked()
      Gitignore.hits(pattern, "a".repeat(200))
      const after = Gitignore.asked()
      return { testers: (after.testers - before.testers) / 200, engine: (after.engine - before.engine) / 200 }
    }
    const first = counted()
    const again = counted()
    expect({ counts: first.testers > 0, first: first.testers <= 3, again }).toEqual({
      counts: true,
      first: true,
      again: { testers: Math.min(again.testers, 3), engine: 0 },
    })
  })

  // Review round 5 (class 7): the reviewer's list, 1,000 rules of 102 top-level choices of 7 characters of `a` and `b`
  // after a deny of `*`, checked against the session folder and 190 characters of `a` and `b`, through
  // `PermissionMatch.last`. Each pattern is over the budget, so no automaton runs for them and the check reads only what
  // the deny of `*` alone reads; that deny still decides. Mutation: `bounded` always true in `Gitignore.compile`; the
  // check then reads about 39 million places more (and takes seconds).
  test("1,000 rules of top-level choices are read with no work of the automaton", () => {
    const folders = { directory: path.resolve("/orbit-work/repo"), config: path.resolve("/orbit-work/cfg"), home: path.resolve("/orbit-work/home") }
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
