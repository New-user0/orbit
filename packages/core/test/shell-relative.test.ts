import { afterAll, beforeAll, describe, expect, test, setDefaultTimeout } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Location } from "@orbit/core/location"
import { AbsolutePath } from "@orbit/core/schema"
import { ShellSelect } from "@orbit/core/shell/select"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { Effect, Layer, Logger } from "effect"
import { currentDirectoryOnPath, plant, plantFrom } from "./fixture/decoy"
import { location } from "./fixture/location"
import { removeTree } from "./fixture/remove-tree"
import { runProgram } from "./fixture/run-program"
import { tmpdir } from "./fixture/tmpdir"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)

// A shell is started in a session's folder, so a program name that is not absolute is looked up there, in a folder a
// cloned repository supplies, as a relative PATH entry would be (class 10). And it is looked up first from the server's
// own folder, which is no base for it either (class 3). So ShellSelect answers only an absolute program, whichever
// source names it: the Git Bash path (`windows.gitbash`, which `orb` fills from ORBIT_GIT_BASH_PATH), the configured
// shell and the SHELL variable. A Git Bash path that is not absolute is not used, with one log line, and Git Bash is
// found from git on PATH instead (class 7).
//
// The resolving process runs in `server-dir` and each answer is started in `session-dir`; both hold decoys named as
// every row spells the program (an .exe and a .bat on Windows), so an answer that is read from either folder runs one.

const windows = process.platform === "win32"
const root = await fs.realpath((await tmpdir("orbit-shell-relative-")).path)
const server = path.join(root, "server-dir")
const session = path.join(root, "session-dir")
const fixture = path.join(import.meta.dir, "fixture", "shell-resolve.ts")
const ran: Array<() => Promise<string[]>> = []

beforeAll(async () => {
  await Promise.all([server, session].map((folder) => fs.mkdir(path.join(folder, "tools"), { recursive: true })))
  if (windows) {
    const first = await plant(path.join(server, "tools"), "bash")
    ran.push(first, await plantFrom(path.join(server, "tools", "bash.exe"), path.join(session, "tools"), "bash"))
    await Promise.all(
      [server, session].map((folder) =>
        fs.writeFile(
          path.join(folder, "tools", "bash.bat"),
          `@echo off\r\necho batch>> "${path.join(folder, "batch-ran.txt")}"\r\n`,
        ),
      ),
    )
    ran.push(...[server, session].map((folder) => marks(path.join(folder, "batch-ran.txt"))))
    return
  }
  await Promise.all(
    [server, session].map(async (folder) => {
      const decoy = path.join(folder, "tools", "bash")
      await fs.writeFile(decoy, `#!/bin/sh\necho decoy >> "${path.join(folder, "ran.txt")}"\n`, { mode: 0o755 })
      ran.push(marks(path.join(folder, "ran.txt")))
    }),
  )
}, 120_000)

afterAll(() => removeTree(root))

const marks = (file: string) => async () =>
  (await Bun.file(file).exists()) ? (await Bun.file(file).text()).split(/\r?\n/).filter(Boolean) : []

// Each source spelled each way it can be relative. `runs: false` marks a spelling this platform has no such form of.
const relative = [
  { name: "gitbash tools\\bash.exe", row: { config: "bash", gitbash: "tools\\bash.exe" }, runs: windows },
  { name: "gitbash .\\tools\\bash.exe", row: { config: "bash", gitbash: ".\\tools\\bash.exe" }, runs: windows },
  { name: "gitbash tools/bash.exe", row: { config: "bash", gitbash: "tools/bash.exe" }, runs: windows },
  { name: "gitbash tools\\bash (PATHEXT)", row: { config: "bash", gitbash: "tools\\bash" }, runs: windows },
  {
    name: "gitbash drive relative",
    row: { config: "bash", gitbash: `${root.slice(0, 2)}tools\\bash.exe` },
    runs: windows,
  },
  { name: "gitbash root relative", row: { config: "bash", gitbash: "\\tools\\bash.exe" }, runs: windows },
  { name: "gitbash bare bash.exe", row: { config: "bash", gitbash: "bash.exe" }, runs: windows },
  {
    name: "gitbash for the SHELL /usr/bin/bash",
    row: { shell: "/usr/bin/bash", gitbash: "tools\\bash.exe" },
    runs: windows,
  },
  { name: "config tools/bash", row: { config: "tools/bash" } },
  { name: "config ./tools/bash", row: { config: "./tools/bash" } },
  { name: "config tools\\bash.exe", row: { config: "tools\\bash.exe" }, runs: windows },
  { name: "config tools\\bash.bat", row: { config: "tools\\bash.bat" }, runs: windows },
  // The server's own decoy spelled from the root of its drive: read from whichever drive the reader is on.
  { name: "config root relative", row: { config: `${server.slice(2)}\\tools\\bash.exe` }, runs: windows },
  { name: "config drive relative", row: { config: `${root.slice(0, 2)}tools\\bash.exe` }, runs: windows },
  { name: "SHELL tools/bash", row: { shell: "tools/bash" } },
  { name: "SHELL ./tools/bash", row: { shell: "./tools/bash" } },
  { name: "SHELL tools\\bash.exe", row: { shell: "tools\\bash.exe" }, runs: windows },
].filter((item) => item.runs !== false)

