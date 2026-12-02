export * as PermissionMode from "./mode.js"

import { eq } from "drizzle-orm"
import { Context, Effect, Exit, Layer, Schema } from "effect"
import type { Document } from "@orbit/schema/config"
import type { Location } from "@orbit/schema/location"
import { Permission } from "@orbit/schema/permission"
import { makeLocationNode } from "@orbit/util/effect/app-node"
import { plain } from "@orbit/util/plain"
import { Agent } from "../agent.js"
import { Bus } from "../bus.js"
import { Config } from "../config.js"
import { Database } from "../database/database.js"
import { KeyedMutex } from "../effect/keyed-mutex.js"
import type { LocationServiceMap } from "../location-service-map.js"
import { ManagedPolicy } from "../managed-policy.js"
import { PlanMode } from "../plan-mode.js"
import { NotFoundError } from "../session/error.js"
import { SessionEvent } from "../session/event.js"
import { SessionSchema } from "../session/schema.js"
import { SessionTable } from "../session/sql.js"
import { SessionStore } from "../session/store.js"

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
  /** Selects the mode of a top-level session. Plan switches to the plan agent, and any other mode leaves it. */
  readonly select: (input: {
    readonly sessionID: SessionSchema.ID
    readonly mode: Permission.Mode
    readonly source: Permission.ModeSource
  }) => Effect.Effect<void, NotFoundError | ChildError | UnavailableError>
  /** The mode in force for any session, read now: its top-level session's. */
  readonly resolve: (sessionID: SessionSchema.ID) => Effect.Effect<Resolved, NotFoundError>
  readonly state: (sessionID: SessionSchema.ID) => Effect.Effect<Permission.ModeState, NotFoundError>
}

export class Service extends Context.Service<Service, Interface>()("@orbit/PermissionMode") {}

const isMode = Schema.is(Permission.Mode)
// One line per bad value, and per session whose chain is broken, for the life of the process, so that a long history
// read again, or a check at every tool call, does not flood the log.
const reported = new Set<string>()
const broken = new Set<string>()
// The configured mode a session could not start in, for its client to show once. Kept for the life of the process, and
// outside the Location's services, since a session's start is decided before they run.
const notices = new Map<SessionSchema.ID, string>()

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
 * default instead, with one log line and a notice in `state`. The config is read without starting the Location's
 * services, so creating a session runs none of them. A Location whose config cannot be read starts its session in
 * default with one log line, as it was created before modes existed; its first prompt reports why the Location failed.
 */
export const starting = Effect.fn("PermissionMode.starting")(function* (
  locations: Context.Service.Shape<typeof LocationServiceMap.Service>,
  policy: Context.Service.Shape<typeof ManagedPolicy.Service>,
  location: Location.Ref,
  input: StartInput,
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const read = yield* Effect.exit(
        locations.config?.(location) ?? locations.contextEffect(location).pipe(Effect.map(Context.get(Config.Service))),
      )
      if (Exit.isSuccess(read)) return yield* initial(read.value, policy, input)
      yield* Effect.logWarning(
        "location services did not start, so the session starts in the default permission mode",
        {
          sessionID: input.sessionID,
          directory: location.directory,
        },
      )
      return { mode: "default", allowBypass: false, source: "create" } satisfies Start
    }),
  )
})

type StartInput = {
  readonly sessionID: SessionSchema.ID
  readonly requested?: Permission.Mode
  readonly allowBypass?: boolean
}

