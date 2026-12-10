import { expect, test } from "bun:test"
import path from "path"
import { fileDefaults, programRows, testFiles } from "./fixture/program-rows"
import { CLI_STALL_LIMIT, CORE_STALL_LIMIT, runnerStall, stallLimit, TUI_STALL_LIMIT } from "./fixture/runner-stall"
import { FILE_DEADLINE } from "../../../tools/test/watchdog"

// A stall of a Windows runner's C: disk holds a program's start (fixture/runner-stall.ts). Each package's default limit,
// the `--timeout` of its test script, is its measured stall limit, so a row that sets no limit has it. A row that can
// start a program, and any file's `setDefaultTimeout`, must not set a fixed limit below it. Which rows can start one is
// read from the source (fixture/program-rows.ts), so a new row, a new file, or a new import that leads to a program is
// held to the limit without being named here. The rows that met a stall before the scan was written are also pinned one
// by one below, with the deadlines inside them that rose with their limit. A status-line row that runs a real command
// fails here when it sleeps or sets a timer for a number of milliseconds written in the row (docs/known-failures.md,
// server-load-timeouts).

const repo = path.resolve(import.meta.dir, "../../..")

const rows = [
  {
    file: "packages/core/test/command-text-log.test.ts",
    title: "command text in the log",
    // Every row of the table but the four refused before any program starts, which keep the default.
    end: "row.starts===false?undefined:CORE_STALL_LIMIT)))})",
    inside: [],
  },
  {
    file: "packages/cli/test/run/stream-end-race.test.ts",
    title: "a stream that breaks while the SIGINT's interrupt is still waiting",
    end: ",CLI_STALL_LIMIT)",
    inside: ['child.kill("SIGKILL"),CLI_STALL_LIMIT-10_000)'],
  },
  {
    file: "packages/cli/test/standalone.test.ts",
    title: "standalone server exits when its owner is killed",
    end: ",CLI_STALL_LIMIT)",
    inside: ["Bun.sleep(CLI_STALL_LIMIT*0.4)", "waitForExit(pid,(CLI_STALL_LIMIT*0.4)/50)"],
  },
  {
    file: "packages/cli/test/standalone.test.ts",
    title: "the error of a standalone server that exits before it is ready and %s names its exit and output",
    end: ",CLI_STALL_LIMIT)",
    inside: [],
  },
  {
    file: "packages/cli/test/standalone.test.ts",
    title: "a command that stops its private server %s ends without waiting for the server's exit",
    end: ",CLI_STALL_LIMIT)",
    inside: [],
  },
  {
    file: "packages/cli/test/server-process.test.ts",
    title: "a private server started with the retention switch forks no schedule, and one without it does",
    end: ",CLI_STALL_LIMIT)",
    inside: [],
  },
  // The status-line rows that run a real command wait for what it does (`until`), not for a fixed time.
  ...[
    "a real command that hangs keeps the last good line and the next trigger starts a new run",
    "a real command that prints and then fails keeps the last good line",
    "a real command that takes longer than two seconds still draws its line",
    "a command that a newer run replaces, that goes away, or that runs when the line goes away, is stopped with what it started",
    "a command that closes its stdout and keeps running is stopped, and the next trigger starts a new run",
    "the command head is not looked up in the working folder",
    "a cmd.exe and an .exe of the working folder are not run for the head",
  ].map((title) => ({
    file: "packages/tui/test/util/status-line.test.ts",
    title,
    end: ",TUI_STALL_LIMIT)",
    inside: ["until("],
    waits: true,
  })),
]

// A delay whose milliseconds are written in the row as a number or arithmetic on numbers, in the source with its spaces
// taken out: a sleep (`await wait(8_500)`, `wait(2 * 1000)`, `wait(1e3)`, `Bun.sleep(8_500)`, `Bun.sleepSync(1000)`)
// or a timer whose callback nests up to two levels of brackets (`setTimeout(dispose, 9_000)`,
// `setTimeout(() => resolve(undefined), 8_500)`, `setInterval(() => { x = 1 }, 9_000)`). It does not catch a delay
// passed through a name: the rows' `EXIT_WINDOW`, the 500 ms watch after the marker that shows the command reached its
// step, is one, and a named constant such as `const SETTLE = 8_500; await wait(SETTLE)` would pass too.
const FIXED =
  /(?:wait|Bun\.sleep(?:Sync)?)\([\d_.*+e]+\)|set(?:Timeout|Interval)\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*,[\d_.*+e]+\)/g

