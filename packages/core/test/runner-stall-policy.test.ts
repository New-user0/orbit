import { expect, test } from "bun:test"
import path from "path"
import { fileDefaults, programRows, testFiles } from "./fixture/program-rows"
import { CORE_STALL_LIMIT, runnerStall, STALL_LIMIT, stallLimit } from "./fixture/runner-stall"
import { FILE_DEADLINE, fileDeadline, LONGEST_ROW_LIMIT } from "../../../tools/test/watchdog"
import { HEARTBEAT, testArgs } from "../../../tools/test/args"

// A stall of a Windows runner's C: disk holds a program's start (fixture/runner-stall.ts). Each package that check.yml
// tests has a default limit, the `--timeout` of its test scripts, which is its measured stall limit, so a row that sets
// no limit has it. A row that can start a program, and any file's `setDefaultTimeout`, must not set a fixed limit below
// it. Which rows can start one is read from the source (fixture/program-rows.ts), so a new row, a new file, or a new
// import that leads to a program is held to the limit without being named here, and a new package of check.yml's matrix
// fails here until it has a limit. The rows that met a stall before the scan was written are also pinned one by one
// below, with the deadlines inside them that rose with their limit. A status-line row that runs a real command fails
// here when it sleeps or sets a timer for a number of milliseconds written in the row (docs/known-failures.md,
// server-load-timeouts, stall-limits-packages).

const repo = path.resolve(import.meta.dir, "../../..")

