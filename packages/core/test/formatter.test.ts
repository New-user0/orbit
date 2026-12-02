import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Deferred, Effect, Fiber, Logger, References } from "effect"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Bus } from "@orbit/core/bus"
import { Database } from "@orbit/core/database/database"
import { LocationServiceMap } from "@orbit/core/location-services"
import { Config } from "@orbit/core/config"
import { Plugin } from "@orbit/core/plugin"
import { SdkPlugins } from "@orbit/core/plugin/sdk"
import { AbsolutePath } from "@orbit/core/schema"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { Info } from "@orbit/schema/config"
import { Global } from "@orbit/util/global"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Formatter } from "../src/formatter"
import { Location } from "../src/location"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdir } from "./fixture/tmpdir"
import { expectOneSpelling, filterSource, spellingEnv, withLookupVariable } from "./fixture/child-env"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SdkPlugins.node, LocationServiceMap.node]), [
    Global.node.replace(tempGlobalLayer),
    offlineModels,
  ]),
)
type ConfigInput = typeof Info.Encoded

function withTemp<A, E, R>(body: (directory: string) => Effect.Effect<A, E, R>) {
  return Effect.acquireUseRelease(
    Effect.promise(() => tmpdir()),
    (tmp) => body(tmp.path),
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  )
}

function withFormatter<A, E, R>(
  configured: ConfigInput["formatter"],
  body: (formatter: Formatter.Interface, directory: string) => Effect.Effect<A, E, R>,
  extra: Record<string, unknown> = {},
) {
  return withTemp((directory) =>
    Effect.promise(() =>
      fs.writeFile(path.join(directory, "orbit.json"), JSON.stringify({ ...extra, formatter: configured })),
    ).pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const plugins = yield* Plugin.Service
          yield* plugins.awaitActivation
          return yield* body(yield* Formatter.Service, directory)
        }).pipe(
          Effect.scoped,
          Effect.provide(
            LocationServiceMap.Service.get(Location.Ref.make({ directory: AbsolutePath.make(directory) })),
          ),
        ),
      ),
    ),
  )
}

