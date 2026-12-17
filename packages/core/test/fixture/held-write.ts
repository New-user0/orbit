import fs from "node:fs/promises"
import { NodeFileSystem } from "@effect/platform-node"
import { filesystem } from "@orbit/util/effect/app-node-platform"
import { Effect, FileSystem, Layer } from "effect"

export function halfWrittenFileSystem(halfway: Effect.Effect<void>) {
  const layer = Layer.effect(
    FileSystem.FileSystem,
    Effect.gen(function* () {
      const real = yield* FileSystem.FileSystem
      const writeFile: FileSystem.FileSystem["writeFile"] = (target, bytes, options) =>
        real.writeFile(target, bytes.slice(0, bytes.length / 2), options).pipe(
          Effect.andThen(halfway),
          Effect.andThen(real.writeFile(target, bytes)),
        )
      return FileSystem.FileSystem.of({
        ...real,
        writeFile,
        writeFileString: (target, text, options) => writeFile(target, new TextEncoder().encode(text), options),
      })
    }),
  ).pipe(Layer.provide(NodeFileSystem.layer))
  return filesystem.replace(layer)
}

// Worst of 25 runs each alongside the core suite on Windows: core 29.83 ms, CLI 13.46 ms. Double and round up to 5 s.
export const DEADLINE_MS = 5_000

export function heldWrite() {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  return {
    started: started.promise,
    release: release.resolve,
    async write(target: string, text: string, options: { mode?: number }) {
      const half = Math.floor(text.length / 2)
      await fs.writeFile(target, text.slice(0, half), options)
      await pause()
      await fs.appendFile(target, text.slice(half))
    },
    pause,
    read(target: string) {
      const timer = setTimeout(
        () => started.reject(new Error(`Write never reached halfway for ${target}`)),
        DEADLINE_MS,
      )
      return started.promise
        .then(() => fs.readFile(target, "utf8"))
        .finally(() => {
          clearTimeout(timer)
          release.resolve()
        })
    },
  }

  function pause() {
    started.resolve()
    return release.promise
  }
}
