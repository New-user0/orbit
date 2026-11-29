import path from "path"
import { Context, Effect, Layer } from "effect"
import { makeGlobalNode } from "@orbit/util/effect/app-node"
import { Global } from "@orbit/util/global"
import { findRipgrep } from "@orbit/util/ripgrep-path"

export namespace RipgrepBinary {
  interface Interface {
    readonly filepath: Effect.Effect<string, Error>
  }

  export class Service extends Context.Service<Service, Interface>()("@orbit/RipgrepBinary") {}

  const layer = Layer.effect(
    Service,
    Effect.gen(function* () {
      const global = yield* Global.Service
      const executable = process.platform === "win32" ? "rg.exe" : "rg"

      return Service.of({
        // ripgrep is never downloaded at runtime: it must already be on PATH or in the app's bin directory.
        filepath: yield* Effect.cached(
          Effect.gen(function* () {
            const found = findRipgrep(global.bin)
            if (found) return found
            return yield* Effect.fail(
              new Error(
                `ripgrep (${executable}) was not found. Install ripgrep and put it on PATH, or copy it to ${path.join(global.bin, executable)}.`,
              ),
            )
          }),
        ),
      })
    }),
  )

  export const node = makeGlobalNode({
    service: Service,
    layer: layer,
    deps: [Global.node],
  })
}
