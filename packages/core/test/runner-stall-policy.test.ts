import { expect, test } from "bun:test"
import path from "path"
import { CLI_STALL_LIMIT, CORE_STALL_LIMIT, runnerStall, TUI_STALL_LIMIT } from "./fixture/runner-stall"

// The rows that start a process or a server under a fixed limit, and met a stall of a Windows runner's C: disk or share
// a file with one that did, take their package's measured limit (fixture/runner-stall.ts). Each row here is pinned to
// it, with the deadlines inside the row that rose with it, so an edit that gives a row its old limit back fails. No row
// sleeps a fixed time before an assertion or ends its work on a fixed timer (docs/known-failures.md,
// server-load-timeouts).

const repo = path.resolve(import.meta.dir, "../../..")

const rows = [
  {
    file: "packages/core/test/command-text-log.test.ts",
    title: "command text in the log",
    // Every row of the table but the four refused before any program starts.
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
  {
    file: "packages/tui/test/util/status-line.test.ts",
    title: "a real command that hangs keeps the last good line and the next trigger starts a new run",
    end: ",TUI_STALL_LIMIT)",
    inside: ["until("],
  },
  {
    file: "packages/tui/test/util/status-line.test.ts",
    title: "a real command that prints and then fails keeps the last good line",
    end: ",TUI_STALL_LIMIT)",
    inside: ["until("],
  },
  {
    file: "packages/tui/test/util/status-line.test.ts",
    title: "a real command that takes longer than two seconds still draws its line",
    end: ",TUI_STALL_LIMIT)",
    inside: ["until("],
  },
  {
    file: "packages/tui/test/util/status-line.test.ts",
    title:
      "a command that a newer run replaces, that goes away, or that runs when the line goes away, is stopped with what it started",
    end: ",TUI_STALL_LIMIT)",
    inside: ["until("],
  },
  {
    file: "packages/tui/test/util/status-line.test.ts",
    title: "a command that closes its stdout and keeps running is stopped, and the next trigger starts a new run",
    end: ",TUI_STALL_LIMIT)",
    inside: ["until("],
  },
  {
    file: "packages/tui/test/util/status-line.test.ts",
    title: "the command head is not looked up in the working folder",
    end: ",TUI_STALL_LIMIT)",
    inside: ["until("],
  },
  {
    file: "packages/tui/test/util/status-line.test.ts",
    title: "a cmd.exe and an .exe of the working folder are not run for the head",
    end: ",TUI_STALL_LIMIT)",
    inside: ["until("],
  },
]

test("each package's stall limit is twice the measured stall and its slowest row's normal time, rounded up to 5 s", () => {
  const limit = (slowest: number) => Math.ceil((2 * (runnerStall.seconds + slowest)) / 5) * 5_000
  expect({ core: CORE_STALL_LIMIT, cli: CLI_STALL_LIMIT, tui: TUI_STALL_LIMIT }).toEqual({
    core: limit(runnerStall.slowest.core),
    cli: limit(runnerStall.slowest.cli),
    tui: limit(runnerStall.slowest.tui),
  })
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
        // A fixed sleep (`await wait(8_500)`) or a fixed timer that ends the row's work (`setTimeout(dispose, 9_000)`).
        fixed: body.match(/awaitwait\(\d[\d_]*\)|setTimeout\(dispose,/g) ?? [],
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
