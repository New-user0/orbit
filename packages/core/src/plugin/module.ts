export * as PluginModule from "./module.js"

import type { Plugin } from "@orbit/plugin/effect/plugin"
import { Host } from "@orbit/plugin/host"
import { createPluginSources } from "@orbit/plugin/source"
import { Npm } from "@orbit/util/npm"
import { Deferred, Effect, FiberSet, Option, PubSub, Schema, Stream } from "effect"
import path from "path"
import { stat } from "node:fs/promises"
import { fileURLToPath, pathToFileURL } from "url"
import type { ConfigPluginSource } from "../config/plugin/source.js"
import type { Generation } from "../plugin.js"
import { PluginPromise } from "./promise.js"
import { Watcher } from "../filesystem/watcher.js"

export const make = Effect.fn("PluginModule.make")(function* () {
  const watcher = yield* Watcher.Service
  const scope = yield* Effect.scope
  const runPromise = yield* FiberSet.makeRuntimePromise()
  const changes = yield* PubSub.unbounded<void>()
  const watched = new Set<string>()
  // The files whose watch ended after it told of something: their next watch is a change once it is in place, so what was
  // written while nothing watched them is read by a load.
  const ended = new Set<string>()
  const watch = Effect.fn("PluginModule.watch")(function* (file: string) {
    if (watched.has(file)) return
    watched.add(file)
    const ready = yield* Deferred.make<void>()
    const changed = PubSub.publish(changes, undefined).pipe(Effect.asVoid)
    const again = ended.delete(file)
    yield* Effect.gen(function* () {
      // A file that is not there yet (a package before its install, a helper before its folder) is waited for one part of
      // its path at a time. Each part is a change once it is watched, so what was written before that is read by a load.
      for (let first = true; ; first = false) {
        const target = yield* Effect.promise(() => watchTarget(file))
        const armed = first ? Deferred.succeed(ready, undefined).pipe(Effect.andThen(again ? changed : Effect.void)) : changed
        const updates = yield* watcher.subscribe(target, armed)
        if (target.path === file) {
          // A watch that ended after it told of something (its folder went away, or on inotify folders came into it) is
          // a change: the load it causes watches the file again.
          return yield* Watcher.follow(updates, () => changed, Effect.sync(() => ended.add(file)).pipe(Effect.andThen(changed)))
        }
        // A watch that ends with nothing to tell could not be made.
        if (Option.isNone(yield* Stream.runHead(updates))) return
      }
    }).pipe(
      // A watch ends when its folder goes away. The file is forgotten, so the next load watches it again.
      Effect.ensuring(Deferred.succeed(ready, undefined).pipe(Effect.andThen(Effect.sync(() => watched.delete(file))))),
      Effect.forkIn(scope, { startImmediately: true }),
    )
    yield* Deferred.await(ready)
  })
  const sources = yield* Effect.acquireRelease(
    Effect.sync(() =>
      createPluginSources(
        (file) => runPromise(watch(file)),
        (message, fields) => void runPromise(Effect.logWarning(message, fields)),
        () => void PubSub.publishUnsafe(changes, undefined),
      ),
    ),
    (sources) => Effect.sync(() => sources.dispose()),
  )
  return {
    load: (
      operation: Extract<ConfigPluginSource.Operation, { type: "add" }>,
      options?: { readonly install?: boolean },
    ) => load(operation, sources, options),
    changes: () => Stream.fromPubSub(changes),
    // Stops rescuing the folders of the local plugins no load read since the last prune (the fresh resolver of a local
    // plugin): the plugins the config no longer names, or that are now blocked before their load.
    prune: () => Effect.sync(() => sources.prune()),
  }
})

// A file that is there is watched itself, a folder whole without its dependencies. One that is not is watched for by the
// name of its next part, in the nearest folder above it that is there: that reads nothing in the folder, which may be a
// node_modules of thousands of packages or the home folder.
function watchTarget(file: string, next?: string): Promise<Watcher.WatchInput> {
  return stat(file).then(
    (info): Watcher.WatchInput =>
      next !== undefined && info.isDirectory()
        ? { path: file, type: "entries", names: [next] }
        : info.isDirectory()
          ? { path: file, type: "directory", ignore: Watcher.dependencyFolders }
          : { path: file, type: "file" },
    (cause) => {
      if (path.dirname(file) === file) throw cause
      return watchTarget(path.dirname(file), path.basename(file))
    },
  )
}

const Module = Schema.Struct({
  default: Schema.Union([
    Schema.Struct({
      id: Schema.String,
      toolNames: Schema.optional(Schema.Literal("reference")),
      effect: Schema.declare<Plugin["effect"]>((input): input is Plugin["effect"] => typeof input === "function"),
    }),
    Schema.Struct({
      id: Schema.String,
      toolNames: Schema.optional(Schema.Literal("reference")),
      setup: Schema.declare<Parameters<typeof PluginPromise.fromPromise>[0]["setup"]>(
        (input): input is Parameters<typeof PluginPromise.fromPromise>[0]["setup"] => typeof input === "function",
      ),
    }),
  ]),
})

export class LoadError extends Schema.TaggedError<LoadError>()("PluginModule.LoadError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const load = Effect.fn("PluginModule.load")(function* (
  operation: Extract<ConfigPluginSource.Operation, { type: "add" }>,
  sources: ReturnType<typeof createPluginSources>,
  options?: { readonly install?: boolean },
) {
  const local = path.isAbsolute(operation.target)
  const npm = yield* Npm.Service
  const installed = local
    ? undefined
    : options?.install === false
      ? yield* npm.resolve(operation.target)
      : yield* npm.add(operation.target)
  // Legacy auto-discovery still admits standalone server sources. Configured
  // local plugins always arrive here as directories.
  const file = local && (yield* Effect.promise(() => stat(operation.target))).isFile()
  const entrypoints: Host.Entrypoints = file
    ? { server: pathToFileURL(operation.target).href }
    : yield* Effect.sync(() => Host.resolve(installed ?? { directory: operation.target }))
  const entrypoint = entrypoints.server
  if (!local && options?.install === false && !entrypoint) return { pending: true as const }
  if (!entrypoint) return yield* new LoadError({ message: `Plugin entrypoint not found: ${operation.target}` })
  yield* Effect.log({ msg: "loading plugin", id: operation.target, entrypoint })
  const loaded = yield* Effect.promise(() =>
    local
      ? sources.read(entrypoint, file ? path.dirname(operation.target) : operation.target)
      : Host.load(entrypoint).then((module) => ({ module, version: installed?.revision })),
  )
  const value = (yield* Schema.decodeUnknownEffect(Module)(loaded.module).pipe(
    Effect.mapError(
      (cause) =>
        new LoadError({
          message: "Plugin must export a default definition with an id and an effect or setup function.",
          cause,
        }),
    ),
  )).default
  const plugin = "effect" in value ? value : PluginPromise.fromPromise(value)
  return {
    id: plugin.id,
    ...(value.toolNames === undefined ? {} : { toolNames: value.toolNames }),
    features: {
      ...(entrypoints.tui ? { tui: true as const } : {}),
      ...(entrypoints.rpc ? { rpc: true as const } : {}),
    },
    revision: JSON.stringify([operation, loaded.version]),
    source: path.isAbsolute(operation.target)
      ? { type: "local" as const, path: fileURLToPath(entrypoint) }
      : {
          type: "package" as const,
          target: operation.target,
          ...(installed?.version ? { version: installed.version } : {}),
        },
    effect: (host) => plugin.effect({ ...host, options: operation.options }),
  } satisfies Generation
})
