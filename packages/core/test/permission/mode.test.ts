import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { and, asc, eq } from "drizzle-orm"
import { Deferred, Effect, Fiber, Layer, Logger, References } from "effect"
import { Event } from "@orbit/schema/event"
import type { Permission } from "@orbit/schema/permission"
import { Agent } from "@orbit/core/agent"
import { Bus } from "@orbit/core/bus"
import { Config } from "@orbit/core/config"
import { Database } from "@orbit/core/database/database"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { EventSequenceTable, EventTable } from "@orbit/core/event/sql"
import { Watcher } from "@orbit/core/filesystem/watcher"
import { Form } from "@orbit/core/form"
import { Instance } from "@orbit/core/instance"
import { Location } from "@orbit/core/location"
import { ManagedPolicy } from "@orbit/core/managed-policy"
import { ManagedSettings } from "@orbit/core/managed-settings"
import { PermissionMode } from "@orbit/core/permission/mode"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { SessionExecution } from "@orbit/core/session/execution"
import { SessionInbox } from "@orbit/core/session/inbox"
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

// permissions-5b: the durable permission mode of a root session. Each test runs the real Session, the real Location
// services over a real repository with its own `orbit.json`, and the real managed settings files, so the mode is decided
// as a server decides it. Only the person answering a plan review is stood in for.

const it = testEffect(Layer.empty)

// Each row starts one or two servers over a new git repository, and the same-tick row creates twenty sessions. The
// slowest row, that one, took 1.4 s in 100 runs in Linux Docker (4 CPUs, two workers, CI's coverage command) and 11.9 s
// in 100 runs on a Windows machine whose CPUs other work kept busy, against bun's 5 s default.
setDefaultTimeout(25_000)

const plan = Agent.ID.make("plan")
const build = Agent.ID.make("build")
const APPROVE = "Approve the plan and start"
const MODE_EVENT = Event.versionedType("session.permission.mode.selected", 1)

interface Setup {
  /** What the repository's `orbit.json` says. */
  readonly config?: Record<string, unknown>
  /** Whether the organization's managed settings file sets `disable_bypass_permissions`. */
  readonly bypassDisabled?: boolean
}

/** A repository with its config and the managed settings folder, and the server stack over them. */
const project = Effect.fn("project")(function* (setup: Setup = {}) {
  const root = (yield* tmpdirScoped()).path
  const repo = path.join(root, "repo")
  yield* repository(repo)
  yield* Effect.promise(async () => {
    await fs.mkdir(path.join(root, "managed"))
    if (setup.bypassDisabled)
      await fs.writeFile(
        path.join(root, "managed", "managed-settings.json"),
        JSON.stringify({ managed: { disable_bypass_permissions: true } }),
      )
    if (setup.config) await fs.writeFile(path.join(repo, "orbit.json"), JSON.stringify(setup.config))
  })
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
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      offlineModels,
      // The person who reviews a plan approves it.
      Form.node.replace(
        Layer.mock(Form.Service, {
          ask: () => Effect.succeed({ status: "answered" as const, answer: { decision: APPROVE } }),
        }),
      ),
    ],
  )
  return { location: Location.Ref.make({ directory: AbsolutePath.make(repo) }), stack }
})

/** Every log line written while `body` runs, with its annotations, as text. */
const logged = <A, E, R>(lines: string[], body: Effect.Effect<A, E, R>) =>
  body.pipe(
    Effect.provide(
      Logger.layer([
        Logger.make((entry) => {
          lines.push(JSON.stringify([entry.message, entry.fiber.getRef(References.CurrentLogAnnotations)]))
        }),
      ]),
    ),
  )

/** The Location-scoped mode service of the session's Location. */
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

/** The durable mode selections of a session, in order. */
const modeEvents = Effect.fn("modeEvents")(function* (sessionID: Session.ID) {
  const { db } = yield* Database.Service
  const rows = yield* db
    .select({ data: EventTable.data })
    .from(EventTable)
    .where(and(eq(EventTable.aggregate_id, sessionID), eq(EventTable.type, MODE_EVENT)))
    .orderBy(asc(EventTable.seq))
    .all()
    .pipe(Effect.orDie)
  return rows.map((row) => row.data)
})

