import { dlopen } from "bun:ffi"
import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ProcessTree } from "@orbit/util/process-tree"
import { ProgramLookup } from "@orbit/util/program-lookup"
import { UTIL_STALL_LIMIT } from "../../core/test/fixture/runner-stall.js"

test.each([
  { pid: 0, exitCode: 0, signalCode: null },
  { pid: 0, exitCode: null, signalCode: "SIGTERM" },
  { pid: undefined, exitCode: null, signalCode: null },
])("does not signal a child with %p", async (child) => {
  const unexpected = () => {
    throw new Error("unexpected stop")
  }
  expect(await ProcessTree.stopWindows({ ...child, kill: unexpected }, unexpected)).toEqual({ status: "exited" })
})

test("stops only the child when OpenProcess fails", async () => {
  // Windows refuses OpenProcess for PID zero.
  const calls: string[] = []
  const stop = await ProcessTree.stopWindows(
    { pid: 0, exitCode: null, kill: () => calls.push("kill") },
    async () => calls.push("taskkill"),
  )
  expect(calls).toEqual(["kill"])
  expect(stop).toEqual({ status: "killed" })
})

test.skipIf(process.platform !== "win32")(
  "a spawned child's process ID stays its own until taskkill has run, even when the child ends first",
  async () => {
    const child = spawn(
      path.join(ProgramLookup.systemFolder(), "cmd.exe"),
      ["/d", "/c", "ping -n 2 127.0.0.1 >nul"],
      { stdio: "ignore", windowsHide: true, env: ProgramLookup.environment(undefined) },
    )
    const result = { pinned: false }
    const stop = await ProcessTree.stopWindows(child, async (pid) => {
      await once(child, "exit")
      await Bun.sleep(500)
      const kernel32 = dlopen(path.join(ProgramLookup.systemFolder(), "kernel32.dll"), {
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
    expect(result.pinned).toBe(true)
    expect(stop).toEqual({ status: "stopped" })
  },
  UTIL_STALL_LIMIT,
)

test.skipIf(process.platform !== "win32")(
  "finishSync ends the pending taskkill and stops the command before exit",
  async () => {
    const kernel32 = dlopen(path.join(ProgramLookup.systemFolder(), "kernel32.dll"), {
      OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
      WaitForSingleObject: { args: ["ptr", "u32"], returns: "u32" },
      CloseHandle: { args: ["ptr"], returns: "i32" },
    })
    const child = spawn(path.join(ProgramLookup.systemFolder(), "cmd.exe"), ["/d", "/c", "ping -n 30 127.0.0.1 >nul"], {
      stdio: "ignore",
      windowsHide: true,
      env: ProgramLookup.environment(undefined),
    })
    const exited = once(child, "exit", { signal: AbortSignal.timeout(5_000) })
    const stop = ProcessTree.stopWindows(child)
    try {
      if (child.pid === undefined) throw new Error("Could not start cmd.exe")
      const taskkill = ProcessTree.pendingTaskkill(child.pid)
      if (!taskkill?.pid) throw new Error("No asynchronous taskkill started")
      const SYNCHRONIZE = 0x00100000
      const handle = kernel32.symbols.OpenProcess(SYNCHRONIZE, 0, taskkill.pid)
      if (!handle) throw new Error("Could not open taskkill.exe")
      // taskkill /T reports a failure when a process of its snapshot ends before it can end it, which a pending
      // taskkill cut short can cause; the exit hook ignores that, so the row pins what follows instead.
      try {
        ProcessTree.finishSync(child.pid)
      } catch {}
      const wait = kernel32.symbols.WaitForSingleObject(handle, 0)
      kernel32.symbols.CloseHandle(handle)
      expect({ killed: taskkill.killed, wait }).toEqual({ killed: true, wait: 0 })
      await exited
    } finally {
      kernel32.close()
      if (child.exitCode === null) child.kill()
      await stop
    }
  },
  UTIL_STALL_LIMIT,
)

test.skipIf(process.platform !== "win32")(
  "a synchronous tree stop fails within its timeout and scheduling margin",
  async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1_000)"], {
      stdio: "ignore",
      windowsHide: true,
      env: ProgramLookup.environment(undefined),
    })
    const exited = once(child, "exit")
    try {
      const timeout = 1_000
      const start = performance.now()
      const result = await ProcessTree.stopWindows(child, () =>
        ProcessTree.runSync(path.join(ProgramLookup.systemFolder(), "ping.exe"), ["-n", "30", "127.0.0.1"], timeout),
      )
      const elapsed = performance.now() - start
      expect(result.status).toBe("failed")
      expect(elapsed).toBeGreaterThanOrEqual(timeout)
      expect(elapsed).toBeLessThan(timeout + 4_000)
    } finally {
      child.kill()
      await exited
    }
  },
  UTIL_STALL_LIMIT,
)

