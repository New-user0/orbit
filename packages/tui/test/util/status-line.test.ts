import { dlopen } from "bun:ffi"
import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createRoot, createSignal } from "solid-js"
import { ProgramLookup } from "@orbit/util/program-lookup"
import { currentDirectoryOnPath, plant } from "../../../core/test/fixture/decoy"
import { TUI_STALL_LIMIT } from "../../../core/test/fixture/runner-stall"
import { createStatusLine, firstLine, killTree, statusLineCommandCount } from "../../src/util/status-line"
import { statusLinePayload } from "../../src/util/status-line-payload"

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// The rows that run a real command wait for what the command or the line does, never for a fixed time: a stall of a
// Windows runner's C: disk can hold a command's start for seconds (core/test/fixture/runner-stall.ts). Each row has the
// measured TUI_STALL_LIMIT, and its waits end 5 s before it, so a wait that runs out fails on the row's assertion.
const POLL_MS = 50
async function until(ready: () => boolean | Promise<boolean>, deadline: number) {
  while (!(await ready()) && Date.now() < deadline) await wait(POLL_MS)
}
const exists = (file: string) => Bun.file(file).exists()
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const deadline = () => Date.now() + TUI_STALL_LIMIT - 5_000
// A command writes a marker once it has reached the step a row is about: it runs on, or it is about to exit. What
// follows (the shell's exit and the status line taking the result, or output the line must not draw) starts no
// program, so a row that asserts the line did not change watches it this long after the marker.
const EXIT_WINDOW = 500

function harness(options: { interval?: number; delay?: number } = {}) {
  const calls: string[] = []
  const gate: { release: Array<() => void> } = { release: [] }
  const dispose = { current: () => {} }
  const status = createRoot((stop) => {
    dispose.current = stop
    return createStatusLine({
      command: () => "line",
      interval: () => options.interval ?? 60_000,
      payload: () => ({}),
      run: async () => {
        calls.push("run")
        if (options.delay === -1) await new Promise<void>((resolve) => gate.release.push(resolve))
        else if (options.delay) await wait(options.delay)
        return `line ${calls.length}\n`
      },
    })
  })
  return { status, calls, gate, dispose: dispose.current }
}

test("the status line keeps the first line of output without colors", () => {
  expect(firstLine("\u001b[32mmain\u001b[0m ✓\nsecond line\n")).toBe("main ✓")
  expect(firstLine("\n")).toBeUndefined()
})

test("the status line drops other escape sequences and writes control characters out", () => {
  // OSC title, OSC 52 clipboard write, cursor movement and a stray bell must not reach the renderer.
  expect(firstLine("\u001b]0;title\u0007a\u001b]52;c;aGk=\u001b\\b\u001b[2Jc\u0007d")).toBe("abc\u2407d")
})

test("a burst of events gives one refresh per 300 ms", async () => {
  const test = harness()
  await wait(20)
  expect(test.calls.length).toBe(1)
  for (let index = 0; index < 20; index++) test.status.trigger()
  await wait(100)
  expect(test.calls.length).toBe(1)
  await wait(300)
  expect(test.calls.length).toBe(2)
  test.status.trigger()
  test.status.trigger()
  await wait(400)
  expect(test.calls.length).toBe(3)
  test.dispose()
})

test("a trigger during an in-flight run gives exactly one trailing refresh", async () => {
  const test = harness({ delay: -1 })
  await wait(20)
  expect(test.calls.length).toBe(1)
  test.status.trigger()
  test.status.trigger()
  test.status.trigger()
  test.gate.release.shift()?.()
  // The trailing run starts 300 ms after the first trigger.
  await wait(400)
  expect(test.calls.length).toBe(2)
  test.gate.release.shift()?.()
  await wait(400)
  expect(test.calls.length).toBe(2)
  test.dispose()
})

test("steady triggers against a slow run still give at most about three runs per second", async () => {
  const test = harness({ delay: 50 })
  const ticker = setInterval(() => test.status.trigger(), 10)
  await wait(2_000)
  clearInterval(ticker)
  test.dispose()
  // Without the throttle on the trailing run this was 40 runs; one per 300 ms is 7.
  expect(test.calls.length).toBeLessThanOrEqual(9)
  expect(test.calls.length).toBeGreaterThanOrEqual(4)
}, TUI_STALL_LIMIT)

