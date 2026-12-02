import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { and, asc, eq } from "drizzle-orm"
import { DateTime, Effect, Layer, LayerMap, Logger, RcMap, References, Schema, Stream } from "effect"
import { Document, Info } from "@orbit/schema/config"
import { Event } from "@orbit/schema/event"
import { Config } from "@orbit/core/config"
import { Agent } from "@orbit/core/agent"
import { Bus } from "@orbit/core/bus"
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
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { SessionEvent } from "@orbit/core/session/event"
import { SessionExecution } from "@orbit/core/session/execution"
import { SessionProjector } from "@orbit/core/session/projector"
import { SessionTable } from "@orbit/core/session/sql"
import { SessionStore } from "@orbit/core/session/store"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Global } from "@orbit/util/global"
import { repository } from "../fixture/git"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

// permissions-5b: the doors of the durable mode that the spec tests do not reach: a selection that policy refuses, a
// Location that cannot start, and the projection of a run's selection that permissions-5b-p3 publishes.

const it = testEffect(Layer.empty)

// Each row starts one or two servers over a new git repository. The slowest row took 1.6 s in Linux Docker (4 CPUs, two
// workers, coverage) and 3.7 s on Windows with four busy loops beside two workers, against bun's 5 s default.
setDefaultTimeout(15_000)

const MODE_EVENT = Event.versionedType("session.permission.mode.selected", 1)
const AGENT_EVENT = Event.versionedType("session.agent.selected", 1)

const server = Effect.fn("server")(function* (
  options: {
    readonly bypassDisabled?: boolean
    readonly config?: Record<string, unknown>
    /** What the user's global `orbit.json` says. */
    readonly globalConfig?: Record<string, unknown>
    readonly locations?: Layer.Layer<LocationServiceMap.Service>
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
    if (options.bypassDisabled)
      await fs.writeFile(
        path.join(root, "managed", "managed-settings.json"),
        JSON.stringify({ managed: { disable_bypass_permissions: true } }),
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
    ],
  )
  return { root, location: Location.Ref.make({ directory: AbsolutePath.make(repo) }), stack, watched }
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

      // Control: the same selection with the managed flag off.
      const open = yield* server()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const created = yield* sessions.create({ location: open.location })
        const service = yield* modes(created.id)
        yield* service.select({ sessionID: created.id, mode: "bypass", source: "api" })
        expect(yield* modeEvents(created.id)).toMatchObject([{ mode: "bypass", source: "api" }])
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
      const setup = yield* server()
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
        expect(yield* service.state(child.id)).toEqual({ mode: "bypass", root: created.id, allow_bypass: true })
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

  // The config is borrowed for each creation and closed when the last borrow ends, so creations that start while another
  // one's borrow is closing share it or build it again, and every one reads the folder's mode.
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
        expect(yield* armed()).toEqual({ run: restore, mode: "accept-edits" })
        yield* select({ mode: "bypass", source: "api", scope: "run" })
        expect(yield* armed()).toEqual({ run: restore, mode: "bypass" })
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
