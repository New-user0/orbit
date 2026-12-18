import { Context, Effect, Exit, Layer, LayerMap, RcMap, type Scope } from "effect"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Node } from "@orbit/util/effect/app-node"
import { AbsolutePath } from "@orbit/schema/schema"
import path from "path"
import { Location } from "./location.js"
import type { Config } from "./config.js"
import type { Instance } from "./instance.js"

export interface Map extends LayerMap.LayerMap<Location.Ref, Instance.Services, Instance.Error> {
  /**
   * A Location's config alone, read without starting its services (its plugins, MCP servers and git probes), for the
   * borrow's scope. A map that cannot build it starts the Location to read it.
   */
  readonly config?: (ref: Location.Ref) => Effect.Effect<Config.Interface, never, Scope.Scope>
  /**
   * The Locations whose services have started, read without waiting for one that is still starting: a Location that is
   * starting reads the folder's trust as it starts, and one that waits on a read held elsewhere must not hold a caller
   * that only wants to bring the started ones up to date.
   */
  readonly started?: () => ReadonlyArray<Location.Ref>
}

export class Service extends Context.Service<Service, Map>()("@orbit/example/LocationServiceMap") {
  static get(ref: Location.Ref) {
    return Layer.unwrap(Effect.map(Service, (locations) => locations.get(ref)))
  }
}

export const node = LayerNode.unbound(Service, Node.tags.values.global)

export const reload = Effect.fn("LocationServiceMap.reload")(function* () {
  const locations = yield* Service
  const refs = Array.from(yield* RcMap.keys(locations.rcMap))
  yield* Effect.forEach(refs, (ref) => locations.invalidate(ref), {
    discard: true,
    concurrency: "unbounded",
  })
  // Boot every replacement now and let all builds settle even if one fails.
  const results = yield* Effect.forEach(
    refs,
    (ref) => Effect.scoped(locations.contextEffect(ref)).pipe(Effect.asVoid, Effect.exit),
    { concurrency: "unbounded" },
  )
  const failure = results.find(Exit.isFailure)
  if (failure) return yield* Effect.failCause(failure.cause)
  yield* Effect.logInfo("location services reloaded", { count: refs.length })
})

/** Normalize equivalent placements before they become resource-cache keys. */
export function canonical(ref: Location.Ref) {
  return Location.Ref.make({
    directory: AbsolutePath.make(process.platform === "win32" ? path.normalize(ref.directory) : ref.directory),
    workspaceID: ref.workspaceID,
  })
}

export * as LocationServiceMap from "./location-service-map.js"
