import fs from "node:fs/promises"
import path from "node:path"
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
import { createEmbeddedRoutes } from "../../src/routes"

/**
 * The server's routes over `root`, answered in memory, with `probe` as the server's own process: the one shared
 * `PermissionMode.Probe` that session creation's root guard and `config.effective` both read. Replacing it lets a row run
 * as root on every platform. Its home, config and managed folders are `root`'s, and it trusts every folder.
 */
export const embeddedServer = Effect.fnUntraced(function* (root: string, probe: PermissionMode.Process) {
  yield* Effect.promise(() =>
    Promise.all(["home", "config", "managed"].map((name) => fs.mkdir(path.join(root, name), { recursive: true }))),
  )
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
  return Context.get(context, HttpRouter.HttpRouter).asHttpEffect().pipe(HttpEffect.toWebHandlerWith(context))
})
