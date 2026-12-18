export * as SessionMove from "./move.js"

import type { Session } from "@orbit/schema/session"
import { makeGlobalNode } from "@orbit/util/effect/app-node"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { LinkShare } from "@orbit/util/link-share"
import { Cause, Context, Effect, Layer, Schema } from "effect"
import path from "path"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { FileAccess } from "../file-access.js"
import { Instance } from "../instance/service.js"
import { Location } from "../location.js"
import { LocationServiceMap } from "../location-service-map.js"
import { Project } from "../project.js"
import { ProjectTrust } from "../project-trust.js"
import { AbsolutePath, RelativePath } from "../schema.js"
import { WorkspaceTrust } from "../workspace-trust.js"
import { NotFoundError } from "./error.js"
import { SessionEvent } from "./event.js"
import { SessionExecution } from "./execution.js"
import { SessionInbox } from "./inbox.js"
import { SessionMessage } from "./message.js"
import { SessionProjector } from "./projector.js"
import { SessionRevert } from "./revert.js"
import { SessionRunner } from "./runner/index.js"
import { SessionStore } from "./store.js"

export class DestinationNotFoundError extends Schema.TaggedError<DestinationNotFoundError>()(
  "Session.DestinationNotFoundError",
  { directory: AbsolutePath },
) {}

export class DestinationNotDirectoryError extends Schema.TaggedError<DestinationNotDirectoryError>()(
  "Session.DestinationNotDirectoryError",
  { directory: AbsolutePath },
) {}

export class DestinationUnavailableError extends Schema.TaggedError<DestinationUnavailableError>()(
  "Session.DestinationUnavailableError",
  { directory: AbsolutePath },
) {}

export interface Interface {
  /**
   * The folder a move of `sessionID` to `directory` goes to, read from that session's folder as `move` reads it, once it
   * is known to be a folder whose project is trusted. The model's `session_move` asks about this folder and then moves
   * to it, so the folder asked about is the folder moved to (class 3). A share or a device, named or reached through a
   * link, is refused as unavailable before anything reads it (class 4).
   */
  readonly destination: (
    sessionID: Session.ID,
    directory: string,
  ) => Effect.Effect<
    AbsolutePath,
    | NotFoundError
    | DestinationNotFoundError
    | DestinationNotDirectoryError
    | DestinationUnavailableError
    | WorkspaceTrust.UntrustedError
  >
  readonly move: (input: {
    sessionID: Session.ID
    directory: AbsolutePath
    workspaceID?: Location.Ref["workspaceID"]
    delivery?: SessionInbox.Delivery
  }) => Effect.Effect<
    void,
    | NotFoundError
    | DestinationNotFoundError
    | DestinationNotDirectoryError
    | DestinationUnavailableError
    | WorkspaceTrust.UntrustedError
  >
}

