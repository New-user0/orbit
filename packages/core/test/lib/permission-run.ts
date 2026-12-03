import { asc, eq } from "drizzle-orm"
import { Effect, Schema } from "effect"
import { Event } from "@orbit/schema/event"
import { Permission } from "@orbit/schema/permission"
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

/** A mode a run's selection can record as what its undo returns to: every mode but plan, which is never kept. */
type Kept = Exclude<Permission.Mode, "plan">
type Cell = Exclude<
  `${Kept}, bypass ${"allowed" | "not allowed"}, ${"policy leaves bypass on" | "policy turns bypass off"}`,
  `bypass, bypass not allowed, ${string}`
>

/**
 * What the undo of a run writes, by the restore target its arming recorded (the mode, and whether bypass could be
 * selected) and by whether organization policy turned bypass off before the undo ran. It is keyed by every cell, so a
 * new mode fails the type check until its rows are written here, and both doors that undo a run, the end of a busy
 * period and startup recovery, run every row: only a target of bypass becomes default, and availability is off
 * whenever policy turned bypass off.
 */
const undoUnderPolicy = {
  "default, bypass allowed, policy leaves bypass on": { mode: "default", allow_bypass: true },
  "default, bypass allowed, policy turns bypass off": { mode: "default", allow_bypass: false },
  "default, bypass not allowed, policy leaves bypass on": { mode: "default", allow_bypass: false },
  "default, bypass not allowed, policy turns bypass off": { mode: "default", allow_bypass: false },
  "accept-edits, bypass allowed, policy leaves bypass on": { mode: "accept-edits", allow_bypass: true },
  "accept-edits, bypass allowed, policy turns bypass off": { mode: "accept-edits", allow_bypass: false },
  "accept-edits, bypass not allowed, policy leaves bypass on": { mode: "accept-edits", allow_bypass: false },
  "accept-edits, bypass not allowed, policy turns bypass off": { mode: "accept-edits", allow_bypass: false },
  "bypass, bypass allowed, policy leaves bypass on": { mode: "bypass", allow_bypass: true },
  "bypass, bypass allowed, policy turns bypass off": { mode: "default", allow_bypass: false },
  "dont-ask, bypass allowed, policy leaves bypass on": { mode: "dont-ask", allow_bypass: true },
  "dont-ask, bypass allowed, policy turns bypass off": { mode: "dont-ask", allow_bypass: false },
  "dont-ask, bypass not allowed, policy leaves bypass on": { mode: "dont-ask", allow_bypass: false },
  "dont-ask, bypass not allowed, policy turns bypass off": { mode: "dont-ask", allow_bypass: false },
  "auto, bypass allowed, policy leaves bypass on": { mode: "auto", allow_bypass: true },
  "auto, bypass allowed, policy turns bypass off": { mode: "auto", allow_bypass: false },
  "auto, bypass not allowed, policy leaves bypass on": { mode: "auto", allow_bypass: false },
  "auto, bypass not allowed, policy turns bypass off": { mode: "auto", allow_bypass: false },
} satisfies Record<Cell, { readonly mode: Permission.Mode; readonly allow_bypass: boolean }>

/**
 * Every cell of `undoUnderPolicy`, built from `Permission.Mode` itself, with what a test sets up and the undo it then
 * expects: `from` is the session's mode when the run arms, `allowBypass` its bypass availability, and `policy` whether
 * organization policy turns bypass off before the undo runs.
 */
export const policyCells = Permission.Mode.literals
  .filter((mode): mode is Kept => mode !== "plan")
  .flatMap((from) =>
    [true, false].flatMap((allowBypass) => [false, true].map((policy) => ({ from, allowBypass, policy }))),
  )
  .filter((cell) => cell.from !== "bypass" || cell.allowBypass)
  .map((cell) => {
    const name =
      `${cell.from}, bypass ${cell.allowBypass ? "allowed" : "not allowed"}, ${cell.policy ? "policy turns bypass off" : "policy leaves bypass on"}` as Cell
    return { ...cell, name, revert: undoUnderPolicy[name] }
  })