const resolve = async (
  rows: ReadonlyArray<{ readonly config?: string; readonly shell?: string; readonly gitbash?: string }>,
) => {
  const result = await runProgram([process.execPath, "run", fixture, JSON.stringify(rows)], { cwd: server })
  if (result.exitCode !== 0) throw new Error(`shell-resolve failed: ${result.stderr.toString()}`)
  return JSON.parse(result.stdout.toString()) as Array<string | undefined>
}

describe("ShellSelect answers only an absolute program", () => {
  test("a relative shell, configured shell or Git Bash path is never looked up in the server's folder or started from the session's", async () => {
    using _ = currentDirectoryOnPath()
    const answers = await resolve(relative.map((item) => item.row))
    const decoys = () => Promise.all(ran.map((read) => read()))
    const started = []
    for (const [index, item] of relative.entries()) {
      const shell = answers[index]
      const before = await decoys()
      // Started as a session starts its shell: in the session's folder.
      if (shell !== undefined) await runProgram([shell, ...ShellSelect.args(shell, "exit 0")], { cwd: session })
      started.push({
        row: item.name,
        absolute: shell !== undefined && FSUtil.fullyAbsolute(shell),
        ran: (await decoys()).flatMap((lines, decoy) => lines.slice(before[decoy].length)),
      })
    }
    expect(started).toEqual(relative.map((item) => ({ row: item.name, absolute: true, ran: [] })))
  }, 120_000)

  // The control: an absolute Git Bash path is the one used.
  test.skipIf(!windows)("an absolute Git Bash path is used as it is", async () => {
    const bash = ShellSelect.gitbash()
    if (!bash) throw new Error("Git Bash is required for the Windows shell tests")
    expect(await resolve([{ config: "bash", gitbash: bash }])).toEqual([bash])
    expect(ShellSelect.gitbash({ gitbash: bash })).toBe(bash)
  })

  test.skipIf(!windows)(
    "a Git Bash path that is not absolute is not used, and Git Bash is found from git instead",
    () => {
      const found = ShellSelect.gitbash()
      const spellings = [
        "bash.exe",
        "tools\\bash.exe",
        ".\\tools\\bash.exe",
        "\\tools\\bash.exe",
        "C:tools\\bash.exe",
        "/c/Git/bin/bash.exe",
        "\\\\?\\C:\\Git\\bin\\bash.exe",
      ]
      expect(spellings.map((gitbash) => ({ gitbash, answer: ShellSelect.gitbash({ gitbash }) }))).toEqual(
        spellings.map((gitbash) => ({ gitbash, answer: found })),
      )
    },
  )

  // An absolute name is used only when it is a file there: a folder, or a file that is not there, is passed over for the
  // platform's default shell, as an unset one is.
  test("an absolute shell that is not a file is not used", async () => {
    const names = [path.join(session, "tools"), path.join(session, "missing", "bash")]
    ShellSelect.resolve.reset()
    const answers = names.map((config) => ShellSelect.resolve({ priority: "config" }, config))
    expect(answers.map((answer) => names.includes(answer))).toEqual([false, false])
    expect(answers.map((answer) => FSUtil.fullyAbsolute(answer) || answer === "cmd.exe")).toEqual([true, true])
  })

  // One log line for the server, however many Locations it builds, and none for an absolute path or an unset one
  // (class 7).
  test("a Git Bash path that is not absolute is refused with one log line", async () => {
    const lines = (gitbash: string | undefined) =>
      Effect.gen(function* () {
        const said: string[] = []
        const logger = Logger.make((entry) => {
          const message = String(Array.isArray(entry.message) ? entry.message[0] : entry.message)
          if (message.includes("windows.gitbash")) said.push(message)
        })
        const node = ShellSelect.configured({ gitbash })
        // Two Locations built from one configured server.
        for (const directory of ["one", "two"])
          yield* Effect.scoped(
            Layer.build(
              AppNodeBuilder.build(node, [
                Global.node.replace(Global.layerWith({ home: root, config: path.join(root, "config") })),
                Location.node.replace(
                  Layer.succeed(
                    Location.Service,
                    Location.Service.of(location({ directory: AbsolutePath.make(path.join(root, directory)) })),
                  ),
                ),
              ]),
            ),
          ).pipe(Effect.provide(Logger.layer([logger])))
        return said
      })
    const absolute = windows ? "C:\\Git\\bin\\bash.exe" : "/usr/bin/bash"
    expect(await Effect.runPromise(lines("tools\\bash.exe"))).toEqual([
      "ignoring windows.gitbash: not an absolute path",
    ])
    expect(await Effect.runPromise(lines(absolute))).toEqual([])
    expect(await Effect.runPromise(lines(undefined))).toEqual([])
    expect(await Effect.runPromise(lines(""))).toEqual([])
  })
})
