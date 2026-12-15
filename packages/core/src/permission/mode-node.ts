export * as PermissionModeNode from "./mode-node.js"

import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm"
import { Effect, Layer, Stream } from "effect"
import { Event } from "@orbit/schema/config"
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
import { SessionRoot } from "../session/root.js"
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

// One line per top-level session whose folder's services cannot start, for the life of the process, so that a check at
// every tool call does not flood the log.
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
    const host = yield* PermissionMode.Probe
    const boot = (yield* PermissionMode.Boot).id
    const undo = { bus, db, policy, host, locations }

    // Read at the moment of each check, so a select made after policy changed is decided by the new policy even before
    // the change is delivered here.
    const unavailable = Effect.fnUntraced(function* (mode: Permission.Mode, row: Row) {
      return PermissionMode.availability(mode, {
        process: host,
        policy: policy.current(),
        entries: yield* config.entries(),
        allowBypass: row.allow_bypass === true,
      })
    })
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
    // A top-level row's mode in force, decided with the services of its own Location. Plan is the agent the session runs
    // as, picked as its runner picks it: once their plugins are active (the plan agent is one of them), the session's own
    // agent, else that Location's default. So a session without an agent of its own whose default is plan is in plan.
    // Otherwise the kept mode is in force only while that Location could select it now, decided as select decides it
    // (the root guard and policy, read at this check) but for whether the session was given bypass, and default when it
    // could not. So however a root came to keep a mode its Location refuses (a move into it, a policy change not
    // delivered yet, leaving plan), it never runs wider than that Location allows; the revocation pass below then
    // records the move. A move changes only the moved session's Location, so a child can ask from the folder its root
    // has left: the root's folder decides. The policy and that folder's config entries it read come back with the mode,
    // so a read of the state lists the modes from the same folder as the mode in force (class 3). When that folder's
    // services cannot start, the mode is unknown (undefined).
    const deciding = Effect.fnUntraced(function* (row: Row) {
      const decide = Effect.gen(function* () {
        const activation = yield* Plugin.Service
        const selection = yield* Agent.Service
        const settings = yield* Config.Service
        yield* activation.awaitActivation
        const plan = (yield* selection.select(row.agent ?? undefined)).id === PlanMode.agent
        const read = { policy: policy.current(), entries: yield* settings.entries() }
        if (plan) return { plan: true, mode: "plan" as const, read }
        const kept = yield* stored(row)
        const refused = PermissionMode.availability(kept, { process: host, ...read, allowBypass: true })
        return { plan: false, mode: refused === undefined ? kept : "default", read }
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
          Effect.provideService(Config.Service, config),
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
    // state, and select's no-op check) takes it from here. When the root's Location cannot decide, the row reads as what
    // it records itself, never wider than default: plan when its own agent is plan, the kept mode when that is narrower
    // (dont-ask), and default for a kept accept-edits, auto or bypass. Its folder's read is then unknown too.
    const inForce = Effect.fnUntraced(function* (row: Row) {
      const decided = yield* deciding(row)
      if (decided !== undefined) return decided
      if (row.agent === PlanMode.agent) return { plan: true, mode: "plan" as const, read: undefined }
      const kept = yield* stored(row)
      return { plan: false, mode: width[kept] < width.default ? kept : ("default" as const), read: undefined }
    })

    // A chain that the walk gives up on (`SessionRoot.of`) was not written by Orbit and reads as default.
    const walk = Effect.fn("PermissionMode.walk")(function* (sessionID: SessionSchema.ID) {
      const row = yield* require(sessionID)
      const walked = yield* SessionRoot.of(
        row,
        find,
        Config.experimental(yield* config.entries(), "subagent_depth") ?? 1,
      )
      const decided = walked.ended ? yield* inForce(walked.last) : undefined
      const mode: Permission.Mode = decided?.mode ?? "default"
      return { root: walked.last, mode, chain: walked.chain, read: decided?.read }
    })

    // A change of policy reaches this Location as `config.updated` (a managed settings reload publishes it too). Each
    // top-level session here whose kept mode is now unavailable moves to default, once: bypass when the environment or
    // policy turns it off, and auto for any reason. The kept mode
    // is what leaving plan returns to, so a plan session is moved too. Each session is checked under the lock that
    // orders its selections, so a select that passed its check just before the change is moved after it. The same pass
    // runs when the services start, for a policy that changed while the server was down, and when a session moves into
    // or out of this Location, since a folder's own statements apply only to the roots in it. Lifting the policy
    // restores nothing. Only the roots kept in bypass or auto, and those a select or a run's undo holds, are listed and
    // read again.
    const revoke = Effect.gen(function* () {
      // Copied before the rows are read: a select or a run's undo leaves the set only once its mode is written, so it is
      // in this copy or its mode is in the rows. The set holds the sessions of every Location; the filters below keep
      // this Location's.
      const held = [...PermissionMode.selecting]
      const roots = yield* db
        .select({ id: SessionTable.id, directory: SessionTable.directory })
        .from(SessionTable)
        .where(
          and(
            isNull(SessionTable.parent_id),
            or(inArray(SessionTable.permission_mode, ["bypass", "auto"]), inArray(SessionTable.id, held)),
            here.workspaceID === undefined
              ? isNull(SessionTable.workspace_id)
              : eq(SessionTable.workspace_id, here.workspaceID),
          ),
        )
        // Session IDs descend, so this is the order the sessions were created in.
        .orderBy(desc(SessionTable.id))
        .all()
        .pipe(Effect.orDie)
      yield* Effect.forEach(
        roots.filter(
          (root) =>
            LocationServiceMap.canonical(Location.Ref.make({ directory: AbsolutePath.make(root.directory) }))
              .directory === here.directory,
        ),
        (root) =>
          PermissionMode.locks.withLock(root.id)(
            Effect.gen(function* () {
              const row = yield* find(root.id)
              if (row === undefined) return
              const kept = yield* stored(row)
              if (kept !== "bypass" && kept !== "auto") return
              // Only the environment and policy move a session, so whether it was given bypass is not asked.
              const refused = yield* unavailable(kept, { ...row, allow_bypass: true })
              if (refused === undefined) return
              yield* bus.publish(SessionEvent.PermissionModeSelected, {
                sessionID: row.id,
                mode: "default",
                source: "policy",
              })
            }),
          ),
        { discard: true },
      )
    }).pipe(
      Effect.catchCause((cause) => Effect.logError("failed to move sessions out of an unavailable mode", { cause })),
    )
    // The bus routes a move to the Location it leaves and the one it enters.
    yield* bus.subscribe([Event.Updated, SessionEvent.Moved]).pipe(
      Stream.runForEach(() => revoke),
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* revoke.pipe(Effect.forkScoped({ startImmediately: true }))

    const service = PermissionMode.Service.of({
      select: Effect.fn("PermissionMode.select")((input) =>
        PermissionMode.locks.withLock(input.sessionID)(
          Effect.gen(function* () {
            PermissionMode.selecting.add(input.sessionID)
            const found = yield* require(input.sessionID)
            if (found.parent_id !== null) return yield* new PermissionMode.ChildError({ sessionID: input.sessionID })
            // A run's selection over one that another server process armed undoes that one first: it ended with its
            // process, and this run arms its own. Any other selection disarms it below anyway. The lock is held, so the
            // arming the undo reads is still another process's: only this process writes its own.
            const row =
              input.scope === "run" && found.permission_run !== null && found.permission_run.owner !== boot
                ? yield* PermissionMode.undoHeld(undo, input.sessionID).pipe(
                    Effect.andThen(require(input.sessionID)),
                  )
                : found
            // Compared with the mode a read of the state gives, which is what a client that sends it has seen. Read before
            // the availability check only for that comparison: otherwise a refused selection reads nothing more, and one
            // that passes reads the mode in force after its check, as close to its write as it can.
            const seen =
              input.expected === undefined ? undefined : { expected: input.expected, now: yield* inForce(row) }
            if (seen !== undefined && seen.expected !== seen.now.mode)
              return yield* new PermissionMode.ConflictError({
                sessionID: input.sessionID,
                expected: seen.expected,
                mode: seen.now.mode,
              })
            // Plan keeps the mode that leaving it returns to, so selecting plan while taking bypass away from a session
            // that keeps bypass would leave it there too.
            if (input.allowBypass === false && (input.mode === "plan" ? yield* stored(row) : input.mode) === "bypass")
              return yield* new PermissionMode.BypassInUseError({ sessionID: input.sessionID })
            // The availability this selection would leave the session with decides it.
            const refused = yield* unavailable(
              input.mode,
              input.allowBypass === undefined ? row : { ...row, allow_bypass: input.allowBypass },
            )
            if (refused !== undefined) return yield* refused
            // Compared with what the row records, not with a narrowed read: selecting default over a kept accept-edits
            // while the root's folder cannot start still writes default.
            const inPlan = (seen?.now ?? (yield* inForce(row))).plan
            const kept = yield* stored(row)
            const armed = row.permission_run !== null
            // Bypass is made available only while it would be available with it now, as creating a session decides it, so
            // a session given it under a policy that turns bypass off does not get bypass when the policy lifts. A
            // selection of bypass itself has just been checked with it.
            const allowBypass =
              input.allowBypass === true &&
              input.mode !== "bypass" &&
              (yield* unavailable("bypass", { ...row, allow_bypass: true })) !== undefined
                ? undefined
                : input.allowBypass
            const grant =
              allowBypass === undefined || allowBypass === (row.allow_bypass === true)
                ? {}
                : { allow_bypass: allowBypass }
            // A run's selection is always written, to arm its undo or to keep it armed. Any other selection made while a
            // run's is armed is written too, so that it disarms the undo and the run's end does not overwrite it. So is
            // one that changes whether bypass is available.
            const write = input.scope === "run" || armed || grant.allow_bypass !== undefined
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
                        ...grant,
                        ...(input.scope === undefined ? {} : { scope: input.scope }),
                        ...(restore === undefined ? {} : { restore }),
                      },
                      // The arming records this server process with it, as local state the event does not carry.
                      {
                        commit: () =>
                          restore === undefined
                            ? Effect.void
                            : db
                                .update(SessionTable)
                                .set({
                                  permission_run: sql`json_set(${SessionTable.permission_run}, '$.owner', ${boot})`,
                                })
                                .where(eq(SessionTable.id, input.sessionID))
                                .run()
                                .pipe(Effect.orDie, Effect.asVoid),
                      },
                    ],
                  ]
            const [first, ...rest] = [...switches, ...change]
            if (first !== undefined) yield* bus.publishAll([first, ...rest])
          }).pipe(Effect.ensuring(Effect.sync(() => PermissionMode.selecting.delete(input.sessionID)))),
        ),
      ),
      resolve: Effect.fn("PermissionMode.resolve")(function* (sessionID) {
        const walked = yield* walk(sessionID)
        return { root: walked.root.id, rootMode: walked.mode, chain: walked.chain }
      }),
      state: Effect.fn("PermissionMode.state")(function* (sessionID) {
        const walked = yield* walk(sessionID)
        const notice = PermissionMode.notice(walked.root.id)
        // Decided as a selection of the root would decide each mode now, with the policy and config the root's folder read
        // for its mode in force, so a child in a folder its root has left lists what a set on the root accepts. Only when
        // that folder could not decide (its services did not start, or the walk gave up on the chain) is this Location's
        // read used.
        const inputs = {
          process: host,
          ...(walked.read ?? { policy: policy.current(), entries: yield* config.entries() }),
          allowBypass: walked.root.allow_bypass === true,
        }
        const decided = PermissionMode.ring.map((mode) => ({ mode, refused: PermissionMode.availability(mode, inputs) }))
        return {
          mode: walked.mode,
          root: walked.root.id,
          allow_bypass: walked.root.allow_bypass === true,
          ...(notice === undefined ? {} : { notice }),
          available: decided.filter((entry) => entry.refused === undefined).map((entry) => entry.mode),
          unavailable: decided.flatMap((entry) =>
            entry.refused === undefined
              ? []
              : [{ mode: entry.mode, reason: entry.refused.reason, message: entry.refused.message }],
          ),
        }
      }),
    })
    // Permission reads the mode in force at each check from here (`PermissionMode.Reader`).
    const reader = yield* PermissionMode.Reader
    yield* reader.install(service.resolve)
    return service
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
    PermissionMode.probeNode,
    PermissionMode.bootNode,
    PermissionMode.readerNode,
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
