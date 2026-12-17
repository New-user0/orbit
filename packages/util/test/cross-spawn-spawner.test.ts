import { dlopen } from "bun:ffi"
import { describe, expect, test } from "bun:test"
import path from "node:path"
import { Effect, Logger, PlatformError, References, type LogLevel } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import { CrossSpawnSpawner } from "@orbit/util/cross-spawn-spawner"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { ProgramLookup } from "@orbit/util/program-lookup"
import { UTIL_STALL_LIMIT } from "../../core/test/fixture/runner-stall.js"

const live = LayerNode.compile(CrossSpawnSpawner.node)

test.skipIf(process.platform !== "win32")(
  "killing a process after it has exited succeeds without signalling it",
  async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const cmd = path.join(ProgramLookup.systemFolder(), "cmd.exe")
        const handle = yield* ChildProcess.make(cmd, ["/d", "/c", "exit 0"])
        expect(Number(yield* handle.exitCode)).toBe(0)
        yield* handle.kill()
      }).pipe(Effect.scoped, Effect.provide(live)),
    )
  },
  UTIL_STALL_LIMIT,
)

test.skipIf(process.platform !== "win32")(
  "a failed tree stop falls back to killing the child and reports a failed kill",
  async () => {
    const kernel32 = dlopen(path.join(ProgramLookup.systemFolder(), "kernel32.dll"), {
      OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
      WaitForSingleObject: { args: ["ptr", "u32"], returns: "u32" },
      CloseHandle: { args: ["ptr"], returns: "i32" },
    })
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const handle = yield* ChildProcess.make(path.join(ProgramLookup.systemFolder(), "cmd.exe"), [
            "/d",
            "/c",
            "exit 0",
          ])
          // Wait for Windows without giving Bun a chance to deliver the exit before kill starts.
          const SYNCHRONIZE = 0x00100000
          const processHandle = kernel32.symbols.OpenProcess(SYNCHRONIZE, 0, handle.pid)
          if (!processHandle) throw new Error("Could not open cmd.exe")
          const wait = kernel32.symbols.WaitForSingleObject(processHandle, UTIL_STALL_LIMIT - 5_000)
          kernel32.symbols.CloseHandle(processHandle)
          expect(wait).toBe(0)
          const result = yield* Effect.result(handle.kill())
          expect(result._tag).toBe("Failure")
          if (result._tag !== "Failure") return
          expect(result.failure).toBeInstanceOf(PlatformError.PlatformError)
          expect(result.failure.reason.method).toBe("kill")
          expect(result.failure.cause).toEqual(new Error("Failed to kill child process"))
        }).pipe(Effect.scoped, Effect.provide(live)),
      )
    } finally {
      kernel32.close()
    }
  },
  UTIL_STALL_LIMIT,
)

// Class 8: the arguments of a started program can be the text of a command that was declined or never ran (the
// PowerShell parse script carries the whole command), and what is logged reaches the local log and a configured OTLP
// endpoint. ORBIT_LOG_LEVEL defaults to INFO (Logging.minimumLogLevel), so at that level a spawn names its program and
// how many arguments it had, and the arguments themselves are logged only at Debug.
async function spawnLogs(level: LogLevel.LogLevel) {
  const marker = `orbit-spawn-marker-${crypto.randomUUID()}`
  const entries: Array<{ readonly level: string; readonly text: string }> = []
  const logger = Logger.make((options) =>
    entries.push({ level: options.logLevel, text: JSON.stringify(options.message) }),
  )
  const code = await Effect.runPromise(
    ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
      spawner.exitCode(ChildProcess.make("node", ["-e", "0", marker])),
    ).pipe(
      Effect.provide(live),
      Effect.provide(Logger.layer([logger])),
      Effect.provideService(References.MinimumLogLevel, level),
    ),
  )
  expect(Number(code)).toBe(0)
  return { marker, entries }
}

describe("spawn logging", () => {
  test("logs no arguments at INFO", async () => {
    const logs = await spawnLogs("Info")

    expect(logs.entries.filter((entry) => entry.text.includes(logs.marker))).toEqual([])
    const spawning = logs.entries.find((entry) => entry.text.includes("spawning process"))
    expect(spawning?.level).toBe("Info")
    expect(JSON.parse(spawning?.text ?? "[]")).toContainEqual(expect.objectContaining({ command: "node", argc: 3 }))
  })

  test("logs arguments only at Debug", async () => {
    const logs = await spawnLogs("Debug")

    expect(logs.entries.some((entry) => entry.text.includes(logs.marker))).toBe(true)
  })
})
