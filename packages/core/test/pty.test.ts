import { describe, expect } from "bun:test"
import { Effect, Logger, References } from "effect"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Bus } from "@orbit/core/bus"
import { Config } from "@orbit/core/config"
import { Location } from "@orbit/core/location"
import { Pty } from "@orbit/core/pty"
import { tempLocationLayer } from "./fixture/location"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Pty.node, Bus.node]), [
    Location.node.replace(tempLocationLayer),
    Config.node.replace(Config.testLayer([])),
  ]),
)

// Class 8: a terminal's arguments can carry the text of a command, and ORBIT_LOG_LEVEL defaults to INFO, so at INFO the
// log names the program and how many arguments it had, and the arguments themselves are logged only at Debug.
describe("Pty logging", () => {
  ;(["Info", "Debug"] as const).forEach((level) =>
    it.live(`logs a terminal's arguments ${level === "Info" ? "not at INFO" : "at Debug"}`, () => {
      const marker = `orbit-pty-marker-${crypto.randomUUID()}`
      const entries: Array<{ readonly level: string; readonly text: string }> = []
      return Effect.gen(function* () {
        const pty = yield* Pty.Service
        const info = yield* pty
          .create({ command: process.execPath, args: ["-e", "0", marker] })
          .pipe(
            Effect.provide(
              Logger.layer([
                Logger.make((options) =>
                  entries.push({ level: options.logLevel, text: JSON.stringify(options.message) }),
                ),
              ]),
            ),
            Effect.provideService(References.MinimumLogLevel, level),
          )
        yield* pty.remove(info.id).pipe(Effect.ignore)

        const creating = entries.find((entry) => entry.text.includes("creating session"))
        expect(creating?.level).toBe("Info")
        expect(JSON.parse(creating?.text ?? "[]")).toContainEqual(
          expect.objectContaining({ cmd: process.execPath, argc: 3 }),
        )
        if (level === "Info") {
          expect(entries.filter((entry) => entry.text.includes(marker))).toEqual([])
          return
        }
        const debug = entries.find((entry) => entry.text.includes("creating session arguments"))
        expect(debug?.level).toBe("Debug")
        expect(debug?.text).toContain(marker)
      })
    }),
  )
})