/** Gives the session a settled user message, which a fork needs. */
const settle = Effect.fn("settle")(function* (sessionID: Session.ID) {
  const sessions = yield* Session.Service
  const bus = yield* Bus.Service
  const { db } = yield* Database.Service
  yield* sessions.prompt({ sessionID, text: "Fork from here", resume: false })
  yield* SessionInbox.promote(db, bus, sessionID, "steer")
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

describe("PermissionMode: the starting mode of a root session", () => {
  // T1, the plan's "precedence" test. The request wins over config, config over the default. Mutation: swap steps 1 and
  // 2 of `initial`, and the first row starts in plan.
  const rows: ReadonlyArray<{
    readonly name: string
    readonly requested?: Permission.Mode
    readonly configured?: string
    readonly stored: Permission.Mode
    readonly effective: Permission.Mode
    readonly agent?: Agent.ID
    readonly events: number
  }> = [
    {
      name: "requested accept-edits over configured plan",
      requested: "accept-edits",
      configured: "plan",
      stored: "accept-edits",
      effective: "accept-edits",
      events: 1,
    },
    // Plan is the plan agent: the stored mode stays default and no mode event is written.
    { name: "configured plan", configured: "plan", stored: "default", effective: "plan", agent: plan, events: 0 },
    { name: "neither", stored: "default", effective: "default", events: 0 },
    {
      name: "requested default over configured bypass",
      requested: "default",
      configured: "bypass",
      stored: "default",
      effective: "default",
      events: 0,
    },
  ]
  for (const row of rows)
    it.live(`a new root session starts in the requested, then the configured, then the default mode: ${row.name}`, () =>
      Effect.gen(function* () {
        const setup = yield* project(
          row.configured === undefined ? {} : { config: { permission_mode: row.configured } },
        )
        yield* Effect.gen(function* () {
          const sessions = yield* Session.Service
          const created = yield* sessions.create({ location: setup.location, permissionMode: row.requested })
          expect(created.permissionMode).toBe(row.stored)
          expect((yield* sessions.get(created.id)).permissionMode).toBe(row.stored)
          expect(yield* rootMode(created.id)).toBe(row.effective)
          if (row.agent) expect(created.agent).toBe(row.agent)
          if (!row.agent) expect(created.agent).not.toBe(plan)
          const events = yield* modeEvents(created.id)
          expect(events).toHaveLength(row.events)
          if (row.events === 1) expect(events[0]).toMatchObject({ mode: row.stored, source: "create" })
        }).pipe(Effect.provide(setup.stack))
      }),
    )

  // T2. Mutation: degrade the requested row too, and it creates a session in default.
  it.live("an unavailable starting mode fails when requested and degrades when configured", () =>
    Effect.gen(function* () {
      const requested = yield* project({ bypassDisabled: true })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const store = yield* SessionStore.Service
        const { db } = yield* Database.Service
        const id = Session.ID.create()
        const error = yield* sessions
          .create({ id, location: requested.location, permissionMode: "bypass" })
          .pipe(Effect.flip)
        expect(error).toBeInstanceOf(PermissionMode.UnavailableError)
        expect(error).toMatchObject({ mode: "bypass" })
        // Nothing was written: no session, and no `session.created`.
        expect(yield* store.get(id)).toBeUndefined()
        expect(
          yield* db.select().from(EventTable).where(eq(EventTable.aggregate_id, id)).all().pipe(Effect.orDie),
        ).toEqual([])
      }).pipe(Effect.provide(requested.stack))

      const configured = yield* project({ bypassDisabled: true, config: { permission_mode: "bypass" } })
      const lines: string[] = []
      yield* logged(
        lines,
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const created = yield* sessions.create({ location: configured.location })
          expect([created.permissionMode, created.allowBypass]).toEqual(["default", false])
          expect(yield* rootMode(created.id)).toBe("default")
          expect(yield* modeEvents(created.id)).toEqual([])
          const service = yield* modes(created.id)
          const state = yield* service.state(created.id)
          expect(state.mode).toBe("default")
          expect(typeof state.notice).toBe("string")
        }).pipe(Effect.provide(configured.stack)),
      )
      expect(lines.filter((line) => line.includes("bypass"))).toHaveLength(1)
    }),
  )

  it.live("an available bypass starts the session in bypass and makes bypass available, requested or configured", () =>
    Effect.gen(function* () {
      // T2's control: the same two rows with the managed flag off.
      const requested = yield* project()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const created = yield* sessions.create({ location: requested.location, permissionMode: "bypass" })
        expect([created.permissionMode, created.allowBypass]).toEqual(["bypass", true])
        expect(yield* rootMode(created.id)).toBe("bypass")
        expect(yield* modeEvents(created.id)).toMatchObject([{ mode: "bypass", allow_bypass: true, source: "create" }])
      }).pipe(Effect.provide(requested.stack))

      const configured = yield* project({ config: { permission_mode: "bypass" } })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const created = yield* sessions.create({ location: configured.location })
        expect([created.permissionMode, created.allowBypass]).toEqual(["bypass", true])
        expect(yield* rootMode(created.id)).toBe("bypass")
        expect(yield* modeEvents(created.id)).toMatchObject([{ mode: "bypass", allow_bypass: true }])
      }).pipe(Effect.provide(configured.stack))
    }),
  )

  it.live("allow_bypass alone keeps the default mode and records that bypass is available", () =>
    Effect.gen(function* () {
      const setup = yield* project()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const created = yield* sessions.create({ location: setup.location, allowBypass: true })
        expect([created.permissionMode, created.allowBypass]).toEqual(["default", true])
        expect(yield* rootMode(created.id)).toBe("default")
        expect(yield* modeEvents(created.id)).toMatchObject([{ mode: "default", allow_bypass: true, source: "create" }])
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // A requested plan with allow_bypass writes a selection for the bypass it makes available, and that selection stores
  // default: plan is the plan agent, so leaving plan restores default. Mutation: store the requested mode as it is; the
  // selection then stores plan, and leaving plan leaves the session in plan.
  it.live("a requested plan with allow_bypass stores default and is the plan agent", () =>
    Effect.gen(function* () {
      const setup = yield* project()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const created = yield* sessions.create({ location: setup.location, permissionMode: "plan", allowBypass: true })
        expect([created.permissionMode, created.allowBypass, created.agent]).toEqual(["default", true, plan])
        expect(yield* rootMode(created.id)).toBe("plan")
        expect(yield* modeEvents(created.id)).toMatchObject([{ mode: "default", allow_bypass: true, source: "create" }])
        yield* approvePlan(created.id)
        expect(yield* rootMode(created.id)).toBe("default")
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // T3. Mutation: decode `permission_mode` with the literal schema; the document fails and its sibling key is lost.
  it.live("an unknown configured mode reads as default with one log line", () =>
    Effect.gen(function* () {
      const unknown = `yolo-${Session.ID.create()}`
      const setup = yield* project({ config: { username: "dev", permission_mode: unknown } })
      const lines: string[] = []
      yield* logged(
        lines,
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const instances = yield* Instance.Service
          const first = yield* sessions.create({ location: setup.location })
          const second = yield* sessions.create({ location: setup.location })
          for (const created of [first, second]) {
            expect(created.permissionMode).toBe("default")
            expect(yield* rootMode(created.id)).toBe("default")
            expect(yield* modeEvents(created.id)).toEqual([])
          }
          // The value costs only itself: the rest of the document still applies.
          const entries = yield* instances.provide(first)(Config.Service.use((config) => config.entries()))
          expect(Config.latest(entries, "username")).toBe("dev")
        }).pipe(Effect.provide(setup.stack)),
      )
      expect(lines.filter((line) => line.includes(unknown))).toHaveLength(1)
      // The line names the file that set the value (by its tail, since a temporary folder may be read through its short
      // or its long name). Mutation: name no file.
      expect(lines.find((line) => line.includes(unknown))).toContain(
        JSON.stringify(path.sep + path.join("repo", "orbit.json")).slice(1, -1),
      )
    }),
  )

  // T4. Mutation: decode the event's `mode` as the literal; the replay dies.
  it.live("an unknown mode in history costs only itself", () =>
    Effect.gen(function* () {
      const unknown = `future-${Session.ID.create()}`
      const setup = yield* project()
      const lines: string[] = []
      yield* logged(
        lines,
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const bus = yield* Bus.Service
          const { db } = yield* Database.Service
          const newer = yield* sessions.create({ location: setup.location })
          const other = yield* sessions.create({ location: setup.location, permissionMode: "accept-edits" })
          // A newer build wrote 100 selections of a mode this build does not know, and the log is replayed here.
          const last = yield* db
            .select({ seq: EventSequenceTable.seq })
            .from(EventSequenceTable)
            .where(eq(EventSequenceTable.aggregate_id, newer.id))
            .get()
            .pipe(Effect.orDie)
          for (let index = 1; index <= 100; index++)
            yield* bus.replay({
              id: Event.ID.create(),
              created: Date.now(),
              type: MODE_EVENT,
              seq: (last?.seq ?? 0) + index,
              aggregateID: newer.id,
              data: { sessionID: newer.id, mode: unknown, source: "api" },
            })
          expect(yield* modeEvents(newer.id)).toHaveLength(100)
          expect((yield* sessions.get(newer.id)).id).toBe(newer.id)
          expect(yield* rootMode(newer.id)).toBe("default")
          expect(yield* rootMode(newer.id)).toBe("default")
          // A valid mode of another session is unaffected.
          expect(yield* rootMode(other.id)).toBe("accept-edits")
        }).pipe(Effect.provide(setup.stack)),
      )
      expect(lines.filter((line) => line.includes(unknown))).toHaveLength(1)
    }),
  )
})