describe("Formatter", () => {
  ;[
    { file: "test.match", extension: ".match", matches: true },
    { file: "test.other", extension: ".match", matches: false },
    { file: "test.MATCH", extension: ".match", matches: false },
    { file: "test.MATCH", extension: ".MATCH", matches: true },
    { file: ".match", extension: ".match", matches: false },
    { file: ".match", extension: "", matches: true },
    { file: "README", extension: ".match", matches: false },
    { file: "README", extension: "", matches: true },
    { file: "test.part.match", extension: ".match", matches: true },
    { file: "test.part.match", extension: ".part.match", matches: false },
  ].forEach((entry) =>
    it.live(`matches ${entry.file} against ${JSON.stringify(entry.extension)}: ${entry.matches}`, () =>
      withFormatter(
        {
          matching: {
            command: [process.execPath, "-e", "process.exit(0)", "$FILE"],
            extensions: [entry.extension],
          },
        },
        (formatter, directory) =>
          Effect.gen(function* () {
            expect(yield* formatter.file(path.join(directory, entry.file))).toBe(entry.matches)
          }),
      ),
    ),
  )

  it.live("starts a formatter with the settings' env under the formatter's own environment", () =>
    withFormatter(
      {
        probe: {
          command: [
            process.execPath,
            "-e",
            "require('fs').writeFileSync(process.argv.at(-1), [process.env.ZZ_ENV_A, process.env.ZZ_ENV_B].join('|'))",
            "$FILE",
          ],
          environment: { ZZ_ENV_B: "formatter" },
          extensions: [".envprobe"],
        },
      },
      (formatter, directory) =>
        Effect.gen(function* () {
          const file = path.join(directory, "test.envprobe")
          yield* Effect.promise(() => fs.writeFile(file, "x"))
          expect(yield* formatter.file(file)).toBe(true)
          expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("from-settings|formatter")
        }),
      { env: { ZZ_ENV_A: "from-settings", ZZ_ENV_B: "from-settings" } },
    ),
  )

  // Class 10, one spelling: a formatter gets one PATH, the config's `path` and its own `Path` merged as one variable, and
  // never a lookup variable the config blanked. Decoys cannot pin this: Windows stops the working-folder lookup for any
  // value of the variable, so only an absent variable runs one, and nothing in `env` can remove it.
  if (process.platform === "win32")
    it.live("starts a formatter with one spelling of PATH and the lookup variable at 1", () =>
      withLookupVariable(
        withFormatter(
          {
            probe: {
              command: [
                process.execPath,
                "-e",
                `require('fs').writeFileSync(process.argv.at(-1), JSON.stringify(${filterSource}))`,
                "$FILE",
              ],
              environment: { Path: spellingEnv.path },
              extensions: [".envprobe"],
            },
          },
          (formatter, directory) =>
            Effect.gen(function* () {
              const file = path.join(directory, "test.envprobe")
              yield* Effect.promise(() => fs.writeFile(file, "x"))
              expect(yield* formatter.file(file)).toBe(true)
              expectOneSpelling(JSON.parse(yield* Effect.promise(() => fs.readFile(file, "utf8"))))
            }),
          { env: spellingEnv },
        ),
      ),
    )

    // Class 8: a formatter's arguments come from the folder's config, and ORBIT_LOG_LEVEL defaults to INFO, so at INFO the
    // log names the program and how many arguments it had, and the arguments themselves are logged only at Debug.
  ;(["Info", "Debug"] as const).forEach((level) =>
    it.live(`logs the formatter's arguments ${level === "Info" ? "not at INFO" : "at Debug"}`, () => {
      const marker = `orbit-formatter-marker-${crypto.randomUUID()}`
      const entries: Array<{ readonly level: string; readonly text: string }> = []
      return withFormatter(
        { logged: { command: [process.execPath, "-e", "process.exit(0)", marker, "$FILE"], extensions: [".logged"] } },
        (formatter, directory) =>
          Effect.gen(function* () {
            const file = path.join(directory, "test.logged")
            yield* Effect.promise(() => fs.writeFile(file, "x"))
            expect(yield* formatter.file(file)).toBe(true)
          }).pipe(
            Effect.provide(
              Logger.layer([
                Logger.make((options) =>
                  entries.push({ level: options.logLevel, text: JSON.stringify(options.message) }),
                ),
              ]),
            ),
            Effect.provideService(References.MinimumLogLevel, level),
          ),
      ).pipe(
        Effect.andThen(
          Effect.sync(() => {
            const formatting = entries.find((entry) => entry.text.includes("formatting file"))
            expect(formatting?.level).toBe("Info")
            expect(JSON.parse(formatting?.text ?? "[]")).toContainEqual(
              expect.objectContaining({ command: process.execPath, argc: 4 }),
            )
            if (level === "Info") {
              expect(entries.filter((entry) => entry.text.includes(marker))).toEqual([])
              return
            }
            const debug = entries.find((entry) => entry.text.includes("formatting file arguments"))
            expect(debug?.level).toBe("Debug")
            expect(debug?.text).toContain(marker)
          }),
        ),
      )
    }),
  )

  it.live("does not run formatters marked as disabled in config", () =>
    withFormatter(
      {
        disabled: {
          disabled: true,
          command: [process.execPath, "-e", "process.exit(0)", "$FILE"],
          extensions: [".disabled"],
        },
      },
      (formatter, directory) =>
        Effect.gen(function* () {
          const file = path.join(directory, "test.disabled")
          expect(yield* formatter.file(file)).toBe(false)
        }),
    ),
  )

  it.live("file() returns false when no formatter runs", () =>
    withFormatter(false, (formatter, directory) =>
      Effect.gen(function* () {
        const file = path.join(directory, "test.txt")
        yield* Effect.promise(() => fs.writeFile(file, "x"))
        expect(yield* formatter.file(file)).toBe(false)
      }),
    ),
  )

  it.live("loads formatter state per directory", () =>
    withFormatter(false, (disabledFormatter, off) =>
      withFormatter(
        {
          isolated: {
            command: [process.execPath, "-e", "process.exit(0)", "$FILE"],
            extensions: [".isolated"],
          },
        },
        (enabledFormatter, on) =>
          Effect.gen(function* () {
            const offFile = path.join(off, "test.isolated")
            const onFile = path.join(on, "test.isolated")
            const disabled = yield* disabledFormatter.file(offFile)
            const enabled = yield* enabledFormatter.file(onFile)
            expect(disabled).toBe(false)
            expect(enabled).toBe(true)
          }),
      ),
    ),
  )

  it.live("stops after the first matching formatter succeeds", () =>
    withFormatter(
      {
        first: {
          command: [
            process.execPath,
            "-e",
            "const fs = require('fs'); const file = process.argv.at(-1); fs.appendFileSync(file, 'A')",
            "$FILE",
          ],
          extensions: [".seq"],
        },
        second: {
          command: [
            process.execPath,
            "-e",
            "const fs = require('fs'); const file = process.argv.at(-1); fs.appendFileSync(file, 'B')",
            "$FILE",
          ],
          extensions: [".seq"],
        },
      },
      (formatter, directory) =>
        Effect.gen(function* () {
          const file = path.join(directory, "test.seq")
          yield* Effect.promise(() => fs.writeFile(file, "x"))
          expect(yield* formatter.file(file)).toBe(true)
          expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("xA")
        }),
    ),
  )

  it.live("tries the next matching formatter when the first fails", () =>
    withFormatter(
      {
        first: {
          command: [process.execPath, "-e", "process.exit(1)", "$FILE"],
          extensions: [".fallback"],
        },
        second: {
          command: [
            process.execPath,
            "-e",
            "const fs = require('fs'); const file = process.argv.at(-1); fs.appendFileSync(file, 'B')",
            "$FILE",
          ],
          extensions: [".fallback"],
        },
      },
      (formatter, directory) =>
        Effect.gen(function* () {
          const file = path.join(directory, "test.fallback")
          yield* Effect.promise(() => fs.writeFile(file, "x"))
          expect(yield* formatter.file(file)).toBe(true)
          expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("xB")
        }),
    ),
  )

  it.live("rebuilds formatter state and clears resolved commands", () =>
    withFormatter(false, (formatter, directory) =>
      Effect.gen(function* () {
        const command = { suffix: "A" }
        yield* formatter.transform((editor) => {
          const suffix = command.suffix
          editor.set({
            name: "reload",
            extensions: [".reload"],
            enabled: Effect.succeed([
              process.execPath,
              "-e",
              `const fs = require('fs'); const file = process.argv.at(-1); fs.appendFileSync(file, '${suffix}')`,
              "$FILE",
            ]),
          })
        })
        const file = path.join(directory, "test.reload")
        yield* Effect.promise(() => fs.writeFile(file, "x"))
        expect(yield* formatter.file(file)).toBe(true)

        command.suffix = "B"
        yield* formatter.reload()

        expect(yield* formatter.file(file)).toBe(true)
        expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("xAB")
      }),
    ),
  )

  it.live("does not cache a command resolved before reload", () =>
    withFormatter(false, (formatter, directory) =>
      Effect.gen(function* () {
        const resolving = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const command = { suffix: "A" }
        yield* formatter.transform((editor) => {
          const suffix = command.suffix
          const resolved = [
            process.execPath,
            "-e",
            `const fs = require('fs'); const file = process.argv.at(-1); fs.appendFileSync(file, '${suffix}')`,
            "$FILE",
          ]
          editor.set({
            name: "reload-race",
            extensions: [".race"],
            enabled:
              suffix === "A"
                ? Deferred.succeed(resolving, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.as(resolved),
                  )
                : Effect.succeed(resolved),
          })
        })
        const file = path.join(directory, "test.race")
        yield* Effect.promise(() => fs.writeFile(file, "x"))
        const first = yield* formatter.file(file).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(resolving)

        command.suffix = "B"
        yield* formatter.reload()
        yield* Deferred.succeed(release, undefined)
        expect(yield* Fiber.join(first)).toBe(true)

        expect(yield* formatter.file(file)).toBe(true)
        expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("xAB")
      }),
    ),
  )
})

