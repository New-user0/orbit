import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { and, eq } from "drizzle-orm"
import { Effect, Layer, Logger, Schedule } from "effect"
import { Event } from "@orbit/schema/config"
import type { Permission } from "@orbit/schema/permission"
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
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

// permissions-5c T2, the revocation pass's listing: on each `config.updated` and at each Location start, the pass reads
// only the roots kept in bypass or auto, and those whose select holds their lock at that moment (mode-revoke.test.ts pins
// why: a select that passed its check before the flip has not written bypass yet). A root kept in any other mode is never
// read again. What shows a read is the one log line `PermissionMode.parse` writes for a kept value it does not know, the
// first time it reads it in the process: the roots here keep such a value, unique to the test.

const it = testEffect(Layer.empty)

// Each test starts a server over a new git repository and waits on durable rows, as mode-revoke.test.ts does.
setDefaultTimeout(CORE_STALL_LIMIT)

const MODE_EVENT = Bus.versionedType("session.permission.mode.selected", 1)

const project = Effect.fn("project")(function* () {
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
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      offlineModels,
    ],
  )
  return { location: Location.Ref.make({ directory: AbsolutePath.make(repo) }), stack }
})

/** The Location-scoped mode service of the session's Location. Building it starts its listening and its first pass. */
const modes = Effect.fn("modes")(function* (sessionID: Session.ID) {
  const sessions = yield* Session.Service
  const instances = yield* Instance.Service
  return yield* instances.provide(yield* sessions.get(sessionID))(PermissionMode.Service.use(Effect.succeed))
})

const select = Effect.fn("select")(function* (sessionID: Session.ID, mode: Permission.Mode) {
  const service = yield* modes(sessionID)
  return yield* service.select({ sessionID, mode, source: "api" })
})

/** Whether policy has made a selection for the session. */
const revoked = Effect.fn("revoked")(function* (sessionID: Session.ID) {
  const { db } = yield* Database.Service
  const rows = yield* db
    .select({ data: EventTable.data })
    .from(EventTable)
    .where(and(eq(EventTable.aggregate_id, sessionID), eq(EventTable.type, MODE_EVENT)))
    .all()
    .pipe(Effect.orDie)
  return rows.some((row) => row.data.source === "policy")
})

/** Reads again every 20 ms until the session has been moved; the test's own timeout bounds the wait. */
const untilRevoked = (sessionID: Session.ID) =>
  revoked(sessionID).pipe(
    Effect.repeat({ until: (done) => done, schedule: Schedule.spaced("20 millis") }),
    Effect.asVoid,
  )

/** A root whose kept mode is auto, which every pass moves: once it has moved, the roots created before it were passed. */
const storedAuto = Effect.fn("storedAuto")(function* (location: Location.Ref) {
  const sessions = yield* Session.Service
  const bus = yield* Bus.Service
  const created = yield* sessions.create({ location })
  yield* bus.publish(SessionEvent.PermissionModeSelected, { sessionID: created.id, mode: "auto", source: "api" })
  return created
})

/** A root that keeps `value`, a mode no build writes, as a history from another build may leave it. */
const oddRoot = Effect.fn("oddRoot")(function* (location: Location.Ref, value: string) {
  const sessions = yield* Session.Service
  const { db } = yield* Database.Service
  const created = yield* sessions.create({ location })
  yield* db
    .update(SessionTable)
    .set({ permission_mode: value })
    .where(eq(SessionTable.id, created.id))
    .run()
    .pipe(Effect.orDie)
  return created
})

describe("PermissionMode: what a revocation pass reads (permissions-5c T2)", () => {
  // Mutations: drop the listing's mode filter (both odd values are logged by the pass at start, and at the change);
  // leave a select's session in the held set after it ends (the refused root's value is logged by the change's pass).
  // Control (class 14): resolving each root afterwards logs its value, so the capture sees a read when one happens.
  it.live("a pass reads neither a root kept in another mode nor one whose select has ended", () => {
    const lines: string[] = []
    return Effect.gen(function* () {
      const setup = yield* project()
      const never = `never-read-${crypto.randomUUID()}`
      const refused = `refused-${crypto.randomUUID()}`
      const logged = (value: string) => lines.some((line) => line.includes(value))
      yield* Effect.gen(function* () {
        const quiet = yield* oddRoot(setup.location, never)
        const asked = yield* oddRoot(setup.location, refused)
        // The pass at the Location's start, over both odd roots, is over once this auto, created after them, has moved.
        const first = yield* storedAuto(setup.location)
        yield* modes(first.id)
        yield* untilRevoked(first.id)
        expect([logged(never), logged(refused)]).toEqual([false, false])

        // A select refused before it reads the kept mode holds the root's lock, and ends before the change.
        const failure = yield* select(asked.id, "auto").pipe(Effect.flip)
        expect(failure).toBeInstanceOf(PermissionMode.UnavailableError)
        expect(logged(refused)).toBe(false)
        const barrier = yield* storedAuto(setup.location)
        const sessions = yield* Session.Service
        const instances = yield* Instance.Service
        const bus = yield* Bus.Service
        yield* instances.provide(yield* sessions.get(barrier.id))(bus.publish(Event.Updated, {}))
        yield* untilRevoked(barrier.id)
        expect([logged(never), logged(refused)]).toEqual([false, false])

        // Control: a read of each root logs its value.
        for (const session of [quiet, asked]) {
          const service = yield* modes(session.id)
          expect((yield* service.resolve(session.id)).rootMode).toBe("default")
        }
        expect([logged(never), logged(refused)]).toEqual([true, true])
        expect([yield* revoked(quiet.id), yield* revoked(asked.id)]).toEqual([false, false])
      }).pipe(Effect.provide(setup.stack))
    }).pipe(
      Effect.provide(
        Logger.layer([
          Logger.make((entry) => {
            lines.push(JSON.stringify(entry.message))
          }),
        ]),
      ),
    )
  })
})