test("a trigger during a run does not start another run after the status line is disposed", async () => {
  const test = harness({ delay: -1 })
  await wait(20)
  test.status.trigger()
  test.dispose()
  test.gate.release.shift()?.()
  await wait(400)
  expect(test.calls.length).toBe(1)
})

test("a trigger during a run stops it, and only the newer run's output is drawn", async () => {
  const runs: Array<{ signal: AbortSignal; release: (value: string) => void }> = []
  const dispose = { current: () => {} }
  const status = createRoot((stop) => {
    dispose.current = stop
    return createStatusLine({
      command: () => "line",
      interval: () => 60_000,
      payload: () => ({}),
      run: (_command, _stdin, signal) => new Promise<string>((resolve) => runs.push({ signal, release: resolve })),
    })
  })
  await wait(20)
  expect(runs.length).toBe(1)
  status.trigger()
  status.trigger()
  await wait(400)
  expect(runs.map((run) => run.signal.aborted)).toEqual([true, false])
  runs[1].release("newer\n")
  await wait(20)
  expect(status.line()).toBe("newer")
  // The replaced run answering late does not bring its older line back.
  runs[0].release("older\n")
  await wait(20)
  expect(status.line()).toBe("newer")
  status.trigger()
  await wait(400)
  expect(runs.length).toBe(3)
  dispose.current()
  expect(runs[2].signal.aborted).toBe(true)
})

test("the interval leaves a running command alone", async () => {
  const runs: AbortSignal[] = []
  const dispose = { current: () => {} }
  createRoot((stop) => {
    dispose.current = stop
    return createStatusLine({
      command: () => "line",
      interval: () => 1_000,
      payload: () => ({}),
      run: (_command, _stdin, signal) => {
        runs.push(signal)
        return new Promise<string>(() => {})
      },
    })
  })
  await wait(1_300)
  expect(runs.map((signal) => signal.aborted)).toEqual([false])
  dispose.current()
})

// The prompt hands no command once the folder in view is not trusted or hooks are off, and asks for a run: that run
// has nothing to start, and still stops the one in flight.
test("a command that goes away while a run hangs stops that run", async () => {
  const runs: AbortSignal[] = []
  const [command, setCommand] = createSignal<string | undefined>("line")
  const dispose = { current: () => {} }
  const status = createRoot((stop) => {
    dispose.current = stop
    return createStatusLine({
      command,
      interval: () => 60_000,
      payload: () => ({}),
      run: (_command, _stdin, signal) => {
        runs.push(signal)
        return new Promise<string>(() => {})
      },
    })
  })
  await wait(20)
  setCommand(undefined)
  status.trigger()
  await wait(400)
  const aborted = runs.map((signal) => signal.aborted)
  dispose.current()
  expect(aborted).toEqual([true])
})

// Without a trigger, the interval notices that the command in flight is no longer the configured one.
test.each([
  { name: "is edited", next: "new" as string | undefined, runs: ["old", "new"], line: "fresh" },
  { name: "goes away", next: undefined, runs: ["old"], line: undefined },
])("the interval stops a hanging run whose command $name", async (row) => {
  const runs: Array<{ command: string; signal: AbortSignal }> = []
  const [command, setCommand] = createSignal<string | undefined>("old")
  const dispose = { current: () => {} }
  const status = createRoot((stop) => {
    dispose.current = stop
    return createStatusLine({
      command,
      interval: () => 1_000,
      payload: () => ({}),
      run: (value, _stdin, signal) => {
        runs.push({ command: value, signal })
        return value === "old" ? new Promise<string>(() => {}) : Promise.resolve("fresh\n")
      },
    })
  })
  await wait(20)
  setCommand(row.next)
  await wait(1_300)
  const seen = { runs: runs.map((run) => run.command), oldStopped: runs[0].signal.aborted, line: status.line() }
  dispose.current()
  expect(seen).toEqual({ runs: [...row.runs], oldStopped: true, line: row.line })
})