export class Service extends Context.Service<Service, Interface>()("@orbit/SessionMove") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const projects = yield* Project.Service
    const locations = yield* LocationServiceMap.Service
    const store = yield* SessionStore.Service
    const execution = yield* SessionExecution.Service
    const instances = yield* Instance.Service
    const admission = yield* SessionInbox.Service
    const database = yield* Database.Service
    const bus = yield* Bus.Service
    const trust = yield* WorkspaceTrust.Service

    const get = Effect.fn("SessionMove.get")(function* (sessionID: Session.ID) {
      const session = yield* store.get(sessionID)
      if (!session) return yield* new NotFoundError({ sessionID })
      return session
    })

    const checked = Effect.fnUntraced(function* (session: Session.Info, input: string) {
      // The destination is read from the session's own folder, whoever asks (a route, a plugin, the model's tool), and
      // that one value is both the folder checked below and the folder the session moves to (class 3).
      const directory = FileAccess.resolveNamed(session.location.directory, input.trim(), global.home)
      if (directory === undefined) return yield* new DestinationNotFoundError({ directory: AbsolutePath.make(input) })
      // A share or a device connects to its host, with the person's credentials, when anything reads it, so one named
      // or reached through a link is refused before the stat below or the project walk read it. Only the links on the
      // way are read, which touches no share (class 4).
      if (yield* LinkShare.blocked(fs, directory)) return yield* new DestinationUnavailableError({ directory })
      const info = yield* fs.stat(directory).pipe(Effect.orElseSucceed(() => undefined))
      if (!info) return yield* new DestinationNotFoundError({ directory })
      if (info.type !== "Directory") return yield* new DestinationNotDirectoryError({ directory })
      // The session goes on in the folder it moves to, so that folder's project has to be trusted, decided as for any
      // Location there: by its canonical folder. That is read from the files alone (`ProjectTrust.decidedBy`) before
      // the project is resolved, because resolving writes the project row the Open dialog lists and its working-tree
      // rows, so a refused move leaves nothing behind (trust-first, classes 3 and 12).
      const state = yield* trust.status(yield* ProjectTrust.decidedBy(fs, directory))
      if (!state.trusted)
        return yield* new WorkspaceTrust.UntrustedError({ directory: state.directory, persistent: state.persistent })
      // A repository git names beyond what the files settled is used only when its folder is trusted in its own right
      // (`GitAccess.check`), so the project resolved now is covered too.
      return { directory, project: yield* projects.resolve(directory) }
    })

    const resolveDestination = Effect.fn("SessionMove.resolveDestination")(function* (
      session: Session.Info,
      input: Parameters<Interface["move"]>[0],
    ) {
      const found = yield* checked(session, input.directory)
      const directory = found.directory
      const destination: SessionInbox.MovePayload = {
        location: Location.Ref.make({ directory, workspaceID: input.workspaceID }),
        projectID: found.project.id,
        subpath: RelativePath.make(path.relative(found.project.directory, directory).replaceAll("\\", "/")),
      }
      yield* locations.contextEffect(destination.location).pipe(
        Effect.scoped,
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause)
          return Effect.logWarning("session move destination unavailable", { directory, cause }).pipe(
            Effect.andThen(Effect.fail(new DestinationUnavailableError({ directory }))),
          )
        }),
      )
      return destination
    })

    const sourceUnavailable = Effect.fn("SessionMove.sourceUnavailable")(function* (session: Session.Info) {
      if (yield* execution.isActive(session.id)) return false
      if (!(yield* fs.isDir(session.location.directory))) return true
      return yield* SessionRunner.Service.pipe(
        instances.provide(session),
        Effect.as(false),
        Effect.catchCause((cause) => (Cause.hasInterrupts(cause) ? Effect.failCause(cause) : Effect.succeed(true))),
      )
    })

    return Service.of({
      destination: Effect.fn("SessionMove.destination")(function* (sessionID, directory) {
        return (yield* checked(yield* get(sessionID), directory)).directory
      }),
      move: Effect.fn("SessionMove.move")(function* (input) {
        const session = yield* get(input.sessionID)
        const destination = yield* resolveDestination(session, input)
        // Probe outside the inbox lock so cancellation remains available during initialization.
        const unavailable = yield* sourceUnavailable(session)
        const item = SessionInbox.Item.make({
          type: "move",
          payload: destination,
          delivery: input.delivery ?? "steer",
        })
        yield* SessionInbox.serialized(
          input.sessionID,
          Effect.gen(function* () {
            const latest = yield* get(input.sessionID)
            // A staged revert is committed first, as a prompt commits it: its stored tree and paths belong to the folder
            // the session leaves, so a redo from the destination could only hand git another repository's tree.
            if (latest.revert) yield* SessionRevert.commit(bus, latest)
            // Only recover the placement we probed; active runners retain their step-boundary handoff.
            if (
              unavailable &&
              latest.location.directory === session.location.directory &&
              latest.location.workspaceID === session.location.workspaceID &&
              !(yield* execution.isActive(input.sessionID))
            ) {
              const cancellations = (yield* SessionInbox.moveIDs(database.db, input.sessionID)).map(
                (item) => [SessionEvent.InboxCancelled, { sessionID: input.sessionID, inboxID: item.id }] as const,
              )
              const moved = [SessionEvent.Moved, { sessionID: input.sessionID, ...destination }] as const
              const first = cancellations[0]
              if (!first) return yield* bus.publish(...moved).pipe(Effect.asVoid)
              return yield* bus.publishAll([first, ...cancellations.slice(1), moved])
            }
            yield* admission
              .admit({
                id: SessionMessage.ID.create(),
                sessionID: input.sessionID,
                item,
              })
              .pipe(Effect.orDie)
          }),
        )
        yield* execution.wake(input.sessionID)
      }),
    })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [
    FSUtil.node,
    Global.node,
    Project.node,
    WorkspaceTrust.node,
    LocationServiceMap.node,
    SessionStore.node,
    SessionExecution.node,
    Instance.node,
    SessionInbox.node,
    Database.node,
    Bus.node,
    SessionProjector.node,
  ],
})
