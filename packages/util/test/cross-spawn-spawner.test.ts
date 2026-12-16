import { describe, expect, test } from "bun:test"
import path from "node:path"
import { Effect, Logger, References, type LogLevel } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import { CrossSpawnSpawner } from "@orbit/util/cross-spawn-spawner"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { UTIL_STALL_LIMIT } from "../../core/test/fixture/runner-stall.js"

const live = LayerNode.compile(CrossSpawnSpawner.node)

test.skipIf(process.platform !== "win32")(
  "killing a process after it has exited succeeds without signalling it",
  async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const cmd = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe")
        const handle = yield* ChildProcess.make(cmd, ["/d", "/c", "exit 0"])
        expect(Number(yield* handle.exitCode)).toBe(0)
        yield* handle.kill()
      }).pipe(Effect.scoped, Effect.provide(live)),
    )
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
