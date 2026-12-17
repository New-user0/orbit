import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createRoot } from "solid-js"
import { createStatusLine, outputLines } from "../../src/util/status-line"
import { TUI_STALL_LIMIT } from "../../../core/test/fixture/runner-stall"

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test.each([
  { name: "every non-empty line", output: "one\ntwo\nthree\n", lines: ["one", "two", "three"] },
  { name: "a leading blank line", output: "\n\nfirst\nsecond", lines: ["first", "second"] },
  { name: "blank lines between and CRLF", output: "a\r\n\r\n  b  \r\n", lines: ["a", "b"] },
  { name: "nothing but blanks", output: "\n \n\t\n", lines: [] },
  { name: "colors dropped", output: "\u001b[32mgreen\u001b[0m\nplain", lines: ["green", "plain"] },
  {
    name: "at most ten lines",
    output: Array.from({ length: 30 }, (_, index) => `row${index}`).join("\n"),
    lines: Array.from({ length: 10 }, (_, index) => `row${index}`),
  },
])("outputLines keeps $name", (row) => {
  expect(outputLines(row.output)).toEqual([...row.lines])
})

// The command runs through the real shell. Quotes must reach it as typed: on Windows the usual argument escaping writes a
// double quote as \" and cmd.exe does not read that, so a quoted script path or argument failed to run.
test.skipIf(process.platform !== "win32")("a Windows command with double quotes runs as typed", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "status line quote-"))
  try {
    await Bun.write(path.join(dir, "tool.cmd"), "@echo off\r\necho tool got %~1\r\n")
    const rows = [
      { command: 'echo "a b" c', expected: ['"a b" c'] },
      { command: `"${path.join(dir, "tool.cmd")}" "x y"`, expected: ["tool got x y"] },
      { command: `echo one & echo "two"`, expected: ["one", '"two"'] },
    ]
    for (const row of rows) {
      const status = createRoot((dispose) => {
        setTimeout(dispose, 3_000)
        return createStatusLine({ command: () => row.command, interval: () => 60_000, payload: () => ({}) })
      })
      await wait(1_500)
      expect({ command: row.command, lines: status.lines() }).toEqual({ command: row.command, lines: row.expected })
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, TUI_STALL_LIMIT)

// A command still running when the terminal UI goes away lives on in its own session on POSIX: nothing else stops it.
// The host process leaves either through cleanup or through process.exit; the marker is written only by a command that
// was left running. The control never leaves, so it is known to write its marker.
test.skipIf(process.platform === "win32").each(["cleanup", "process.exit", "control"])(
  "a status line command in flight is stopped when the host leaves through %s",
  async (leave) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "status-line-exit-"))
    try {
      const marker = path.join(dir, "late.txt")
      const host = path.join(dir, "host.ts")
      const source = path.join(import.meta.dir, "../../src/util/status-line").replaceAll("\\", "/")
      // The host lives outside the package, where "solid-js" would resolve to another copy (Bun installs it on the fly):
      // its root would not own the status line, and disposing it would run none of the line's cleanup.
      const solid = Bun.resolveSync("solid-js", path.join(import.meta.dir, "../../src/util")).replaceAll("\\", "/")
      await Bun.write(
        host,
        `import { createRoot } from ${JSON.stringify(solid)}
import { createStatusLine } from ${JSON.stringify(source)}
const stop = createRoot((dispose) => {
  createStatusLine({ command: () => "sleep 1.5; echo late > '${marker}'", interval: () => 60_000, payload: () => ({}) })
  return dispose
})
await new Promise((resolve) => setTimeout(resolve, 400))
const leave = ${JSON.stringify(leave)}
if (leave === "cleanup") stop()
if (leave === "process.exit") process.exit(0)
await new Promise((resolve) => setTimeout(resolve, leave === "control" ? 2_500 : 100))
process.exit(0)
`,
      )
      const child = Bun.spawn([process.execPath, host], { cwd: path.join(import.meta.dir, "../.."), stdout: "ignore" })
      await child.exited
      await wait(2_500)
      expect(await Bun.file(marker).exists()).toBe(leave === "control")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
  TUI_STALL_LIMIT,
)

