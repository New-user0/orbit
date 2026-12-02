export * as PermissionModeNode from "./mode-node.js"

import { eq } from "drizzle-orm"
import { Effect, Layer } from "effect"
import type { Permission } from "@orbit/schema/permission"
import { makeLocationNode } from "@orbit/util/effect/app-node"
import { Agent } from "../agent.js"
import { Bus } from "../bus.js"
import { Config } from "../config.js"
import { Database } from "../database/database.js"
import { KeyedMutex } from "../effect/keyed-mutex.js"
import { ManagedPolicy } from "../managed-policy.js"
import { PlanMode } from "../plan-mode.js"
import { Plugin } from "../plugin.js"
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
  readonly agent: string | null
  readonly permission_mode: string | null
  readonly allow_bypass: boolean | null
}

// One line per session whose chain is broken, for the life of the process, so that a check at every tool call does not
// flood the log.
const broken = new Set<string>()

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
    const stored = (row: Row) => PermissionMode.parse(row.permission_mode ?? "default", `session ${row.id}`)
    // Plan is the agent the session runs as, picked as the runner picks it: once the plugins are active (the plan agent
    // is one of them), the session's own agent, else the configured default. So a session without an agent of its own
    // whose default is plan is in plan.
    const planning = Effect.fnUntraced(function* (row: Row) {
      yield* plugins.awaitActivation
      return (yield* agents.select(row.agent ?? undefined)).id === PlanMode.agent
    })
    const effective = Effect.fnUntraced(function* (row: Row) {
      return (yield* planning(row)) ? ("plan" as const) : yield* stored(row)
    })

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

    return PermissionMode.Service.of({
      select: Effect.fn("PermissionMode.select")((input) =>
        locks.withLock(input.sessionID)(
          Effect.gen(function* () {
            const row = yield* require(input.sessionID)
            if (row.parent_id !== null) return yield* new PermissionMode.ChildError({ sessionID: input.sessionID })
            if (input.mode === "bypass" && bypassOff())
              return yield* new PermissionMode.UnavailableError({ mode: "bypass" })
            const inPlan = yield* planning(row)
            if ((inPlan ? "plan" : yield* stored(row)) === input.mode) return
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
            const leave: Bus.PublishInput[] = inPlan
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

export const node = makeLocationNode({
  service: PermissionMode.Service,
  layer,
  deps: [Bus.node, Database.node, Config.node, Agent.node, Plugin.node, ManagedPolicy.node, SessionStore.node],
})