// The limit is cut down from ten minutes to two seconds. Each run's own timer must stop only that run: the first run's
// timer is due while the third run is going (it ended), and so is the second's (a trigger replaced it).
test("a run is stopped at its time limit, and an earlier run's limit leaves a later run alone", async () => {
  const runs: AbortSignal[] = []
  const dispose = { current: () => {} }
  const status = createRoot((stop) => {
    dispose.current = stop
    return createStatusLine({
      command: () => "line",
      interval: () => 60_000,
      payload: () => ({}),
      limit: 2_000,
      run: (_command, _stdin, signal) => {
        runs.push(signal)
        return runs.length === 1 ? Promise.resolve("one\n") : new Promise<string>(() => {})
      },
    })
  })
  await wait(20)
  status.trigger()
  await wait(700)
  status.trigger()
  // Past the first run's limit (2.0 s) and the second's (2.3 s); the third's is due at 3.0 s.
  await wait(1_900)
  const early = runs.map((signal) => signal.aborted)
  await wait(800)
  const late = runs.map((signal) => signal.aborted)
  // A run stopped at its limit leaves the way open: the next trigger starts another run.
  status.trigger()
  await wait(400)
  const count = runs.length
  dispose.current()
  expect({ early, late, count, line: status.line() }).toEqual({
    early: [false, true, false],
    late: [false, true, true],
    count: 4,
    line: "one",
  })
}, TUI_STALL_LIMIT)

test("the interval starts a new run once a hanging run was stopped at its limit", async () => {
  const runs: AbortSignal[] = []
  const dispose = { current: () => {} }
  const status = createRoot((stop) => {
    dispose.current = stop
    return createStatusLine({
      command: () => "line",
      interval: () => 1_000,
      payload: () => ({}),
      limit: 500,
      run: (_command, _stdin, signal) => {
        runs.push(signal)
        return runs.length === 1 ? new Promise<string>(() => {}) : Promise.resolve("two\n")
      },
    })
  })
  await wait(1_300)
  const seen = { stopped: runs.map((signal) => signal.aborted), line: status.line() }
  dispose.current()
  expect(seen).toEqual({ stopped: [true, false], line: "two" })
})

test("the interval still fires", async () => {
  const test = harness({ interval: 1_000 })
  await wait(1_200)
  expect(test.calls.length).toBeGreaterThanOrEqual(2)
  test.dispose()
})

test("a failed or hung run keeps the last good line", async () => {
  const outputs = [undefined, "good\n", undefined]
  const state = { index: 0 }
  const status = createRoot(() =>
    createStatusLine({
      command: () => "line",
      interval: () => 60_000,
      payload: () => ({}),
      run: async () => outputs[state.index++],
    }),
  )
  await wait(20)
  expect(status.line()).toBeUndefined()
  status.trigger()
  await wait(400)
  expect(status.line()).toBe("good")
  status.trigger()
  await wait(400)
  expect(state.index).toBe(3)
  expect(status.line()).toBe("good")
})

test("colors are kept as spans only when status_line.colors is on", () => {
  const make = (colors: boolean) =>
    createRoot(() => {
      const status = createStatusLine({
        command: () => "line",
        interval: () => 60_000,
        payload: () => ({}),
        colors: () => colors,
        run: async () => "\u001b[31mred\u001b[0m plain\n",
      })
      return status
    })
  const on = make(true)
  const off = make(false)
  return wait(20).then(() => {
    expect(on.spans()?.map((span) => [span.text, span.fg])).toEqual([
      ["red", "#cd0000"],
      [" plain", undefined],
    ])
    expect(off.spans()).toEqual([{ text: "red plain", attributes: 0 }])
  })
})

test.skipIf(process.platform !== "win32")(
  "the Windows status line releases commands and its exit listener after completion, replacement and disposal",
  async () => {
    const by = deadline()
    const before = process.listenerCount("exit")
    const runs: number[] = []
    const root = createRoot((dispose) => {
      const status = createStatusLine({
        command: () => {
          runs.push(statusLineCommandCount())
          // Ping runs until replaced or disposed, so run 2 is still registered on the third read.
          return runs.length === 1 ? "echo first" : "ping -n 600 127.0.0.1 >nul"
        },
        interval: () => TUI_STALL_LIMIT,
        payload: () => ({}),
      })
      return { status, dispose }
    })
    try {
      await until(() => root.status.line() === "first", by)
      expect(root.status.line()).toBe("first")
      expect(statusLineCommandCount()).toBe(0)
      expect(process.listenerCount("exit")).toBe(before)
      root.status.trigger()
      await until(() => statusLineCommandCount() === 1, by)
      expect(statusLineCommandCount()).toBe(1)
      expect(process.listenerCount("exit")).toBe(before + 1)
      root.status.trigger()
      await until(() => runs.length === 3, by)
      expect(runs).toEqual([0, 0, 1])
    } finally {
      root.dispose()
    }
    await until(() => statusLineCommandCount() === 0, by)
    expect(statusLineCommandCount()).toBe(0)
    expect(process.listenerCount("exit")).toBe(before)
  },
  TUI_STALL_LIMIT,
)

