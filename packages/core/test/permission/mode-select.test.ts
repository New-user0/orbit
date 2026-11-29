import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { and, asc, eq } from "drizzle-orm"
import { Effect, Layer, Logger, References } from "effect"
import { Event } from "@orbit/schema/event"
import { Agent } from "@orbit/core/agent"
import { Bus } from "@orbit/core/bus"
import { Database } from "@orbit/core/database/database"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { EventTable } from "@orbit/core/event/sql"
import { Watcher } from "@orbit/core/filesystem/watcher"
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
// workers, coverage, 5 runs) and 3.7 s on Windows with four busy loops beside two workers, against bun's 5 s default.
setDefaultTimeout(15_000)

const MODE_EVENT = Event.versionedType("session.permission.mode.selected", 1)

const server = Effect.fn("server")(function* (
  options: { readonly bypassDisabled?: boolean; readonly config?: Record<string, unknown> } = {},
) {
  const root = (yield* tmpdirScoped()).path
  const repo = path.join(root, "repo")
  yield* repository(repo)
  yield* Effect.promise(async () => {
    await fs.mkdir(path.join(root, "managed"))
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
    ],
  )
  return { root, location: Location.Ref.make({ directory: AbsolutePath.make(repo) }), stack }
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

describe("Session.create where the Location cannot start", () => {
  it.live("starts the session in default with one log line, whatever was asked", () =>
    Effect.gen(function* () {
      const setup = yield* server()
      // The folder is gone, so its services cannot start and its config cannot be read.
      const missing = Location.Ref.make({ directory: AbsolutePath.make(path.join(setup.root, "missing")) })
      const lines: string[] = []
      const created = yield* logged(
        lines,
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          return yield* sessions.create({ location: missing, permissionMode: "accept-edits" })
        }).pipe(Effect.provide(setup.stack)),
      )
      expect([created.permissionMode, created.allowBypass]).toEqual(["default", false])
      expect(lines.filter((line) => line.includes("did not start") && line.includes(created.id))).toHaveLength(1)
      // Control: the same request in a folder whose services start.
      const started = yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        return yield* sessions.create({ location: setup.location, permissionMode: "accept-edits" })
      }).pipe(Effect.provide(setup.stack))
      expect(started.permissionMode).toBe("accept-edits")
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
