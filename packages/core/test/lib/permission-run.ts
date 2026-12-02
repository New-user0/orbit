import { asc, eq } from "drizzle-orm"
import { Effect, Schema } from "effect"
import { Event } from "@orbit/schema/event"
import type { Database } from "@orbit/core/database/database"
import { EventTable } from "@orbit/core/event/sql"
import type { Session } from "@orbit/core/session"
import { SessionEvent } from "@orbit/core/session/event"
import { SessionTable } from "@orbit/core/session/sql"

export const MODE_EVENT = Event.versionedType(SessionEvent.PermissionModeSelected.type, 1)
export const AGENT_EVENT = Event.versionedType(SessionEvent.AgentSelected.type, 1)
export const STARTED_EVENT = Event.versionedType(SessionEvent.Execution.Started.type, 1)
export const SUCCEEDED_EVENT = Event.versionedType(SessionEvent.Execution.Succeeded.type, 1)
export const FAILED_EVENT = Event.versionedType(SessionEvent.Execution.Failed.type, 1)
export const INTERRUPTED_EVENT = Event.versionedType(SessionEvent.Execution.Interrupted.type, 1)
export const SYNTHETIC_EVENT = Event.versionedType(SessionEvent.Synthetic.type, 1)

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
