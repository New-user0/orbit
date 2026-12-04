export * as Formatter from "./formatter.js"

import { Context, Effect, Layer } from "effect"
import { ChildProcess } from "effect/unstable/process"
import path from "path"
import { makeLocationNode } from "@orbit/util/effect/app-node"
import { AppProcess } from "@orbit/util/process"
import { Config } from "./config.js"
import { ConfigEnv } from "./config/env.js"
import { Location } from "./location.js"
import type { Info } from "./formatter/builtins.js"
import { ProjectTrust } from "./project-trust.js"
import { State } from "./state.js"

type Data = {
  formatters: Info[]
}

export type Editor = {
  set: (formatter: Info) => void
  remove: (name: string) => void
}

export interface Interface extends State.Transformable<Editor> {
  readonly file: (filepath: string) => Effect.Effect<boolean>
}

export class Service extends Context.Service<Service, Interface>()("@orbit/v2/Formatter") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const location = yield* Location.Service
    const processes = yield* AppProcess.Service
    const trust = yield* ProjectTrust.Service
    const config = yield* Config.Service
    const commands = new WeakMap<Info, string[] | false>()
    const state = State.create<Data, Editor>({
      name: "formatter",
      initial: () => ({ formatters: [] }),
      editor: (editor) => ({
        set: (formatter) => {
          const index = editor.formatters.findIndex((item) => item.name === formatter.name)
          if (index === -1) editor.formatters.push(formatter)
          else editor.formatters[index] = formatter
        },
        remove: (name) => {
          editor.formatters = editor.formatters.filter((formatter) => formatter.name !== name)
        },
      }),
    })

    const command = Effect.fnUntraced(function* (formatter: Info) {
      const cached = commands.get(formatter)
      if (cached !== undefined) return cached
      const result = yield* formatter.enabled
      if (result !== false) commands.set(formatter, result)
      return result
    })

    const file = Effect.fn("Formatter.file")(function* (filepath: string) {
      // A formatter reads the folder's own config, and several of them run it as code, so none runs while the
      // Location's project is not trusted, and none runs for a file outside the project whose own folder is not trusted.
      if (!(yield* trust.trustedAt(filepath))) {
        yield* Effect.logWarning("formatter skipped a file whose folder is not trusted", { file: filepath })
        return false
      }
      const extension = path.extname(filepath)
      const matching = state.get().formatters.filter((formatter) => formatter.extensions.includes(extension))

      for (const formatter of matching) {
        const enabled = yield* command(formatter)
        if (enabled === false) continue
        const cmd = enabled.map((argument) => argument.replace("$FILE", filepath))
        // Class 8: the arguments come from the folder's config, so each line here names only the program and how many
        // arguments it had. The spawner logs the arguments at Debug.
        const program = { command: cmd[0], argc: cmd.length - 1 }
        yield* Effect.logInfo("formatting file", { file: filepath, ...program })
        const result = yield* processes
          .run(
            ChildProcess.make(cmd[0], cmd.slice(1), {
              cwd: location.directory,
              // The settings' `env` sits under the formatter's own variables.
              env: ConfigEnv.applyTo(
                ConfigEnv.applyTo(
                  {},
                  location.workspaceID === undefined ? ConfigEnv.resolve(yield* config.entries()) : {},
                ),
                formatter.environment ?? {},
              ),
              extendEnv: true,
              stdin: "ignore",
              stdout: "ignore",
              stderr: "ignore",
            }),
          )
          .pipe(
            Effect.catch((error) =>
              Effect.logError("failed to format file", {
                file: filepath,
                ...program,
                error: error.message,
              }).pipe(Effect.as(undefined)),
            ),
          )
        if (!result) continue
        if (result.exitCode === 0) return true
        yield* Effect.logError("formatter exited unsuccessfully", {
          file: filepath,
          ...program,
          exitCode: result.exitCode,
        })
      }
      return false
    })

    return Service.of({ transform: state.transform, reload: state.reload, file })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Config.node, Location.node, AppProcess.node, ProjectTrust.node],
})
