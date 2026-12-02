export * as PermissionModeNode from "./mode-node.js"

import { eq } from "drizzle-orm"
import { Effect, Layer } from "effect"
import type { Permission } from "@orbit/schema/permission"
import { AbsolutePath } from "@orbit/schema/schema"
import type { Workspace } from "@orbit/schema/workspace"
import { Node } from "@orbit/util/effect/app-node"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Agent } from "../agent.js"
import { Bus } from "../bus.js"
import { Config } from "../config.js"
import { Database } from "../database/database.js"
import { Location } from "../location.js"
import { LocationServiceMap } from "../location-service-map.js"
import { ManagedPolicy } from "../managed-policy.js"
import { PlanMode } from "../plan-mode.js"
import { Plugin } from "../plugin.js"
import type { PersistentPty } from "../persistent-pty.js"
import { NotFoundError } from "../session/error.js"
import { SessionEvent } from "../session/event.js"
import type { SessionSchema } from "../session/schema.js"
import { SessionTable } from "../session/sql.js"
import { SessionStore } from "../session/store.js"
import { PermissionMode } from "./mode.js"

// The service's layer lives apart from `PermissionMode`, which `Session.create` imports for the starting mode, because
// it waits on the plugins, whose host imports Session.

type Row = {
  readonly id: SessionSchema.ID
  readonly parent_id: SessionSchema.ID | null
  readonly directory: string
  readonly workspace_id: Workspace.ID | null
  readonly agent: string | null
  readonly permission_mode: string | null
  readonly allow_bypass: boolean | null
}

// One line per session whose chain is broken, for the life of the process, so that a check at every tool call does not
// flood the log. A top-level session whose folder's services cannot start is kept here too, by its own ID.
const broken = new Set<string>()

// How much each mode lets through without asking, so a root whose agent is unknown never reads wider than default. Every
// mode has a place, so a new mode must be given one.
const width: Record<Permission.Mode, number> = {
  plan: 0,
  "dont-ask": 1,
  default: 2,
  "accept-edits": 3,
  auto: 4,
  bypass: 5,
}

