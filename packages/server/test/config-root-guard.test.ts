// permissions-5c (class 12): `config.effective` reports bypass as session creation decides it, and that includes the root
// guard, which reads the server's own process. The clients that answer asks themselves (`orb`, `run`, `loop`, flow, eval,
// the TUI ring) read this before they create a session, so a root server outside a sandbox must say no here as creation
// does. The process is the one shared `PermissionMode.Probe` of the server's graph, replaced here, so every row runs on
// every platform; each row also creates a session in a project configured for bypass, to pin that both read that one
// probe. Mutation: give the handler a probe of its own (or report a non-root process), and the root row reads true.
import fs from "node:fs/promises"
import path from "node:path"
import { expect, setDefaultTimeout } from "bun:test"
import { App } from "@orbit/core/app"
import { Bus } from "@orbit/core/bus"
import { Database } from "@orbit/core/database/database"
import { Watcher } from "@orbit/core/filesystem/watcher"
import { ModelsDev } from "@orbit/core/models-dev"
import { PermissionMode } from "@orbit/core/permission/mode"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { Global } from "@orbit/util/global"
import { Context, Effect, Layer } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/unstable/http"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { createEmbeddedRoutes } from "../src/routes"

setDefaultTimeout(30_000)

/** What an embedded server whose process is `probe` reports about bypass, and the mode its first session starts in. */
const bypassOn = (probe: PermissionMode.Process) =>
  Effect.scoped(
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped("orbit-config-root-")).path
      const project = path.join(root, "project")
      yield* Effect.promise(async () => {
        await Promise.all(
          ["home", "config", "managed", "project"].map((name) => fs.mkdir(path.join(root, name), { recursive: true })),
        )
        const init = Bun.spawn(["git", "init", "--quiet", project], { stdout: "ignore", stderr: "ignore" })
        expect(await init.exited).toBe(0)
        await Bun.write(path.join(project, "orbit.json"), JSON.stringify({ permission_mode: "bypass" }))
      })
      const context = yield* Layer.build(
        createEmbeddedRoutes({ managed: { directory: path.join(root, "managed") } }, [
          Global.node.replace(
            Global.layerWith({
              home: path.join(root, "home"),
              config: path.join(root, "config"),
              data: path.join(root, "data"),
              cache: path.join(root, "cache"),
              state: path.join(root, "state"),
              tmp: path.join(root, "tmp"),
            }),
          ),
          Database.node.replace(Database.configured({ path: ":memory:" })),
          App.node.replace(App.node),
          Bus.node.replace(Bus.node),
          ModelsDev.node.replace(ModelsDev.configured({ fetch: false })),
          Watcher.node.replace(Watcher.configured({ enabled: false })),
          WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: true })),
          PermissionMode.probeNode.replace(Layer.succeed(PermissionMode.Probe, PermissionMode.Probe.of(probe))),
        ]).pipe(Layer.provide(HttpServer.layerServices)),
      )
      const handler = Context.get(context, HttpRouter.HttpRouter)
        .asHttpEffect()
        .pipe(HttpEffect.toWebHandlerWith(context))
      const url = new URL("http://orbit.local/api/config/effective")
      url.searchParams.set("location[directory]", project)
      const reported = yield* Effect.promise(async () => {
        const response = await handler(new Request(url))
        expect(response.status).toBe(200)
        return ((await response.json()) as { permissions: { bypass: boolean } }).permissions.bypass
      })
      const created = yield* Effect.promise(async () => {
        const response = await handler(
          new Request("http://orbit.local/api/session", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ location: { directory: project } }),
          }),
        )
        expect(response.status).toBe(200)
        return ((await response.json()) as { data: { permissionMode: string } }).data.permissionMode
      })
      return { reported, created }
    }),
  )

it.live("reports bypass as unavailable on a server that runs as root outside a sandbox, as creation decides it", () =>
  Effect.gen(function* () {
    const rows: ReadonlyArray<{
      readonly name: string
      readonly probe: PermissionMode.Process
      readonly expected: { readonly reported: boolean; readonly created: string }
    }> = [
      {
        name: "root on linux, no sandbox",
        probe: { platform: "linux", uid: 0, env: {} },
        expected: { reported: false, created: "default" },
      },
      // Controls (class 14): the same root process in a declared sandbox, and a user that is not root.
      {
        name: "root on linux in a sandbox",
        probe: { platform: "linux", uid: 0, env: { ORBIT_SANDBOXED: "1" } },
        expected: { reported: true, created: "bypass" },
      },
      {
        name: "a user that is not root",
        probe: { platform: "linux", uid: 1000, env: {} },
        expected: { reported: true, created: "bypass" },
      },
    ]
    for (const row of rows)
      expect({ name: row.name, ...(yield* bypassOn(row.probe)) }).toEqual({ name: row.name, ...row.expected })
  }),
)
