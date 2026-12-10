import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { and, asc, eq } from "drizzle-orm"
import { Deferred, Effect, Fiber, Layer, Schedule, Schema, Stream } from "effect"
import { Event } from "@orbit/schema/config"
import { ConfigPolicy } from "@orbit/schema/config/policy"
import type { Permission } from "@orbit/schema/permission"
import { Workspace } from "@orbit/schema/workspace"
import { Agent } from "@orbit/core/agent"
import { Bus } from "@orbit/core/bus"
import { Config } from "@orbit/core/config"
import { Database } from "@orbit/core/database/database"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { EventTable } from "@orbit/core/event/sql"
import { Watcher } from "@orbit/core/filesystem/watcher"
import { Form } from "@orbit/core/form"
import { Instance } from "@orbit/core/instance"
import { Location } from "@orbit/core/location"
import { ManagedPolicy } from "@orbit/core/managed-policy"
import { ManagedSettings } from "@orbit/core/managed-settings"
import { PermissionMode } from "@orbit/core/permission/mode"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { SessionEvent } from "@orbit/core/session/event"
import { SessionExecution } from "@orbit/core/session/execution"
import { SessionProjector } from "@orbit/core/session/projector"
import { SessionTable } from "@orbit/core/session/sql"
import { SessionStore } from "@orbit/core/session/store"
import { Tool } from "@orbit/core/tool"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Global } from "@orbit/util/global"
import { repository } from "../fixture/git"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { executeTool, toolIdentity, waitForTool } from "../lib/tool"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

// permissions-5c T2, live revocation (FU-M3-332's server half, FU-M3-062 B4): when policy turns bypass off, every root
// session of the Location kept in bypass moves to default at once, by one `policy` selection each, the plan session that
// keeps bypass beside the plan agent among them. A stored auto, which nothing can run yet, moves at any change. Each test
// runs the real Session and Location services over a real repository. The policy flip is the managed policy's own
// `set`, as a reload of the managed settings file makes it, and the change reaches the Location as the `config.updated`
// its Config publishes after such a reload; the test publishes it itself so that it can hold the delivery and pick the
// moment. Only the person approving a plan is stood in for.

const it = testEffect(Layer.empty)

// Each test starts a server over a new git repository and waits on durable rows, as mode.test.ts does.
setDefaultTimeout(CORE_STALL_LIMIT)

const plan = Agent.ID.make("plan")
const build = Agent.ID.make("build")
const APPROVE = "Approve the plan and start"
const MODE_EVENT = Bus.versionedType("session.permission.mode.selected", 1)

const project = Effect.fn("project")(function* (replacements: LayerNode.Replacements = []) {
  const root = (yield* tmpdirScoped()).path
  const repo = path.join(root, "repo")
  yield* repository(repo)
  yield* Effect.promise(() => fs.mkdir(path.join(root, "managed")))
  const stack = AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      Session.node,
      ManagedSettings.node,
      ManagedPolicy.node,
      Instance.node,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      Global.node.replace(
        Global.layerWith({
          home: path.join(root, "home"),
          config: path.join(root, "config"),
          data: path.join(root, "data"),
          state: path.join(root, "state"),
          cache: path.join(root, "cache"),
        }),
      ),
      ManagedSettings.node.replace(ManagedSettings.configured({ directory: path.join(root, "managed") })),
      SessionExecution.node.replace(SessionExecution.noopLayer),
      // The managed folder is never watched: the test makes each change itself.
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      offlineModels,
      // The person who reviews a plan approves it.
      Form.node.replace(
        Layer.mock(Form.Service, {
          ask: () => Effect.succeed({ status: "answered" as const, answer: { decision: APPROVE } }),
        }),
      ),
      ...replacements,
    ],
  )
  return { root, location: Location.Ref.make({ directory: AbsolutePath.make(repo) }), stack }
})

/** The Location-scoped mode service of the session's Location. Building it starts its listening. */
const modes = Effect.fn("modes")(function* (sessionID: Session.ID) {
  const sessions = yield* Session.Service
  const instances = yield* Instance.Service
  return yield* instances.provide(yield* sessions.get(sessionID))(PermissionMode.Service.use(Effect.succeed))
})

const rootMode = Effect.fn("rootMode")(function* (sessionID: Session.ID) {
  const service = yield* modes(sessionID)
  return (yield* service.resolve(sessionID)).rootMode
})

const select = Effect.fn("select")(function* (sessionID: Session.ID, mode: Permission.Mode) {
  const service = yield* modes(sessionID)
  return yield* service.select({ sessionID, mode, source: "api" })
})

