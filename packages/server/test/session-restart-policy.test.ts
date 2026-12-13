import fs from "node:fs/promises"
import path from "node:path"
import { describe, expect, setDefaultTimeout } from "bun:test"
import { eq, sql } from "drizzle-orm"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect"
import { HttpServer } from "effect/unstable/http"
import { Database } from "@orbit/core/database/database"
import { Instance } from "@orbit/core/instance"
import { Location } from "@orbit/core/location"
import { PermissionMode } from "@orbit/core/permission/mode"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { SessionRestart } from "@orbit/core/session/execution/restart"
import { SessionTable } from "@orbit/core/session/sql"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"
import type { ServerOptions } from "../src/options"
import { ServerProcess } from "../src/process"
import { createRoutes } from "../src/routes"
import { SERVER_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

setDefaultTimeout(SERVER_STALL_LIMIT)

// Class 8, another client's change without a selection: a headless run armed its session to put back bypass, and the
// organization turned bypass off while the server was stopped. The server's application group builds no Location
// before startup recovery, so the managed settings must be read before recovery's undo reads the policy. SessionRestart
// builds on Session, whose node reads them. Mutation: drop `ManagedSettings.node` from Session's deps, and the policy
// row puts back bypass with bypass availability on. The row without policy is the control: the same undo puts back
// bypass there.
const rows = [
  { name: "policy turned bypass off", policy: true, expected: { mode: "default", allow: false, run: null } },
  { name: "no policy", policy: false, expected: { mode: "bypass", allow: true, run: null } },
] as const

describe("startup recovery on the server's application group", () => {
  for (const row of rows)
    it.live(`reads organization policy before it undoes a run: ${row.name}`, () =>
      Effect.gen(function* () {
        const root = (yield* tmpdirScoped()).path
        const managed = path.join(root, "managed")
        const project = path.join(root, "project")
        yield* Effect.promise(() =>
          Promise.all([managed, path.join(root, "config"), project].map((dir) => fs.mkdir(dir, { recursive: true }))),
        )
        const options = {
          database: { path: path.join(root, "orbit.sqlite") },
          config: { directory: path.join(root, "config") },
          managed: { directory: managed },
          fs: { filewatcher: false },
          models: { fetch: false },
          trust: { implicit: true },
        }
        // What process.ts and fetch.ts build at boot, before they await `revertRuns`.
        const boot = (scope: Scope.Scope) =>
          Layer.buildWithScope(createRoutes(options).pipe(Layer.provide(HttpServer.layerServices)), scope)

        // The first server leaves the session armed as a run selected from a bypass session leaves it.
        const first = yield* Scope.make()
        const running = yield* boot(first)
        const created = yield* Context.get(running, Session.Service).create({
          location: Location.Ref.make({ directory: AbsolutePath.make(project) }),
          title: "armed",
          allowBypass: true,
        })
        yield* Context.get(running, Database.Service)
          .db.update(SessionTable)
          .set({
            permission_mode: "accept-edits",
            permission_run: sql`'{"mode":"bypass","allow_bypass":true,"moved":false}'`,
          })
          .where(eq(SessionTable.id, created.id))
          .run()
          .pipe(Effect.orDie)
        yield* Scope.close(first, Exit.void)

        if (row.policy)
          yield* Effect.promise(() =>
            fs.writeFile(
              path.join(managed, "managed-settings.json"),
              JSON.stringify({ managed: { disable_bypass_permissions: true } }),
            ),
          )

        const second = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(second, Exit.void))
        const restarted = yield* boot(second)
        yield* Context.get(restarted, SessionRestart.Service).revertRuns
        const stored = yield* Context.get(restarted, Database.Service)
          .db.select({
            mode: SessionTable.permission_mode,
            allow: SessionTable.allow_bypass,
            run: SessionTable.permission_run,
          })
          .from(SessionTable)
          .where(eq(SessionTable.id, created.id))
          .get()
          .pipe(Effect.orDie)
        expect(stored).toEqual(row.expected)
      }),
    )
})

