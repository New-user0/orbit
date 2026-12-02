export * as PermissionMode from "./mode.js"

import { and, desc, eq, isNotNull, sql } from "drizzle-orm"
import { Context, Effect, Exit, Option, Schema } from "effect"
import { Agent } from "@orbit/schema/agent"
import type { Document } from "@orbit/schema/config"
import type { Location } from "@orbit/schema/location"
import { Permission } from "@orbit/schema/permission"
import { plain } from "@orbit/util/plain"
import type { Bus } from "../bus.js"
import { Config } from "../config.js"
import type { Database } from "../database/database.js"
import { KeyedMutex } from "../effect/keyed-mutex.js"
import type { LocationServiceMap } from "../location-service-map.js"
import type { ManagedPolicy } from "../managed-policy.js"
import { PlanMode } from "../plan-mode.js"
import type { NotFoundError } from "../session/error.js"
import { SessionEvent } from "../session/event.js"
import { SessionSchema } from "../session/schema.js"
import { SessionMessageTable, SessionTable } from "../session/sql.js"

/**
 * The permission mode is a durable fact of a top-level session: `session.permission.mode.selected` keeps it, so a
 * restart or a subagent never runs wider than the session was left. Plan is not kept as a mode. It is the plan agent,
 * and the mode kept beside it is what leaving plan returns to. A subagent session has no mode of its own and follows
 * its top-level session's at each check.
 */

export class UnavailableError extends Schema.TaggedError<UnavailableError>()("PermissionMode.UnavailableError", {
  mode: Permission.Mode,
}) {
  override get message() {
    return `The ${this.mode} permission mode is turned off by organization policy`
  }
}

export class ChildError extends Schema.TaggedError<ChildError>()("PermissionMode.ChildError", {
  sessionID: SessionSchema.ID,
}) {
  override get message() {
    return `Session ${this.sessionID} is a subagent session, which follows the mode of its top-level session`
  }
}

/** The mode a new top-level session starts in, and who chose it. */
export interface Start {
  readonly mode: Permission.Mode
  readonly allowBypass: boolean
  readonly source: "create" | "config"
}

export interface Resolved {
  /** The top-level session whose mode applies. */
  readonly root: SessionSchema.ID
  /** Its mode in force: plan while it runs as the plan agent. */
  readonly rootMode: Permission.Mode
  /** The sessions walked, from the one asked about to the root. */
  readonly chain: ReadonlyArray<SessionSchema.ID>
}

export interface Interface {
  /**
   * Selects the mode of a top-level session. Plan switches to the plan agent, and any other mode leaves it. With scope
   * "run" the selection lasts until the end of the session's busy period that follows it, when the server undoes it.
   */
  readonly select: (input: {
    readonly sessionID: SessionSchema.ID
    readonly mode: Permission.Mode
    readonly source: Permission.ModeSource
    readonly scope?: "run"
  }) => Effect.Effect<void, NotFoundError | ChildError | UnavailableError>
  /** The mode in force for any session, read now: its top-level session's. */
  readonly resolve: (sessionID: SessionSchema.ID) => Effect.Effect<Resolved, NotFoundError>
  readonly state: (sessionID: SessionSchema.ID) => Effect.Effect<Permission.ModeState, NotFoundError>
}

export class Service extends Context.Service<Service, Interface>()("@orbit/PermissionMode") {}

const isMode = Schema.is(Permission.Mode)
// One line per bad value for the life of the process, so that a long history read again does not flood the log.
const reported = new Set<string>()
// The configured mode a session could not start in, for its client to show once. Kept for the life of the process, and
// outside the Location's services, since a session's start is decided before they run.
const notices = new Map<SessionSchema.ID, string>()

/**
 * One lock per session for every change of its mode: a selection from any Location, the undo of a run's selection, and
 * policy's revocation. It belongs to the process, because the undo runs outside every Location.
 */