test("each package's stall limit is twice the measured stall and its slowest row's normal time, rounded up to 5 s", () => {
  const limit = (slowest: number) => Math.ceil((2 * (runnerStall.seconds + slowest)) / 5) * 5_000
  expect({ core: CORE_STALL_LIMIT, cli: CLI_STALL_LIMIT, tui: TUI_STALL_LIMIT }).toEqual({
    core: limit(runnerStall.slowest.core),
    cli: limit(runnerStall.slowest.cli),
    tui: limit(runnerStall.slowest.tui),
  })
  // The stall of run 48594845986 and the limits it gives (docs/known-failures.md, server-load-timeouts).
  expect({ stall: runnerStall.seconds, core: CORE_STALL_LIMIT, cli: CLI_STALL_LIMIT, tui: TUI_STALL_LIMIT }).toEqual({
    stall: 120,
    core: 285_000,
    cli: 280_000,
    tui: 280_000,
  })
  // A row slower than its package's slowest takes the same formula over its own time.
  expect([20.91, 79.61, 82.47].map(stallLimit)).toEqual([limit(20.91), limit(79.61), limit(82.47)])
})

test("each row that starts a process under a fixed limit has its package's stall limit", async () => {
  const seen = await Promise.all(
    rows.map(async (row) => {
      const text = await Bun.file(path.join(repo, row.file)).text()
      const start = text.indexOf(row.title)
      // The row runs from its title to the next statement that starts a line, without the comments above that one.
      const rest = text.slice(start).split(/\r?\n/)
      const next = rest.findIndex((line, index) => index > 0 && /^[A-Za-z]/.test(line))
      const body = (next === -1 ? rest : rest.slice(0, next))
        .filter((line) => !line.trimStart().startsWith("//"))
        .join("")
        .replace(/\s+/g, "")
        .replace(/,\)/g, ")")
      return {
        file: row.file,
        title: row.title,
        found: start !== -1,
        end: body.endsWith(row.end),
        inside: row.inside.filter((text) => body.includes(text)),
        // Only the rows that wait for what they assert; the others kept their waits and took a longer limit.
        fixed: "waits" in row ? (body.match(FIXED) ?? []) : [],
      }
    }),
  )
  expect(seen).toEqual(
    rows.map((row) => ({ file: row.file, title: row.title, found: true, end: true, inside: row.inside, fixed: [] })),
  )
})

test("the status-line rows wait until 5 s before their limit, and watch a line that must not change for half a second", async () => {
  const text = (await Bun.file(path.join(repo, "packages/tui/test/util/status-line.test.ts")).text()).replace(
    /\s+/g,
    "",
  )
  expect(text).toContain("constdeadline=()=>Date.now()+TUI_STALL_LIMIT-5_000")
  expect(text).toContain("constEXIT_WINDOW=500")
})

const limits = { core: CORE_STALL_LIMIT, cli: CLI_STALL_LIMIT, tui: TUI_STALL_LIMIT }

// The default limit of a package's rows, in each script that runs them: the `--timeout` it passes, or bun's 5 s.
const packageDefaults = async (pkg: keyof typeof limits) => {
  const scripts: Record<string, string> = (await Bun.file(path.join(repo, "packages", pkg, "package.json")).json()).scripts
  return Object.fromEntries(
    ["test", "test:timings"].map((name) => [name, Number(/--timeout[ =](\d+)/.exec(scripts[name])?.[1] ?? 5_000)]),
  )
}

test("each package's default limit is its stall limit, in every script that runs its tests", async () => {
  const defaults = await Promise.all((["core", "cli", "tui"] as const).map((pkg) => packageDefaults(pkg)))
  expect(defaults).toEqual(
    (["core", "cli", "tui"] as const).map((pkg) => ({ test: limits[pkg], "test:timings": limits[pkg] })),
  )
})

// The scan reads every test file of the three packages and the modules they import: 16.17 s at most in CI (Windows core
// 2/3 of run 48549570626, 6.47 s on Linux), so the row keeps the package's default.
test("no row of core, cli or tui that can start a program, and no file default, sets a limit below the stall limit", async () => {
  const short = await Promise.all(
    (["core", "cli", "tui"] as const).map(async (pkg) => {
      const fallback = (await packageDefaults(pkg)).test
      const rows = programRows(testFiles(pkg))
        .filter((row) => row.starts && !(Math.min(row.limit ?? fallback, row.orDefault ? fallback : Infinity) >= limits[pkg]))
        .map((row) => `${row.helper ?? row.file}:${row.line} ${row.title} (${row.limit ?? `default ${fallback}`})`)
      const defaults = fileDefaults(testFiles(pkg))
        .filter((item) => !(item.limit >= limits[pkg]) || !item.topLevel)
        .map((item) => `${item.file} setDefaultTimeout (${item.limit}${item.topLevel ? "" : ", not at the top level"})`)
      return [...rows, ...defaults]
    }),
  )
  expect(short.flat()).toEqual([])
})

