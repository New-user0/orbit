import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { and, asc, eq } from "drizzle-orm"
import { DateTime, Deferred, Effect, Fiber, Layer, LayerMap, Logger, RcMap, References, Schema, Stream } from "effect"
import { Document, Info } from "@orbit/schema/config"
import { Event } from "@orbit/schema/event"
import type { Permission } from "@orbit/schema/permission"
import { Workspace } from "@orbit/schema/workspace"
import { Config } from "@orbit/core/config"
import { Agent } from "@orbit/core/agent"
import { Bus } from "@orbit/core/bus"
import { Credential } from "@orbit/core/credential"
import { Database } from "@orbit/core/database/database"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { EventSequenceTable, EventTable } from "@orbit/core/event/sql"
import { Watcher } from "@orbit/core/filesystem/watcher"
import { Instance } from "@orbit/core/instance"
import { Location } from "@orbit/core/location"
import { LocationServiceMap } from "@orbit/core/location-service-map"
import type { LocationServices } from "@orbit/core/location-services"
import { ManagedPolicy } from "@orbit/core/managed-policy"
import { ManagedSettings } from "@orbit/core/managed-settings"
import { PermissionMode } from "@orbit/core/permission/mode"
import { Plugin } from "@orbit/core/plugin/service"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { SessionEvent } from "@orbit/core/session/event"
import { SessionExecution } from "@orbit/core/session/execution"
import { SessionProjector } from "@orbit/core/session/projector"
import { SessionTable } from "@orbit/core/session/sql"
import { SessionStore } from "@orbit/core/session/store"
import { WellKnown } from "@orbit/core/wellknown"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { makeLocationNode } from "@orbit/util/effect/app-node"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { repository } from "../fixture/git"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

// permissions-5b: the doors of the durable mode that the spec tests do not reach: a selection that policy refuses, a
// Location that cannot start, and the projection of a run's selection that permissions-5b-p3 publishes.

const it = testEffect(Layer.empty)

// Each row starts one or two servers over a new git repository. The slowest row took 1.6 s in Linux Docker (4 CPUs, two
// workers, coverage) and 3.7 s on Windows with four busy loops beside two workers, against bun's 5 s default.
setDefaultTimeout(CORE_STALL_LIMIT)

const MODE_EVENT = Event.versionedType("session.permission.mode.selected", 1)
const AGENT_EVENT = Event.versionedType("session.agent.selected", 1)

const server = Effect.fn("server")(function* (
  options: {
    readonly bypassDisabled?: boolean
    readonly config?: Record<string, unknown>
    /** What the user's global `orbit.json` says. */
    readonly globalConfig?: Record<string, unknown>
    readonly locations?: Layer.Layer<LocationServiceMap.Service>
    /** What the managed settings file says beside the policy flag. */
    readonly managed?: Record<string, unknown>
    readonly replacements?: LayerNode.Replacements
  } = {},
) {
  const root = (yield* tmpdirScoped()).path
  const repo = path.join(root, "repo")
  const watched: unknown[] = []
  yield* repository(repo)
  yield* Effect.promise(async () => {
    await fs.mkdir(path.join(root, "managed"))
    if (options.globalConfig) {
      await fs.mkdir(path.join(root, "config"), { recursive: true })
      await fs.writeFile(path.join(root, "config", "orbit.json"), JSON.stringify(options.globalConfig))
    }
    if (options.bypassDisabled || options.managed)
      await fs.writeFile(
        path.join(root, "managed", "managed-settings.json"),
        JSON.stringify({
          ...options.managed,
          ...(options.bypassDisabled ? { managed: { disable_bypass_permissions: true } } : {}),
        }),
      )
    if (options.config) await fs.writeFile(path.join(repo, "orbit.json"), JSON.stringify(options.config))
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
      LocationServiceMap.node,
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
      // Watches are recorded and never made.
      Watcher.node.replace(
        Layer.succeed(Watcher.Service, {
          subscribe: (input) => Effect.sync(() => watched.push(input)).pipe(Effect.as(Stream.empty)),
        }),
      ),
      offlineModels,
      ...(options.locations === undefined ? [] : [LocationServiceMap.node.replace(options.locations)]),
      ...(options.replacements ?? []),
    ],
  )
  return { root, location: Location.Ref.make({ directory: AbsolutePath.make(repo) }), stack, watched }
})

/**
 * The Location's real config node, which also runs `hooks.build` while one is built and `hooks.release` when its scope
 * closes, for a test to hold either moment open.
 */
const hookedConfig = (hooks: { readonly build?: Effect.Effect<void>; readonly release?: Effect.Effect<void> }) =>
  Config.node.replace(
    makeLocationNode({
      service: Config.Service,
      layer: Layer.merge(
        Config.layer(),
        Layer.effectDiscard(
          (hooks.build ?? Effect.void).pipe(Effect.andThen(Effect.addFinalizer(() => hooks.release ?? Effect.void))),
        ),
      ),
      deps: [
        Watcher.node,
        Bus.node,
        FSUtil.node,
        Global.node,
        Location.node,
        Credential.node,
        ManagedSettings.node,
        WellKnown.node,
        WorkspaceTrust.node,
      ],
    }),
  )

/** The first time it runs, signals `reached` and waits for `gate`; every later run passes straight through. */
const once = (reached: Deferred.Deferred<void>, gate: Deferred.Deferred<void>) => {
  const state = { first: true }
  return Effect.suspend(() => {
    if (!state.first) return Effect.void
    state.first = false
    return Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(gate)))
  })
}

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

const modes = Effect.fn("modes")(function* (sessionID: Session.ID) {
  const sessions = yield* Session.Service
  const instances = yield* Instance.Service
  return yield* instances.provide(yield* sessions.get(sessionID))(PermissionMode.Service.use(Effect.succeed))
})

const modeEvents = Effect.fn("modeEvents")(function* (sessionID: Session.ID, type = MODE_EVENT) {
  const { db } = yield* Database.Service
  const rows = yield* db
    .select({ data: EventTable.data })
    .from(EventTable)
    .where(and(eq(EventTable.aggregate_id, sessionID), eq(EventTable.type, type)))
    .orderBy(asc(EventTable.seq))
    .all()
    .pipe(Effect.orDie)
  return rows.map((row) => row.data)
})

