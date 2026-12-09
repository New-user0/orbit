import { Session } from "@orbit/core/session"
import type { Snapshot } from "@orbit/core/snapshot"
import { InvalidRequestError, MessageNotFoundError, SessionNotFoundError, UnknownError } from "@orbit/protocol/errors"
import { Effect } from "effect"
import { untrustedFolder } from "./trust-error"

export function missingSession(error: Session.NotFoundError) {
  return new SessionNotFoundError({
    sessionID: error.sessionID,
    message: `Session not found: ${error.sessionID}`,
  })
}

/**
 * A session move's failures as the `session.move` route answers them. The embedded SDK host maps its own moves with this
 * too, so a caller meets the same typed errors through either transport (class 13).
 */
export const moveFailures = <A, R>(effect: Effect.Effect<A, MoveFailure, R>) =>
  effect.pipe(
    Effect.catchTag("Session.NotFoundError", (error) => Effect.fail(missingSession(error))),
    Effect.catchTag("WorkspaceTrust.UntrustedError", (error) => Effect.fail(untrustedFolder(error))),
    Effect.catchTag("Session.DestinationNotFoundError", (error) =>
      Effect.fail(new InvalidRequestError({ message: `Directory does not exist: ${error.directory}` })),
    ),
    Effect.catchTag("Session.DestinationNotDirectoryError", (error) =>
      Effect.fail(new InvalidRequestError({ message: `Not a directory: ${error.directory}` })),
    ),
    Effect.catchTag("Session.DestinationUnavailableError", (error) =>
      Effect.fail(new InvalidRequestError({ message: `Directory is unavailable: ${error.directory}` })),
    ),
  )

type MoveFailure = Effect.Error<ReturnType<Session.Interface["move"]>>

export function missingMessage(error: Session.MessageNotFoundError) {
  return new MessageNotFoundError({
    sessionID: error.sessionID,
    messageID: error.messageID,
    message: `Message not found: ${error.messageID}`,
  })
}

export function failedMessageDecode(error: Session.MessageDecodeError) {
  const ref = `err_${crypto.randomUUID().slice(0, 8)}`
  return Effect.logError("failed to decode session message").pipe(
    Effect.annotateLogs({ ref, sessionID: error.sessionID, messageID: error.messageID }),
    Effect.andThen(
      Effect.fail(new UnknownError({ message: "Unexpected server error. Check server logs for details.", ref })),
    ),
  )
}

/** Snapshot repositories are host state clients cannot repair, so surface only a log reference. */
export function failedSnapshot(operation: string, sessionID: Session.ID) {
  return (error: Snapshot.Error) => {
    const ref = `err_${crypto.randomUUID().slice(0, 8)}`
    return Effect.logError(`failed to ${operation}`, { cause: error }).pipe(
      Effect.annotateLogs({ ref, sessionID }),
      Effect.andThen(
        Effect.fail(new UnknownError({ message: "Unexpected server error. Check server logs for details.", ref })),
      ),
    )
  }
}