/** The selections that policy made for a session, in order. */
const revocations = Effect.fn("revocations")(function* (sessionID: Session.ID) {
  const { db } = yield* Database.Service
  const rows = yield* db
    .select({ data: EventTable.data })
    .from(EventTable)
    .where(and(eq(EventTable.aggregate_id, sessionID), eq(EventTable.type, MODE_EVENT)))
    .orderBy(asc(EventTable.seq))
    .all()
    .pipe(Effect.orDie)
  return rows.map((row) => row.data).filter((data) => data.source === "policy")
})

/** Reads again every 20 ms until `check` holds; the test's own timeout bounds the wait. */
const until = <E, R>(check: Effect.Effect<boolean, E, R>) =>
  check.pipe(Effect.repeat({ until: (done) => done, schedule: Schedule.spaced("20 millis") }), Effect.asVoid)

/** Turns the managed `disable_bypass_permissions` on or off, as a reload of the managed settings file does. */
const bypassOff = (off: boolean) =>
  Effect.gen(function* () {
    const policy = yield* ManagedPolicy.Service
    yield* policy.set("file", { statements: [], restrictions: off ? { disable_bypass_permissions: true } : {} })
  })

/** Delivers a config change to the session's Location, as its Config does after a reload that changed something. */
const configUpdated = Effect.fn("configUpdated")(function* (sessionID: Session.ID) {
  const sessions = yield* Session.Service
  const instances = yield* Instance.Service
  const bus = yield* Bus.Service
  yield* instances.provide(yield* sessions.get(sessionID))(bus.publish(Event.Updated, {}))
})

/**
 * A root whose kept mode is auto, as a history from a build that could select it leaves it. Auto is unavailable at every
 * change, so its revocation shows that a change was handled: the barrier for "nothing else moved".
 */
const storedAuto = Effect.fn("storedAuto")(function* (location: Location.Ref) {
  const sessions = yield* Session.Service
  const bus = yield* Bus.Service
  const created = yield* sessions.create({ location })
  yield* bus.publish(SessionEvent.PermissionModeSelected, { sessionID: created.id, mode: "auto", source: "api" })
  return created
})

/** Runs ExitPlanMode as the plan agent, the way the runner does, and the person approves. */
const approvePlan = Effect.fn("approvePlan")(function* (sessionID: Session.ID) {
  const sessions = yield* Session.Service
  const instances = yield* Instance.Service
  return yield* instances.provide(yield* sessions.get(sessionID))(
    Effect.gen(function* () {
      const registry = yield* Tool.Service
      yield* waitForTool(registry, "ExitPlanMode").pipe(Effect.orDie)
      return yield* executeTool(registry, {
        ...toolIdentity,
        agent: plan,
        sessionID,
        call: { type: "tool-call" as const, id: "call-exit", name: "ExitPlanMode", input: { plan: "# Plan" } },
      })
    }),
  )
})