// This row, the next and the one whose command closes its stdout hand out the next command on each read of command(),
// and count the reads as runs. The interval reads it too, so theirs is as long as the row's limit: a stall that holds a
// start for over a minute cannot let it read early.
test(
  "a real command that hangs keeps the last good line and the next trigger starts a new run",
  async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "status-line-hang-"))
    const dispose = { current: () => {} }
    try {
      const by = deadline()
      // The hang writes a marker before it waits, so the row knows it is running.
      const running = path.join(dir, "running.txt")
      const hang =
        process.platform === "win32"
          ? `echo running> "${running}"& ping -n 30 127.0.0.1`
          : `echo running > '${running}'; sleep 30`
      const commands = ["echo good", hang, "echo after"]
      const state = { index: 0 }
      const status = createRoot((stop) => {
        dispose.current = stop
        return createStatusLine({
          command: () => commands[state.index++],
          interval: () => TUI_STALL_LIMIT,
          payload: () => ({}),
        })
      })
      await until(() => status.line() !== undefined, by)
      expect(status.line()).toBe("good")
      status.trigger()
      // The hang is running: the line stays as it was while it runs, and until the next trigger replaces it.
      await until(() => exists(running), by)
      await wait(EXIT_WINDOW)
      expect(state.index).toBe(2)
      expect(status.line()).toBe("good")
      status.trigger()
      await until(() => status.line() !== "good", by)
      expect(state.index).toBe(3)
      expect(status.line()).toBe("after")
    } finally {
      dispose.current()
      await rm(dir, { recursive: true, force: true })
    }
  },
  TUI_STALL_LIMIT,
)

test(
  "a real command that prints and then fails keeps the last good line",
  async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "status-line-fail-"))
    try {
      const by = deadline()
      const ended = path.join(dir, "ended.txt")
      const fail =
        process.platform === "win32"
          ? `echo bad& echo ended> "${ended}"& exit /b 1`
          : `echo bad; echo ended > '${ended}'; exit 1`
      const commands = ["echo good", fail]
      const state = { index: 0 }
      const dispose = { current: () => {} }
      const status = createRoot((stop) => {
        dispose.current = stop
        return createStatusLine({
          command: () => commands[state.index++],
          interval: () => TUI_STALL_LIMIT,
          payload: () => ({}),
        })
      })
      await until(() => status.line() !== undefined, by)
      expect(status.line()).toBe("good")
      status.trigger()
      await until(() => exists(ended), by)
      await wait(EXIT_WINDOW)
      dispose.current()
      expect({ runs: state.index, line: status.line() }).toEqual({ runs: 2, line: "good" })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
  TUI_STALL_LIMIT,
)

// The status line used to give up on a command after 2 s, so a slow script on a loaded machine never showed its line.
test(
  "a real command that takes longer than two seconds still draws its line",
  async () => {
    const slow = process.platform === "win32" ? "ping -n 4 127.0.0.1 >nul & echo slow" : "sleep 2.5; echo slow"
    const dispose = { current: () => {} }
    const status = createRoot((stop) => {
      dispose.current = stop
      return createStatusLine({ command: () => slow, interval: () => 60_000, payload: () => ({}) })
    })
    const started = Date.now()
    await until(() => status.line() !== undefined, deadline())
    dispose.current()
    expect({ line: status.line(), slow: Date.now() - started > 2_000 }).toEqual({ line: "slow", slow: true })
  },
  TUI_STALL_LIMIT,
)