// The packages of check.yml's test matrices, Linux and Windows, which `bun run test` runs in each package's folder: the
// `package` of each entry of each job's `strategy.matrix.include`, in whatever style the entry is written.
const workflow = Bun.YAML.parse(await Bun.file(path.join(repo, ".github/workflows/check.yml")).text()) as {
  jobs: Record<string, { strategy?: { matrix?: { include?: { package?: string }[] } } }>
}
const packages = [
  ...new Set(
    Object.values(workflow.jobs).flatMap((job) =>
      (job.strategy?.matrix?.include ?? []).flatMap((entry) => (entry.package === undefined ? [] : [entry.package])),
    ),
  ),
].toSorted() as (keyof typeof STALL_LIMIT)[]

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
  // The rows that met a stall in the Windows server job of run 48798520414 (docs/known-failures.md,
  // stall-limits-packages), and the third of their file: they pin the order, not a time. Each waits for the install's
  // request at the registry, asserts it still open after the calls it is about, and only then releases it; no call has
  // a time limit of its own.
  ...[
    "a revoke and a second grant while the first grant's package install waits each answer and list the folder as it then stands",
    "a grant while a global plugin's package install waits answers and lists the folder's models",
    "a grant of a folder that names a plugin package to install answers before the install and is stored",
  ].map((title) => ({
    file: "packages/server/test/trust-grant-install.test.ts",
    title,
    end: "registry.release(name)})}),SERVER_STALL_LIMIT)",
    inside: ["awaitregistry.requested(name)", "expect(registry.seen(name)).toEqual({requests:1,open:1})"],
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
  // Every package that check.yml tests has a slowest row and a limit, and no other package has one.
  expect(Object.keys(runnerStall.slowest).toSorted()).toEqual(packages)
  expect(Object.keys(STALL_LIMIT).toSorted()).toEqual(packages)
  expect(STALL_LIMIT).toEqual(
    Object.fromEntries(packages.map((pkg) => [pkg, limit(runnerStall.slowest[pkg])])) as typeof STALL_LIMIT,
  )
  // The stall of run 48798520414 and the limits it gives (docs/known-failures.md, stall-limits-packages).
  expect({ stall: runnerStall.seconds, ...STALL_LIMIT }).toEqual({
    stall: 228,
    core: 500_000,
    cli: 500_000,
    tui: 495_000,
    server: 510_000,
    vscode: 525_000,
    flow: 490_000,
    ai: 465_000,
    client: 470_000,
    codemode: 460_000,
    compat: 460_000,
    plugin: 460_000,
    protocol: 460_000,
    schema: 460_000,
    sdk: 465_000,
    theme: 460_000,
    util: 470_000,
    "http-recorder": 470_000,
    simulation: 460_000,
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

// The install's fetch would give a held request up at npm's 300 s and ask again, which a stall reaches inside the row's
// limit: the file sets a fetch limit above the row's and no retry (npm reads a fetch limit of 0 as 30 s).
test("the grant rows set no time limit of their own on a call, and their installs outlast the row", async () => {
  const text = (await Bun.file(path.join(repo, "packages/server/test/trust-grant-install.test.ts")).text()).replace(
    /\s+/g,
    "",
  )
  expect(text.match(/AbortSignal\.timeout|performance\.now|signal:/g) ?? []).toEqual([])
  expect(text).toContain("npm_config_fetch_timeout:String(SERVER_STALL_LIMIT+60_000)")
  expect(text).toContain('npm_config_fetch_retries:"0"')
  expect(text).toContain("Object.assign(process.env,npm)")
  // Row 1: the revoke stops the first install, whose request is closed, and the second grant's install asks anew.
  expect(text).toContain("awaitregistry.requested(name,2)expect(registry.seen(name)).toEqual({requests:2,open:1})")
})

// The waits inside rows and their helpers on what a started program does, written as the package's stall limit minus 10
// s (docs/known-failures.md, stall-limits-packages, stall-228s), in the source with its spaces taken out, and how many
// of each a file holds. A wait put back to a fixed number (`"10 seconds"`, `240_000`, `20_000`) fails here.
const waits = [
  { file: "packages/server/test/fs.test.ts", text: "Effect.timeout(SERVER_STALL_LIMIT-10_000)", count: 1 },
  { file: "packages/server/test/vcs-trust.test.ts", text: "Effect.timeout(SERVER_STALL_LIMIT-10_000)", count: 2 },
  { file: "packages/server/test/vcs.test.ts", text: "Effect.timeout(SERVER_STALL_LIMIT-10_000)", count: 1 },
  {
    file: "packages/server/test/git-pointer-precheck.test.ts",
    text: "Effect.timeout(SERVER_STALL_LIMIT-10_000)",
    count: 2,
  },
  { file: "packages/vscode/test/program.test.ts", text: "constSTART=VSCODE_STALL_LIMIT-10_000", count: 1 },
  { file: "packages/vscode/test/program.test.ts", text: "timeout:START", count: 5 },
  { file: "packages/vscode/test/program.test.ts", text: "timeout:${START}", count: 1 },
  { file: "packages/vscode/test/endpoint.test.ts", text: "timeout:VSCODE_STALL_LIMIT-10_000", count: 2 },
  { file: "packages/vscode/test/ide-bridge.test.ts", text: "child.kill(),VSCODE_STALL_LIMIT-10_000)", count: 1 },
  { file: "packages/vscode/test/trust-reference.test.ts", text: "VSCODE_STALL_LIMIT-10_000,)", count: 1 },
  { file: "packages/cli/test/add-dir.test.ts", text: "CLI_STALL_LIMIT-10_000", count: 1 },
  { file: "packages/cli/test/append-system-prompt.test.ts", text: "CLI_STALL_LIMIT-10_000", count: 1 },
  { file: "packages/cli/test/input-file.test.ts", text: "CLI_STALL_LIMIT-10_000", count: 5 },
  { file: "packages/cli/test/start-folder.test.ts", text: "CLI_STALL_LIMIT-10_000", count: 7 },
  { file: "packages/cli/test/usage-before-files.test.ts", text: "CLI_STALL_LIMIT-10_000", count: 1 },
]

test("each wait on a started program that follows its package's limit is still written so", async () => {
  const seen = await Promise.all(
    waits.map(async (wait) => {
      const body = (await Bun.file(path.join(repo, wait.file)).text()).replace(/\s+/g, "")
      return { ...wait, count: body.split(wait.text).length - 1 }
    }),
  )
  expect(seen).toEqual(waits)
})

test("the status-line rows wait until 5 s before their limit, and watch a line that must not change for half a second", async () => {
  const text = (await Bun.file(path.join(repo, "packages/tui/test/util/status-line.test.ts")).text()).replace(
    /\s+/g,
    "",
  )
  expect(text).toContain("constdeadline=()=>Date.now()+TUI_STALL_LIMIT-5_000")
  expect(text).toContain("constEXIT_WINDOW=500")
})

// The default limit of a package's rows, in each script that runs them (`test`, and `test:timings` where the package
// has one): the `--timeout` it passes, or bun's 5 s.
const packageDefaults = async (pkg: keyof typeof STALL_LIMIT) => {
  const scripts: Record<string, string> = (await Bun.file(path.join(repo, "packages", pkg, "package.json")).json()).scripts
  return Object.fromEntries(
    ["test", "test:timings"]
      .filter((name) => name === "test" || name in scripts)
      .map((name) => [name, Number(/--timeout[ =](\d+)/.exec(scripts[name])?.[1] ?? 5_000)]),
  )
}

test("each package's default limit is its stall limit, in every script that runs its tests", async () => {
  const defaults = await Promise.all(packages.map(async (pkg) => ({ pkg, scripts: await packageDefaults(pkg) })))
  expect(
    defaults.flatMap((item) =>
      Object.entries(item.scripts)
        .filter((entry) => entry[1] !== STALL_LIMIT[item.pkg])
        .map((entry) => `${item.pkg} ${entry[0]}: ${entry[1]}, not ${STALL_LIMIT[item.pkg]}`),
    ),
  ).toEqual([])
})

// A file that hangs is stopped at its deadline by the watchdog of tools/test/watchdog.ts in every package, in one
// process as in several: each run that tools/test/args.ts builds from a package's test script preloads the heartbeat,
// and a run in one process gives each file a fresh registry, so the heartbeat writes each file's start (a --serial
// package's run, and any run with ORBIT_TEST_WORKERS=1). core's script/test.ts runs test/serial in a run of its own,
// with the same preload (docs/known-failures.md, stall-228s).
test("every package's test runs give each file a watchdog deadline, in one process and in several", async () => {
  const runs = await Promise.all(
    packages.map(async (pkg) => {
      const script: string = (await Bun.file(path.join(repo, "packages", pkg, "package.json")).json()).scripts.test
      const words = script.split(/\s+/)
      const start = words.findIndex((word) => /(?:tools\/test\/run|script\/test)\.ts$/.test(word))
      const runs = ["1", "4"].map((workers) => {
        const before = process.env.ORBIT_TEST_WORKERS
        process.env.ORBIT_TEST_WORKERS = workers
        const args = testArgs(words.slice(start + 1), path.join(repo, "packages", pkg))
        if (before === undefined) delete process.env.ORBIT_TEST_WORKERS
        if (before !== undefined) process.env.ORBIT_TEST_WORKERS = before
        return {
          heartbeat: args.includes(`--preload=${HEARTBEAT}`),
          perFile: args.some((arg) => arg.startsWith("--parallel=")) || args.includes("--isolate"),
        }
      })
      return { pkg, watched: start !== -1, runs }
    }),
  )
  const watched = { heartbeat: true, perFile: true }
  expect(runs).toEqual(packages.map((pkg) => ({ pkg, watched: true, runs: [watched, watched] })))
  const core = (await Bun.file(path.join(repo, "packages/core/script/test.ts")).text()).replace(/\s+/g, "")
  expect(core).toContain('["test","--isolate",`--preload=${HEARTBEAT}`,')
})

// The scan reads every test file of a package and the modules they import, one package a row: core, cli and tui took
// 16.17 s together at most in CI (Windows core 2/3 of run 48549570626, 6.47 s on Linux), and each row is shorter, as
// the modules it has read already stay read, so each keeps the package's default.
test.each(packages)(
  "no row of %s that can start a program, and no file default, sets a limit below the stall limit",
  async (pkg) => {
    const fallback = (await packageDefaults(pkg)).test
    const rows = programRows(testFiles(pkg))
      .filter(
        (row) =>
          row.starts && !(Math.min(row.limit ?? fallback, row.orDefault ? fallback : Infinity) >= STALL_LIMIT[pkg]),
      )
      .map((row) => `${row.helper ?? row.file}:${row.line} ${row.title} (${row.limit ?? `default ${fallback}`})`)
    const defaults = fileDefaults(testFiles(pkg))
      .filter((item) => !(item.limit >= STALL_LIMIT[pkg]) || !item.topLevel)
      .map((item) => `${item.file} setDefaultTimeout (${item.limit}${item.topLevel ? "" : ", not at the top level"})`)
    expect([...rows, ...defaults]).toEqual([])
  },
)

// A row that hangs fails by its own limit, not by the watchdog of tools/test/watchdog.ts: each file's deadline holds
// twice its time in the Windows timings and the longest limit of its rows. `LONGEST_ROW_LIMIT`, which the watchdog adds
// to twice a file's time, is the longest row limit of each package. A package that runs serially keeps no timings (its
// files then have the base deadline, which a run with ORBIT_TEST_WORKERS above 1 watches). The scan's modules are read
// already, by the rows above when the file runs whole.
test("the watchdog's deadline for each file of every package outlasts its rows and its longest row limit", async () => {
  const seen = await Promise.all(
    packages.map(async (pkg) => {
      const fallback = (await packageDefaults(pkg)).test
      const file = Bun.file(path.join(repo, "packages", pkg, "test", "timings.windows.json"))
      const timings: Record<string, number> = (await file.exists()) ? (await file.json()).files : {}
      const rows = programRows(testFiles(pkg))
      const limitOf = (row: (typeof rows)[number]) => (Number.isFinite(row.limit) ? row.limit! : fallback)
      const short = [...Map.groupBy(rows, (row) => row.file)].flatMap(([file, rows]) => {
        const limit = Math.max(...rows.map(limitOf))
        const time = timings[path.relative(path.join("packages", pkg), file).split(path.sep).join("/")] ?? 0
        const deadline = fileDeadline(FILE_DEADLINE, time, LONGEST_ROW_LIMIT[pkg])
        return deadline >= 2 * time + limit ? [] : [`${file}: ${2 * time + limit} ms past a deadline of ${deadline} ms`]
      })
      return { pkg, longest: rows.reduce((most, row) => Math.max(most, limitOf(row)), 0), short }
    }),
  )
  expect(seen).toEqual(packages.map((pkg) => ({ pkg, longest: LONGEST_ROW_LIMIT[pkg], short: [] })))
})

// Each `stallLimit` written with a number in a test file of a package: the row, or the file default, whose limit it is,
// and that row's slowest time in the Windows JUnit of the ten green runs 48489115858 to 48510111811 (core, cli and tui)
// or 48769052246 to 48803840195 (the other packages); for a table or a `test.each`, the slowest of its cases; for a
// default, the slowest row of the file. The row fails when its limit
// is below the stall limit of that time, and a `stallLimit` of a number that is not listed here fails too. The ACP
// approval rows (`APPROVAL_ROW_LIMIT`) and acp-row.ts's import rows, whose limits reach `test` through a spread that the
// scan does not read, are pinned by approval-limit.test.ts and acp-row.test.ts (R6). The files of permissions-3a part 2
// (`permission/shell-climb.test.ts`, `permission/spellings*.test.ts`) came after those runs: their slowest rows are from
// the Windows JUnit of the eight runs of its branch, 48794215228 to 48891679807 (the slowest, 49.57 s, in 48819436033),
// but shell-climb's, whose bash folder-change table took 46.97 s on a loaded Windows machine with re-plan round 5's rows.
const measured: ReadonlyArray<{ readonly file: string; readonly title?: string; readonly seconds: number }> = [
  { file: "packages/core/test/tool-grep-read-rules.test.ts", seconds: 32.96 },
  { file: "packages/core/test/permission/shell-climb.test.ts", seconds: 46.97 },
  { file: "packages/core/test/permission/spellings.test.ts", seconds: 40.21 },
  { file: "packages/core/test/permission/spellings-part2.test.ts", seconds: 45.5 },
  { file: "packages/core/test/permission/spellings-part3.test.ts", seconds: 45.18 },
  { file: "packages/core/test/permission/spellings-part4.test.ts", seconds: 49.57 },
  {
    file: "packages/core/test/tool-shell.test.ts",
    title: "delivers a command that finishes near its deadline exactly once",
    seconds: 23.14,
  },
  {
    file: "packages/cli/test/config-overlay-flags.test.ts",
    title: "--mcp-config adds the tools of the server it names",
    seconds: 25.01,
  },
  {
    file: "packages/cli/test/config-overlay-flags.test.ts",
    title: "--mcp-config naming a server stops the run when managed settings run only their own servers",
    seconds: 155.49,
  },
  {
    file: "packages/cli/test/config-overlay-flags.test.ts",
    title: "an overlay run in a folder that is not trusted is refused, and --trust and a trusting server get past the check",
    seconds: 22.54,
  },
  { file: "packages/cli/test/config-overlay-flags.test.ts", title: "orb --agents --continue, %s", seconds: 46.87 },
  {
    file: "packages/cli/test/config-overlay-flags.test.ts",
    title: "the run's overlay folder is removed while the interface is still up",
    seconds: 30.07,
  },
  {
    file: "packages/cli/test/flow-team.test.ts",
    title: "a team's lead assigns work, members message each other, and the lead finishes",
    seconds: 36.69,
  },
  {
    file: "packages/cli/test/flow-team.test.ts",
    title: "a team resumed through another spelling of its folder sends its lead no message of its own",
    seconds: 26.73,
  },
  {
    file: "packages/cli/test/flow-team.test.ts",
    title: "a team resumed after its process stopped during a lead turn asks the lead once, with no recovered message",
    seconds: 26.48,
  },
  {
    file: "packages/cli/test/flow-team.test.ts",
    title: "a resumed team reuses the turns that ran and continues from the failed one",
    seconds: 29.39,
  },
  {
    file: "packages/cli/test/flow-verify.test.ts",
    title: "a verify loop feeds failed checks back to the author until they pass, then merges",
    seconds: 30.8,
  },
  {
    file: "packages/cli/test/flow-verify.test.ts",
    title: "orb eval compares models on a suite, and orb flow clean removes what the runs left",
    seconds: 32.97,
  },
  {
    file: "packages/cli/test/flow.test.ts",
    title: "parallel agents run in separate worktrees and merge into the checkout",
    seconds: 27.09,
  },
  { file: "packages/cli/test/flow.test.ts", title: "resume reruns only the node that failed", seconds: 34.74 },
  {
    file: "packages/cli/test/flow.test.ts",
    title: "a gate pauses the run until a person approves it, then resume continues past it",
    seconds: 44.77,
  },
  {
    file: "packages/cli/test/flow.test.ts",
    title: "a budget pauses the run before it overspends, and cost reports spend by node",
    seconds: 44.78,
  },
  {
    file: "packages/cli/test/flow.test.ts",
    title: "uncommitted changes stop the merge with a clear message, and resume merges once they are committed",
    seconds: 29.48,
  },
  {
    file: "packages/cli/test/flow.test.ts",
    title:
      "replay re-runs a recorded run without models, reports changed inputs, and stops where the workflow diverges",
    seconds: 41.29,
  },
  {
    file: "packages/cli/test/flow.test.ts",
    title: "a YAML workflow runs nodes as their needs finish, fills templates, and pauses at its gate",
    seconds: 31.99,
  },
  {
    file: "packages/cli/test/flow.test.ts",
    title: "orb flow trace shows a timeline, prints OTLP, and sends it only to a collector it is given",
    seconds: 34.6,
  },
  {
    file: "packages/cli/test/flow.test.ts",
    title:
      "orb flow clean in a clone whose run store names runs like paths leaves everything outside .orbit/worktrees alone",
    seconds: 23.95,
  },
  {
    file: "packages/cli/test/flow.test.ts",
    title: "orb flow prints what a run store says without the characters that act on a terminal",
    seconds: 43.28,
  },
  {
    file: "packages/cli/test/flow.test.ts",
    title: "orb eval prints the task IDs of a suite without the characters that act on a terminal",
    seconds: 44.98,
  },
  {
    file: "packages/cli/test/flow.test.ts",
    title: "orb flow replay prints the nodes of a YAML workflow without the characters that act on a terminal",
    seconds: 28.93,
  },
  { file: "packages/cli/test/permission-mode-in-process.test.ts", seconds: 21.5 },
  {
    file: "packages/cli/test/print-output.test.ts",
    title: "five wrong hand-ins fail the run with the retry subtype, and the override changes the count",
    seconds: 22.01,
  },
  {
    file: "packages/cli/test/print-output.test.ts",
    title: "a flag of a printed run without -p is a usage error",
    seconds: 89.68,
  },
  {
    file: "packages/cli/test/print.test.ts",
    title: "-p --resume fails with one failed result for a session that does not exist, and creates none",
    seconds: 32.59,
  },
  {
    file: "packages/cli/test/print.test.ts",
    title: "-p --bare runs as orb run --bare does: on a private server, with no project instructions",
    seconds: 20.47,
  },
  {
    file: "packages/cli/test/print.test.ts",
    title:
      "--json-schema: text prints only the JSON, json and stream-json carry structured_output, run keeps its result object",
    seconds: 26.57,
  },
  {
    file: "packages/cli/test/print.test.ts",
    title: "--json-schema takes inline JSON, and files with a byte order mark or in UTF-16",
    seconds: 20.23,
  },
  {
    file: "packages/cli/test/rewind-files.test.ts",
    title: "rewinds the file a prompt's Write created, through orb run and orb -p, and refuses misuse",
    seconds: 31.04,
  },
  {
    file: "packages/cli/test/settings-flag.test.ts",
    title: "a relative name is taken from where the command was typed, not from the folder the interface opens",
    seconds: 20.09,
  },
  {
    file: "packages/cli/test/trust-doors-workflows.test.ts",
    title: "orb flow run --trust and orb flow resume --trust grant for their own run only",
    seconds: 31.76,
  },
  {
    file: "packages/cli/test/trust-doors.test.ts",
    title: "the interface hands --add-dir and --append-system-prompt to its private server",
    seconds: 38.71,
  },
  {
    file: "packages/cli/test/trust-runs.test.ts",
    title:
      "orb flow clean runs no hook of an untrusted repository, and the commands that read the run store start no git",
    seconds: 46.73,
  },
  {
    file: "packages/cli/test/trust-sessions.test.ts",
    title: "a session is checked and trusted in the folder it lives in, wherever the command starts",
    seconds: 27.35,
  },
  {
    file: "packages/cli/test/trust-sessions.test.ts",
    title: "every door names the refused folder in its advice only when it is not the start folder",
    seconds: 39.04,
  },
  {
    file: "packages/cli/test/trust-sessions.test.ts",
    title: "a session in a trusted folder is not refused for the repository the command starts in",
    seconds: 34.67,
  },
  {
    file: "packages/cli/test/trust-sessions.test.ts",
    title:
      "--continue continues the newest session of the folder the command starts in, so that is the folder that is checked",
    seconds: 22.63,
  },
  {
    file: "packages/cli/test/trust-sessions.test.ts",
    title:
      "orb trust --revoke ends the grant of a folder that was deleted, by its name, and says plainly when there is none",
    seconds: 26.09,
  },
  {
    file: "packages/cli/test/trust.test.ts",
    title: "orb run --trust runs once, and the next plain run stops again",
    seconds: 23.56,
  },
  {
    file: "packages/cli/test/trust.test.ts",
    title: "the hook of a repository trusted for a run is in force from the first step, as it is once trusted for good",
    seconds: 22.2,
  },
  { file: "packages/cli/test/trust.test.ts", title: "%s in %s", seconds: 28.62 },
  {
    file: "packages/cli/test/trust.test.ts",
    title: "after orb trust a plain orb run proceeds, and orb trust --revoke takes the grant back",
    seconds: 30.32,
  },
  {
    file: "packages/cli/test/trust.test.ts",
    title:
      "orb trust --revoke of a folder that a parent's grant covers names that parent, and orb trust gives the folder a grant of its own",
    seconds: 25.13,
  },
  // `LIMIT`, which both rows of the file take; the second is the slower.
  {
    file: "packages/cli/test/acp/image-fuzz.test.ts",
    title: "the model's Markdown: the same over the seeds that found a definition that a second `[` line starts",
    seconds: 82.47,
  },
  // The rows whose own limits (300 s, 360 s and 480 s) were above cli's limit before the 228 s stall and are below it
  // now, and that are slower than cli's slowest row.
  {
    file: "packages/cli/test/cost-command.test.ts",
    title: "orb run \"/cost\" prints the block and sends nothing to the model; --format json prints one cost line",
    seconds: 26.89,
  },
  {
    file: "packages/cli/test/trust-doors-workflows.test.ts",
    title: "a workflow or suite file is not loaded, so none of its code runs, before the trust check",
    seconds: 32.66,
  },
  {
    file: "packages/cli/test/trust-doors-workflows.test.ts",
    title: "a workflow or suite module is not imported in an untrusted folder that holds nothing back, and runs with --trust",
    seconds: 25.71,
  },
  {
    file: "packages/cli/test/trust-doors-workflows.test.ts",
    title: "a recorded run's workflow module is not imported by resume or replay in an untrusted folder that holds nothing back",
    seconds: 35.25,
  },
  {
    file: "packages/cli/test/trust-doors-workflows.test.ts",
    title: "a YAML workflow stops in an untrusted folder, as orb run does, and resuming or replaying its run needs the folder trusted",
    seconds: 48.54,
  },
  {
    file: "packages/cli/test/trust-doors-workflows.test.ts",
    title: "a workflow or suite that defines shell commands is not run in an untrusted folder that holds nothing back, and runs with --trust",
    seconds: 48.42,
  },
  {
    file: "packages/cli/test/trust-doors-workflows.test.ts",
    title: "a recorded YAML run's commands are not run again by resume in an untrusted folder, and a trusted replay runs none of them",
    seconds: 35.79,
  },
  {
    file: "packages/cli/test/trust-doors.test.ts",
    title: "orb --add-dir asks about an untrusted folder before anything runs, and runs once it is trusted",
    seconds: 22.68,
  },
  {
    file: "packages/cli/test/trust-sessions.test.ts",
    title: "--resume and --fork check the folder of the session they name, wherever the command starts",
    seconds: 32.31,
  },
  {
    file: "packages/cli/test/trust-sessions.test.ts",
    title: "--resume of a session in a trusted folder is not refused for the repository the command starts in",
    seconds: 22.05,
  },
  {
    file: "packages/cli/test/trust-sessions.test.ts",
    title: "config in a folder above the repository is never read, not even once a grant for that folder covers the repository",
    seconds: 37.18,
  },
  {
    file: "packages/cli/test/trust-sessions.test.ts",
    title: "orb run goes ahead in a trusted folder whose config changed after the grant, and the hook the change adds runs",
    seconds: 21.44,
  },
  {
    file: "packages/cli/test/trust-workflows.test.ts",
    title: "a YAML workflow that sets permissions to auto is not run in an untrusted folder that holds nothing back, and runs with --trust",
    seconds: 51,
  },
  {
    file: "packages/cli/test/trust-workflows.test.ts",
    title: "a recorded run whose agents were set to approve is not run again by resume in an untrusted folder, and a trusted replay asks no model",
    seconds: 30.58,
  },
  {
    file: "packages/cli/test/trust-workflows.test.ts",
    title: "a YAML workflow that names an agent is not run in an untrusted folder that holds nothing back, and runs with --trust",
    seconds: 40.04,
  },
  {
    file: "packages/cli/test/trust-workflows.test.ts",
    title: "a workflow or suite that picks a model or a limit on attempts is not run in an untrusted folder that holds nothing back, and runs with --trust",
    seconds: 32.62,
  },
  {
    file: "packages/cli/test/trust-workflows.test.ts",
    title: "a suite whose task has a judge that names an agent is not run in an untrusted folder that holds nothing back, and runs with --trust",
    seconds: 27.52,
  },
  {
    file: "packages/cli/test/trust-workflows.test.ts",
    title: "a YAML workflow or a suite whose checks are empty defines no command, and keeps the check that orb run has",
    seconds: 21.18,
  },
  {
    file: "packages/cli/test/trust-workflows.test.ts",
    title: "a workflow or suite module from another project's folder is not imported by a command that runs in a trusted one, and runs with --trust",
    seconds: 49.04,
  },
  {
    file: "packages/cli/test/trust-workflows.test.ts",
    title: "resume and replay do not import a module from another project's folder, that the run store or --file names, until that folder is trusted",
    seconds: 48.98,
  },
  {
    file: "packages/cli/test/trust-workflows.test.ts",
    title: "a workflow in another folder of the trusted project, or in the home directory, is held to the trust of the project it is in",
    seconds: 23.11,
  },
  {
    file: "packages/cli/test/trust.test.ts",
    title: "orb -p is a door that starts work: it stops in an untrusted repository, in the format it was asked for, and --trust runs it",
    seconds: 28.62,
  },
  // test/serial runs without a JUnit report: the slowest time bun printed for the file in the Windows core jobs of the
  // ten green runs 48769052246 to 48803840195.
  { file: "packages/core/test/serial/directory-ready.test.ts", seconds: 63.33 },
  {
    file: "packages/flow/test/runner-forms.test.ts",
    title: "another session's pending consent form does not hold a node's search",
    seconds: 82.53,
  },
  {
    file: "packages/cli/test/acp/trust-first.subprocess.test.ts",
    title: "session/load and session/resume of a session in an untrusted folder are refused with the same typed error",
    seconds: 31.26,
  },
]

test("each row slower than its package's slowest has the stall limit of its own measured time", async () => {
  const files = packages.flatMap((pkg) => testFiles(pkg))
  const named = (file: string) => path.relative(repo, file).split(path.sep).join("/")
  const written = await Promise.all(
    files.map(async (file) =>
      [...(await Bun.file(file).text()).matchAll(/stallLimit\((\d+(?:\.\d+)?)\)/g)].map(
        (match) => `${named(file)} ${Number(match[1])}`,
      ),
    ),
  )
  expect(written.flat().toSorted()).toEqual(measured.map((entry) => `${entry.file} ${entry.seconds}`).toSorted())
  const listed = [...new Set(measured.map((entry) => path.join(repo, entry.file)))]
  const rows = programRows(listed)
  const defaults = fileDefaults(listed)
  const short = measured.flatMap((entry) => {
    const limits =
      entry.title === undefined
        ? defaults.filter((item) => item.file === entry.file).map((item) => item.limit)
        : rows.filter((row) => row.file === entry.file && row.title === entry.title).map((row) => row.limit)
    return limits.length > 0 && limits.every((limit) => limit !== undefined && limit >= stallLimit(entry.seconds))
      ? []
      : [`${entry.file} ${entry.title ?? "setDefaultTimeout"} (${limits.join(", ") || "not found"}, ${entry.seconds} s)`]
  })
  expect(short).toEqual([])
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
    // A row slower than its package's slowest takes the stall limit of its own time: 2 x (228 + 80) = 616 s, so 620 s.
    { title: "has the stall limit of its own slowest time", limit: 620_000, orDefault: undefined, starts: true },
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
