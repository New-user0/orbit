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

// The host's later exit listener measures only the exit hook, before waiting for grandchildren to finish ending
// (TerminateProcess returns first). A Toolhelp snapshot can still list a finished taskkill.exe while its handle is
// open, so count only processes whose handles are not signaled.
test.skipIf(process.platform !== "win32").each([
  { name: "a status line command in flight is stopped", count: 1, dispose: 0 },
  { name: "a status line command being stopped by cleanup is stopped", count: 1, dispose: 1 },
  { name: "three status line commands share one exit bound with two stops in flight", count: 3, dispose: 2 },
])(
  "$name before the host's exit returns",
  async (row) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "status-line-exit-sync-"))
    try {
      const files = Array.from({ length: row.count }, (_, i) => path.join(dir, `pid-${i}.txt`))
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
ProgramLookup.install()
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
const files = ${JSON.stringify(files)}
const before = process.listenerCount("exit")
const stops = files.map((file) => createRoot((dispose) => {
  createStatusLine({
    command: () => ${JSON.stringify(`"${process.execPath}" "${hold}"`)} + ' "' + file + '"',
    interval: () => 60_000,
    payload: () => ({}),
  })
  return dispose
}))
const deadline = Date.now() + ${TUI_STALL_LIMIT - 25_000}
const grandchildren = await Promise.all(files.map(async (file) => {
  const pid = async () => Number(await Bun.file(file).text().catch(() => ""))
  while ((await pid()) === 0 && Date.now() < deadline) await Bun.sleep(50)
  const handle = kernel32.symbols.OpenProcess(0x00100000, 0, await pid())
  if (!handle) throw new Error("Could not open grandchild for " + file)
  return handle
}))
stops.slice(0, ${row.dispose}).forEach((stop) => stop())
const hooks = process.listenerCount("exit") - before
process.on("exit", () => {
  const elapsed = performance.now() - start
  const taskkill = runningChildren("taskkill.exe")
  const waits = grandchildren.map((handle) => kernel32.symbols.WaitForSingleObject(handle, 5_000))
  writeFileSync(${JSON.stringify(result)}, JSON.stringify({ hooks, elapsed, taskkill, waits }))
})
const start = performance.now()
process.exit(0)
`,
      )
      const child = Bun.spawn([process.execPath, host], { cwd: path.join(import.meta.dir, "../.."), stdout: "ignore" })
      expect(await child.exited).toBe(0)
      const exit = await Bun.file(result).json()
      expect(exit.hooks).toBe(1)
      expect(exit.elapsed).toBeLessThan(5_000)
      expect(exit.taskkill).toBe(0)
      // WAIT_OBJECT_0 means the grandchild ended. WAIT_TIMEOUT (258) means it was still running.
      expect(exit.waits).toEqual(files.map(() => 0))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
  TUI_STALL_LIMIT,
)
