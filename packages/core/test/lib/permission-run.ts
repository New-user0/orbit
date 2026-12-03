import fs from "fs/promises"
import path from "path"
import { asc, eq } from "drizzle-orm"
import { type Context, Effect, Schema } from "effect"
import { ConfigPolicy } from "@orbit/schema/config/policy"
import { Event } from "@orbit/schema/event"
import { Permission } from "@orbit/schema/permission"
import type { Database } from "@orbit/core/database/database"
import { EventTable } from "@orbit/core/event/sql"
import type { ManagedPolicy } from "@orbit/core/managed-policy"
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

/**
 * The armed undo of a run's selection, and the stored mode, as the session's row records them. The server process that
 * armed it is left out (each server of `modeServer` is a process of its own); `armedBy` reads it.
 */
export const armed = (db: Database.Interface["db"], sessionID: Session.ID) =>
  db
    .select({ run: SessionTable.permission_run, mode: SessionTable.permission_mode })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(
      Effect.orDie,
      Effect.map((row) => {
        if (row?.run === null || row?.run === undefined) return row
        const { owner: _, ...run } = row.run
        return { ...row, run }
      }),
    )

/** The server process (`PermissionMode.Boot`) that armed the session's run, if one is armed and records it. */
export const armedBy = (db: Database.Interface["db"], sessionID: Session.ID) =>
  db
    .select({ run: SessionTable.permission_run })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(
      Effect.orDie,
      Effect.map((row) => row?.run?.owner),
    )

/**
 * A mode a run's selection can record as what its undo returns to: every mode but plan, which is never kept, and auto,
 * which the server refuses to select while nothing can decide its requests, and which the revocation pass moves a kept
 * session out of when its Location starts, so no run arms with it.
 */
type Kept = Exclude<Permission.Mode, "plan" | "auto">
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
} satisfies Record<Cell, { readonly mode: Permission.Mode; readonly allow_bypass: boolean }>

/**
 * Every cell of `undoUnderPolicy`, built from `Permission.Mode` itself, with what a test sets up and the undo it then
 * expects: `from` is the session's mode when the run arms, `allowBypass` its bypass availability, and `policy` whether
 * organization policy turns bypass off before the undo runs.
 */
export const policyCells = Permission.Mode.literals
  .filter((mode): mode is Kept => mode !== "plan" && mode !== "auto")
  .flatMap((from) =>
    [true, false].flatMap((allowBypass) => [false, true].map((policy) => ({ from, allowBypass, policy }))),
  )
  .filter((cell) => cell.from !== "bypass" || cell.allowBypass)
  .map((cell) => {
    const name =
      `${cell.from}, bypass ${cell.allowBypass ? "allowed" : "not allowed"}, ${cell.policy ? "policy turns bypass off" : "policy leaves bypass on"}` as Cell
    return { ...cell, name, revert: undoUnderPolicy[name] }
  })

/** The server's process as the root guard reads it, which a row of `refusalCells` changes while the server runs. */
export interface Host {
  platform: NodeJS.Platform
  uid: number | undefined
  env: Record<string, string | undefined>
}

/** A process that is not root, on a platform where the root guard applies, which a row can make root. */
export const host = (): Host => ({ platform: "linux", uid: 1000, env: {} })

/** What a row of `refusalCells` changes to refuse bypass, and what lifting every reason changes back. */
export interface Levers {
  readonly policy: Context.Service.Shape<typeof ManagedPolicy.Service>
  readonly host: Host
  /** The folder the server's files are under (`modeServerFiles`): the session's folder is its repository, `repo`. */
  readonly root: string
  /** Has the session's Location read its config again, when it runs. */
  readonly reload: Effect.Effect<void>
}

/**
 * Writes the project config that `folder` under the root supplies, its `orbit.json`, and has the session's Location read
 * its config again. Only `repo`'s is the config of the session's folder: the person's own config, which every Location
 * reads, is left as it is, so a statement written here applies only when the undo reads the folder it was written in.
 */
const project = (levers: Levers, folder: "repo" | "other", body: Record<string, unknown>) =>
  Effect.promise(async () => {
    await fs.mkdir(path.join(levers.root, folder), { recursive: true })
    await fs.writeFile(path.join(levers.root, folder, "orbit.json"), JSON.stringify(body))
  }).pipe(Effect.andThen(levers.reload))

const denyBypass = Schema.decodeUnknownSync(ConfigPolicy.Info)({
  action: "permission.mode",
  resource: "bypass",
  effect: "deny",
})

/**
 * Every reason the server refuses bypass for (`PermissionMode.availability`: the root guard and each managed reason),
 * each with what turns it on, and a control the root guard lets through. Auto is no row: no session is kept in auto, so
 * no run arms with it (the undo of an arming of auto is pinned directly, in mode-run-scope.test.ts). The folder's
 * statement is written in the project config of the session's own folder, which no other Location reads, and its
 * control writes the same statement in another folder's, so these rows decide which folder the undo reads.
 */
const reasons: ReadonlyArray<{
  readonly name: string
  readonly refused: boolean
  readonly off: (levers: Levers) => Effect.Effect<void>
}> = [
  {
    name: "disable_bypass_permissions in the managed settings",
    refused: true,
    off: (levers) => levers.policy.set("file", { statements: [], restrictions: { disable_bypass_permissions: true } }),
  },
  {
    name: "a permission.mode statement in the managed settings",
    refused: true,
    off: (levers) => levers.policy.set("file", { statements: [denyBypass], restrictions: {} }),
  },
  {
    name: "managed settings that cannot be read",
    refused: true,
    off: (levers) => levers.policy.set("file", { statements: [], restrictions: {}, unreadable: true }),
  },
  {
    name: "a permission.mode statement in the project config of the session's folder",
    refused: true,
    off: (levers) => project(levers, "repo", { experimental: { policies: [denyBypass] } }),
  },
  {
    name: "control: a permission.mode statement in another folder's project config",
    refused: false,
    off: (levers) => project(levers, "other", { experimental: { policies: [denyBypass] } }),
  },
  {
    name: "a server that runs as root without ORBIT_SANDBOXED",
    refused: true,
    off: (levers) =>
      Effect.sync(() => {
        levers.host.uid = 0
      }),
  },
  {
    name: "control: a server that runs as root with ORBIT_SANDBOXED=1",
    refused: false,
    off: (levers) =>
      Effect.sync(() => {
        levers.host.uid = 0
        levers.host.env = { ORBIT_SANDBOXED: "1" }
      }),
  },
]

/** Lifts every reason of `reasons`, as an organization, a person, or a restart as another user would. */
export const lift = (levers: Levers) =>
  Effect.gen(function* () {
    yield* levers.policy.set("file", { statements: [], restrictions: {} })
    yield* project(levers, "repo", {})
    yield* project(levers, "other", {})
    levers.host.uid = 1000
    levers.host.env = {}
  })

/**
 * Every reason of `reasons` against a run armed to restore bypass and one armed to restore dont-ask, both with bypass
 * available, and the undo each expects: a refused bypass is undone to default, any refusal turns bypass availability
 * off, and each control puts back both. Lifting the reason afterwards puts back nothing, so `revert` is also the state
 * after `lift`.
 */
export const refusalCells = reasons.flatMap((reason) =>
  (["bypass", "dont-ask"] as const).map((from) => ({
    name: `${from}, bypass allowed: ${reason.name}`,
    from,
    off: reason.off,
    revert: reason.refused
      ? { mode: from === "bypass" ? ("default" as const) : from, allow_bypass: false }
      : { mode: from, allow_bypass: true },
  })),
)