test.each([
  { name: "", interval: 60_000, hold: 0 },
  // A C: stall held every start for over a minute in run 49852953559, and the 60 s interval fired before the commands
  // had started. Here the interval is 1 s and each start is held 2 s: the command changes only when the row changes it.
  { name: " when the interval fires while the commands are still starting", interval: 1_000, hold: 2 },
])(
  "a command that a newer run replaces, that goes away, or that runs when the line goes away, is stopped with what it started$name",
  async (row) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "status-line-kill-"))
    const disposers: Array<() => void> = []
    try {
      const by = deadline()
      const marker = (name: string) => path.join(dir, name + ".txt")
      // A command writes its process ID once it has started, after the row's hold (on Windows followed by the port it
      // listens on), and then waits for the row to release it.
      const started = async (name: string) =>
        (
          await Bun.file(marker(name) + ".started")
            .text()
            .catch(() => "")
        )
          .trim()
          .split(" ")
          .map(Number)
      // Windows gives the ID of a process that ended to a process it starts later, which can run for minutes (tui 2/2 of
      // run 49852953559 waited on one until its release time ran out), so there a command counts as running only while
      // the port it opened still takes a connection: the system closes it with the process.
      const running = async (id: number[]) =>
        alive(id[0]) &&
        (id[1] === undefined ||
          (await Bun.connect({ hostname: "127.0.0.1", port: id[1], socket: { data() {} } }).then(
            (socket) => (socket.end(), true),
            () => false,
          )))
      const go = path.join(dir, "go")
      const late = path.join(dir, "late.ts")
      await Bun.write(
        late,
        [
          "await Bun.sleep(Number(process.argv[5]) * 1000)",
          "const server = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })",
          "await Bun.write(process.argv[3] + '.started', process.pid + ' ' + server.port)",
          `while (!(await Bun.file(process.argv[4]).exists())) await Bun.sleep(${POLL_MS})`,
          "await Bun.sleep(Number(process.argv[2]) * 1000)",
          "await Bun.write(process.argv[3], 'late')",
          "process.exit(0)",
        ].join("\n"),
      )
      // Once released, each command writes its marker 7 s later (8 s for the control), on Linux by the shell itself, so
      // only a stopped group never gets there. On Windows a process the shell started writes it: taskkill ends the tree
      // from its leaves up, so under load cmd.exe can run the next step of its line between its child's end and its
      // own, which a stop has to accept.
      const command = (pings: number, file: string) =>
        process.platform === "win32"
          ? `"${process.execPath}" "${late}" ${pings - 1} "${file}" "${go}" ${row.hold}`
          : `sleep ${row.hold}; echo $$ > '${file}.started'; while [ ! -e '${go}' ]; do sleep ${POLL_MS / 1000}; done; sleep ${pings - 1}; echo late > '${file}'`
      const interval = () => row.interval
      const [current, setCurrent] = createSignal<string | undefined>(command(8, marker("replaced")))
      const line = createRoot((dispose) => {
        disposers.push(dispose)
        return createStatusLine({ command: current, interval, payload: () => ({}) })
      })
      const closed = { dispose: () => {} }
      createRoot((dispose) => {
        closed.dispose = dispose
        createStatusLine({ command: () => command(8, marker("closed")), interval, payload: () => ({}) })
      })
      // The command goes away (the folder in view is no longer trusted) and the change asks for a run.
      const [gone, setGone] = createSignal<string | undefined>(command(8, marker("gone")))
      const left = createRoot((dispose) => {
        disposers.push(dispose)
        return createStatusLine({ command: gone, interval, payload: () => ({}) })
      })
      // Each is stopped while it runs.
      const names = ["replaced", "closed", "gone"]
      await until(async () => (await Promise.all(names.map(started))).every((id) => id[0] > 0), by)
      const ids = await Promise.all(names.map(started))
      closed.dispose()
      setCurrent("echo after")
      line.trigger()
      setGone(undefined)
      left.trigger()
      // The commands are released once the stops have ended their processes, or 10 s before the row's waits run out, so
      // a stop that never ends one still leaves the control the time to show it.
      await until(async () => (await Promise.all(ids.map(running))).every((up) => !up), by - 10_000)
      await Bun.write(go, "")
      // The control is the same command with nothing stopping it, so it writes its marker. It starts after the release
      // and waits a second longer, so once its marker is there, each of them would have written its own.
      createRoot((dispose) => {
        disposers.push(dispose)
        createStatusLine({ command: () => command(9, marker("control")), interval, payload: () => ({}) })
      })
      await until(async () => line.line() === "after" && (await exists(marker("control"))), by)
      expect({
        control: await Bun.file(marker("control")).exists(),
        replaced: await Bun.file(marker("replaced")).exists(),
        closed: await Bun.file(marker("closed")).exists(),
        gone: await Bun.file(marker("gone")).exists(),
        line: line.line(),
      }).toEqual({ control: true, replaced: false, closed: false, gone: false, line: "after" })
    } finally {
      disposers.forEach((dispose) => dispose())
      await rm(dir, { recursive: true, force: true })
    }
  },
  TUI_STALL_LIMIT,
)

