import path from "path"
import { Effect } from "effect"
import type { Agent } from "@orbit/schema/agent"
import type { Model } from "@orbit/schema/model"
import type { Permission } from "@orbit/schema/permission"
import { Bus } from "@orbit/core/bus"
import { Location } from "@orbit/core/location"
import { LocationServiceMap } from "@orbit/core/location-service-map"
import { RelativePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { SessionEvent } from "@orbit/core/session/event"

/**
 * A top-level session as `Session.create` makes it, or, in a folder that is not trusted, as an earlier release could
 * leave one there. Core `Session` starts no session in such a folder (sweep-m6-b-trust-2), so a test of what a tool, a
 * loader or a gate does for a session of that folder gets one written as created: without the gate, without a mode and
 * without the folder's config read for it, and with no grant that would load the folder's config on the way.
 */
export const createSession = Effect.fn("createSession")(function* (input: Input) {
  const sessions = yield* Session.Service
  return yield* sessions
    .create(input)
    .pipe(Effect.catchTag("WorkspaceTrust.UntrustedError", () => written(sessions, input)))
})

type Input = {
  readonly location: Location.Ref
  readonly id?: Session.ID
  readonly title?: string
  readonly agent?: Agent.ID
  readonly model?: Model.Ref
  readonly permissions?: Permission.Ruleset
  readonly allowBypass?: boolean
}

const written = Effect.fnUntraced(function* (sessions: Session.Interface, input: Input) {
  const bus = yield* Bus.Service
  const locations = yield* LocationServiceMap.Service
  const project = (yield* Location.Service.pipe(Effect.provide(locations.get(input.location)))).project
  const sessionID = input.id ?? Session.ID.create()
  yield* bus.publish(SessionEvent.Created, {
    sessionID,
    slug: sessionID,
    version: "test",
    projectID: project.id,
    location: input.location,
    subpath: RelativePath.make(path.relative(project.directory, input.location.directory).replaceAll("\\", "/")),
    title: input.title,
    agent: input.agent,
    model: input.model,
    permissions: input.permissions,
  })
  return yield* sessions.get(sessionID).pipe(Effect.orDie)
})