describe("PermissionMode: select, resolve and state", () => {
  it.live("refuses bypass while policy turns it off, and selects it otherwise", () =>
    Effect.gen(function* () {
      const off = yield* server({ bypassDisabled: true })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const created = yield* sessions.create({ location: off.location })
        const service = yield* modes(created.id)
        const error = yield* service.select({ sessionID: created.id, mode: "bypass", source: "api" }).pipe(Effect.flip)
        expect(error).toBeInstanceOf(PermissionMode.UnavailableError)
        expect(error).toMatchObject({ mode: "bypass" })
        expect(error.message).toBe("The bypass permission mode is turned off by organization policy")
        expect(yield* modeEvents(created.id)).toEqual([])
        expect((yield* service.resolve(created.id)).rootMode).toBe("default")
        // Another mode is still selected under the same policy.
        yield* service.select({ sessionID: created.id, mode: "accept-edits", source: "api" })
        expect((yield* sessions.get(created.id)).permissionMode).toBe("accept-edits")
      }).pipe(Effect.provide(off.stack))

      // Control: the same selection with the managed flag off, on a root that may use bypass (permissions-5c).
      const open = yield* server()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const created = yield* sessions.create({ location: open.location, allowBypass: true })
        const service = yield* modes(created.id)
        yield* service.select({ sessionID: created.id, mode: "bypass", source: "api" })
        expect(yield* modeEvents(created.id)).toMatchObject([
          { mode: "default", source: "create", allow_bypass: true },
          { mode: "bypass", source: "api" },
        ])
        expect((yield* service.state(created.id)).mode).toBe("bypass")
      }).pipe(Effect.provide(open.stack))
    }),
  )

  it.live("reports an unknown session", () =>
    Effect.gen(function* () {
      const setup = yield* server()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const created = yield* sessions.create({ location: setup.location })
        const service = yield* modes(created.id)
        const missing = Session.ID.create()
        expect(
          yield* service.select({ sessionID: missing, mode: "accept-edits", source: "api" }).pipe(Effect.flip),
        ).toBeInstanceOf(Session.NotFoundError)
        expect(yield* service.resolve(missing).pipe(Effect.flip)).toBeInstanceOf(Session.NotFoundError)
        // A child whose parent row is gone has no root to follow.
        const child = yield* sessions.create({ parentID: created.id })
        const { db } = yield* Database.Service
        yield* db
          .update(SessionTable)
          .set({ parent_id: missing })
          .where(eq(SessionTable.id, child.id))
          .run()
          .pipe(Effect.orDie)
        // Read at every check, it logs once.
        const lines: string[] = []
        const resolved = yield* logged(lines, Effect.all([service.resolve(child.id), service.resolve(child.id)]))
        expect(resolved).toMatchObject([
          { rootMode: "default", chain: [child.id] },
          { rootMode: "default", chain: [child.id] },
        ])
        expect(lines.filter((line) => line.includes(child.id))).toHaveLength(1)
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  it.live("leaving plan for the mode it kept switches the agent back and writes no mode event", () =>
    Effect.gen(function* () {
      const setup = yield* server()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const created = yield* sessions.create({ location: setup.location, agent: Agent.ID.make("build") })
        const service = yield* modes(created.id)
        yield* service.select({ sessionID: created.id, mode: "accept-edits", source: "api" })
        yield* service.select({ sessionID: created.id, mode: "plan", source: "api" })
        yield* service.select({ sessionID: created.id, mode: "accept-edits", source: "api" })
        expect(yield* sessions.get(created.id)).toMatchObject({ agent: "build", permissionMode: "accept-edits" })
        expect(yield* modeEvents(created.id)).toMatchObject([{ mode: "accept-edits" }])
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // Mutations: switch to plan without naming the agent it left; leave plan for the default agent; record every
  // selection as the client's.
  it.live("leaving plan returns to the agent the session planned from, and each selection records who made it", () =>
    Effect.gen(function* () {
      // Leaving plan goes back only to an agent the Location has, so the person's config defines the one planned from.
      const setup = yield* server({ config: { agents: { review: { mode: "primary", description: "Reviews" } } } })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const created = yield* sessions.create({ location: setup.location, agent: Agent.ID.make("review") })
        const service = yield* modes(created.id)
        yield* service.select({ sessionID: created.id, mode: "accept-edits", source: "tool" })
        yield* service.select({ sessionID: created.id, mode: "plan", source: "api" })
        expect(yield* sessions.get(created.id)).toMatchObject({ agent: "plan" })
        yield* service.select({ sessionID: created.id, mode: "dont-ask", source: "policy" })
        expect(yield* sessions.get(created.id)).toMatchObject({ agent: "review", permissionMode: "dont-ask" })
        expect(yield* modeEvents(created.id)).toMatchObject([
          { mode: "accept-edits", source: "tool" },
          { mode: "dont-ask", source: "policy" },
        ])
        // Each switch names the agent it left, as a client reading the event stream sees it.
        expect(yield* modeEvents(created.id, AGENT_EVENT)).toEqual([
          { sessionID: created.id, agent: "plan", previous: "review" },
          { sessionID: created.id, agent: "review", previous: "plan" },
        ])
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // The fibers yield after every operation, so each selection reads the session before another one is written unless the
  // session's lock orders them. Mutation: select without the lock; every selection reads default and is written.
  it.live("selections of one session made together write one event", () =>
    Effect.gen(function* () {
      const setup = yield* server()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const created = yield* sessions.create({ location: setup.location })
        const service = yield* modes(created.id)
        yield* Effect.all(
          Array.from({ length: 4 }, () =>
            service.select({ sessionID: created.id, mode: "accept-edits", source: "api" }),
          ),
          { concurrency: "unbounded" },
        ).pipe(Effect.provideService(References.MaxOpsBeforeYield, 16))
        expect(yield* modeEvents(created.id)).toHaveLength(1)
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // A replayed selection dates the session by when it was made, not by when it was read again. Mutation: leave the time
  // to the row's update clock.
  it.live("a selection dates the session's update by the selection's own time", () =>
    Effect.gen(function* () {
      const setup = yield* server()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const bus = yield* Bus.Service
        const { db } = yield* Database.Service
        const created = yield* sessions.create({ location: setup.location })
        const last = yield* db
          .select({ seq: EventSequenceTable.seq })
          .from(EventSequenceTable)
          .where(eq(EventSequenceTable.aggregate_id, created.id))
          .get()
          .pipe(Effect.orDie)
        const made = DateTime.toEpochMillis(created.time.created) + 60_000
        yield* bus.replay({
          id: Event.ID.create(),
          created: made,
          type: MODE_EVENT,
          seq: (last?.seq ?? 0) + 1,
          aggregateID: created.id,
          data: { sessionID: created.id, mode: "accept-edits", source: "api" },
        })
        const after = yield* sessions.get(created.id)
        expect(after.permissionMode).toBe("accept-edits")
        expect(DateTime.toEpochMillis(after.time.updated)).toBe(made)
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  it.live("state names the root, whether bypass is available and no notice for a session that started as asked", () =>
    Effect.gen(function* () {
      const setup = yield* server()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const created = yield* sessions.create({ location: setup.location, permissionMode: "bypass" })
        const child = yield* sessions.create({ parentID: created.id })
        const service = yield* modes(child.id)
        expect(yield* service.state(child.id)).toEqual({
          mode: "bypass",
          root: created.id,
          allow_bypass: true,
          available: ["default", "accept-edits", "plan", "bypass", "dont-ask"],
          unavailable: [{ mode: "auto", reason: "unsupported", message: expect.any(String) }],
        })
        expect(yield* service.resolve(child.id)).toEqual({
          root: created.id,
          rootMode: "bypass",
          chain: [child.id, created.id],
        })
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // A selection that does not name allow_bypass leaves it as it was. Mutation: project a missing allow_bypass as false.
  for (const row of [
    { start: { allowBypass: true }, select: ["accept-edits", "dont-ask", "default"] },
    { start: { permissionMode: "bypass" }, select: ["default", "accept-edits"] },
    { start: { permissionMode: "plan", allowBypass: true }, select: ["accept-edits", "plan", "default"] },
  ] as const)
    it.live(`a later selection keeps bypass available for a session created with ${JSON.stringify(row.start)}`, () =>
      Effect.gen(function* () {
        const setup = yield* server()
        yield* Effect.gen(function* () {
          const sessions = yield* Session.Service
          const created = yield* sessions.create({ location: setup.location, ...row.start })
          const service = yield* modes(created.id)
          for (const mode of row.select) {
            yield* service.select({ sessionID: created.id, mode, source: "api" })
            expect(yield* sessions.get(created.id)).toMatchObject({
              permissionMode: mode === "plan" ? "accept-edits" : mode,
              allowBypass: true,
            })
            expect(yield* service.state(created.id)).toMatchObject({ mode, allow_bypass: true })
          }
          // A selection was written each time the kept mode changed, so the rows above did reach the projection.
          expect((yield* modeEvents(created.id)).length).toBeGreaterThan(1)
        }).pipe(Effect.provide(setup.stack))
      }),
    )

  // clients-ux-18: a selection of the mode the session is in that gives or takes bypass writes only that, and one that
  // changes nothing writes nothing. Mutation: leave a change of allow_bypass out of what decides a write (the first
  // selection writes nothing), or write allow_bypass when it is unchanged (the repeat writes a second event).
  it.live("a selection of the same mode that changes only allow_bypass writes it, and a repeat writes nothing", () =>
    Effect.gen(function* () {
      const setup = yield* server()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const created = yield* sessions.create({ location: setup.location })
        const service = yield* modes(created.id)
        yield* service.select({ sessionID: created.id, mode: "default", source: "api", allowBypass: true })
        expect(yield* service.state(created.id)).toMatchObject({ mode: "default", allow_bypass: true })
        expect(yield* modeEvents(created.id)).toEqual([
          { sessionID: created.id, mode: "default", source: "api", allow_bypass: true },
        ])
        yield* service.select({ sessionID: created.id, mode: "default", source: "api", allowBypass: true })
        yield* service.select({ sessionID: created.id, mode: "default", source: "api" })
        expect(yield* modeEvents(created.id)).toHaveLength(1)
        yield* service.select({ sessionID: created.id, mode: "default", source: "api", allowBypass: false })
        expect(yield* service.state(created.id)).toMatchObject({ mode: "default", allow_bypass: false })
        expect((yield* modeEvents(created.id)).at(-1)).toEqual({
          sessionID: created.id,
          mode: "default",
          source: "api",
          allow_bypass: false,
        })
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // clients-ux-18: a selection makes bypass available only while bypass would be available with it, as creating a session
  // decides it ("allow_bypass is not recorded while policy turns bypass off" below), so the session does not get bypass
  // once the policy lifts. Mutation: grant allow_bypass whenever the selected mode is available (both selections record
  // it). Control: the same selections with the policy off record it.
  for (const bypassDisabled of [true, false])
    it.live(
      `a selection's allow_bypass is ${bypassDisabled ? "not recorded while policy turns bypass off" : "recorded with no policy (control)"}`,
      () =>
        Effect.gen(function* () {
          const setup = yield* server({ bypassDisabled })
          yield* Effect.gen(function* () {
            const sessions = yield* Session.Service
            const created = yield* sessions.create({ location: setup.location })
            const service = yield* modes(created.id)
            yield* service.select({ sessionID: created.id, mode: "default", source: "api", allowBypass: true })
            yield* service.select({ sessionID: created.id, mode: "accept-edits", source: "api", allowBypass: true })
            expect(yield* service.state(created.id)).toMatchObject({
              mode: "accept-edits",
              allow_bypass: !bypassDisabled,
            })
            expect((yield* sessions.get(created.id)).allowBypass).toBe(!bypassDisabled)
            expect(yield* modeEvents(created.id)).toEqual(
              bypassDisabled
                ? [{ sessionID: created.id, mode: "accept-edits", source: "api" }]
                : [
                    { sessionID: created.id, mode: "default", source: "api", allow_bypass: true },
                    { sessionID: created.id, mode: "accept-edits", source: "api" },
                  ],
            )
          }).pipe(Effect.provide(setup.stack))
        }),
    )

  it.live("a session deeper than the subagent depth limit reads as default", () =>
    Effect.gen(function* () {
      // The default limit admits a child and no grandchild.
      const setup = yield* server()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const created = yield* sessions.create({ location: setup.location, permissionMode: "accept-edits" })
        const child = yield* sessions.create({ parentID: created.id })
        const grandchild = yield* sessions.create({ parentID: child.id })
        const service = yield* modes(created.id)
        expect((yield* service.resolve(child.id)).rootMode).toBe("accept-edits")
        expect(yield* service.resolve(grandchild.id)).toMatchObject({
          rootMode: "default",
          chain: [grandchild.id, child.id],
        })
      }).pipe(Effect.provide(setup.stack))
    }),
  )
})

// Class 8: the mode reported or resolved is never wider than the one in force. Plan is the agent a session runs as, and
// a session without an agent of its own runs as the configured default, so each way of making plan the agent in force
// is a row, with a control beside it. Mutation: decide plan by the session's own agent alone; the rows that run as plan
// by default then report and resolve their kept mode, and selecting another mode leaves the agent where it was.
describe("PermissionMode: the agent in force decides plan", () => {
  const rows: ReadonlyArray<{
    readonly name: string
    readonly config?: Record<string, unknown>
    readonly globalConfig?: Record<string, unknown>
    /** The session's own agent; none leaves it to the configured default. */
    readonly agent?: string
    /** The agent the session runs as, as the runner picks it through `Agent.select`. */
    readonly running: string
    /** Whether the row also selects modes; leaving plan needs an agent to go back to. */
    readonly selects?: false
  }> = [
    { name: "the project's default agent is plan", config: { default_agent: "plan" }, running: "plan" },
    { name: "the user's default agent is plan", globalConfig: { default_agent: "plan" }, running: "plan" },
    {
      name: "build is turned off and plan is the next primary agent",
      config: { agents: { build: { disabled: true } } },
      running: "plan",
      selects: false,
    },
    {
      name: "the user's default is plan and the project's is build",
      globalConfig: { default_agent: "plan" },
      config: { default_agent: "build" },
      running: "build",
    },
    { name: "no default agent is configured", running: "build" },
    {
      name: "the session has an agent of its own",
      config: { default_agent: "plan" },
      agent: "build",
      running: "build",
    },
  ]

  for (const row of rows)
    it.live(`a session that runs as ${row.running} because ${row.name} reports and leaves plan as it runs`, () =>
      Effect.gen(function* () {
        const setup = yield* server({ config: row.config, globalConfig: row.globalConfig })
        yield* Effect.gen(function* () {
          const sessions = yield* Session.Service
          const instances = yield* Instance.Service
          const created = yield* sessions.create({
            location: setup.location,
            ...(row.agent === undefined ? {} : { agent: Agent.ID.make(row.agent) }),
          })
          const child = yield* sessions.create({ parentID: created.id })
          const service = yield* modes(created.id)
          const running = () =>
            instances.provide(created)(
              Effect.gen(function* () {
                const agents = yield* Agent.Service
                const session = yield* sessions.get(created.id)
                yield* Plugin.awaitActivation
                return (yield* agents.select(session.agent)).id
              }),
            )
          // The fixture: the row's config makes the runner pick the agent the row names.
          expect(yield* running()).toBe(Agent.ID.make(row.running))
          const inForce = row.running === "plan" ? "plan" : "default"

          expect(yield* service.state(created.id)).toMatchObject({ mode: inForce, root: created.id })
          expect(yield* service.state(child.id)).toMatchObject({ mode: inForce, root: created.id })
          expect((yield* service.resolve(created.id)).rootMode).toBe(inForce)
          expect((yield* service.resolve(child.id)).rootMode).toBe(inForce)
          if (row.selects === false) return

          // Selecting the mode in force changes nothing.
          yield* service.select({ sessionID: created.id, mode: inForce, source: "api" })
          expect(yield* modeEvents(created.id, AGENT_EVENT)).toEqual([])
          expect(yield* modeEvents(created.id)).toEqual([])

          // Selecting another mode leaves plan for the agent the runner falls back to, never plan itself.
          yield* service.select({ sessionID: created.id, mode: "accept-edits", source: "api" })
          expect(yield* running()).toBe(Agent.ID.make("build"))
          expect(yield* modeEvents(created.id, AGENT_EVENT)).toEqual(
            // The switch names the agent the session ran as, the configured default, though it has none of its own.
            row.running === "plan" ? [{ sessionID: created.id, agent: "build", previous: "plan" }] : [],
          )
          expect(yield* sessions.get(created.id)).toMatchObject({ permissionMode: "accept-edits" })
          expect(yield* service.state(created.id)).toMatchObject({ mode: "accept-edits" })
          expect((yield* service.resolve(child.id)).rootMode).toBe("accept-edits")

          // Selecting plan enters it again, whatever the default.
          yield* service.select({ sessionID: created.id, mode: "plan", source: "api" })
          expect(yield* running()).toBe(Agent.ID.make("plan"))
          expect((yield* service.resolve(child.id)).rootMode).toBe("plan")
        }).pipe(Effect.provide(setup.stack))
      }),
    )

  // Forced timing: the plan agent is a plugin's, and a Location activates its plugins after it starts, so until then a
  // default of plan is not an agent that exists and the default falls to build. The runner waits for the plugins before
  // it picks the agent, and so do these. The test holds activation open from before the first read, so every read and
  // selection lands in that window. Mutation: decide plan without waiting; both fibers finish while activation is held.
  it.live("a read and a selection made before the plugins are active wait for them", () =>
    Effect.gen(function* () {
      const setup = yield* server({ config: { default_agent: "plan" } })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const instances = yield* Instance.Service
        const created = yield* sessions.create({ location: setup.location })
        const child = yield* sessions.create({ parentID: created.id })
        const release = yield* instances.provide(created)(Plugin.Service.use((plugins) => plugins.hold()))
        const service = yield* modes(created.id)
        const before = yield* service.state(child.id).pipe(Effect.forkChild({ startImmediately: true }))
        const selecting = yield* service
          .select({ sessionID: created.id, mode: "accept-edits", source: "api" })
          .pipe(Effect.forkChild({ startImmediately: true }))
        // Long enough for either to finish many times over if it did not wait: each is a few database reads.
        yield* Effect.sleep("200 millis")
        expect(before.pollUnsafe()).toBeUndefined()
        expect(selecting.pollUnsafe()).toBeUndefined()
        yield* release
        expect(yield* Fiber.join(before)).toMatchObject({ mode: "plan", root: created.id })
        yield* Fiber.join(selecting)
        expect(yield* modeEvents(created.id, AGENT_EVENT)).toEqual([
          { sessionID: created.id, agent: "build", previous: "plan" },
        ])
        expect(yield* service.state(child.id)).toMatchObject({ mode: "accept-edits" })
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // A move changes only the moved session's folder, so a child made before its root moved stays in the old one and asks
  // from there. The root runs as its new folder's services pick its agent, and that is the mode the child follows.
  // Mutation: decide the root's agent with the services of the Location that asks; the plan row then reports the kept
  // accept-edits from the child's folder, and the unreadable row reports it too.
  const moves = [
    { name: "whose default agent is plan", config: { default_agent: "plan" }, running: "plan", inForce: "plan" },
    {
      name: "whose default agent is build",
      config: { default_agent: "build" },
      running: "build",
      inForce: "accept-edits",
    },
  ] as const
  for (const move of moves)
    it.live(`a child left in the folder its root moved from follows the root's new folder, ${move.name}`, () =>
      Effect.gen(function* () {
        const setup = yield* server()
        const destination = path.join(setup.root, "destination")
        yield* repository(destination)
        yield* Effect.promise(() => fs.writeFile(path.join(destination, "orbit.json"), JSON.stringify(move.config)))
        yield* Effect.gen(function* () {
          const sessions = yield* Session.Service
          const instances = yield* Instance.Service
          const created = yield* sessions.create({ location: setup.location })
          const child = yield* sessions.create({ parentID: created.id })
          yield* (yield* modes(created.id)).select({ sessionID: created.id, mode: "accept-edits", source: "api" })
          yield* moveTo(created.id, destination)
          const moved = yield* sessions.get(created.id)
          // The fixture: the root is in its new folder and runs as that folder's default; the child is where it was.
          expect(moved.location.directory).toBe(AbsolutePath.make(destination))
          expect((yield* sessions.get(child.id)).location.directory).toBe(setup.location.directory)
          expect(
            yield* instances.provide(moved)(
              Effect.gen(function* () {
                const agents = yield* Agent.Service
                yield* Plugin.awaitActivation
                return (yield* agents.select(moved.agent)).id
              }),
            ),
          ).toBe(Agent.ID.make(move.running))

          const root = yield* modes(created.id)
          const asking = yield* modes(child.id)
          expect(yield* root.state(created.id)).toMatchObject({ mode: move.inForce, root: created.id })
          expect(yield* asking.state(child.id)).toMatchObject({ mode: move.inForce, root: created.id })
          expect(yield* asking.state(created.id)).toMatchObject({ mode: move.inForce, root: created.id })
          expect((yield* asking.resolve(child.id)).rootMode).toBe(move.inForce)
        }).pipe(Effect.provide(setup.stack))
      }),
    )

  // A root moved to a folder that is gone runs as no agent there, since that folder's services cannot start. A child left
  // behind then reads what the root's row records, never wider than default, and selecting on the root decides plan the
  // same way. Each root starts in a folder whose default agent is plan, and each is logged once however often it is
  // asked. The control is each child before its root moves. Mutations: read every such root as default (the dont-ask
  // and both plan rows); read the kept mode as it is (the accept-edits, auto and bypass rows); place plan or dont-ask at
  // or above default (the history plan or the dont-ask row); decide with the asking
  // Location's agents (each row but the first and the last reads its known mode); read the agent as not plan in select
  // (both plan rows write the wrong events); compare select with the narrowed read (the accept-edits row writes no mode
  // event); log at every check (more than one line).
  const unstartable: ReadonlyArray<{
    readonly name: string
    readonly create?: "plan" | "bypass"
    readonly select: ReadonlyArray<Permission.Mode>
    /** A kept mode written to the row as a history from another build would leave it. */
    readonly forge?: string
    readonly before: Permission.Mode
    readonly after: Permission.Mode
    readonly selecting: Permission.Mode
    readonly writes: { readonly agent: number; readonly mode: number }
  }> = [
    {
      name: "no agent recorded, under the folder's default plan",
      select: [],
      before: "plan",
      after: "default",
      selecting: "default",
      writes: { agent: 0, mode: 0 },
    },
    {
      name: "a kept accept-edits",
      select: ["accept-edits"],
      before: "accept-edits",
      after: "default",
      selecting: "default",
      writes: { agent: 0, mode: 1 },
    },
    // Auto cannot be selected (permissions-5c), so it is kept as a history from another build leaves it, and the
    // selection after the move compares default with it. Nothing can run auto yet, so its own folder reads it as default
    // before the move too.
    {
      name: "a kept auto",
      select: ["accept-edits"],
      forge: "auto",
      before: "default",
      after: "default",
      selecting: "default",
      writes: { agent: 0, mode: 1 },
    },
    // Bypass is selected only on a root that may use it (permissions-5c), so this one is created in bypass.
    {
      name: "a kept bypass",
      create: "bypass",
      select: ["bypass"],
      before: "bypass",
      after: "default",
      selecting: "bypass",
      writes: { agent: 0, mode: 0 },
    },
    {
      name: "a kept dont-ask",
      select: ["dont-ask"],
      before: "dont-ask",
      after: "dont-ask",
      selecting: "dont-ask",
      writes: { agent: 0, mode: 0 },
    },
    {
      name: "the plan agent recorded",
      create: "plan",
      select: [],
      before: "plan",
      after: "plan",
      selecting: "plan",
      writes: { agent: 0, mode: 0 },
    },
    {
      name: "the plan agent recorded over a kept dont-ask",
      select: ["dont-ask", "plan"],
      before: "plan",
      after: "plan",
      selecting: "accept-edits",
      writes: { agent: 1, mode: 1 },
    },
    {
      name: "a kept plan from another build's history",
      select: ["default"],
      forge: "plan",
      before: "plan",
      after: "plan",
      selecting: "plan",
      writes: { agent: 0, mode: 0 },
    },
    {
      name: "a kept default after leaving the folder's plan",
      select: ["default"],
      before: "default",
      after: "default",
      selecting: "default",
      writes: { agent: 0, mode: 0 },
    },
  ]
  it.live("a child whose root moved to a folder whose services cannot start reads what the root's row records", () =>
    Effect.gen(function* () {
      const setup = yield* server({ config: { default_agent: "plan" } })
      const lines: string[] = []
      yield* logged(
        lines,
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const { db } = yield* Database.Service
          const seen = yield* Effect.forEach(unstartable, (row, index) =>
            Effect.gen(function* () {
              const created = yield* sessions.create({ location: setup.location, permissionMode: row.create })
              const child = yield* sessions.create({ parentID: created.id })
              const own = yield* modes(created.id)
              yield* Effect.forEach(row.select, (mode) => own.select({ sessionID: created.id, mode, source: "api" }))
              if (row.forge !== undefined)
                yield* db
                  .update(SessionTable)
                  .set({ permission_mode: row.forge })
                  .where(eq(SessionTable.id, created.id))
                  .run()
                  .pipe(Effect.orDie)
              const asking = yield* modes(child.id)
              // Control: before the move, the child follows its root's known mode.
              const before = (yield* asking.resolve(child.id)).rootMode
              yield* moveTo(created.id, path.join(setup.root, "gone", String(index)))
              const after = {
                resolved: (yield* asking.resolve(child.id)).rootMode,
                child: (yield* asking.state(child.id)).mode,
                root: (yield* asking.state(created.id)).mode,
              }
              const agents = (yield* modeEvents(created.id, AGENT_EVENT)).length
              const selections = (yield* modeEvents(created.id)).length
              yield* asking.select({ sessionID: created.id, mode: row.selecting, source: "api" })
              return {
                name: row.name,
                before,
                after,
                writes: {
                  agent: (yield* modeEvents(created.id, AGENT_EVENT)).length - agents,
                  mode: (yield* modeEvents(created.id)).length - selections,
                },
                logged: lines.filter((line) => line.includes("did not start") && line.includes(created.id)).length,
              }
            }),
          )
          expect(seen).toEqual(
            unstartable.map((row) => ({
              name: row.name,
              before: row.before,
              after: { resolved: row.after, child: row.after, root: row.after },
              writes: row.writes,
              logged: 1,
            })),
          )
        }).pipe(Effect.provide(setup.stack)),
      )
    }),
  )

  // A Location is its folder and its workspace, so a root moved into a workspace over the same folder runs with that
  // workspace's services, not the folder's local ones. Here the workspace's services cannot start (its config build
  // dies), so the child left local reads default, though the folder's own services pick plan. The control is the same
  // child before its root moves. Mutation: take the asking Location's services when only the folders match (the child
  // reads the local plan, and nothing is logged).
  it.live("a child whose root moved into a workspace over the same folder follows that workspace, not the folder", () =>
    Effect.gen(function* () {
      const armed = { build: Effect.void }
      const setup = yield* server({
        config: { default_agent: "plan" },
        replacements: [hookedConfig({ build: Effect.suspend(() => armed.build) })],
      })
      const lines: string[] = []
      yield* logged(
        lines,
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const created = yield* sessions.create({ location: setup.location })
          const child = yield* sessions.create({ parentID: created.id })
          const asking = yield* modes(child.id)
          // Control: before the move, the child follows its root's plan.
          expect((yield* asking.resolve(child.id)).rootMode).toBe("plan")
          yield* moveTo(created.id, setup.location.directory, Workspace.ID.create())
          // The next config built is the one the workspace's services start with.
          armed.build = Effect.die(new Error("the workspace's services cannot start"))
          const moved = yield* sessions.get(created.id)
          expect(moved.location.directory).toBe(setup.location.directory)
          expect(moved.location.workspaceID).toBeDefined()
          expect(yield* asking.state(child.id)).toMatchObject({ mode: "default", root: created.id })
          expect(lines.filter((line) => line.includes("did not start") && line.includes(created.id))).toHaveLength(1)
        }).pipe(Effect.provide(setup.stack)),
      )
    }),
  )

  // A root's own Location decides with the services the check runs in, and never starts another copy of them (their
  // plugins, MCP servers and git probes) for a check, even once the map has let them go. The control is that the check
  // still reads plan. Mutation: borrow the root's own Location's services from the map (the check builds them again).
  it.live("a check from the root's own Location uses its services and does not start them again", () =>
    Effect.gen(function* () {
      const builds = { count: 0 }
      const setup = yield* server({
        config: { default_agent: "plan" },
        replacements: [hookedConfig({ build: Effect.sync(() => builds.count++) })],
      })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const locations = yield* LocationServiceMap.Service
        const created = yield* sessions.create({ location: setup.location })
        const own = yield* modes(created.id)
        expect(yield* own.state(created.id)).toMatchObject({ mode: "plan", root: created.id })
        yield* locations.invalidate(setup.location)
        const before = builds.count
        expect(yield* own.state(created.id)).toMatchObject({ mode: "plan", root: created.id })
        expect((yield* own.resolve(created.id)).rootMode).toBe("plan")
        expect(builds.count).toBe(before)
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // Forced timing: a check that is interrupted while the root's new folder is still starting stops at once, is not read
  // as a folder that cannot start, and leaves the folder to start for the next check. The folder's config build is held
  // from before the check until after the interrupt. Mutations: borrow the folder's services uninterruptibly (the
  // interrupt waits on the held build and the test times out); decide with the asking Location's agents (the check never
  // starts the folder, and the test times out).
  it.live("a check interrupted while the root's new folder starts is not read as a folder that cannot start", () =>
    Effect.gen(function* () {
      const booting = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const armed = { build: Effect.void }
      const setup = yield* server({ replacements: [hookedConfig({ build: Effect.suspend(() => armed.build) })] })
      const destination = path.join(setup.root, "destination")
      yield* repository(destination)
      yield* Effect.promise(() =>
        fs.writeFile(path.join(destination, "orbit.json"), JSON.stringify({ default_agent: "plan" })),
      )
      const lines: string[] = []
      yield* logged(
        lines,
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const created = yield* sessions.create({ location: setup.location })
          const child = yield* sessions.create({ parentID: created.id })
          const asking = yield* modes(child.id)
          yield* moveTo(created.id, destination)
          // The next config built is the one the new folder's services start with.
          armed.build = once(booting, gate)
          const check = yield* asking.state(child.id).pipe(Effect.forkChild({ startImmediately: true }))
          yield* Deferred.await(booting)
          yield* Fiber.interrupt(check)
          yield* Deferred.succeed(gate, undefined)
          expect(lines.filter((line) => line.includes("did not start"))).toEqual([])
          // Control: the next check starts the folder and reads its plan.
          expect(yield* asking.state(child.id)).toMatchObject({ mode: "plan", root: created.id })
        }).pipe(Effect.provide(setup.stack)),
      )
    }),
  )
})

/** Moves a session to `directory` as a committed move does: the projection of `session.moved`, in its own project. */
const moveTo = Effect.fn("moveTo")(function* (sessionID: Session.ID, directory: string, workspaceID?: Workspace.ID) {
  const bus = yield* Bus.Service
  const sessions = yield* Session.Service
  yield* bus.publish(SessionEvent.Moved, {
    sessionID,
    location: Location.Ref.make({ directory: AbsolutePath.make(directory), workspaceID }),
    projectID: (yield* sessions.get(sessionID)).projectID,
  })
})

describe("Session.create and the starting mode", () => {
  it.live("records the configured source, and gives a subagent session no mode of its own", () =>
    Effect.gen(function* () {
      const setup = yield* server({ config: { permission_mode: "accept-edits" } })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const created = yield* sessions.create({ location: setup.location })
        expect(yield* modeEvents(created.id)).toMatchObject([{ mode: "accept-edits", source: "config" }])
        const child = yield* sessions.create({ parentID: created.id })
        expect(yield* modeEvents(child.id)).toEqual([])
        expect(child.permissionMode).toBe("default")
        expect((yield* (yield* modes(child.id)).resolve(child.id)).rootMode).toBe("accept-edits")
        const refused = yield* (yield* modes(child.id))
          .select({ sessionID: child.id, mode: "bypass", source: "api" })
          .pipe(Effect.flip)
        expect(refused.message).toBe(
          `Session ${child.id} is a subagent session, which follows the mode of its top-level session`,
        )
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // The project's config is read after the user's, so its mode wins. Mutation: take the first config that sets one.
  for (const row of [
    {
      globalConfig: { permission_mode: "dont-ask" },
      config: { permission_mode: "accept-edits" },
      mode: "accept-edits",
    },
    { globalConfig: { permission_mode: "dont-ask" }, config: undefined, mode: "dont-ask" },
  ] as const)
    it.live(
      `starts in ${row.mode} when the user's config says dont-ask and the project's says ${row.config?.permission_mode ?? "nothing"}`,
      () =>
        Effect.gen(function* () {
          const setup = yield* server({ globalConfig: row.globalConfig, config: row.config })
          yield* Effect.gen(function* () {
            const sessions = yield* Session.Service
            const created = yield* sessions.create({ location: setup.location })
            expect(created.permissionMode).toBe(row.mode)
          }).pipe(Effect.provide(setup.stack))
        }),
    )

  // The managed settings file outranks every other scope, whichever mode either names. Mutation: take the first config
  // that sets a mode (the project's bypass wins).
  for (const row of [
    { managed: { permission_mode: "default" }, config: { permission_mode: "bypass" }, mode: "default" },
    { managed: { permission_mode: "accept-edits" }, config: { permission_mode: "bypass" }, mode: "accept-edits" },
    { managed: undefined, config: { permission_mode: "bypass" }, mode: "bypass" },
  ] as const)
    it.live(
      `starts in ${row.mode} when the managed settings say ${row.managed?.permission_mode ?? "nothing"} and the project's config says bypass`,
      () =>
        Effect.gen(function* () {
          const setup = yield* server({ managed: row.managed, config: row.config })
          yield* Effect.gen(function* () {
            const sessions = yield* Session.Service
            const created = yield* sessions.create({ location: setup.location })
            expect(created.permissionMode).toBe(row.mode)
            expect(yield* modeEvents(created.id)).toMatchObject(
              row.mode === "default" ? [] : [{ mode: row.mode, source: "config" }],
            )
          }).pipe(Effect.provide(setup.stack))
        }),
    )

  it.live("a plan session that may use bypass keeps default as its mode and records that bypass is available", () =>
    Effect.gen(function* () {
      const setup = yield* server()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const created = yield* sessions.create({ location: setup.location, permissionMode: "plan", allowBypass: true })
        expect(created).toMatchObject({ agent: "plan", permissionMode: "default", allowBypass: true })
        expect(yield* modeEvents(created.id)).toEqual([
          { sessionID: created.id, mode: "default", source: "create", allow_bypass: true },
        ])
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  it.live("allow_bypass is not recorded while policy turns bypass off", () =>
    Effect.gen(function* () {
      const setup = yield* server({ bypassDisabled: true })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const created = yield* sessions.create({ location: setup.location, allowBypass: true })
        expect([created.permissionMode, created.allowBypass]).toEqual(["default", false])
        expect(yield* modeEvents(created.id)).toEqual([])
      }).pipe(Effect.provide(setup.stack))
    }),
  )
})

describe("Session.create and the Location's services", () => {
  // Mutations: read the config through the Location's services (`locations.contextEffect`), which creating a session
  // then starts, with their plugins, MCP servers and git probes; or let the read's config watch its files.
  it.live("reads the configured mode without starting the Location's services or watching its files", () =>
    Effect.gen(function* () {
      const setup = yield* server({ config: { permission_mode: "accept-edits" } })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const locations = yield* LocationServiceMap.Service
        // What the host watches for itself, such as the managed settings folder.
        setup.watched.length = 0
        const created = yield* sessions.create({ location: setup.location })
        expect(created.permissionMode).toBe("accept-edits")
        expect(Array.from(yield* RcMap.keys(locations.rcMap))).toEqual([])
        expect(setup.watched).toEqual([])
        // Control: the session's own services start when something needs them, read the same config and watch it.
        expect((yield* (yield* modes(created.id)).state(created.id)).mode).toBe("accept-edits")
        expect(Array.from(yield* RcMap.keys(locations.rcMap))).toHaveLength(1)
        expect(setup.watched).not.toEqual([])
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // The config is borrowed for each creation and closed when the last borrow ends. A creation that starts while another
  // one's borrow is closing builds the config again rather than taking the one being closed, so it does not wait for that
  // close. The first borrow's close is held open here until the second creation has finished. Mutation: keep an idle
  // config (the close never comes).
  it.live("a creation that starts while another one's config is closing reads the mode without waiting for it", () =>
    Effect.gen(function* () {
      const closing = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const setup = yield* server({
        config: { permission_mode: "accept-edits" },
        replacements: [hookedConfig({ release: once(closing, gate) })],
      })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const first = yield* sessions.create({ location: setup.location }).pipe(Effect.forkChild)
        yield* Deferred.await(closing)
        const second = yield* sessions.create({ location: setup.location })
        expect(second.permissionMode).toBe("accept-edits")
        // The first creation is still inside its config's close.
        expect(first.pollUnsafe()).toBeUndefined()
        yield* Deferred.succeed(gate, undefined)
        expect((yield* Fiber.join(first)).permissionMode).toBe("accept-edits")
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // A Location whose services are still starting is not waited for: the creation reads the config alone. The services'
  // own config build is held here until the creation has finished. Mutation: read the Location's services whenever they
  // are in the map, finished or not (the creation waits on the held boot).
  it.live("a creation does not wait for a Location whose services are still starting", () =>
    Effect.gen(function* () {
      const booting = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const armed = { build: Effect.void }
      const setup = yield* server({
        config: { permission_mode: "accept-edits" },
        replacements: [hookedConfig({ build: Effect.suspend(() => armed.build) })],
      })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const created = yield* sessions.create({ location: setup.location })
        // The next config built is the one the Location's services start with.
        armed.build = once(booting, gate)
        const boot = yield* modes(created.id).pipe(Effect.forkChild)
        yield* Deferred.await(booting)
        const second = yield* sessions.create({ location: setup.location })
        expect(second.permissionMode).toBe("accept-edits")
        expect(boot.pollUnsafe()).toBeUndefined()
        yield* Deferred.succeed(gate, undefined)
        const service = yield* Fiber.join(boot)
        expect((yield* service.state(created.id)).mode).toBe("accept-edits")
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // A creation in a Location whose services run reads their live config and does not load the config again. Each load
  // logs the folder's invalid `username` once, which counts the loads. Mutation: always load the config alone. A read of
  // the config alone logs what it finds even when another read reported it (`Config.Reports`, permissions-17). Mutation:
  // let it skip what was reported (`!reports.preview` or the map's `preview: true` dropped): the second creation then
  // logs nothing.
  it.live("reads a running Location's live config instead of loading the folder's config for each session", () =>
    Effect.gen(function* () {
      const setup = yield* server({ config: { permission_mode: "accept-edits", username: 5 } })
      const lines: string[] = []
      const loads = () =>
        lines.filter((line) => line.includes("configuration normalization diagnostic") && line.includes("username"))
          .length
      yield* logged(
        lines,
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const created = yield* sessions.create({ location: setup.location })
          // Control: while the services are not running, each creation loads the config.
          const before = loads()
          expect(before).toBeGreaterThan(0)
          yield* sessions.create({ location: setup.location })
          expect(loads()).toBe(before * 2)
          // Start the Location's services; they load the config once for themselves.
          const service = yield* modes(created.id)
          expect((yield* service.state(created.id)).mode).toBe("accept-edits")
          const running = loads()
          const later = yield* Effect.forEach(
            Array.from({ length: 3 }),
            () => sessions.create({ location: setup.location }),
            { concurrency: "unbounded" },
          )
          expect(later.map((session) => session.permissionMode)).toEqual(later.map(() => "accept-edits"))
          expect(loads()).toBe(running)
        }).pipe(Effect.provide(setup.stack)),
      )
    }),
  )

  // Sessions created together in one folder each read its mode, whether they share a borrow or build their own.
  it.live("reads the configured mode for sessions created together in one folder", () =>
    Effect.gen(function* () {
      const setup = yield* server({ config: { permission_mode: "accept-edits" } })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        for (const round of [3, 3]) {
          const created = yield* Effect.forEach(
            Array.from({ length: round }),
            () => sessions.create({ location: setup.location }),
            { concurrency: "unbounded" },
          )
          expect(created.map((session) => session.permissionMode)).toEqual(created.map(() => "accept-edits"))
        }
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // A folder that is gone still has a config to read (the user's), so a requested mode is kept.
  it.live("keeps the requested mode of a session whose folder is gone", () =>
    Effect.gen(function* () {
      const setup = yield* server()
      const missing = Location.Ref.make({ directory: AbsolutePath.make(path.join(setup.root, "missing")) })
      const created = yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        return yield* sessions.create({ location: missing, permissionMode: "accept-edits" })
      }).pipe(Effect.provide(setup.stack))
      expect(created.permissionMode).toBe("accept-edits")
    }),
  )

  // Mutation: start the session in default when the map cannot read a Location's config alone.
  it.live(
    "reads the configured mode through the Location's services from a map that cannot read the config alone",
    () =>
      Effect.gen(function* () {
        const document = new Document({
          type: "document",
          info: Schema.decodeUnknownSync(Info)({ permission_mode: "accept-edits" }),
        })
        const services = Layer.effect(
          LocationServiceMap.Service,
          LayerMap.make(() => Config.testLayer([document]) as unknown as Layer.Layer<LocationServices>),
        )
        const setup = yield* server({ locations: services })
        const created = yield* Effect.gen(function* () {
          const sessions = yield* Session.Service
          return yield* sessions.create({ location: setup.location })
        }).pipe(Effect.provide(setup.stack))
        expect(created.permissionMode).toBe("accept-edits")
      }),
  )

  // A session that asks for no mode starts in default, with one log line, since the configured mode is unknown. A
  // requested mode needs no config, so it is kept as asked, and policy still refuses a requested bypass. Mutations: let a
  // failed read fail the creation; start every session in default (the requested rows fail); drop the requested
  // allow_bypass (the second row fails); skip the policy check for a requested bypass (the last row fails).
  // Each row: the requested mode and allow_bypass, then the session's agent, kept mode and whether bypass is available.
  const unreadable = [
    { requested: undefined, allowBypass: undefined, expected: [undefined, "default", false] },
    { requested: undefined, allowBypass: true, expected: [undefined, "default", true] },
    { requested: "accept-edits", allowBypass: undefined, expected: [undefined, "accept-edits", false] },
    { requested: "dont-ask", allowBypass: undefined, expected: [undefined, "dont-ask", false] },
    { requested: "plan", allowBypass: undefined, expected: ["plan", "default", false] },
    { requested: "bypass", allowBypass: undefined, expected: [undefined, "bypass", true] },
  ] as const
  const broken = Layer.effect(
    LocationServiceMap.Service,
    LayerMap.make(
      () => Layer.effectDiscard(Effect.die(new Error("broken location"))) as unknown as Layer.Layer<LocationServices>,
    ),
  )
  for (const row of unreadable)
    it.live(
      `a Location whose config cannot be read starts a session that asks for ${row.requested ?? "no mode"}${row.allowBypass ? " with bypass available" : ""}`,
      () =>
        Effect.gen(function* () {
          const setup = yield* server({ locations: broken })
          const lines: string[] = []
          const created = yield* logged(
            lines,
            Effect.gen(function* () {
              const sessions = yield* Session.Service
              return yield* sessions.create({
                location: setup.location,
                permissionMode: row.requested,
                allowBypass: row.allowBypass,
              })
            }).pipe(Effect.provide(setup.stack)),
          )
          expect([created.agent, created.permissionMode, created.allowBypass]).toEqual([...row.expected])
          expect(lines.filter((line) => line.includes("was not read") && line.includes(created.id))).toHaveLength(
            row.requested === undefined ? 1 : 0,
          )
        }),
    )

  it.live("a Location whose config cannot be read still refuses a requested bypass that policy turns off", () =>
    Effect.gen(function* () {
      const setup = yield* server({ locations: broken, bypassDisabled: true })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const error = yield* sessions.create({ location: setup.location, permissionMode: "bypass" }).pipe(Effect.flip)
        expect(error).toBeInstanceOf(PermissionMode.UnavailableError)
        expect((yield* sessions.list()).data).toEqual([])
        // Control: another requested mode is created under the same policy.
        const created = yield* sessions.create({ location: setup.location, permissionMode: "accept-edits" })
        expect([created.permissionMode, created.allowBypass]).toEqual(["accept-edits", false])
      }).pipe(Effect.provide(setup.stack))
    }),
  )
})

// permissions-5c: a new server's first session already sees the managed settings, though no Location has read its config
// yet (a server builds them with a Location's config otherwise). The Location here cannot start, so nothing but the
// session service reads them. Mutation: drop the managed settings from Session's dependencies (the request is created in
// bypass, and with bypass available).
describe("the managed settings on a new server", () => {
  it.live("are read before the first session decides its mode", () =>
    Effect.gen(function* () {
      const broken = Layer.effect(
        LocationServiceMap.Service,
        LayerMap.make(
          () => Layer.effectDiscard(Effect.die(new Error("broken location"))) as unknown as Layer.Layer<LocationServices>,
        ),
      )
      const root = (yield* tmpdirScoped()).path
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(root, "managed"))
        await fs.writeFile(
          path.join(root, "managed", "managed-settings.json"),
          JSON.stringify({ managed: { disable_bypass_permissions: true } }),
        )
      })
      // The managed settings are replaced, not listed: as in a server's graph, only what depends on them reads them.
      const stack = AppNodeBuilder.build(
        LayerNode.group([Database.node, Bus.node, SessionProjector.node, SessionStore.node, Session.node, Instance.node]),
        [
          Bus.node.replace(Bus.configured({ persist: true })),
          Global.node.replace(Global.layerWith({ home: path.join(root, "home"), config: path.join(root, "config") })),
          ManagedSettings.node.replace(ManagedSettings.configured({ directory: path.join(root, "managed") })),
          SessionExecution.node.replace(SessionExecution.noopLayer),
          Watcher.node.replace(Layer.succeed(Watcher.Service, { subscribe: () => Effect.succeed(Stream.empty) })),
          offlineModels,
          LocationServiceMap.node.replace(broken),
        ],
      )
      const location = Location.Ref.make({ directory: AbsolutePath.make(path.join(root, "repo")) })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const error = yield* sessions.create({ location, permissionMode: "bypass" }).pipe(Effect.flip)
        expect(error).toMatchObject({ _tag: "PermissionMode.UnavailableError", mode: "bypass", reason: "managed" })
        const created = yield* sessions.create({ location, allowBypass: true })
        expect([created.permissionMode, created.allowBypass]).toEqual(["default", false])
      }).pipe(Effect.provide(stack))
    }),
  )
})

describe("the projection of a run's selection", () => {
  // permissions-5b-p3 publishes these; the column and its projection land with the event, in one migration.
  it.live("arms the first restore target, keeps it on a re-send, and clears it on any other selection", () =>
    Effect.gen(function* () {
      const setup = yield* server()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const bus = yield* Bus.Service
        const { db } = yield* Database.Service
        const created = yield* sessions.create({ location: setup.location })
        const armed = () =>
          db
            .select({ run: SessionTable.permission_run, mode: SessionTable.permission_mode })
            .from(SessionTable)
            .where(eq(SessionTable.id, created.id))
            .get()
            .pipe(Effect.orDie)
        const restore = { mode: "default", allow_bypass: false }
        const select = (data: Omit<SessionEvent.PermissionModeSelected["data"], "sessionID">) =>
          bus.publish(SessionEvent.PermissionModeSelected, { sessionID: created.id, ...data })

        yield* select({ mode: "accept-edits", source: "api", scope: "run", restore })
        // The arming neither entered nor left plan, so it names no agent to go back to.
        expect(yield* armed()).toEqual({ run: { ...restore, moved: false }, mode: "accept-edits" })
        yield* select({ mode: "bypass", source: "api", scope: "run" })
        expect(yield* armed()).toEqual({ run: { ...restore, moved: false }, mode: "bypass" })
        yield* select({ mode: "default", source: "revert", scope: "run" })
        expect(yield* armed()).toEqual({ run: null, mode: "default" })

        yield* select({ mode: "accept-edits", source: "api", scope: "run", restore })
        yield* select({ mode: "dont-ask", source: "api" })
        expect(yield* armed()).toEqual({ run: null, mode: "dont-ask" })
        expect((yield* sessions.get(created.id)).allowBypass).toBe(false)
        yield* select({ mode: "dont-ask", source: "api", allow_bypass: true })
        expect((yield* sessions.get(created.id)).allowBypass).toBe(true)
      }).pipe(Effect.provide(setup.stack))
    }),
  )
})
