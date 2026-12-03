import fs from "node:fs/promises"
import path from "node:path"
import { describe, expect, setDefaultTimeout } from "bun:test"
import { eq, sql } from "drizzle-orm"
import { Context, Effect, Exit, Layer, Scope } from "effect"
import { HttpServer } from "effect/unstable/http"
import { Database } from "@orbit/core/database/database"
import { Location } from "@orbit/core/location"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { SessionRestart } from "@orbit/core/session/execution/restart"
import { SessionTable } from "@orbit/core/session/sql"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { createRoutes } from "../src/routes"

setDefaultTimeout(30_000)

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
          Promise.all(
            [managed, path.join(root, "config"), project].map((dir) => fs.mkdir(dir, { recursive: true })),
          ),
        )
        const options = {
          database: { path: path.join(root, "orbit.sqlite") },
          config: { directory: path.join(root, "config") },
          managed: { directory: managed },
          fs: { filewatcher: false },
          models: { fetch: false },
          trust: { implicit: true },
        }
        // What process.ts and fetch.ts build at boot, before they call `resumeSuspendedSessions`.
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
        yield* Context.get(restarted, SessionRestart.Service).resumeSuspendedSessions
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
