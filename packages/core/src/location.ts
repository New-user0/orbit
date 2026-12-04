import { Context, Effect, Layer, Schema } from "effect"
import { Info, Ref, response } from "@orbit/schema/location"
import { FSUtil } from "@orbit/util/fs-util"
import { Project } from "./project.js"
import { AbsolutePath } from "./schema.js"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { makeLocationNode, tags } from "@orbit/util/effect/app-node"

export * as Location from "./location.js"

export { Info, Ref, response }

export interface Interface extends Info {
  readonly vcs?: Project.Vcs
  /** The project ID this folder had before trust, the one its sessions and memory notes move from. */
  readonly previousProjectID?: Project.ID
}

export class Service extends Context.Service<Service, Interface>()("@orbit/Location") {}

/** A folder named for a Location that is not absolute, or that no file system takes. */
export class InvalidDirectoryError extends Schema.TaggedError<InvalidDirectoryError>()(
  "Location.InvalidDirectoryError",
  { directory: Schema.String, reason: Schema.String },
) {}

/**
 * The folder a Location names, checked where the name comes in. Whoever reads a name that is not absolute reads it from
 * a folder of their own, which for a server or a host is not the person's, so such a name is refused rather than
 * resolved (class 3). A name the disk refuses for a reason other than not being there, such as one too long for it, is
 * refused too, so nothing past this check has to decide what it means (class 7). A folder that is not there yet is a
 * valid name. The name is returned as it was given.
 */
export const directory = Effect.fn("Location.directory")(function* (input: string) {
  if (!FSUtil.fullyAbsolute(input))
    return yield* new InvalidDirectoryError({ directory: input, reason: "not an absolute path" })
  const fs = yield* FSUtil.Service
  yield* fs.realPath(input).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.void),
    Effect.mapError(() => new InvalidDirectoryError({ directory: input, reason: "not a name a file system takes" })),
  )
  return AbsolutePath.make(input)
})

export const node = LayerNode.unbound(Service, tags.values.location)

const layer = (ref: Ref) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const project = yield* Project.Service
      const resolved = yield* project.resolve(ref.directory)
      return Service.of({
        directory: ref.directory,
        workspaceID: ref.workspaceID,
        project: { id: resolved.id, directory: resolved.directory, canonical: resolved.canonical },
        vcs: resolved.vcs,
        previousProjectID: resolved.previous,
      })
    }),
  )

export const boundNode = (ref: Ref) =>
  makeLocationNode({
    service: Service,
    layer: layer(ref),
    deps: [Project.node],
  })
