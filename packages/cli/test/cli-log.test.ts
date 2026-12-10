import fs from "node:fs/promises"
import path from "node:path"
import { NodeServices } from "@effect/platform-node"
import { describe, expect, test, setDefaultTimeout } from "bun:test"
import { Effect, Logger, References } from "effect"
import { Argument } from "effect/unstable/cli"
import { Runtime } from "../src/framework/runtime"
import { Spec } from "../src/framework/spec"
import { runOrb } from "./fixture/orb"
import { tmpdir } from "./fixture/tmpdir"
import { CLI_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

setDefaultTimeout(CLI_STALL_LIMIT)

// Class 8: orb's own arguments can be a message or the text of a command, and ORBIT_LOG_LEVEL defaults to INFO, whose
// lines also reach a configured OTLP endpoint. So the lines orb writes when it starts and when it fails carry no `args`
// field, and Runtime.run logs the arguments only at Debug. The failure line's cause is the error that ended the command,
// which can name a folder or file the person passed (class 15: the docs say so, and the second table pins it). The first
// table runs Runtime.run in this process; the second runs orb itself, with arguments that make it fail.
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
              Logger.make((options) =>
                entries.push({ level: options.logLevel, text: JSON.stringify(options.message) }),
              ),
            ]),
          ),
          Effect.provideService(References.MinimumLogLevel, row.level),
        ),
      )

      expect(received).toEqual([marker])
      expect(entries.some((entry) => entry.text.includes(marker))).toBe(row.logged)
      if (row.logged) expect(entries.find((entry) => entry.text.includes(marker))?.level).toBe("Debug")
    })

  // Each row names the lines that hold the marker: the start line never does, the failure line does only through its
  // cause, when the error that ended the command names the value the person passed.
  for (const row of [
    { name: "an argument `orb doctor` refuses", level: "INFO", args: (marker) => ["doctor", marker], named: [] },
    {
      name: "an argument `orb doctor` refuses",
      level: "DEBUG",
      args: (marker) => ["doctor", marker],
      named: ["cli arguments"],
    },
    {
      name: "a project folder that does not exist",
      level: "INFO",
      args: (marker, home) => [path.join(home, marker)],
      named: ["cli process failed"],
    },
    {
      name: "a session file to import that does not exist",
      level: "INFO",
      args: (marker, home) => ["session", "import", path.join(home, `${marker}.json`)],
      named: ["cli process failed"],
    },
  ] satisfies ReadonlyArray<{
    name: string
    level: "INFO" | "DEBUG"
    args: (marker: string, home: string) => string[]
    named: string[]
  }>)
    test(`orb at ${row.level}, ${row.name}: ${row.named.length === 0 ? "no line" : row.named.join(", ")} holds it`, async () => {
      await using home = await tmpdir()
      const marker = `orbit-cli-marker-${crypto.randomUUID()}`
      const result = await runOrb(row.args(marker, home.path), { home: home.path, env: { ORBIT_LOG_LEVEL: row.level } })
      expect(result.exitCode).not.toBe(0)

      const entries = (await fs.readFile(path.join(home.path, "data", "orbit", "log", "orbit-local.log"), "utf8"))
        .split("\n")
        .map((line) => ({ line, message: /message="([^"]*)"/.exec(line)?.[1] }))
      expect(entries.map((entry) => entry.message)).toEqual(
        expect.arrayContaining(["cli starting", "cli process failed"]),
      )
      expect(entries.filter((entry) => entry.line.includes(marker)).map((entry) => entry.message)).toEqual(row.named)
    })
})