export const locks = KeyedMutex.makeUnsafe<SessionSchema.ID>()

/**
 * Undoes the run's selection armed on a session, when there is one: first back to the agent it ran as when that
 * selection entered or left plan, then to the mode and bypass availability it had before. The agent goes back only while
 * the session still runs as the agent the run's selection left it in, so that another client's agent switch outlives
 * the run; the mode is undone either way. Bypass is put back only while organization policy still allows it: policy that
 * turned it off during the run undoes a target of bypass to default, and bypass availability to off, as starting a
 * session does.
 */
export const revert = Effect.fn("PermissionMode.revert")(function* (
  bus: Bus.Interface,
  db: Database.Interface["db"],
  policy: Context.Service.Shape<typeof ManagedPolicy.Service>,
  sessionID: SessionSchema.ID,
) {
  yield* locks.withLock(sessionID)(
    Effect.gen(function* () {
      // Read as written and decoded here, so that an arming this build cannot read costs only its own session.
      const row = yield* db
        .select({ agent: SessionTable.agent, run: sql<string | null>`${SessionTable.permission_run}` })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)
      if (row?.run === undefined || row.run === null) return
      const restore = decodeRestore(row.run)
      if (Option.isNone(restore)) {
        yield* Effect.logWarning("unreadable run-scoped permission mode, undone to default", { sessionID })
        return yield* bus.publish(SessionEvent.PermissionModeSelected, { sessionID, mode: "default", source: "revert" })
      }
      // Decided when the undo runs, since policy can turn bypass off after the run's selection recorded its target.
      const bypassOff = policy.current().restrictions.disable_bypass_permissions === true
      const withheld = restore.value.mode === "bypass" && bypassOff
      if (withheld)
        yield* Effect.logWarning("a run's undo to bypass is turned off by organization policy, undone to default", {
          sessionID,
        })
      const undo = [
        SessionEvent.PermissionModeSelected,
        {
          sessionID,
          mode: withheld ? "default" : restore.value.mode,
          allow_bypass: restore.value.allow_bypass && !bypassOff,
          source: "revert",
        },
      ] as const
      const agent = restore.value.agent
      if (agent === undefined || !(yield* leftByRun(db, sessionID, row.agent, agent)))
        return yield* bus.publishAll([undo])
      yield* bus.publishAll([
        [
          SessionEvent.AgentSelected,
          { sessionID, agent, previous: row.agent === null ? undefined : Agent.ID.make(row.agent) },
        ],
        undo,
      ])
    }),
  )
})

// What the projector writes to `permission_run` from an arming's `restore`.
const decodeRestore = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ mode: Schema.String, allow_bypass: Schema.Boolean, agent: Schema.optional(Agent.ID) }),
  ),
)

/**
 * Whether the session still runs as the agent the run's selection left it in, which undoing that selection's agent
 * switch to `target` replaces. A selection that entered plan left it in plan. One that left plan (its `target` is plan)
 * left it in the agent leaving switched to, so the session's latest agent switch is still that one, from plan, or from
 * no agent of its own when plan was the configured default. Any later switch, through `Session.switchAgent` or a plan
 * tool, comes from the agent the run left.
 */
const leftByRun = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
  agent: string | null,
  target: Agent.ID,
) {
  if (target !== PlanMode.agent) return agent === PlanMode.agent
  const previous =
    (yield* db
      .select({ previous: sql<string | null>`json_extract(${SessionMessageTable.data}, '$.previous')` })
      .from(SessionMessageTable)
      .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, "agent-switched")))
      .orderBy(desc(SessionMessageTable.seq))
      .limit(1)
      .get()
      .pipe(Effect.orDie))?.previous ?? null
  return previous === null || previous === PlanMode.agent
})

/**
 * Undoes every run's selection still armed. A server does this when it starts, before it resumes any execution: the
 * runs that made them ended with the server that stopped.
 */