// On Windows the exit hook stops a command in flight with taskkill. The process ends as soon as the hook returns, and
// with it the handle that keeps the command's process ID its own, so on that path taskkill runs to its end inside the
// hook. The host's own exit listener, added after the status line's, lists the host's child processes (a Toolhelp
// snapshot). A finished taskkill.exe can still be listed while its handle is open. The host then waits for the command's
// grandchild, through a handle it opened while the grandchild ran, to finish ending (TerminateProcess returns first).
test.skipIf(process.platform !== "win32").each(["in flight", "being stopped by cleanup"])(
  "a status line command %s is stopped before the host's exit returns",
  async (state) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "status-line-exit-sync-"))
    try {
      const pidFile = path.join(dir, "pid.txt")
      const result = path.join(dir, "result.txt")
      const hold = path.join(dir, "hold.ts")
      await Bun.write(
        hold,
        `import { existsSync } from "node:fs"
await Bun.write(process.argv[2], String(process.pid))
while (existsSync(process.argv[2])) await Bun.sleep(250)
`,
      )
      const host = path.join(dir, "host.ts")
      const source = path.join(import.meta.dir, "../../src/util/status-line").replaceAll("\\", "/")
      // The host lives outside the package, where "solid-js" would resolve to another copy (Bun installs it on the fly):
      // its root would not own the status line, and disposing it would run none of the line's cleanup.
      const solid = Bun.resolveSync("solid-js", path.join(import.meta.dir, "../../src/util")).replaceAll("\\", "/")
      const util = path.join(import.meta.dir, "../../../util/src/program-lookup").replaceAll("\\", "/")
      await Bun.write(
        host,
        `import { dlopen } from "bun:ffi"
import { writeFileSync } from "node:fs"
import { createRoot } from ${JSON.stringify(solid)}
import { ProgramLookup } from ${JSON.stringify(util)}
import { createStatusLine } from ${JSON.stringify(source)}
const kernel32 = dlopen(ProgramLookup.systemFolder() + "\\\\kernel32.dll", {
  OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
  WaitForSingleObject: { args: ["ptr", "u32"], returns: "u32" },
  CreateToolhelp32Snapshot: { args: ["u32", "u32"], returns: "ptr" },
  Process32FirstW: { args: ["ptr", "ptr"], returns: "i32" },
  Process32NextW: { args: ["ptr", "ptr"], returns: "i32" },
  CloseHandle: { args: ["ptr"], returns: "i32" },
})
// PROCESSENTRY32W on 64-bit Windows: dwSize at 0, th32ProcessID at 8, th32ParentProcessID at 32, szExeFile at 44.
const runningChildren = (name: string) => {
  const snapshot = kernel32.symbols.CreateToolhelp32Snapshot(0x2, 0)
  const entry = new Uint8Array(568)
  const view = new DataView(entry.buffer)
  view.setUint32(0, entry.length, true)
  const SYNCHRONIZE = 0x00100000
  const WAIT_TIMEOUT = 258
  let count = 0
  for (let more = kernel32.symbols.Process32FirstW(snapshot, entry); more; more = kernel32.symbols.Process32NextW(snapshot, entry)) {
    const exe = new TextDecoder("utf-16le").decode(entry.subarray(44, 44 + 520)).split("\\0")[0].toLowerCase()
    if (view.getUint32(32, true) !== process.pid || exe !== name) continue
    const handle = kernel32.symbols.OpenProcess(SYNCHRONIZE, 0, view.getUint32(8, true))
    if (!handle) continue
    if (kernel32.symbols.WaitForSingleObject(handle, 0) === WAIT_TIMEOUT) count++
    kernel32.symbols.CloseHandle(handle)
  }
  kernel32.symbols.CloseHandle(snapshot)
  return count
}
const stop = createRoot((dispose) => {
  createStatusLine({
    command: () => ${JSON.stringify(`"${process.execPath}" "${hold}" "${pidFile}"`)},
    interval: () => 60_000,
    payload: () => ({}),
  })
  return dispose
})
const deadline = Date.now() + ${TUI_STALL_LIMIT - 20_000}
const pid = async () => Number((await Bun.file(${JSON.stringify(pidFile)}).text().catch(() => "")).trim())
while ((await pid()) === 0 && Date.now() < deadline) await Bun.sleep(50)
const grandchild = kernel32.symbols.OpenProcess(0x00100000, 0, await pid())
${state === "being stopped by cleanup" ? "stop()" : ""}
process.on("exit", () => {
  const taskkill = runningChildren("taskkill.exe")
  writeFileSync(${JSON.stringify(result)}, JSON.stringify({ taskkill, grandchild: kernel32.symbols.WaitForSingleObject(grandchild, 5_000) }))
})
process.exit(0)
`,
      )
      const child = Bun.spawn([process.execPath, host], { cwd: path.join(import.meta.dir, "../.."), stdout: "ignore" })
      await child.exited
      // grandchild 0 is WAIT_OBJECT_0: it ended; 258 (WAIT_TIMEOUT) would mean it still ran.
      expect(JSON.parse(await Bun.file(result).text())).toEqual({ taskkill: 0, grandchild: 0 })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
  TUI_STALL_LIMIT,
)
