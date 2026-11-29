import { Location } from "@orbit/core/location"
import { LocationServiceMap } from "@orbit/core/location-services"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { InvalidRequestError } from "@orbit/protocol/errors"
import { FSUtil } from "@orbit/util/fs-util"
import { Effect, Layer, Schema } from "effect"
import { HttpServerRequest } from "effect/unstable/http"
import { HttpApiMiddleware } from "effect/unstable/httpapi"
import { missingSession } from "./handlers/session-error"

export type LocationServices = Layer.Success<ReturnType<(typeof LocationServiceMap.Service)["get"]>>

export class LocationMiddleware extends HttpApiMiddleware.Service<LocationMiddleware, { provides: LocationServices }>()(
  "@orbit/HttpApiLocation",
  { error: InvalidRequestError },
) {}

export function response<A, E, R>(data: Effect.Effect<A, E, R>) {
  return Effect.gen(function* () {
    const location = yield* Location.Service
    return {
      location: new Location.Info({
        directory: location.directory,
        project: location.project,
      }),
      data: yield* data,
    }
  })
}

const decodeSessionID = Schema.decodeUnknownEffect(Session.ID)

export const sessionInfo = Effect.fnUntraced(function* (sessions: Session.Interface, sessionID: unknown) {
  const id = yield* decodeSessionID(sessionID).pipe(
    Effect.mapError(() => new InvalidRequestError({ message: "Invalid session ID", field: "sessionID" })),
  )
  return yield* sessions.get(id).pipe(Effect.catchTag("Session.NotFoundError", missingSession))
})

/**
 * The folder a request names for a Location, checked once here. The server's own working folder is no base for a name
 * that is not absolute, so such a name, and one no file system takes, is refused with a 400 (class 3, class 13).
 */
export const locationDirectory = (fs: FSUtil.Interface, directory: string) =>
  Location.directory(directory).pipe(
    Effect.provideService(FSUtil.Service, fs),
    Effect.mapError(
      (error) =>
        new InvalidRequestError({
          message: `Invalid location directory: ${error.reason}`,
          field: "location.directory",
        }),
    ),
  )

/**
 * The Location a request names in its query or its `x-orbit-directory` header. A request that names none gets the
 * server's default Location, the folder it was started in.
 */
export const requestRef = Effect.fnUntraced(function* (
  fs: FSUtil.Interface,
  request: HttpServerRequest.HttpServerRequest,
) {
  const query = new URL(request.url, "http://localhost").searchParams
  const header = request.headers["x-orbit-directory"]
  const named = query.get("location[directory]") ?? (header === undefined ? undefined : decode(header))
  return Location.Ref.make({
    directory: named === undefined ? AbsolutePath.make(process.cwd()) : yield* locationDirectory(fs, named),
  })
})

function decode(input: string) {
  try {
    return decodeURIComponent(input)
  } catch {
    return input
  }
}

export const layer = Layer.effect(
  LocationMiddleware,
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    const fs = yield* FSUtil.Service
    return LocationMiddleware.of((effect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        return yield* effect.pipe(Effect.provide(locations.get(yield* requestRef(fs, request))))
      }),
    )
  }),
)
