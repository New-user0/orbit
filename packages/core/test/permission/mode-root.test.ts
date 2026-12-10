import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { eq } from "drizzle-orm"
import { Context, Effect, Layer } from "effect"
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
import { SessionExecution } from "@orbit/core/session/execution"
import { SessionProjector } from "@orbit/core/session/projector"
import { SessionStore } from "@orbit/core/session/store"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Global } from "@orbit/util/global"
import { repository } from "../fixture/git"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

// permissions-5c T3, the root guard: bypass on a process that runs as user 0 off Windows is unavailable for the reason
// `environment`, unless the server's own environment says it is a sandbox (`ORBIT_SANDBOXED`, `1` or `true` in any case).
// The server decides it, as the server runs the tools. The process it reads (platform, uid, environment) is a parameter
// of the layer, so every row runs on every platform; the real Session and Location services decide the rest.

const it = testEffect(Layer.empty)

// Each row starts a server over a new git repository, as mode.test.ts does.
setDefaultTimeout(CORE_STALL_LIMIT)

/** A repository with the given config, and a server stack over it that reads `probe` as its own process. */
const server = Effect.fn("server")(function* (
  probe: PermissionMode.Process,
  options: { readonly config?: Record<string, unknown>; readonly bypassDisabled?: boolean } = {},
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
      PermissionMode.probeNode.replace(Layer.succeed(PermissionMode.Probe, PermissionMode.Probe.of(probe))),
    ],
  )
  return { location: Location.Ref.make({ directory: AbsolutePath.make(repo) }), stack }
})

/** Creates a root that requests `mode`, and reports the refusal's reason, or that it was created in `mode`. */
const request = Effect.fn("request")(function* (location: Location.Ref, mode: Permission.Mode) {
  const sessions = yield* Session.Service
  const store = yield* SessionStore.Service
  const { db } = yield* Database.Service
  const id = Session.ID.create()
  const created = yield* sessions.create({ id, location, permissionMode: mode }).pipe(
    Effect.map((session) => ({ created: session.permissionMode })),
    Effect.catchTag("PermissionMode.UnavailableError", (error) => Effect.succeed({ refused: error.reason })),
  )
  if ("refused" in created) {
    // A refusal writes nothing: no session, and no event of any kind.
    expect(yield* store.get(id)).toBeUndefined()
    expect(yield* db.select().from(EventTable).where(eq(EventTable.aggregate_id, id)).all().pipe(Effect.orDie)).toEqual(
      [],
    )
  }
  return created
})

const linuxRoot = (env: Record<string, string | undefined> = {}): PermissionMode.Process => ({
  platform: "linux",
  uid: 0,
  env,
})