describe("PermissionMode: children and the root", () => {
  // T5. A child has no mode of its own: it reads the root's at each check. Mutation: snapshot the mode at child creation.
  it.live("a child follows the root's current mode, read at each check", () =>
    Effect.gen(function* () {
      // Deep enough for a grandchild, which the default depth limit of one would not allow a subagent to start.
      const setup = yield* project({ config: { experimental: { subagent_depth: 3 } } })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const root = yield* sessions.create({ location: setup.location })
        const child = yield* sessions.create({ parentID: root.id })
        const grandchild = yield* sessions.create({ parentID: child.id })
        expect(yield* rootMode(grandchild.id)).toBe("default")

        yield* select(root.id, "accept-edits")
        const service = yield* modes(grandchild.id)
        expect(yield* service.resolve(grandchild.id)).toMatchObject({ root: root.id, rootMode: "accept-edits" })
        expect(yield* rootMode(child.id)).toBe("accept-edits")
        expect((yield* service.state(grandchild.id)).mode).toBe("accept-edits")
        expect((yield* service.state(grandchild.id)).root).toBe(root.id)
        // No event on either child: the change is the root's alone.
        expect(yield* modeEvents(child.id)).toEqual([])
        expect(yield* modeEvents(grandchild.id)).toEqual([])

        yield* select(root.id, "default")
        expect(yield* rootMode(grandchild.id)).toBe("default")

        // A child cannot select a mode of its own.
        const refused = yield* select(child.id, "accept-edits").pipe(Effect.flip)
        expect(refused).toBeInstanceOf(PermissionMode.ChildError)
        expect(yield* modeEvents(child.id)).toEqual([])
        expect(yield* rootMode(grandchild.id)).toBe("default")
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  it.live("a parent chain that never reaches a root resolves to default with one log line (unbounded chain)", () =>
    Effect.gen(function* () {
      const setup = yield* project()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const { db } = yield* Database.Service
        const first = yield* sessions.create({ location: setup.location, permissionMode: "accept-edits" })
        const second = yield* sessions.create({ location: setup.location, permissionMode: "accept-edits" })
        const service = yield* modes(first.id)
        // A forged cycle in the database: each is the other's parent.
        yield* db
          .update(SessionTable)
          .set({ parent_id: second.id })
          .where(eq(SessionTable.id, first.id))
          .run()
          .pipe(Effect.orDie)
        yield* db
          .update(SessionTable)
          .set({ parent_id: first.id })
          .where(eq(SessionTable.id, second.id))
          .run()
          .pipe(Effect.orDie)
        const lines: string[] = []
        const resolved = yield* logged(lines, service.resolve(first.id))
        expect(resolved.rootMode).toBe("default")
        // One line, naming the chain it gave up on.
        expect(lines.filter((line) => line.includes(first.id) || line.includes(second.id))).toHaveLength(1)
        // Control: an unforged root of the same mode resolves to it.
        const intact = yield* sessions.create({ location: setup.location, permissionMode: "accept-edits" })
        expect(yield* rootMode(intact.id)).toBe("accept-edits")
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // T12, forced timing: the select and the child's creation start at the same moment, every round.
  it.live("a select and a create of a child in the same tick agree", () =>
    Effect.gen(function* () {
      const setup = yield* project()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        for (let round = 0; round < 10; round++) {
          const root = yield* sessions.create({ location: setup.location })
          const service = yield* modes(root.id)
          const barrier = yield* Deferred.make<void>()
          const selecting = yield* Deferred.await(barrier).pipe(
            Effect.andThen(service.select({ sessionID: root.id, mode: "accept-edits", source: "api" })),
            Effect.forkScoped({ startImmediately: true }),
          )
          const creating = yield* Deferred.await(barrier).pipe(
            Effect.andThen(sessions.create({ parentID: root.id })),
            Effect.flatMap((child) =>
              service.resolve(child.id).pipe(Effect.map((first) => ({ child, first: first.rootMode }))),
            ),
            Effect.forkScoped({ startImmediately: true }),
          )
          yield* Deferred.succeed(barrier, undefined)
          yield* Fiber.join(selecting)
          const created = yield* Fiber.join(creating)
          expect(["accept-edits", "default"]).toContain(created.first)
          expect((yield* service.resolve(created.child.id)).rootMode).toBe("accept-edits")
          expect(yield* modeEvents(created.child.id)).toEqual([])
        }
      }).pipe(Effect.provide(setup.stack))
    }),
  )
})

describe("PermissionMode: fork and plan", () => {
  // T7. A fork starts from the launch mode, as the reference's does; plan comes with the copied agent. Mutation: copy the
  // stored mode into the fork.
  it.live("a fork starts in default and keeps plan through its agent", () =>
    Effect.gen(function* () {
      const setup = yield* project()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const bypass = yield* sessions.create({ location: setup.location, permissionMode: "bypass" })
        expect([bypass.permissionMode, bypass.allowBypass]).toEqual(["bypass", true])
        yield* settle(bypass.id)
        const fromBypass = yield* sessions.fork({ sessionID: bypass.id })
        expect([fromBypass.permissionMode, fromBypass.allowBypass]).toEqual(["default", false])
        expect(yield* rootMode(fromBypass.id)).toBe("default")
        expect(yield* rootMode(bypass.id)).toBe("bypass")

        const planning = yield* sessions.create({ location: setup.location, permissionMode: "plan" })
        expect(planning.agent).toBe(plan)
        yield* settle(planning.id)
        const fromPlan = yield* sessions.fork({ sessionID: planning.id })
        expect(fromPlan.agent).toBe(plan)
        expect(yield* rootMode(fromPlan.id)).toBe("plan")
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // T13. Plan is the plan agent, and the stored mode is what leaving plan returns to. Mutation: write `plan` as a stored
  // mode; leaving plan then stays in plan.
  it.live("selecting plan is an agent switch and leaving restores the stored mode: by plan approval", () =>
    Effect.gen(function* () {
      const setup = yield* project()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const created = yield* sessions.create({ location: setup.location, agent: build })
        yield* select(created.id, "accept-edits")
        yield* select(created.id, "plan")
        expect(yield* sessions.get(created.id)).toMatchObject({ agent: plan, permissionMode: "accept-edits" })
        expect(yield* rootMode(created.id)).toBe("plan")
        // Selecting plan again while in plan changes nothing.
        yield* select(created.id, "plan")

        const approved = yield* approvePlan(created.id)
        expect(approved.output).toEqual({ approved: true })
        expect(yield* sessions.get(created.id)).toMatchObject({ agent: build, permissionMode: "accept-edits" })
        expect(yield* rootMode(created.id)).toBe("accept-edits")
        // One mode event, for accept-edits; plan went through the agent both ways.
        const events = yield* modeEvents(created.id)
        expect(events).toHaveLength(1)
        expect(events).toMatchObject([{ mode: "accept-edits", source: "api" }])
        expect(yield* sessions.messages({ sessionID: created.id, type: "agent-switched", order: "asc" })).toMatchObject(
          [
            { agent: plan, previous: build },
            { agent: build, previous: plan },
          ],
        )
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  it.live("selecting plan is an agent switch and leaving restores the stored mode: by selecting another mode", () =>
    Effect.gen(function* () {
      const setup = yield* project()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const created = yield* sessions.create({ location: setup.location, agent: build })
        yield* select(created.id, "accept-edits")
        // The effective mode is already accept-edits: selecting it again writes nothing.
        yield* select(created.id, "accept-edits")
        yield* select(created.id, "plan")
        yield* select(created.id, "default")
        expect(yield* sessions.get(created.id)).toMatchObject({ agent: build, permissionMode: "default" })
        expect(yield* rootMode(created.id)).toBe("default")
        const events = yield* modeEvents(created.id)
        expect(events).toHaveLength(2)
        expect(events).toMatchObject([{ mode: "accept-edits" }, { mode: "default" }])
        expect(events.some((event) => event.mode === "plan")).toBe(false)
        expect(yield* sessions.messages({ sessionID: created.id, type: "agent-switched", order: "asc" })).toMatchObject(
          [
            { agent: plan, previous: build },
            { agent: build, previous: plan },
          ],
        )
      }).pipe(Effect.provide(setup.stack))
    }),
  )
})
