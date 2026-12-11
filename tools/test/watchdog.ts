import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { timingsFile } from "./args"

// Runs `bun test` with the given arguments and stops the run when one test file has run past its deadline.
//
// A test worker that blocks in a synchronous call never lets bun's per-test timeout fire (it is a timer on the same
// thread), and a file that waits at its top level has no test for a timeout to apply to. The other worker then runs
// every file that is left and the run never ends, so a CI job held its runner until the job's time limit and named
// nothing. Each worker writes when it starts and ends a file (tools/test/heartbeat.ts); a file that started longer
// ago than its deadline in a worker that is still alive is stuck. The run is then stopped, the file is named, and the
// exit code is 1. A run whose files all end in time exits with bun's own code.
//
// Every run that tools/test/args.ts builds preloads the heartbeat, a serial one (`--serial` or ORBIT_TEST_WORKERS=1)
// with a fresh module registry for each file, so the watchdog stops a stuck file in one process as in many.
//
// The deadline of a file is the longest of ORBIT_TEST_FILE_DEADLINE_MS (FILE_DEADLINE by default, see below), three
// times its entry in the timings file the run balances by (the platform's timings file of the package for a run in one
// process, which balances by none), and, for a file that has an entry, twice that entry and the
// longest row limit of its package (`LONGEST_ROW_LIMIT`, by the name of the folder the run starts in; none for another
// folder). A file with no entry keeps the base, so a test that sets a short ORBIT_TEST_FILE_DEADLINE_MS for a stand-in
// file in a package's folder gets it (test-runner-deadline.test.ts).
//
// `output` says where the run's own report and bun's output go: the job log for a real run, elsewhere for a run that a
// test starts in its own process, so a stand-in file stopped or failed on purpose never reads as a real one in CI.
// A row that hangs must fail by its own limit, not here, so a file's deadline holds its other rows and the limit of the
// hung one: twice the file's timings entry and the longest row limit of its package (the stall limits of
// packages/core/test/fixture/runner-stall.ts). runner-stall-policy.test.ts holds `LONGEST_ROW_LIMIT` to the longest
// limit its scan reads in each package, and every file's deadline to twice its Windows timings entry and its own longest
// row limit. Every package of check.yml's test matrix has an entry. The longest deadline is cli
// config-overlay-flags.test.ts's, 2 x 446.72 + 770 = 1,663.4 s; in the Windows JUnit of the ten green runs 48489115858
// to 48510111811 the file took 461.16 s at most, and its longest row has 770 s (the 228 s stall,
// docs/known-failures.md, stall-228s). The base is ten minutes, or the longest row limit of any package when that is
// longer, so a file with no timings entry (a new file, or any file of a package that runs serially and keeps no
// timings) also outlasts its rows: 770 s.
export const LONGEST_ROW_LIMIT: Record<string, number> = {
  core: 600_000,
  cli: 770_000,
  tui: 495_000,
  server: 510_000,
  vscode: 525_000,
  flow: 625_000,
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
}
export const FILE_DEADLINE = Math.max(600_000, ...Object.values(LONGEST_ROW_LIMIT))

export function fileDeadline(base: number, entry: number, longest = 0) {
  return Math.max(base, 3 * entry, entry > 0 ? 2 * entry + longest : 0)
}

