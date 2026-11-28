export * as LocationWatcher from "./location-watcher.js"

import { makeLocationNode } from "@orbit/util/effect/app-node"
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Scope, Semaphore, Stream } from "effect"
import { FileSystem } from "@orbit/schema/filesystem"
import path from "path"
import { Bus } from "../bus.js"
import { FSUtil } from "@orbit/util/fs-util"
import { GitLayout } from "../git/layout.js"
import { Location } from "../location.js"
import { Plugin } from "../plugin.js"
import { LocationWatcherPolicy } from "./location-watcher-policy.js"
import { Watcher } from "./watcher.js"

export interface Interface {}

export class Service extends Context.Service<Service, Interface>()("@orbit/LocationWatcher") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const location = yield* Location.Service
    const watcher = yield* Watcher.Service
    const bus = yield* Bus.Service
    const fs = yield* FSUtil.Service
    const policy = yield* LocationWatcherPolicy.Service
    const publish = (update: { type: "create" | "update" | "delete"; path: string }) =>
      bus.publish(FileSystem.Event.Changed, {
        file: update.path,
        event: update.type === "create" ? "add" : update.type === "update" ? "change" : "unlink",
      })
    const target = yield* Effect.cached(
      Effect.gen(function* () {
        if (location.vcs?.type === "git") {
          // The watcher starts with the Location, before anyone has been asked about the folder, and git would apply the
          // config of the folder it runs in (class 1). The git directory is read from the files instead: this folder's own,
          // or the entry of a linked worktree that its repository lists. For another layout, which is read only as far as
          // its name, the Location's store is the git directory, and it has a `HEAD` to watch only if it is a folder.
          const layout = yield* GitLayout.locate(fs, location.project.directory)
          const resolved = layout?.verified ? layout.gitDirectory : location.vcs.store
          if (!layout?.verified && !(yield* fs.isDir(resolved))) return undefined
          const vcs = yield* fs.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved))
          return { path: path.join(vcs, "HEAD"), aliases: [".git", vcs, resolved] }
        }
        if (location.vcs?.type === "hg") {
          const store = location.vcs.store
          const vcs = yield* fs.realPath(store).pipe(Effect.orElseSucceed(() => store))
          return { path: path.join(vcs, "branch"), aliases: [".hg", vcs] }
        }
      }).pipe(
        Effect.withSpan("LocationWatcher.target", { attributes: { directory: location.directory } }),
        Effect.catchCause((cause) =>
          Effect.logError("failed to resolve location watcher target", { cause }).pipe(Effect.as(undefined)),
        ),
      ),
    )
    const lock = Semaphore.makeUnsafe(1)
    let stopped = false
    let active: { path: string; scope: Scope.Closeable } | undefined
    // The scope of a watch that ended and waits for its folder to come back: it is no longer the active one.
    let waiting: Scope.Closeable | undefined
    const reconcile = (): Effect.Effect<void> =>
      lock.withPermit(
        Effect.gen(function* () {
          if (stopped) return
          const resolved = yield* target
          const ignore = policy.current()
          const next = resolved && !resolved.aliases.some((alias) => ignore.includes(alias)) ? resolved.path : undefined
          if (active?.path === next) return
          if (active) yield* Scope.close(active.scope, Exit.void)
          active = undefined
          if (!next) return
          const scope = yield* Scope.make()
          active = { path: next, scope }
          yield* Effect.gen(function* () {
            const updates = yield* watcher.subscribe({ path: next, type: "file" })
            let heard = false
            yield* Stream.runForEach(updates, (update) => ((heard = true), publish(update)))
            // A watch that ends after an update lost its folder (the folder went away): it is forgotten, and the next
            // reconcile watches again. One that ends without an update could not be made, and is not made again at once.
            if (!heard || stopped) return
            yield* Effect.sync(() => {
              if (active?.scope === scope) active = undefined
            })
            // The folder may not be back yet: the folder around it says when it is. It is looked at once the watch of the
            // folder around it is in place, so a folder that came back before is not waited for.
            const folder = path.dirname(next)
            waiting = scope
            const ready = yield* Deferred.make<void>()
            const back = yield* watcher.subscribe(
              { path: path.dirname(folder), type: "entries", names: [path.basename(folder)] },
              Deferred.succeed(ready, undefined),
            )
            const waited = yield* Stream.runHead(back).pipe(Effect.forkChild({ startImmediately: true }))
            yield* Deferred.await(ready)
            if (yield* fs.isDir(folder)) yield* Fiber.interrupt(waited)
            else yield* Fiber.join(waited)
            waiting = undefined
            yield* reconcile()
            // This watch is over, and so is what holds it.
            yield* Scope.close(scope, Exit.void)
          }).pipe(
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterrupts(cause),
              (cause) =>
                Effect.logError("location watcher subscription failed", { path: next, cause }).pipe(
                  // A watch that could not be made is forgotten too, so the next reconcile tries again.
                  Effect.andThen(
                    Effect.sync(() => {
                      if (active?.scope === scope) active = undefined
                    }),
                  ),
                ),
            ),
            Effect.forkIn(scope, { startImmediately: true }),
          )
        }).pipe(Effect.withSpan("LocationWatcher.reconcile", { attributes: { directory: location.directory } })),
      )
    yield* Effect.addFinalizer(() =>
      lock.withPermit(
        Effect.gen(function* () {
          stopped = true
          if (active) yield* Scope.close(active.scope, Exit.void)
          active = undefined
          if (waiting) yield* Scope.close(waiting, Exit.void)
          waiting = undefined
        }),
      ),
    )
    yield* policy.observe(reconcile)
    yield* Effect.gen(function* () {
      yield* Plugin.awaitActivation
      yield* reconcile()
    }).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        (cause) => Effect.logError("failed to start location watcher", { cause }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )
    return Service.of({})
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Watcher.node, FSUtil.node, Location.node, Bus.node, Plugin.node, LocationWatcherPolicy.node],
})