describe("PermissionMode: a policy change while sessions run (permissions-5c T2)", () => {
  // Forced timing: the change is delivered only once the flag has flipped, at the moment the test picks, right after the
  // Location's mode service was built. Mutations: skip roots whose agent is plan (row "plan stash": the plan session
  // keeps bypass and leaving plan lands in bypass); revoke on every change without asking availability again (a second
  // event each); restore bypass when the policy lifts (a's mode reads bypass before it is selected); list children with
  // the roots (the child that keeps bypass in its row gets an event).
  it.live("a policy change moves every bypass session to default once", () =>
    Effect.gen(function* () {
      const setup = yield* project()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        // b's ID is made before a's, though its row is written after a's.
        const early = Session.ID.create()
        const a = yield* sessions.create({ location: setup.location, permissionMode: "bypass" })
        const b = yield* sessions.create({ id: early, location: setup.location, permissionMode: "bypass" })
        const c = yield* sessions.create({ location: setup.location, permissionMode: "bypass", agent: build })
        yield* select(c.id, "plan")
        const d = yield* sessions.create({ location: setup.location, permissionMode: "accept-edits" })
        const child = yield* sessions.create({ parentID: a.id })
        // A child row that keeps a mode of its own, as a history from another build may leave it, is still not a root.
        const { db } = yield* Database.Service
        yield* db
          .update(SessionTable)
          .set({ permission_mode: "bypass" })
          .where(eq(SessionTable.id, child.id))
          .run()
          .pipe(Effect.orDie)
        expect(yield* rootMode(c.id)).toBe("plan")
        expect((yield* sessions.get(c.id)).permissionMode).toBe("bypass")
        expect(yield* rootMode(child.id)).toBe("bypass")

        // The roots are moved in the order their IDs were made, oldest first, not in the order their rows were written.
        // Mutations: list the newest root first (c is moved first), or drop the ordering so the rows come back as written
        // (a is moved before b).
        const bus = yield* Bus.Service
        const order = yield* bus.subscribe(SessionEvent.PermissionModeSelected).pipe(
          Stream.filter((event) => event.data.source === "policy"),
          Stream.map((event) => event.data.sessionID),
          Stream.take(3),
          Stream.runCollect,
          Effect.forkScoped({ startImmediately: true }),
        )
        const held = yield* Deferred.make<void>()
        const delivery = yield* Deferred.await(held).pipe(
          Effect.andThen(configUpdated(a.id)),
          Effect.forkScoped({ startImmediately: true }),
        )
        yield* bypassOff(true)
        yield* Deferred.succeed(held, undefined)
        yield* Fiber.join(delivery)
        yield* until(
          Effect.forEach([a, b, c], (session) => revocations(session.id)).pipe(
            Effect.map((found) => found.every((rows) => rows.length > 0)),
          ),
        )
        expect(Array.from(yield* Fiber.join(order))).toEqual([b.id, a.id, c.id])

        for (const session of [a, b, c])
          expect(yield* revocations(session.id)).toMatchObject([{ mode: "default", source: "policy" }])
        expect(yield* revocations(d.id)).toEqual([])
        expect(yield* rootMode(a.id)).toBe("default")
        expect(yield* rootMode(b.id)).toBe("default")
        expect(yield* rootMode(d.id)).toBe("accept-edits")
        // A child has no mode of its own and no event: it reads its root's at its next check.
        expect(yield* revocations(child.id)).toEqual([])
        expect(yield* rootMode(child.id)).toBe("default")
        // Row "plan stash": the plan session's kept mode is default, so leaving plan cannot bring bypass back.
        expect((yield* sessions.get(c.id)).permissionMode).toBe("default")
        expect(yield* rootMode(c.id)).toBe("plan")
        expect((yield* approvePlan(c.id)).output).toEqual({ approved: true })
        expect(yield* rootMode(c.id)).toBe("default")

        // A second change, with bypass still off, moves nothing. The stored auto moves at the change after it, so once it
        // has, the second was handled.
        yield* configUpdated(a.id)
        const auto = yield* storedAuto(setup.location)
        yield* configUpdated(a.id)
        yield* until(revocations(auto.id).pipe(Effect.map((rows) => rows.length > 0)))
        expect(yield* revocations(auto.id)).toMatchObject([{ mode: "default", source: "policy" }])
        for (const session of [a, b, c]) expect(yield* revocations(session.id)).toHaveLength(1)
        expect(yield* revocations(d.id)).toEqual([])
        expect(yield* revocations(child.id)).toEqual([])

        // Lifting the policy restores no mode, and bypass can be selected again on a root that may use it.
        yield* bypassOff(false)
        const later = yield* storedAuto(setup.location)
        yield* configUpdated(a.id)
        yield* until(revocations(later.id).pipe(Effect.map((rows) => rows.length > 0)))
        expect(yield* rootMode(a.id)).toBe("default")
        yield* select(a.id, "bypass")
        expect(yield* rootMode(a.id)).toBe("bypass")
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // Control (class 14): a change that leaves bypass available moves no bypass session. The stored auto beside it is the
  // barrier that shows the change was handled. Only the environment and policy move a session, so a root kept in bypass
  // without having been given it (a history from a build before availability) stays too. Mutations: revoke bypass at
  // every change without asking availability; ask whether the session was given bypass (the forged root moves).
  it.live("a config change that leaves bypass available moves nothing in bypass", () =>
    Effect.gen(function* () {
      const setup = yield* project()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const bus = yield* Bus.Service
        const kept = yield* sessions.create({ location: setup.location, permissionMode: "bypass" })
        const forged = yield* sessions.create({ location: setup.location })
        yield* bus.publish(SessionEvent.PermissionModeSelected, { sessionID: forged.id, mode: "bypass", source: "api" })
        const auto = yield* storedAuto(setup.location)
        expect(yield* rootMode(kept.id)).toBe("bypass")
        expect([(yield* sessions.get(forged.id)).allowBypass, yield* rootMode(forged.id)]).toEqual([false, "bypass"])
        yield* configUpdated(kept.id)
        yield* until(revocations(auto.id).pipe(Effect.map((rows) => rows.length > 0)))
        expect(yield* revocations(kept.id)).toEqual([])
        expect(yield* revocations(forged.id)).toEqual([])
        expect(yield* rootMode(kept.id)).toBe("bypass")
        expect(yield* rootMode(forged.id)).toBe("bypass")
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // A policy that changed while no service of the Location ran (a restart under new managed settings) reaches no
  // `config.updated`, so the pass also runs when the Location's mode service starts. The sessions are created before
  // that service exists, the flag flips, and only then is the service built. Mutation: run the pass only on
  // `config.updated` (the bypass session is never moved, and the wait runs out the test's timeout).
  it.live("a bypass session kept while policy changed moves to default when its Location starts", () =>
    Effect.gen(function* () {
      const setup = yield* project()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const kept = yield* sessions.create({ location: setup.location, permissionMode: "bypass" })
        const edits = yield* sessions.create({ location: setup.location, permissionMode: "accept-edits" })
        yield* bypassOff(true)
        expect(yield* revocations(kept.id)).toEqual([])
        yield* modes(kept.id)
        yield* until(revocations(kept.id).pipe(Effect.map((rows) => rows.length > 0)))
        expect(yield* revocations(kept.id)).toMatchObject([{ mode: "default", source: "policy" }])
        expect(yield* rootMode(kept.id)).toBe("default")
        expect(yield* rootMode(edits.id)).toBe("accept-edits")
        expect(yield* revocations(edits.id)).toEqual([])
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // A pass that fails costs only itself: it is logged, and the next change still moves the session. Here the first
  // selection written after the flip cannot be written, as a database error would leave it. Mutation: let a failed pass
  // end the listening (the second change is never handled, and the wait runs out the test's timeout).
  it.live("a revocation pass that fails does not stop the next change from moving a session", () =>
    Effect.gen(function* () {
      const failing = { armed: false }
      const setup = yield* project([
        Bus.node.replace(
          Bus.configured({ persist: true }).mapLayer((layer) =>
            Layer.effect(
              Bus.Service,
              Effect.gen(function* () {
                const bus = yield* Bus.Service
                return Bus.Service.of({
                  ...bus,
                  publish: (definition, data, options) => {
                    if (!failing.armed || definition.type !== SessionEvent.PermissionModeSelected.type)
                      return bus.publish(definition, data, options)
                    failing.armed = false
                    return Effect.die(new Error("the selection could not be written"))
                  },
                })
              }),
            ).pipe(Layer.provide(layer)),
          ),
        ),
      ])
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const kept = yield* sessions.create({ location: setup.location, permissionMode: "bypass" })
        // The pass that runs when the Location's mode service starts is over once the stored auto, created after the
        // bypass root, has moved.
        const auto = yield* storedAuto(setup.location)
        yield* modes(kept.id)
        yield* until(revocations(auto.id).pipe(Effect.map((rows) => rows.length > 0)))
        failing.armed = true
        yield* bypassOff(true)
        yield* configUpdated(kept.id)
        yield* until(Effect.sync(() => !failing.armed))
        expect(yield* revocations(kept.id)).toEqual([])
        yield* configUpdated(kept.id)
        yield* until(revocations(kept.id).pipe(Effect.map((rows) => rows.length > 0)))
        expect(yield* revocations(kept.id)).toMatchObject([{ mode: "default", source: "policy" }])
        expect(yield* rootMode(kept.id)).toBe("default")
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // Forced timing, row "a select racing the flip". The deterministic halves first: a select after the flip and before
  // its delivery is refused, as select asks the policy at that moment; a select made before the flip is moved by the
  // delivery after it. Then rounds in which the select and the flip with its delivery start at the same moment: either
  // the select fails, or a revocation follows it, and the session ends in default every round. Mutations: let select
  // read availability from the last delivered change (the first half selects bypass); list the bypass roots outside the
  // per-session lock that orders selections and revocations (a round ends in bypass and waits out the test's timeout).
  it.live("a select racing the flip ends in default", () =>
    Effect.gen(function* () {
      const setup = yield* project()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service

        const early = yield* sessions.create({ location: setup.location, allowBypass: true })
        const held = yield* Deferred.make<void>()
        const delivery = yield* Deferred.await(held).pipe(
          Effect.andThen(configUpdated(early.id)),
          Effect.forkScoped({ startImmediately: true }),
        )
        yield* bypassOff(true)
        const refused = yield* select(early.id, "bypass").pipe(Effect.flip)
        expect(refused).toBeInstanceOf(PermissionMode.UnavailableError)
        expect(refused).toMatchObject({ mode: "bypass", reason: "managed" })
        expect((yield* sessions.get(early.id)).permissionMode).toBe("default")
        yield* Deferred.succeed(held, undefined)
        yield* Fiber.join(delivery)

        yield* bypassOff(false)
        const before = yield* sessions.create({ location: setup.location, allowBypass: true })
        yield* select(before.id, "bypass")
        const gate = yield* Deferred.make<void>()
        const late = yield* Deferred.await(gate).pipe(
          Effect.andThen(configUpdated(before.id)),
          Effect.forkScoped({ startImmediately: true }),
        )
        yield* bypassOff(true)
        expect(yield* revocations(before.id)).toEqual([])
        yield* Deferred.succeed(gate, undefined)
        yield* Fiber.join(late)
        yield* until(revocations(before.id).pipe(Effect.map((rows) => rows.length > 0)))
        expect(yield* rootMode(before.id)).toBe("default")

        for (let round = 0; round < 10; round++) {
          yield* bypassOff(false)
          const racing = yield* sessions.create({ location: setup.location, allowBypass: true })
          const barrier = yield* Deferred.make<void>()
          const selecting = yield* Deferred.await(barrier).pipe(
            Effect.andThen(select(racing.id, "bypass")),
            Effect.as(true),
            Effect.catchTag("PermissionMode.UnavailableError", () => Effect.succeed(false)),
            Effect.forkScoped({ startImmediately: true }),
          )
          const flipping = yield* Deferred.await(barrier).pipe(
            Effect.andThen(bypassOff(true)),
            Effect.andThen(configUpdated(racing.id)),
            Effect.forkScoped({ startImmediately: true }),
          )
          yield* Deferred.succeed(barrier, undefined)
          const selected = yield* Fiber.join(selecting)
          yield* Fiber.join(flipping)
          if (selected) yield* until(revocations(racing.id).pipe(Effect.map((rows) => rows.length > 0)))
          expect((yield* sessions.get(racing.id)).permissionMode).toBe("default")
          expect(yield* rootMode(racing.id)).toBe("default")
        }
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // A Location's pass moves the roots of that Location alone: its folder and its workspace. A root in another folder, or
  // in a workspace over the same folder, is moved by its own Location's pass, when that one starts. The roots elsewhere
  // are created first, so a pass that took them would have handled them before the root it is waited on for. Mutations:
  // list the roots of every workspace (the workspace root moves with the local pass); list the roots of every folder (the
  // other folder's root moves with it).
  it.live("a Location's pass moves its own roots, and the others' move when their Locations start", () =>
    Effect.gen(function* () {
      const setup = yield* project()
      const other = path.join(setup.root, "other")
      yield* repository(other)
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const elsewhere = yield* sessions.create({
          location: Location.Ref.make({ directory: AbsolutePath.make(other) }),
          permissionMode: "bypass",
        })
        const workspace = yield* sessions.create({
          location: Location.Ref.make({ directory: setup.location.directory, workspaceID: Workspace.ID.create() }),
          permissionMode: "bypass",
        })
        const here = yield* sessions.create({ location: setup.location, permissionMode: "bypass" })
        yield* bypassOff(true)
        yield* modes(here.id)
        yield* until(revocations(here.id).pipe(Effect.map((rows) => rows.length > 0)))
        expect(yield* revocations(elsewhere.id)).toEqual([])
        expect(yield* revocations(workspace.id)).toEqual([])
        expect((yield* sessions.get(elsewhere.id)).permissionMode).toBe("bypass")
        expect((yield* sessions.get(workspace.id)).permissionMode).toBe("bypass")
        // Control: each moves once its own Location starts.
        for (const session of [elsewhere, workspace]) {
          yield* modes(session.id)
          yield* until(revocations(session.id).pipe(Effect.map((rows) => rows.length > 0)))
          expect(yield* revocations(session.id)).toMatchObject([{ mode: "default", source: "policy" }])
          expect((yield* sessions.get(session.id)).permissionMode).toBe("default")
        }
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // Forced timing, the race's risky moment every time: a select of bypass that has passed its availability check is held
  // before it publishes (on the agent selection it makes in between) while policy turns bypass off and the change is
  // delivered. The pass reaches the held root after the stored auto created before it, and must wait for the select and
  // then move the root, before it reaches the stored auto created after it. Mutation: check each root outside the lock
  // that orders its selections (the pass reads the held root as default and finishes, and the select then leaves it in
  // bypass).
  it.live("a select held between its check and its publish is moved by a change delivered meanwhile", () =>
    Effect.gen(function* () {
      const hold: { next?: { readonly reached: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> } } =
        {}
      const setup = yield* project([
        Agent.node.replace(
          Agent.node.mapLayer((layer) =>
            Layer.effect(
              Agent.Service,
              Effect.gen(function* () {
                const agents = yield* Agent.Service
                return Agent.Service.of({
                  ...agents,
                  select: (id) => {
                    const held = hold.next
                    if (held === undefined) return agents.select(id)
                    hold.next = undefined
                    return Deferred.succeed(held.reached, undefined).pipe(
                      Effect.andThen(Deferred.await(held.release)),
                      Effect.andThen(agents.select(id)),
                    )
                  },
                })
              }),
            ).pipe(Layer.provide(layer)),
          ),
        ),
      ])
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        // The Location's own pass at start, done once its stored auto has moved.
        const first = yield* storedAuto(setup.location)
        yield* modes(first.id)
        yield* until(revocations(first.id).pipe(Effect.map((rows) => rows.length > 0)))
        const before = yield* storedAuto(setup.location)
        const racing = yield* sessions.create({ location: setup.location, allowBypass: true })
        const after = yield* storedAuto(setup.location)

        const held = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
        hold.next = held
        const selecting = yield* select(racing.id, "bypass").pipe(Effect.forkScoped({ startImmediately: true }))
        yield* Deferred.await(held.reached)
        yield* bypassOff(true)
        yield* configUpdated(racing.id)
        yield* until(revocations(before.id).pipe(Effect.map((rows) => rows.length > 0)))
        // The pass is now at the held root. It cannot pass it while the select holds it; a pass that could would reach
        // the stored auto after it within this wait.
        yield* until(revocations(after.id).pipe(Effect.map((rows) => rows.length > 0))).pipe(
          Effect.timeoutOption("500 millis"),
        )
        expect(yield* revocations(after.id)).toEqual([])
        yield* Deferred.succeed(held.release, undefined)
        yield* Fiber.join(selecting)
        yield* until(revocations(after.id).pipe(Effect.map((rows) => rows.length > 0)))
        expect(yield* revocations(racing.id)).toMatchObject([{ mode: "default", source: "policy" }])
        expect((yield* sessions.get(racing.id)).permissionMode).toBe("default")
        expect(yield* rootMode(racing.id)).toBe("default")
      }).pipe(Effect.provide(setup.stack))
    }),
  )
})

/** The server's process as the root guard reads it. A row changes it between a session's creation and its Location's start. */
interface Host {
  platform: NodeJS.Platform
  uid: number | undefined
  env: Record<string, string | undefined>
}

const denyBypass = Schema.decodeUnknownSync(ConfigPolicy.Info)({
  action: "permission.mode",
  resource: "bypass",
  effect: "deny",
})

/** Sets the managed policy's file source, as a reload of the managed settings file sets it. */
const managedFile = (state: { readonly statements?: ReadonlyArray<ConfigPolicy.Info>; readonly unreadable?: true }) =>
  Effect.gen(function* () {
    const policy = yield* ManagedPolicy.Service
    yield* policy.set("file", { statements: [], restrictions: {}, ...state })
  })

describe("PermissionMode: every reason that turns bypass off moves a bypass session (permissions-5c T2)", () => {
  // The revocation pass asks availability itself, so every reason that turns bypass off moves a kept bypass, not the
  // managed flag alone. `change`: the Location's services run, then policy changes and the change is delivered.
  // `start`: it changes while they do not run, and the pass runs when they start. A stored auto created after the
  // bypass root moves at every pass, so once it has, the pass has handled the root. Mutations: decide the pass from the
  // managed flag alone (every moved row keeps bypass); drop from availability the authored statements (the reload row
  // keeps bypass), the organization's statements (the organization rows keep bypass), the unreadable managed file (the
  // unreadable rows keep bypass), the root guard (the root row keeps bypass), or the sandbox switch (the sandboxed
  // control moves).
  const rows = [
    {
      name: "a user-scope statement a config reload adds",
      when: "change" as const,
      moved: true,
      off: Effect.fn("off")(function* (setup: { readonly root: string }, sessionID: Session.ID) {
        yield* Effect.promise(async () => {
          await fs.mkdir(path.join(setup.root, "config"), { recursive: true })
          await fs.writeFile(
            path.join(setup.root, "config", "orbit.json"),
            JSON.stringify({ experimental: { policies: [denyBypass] } }),
          )
        })
        const sessions = yield* Session.Service
        const instances = yield* Instance.Service
        const config = yield* instances.provide(yield* sessions.get(sessionID))(Config.Service.use(Effect.succeed))
        // The reload publishes the change itself.
        if (config.reload === undefined) return yield* Effect.die(new Error("the Location's config cannot reload"))
        yield* config.reload()
      }),
    },
    {
      name: "an organization statement",
      when: "change" as const,
      moved: true,
      off: Effect.fn("off")(function* (_setup: { readonly root: string }, sessionID: Session.ID) {
        yield* managedFile({ statements: [denyBypass] })
        yield* configUpdated(sessionID)
      }),
    },
    {
      name: "a managed settings file that cannot be read",
      when: "change" as const,
      moved: true,
      off: Effect.fn("off")(function* (_setup: { readonly root: string }, sessionID: Session.ID) {
        yield* managedFile({ unreadable: true })
        yield* configUpdated(sessionID)
      }),
    },
    {
      name: "an organization statement at the Location's start",
      when: "start" as const,
      moved: true,
      off: Effect.fn("off")(function* () {
        yield* managedFile({ statements: [denyBypass] })
      }),
    },
    {
      name: "a managed settings file that cannot be read at the Location's start",
      when: "start" as const,
      moved: true,
      off: Effect.fn("off")(function* () {
        yield* managedFile({ unreadable: true })
      }),
    },
    {
      name: "a server that runs as root without ORBIT_SANDBOXED at the Location's start",
      when: "start" as const,
      moved: true,
      off: Effect.fn("off")(function* (setup: { readonly host: Host }) {
        setup.host.uid = 0
      }),
    },
    // Control (class 14): the same root with the sandbox switch set keeps bypass.
    {
      name: "a server that runs as root with ORBIT_SANDBOXED=1 at the Location's start (control)",
      when: "start" as const,
      moved: false,
      off: Effect.fn("off")(function* (setup: { readonly host: Host }) {
        setup.host.uid = 0
        setup.host.env.ORBIT_SANDBOXED = "1"
      }),
    },
  ]
  for (const row of rows)
    it.live(`${row.moved ? "moves" : "keeps"} a bypass session: ${row.name}`, () =>
      Effect.gen(function* () {
        const host: Host = { platform: "linux", uid: 1000, env: {} }
        const built = yield* project([
          PermissionMode.probeNode.replace(Layer.succeed(PermissionMode.Probe, PermissionMode.Probe.of(host))),
        ])
        const setup = { root: built.root, host }
        yield* Effect.gen(function* () {
          const sessions = yield* Session.Service
          const kept = yield* sessions.create({ location: built.location, permissionMode: "bypass" })
          if (row.when === "change") {
            // The Location's own pass at its start leaves the root in bypass.
            const first = yield* storedAuto(built.location)
            yield* modes(kept.id)
            yield* until(revocations(first.id).pipe(Effect.map((found) => found.length > 0)))
            expect(yield* revocations(kept.id)).toEqual([])
          }
          const after = yield* storedAuto(built.location)
          yield* row.off(setup, kept.id)
          if (row.when === "start") yield* modes(kept.id)
          yield* until(revocations(after.id).pipe(Effect.map((found) => found.length > 0)))
          if (!row.moved) {
            expect(yield* revocations(kept.id)).toEqual([])
            expect(yield* rootMode(kept.id)).toBe("bypass")
            return
          }
          expect(yield* revocations(kept.id)).toMatchObject([{ mode: "default", source: "policy" }])
          expect((yield* sessions.get(kept.id)).permissionMode).toBe("default")
          expect(yield* rootMode(kept.id)).toBe("default")
        }).pipe(Effect.provide(built.stack))
      }),
    )
})

describe("PermissionMode: a root that comes to keep a mode its Location refuses never runs in it (permissions-5c, class 12)", () => {
  // Whatever brings a root to keep bypass in a Location that refuses it, its mode in force is default at once, decided
  // with the services of the root's own Location at each read, and the revocation pass records the move. A move reaches
  // both Locations as `session.moved`; a project's statement applies only in its own Location. Each row starts the
  // source Location A (its start pass waited out on a stored auto), creates a root kept in bypass and a child, then:
  // `move` publishes the root's move into B, a repository whose orbit.json denies bypass when `deny` is set, with B's
  // services `running` (its start pass waited out the same way) or `stopped` until the root is read there; `flip` turns
  // the managed flag off without delivering its change; `root` makes the server's process root. `failing` makes every
  // selection written after the move fail, as a database error would, so only the read decides. `waits` names what
  // shows that the pass has handled the root: its own selection, the first failed write, or a stored auto moved after
  // it. Mutations: run the pass on `config.updated` alone (rows 1 and 2 wait out the test's timeout); read the kept mode
  // without asking its Location (rows 2, 6, 7 and 8 read bypass); decide a root that lives elsewhere with the asking
  // Location's config (row 2's child reads bypass); ask whether the session was given bypass at that read (the forged
  // root of "a config change that leaves bypass available" reads default).
  const rows: ReadonlyArray<{
    readonly name: string
    readonly move?: { readonly into: "running" | "stopped"; readonly deny: boolean }
    readonly flip?: true
    readonly root?: true
    readonly plan?: true
    readonly failing?: true
    readonly waits: "revoked" | "failed" | "marker" | "nothing"
    readonly expected: {
      readonly root: Permission.Mode
      readonly child: Permission.Mode
      readonly kept: Permission.Mode
      readonly revoked: number
      readonly select: string
    }
  }> = [
    {
      name: "moved into a running Location whose project turns bypass off",
      move: { into: "running", deny: true },
      waits: "revoked",
      expected: { root: "default", child: "default", kept: "default", revoked: 1, select: "managed" },
    },
    {
      name: "moved into a running Location whose project turns bypass off, its pass unable to write",
      move: { into: "running", deny: true },
      failing: true,
      waits: "failed",
      expected: { root: "default", child: "default", kept: "bypass", revoked: 0, select: "managed" },
    },
    {
      name: "moved into a Location whose services have not started, whose project turns bypass off",
      move: { into: "stopped", deny: true },
      waits: "revoked",
      expected: { root: "default", child: "default", kept: "default", revoked: 1, select: "managed" },
    },
    // Controls (class 14): the same moves into a Location with no statement.
    {
      name: "moved into a running Location with no statement (control)",
      move: { into: "running", deny: false },
      waits: "marker",
      expected: { root: "bypass", child: "bypass", kept: "bypass", revoked: 0, select: "selected" },
    },
    {
      name: "moved into a Location whose services have not started, with no statement (control)",
      move: { into: "stopped", deny: false },
      waits: "marker",
      expected: { root: "bypass", child: "bypass", kept: "bypass", revoked: 0, select: "selected" },
    },
    {
      name: "the managed flag turns bypass off and its change is not delivered yet",
      flip: true,
      waits: "nothing",
      expected: { root: "default", child: "default", kept: "bypass", revoked: 0, select: "managed" },
    },
    {
      name: "a plan approved after the managed flag turns bypass off, its change not delivered yet",
      flip: true,
      plan: true,
      waits: "nothing",
      expected: { root: "default", child: "default", kept: "bypass", revoked: 0, select: "managed" },
    },
    {
      name: "the server runs as root without ORBIT_SANDBOXED before any pass has run",
      root: true,
      waits: "nothing",
      expected: { root: "default", child: "default", kept: "bypass", revoked: 0, select: "environment" },
    },
    {
      name: "nothing changes (control)",
      waits: "nothing",
      expected: { root: "bypass", child: "bypass", kept: "bypass", revoked: 0, select: "selected" },
    },
  ]
  for (const row of rows)
    it.live(row.name, () =>
      Effect.gen(function* () {
        const host: Host = { platform: "linux", uid: 1000, env: {} }
        const failing = { armed: false, failed: 0 }
        const built = yield* project([
          PermissionMode.probeNode.replace(Layer.succeed(PermissionMode.Probe, PermissionMode.Probe.of(host))),
          Bus.node.replace(
            Bus.configured({ persist: true }).mapLayer((layer) =>
              Layer.effect(
                Bus.Service,
                Effect.gen(function* () {
                  const bus = yield* Bus.Service
                  return Bus.Service.of({
                    ...bus,
                    publish: (definition, data, options) => {
                      if (!failing.armed || definition.type !== SessionEvent.PermissionModeSelected.type)
                        return bus.publish(definition, data, options)
                      failing.failed++
                      return Effect.die(new Error("the selection could not be written"))
                    },
                  })
                }),
              ).pipe(Layer.provide(layer)),
            ),
          ),
        ])
        const into = Location.Ref.make({ directory: AbsolutePath.make(path.join(built.root, "b")) })
        yield* repository(into.directory)
        if (row.move?.deny)
          yield* Effect.promise(() =>
            fs.writeFile(
              path.join(into.directory, "orbit.json"),
              JSON.stringify({ experimental: { policies: [denyBypass] } }),
            ),
          )
        const seen = yield* Effect.gen(function* () {
          const sessions = yield* Session.Service
          const bus = yield* Bus.Service
          const started = Effect.fn("started")(function* (location: Location.Ref) {
            const first = yield* storedAuto(location)
            yield* modes(first.id)
            yield* until(revocations(first.id).pipe(Effect.map((found) => found.length > 0)))
          })
          const moved = Effect.fn("moved")(function* (sessionID: Session.ID) {
            yield* bus.publish(SessionEvent.Moved, {
              sessionID,
              location: into,
              projectID: (yield* sessions.get(sessionID)).projectID,
            })
          })
          yield* started(built.location)
          const kept = yield* sessions.create({
            location: built.location,
            permissionMode: "bypass",
            ...(row.plan ? { agent: build } : {}),
          })
          const child = yield* sessions.create({ parentID: kept.id })
          if (row.plan) yield* select(kept.id, "plan")
          // Control: before anything changes, the root and its child are in bypass, or in plan beside a kept bypass.
          expect(yield* rootMode(child.id)).toBe(row.plan ? "plan" : "bypass")
          const marker = yield* storedAuto(built.location)
          if (row.move) {
            if (row.move.into === "running") yield* started(into)
            failing.armed = row.failing === true
            yield* moved(kept.id)
            yield* moved(marker.id)
            // A Location whose services have not started starts when its root is read there.
            if (row.move.into === "stopped") yield* modes(kept.id)
          }
          if (row.flip) yield* bypassOff(true)
          if (row.root) host.uid = 0
          if (row.waits === "revoked") yield* until(revocations(kept.id).pipe(Effect.map((found) => found.length > 0)))
          if (row.waits === "failed") yield* until(Effect.sync(() => failing.failed > 0))
          if (row.waits === "marker") yield* until(revocations(marker.id).pipe(Effect.map((found) => found.length > 0)))
          if (row.plan) expect((yield* approvePlan(kept.id)).output).toEqual({ approved: true })
          return {
            root: yield* rootMode(kept.id),
            child: yield* rootMode(child.id),
            kept: (yield* sessions.get(kept.id)).permissionMode,
            revoked: (yield* revocations(kept.id)).length,
            select: yield* select(kept.id, "bypass").pipe(
              Effect.as("selected"),
              Effect.catchTag("PermissionMode.UnavailableError", (error) => Effect.succeed(error.reason)),
            ),
          }
        }).pipe(Effect.provide(built.stack))
        expect(seen).toEqual(row.expected)
      }),
    )
})