export async function runTests(
  args: string[],
  env: Record<string, string | undefined> = process.env,
  cwd = process.cwd(),
  output: { log: (line: string) => void; stdio: "inherit" | "ignore" } = { log: console.error, stdio: "inherit" },
) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-heartbeat-"))
  // The start slots that every worker of this run shares (packages/cli/test/fixture/start-gate.ts), and one Bun
  // transpiler cache for the `orb` processes that the cli tests start from source (packages/cli/test/fixture/environment.ts).
  const starts = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-starts-"))
  const transpiled = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-transpiled-"))
  // The programs that every worker of this run links instead of building its own (packages/core/test/fixture/decoy.ts).
  const programs = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-programs-"))
  const child = Bun.spawn({
    cmd: [process.execPath, ...args],
    cwd,
    // A runner started by a test must not write into its parent run's folders.
    env: {
      ...env,
      ORBIT_TEST_HEARTBEAT: folder,
      ORBIT_TEST_START_SLOTS: starts,
      ORBIT_TEST_TRANSPILER_CACHE: transpiled,
      ORBIT_TEST_PROGRAMS: programs,
    },
    stdin: "inherit",
    stdout: output.stdio,
    stderr: output.stdio,
    // Its own process group on Linux and macOS, so one signal reaches the workers too.
    detached: process.platform !== "win32",
  })
  const signal = (name: NodeJS.Signals) => () => {
    if (process.platform === "win32") return child.kill(name)
    process.kill(-child.pid, name)
  }
  const interrupt = signal("SIGINT")
  const terminate = signal("SIGTERM")
  process.once("SIGINT", interrupt)
  process.once("SIGTERM", terminate)
  const base = Number(env.ORBIT_TEST_FILE_DEADLINE_MS) || FILE_DEADLINE
  const measured = timings(args, cwd)
  // Files are named as the timings name them: relative to the package, with forward slashes.
  const relative = (file: string) => path.relative(cwd, file).split(path.sep).join("/")
  const longest = LONGEST_ROW_LIMIT[path.basename(cwd)] ?? 0
  const deadline = (file: string) => fileDeadline(base, measured[relative(file)] ?? 0, longest)
  const stuck: { stopping?: Promise<unknown> } = {}
  // The folder is read synchronously, so one look ends before the next can start and a file is reported once.
  const watch = setInterval(() => {
    const found = fs
      .readdirSync(folder)
      .map((pid) => lastStart(folder, pid))
      .find((entry) => entry !== undefined && Date.now() - entry.at > deadline(entry.file) && alive(entry.pid))
    if (!found) return
    clearInterval(watch)
    report(found, relative(found.file), deadline(found.file), env, output.log)
    stuck.stopping = stop(child)
  }, pollInterval(base))
  const code = await child.exited
  clearInterval(watch)
  // A stopped run ends with the signal's code; it fails with 1 once every worker is gone.
  await stuck.stopping
  process.off("SIGINT", interrupt)
  process.off("SIGTERM", terminate)
  fs.rmSync(folder, { recursive: true, force: true })
  fs.rmSync(starts, { recursive: true, force: true })
  fs.rmSync(transpiled, { recursive: true, force: true })
  fs.rmSync(programs, { recursive: true, force: true })
  return stuck.stopping ? 1 : code
}

// How often the folder is read: every quarter of the deadline, and at least every 5 s, so a stuck file is stopped soon
// after it passes its deadline, whatever the deadline is.
export function pollInterval(deadline: number) {
  return Math.min(5_000, deadline / 4)
}

// The timings the run balances by, or, for a run that names none (a run in one process), the platform's timings file of
// the folder the run starts in, so a file has the same deadline in one process as in several.
function timings(args: string[], cwd: string): Record<string, number> {
  const file = args.find((arg) => arg.startsWith("--timings="))?.slice("--timings=".length) ?? timingsFile(cwd)
  if (!fs.existsSync(file)) return {}
  return JSON.parse(fs.readFileSync(file, "utf8")).files ?? {}
}

// The file a worker is in: its last line, when that line starts a file.
function lastStart(folder: string, pid: string) {
  const line = fs.readFileSync(path.join(folder, pid), "utf8").trimEnd().split("\n").at(-1) ?? ""
  const match = /^(\d+) start (.+)$/.exec(line)
  if (!match) return undefined
  return { pid: Number(pid), at: Number(match[1]), file: match[2] }
}

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// The annotation follows the environment the run was given, not this process's own, so a runner started by a test with
// GITHUB_ACTIONS left out puts nothing in the CI job's annotations when its stand-in file is stopped.
function report(
  entry: { pid: number; at: number },
  file: string,
  deadline: number,
  env: Record<string, string | undefined>,
  log: (line: string) => void,
) {
  const seconds = Math.round((Date.now() - entry.at) / 1000)
  log(
    `Test file stuck: ${file} has run for ${seconds} s, past its deadline of ${deadline / 1000} s (worker ${entry.pid}). Stopping the run.`,
  )
  if (env.GITHUB_ACTIONS) log(`::error title=Test file stuck::${file}`)
  if (process.platform === "linux") log(linuxState(entry.pid))
}