// A row that hangs fails by its own limit, not by the watchdog of tools/test/watchdog.ts: each file's deadline holds
// twice its time in the Windows timings and the longest limit of its rows. The scan's modules are read already, by the
// row above when the file runs whole.
test("the watchdog's deadline for each file of core, cli and tui outlasts its rows and its longest row limit", async () => {
  const short = await Promise.all(
    (["core", "cli", "tui"] as const).map(async (pkg) => {
      const fallback = (await packageDefaults(pkg)).test
      const timings: Record<string, number> = (
        await Bun.file(path.join(repo, "packages", pkg, "test", "timings.windows.json")).json()
      ).files
      const longest = Map.groupBy(programRows(testFiles(pkg)), (row) => row.file)
      return [...longest].flatMap(([file, rows]) => {
        const limit = Math.max(...rows.map((row) => (Number.isFinite(row.limit) ? row.limit! : fallback)))
        const time = timings[path.relative(path.join("packages", pkg), file).split(path.sep).join("/")] ?? 0
        const deadline = Math.max(FILE_DEADLINE, 3 * time)
        return deadline >= 2 * time + limit ? [] : [`${file}: ${2 * time + limit} ms past a deadline of ${deadline} ms`]
      })
    }),
  )
  expect(short.flat()).toEqual([])
})

test("the scan finds a program however a row starts it, and the limit it has", () => {
  const sample = path.join(import.meta.dir, "fixture", "program-rows", "sample.ts")
  expect(
    programRows([sample]).map((row) => ({ title: row.title, limit: row.limit, orDefault: row.orDefault, starts: row.starts })),
  ).toEqual([
    { title: "starts nothing", limit: undefined, orDefault: undefined, starts: false },
    { title: "starts a program itself", limit: 5_000, orDefault: undefined, starts: true },
    { title: "starts one through child_process", limit: CORE_STALL_LIMIT, orDefault: undefined, starts: true },
    { title: "leaves some of its rows the default", limit: CORE_STALL_LIMIT, orDefault: true, starts: true },
    { title: "starts one through a function of a test module", limit: CORE_STALL_LIMIT, orDefault: undefined, starts: true },
    { title: "starts one through the product", limit: CORE_STALL_LIMIT, orDefault: undefined, starts: true },
    { title: "row.name", limit: CORE_STALL_LIMIT, orDefault: undefined, starts: true },
    // `removeTree` starts PowerShell only to name what holds a folder once its removal has failed.
    { title: "only makes and removes a folder", limit: CORE_STALL_LIMIT, orDefault: undefined, starts: false },
    { title: "has a limit that is not a number written in the file", limit: NaN, orDefault: undefined, starts: true },
    { title: "starts one through a required child_process", limit: CORE_STALL_LIMIT, orDefault: undefined, starts: true },
    { title: "starts one through cross-spawn", limit: CORE_STALL_LIMIT, orDefault: undefined, starts: true },
    // A function other than core/test/lib/effect.ts's that passes its limit through is not followed to its callers.
    { title: "name", limit: NaN, orDefault: undefined, starts: true },
    { title: "starts one through @lydell/node-pty", limit: CORE_STALL_LIMIT, orDefault: undefined, starts: true },
    // A row slower than its package's slowest takes the stall limit of its own time: 2 x (120 + 80) = 400 s.
    { title: "has the stall limit of its own slowest time", limit: 400_000, orDefault: undefined, starts: true },
  ])
  expect(fileDefaults([sample])).toEqual([
    { file: "packages/core/test/fixture/program-rows/sample.ts", limit: CORE_STALL_LIMIT, topLevel: true },
    { file: "packages/core/test/fixture/program-rows/sample.ts", limit: CORE_STALL_LIMIT, topLevel: false },
  ])
})

test("the rows of the command text table that keep the default limit are the four refused before a start", async () => {
  const text = await Bun.file(path.join(repo, "packages/core/test/command-text-log.test.ts")).text()
  const table = text.slice(
    text.indexOf("const rows: ReadonlyArray<Row> = ["),
    text.indexOf('describe("command text in the log"'),
  )
  // Each row of the table starts on a line of its own at two spaces, and its name is its first string.
  const named = table
    .split(/\r?\n(?= {2}(?:\{|processRow\(|shellRow\())/)
    .slice(1)
    .map((row) => ({
      name: row
        .match(/name: "([^"]+)"|Row\(\s*"([^"]+)"/)
        ?.slice(1)
        .find(Boolean),
      starts: !/starts: false/.test(row),
    }))
  expect(named.length).toBe(16)
  expect(named.filter((row) => !row.starts).map((row) => row.name)).toEqual([
    "AppProcess.run: input for a piped command",
    "shell: a sandbox whose tool is missing",
    "shell: a sandbox the machine cannot give",
    "commands: a shell span of a command template that never runs",
  ])
})