test.skipIf(process.platform !== "win32")(
  "releases the process handle after both successful and failed launches",
  async () => {
    const kernel32 = dlopen(path.join(ProgramLookup.systemFolder(), "kernel32.dll"), {
      GetCurrentProcess: { args: [], returns: "ptr" },
      GetProcessHandleCount: { args: ["ptr", "ptr"], returns: "i32" },
    })
    const count = () => {
      const value = new Uint32Array(1)
      if (!kernel32.symbols.GetProcessHandleCount(kernel32.symbols.GetCurrentProcess(), value))
        throw new Error("GetProcessHandleCount failed")
      return value[0]
    }
    const child = spawn(path.join(ProgramLookup.systemFolder(), "cmd.exe"), ["/d", "/c", "ping -n 30 127.0.0.1 >nul"], {
      stdio: "ignore",
      windowsHide: true,
      env: ProgramLookup.environment(undefined),
    })
    try {
      // Each call that does not close its handle leaves one more open, so a leak adds 100 per row; the runtime's own
      // handles move by a few at most.
      const deltas: number[] = []
      for (const row of [
        { launch: () => Promise.resolve(), status: "stopped" },
        { launch: () => Promise.reject(new Error("launch failed")), status: "failed" },
      ] as const) {
        const before = count()
        for (let i = 0; i < 100; i++) {
          expect((await ProcessTree.stopWindows(child, row.launch)).status).toBe(row.status)
        }
        deltas.push(count() - before)
      }
      expect(deltas.map((delta) => delta < 10)).toEqual([true, true])
    } finally {
      kernel32.close()
      if ((await ProcessTree.stopWindows(child)).status === "failed") child.kill()
    }
  },
  UTIL_STALL_LIMIT,
)

// Under Node there is no FFI to hold the process ID, so the stop runs taskkill /T at once after the exit check: the tree
// still ends, its grandchildren with it. The grandchild listens on a port, which the system closes with the process; its
// process ID could belong to another process by then.
test.skipIf(process.platform !== "win32")(
  "under the Node build, a stopped tree ends with its grandchildren",
  async () => {
    const node = Bun.which("node")
    expect(node).toBeTruthy()
    const dir = await mkdtemp(path.join(os.tmpdir(), "process-tree-node-"))
    try {
      const hold = path.join(dir, "hold.cjs")
      await Bun.write(
        hold,
        [
          'const fs = require("node:fs")',
          'const server = require("node:net").createServer().listen(0, "127.0.0.1", () => {',
          '  fs.writeFileSync(process.argv[2], String(server.address().port))',
          '  setInterval(() => { if (!fs.existsSync(process.argv[2])) process.exit(0) }, 250)',
          '})',
        ].join("\n"),
      )
      const entry = path.join(dir, "entry.ts")
      await Bun.write(
        entry,
        [
          'import { spawn } from "node:child_process"',
          'import { connect } from "node:net"',
          'import { readFileSync } from "node:fs"',
          `import { ProcessTree } from ${JSON.stringify(path.join(import.meta.dir, "../src/process-tree.ts").replaceAll("\\", "/"))}`,
          'import { ProgramLookup } from ' + JSON.stringify(path.join(import.meta.dir, "../src/program-lookup.ts").replaceAll("\\", "/")),
          "const [hold, portFile] = process.argv.slice(2)",
          "const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))",
          "const up = (port: number) => new Promise<boolean>((resolve) => {",
          '  const socket = connect(port, "127.0.0.1", () => (socket.end(), resolve(true)))',
          '  socket.on("error", () => resolve(false))',
          "})",
          "const child = spawn(",
          '  ProgramLookup.systemFolder() + "\\\\cmd.exe",',
          '  ["/d", "/s", "/c", `""${process.execPath}" "${hold}" "${portFile}""`],',
          '  { stdio: "ignore", windowsHide: true, windowsVerbatimArguments: true, env: ProgramLookup.environment(undefined) },',
          ")",
          "const deadline = Date.now() + Number(process.argv[4])",
          "const port = async () => Number(await Promise.resolve().then(() => readFileSync(portFile, \"utf8\")).catch(() => \"0\"))",
          "while ((await port()) === 0 && Date.now() < deadline) await sleep(50)",
          "const listening = await port()",
          "const result = await ProcessTree.stopWindows(child)",
          'if (result.status === "failed") console.error(result.error)',
          'while (result.status === "stopped" && (await up(listening)) && Date.now() < deadline) await sleep(50)',
          "console.log(JSON.stringify({ status: result.status, listening: listening > 0, ended: !(await up(listening)) }))",
          "process.exit(0)",
        ].join("\n"),
      )
      const built = await Bun.build({ entrypoints: [entry], target: "node", outdir: path.join(dir, "out") })
      expect(built.success).toBe(true)
      const bundle = await built.outputs[0].text()
      // The Node build takes the runtime file without FFI.
      expect(bundle).not.toContain("dlopen")
      const run = Bun.spawn([node!, built.outputs[0].path, hold, path.join(dir, "port.txt"), String(UTIL_STALL_LIMIT - 10_000)], {
        stdout: "pipe",
        stderr: "pipe",
      })
      const [stdout, stderr] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited])
      expect({ stderr, result: JSON.parse(stdout.trim().split("\n").at(-1) ?? "null") }).toEqual({
        stderr: "",
        result: { status: "stopped", listening: true, ended: true },
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
  UTIL_STALL_LIMIT,
)
