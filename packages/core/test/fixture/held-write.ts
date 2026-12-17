import fs from "node:fs/promises"
import { NodeFileSystem } from "@effect/platform-node"
import { filesystem } from "@orbit/util/effect/app-node-platform"
import { Effect, Fiber, FileSystem, Layer } from "effect"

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

export function pendingWriteFileSystem() {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const landed = Promise.withResolvers<void>()
  // Like a write already handed to the OS, this promise keeps going after its fiber is interrupted.
  const writeFile: FileSystem.FileSystem["writeFile"] = (target, bytes, options) =>
    Effect.promise(async () => {
      started.resolve()
      await release.promise
      await fs.writeFile(target, bytes, options)
      landed.resolve()
    })
  const layer = Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (real) =>
      FileSystem.FileSystem.of({
        ...real,
        writeFile,
        writeFileString: (target, text, options) => writeFile(target, new TextEncoder().encode(text), options),
      }),
    ),
  ).pipe(Layer.provide(NodeFileSystem.layer))
  return { layer: filesystem.replace(layer), started: started.promise, release: release.resolve, landed: landed.promise }
}

export function interruptDuringWrite(
  held: ReturnType<typeof pendingWriteFileSystem>,
  writing: Fiber.Fiber<unknown, unknown>,
) {
  return Effect.gen(function* () {
    yield* Effect.promise(() => held.started)
    const interrupted = yield* Fiber.interrupt(writing).pipe(Effect.forkChild({ startImmediately: true }))
    yield* Effect.sleep(50)
    held.release()
    yield* Fiber.join(interrupted)
    yield* Effect.promise(() => held.landed)
  }).pipe(Effect.timeout(DEADLINE_MS), Effect.ensuring(Effect.sync(held.release)))
}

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