// Class 7 timing, review round 9: work admitted before startup recovery finishes. Every entry point that recovers awaits
// the undo of the runs a stopped server left armed (`SessionRestart.revertRuns`) before it serves, and forks only the
// resume. Each row holds that undo on the session's lock (`PermissionMode.locks`) while the entry point starts, so the
// undo is pending at the moment the entry point would serve, every time: an entry point that serves then is caught
// serving within the wait. The SDK host's row is in packages/sdk/test/restart-undo.test.ts. Mutation: fork `revertRuns`
// with the resume (or leave it to `resumeSuspendedSessions`) in fetch.ts or process.ts, and its row serves while the
// undo is held. The control is a server without a lifecycle, which never recovers: it serves at once and leaves the
// arming, which another process made and records as its own, in place, when it serves and when it stops. Mutation
// (review round 11): undo at stop every arming that records a process (`revertOwnRuns` with `owner !== undefined`), and
// the control loses the arming when it stops.
const entryRows = [
  {
    name: "ServerFetch.make",
    recovers: true,
    serve: (options: ServerOptions) => ServerFetch.make({ ...options, password: "secret" }).pipe(Effect.asVoid),
  },
  {
    name: "ServerProcess.start with a lifecycle, the managed server",
    recovers: true,
    serve: (options: ServerOptions) =>
      ServerProcess.start<never, never>(
        { ...options, hostname: "127.0.0.1", port: 0, password: "secret" },
        {
          onListen: () => Effect.succeed(Effect.void),
        },
      ).pipe(Effect.asVoid),
  },
  {
    name: "control: ServerProcess.start without a lifecycle",
    recovers: false,
    serve: (options: ServerOptions) =>
      ServerProcess.start<never, never>({ ...options, hostname: "127.0.0.1", port: 0, password: "secret" }).pipe(
        Effect.asVoid,
      ),
  },
] as const

describe("each entry point that recovers undoes armed runs before it serves", () => {
  for (const row of entryRows)
    it.live(row.name, () =>
      Effect.gen(function* () {
        const root = (yield* tmpdirScoped()).path
        const project = path.join(root, "project")
        yield* Effect.promise(() =>
          Promise.all(
            [path.join(root, "managed"), path.join(root, "config"), project].map((dir) =>
              fs.mkdir(dir, { recursive: true }),
            ),
          ),
        )
        const options = {
          database: { path: path.join(root, "orbit.sqlite") },
          config: { directory: path.join(root, "config") },
          managed: { directory: path.join(root, "managed") },
          fs: { filewatcher: false },
          models: { fetch: false },
          trust: { implicit: true },
        }
        const boot = (scope: Scope.Scope) =>
          Layer.buildWithScope(createRoutes(options).pipe(Layer.provide(HttpServer.layerServices)), scope)
        const stored = (sessionID: Session.ID) =>
          Effect.gen(function* () {
            const scope = yield* Scope.make()
            const context = yield* boot(scope)
            const found = yield* Context.get(context, Database.Service)
              .db.select({ mode: SessionTable.permission_mode, run: SessionTable.permission_run })
              .from(SessionTable)
              .where(eq(SessionTable.id, sessionID))
              .get()
              .pipe(Effect.orDie)
            yield* Scope.close(scope, Exit.void)
            return found
          })

        // The first server leaves the session armed as a run selected from a bypass session leaves it, by another
        // process: the arming records a process id that is not this process's (`PermissionMode.Boot`).
        const first = yield* Scope.make()
        const running = yield* boot(first)
        const created = yield* Context.get(running, Session.Service).create({
          location: Location.Ref.make({ directory: AbsolutePath.make(project) }),
          title: "armed",
          allowBypass: true,
        })
        const arming = { mode: "bypass", allow_bypass: true, moved: false, owner: crypto.randomUUID() }
        yield* Context.get(running, Database.Service)
          .db.update(SessionTable)
          .set({ permission_mode: "accept-edits", permission_run: sql`${JSON.stringify(arming)}` })
          .where(eq(SessionTable.id, created.id))
          .run()
          .pipe(Effect.orDie)
        yield* Scope.close(first, Exit.void)

        const locked = yield* Deferred.make<void>()
        const unlock = yield* Deferred.make<void>()
        const holder = yield* PermissionMode.locks
          .withLock(created.id)(Deferred.succeed(locked, undefined).pipe(Effect.andThen(Deferred.await(unlock))))
          .pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(locked)
        const second = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(second, Exit.void))
        const serving = yield* row
          .serve(options)
          .pipe(Effect.provideService(Scope.Scope, second), Effect.forkChild({ startImmediately: true }))

        if (!row.recovers) {
          yield* Fiber.join(serving).pipe(Effect.timeout("30 seconds"))
          yield* Deferred.succeed(unlock, undefined)
          yield* Fiber.join(holder)
          const left = { mode: "accept-edits", run: arming }
          expect(yield* stored(created.id)).toEqual(left)
          // The arming names another process, so this server's stop leaves it to the server that made it.
          yield* Scope.close(second, Exit.void)
          expect(yield* stored(created.id)).toEqual(left)
          return
        }
        // Long enough for every entry point to build and serve on an idle machine; one that waits for the undo never
        // serves while it is held, so the wait cannot fail one that is right.
        yield* Effect.sleep("3 seconds")
        expect(serving.pollUnsafe()).toBeUndefined()
        yield* Deferred.succeed(unlock, undefined)
        yield* Fiber.join(holder)
        yield* Fiber.join(serving).pipe(Effect.timeout("30 seconds"))
        expect(yield* stored(created.id)).toEqual({ mode: "bypass", run: null })
      }),
    )
})