describe("Formatter under workspace trust", () => {
  // The formatter is in the flag scope, which no folder's trust touches, so only the folder's decision keeps it off.
  const content = JSON.stringify({
    formatter: {
      append: {
        command: [process.execPath, "-e", "require('fs').appendFileSync(process.argv.at(-1), 'A')", "$FILE"],
        extensions: [".trust"],
      },
    },
  })
  const trusting = testEffect(
    AppNodeBuilder.build(
      LayerNode.group([Database.node, Bus.node, SdkPlugins.node, LocationServiceMap.node, WorkspaceTrust.node]),
      [
        Global.node.replace(tempGlobalLayer),
        offlineModels,
        Config.node.replace(Config.configured({ content })),
        WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: false })),
      ],
    ),
  )

  trusting.live("runs no formatter while the project is untrusted, and runs one once it is trusted", () =>
    withTemp((directory) =>
      Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        yield* plugins.awaitActivation
        const formatter = yield* Formatter.Service
        const trust = yield* WorkspaceTrust.Service
        const file = path.join(directory, "test.trust")
        yield* Effect.promise(() => fs.writeFile(file, "x"))

        expect(yield* formatter.file(file)).toBe(false)
        expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("x")

        yield* trust.grant(directory, { persist: false, via: "test" })
        expect(yield* formatter.file(file)).toBe(true)
        expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("xA")

        yield* trust.revoke(directory)
        expect(yield* formatter.file(file)).toBe(false)
        expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("xA")
      }).pipe(
        Effect.scoped,
        Effect.provide(LocationServiceMap.Service.get(Location.Ref.make({ directory: AbsolutePath.make(directory) }))),
      ),
    ),
  )
})
