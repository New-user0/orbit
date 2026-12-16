import { dlopen } from "bun:ffi"
import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { once } from "node:events"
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

test("stops only the child when it cannot hold the process ID", async () => {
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
      path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"),
      ["/d", "/c", "ping -n 2 127.0.0.1 >nul"],
      { stdio: "ignore", windowsHide: true, env: ProgramLookup.environment(undefined) },
    )
    const result = { pinned: false }
    const stop = await ProcessTree.stopWindows(child, async (pid) => {
      await once(child, "exit")
      await Bun.sleep(500)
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
    expect(result.pinned).toBe(true)
    expect(stop).toEqual({ status: "stopped" })
  },
  UTIL_STALL_LIMIT,
)