const layer = Layer.effect(
  PermissionMode.Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const db = (yield* Database.Service).db
    const config = yield* Config.Service
    const agents = yield* Agent.Service
    const plugins = yield* Plugin.Service
    const policy = yield* ManagedPolicy.Service
    const store = yield* SessionStore.Service
    const location = yield* Location.Service
    const locations = yield* LocationServiceMap.Service
    const here = LocationServiceMap.canonical(
      Location.Ref.make({ directory: location.directory, workspaceID: location.workspaceID }),
    )

    const bypassOff = () => policy.current().restrictions.disable_bypass_permissions === true
    const find = (sessionID: SessionSchema.ID) =>
      db
        .select({
          id: SessionTable.id,
          parent_id: SessionTable.parent_id,
          directory: SessionTable.directory,
          workspace_id: SessionTable.workspace_id,
          agent: SessionTable.agent,
          permission_mode: SessionTable.permission_mode,
          allow_bypass: SessionTable.allow_bypass,
          permission_run: SessionTable.permission_run,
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
    const stored = (row: Row) => PermissionMode.parse(row.permission_mode ?? "default", `session ${row.id}`)
    // Plan is the agent the session runs as, picked as its runner picks it: with the services of the session's own
    // Location, once their plugins are active (the plan agent is one of them), the session's own agent, else that
    // Location's default. So a session without an agent of its own whose default is plan is in plan. A move changes only
    // the moved session's Location, so a child can ask from the folder its root has left: the root's folder decides.
    // When that folder's services cannot start, which agent the session runs as is unknown (undefined).
    const planning = Effect.fnUntraced(function* (row: Row) {
      const decide = Effect.gen(function* () {
        const activation = yield* Plugin.Service
        const selection = yield* Agent.Service
        yield* activation.awaitActivation
        return (yield* selection.select(row.agent ?? undefined)).id === PlanMode.agent
      })
      const ref = LocationServiceMap.canonical(
        Location.Ref.make({
          directory: AbsolutePath.make(row.directory),
          workspaceID: row.workspace_id ?? undefined,
        }),
      )
      if (ref.directory === here.directory && ref.workspaceID === here.workspaceID)
        return yield* decide.pipe(
          Effect.provideService(Plugin.Service, plugins),
          Effect.provideService(Agent.Service, agents),
        )
      return yield* decide.pipe(
        Effect.provide(locations.get(ref)),
        // An interruption of the check itself does not reach this handler, so it is not read as a failed start.
        Effect.catchCause((cause) => {
          if (broken.has(row.id)) return Effect.succeed(undefined)
          broken.add(row.id)
          return Effect.logWarning(
            "the services of a top-level session's folder did not start, read as what its row records, at most default",
            {
              sessionID: row.id,
              directory: ref.directory,
              cause,
            },
          ).pipe(Effect.as(undefined))
        }),
      )
    })
    // Whether a top-level row runs as the plan agent, and its mode in force. Every reader of a root's mode (resolve,
    // state, and select's no-op check) takes it from here. When the agent is unknown, the row reads as what it records
    // itself, never wider than default: plan when its own agent is plan, the kept mode when that is narrower (dont-ask),
    // and default for a kept accept-edits, auto or bypass.
    const inForce = Effect.fnUntraced(function* (row: Row) {
      const decided = yield* planning(row)
      if (decided === undefined) {
        if (row.agent === PlanMode.agent) return { plan: true, mode: "plan" as const }
        const kept = yield* stored(row)
        return { plan: false, mode: width[kept] < width.default ? kept : ("default" as const) }
      }
      return decided ? { plan: true, mode: "plan" as const } : { plan: false, mode: yield* stored(row) }
    })

    // The bound is the depth that subagents are admitted to, so a chain longer than that, or one that loops, was not
    // written by Orbit and reads as default.
    const climb = (
      row: Row,
      chain: ReadonlyArray<SessionSchema.ID>,
      limit: number,
    ): Effect.Effect<{ readonly root: Row; readonly mode: Permission.Mode; readonly chain: typeof chain }> =>
      Effect.gen(function* () {
        if (row.parent_id === null) return { root: row, mode: (yield* inForce(row)).mode, chain }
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

    return PermissionMode.Service.of({
      select: Effect.fn("PermissionMode.select")((input) =>
        PermissionMode.locks.withLock(input.sessionID)(
          Effect.gen(function* () {
            const row = yield* require(input.sessionID)
            if (row.parent_id !== null) return yield* new PermissionMode.ChildError({ sessionID: input.sessionID })
            if (input.mode === "bypass" && bypassOff())
              return yield* new PermissionMode.UnavailableError({ mode: "bypass" })
            // Compared with what the row records, not with a narrowed read: selecting default over a kept accept-edits
            // while the root's folder cannot start still writes default.
            const inPlan = (yield* inForce(row)).plan
            const kept = yield* stored(row)
            const armed = row.permission_run !== null
            // A run's selection is always written, to arm its undo or to keep it armed. Any other selection made while a
            // run's is armed is written too, so that it disarms the undo and the run's end does not overwrite it.
            const write = input.scope === "run" || armed
            if ((inPlan ? "plan" : kept) === input.mode && !write) return
            const enter = input.mode === "plan" && !inPlan
            const leave = inPlan && input.mode !== "plan"
            // The agent a switch comes from, named even when the session has none of its own, so that the undo of a run
            // whose selection crosses plan can go back to it.
            const previous =
              enter || leave ? (row.agent === null ? (yield* agents.select()).id : Agent.ID.make(row.agent)) : undefined
            // Leaving plan goes back to the agent the session planned from, as approving a plan does, and the kept mode
            // changes in the same commit.
            const switches: Bus.PublishInput[] = enter
              ? [[SessionEvent.AgentSelected, { sessionID: input.sessionID, agent: PlanMode.agent, previous }]]
              : leave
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
            // Plan is never kept as a mode: selecting it keeps the mode that leaving it returns to.
            const mode = input.mode === "plan" ? kept : input.mode
            // The first selection of a run records what undoing it returns to, with the agent the session runs as when
            // the selection enters or leaves plan. A re-send while armed keeps the first target.
            const restore =
              input.scope === "run" && !armed
                ? {
                    mode: kept,
                    allow_bypass: row.allow_bypass === true,
                    ...(enter ? { agent: previous } : {}),
                    ...(leave ? { agent: PlanMode.agent } : {}),
                  }
                : undefined
            const change: Bus.PublishInput[] =
              mode === kept && !write
                ? []
                : [
                    [
                      SessionEvent.PermissionModeSelected,
                      {
                        sessionID: input.sessionID,
                        mode,
                        source: input.source,
                        ...(input.scope === undefined ? {} : { scope: input.scope }),
                        ...(restore === undefined ? {} : { restore }),
                      },
                    ],
                  ]
            const [first, ...rest] = [...switches, ...change]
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
        const notice = PermissionMode.notice(walked.root.id)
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

// Typed, since the layer reads other Locations' services, whose type includes this node's. The error is the plugins'.
export const node: LayerNode.Provider<
  PermissionMode.Service,
  PersistentPty.UnavailableError,
  typeof Node.tags.values.location
> = Node.makeLocationNode({
  service: PermissionMode.Service,
  layer,
  deps: [
    Bus.node,
    Database.node,
    Config.node,
    Agent.node,
    Plugin.node,
    ManagedPolicy.node,
    SessionStore.node,
    Location.node,
    LocationServiceMap.node,
  ],
})