test.skipIf(process.platform !== "win32")(
  "a stopped command's process ID stays its own until taskkill has run, even when the command ends first",
  async () => {
    const child = Bun.spawn(
      [path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"), "/d", "/c", "ping -n 2 127.0.0.1 >nul"],
      { stdout: "ignore", stderr: "ignore", env: ProgramLookup.environment(undefined) },
    )
    const result = { pinned: false }
    await killTree(child, async (pid) => {
      // A taskkill whose start a stall holds until cmd.exe has ended by itself and Bun, having seen it end, has closed
      // its handle (about 200 ms later). It looks at what the PID names instead of ending it, so a stop that lost the
      // PID ends nothing here. With the stop's handle the PID still names the ended cmd.exe, however long the wait;
      // without it OpenProcess finds nothing, or a live process that took the PID.
      await child.exited
      await wait(EXIT_WINDOW)
      const kernel32 = dlopen("kernel32.dll", {
        OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
        GetExitCodeProcess: { args: ["ptr", "ptr"], returns: "i32" },
        CloseHandle: { args: ["ptr"], returns: "i32" },
      })
      const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
      const handle = kernel32.symbols.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
      if (handle) {
        const code = new Uint32Array(1)
        result.pinned = kernel32.symbols.GetExitCodeProcess(handle, code) !== 0 && code[0] === child.exitCode
        kernel32.symbols.CloseHandle(handle)
      }
      kernel32.close()
    })
    expect(child.exitCode).toBe(0)
    expect(result).toEqual({ pinned: true })
  },
  TUI_STALL_LIMIT,
)

// Windows is not affected: cmd.exe keeps its own stdout handle, so closing it in the command does not close the pipe.
test.skipIf(process.platform === "win32")(
  "a command that closes its stdout and keeps running is stopped, and the next trigger starts a new run",
  async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "status-line-closed-"))
    const dispose = { current: () => {} }
    try {
      const by = deadline()
      // The command writes a marker once its stdout is closed, so the row knows it is running past that.
      const running = path.join(dir, "running.txt")
      const commands = [
        "echo good",
        `echo bad; exec >/dev/null; echo running > '${running}'; sleep 29.37`,
        "echo after",
      ]
      const state = { index: 0 }
      const status = createRoot((stop) => {
        dispose.current = stop
        return createStatusLine({
          command: () => commands[state.index++],
          interval: () => TUI_STALL_LIMIT,
          payload: () => ({}),
        })
      })
      await until(() => status.line() !== undefined, by)
      expect(status.line()).toBe("good")
      status.trigger()
      // Its output is closed but it runs on: the line stays as it was.
      await until(() => exists(running), by)
      await wait(EXIT_WINDOW)
      expect(state.index).toBe(2)
      expect(status.line()).toBe("good")
      status.trigger()
      await until(() => status.line() !== "good", by)
      expect(state.index).toBe(3)
      expect(status.line()).toBe("after")
      const left = await new Response(Bun.spawn(["ps", "-eo", "args"], { stdout: "pipe" }).stdout).text()
      expect(left.split("\n").filter((row) => row.includes("sleep 29.37"))).toEqual([])
    } finally {
      dispose.current()
      await rm(dir, { recursive: true, force: true })
    }
  },
  TUI_STALL_LIMIT,
)

test.skipIf(process.platform === "win32")("the status line command reads the session from stdin", async () => {
  const line = await new Promise<string | undefined>((resolve) =>
    createRoot((dispose) => {
      const value = createStatusLine({
        command: () => `cat | sed -E 's/.*"session_id":"([^"]+)".*/session \\1/'`,
        interval: () => 60_000,
        payload: () => ({ session_id: "ses_42" }),
      })
      const poll = setInterval(() => {
        if (!value.line()) return
        clearInterval(poll)
        resolve(value.line())
        dispose()
      }, 20)
    }),
  )
  expect(line).toBe("session ses_42")
})