export const revertAll = Effect.fn("PermissionMode.revertAll")(function* (
  bus: Bus.Interface,
  db: Database.Interface["db"],
  policy: Context.Service.Shape<typeof ManagedPolicy.Service>,
) {
  const armed = yield* db
    .select({ id: SessionTable.id })
    .from(SessionTable)
    .where(isNotNull(SessionTable.permission_run))
    .all()
    .pipe(Effect.orDie)
  yield* Effect.forEach(armed, (row) => revert(bus, db, policy, row.id), { discard: true })
})

/** Why a top-level session started in default instead of its configured mode, when it did. */
export const notice = (sessionID: SessionSchema.ID) => notices.get(sessionID)

/** A known mode gives itself, and anything else default, with one log line naming the value and where it was found. */
export const parse = (value: string, origin: string): Effect.Effect<Permission.Mode> => {
  if (isMode(value)) return Effect.succeed(value)
  if (reported.has(value)) return Effect.succeed("default")
  reported.add(value)
  return Effect.logWarning("unknown permission mode, read as default", { value: plain(value), from: origin }).pipe(
    Effect.as("default" as const),
  )
}

/**
 * The starting mode of a new top-level session in `location`: the requested one, else the configured
 * `permission_mode`, else default. A requested mode that policy turns off fails; a configured one starts the session in
 * default instead, with one log line and a notice in `state`. A requested mode needs no config, so it is kept whatever
 * state the Location is in.
 */
export const starting = Effect.fn("PermissionMode.starting")(function* (
  locations: Context.Service.Shape<typeof LocationServiceMap.Service>,
  policy: Context.Service.Shape<typeof ManagedPolicy.Service>,
  location: Location.Ref,
  input: {
    readonly sessionID: SessionSchema.ID
    readonly requested?: Permission.Mode
    readonly allowBypass?: boolean
  },
) {
  const bypassOff = policy.current().restrictions.disable_bypass_permissions === true
  if (input.requested === "bypass" && bypassOff) return yield* new UnavailableError({ mode: "bypass" })
  const found = input.requested === undefined ? yield* configured(locations, location, input.sessionID) : undefined
  const mode = input.requested ?? found?.mode ?? "default"
  const allowBypass = (mode === "bypass" || input.allowBypass === true) && !bypassOff
  const source = found === undefined ? "create" : "config"
  if (mode !== "bypass" || !bypassOff) return { mode, allowBypass, source } satisfies Start
  notices.set(input.sessionID, "Bypass is turned off by organization policy, so the session started in default.")
  yield* Effect.logWarning("configured bypass permission mode is turned off by organization policy", {
    sessionID: input.sessionID,
    from: found?.origin,
  })
  return { mode: "default", allowBypass, source } satisfies Start
})

/**
 * The Location's configured mode and the file that set it. The config is read without starting the Location's
 * services, so creating a session runs none of them. A Location whose config cannot be read gives none, with one log
 * line; its first prompt reports why the Location failed.
 */
const configured = Effect.fn("PermissionMode.configured")(function* (
  locations: Context.Service.Shape<typeof LocationServiceMap.Service>,
  location: Location.Ref,
  sessionID: SessionSchema.ID,
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const read = yield* Effect.exit(
        locations.config?.(location) ?? locations.contextEffect(location).pipe(Effect.map(Context.get(Config.Service))),
      )
      if (Exit.isFailure(read)) {
        yield* Effect.logWarning("location config was not read, so the session starts in the default permission mode", {
          sessionID,
          directory: location.directory,
        })
        return undefined
      }
      const document = (yield* read.value.entries()).findLast(
        (entry): entry is Document => entry.type === "document" && entry.info.permission_mode !== undefined,
      )
      if (document?.info.permission_mode === undefined) return undefined
      const origin = document.path ?? `${document.scope ?? "user"} config`
      return { mode: yield* parse(document.info.permission_mode, origin), origin }
    }),
  )
})