// Class 8, review round 10: a server without the managed lifecycle (the CLI's private `orb serve --stdio`) never
// recovers, so when it stops it undoes the runs its process armed, rather than leave them to another server on the same
// database. The managed server keeps its own: its next start undoes them. A run of this process arms after the server
// serves (`PermissionMode.Boot` is one per process, and this test is that process); another process's arming is the
// control row of "each entry point that recovers undoes armed runs before it serves". Mutations: drop the undo at stop
// in process.ts, and the row without a lifecycle keeps bypass; run it with the lifecycle too, and the managed row loses
// its arming; undo every arming at stop (`revertOwnRuns` without its filter), and that control row loses its arming.
const stopRows = [
  { name: "without a lifecycle, it undoes them", lifecycle: false, mode: "accept-edits", armed: false },
  { name: "with the managed lifecycle, it keeps them for its next start", lifecycle: true, mode: "bypass", armed: true },
] as const

describe("a server's stop and the runs its process armed", () => {
  for (const row of stopRows)
    it.live(row.name, () =>
      Effect.gen(function* () {
        const root = (yield* tmpdirScoped()).path
        const project = path.join(root, "project")
        yield* Effect.promise(() =>
          Promise.all(
            [path.join(root, "managed"), path.join(root, "config"), project].map((dir) =>
              fs.mkdir(dir, { recursive: true }),
            ),
          ),
        )
        const options = {
          database: { path: path.join(root, "orbit.sqlite") },
          config: { directory: path.join(root, "config") },
          managed: { directory: path.join(root, "managed") },
          fs: { filewatcher: false },
          models: { fetch: false },
          trust: { implicit: true },
        }
        // The services a run of this process selects through, over the server's database.
        const first = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(first, Exit.void))
        const running = yield* Layer.buildWithScope(
          createRoutes(options).pipe(Layer.provide(HttpServer.layerServices)),
          first,
        )
        const created = yield* Context.get(running, Session.Service).create({
          location: Location.Ref.make({ directory: AbsolutePath.make(project) }),
          title: "armed",
          allowBypass: true,
        })
        const modes = yield* Context.get(running, Instance.Service).provide(created)(
          PermissionMode.Service.use(Effect.succeed),
        )
        yield* modes.select({ sessionID: created.id, mode: "accept-edits", source: "api" })

        const second = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(second, Exit.void))
        yield* ServerProcess.start<never, never>(
          { ...options, hostname: "127.0.0.1", port: 0, password: "secret" },
          row.lifecycle ? { onListen: () => Effect.succeed(Effect.void) } : undefined,
        ).pipe(Effect.provideService(Scope.Scope, second))
        yield* modes.select({ sessionID: created.id, mode: "bypass", source: "api", scope: "run" })
        yield* Scope.close(second, Exit.void)

        const stored = yield* Context.get(running, Database.Service)
          .db.select({ mode: SessionTable.permission_mode, run: SessionTable.permission_run })
          .from(SessionTable)
          .where(eq(SessionTable.id, created.id))
          .get()
          .pipe(Effect.orDie)
        expect(stored?.mode).toBe(row.mode)
        expect(stored?.run !== null).toBe(row.armed)
      }),
    )
})
