import fs from "node:fs/promises"
import path from "node:path"
import { NodeServices } from "@effect/platform-node"
import { describe, expect, test } from "bun:test"
import { Effect, Logger, References } from "effect"
import { Argument } from "effect/unstable/cli"
import { Runtime } from "../src/framework/runtime"
import { Spec } from "../src/framework/spec"
import { runOrb } from "./fixture/orb"
import { tmpdir } from "./fixture/tmpdir"

// Class 8: orb's own arguments can be a message or the text of a command, and ORBIT_LOG_LEVEL defaults to INFO, whose
// lines also reach a configured OTLP endpoint. So the lines orb writes when it starts and when it fails carry no
// argument, and Runtime.run logs the arguments only at Debug. The first table runs Runtime.run in this process; the
// second runs orb itself with an argument `orb doctor` refuses, so both the start and the failure line are written.
describe("orb's own arguments in the log", () => {
  for (const row of [
    { level: "Info", logged: false },
    { level: "Debug", logged: true },
  ] as const)
    test(`Runtime.run at ${row.level}: the arguments are ${row.logged ? "" : "not "}logged`, async () => {
      const marker = `orbit-cli-marker-${crypto.randomUUID()}`
      const entries: Array<{ readonly level: string; readonly text: string }> = []
      const received: Array<string> = []
      const root = Spec.make("orb", { params: { message: Argument.string("message") } })
      const handlers = Runtime.handlers(root, async () => ({
        default: (input: { readonly message: string }) => Effect.sync(() => received.push(input.message)),
      }))
      await Effect.runPromise(
        Runtime.run(root, handlers, { version: "0.0.0" }, [marker]).pipe(
          Effect.provide(NodeServices.layer),
          Effect.provide(
            Logger.layer([
              Logger.make((options) => entries.push({ level: options.logLevel, text: JSON.stringify(options.message) })),
            ]),
          ),
          Effect.provideService(References.MinimumLogLevel, row.level),
        ),
      )

      expect(received).toEqual([marker])
      expect(entries.some((entry) => entry.text.includes(marker))).toBe(row.logged)
      if (row.logged) expect(entries.find((entry) => entry.text.includes(marker))?.level).toBe("Debug")
    })

  for (const level of ["INFO", "DEBUG"] as const)
    test(`orb at ${level}: the start and failure lines carry no argument`, async () => {
      await using home = await tmpdir()
      const marker = `orbit-cli-marker-${crypto.randomUUID()}`
      const result = await runOrb(["doctor", marker], { home: home.path, env: { ORBIT_LOG_LEVEL: level } })
      expect(result.exitCode).not.toBe(0)

      const lines = (await fs.readFile(path.join(home.path, "data", "orbit", "log", "orbit-local.log"), "utf8")).split(
        "\n",
      )
      expect(lines.some((line) => line.includes('message="cli starting"'))).toBe(true)
      expect(lines.some((line) => line.includes('message="cli process failed"'))).toBe(true)
      expect(lines.filter((line) => line.includes(marker)).map((line) => line.includes("level=DEBUG"))).toEqual(
        level === "DEBUG" ? [true] : [],
      )
    })
})
