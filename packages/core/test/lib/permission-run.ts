import { asc, eq } from "drizzle-orm"
import { Effect, Schema } from "effect"
import { Event } from "@orbit/schema/event"
import type { Permission } from "@orbit/schema/permission"
import type { Database } from "@orbit/core/database/database"
import { EventTable } from "@orbit/core/event/sql"
import type { PermissionMode } from "@orbit/core/permission/mode"
import type { Session } from "@orbit/core/session"
import { SessionEvent } from "@orbit/core/session/event"
import { SessionTable } from "@orbit/core/session/sql"

// permissions-5b-p3 adds `scope: "run"` to `PermissionMode.select`. Until then `runSelect` types what the tests call, so
// that the package typechecks on the test branch while every test still fails there: on the base `select` drops the
// scope, so nothing is armed and nothing is undone. The builder replaces `runSelect(modes)` with `modes.select` once the
// field exists.

export type RunSelect = (input: {
  readonly sessionID: Session.ID
  readonly mode: Permission.Mode
  readonly source: Permission.ModeSource
  readonly scope?: "run"
}) => Effect.Effect<void, unknown>

/** `select`, with the run scope. */
export const runSelect = (modes: PermissionMode.Interface): RunSelect => modes.select

export const MODE_EVENT = Event.versionedType(SessionEvent.PermissionModeSelected.type, 1)
export const AGENT_EVENT = Event.versionedType(SessionEvent.AgentSelected.type, 1)
export const STARTED_EVENT = Event.versionedType(SessionEvent.Execution.Started.type, 1)

const isModeData = Schema.is(SessionEvent.PermissionModeSelected.data)

/** Whether a published event is the server undoing a run's selection. */
export const isRevert = (event: Event.Payload) =>
  event.type === SessionEvent.PermissionModeSelected.type && isModeData(event.data) && event.data.source === "revert"

/** The session's durable events in order, with their sequence numbers. */
export const eventRows = (db: Database.Interface["db"], sessionID: Session.ID) =>
  db
    .select({ seq: EventTable.seq, type: EventTable.type, data: EventTable.data })
    .from(EventTable)
    .where(eq(EventTable.aggregate_id, sessionID))
    .orderBy(asc(EventTable.seq))
    .all()
    .pipe(Effect.orDie)

/** The mode selections recorded for the session, in order. */
export const modeEvents = (db: Database.Interface["db"], sessionID: Session.ID) =>
  eventRows(db, sessionID).pipe(
    Effect.map((rows) => rows.filter((row) => row.type === MODE_EVENT).map((row) => row.data)),
  )

/** The armed undo of a run's selection, and the stored mode, as the session's row records them. */
export const armed = (db: Database.Interface["db"], sessionID: Session.ID) =>
  db
    .select({ run: SessionTable.permission_run, mode: SessionTable.permission_mode })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(Effect.orDie)