const initial = Effect.fn("PermissionMode.initial")(function* (
  config: Context.Service.Shape<typeof Config.Service>,
  policy: Context.Service.Shape<typeof ManagedPolicy.Service>,
  input: StartInput,
) {
  const bypassOff = policy.current().restrictions.disable_bypass_permissions === true
  if (input.requested === "bypass" && bypassOff) return yield* new UnavailableError({ mode: "bypass" })
  const found = input.requested === undefined ? yield* configured(config) : undefined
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

const configured = Effect.fn("PermissionMode.configured")(function* (
  config: Context.Service.Shape<typeof Config.Service>,
) {
  const document = (yield* config.entries()).findLast(
    (entry): entry is Document => entry.type === "document" && entry.info.permission_mode !== undefined,
  )
  if (document?.info.permission_mode === undefined) return undefined
  const origin = document.path ?? `${document.scope ?? "user"} config`
  return { mode: yield* parse(document.info.permission_mode, origin), origin }
})

type Row = {
  readonly id: SessionSchema.ID
  readonly parent_id: SessionSchema.ID | null
  readonly agent: string | null
  readonly permission_mode: string | null
  readonly allow_bypass: boolean | null
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const db = (yield* Database.Service).db
    const config = yield* Config.Service
    const agents = yield* Agent.Service
    const policy = yield* ManagedPolicy.Service
    const store = yield* SessionStore.Service
    const locks = KeyedMutex.makeUnsafe<SessionSchema.ID>()

    const bypassOff = () => policy.current().restrictions.disable_bypass_permissions === true
    const find = (sessionID: SessionSchema.ID) =>
      db
        .select({
          id: SessionTable.id,
          parent_id: SessionTable.parent_id,
          agent: SessionTable.agent,
          permission_mode: SessionTable.permission_mode,
          allow_bypass: SessionTable.allow_bypass,
        })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)
    const require = Effect.fn("PermissionMode.require")(function* (sessionID: SessionSchema.ID) {
      const row = yield* find(sessionID)
      if (row === undefined) return yield* new NotFoundError({ sessionID })
      return row
    })
    const stored = (row: Row) => parse(row.permission_mode ?? "default", `session ${row.id}`)
    const effective = (row: Row) => (row.agent === PlanMode.agent ? Effect.succeed("plan" as const) : stored(row))

    // The bound is the depth that subagents are admitted to, so a chain longer than that, or one that loops, was not
    // written by Orbit and reads as default.
    const climb = (
      row: Row,
      chain: ReadonlyArray<SessionSchema.ID>,
      limit: number,
    ): Effect.Effect<{ readonly root: Row; readonly mode: Permission.Mode; readonly chain: typeof chain }> =>
      Effect.gen(function* () {
        if (row.parent_id === null) return { root: row, mode: yield* effective(row), chain }
        const parent = chain.length > limit ? undefined : yield* find(row.parent_id)
        if (parent !== undefined) return yield* climb(parent, [...chain, parent.id], limit)
        if (!broken.has(chain[0])) {
          broken.add(chain[0])
          yield* Effect.logWarning("session parent chain does not reach a top-level session, read as default", {
            chain: chain.join(" > "),
            parent: row.parent_id,
          })
        }
        return { root: row, mode: "default" as const, chain }
      })
    const walk = Effect.fn("PermissionMode.walk")(function* (sessionID: SessionSchema.ID) {
      const row = yield* require(sessionID)
      return yield* climb(row, [row.id], Config.experimental(yield* config.entries(), "subagent_depth") ?? 1)
    })

    return Service.of({
      select: Effect.fn("PermissionMode.select")((input) =>
        locks.withLock(input.sessionID)(
          Effect.gen(function* () {
            const row = yield* require(input.sessionID)
            if (row.parent_id !== null) return yield* new ChildError({ sessionID: input.sessionID })
            if (input.mode === "bypass" && bypassOff()) return yield* new UnavailableError({ mode: "bypass" })
            if ((yield* effective(row)) === input.mode) return
            const previous = row.agent === null ? undefined : Agent.ID.make(row.agent)
            if (input.mode === "plan") {
              yield* bus.publish(SessionEvent.AgentSelected, {
                sessionID: input.sessionID,
                agent: PlanMode.agent,
                previous,
              })
              return
            }
            // Leaving plan goes back to the agent the session planned from, as approving a plan does, and the kept mode
            // changes in the same commit.
            const leave: Bus.PublishInput[] =
              row.agent === PlanMode.agent
                ? [
                    [
                      SessionEvent.AgentSelected,
                      {
                        sessionID: input.sessionID,
                        agent: yield* PlanMode.exitAgent(store, agents, input.sessionID).pipe(Effect.orDie),
                        previous,
                      },
                    ],
                  ]
                : []
            const change: Bus.PublishInput[] =
              (yield* stored(row)) === input.mode
                ? []
                : [
                    [
                      SessionEvent.PermissionModeSelected,
                      { sessionID: input.sessionID, mode: input.mode, source: input.source },
                    ],
                  ]
            const [first, ...rest] = [...leave, ...change]
            if (first !== undefined) yield* bus.publishAll([first, ...rest])
          }),
        ),
      ),
      resolve: Effect.fn("PermissionMode.resolve")(function* (sessionID) {
        const walked = yield* walk(sessionID)
        return { root: walked.root.id, rootMode: walked.mode, chain: walked.chain }
      }),
      state: Effect.fn("PermissionMode.state")(function* (sessionID) {
        const walked = yield* walk(sessionID)
        const notice = notices.get(walked.root.id)
        return {
          mode: walked.mode,
          root: walked.root.id,
          allow_bypass: walked.root.allow_bypass === true,
          ...(notice === undefined ? {} : { notice }),
        }
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Bus.node, Database.node, Config.node, Agent.node, ManagedPolicy.node, SessionStore.node],
})