describe("PermissionMode: the root guard (permissions-5c T3)", () => {
  // Mutations: drop the platform check (the win32 row is refused); drop the uid check (the uid 1000 row is refused);
  // read ORBIT_SANDBOXED as set whenever it is present (the 0, yes and empty rows are created); compare it without case
  // folding (the TRUE row is refused).
  const rows: ReadonlyArray<{
    readonly name: string
    readonly probe: PermissionMode.Process
    readonly expected: { readonly refused: string } | { readonly created: Permission.Mode }
  }> = [
    { name: "linux, uid 0, no ORBIT_SANDBOXED", probe: linuxRoot(), expected: { refused: "environment" } },
    {
      name: "linux, uid 0, ORBIT_SANDBOXED=1",
      probe: linuxRoot({ ORBIT_SANDBOXED: "1" }),
      expected: { created: "bypass" },
    },
    {
      name: "linux, uid 0, ORBIT_SANDBOXED=true",
      probe: linuxRoot({ ORBIT_SANDBOXED: "true" }),
      expected: { created: "bypass" },
    },
    {
      name: "linux, uid 0, ORBIT_SANDBOXED=TRUE",
      probe: linuxRoot({ ORBIT_SANDBOXED: "TRUE" }),
      expected: { created: "bypass" },
    },
    {
      name: "linux, uid 0, ORBIT_SANDBOXED=0",
      probe: linuxRoot({ ORBIT_SANDBOXED: "0" }),
      expected: { refused: "environment" },
    },
    {
      name: "linux, uid 0, ORBIT_SANDBOXED=yes",
      probe: linuxRoot({ ORBIT_SANDBOXED: "yes" }),
      expected: { refused: "environment" },
    },
    {
      name: "linux, uid 0, ORBIT_SANDBOXED empty",
      probe: linuxRoot({ ORBIT_SANDBOXED: "" }),
      expected: { refused: "environment" },
    },
    {
      name: "darwin, uid 0",
      probe: { platform: "darwin", uid: 0, env: {} },
      expected: { refused: "environment" },
    },
    {
      name: "win32 reporting a uid of 0",
      probe: { platform: "win32", uid: 0, env: {} },
      expected: { created: "bypass" },
    },
    {
      name: "linux, uid 1000",
      probe: { platform: "linux", uid: 1000, env: {} },
      expected: { created: "bypass" },
    },
  ]
  for (const row of rows)
    it.live(`a requested bypass as ${row.name}`, () =>
      Effect.gen(function* () {
        const setup = yield* server(row.probe)
        expect(yield* request(setup.location, "bypass").pipe(Effect.provide(setup.stack))).toEqual(row.expected)
      }),
    )

  // The guard is about bypass alone: auto as root is refused for its own reason. Mutations: refuse every requested mode
  // as root (accept-edits is refused); apply the guard to every mode it can refuse (auto reports environment).
  it.live("a requested accept-edits as root is created, and a requested auto is unsupported", () =>
    Effect.gen(function* () {
      const setup = yield* server(linuxRoot())
      expect(yield* request(setup.location, "accept-edits").pipe(Effect.provide(setup.stack))).toEqual({
        created: "accept-edits",
      })
      expect(yield* request(setup.location, "auto").pipe(Effect.provide(setup.stack))).toEqual({
        refused: "unsupported",
      })
    }),
  )

  // One reason is reported, and the environment comes first. Mutation: check managed before the environment.
  it.live("environment outranks managed when both apply", () =>
    Effect.gen(function* () {
      const both = yield* server(linuxRoot(), { bypassDisabled: true })
      expect(yield* request(both.location, "bypass").pipe(Effect.provide(both.stack))).toEqual({
        refused: "environment",
      })
      // Control: the same policy on a process that is not root reports managed.
      const policy = yield* server({ platform: "linux", uid: 1000, env: {} }, { bypassDisabled: true })
      expect(yield* request(policy.location, "bypass").pipe(Effect.provide(policy.stack))).toEqual({
        refused: "managed",
      })
    }),
  )

  // Every door asks the same guard (class 12): select, and the configured mode, which degrades with a notice.
  // Mutation: check the guard only in Session.create's request.
  it.live("select bypass as root is refused for the environment, and the sandboxed control selects it", () =>
    Effect.gen(function* () {
      for (const [probe, expected] of [
        [linuxRoot(), "environment"],
        [linuxRoot({ ORBIT_SANDBOXED: "1" }), undefined],
      ] as const) {
        const setup = yield* server(probe)
        yield* Effect.gen(function* () {
          const sessions = yield* Session.Service
          const instances = yield* Instance.Service
          const created = yield* sessions.create({ location: setup.location, allowBypass: true })
          const service = yield* instances.provide(created)(PermissionMode.Service.use(Effect.succeed))
          const outcome = yield* service.select({ sessionID: created.id, mode: "bypass", source: "api" }).pipe(
            Effect.as(undefined),
            Effect.catchTag("PermissionMode.UnavailableError", (error) => Effect.succeed(error.reason)),
          )
          expect(outcome).toBe(expected)
          expect((yield* sessions.get(created.id)).permissionMode).toBe(expected === undefined ? "bypass" : "default")
        }).pipe(Effect.provide(setup.stack))
      }
    }),
  )

  it.live(
    "a configured bypass as root starts in default with a notice, and the sandboxed control starts in bypass",
    () =>
      Effect.gen(function* () {
        for (const [probe, expected] of [
          [linuxRoot(), "default"],
          [linuxRoot({ ORBIT_SANDBOXED: "1" }), "bypass"],
        ] as const) {
          const setup = yield* server(probe, { config: { permission_mode: "bypass" } })
          yield* Effect.gen(function* () {
            const sessions = yield* Session.Service
            const instances = yield* Instance.Service
            const created = yield* sessions.create({ location: setup.location })
            expect(created.permissionMode).toBe(expected)
            const service = yield* instances.provide(created)(PermissionMode.Service.use(Effect.succeed))
            const state = yield* service.state(created.id)
            expect(state.mode).toBe(expected)
            expect(state.notice === undefined).toBe(expected === "bypass")
          }).pipe(Effect.provide(setup.stack))
        }
      }),
  )

  // Every row above injects the process. The server's own probe reads its platform, its user ID and ORBIT_SANDBOXED from
  // the process it runs in, once, when it is built, so a later change to its environment decides nothing. Mutations:
  // read no ORBIT_SANDBOXED, or a fixed platform or user ID (the probe differs from the process).
  it.live("the server's probe reads its own platform, user ID and ORBIT_SANDBOXED once, when it is built", () =>
    Effect.gen(function* () {
      const saved = process.env.ORBIT_SANDBOXED
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (saved === undefined) return void delete process.env.ORBIT_SANDBOXED
          process.env.ORBIT_SANDBOXED = saved
        }),
      )
      process.env.ORBIT_SANDBOXED = "1"
      const built = yield* Layer.build(AppNodeBuilder.build(PermissionMode.probeNode))
      process.env.ORBIT_SANDBOXED = "0"
      expect(Context.get(built, PermissionMode.Probe)).toEqual({
        platform: process.platform,
        uid: process.getuid?.(),
        env: { ORBIT_SANDBOXED: "1" },
      })
    }),
  )
})