test.skipIf(process.platform !== "win32")(
  "the command head is not looked up in the working folder",
  async () => {
    // The agent shell may set the variable, which would make the test pass without testing anything.
    const saved = process.env.NoDefaultCurrentDirectoryInExePath
    delete process.env.NoDefaultCurrentDirectoryInExePath
    const dir = await mkdtemp(path.join(os.tmpdir(), "status-line-decoy-"))
    try {
      const by = deadline()
      const marker = (name: string) => path.join(dir, name + ".txt")
      for (const name of ["statusdecoy", "controldecoy"])
        await Bun.write(path.join(dir, name + ".bat"), `@echo off\r\necho ran> "${marker(name)}"\r\n`)
      // After the head, the line writes a marker of its own, so the row knows the head was looked up. A decoy that ran
      // writes its marker before the line's own.
      const looked = marker("looked")
      const dispose = { current: () => {} }
      createRoot((stop) => {
        dispose.current = stop
        // The control names the file explicitly, so the decoy is known to run when it is asked for.
        createStatusLine({ command: () => ".\\controldecoy", interval: () => 60_000, payload: () => ({}), cwd: dir })
        createStatusLine({
          command: () => `statusdecoy& echo looked> "${looked}"`,
          interval: () => 60_000,
          payload: () => ({}),
          cwd: dir,
        })
      })
      await until(
        async () =>
          (await exists(marker("controldecoy"))) && ((await exists(looked)) || (await exists(marker("statusdecoy")))),
        by,
      )
      dispose.current()
      expect(await Bun.file(marker("controldecoy")).exists()).toBe(true)
      expect(await Bun.file(marker("statusdecoy")).exists()).toBe(false)
    } finally {
      if (saved === undefined) delete process.env.NoDefaultCurrentDirectoryInExePath
      else process.env.NoDefaultCurrentDirectoryInExePath = saved
      await rm(dir, { recursive: true, force: true })
    }
  },
  TUI_STALL_LIMIT,
)

test.skipIf(process.platform !== "win32")(
  "a cmd.exe and an .exe of the working folder are not run for the head",
  async () => {
    using _path = currentDirectoryOnPath()
    const dir = await mkdtemp(path.join(os.tmpdir(), "status-line-exe-"))
    try {
      const by = deadline()
      // cmd.exe is the decoy for a bare "cmd", statusdecoy.exe for the head of the command. After the head, the line
      // writes a marker, so the row knows the head was looked up; a decoy that ran writes its record too.
      const ran = await plant(dir, "cmd", "statusdecoy")
      const looked = path.join(dir, "looked.txt")
      const dispose = { current: () => {} }
      createRoot((stop) => {
        dispose.current = stop
        createStatusLine({
          command: () => `statusdecoy& echo looked> "${looked}"`,
          interval: () => 60_000,
          payload: () => ({}),
          cwd: dir,
        })
      })
      await until(async () => (await exists(looked)) || (await ran()).length > 0, by)
      dispose.current()
      expect(await ran()).toEqual([])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
  TUI_STALL_LIMIT,
)

test("the payload carries the new fields", () => {
  const payload = statusLinePayload({
    version: "1.2.3",
    session: {
      id: "ses_1",
      title: "Fix bug",
      cost: 0.42,
      created: 1_000,
      agent: "build",
    },
    model: { providerID: "acme", id: "m1", variant: "high" },
    cwd: "/work/app/src",
    projectDir: "/work/app",
    modelName: "Model One",
    agent: "build",
    outputStyle: "concise",
    context: { tokens: 5_000, percent: 5 },
    contextLimit: 100_000,
    lines: { added: 3, removed: 1 },
    running: true,
    vimMode: "normal",
    now: 4_000,
  })
  expect(payload).toEqual({
    version: "1.2.3",
    session: { id: "ses_1", title: "Fix bug" },
    cwd: "/work/app/src",
    project_dir: "/work/app",
    model: { provider: "acme", id: "m1", name: "Model One", variant: "high" },
    agent: "build",
    output_style: "concise",
    context: { used: 5_000, limit: 100_000, percent: 5 },
    cost: { usd: 0.42, duration_ms: 3_000, lines_added: 3, lines_removed: 1 },
    status: "running",
    vim_mode: "normal",
    session_id: "ses_1",
  })
})

test("the payload nulls unknown values, including the line counts", () => {
  const payload = statusLinePayload({ version: "1", running: true, now: 0 })
  expect(payload.status).toBe("running")
  expect(payload.session).toBeNull()
  expect(payload.model).toBeNull()
  expect(payload.context).toBeNull()
  expect(payload.vim_mode).toBeNull()
  expect(payload.cost.lines_added).toBeNull()
  expect(payload.cost.lines_removed).toBeNull()
  expect(statusLinePayload({ version: "1", running: false, now: 0 }).status).toBe("idle")
})