// What the stuck worker is doing, from /proc: its state and kernel wait channel, each thread's state, and its child
// processes, so the next hang in CI carries its own evidence. A worker that exits while it is read gives `?` and no
// threads instead of an error, so the kill that follows the report always runs.
export function linuxState(pid: number) {
  const read = (file: string) => {
    try {
      return fs.readFileSync(file, "utf8").trim()
    } catch {
      return "?"
    }
  }
  const list = (folder: string) => {
    try {
      return fs.readdirSync(folder)
    } catch {
      return []
    }
  }
  // The state is the field after the command name, which is in parentheses and may hold spaces.
  const state = (stat: string) => stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0]
  const tasks = list(`/proc/${pid}/task`)
  const children = tasks.flatMap((task) => read(`/proc/${pid}/task/${task}/children`).split(" ").filter(Boolean))
  return [
    `worker ${pid}: ${read(`/proc/${pid}/status`).split("\n").find((line) => line.startsWith("State:")) ?? "State: ?"}, wchan ${read(`/proc/${pid}/wchan`)}`,
    `threads: ${tasks.map((task) => `${task} ${state(read(`/proc/${pid}/task/${task}/stat`))}`).join(", ")}`,
    `children: ${children.map((child) => `${child} ${read(`/proc/${child}/comm`)} ${state(read(`/proc/${child}/stat`))}`).join(", ") || "none"}`,
  ].join("\n")
}

// Stops `bun test` and every worker under it. On Windows taskkill is started by its full path, never by its name, which
// Windows would look up in the package's folder first (class 10). Elsewhere the run's process group and every process under
// it (workers have their own groups) are killed, and the run waits (`bound` at most) until `probe` finds none of them,
// so none is left when it ends. A test passes its own probe and bound.
export async function stop(child: Bun.Subprocess, probe = alive, bound = 5_000) {
  if (process.platform === "win32") {
    const taskkill = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe")
    await Bun.spawn([taskkill, "/T", "/F", "/PID", String(child.pid)], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
      .exited
    return
  }
  // Bun puts each test worker in its own process group (a worker's pgrp is its own pid), so the signal to the run's
  // group does not reach it; the worker ends when it notices that its parent has gone, a moment after the group is gone.
  // The processes under the run are listed first, while their parents are still there, then each one is killed.
  const tree = descendants(child.pid)
  process.kill(-child.pid, "SIGKILL")
  for (const pid of tree) {
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      // Gone already.
    }
  }
  const until = Date.now() + bound
  while (Date.now() < until && (probe(-child.pid) || tree.some(probe))) await Bun.sleep(50)
}

// The processes below `root`, found by the parent each one names. Linux reads /proc; elsewhere `ps` lists them. A test
// names the source, so the `ps` branch also runs on Linux.
export function descendants(root: number, source: "proc" | "ps" = fs.existsSync("/proc/self/stat") ? "proc" : "ps") {
  const parents = new Map<number, number>()
  if (source === "proc") {
    for (const name of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue
      try {
        const stat = fs.readFileSync(`/proc/${name}/stat`, "utf8")
        // The parent is the second field after the command name, which is in parentheses and may hold spaces.
        parents.set(Number(name), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]))
      } catch {
        // The process ended while the folder was read.
      }
    }
  } else {
    for (const line of Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid="], { stdout: "pipe", stderr: "ignore" }).stdout.toString().split("\n")) {
      const [pid, parent] = line.trim().split(/\s+/).map(Number)
      if (pid && parent !== undefined) parents.set(pid, parent)
    }
  }
  const found = new Set<number>()
  const visit = (parent: number) => {
    for (const [pid, owner] of parents) {
      if (owner !== parent || found.has(pid)) continue
      found.add(pid)
      visit(pid)
    }
  }
  visit(root)
  return [...found]
}
