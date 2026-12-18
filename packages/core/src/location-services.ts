import { Context, Duration, Effect, Exit, Layer, LayerMap, MutableHashMap, Option, Stream } from "effect"
import { Node } from "@orbit/util/effect/app-node"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Config } from "./config.js"
import { Watcher } from "./filesystem/watcher.js"
import { Instance } from "./instance.js"
import { Location } from "./location.js"
import { LocationLifecycle } from "./location-lifecycle.js"
import { LocationServiceMap } from "./location-service-map.js"

export { LocationServiceMap } from "./location-service-map.js"

export type LocationServices = Instance.Services

export function buildLocationServiceMap(
  replacements: LayerNode.Replacements = [],
): Layer.Layer<LocationServiceMap.Service> {
  return Layer.effect(
    LocationServiceMap.Service,
    Effect.gen(function* () {
      const owner = yield* Effect.scope
      const builds = MutableHashMap.empty<Location.Ref, { close?: Effect.Effect<void> }>()
      // What the configs of these Locations have reported, so each document is reported once (`Config.Reports`).
      const seen = new Set<string>()
      const inner: LayerMap.LayerMap<Location.Ref, LocationServices> = yield* LayerMap.make(
        (ref: Location.Ref) => {
          const build: { close?: Effect.Effect<void> } = {}
          MutableHashMap.set(builds, ref, build)
          return Layer.fromBuild((memoMap, scope) =>
            Effect.suspend(() =>
              Layer.buildWithMemoMap(
                Instance.layer(ref, { replacements: bindings }).pipe(Layer.provide(Layer.succeed(Config.Reports, { seen }))),
                memoMap,
                scope,
              ),
            ).pipe(
              Effect.onExit((exit) => {
                const finish = Effect.suspend(() => {
                  if (Exit.isSuccess(exit)) {
                    return Effect.gen(function* () {
                      const lifecycle = Context.get(exit.value, LocationLifecycle.Service)
                      // A boot detached while in flight still needs shutdown and cancellation.
                      if (Option.getOrUndefined(MutableHashMap.get(builds, ref)) !== build)
                        return yield* lifecycle.shutdown
                      build.close = lifecycle.shutdown
                    })
                  }
                  // An explicitly invalidated build must not evict its replacement.
                  if (Option.getOrUndefined(MutableHashMap.get(builds, ref)) !== build) return Effect.void
                  MutableHashMap.remove(builds, ref)
                  // Evict once per failed build, before its result reaches borrowers.
                  return Exit.isFailure(exit) ? inner.invalidate(ref) : Effect.void
                })
                // With no borrowers, invalidation closes the entry's scope and
                // joins this lookup fiber. Let the owner finish that cleanup.
                return Exit.isFailure(exit)
                  ? finish.pipe(Effect.forkIn(owner, { startImmediately: true }), Effect.asVoid)
                  : finish
              }),
            ),
          )
        },
        // Retain healthy graphs. Boot failures, not local filesystem probes,
        // decide whether a location (including workspace placement) can retry.
        { idleTimeToLive: Duration.infinity },
      )
      // A Location's config alone, built as its services build it but without starting them (plugins, MCP servers, git
      // probes). It watches nothing, since it is read once for the scope that borrows it.
      const configs: LayerMap.LayerMap<Location.Ref, Config.Service> = yield* LayerMap.make(
        (ref: Location.Ref) =>
          Layer.fromBuild((memoMap, scope) =>
            Layer.buildWithMemoMap(
              LayerNode.compile(Config.node, {
                replacements: [
                  ...bindings,
                  Location.node.replace(Location.boundNode(ref)),
                  Watcher.node.replace(unwatched),
                ],
                shared: Node.tags.values.global,
              }).pipe(Layer.provide(Layer.succeed(Config.Reports, { seen, preview: true })), Layer.orDie),
              memoMap,
              scope,
            ),
          ),
        { idleTimeToLive: Duration.zero },
      )
      const map = {
        ...inner,
        // A Location whose services have started has a live config, so that one is read rather than loading the folder's
        // files (and any remote config) again. One that is still starting is not waited for.
        config: (ref: Location.Ref) =>
          Effect.gen(function* () {
            const key = LocationServiceMap.canonical(ref)
            // A boot that finished set its `close`; one invalidated since gives none, read as not running.
            const live =
              Option.getOrUndefined(MutableHashMap.get(builds, key))?.close === undefined
                ? Option.none()
                : yield* inner.contextEffectOption(key)
            if (Option.isSome(live)) return Context.get(live.value, Config.Service)
            return Context.get(yield* configs.contextEffect(key), Config.Service)
          }),
        // A boot that finished set its `close`.
        started: () => Array.from(builds).flatMap(([ref, build]) => (build.close === undefined ? [] : [ref])),
        get: (ref: Location.Ref) => inner.get(LocationServiceMap.canonical(ref)),
        contextEffect: (ref: Location.Ref) => inner.contextEffect(LocationServiceMap.canonical(ref)),
        contextEffectOption: (ref: Location.Ref) => inner.contextEffectOption(LocationServiceMap.canonical(ref)),
        invalidate: (ref: Location.Ref) =>
          Effect.suspend(() => {
            const key = LocationServiceMap.canonical(ref)
            const build = Option.getOrUndefined(MutableHashMap.get(builds, key))
            MutableHashMap.remove(builds, key)
            // Detach routing first, then cancel interactions and notify clients. Running
            // steps retain their borrowed graph until they can hand off at a boundary.
            // Do not await a boot here: failed/in-flight builds have their own cleanup path.
            return inner.invalidate(key).pipe(Effect.andThen(build?.close ?? Effect.void))
          }).pipe(Effect.uninterruptible),
      }
      // Cached instances borrow their owner instead of retaining its Layer scope.
      const bindings: LayerNode.Replacements = [
        Instance.node.replace(
          Layer.succeed(Instance.Service, {
            provide: (session) => Effect.provide(map.get(session.location)),
          }),
        ),
        ...replacements,
        LocationServiceMap.node.replace(Layer.succeed(LocationServiceMap.Service, map)),
      ]
      return map
    }),
  )
}

const unwatched = Layer.succeed(Watcher.Service, Watcher.Service.of({ subscribe: () => Effect.succeed(Stream.empty) }))
