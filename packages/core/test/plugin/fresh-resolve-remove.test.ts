import { realpathSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { describe, expect } from "bun:test"
import { Context, Duration, Effect, Layer, LayerMap, Stream } from "effect"
// @ts-expect-error sweep-m6-b-plugins-2 adds this module; remove the directive with the build.
import { folders, resolve } from "@orbit/plugin/fresh-resolve.bun"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Global } from "@orbit/util/global"
import { ConfigPluginSource } from "@orbit/core/config/plugin/source"
import { Instance } from "@orbit/core/instance"
import { LocationServiceMap } from "@orbit/core/location-services"
import { Location } from "@orbit/core/location"
import { Plugin } from "@orbit/core/plugin"
import { ManagedPolicy } from "@orbit/core/managed-policy"
import { ManagedSettings } from "@orbit/core/managed-settings"
import { SdkPlugins } from "@orbit/core/plugin/sdk"
import { AbsolutePath } from "@orbit/core/schema"
import { Database } from "../../src/database/database"
import { Bus } from "../../src/bus"
import { tempGlobalLayer } from "../fixture/global"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

// The fresh resolver of a local plugin (FU-M5-024) rescues only the folders of plugins that are configured: a plugin the
// config no longer names stops being rescued (class 1), so a package added to its old folder afterwards is left to Bun,
// which kept the folder's old listing. The control is a plugin that stays configured, laid out the same way. The
// supervisor drives both, as the server does when the config changes.
const source: { operations: ConfigPluginSource.Operation[] } = { operations: [] }
const sourceLayer = Layer.succeed(
  ConfigPluginSource.Service,
  ConfigPluginSource.Service.of({
    operations: () => Effect.sync(() => source.operations),
    changes: () => Stream.never,
  }),
)

const policy = Effect.runSync(
  Layer.build(ManagedPolicy.layer).pipe(
    Effect.map((context) => Context.get(context, ManagedPolicy.Service)),
    Effect.scoped,
  ),
)
const policyLayer = Layer.succeed(ManagedPolicy.Service, policy)

const instances = Layer.effect(
  LocationServiceMap.Service,
  Effect.gen(function* () {
    const map = yield* LayerMap.make(
      (ref: Location.Ref) => Instance.layer(ref, { discovery: false, replacements: bindings }),
      { idleTimeToLive: Duration.infinity },
    )
    const bindings: LayerNode.Replacements = [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      ConfigPluginSource.node.replace(sourceLayer),
      ManagedPolicy.node.replace(policyLayer),
      ManagedSettings.node.replace(ManagedSettings.emptyLayer),
      LocationServiceMap.node.replace(Layer.succeed(LocationServiceMap.Service, map)),
      Instance.node.replace(
        Layer.succeed(Instance.Service, { provide: (session) => Effect.provide(map.get(session.location)) }),
      ),
    ]
    return map
  }),
)

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, Bus.node, SdkPlugins.node, ManagedPolicy.node, LocationServiceMap.node]),
    [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      LocationServiceMap.node.replace(instances),
      ManagedPolicy.node.replace(policyLayer),
    ],
  ),
)

// A plugin whose node_modules holds another package, and which looks for `dep` when it is imported and loads without it.
const plugin = (root: string, name: string) =>
  Effect.promise(async () => {
    const folder = path.join(root, name)
    await fs.mkdir(path.join(folder, "node_modules", "other"), { recursive: true })
    await Bun.write(path.join(folder, "package.json"), JSON.stringify({ name, type: "module" }))
    await Bun.write(path.join(folder, "node_modules", "other", "index.js"), "export {}")
    await Bun.write(
      path.join(folder, "index.ts"),
      `await import("dep").catch(() => undefined)\nexport default { id: ${JSON.stringify(`fresh.${name}`)}, async setup() {} }`,
    )
    return realpathSync.native(folder)
  })

const install = (folder: string) =>
  Effect.promise(async () => {
    await Bun.write(
      path.join(folder, "node_modules", "dep", "package.json"),
      JSON.stringify({ name: "dep", type: "module", main: "main.js" }),
    )
    await Bun.write(path.join(folder, "node_modules", "dep", "main.js"), "export default 1")
  })

describe("the fresh resolver of a local plugin", () => {
  it.live(
    "stops rescuing the folder of a plugin the config no longer names",
    () =>
      Effect.gen(function* () {
        const root = (yield* tmpdirScoped()).path
        const removed = yield* plugin(root, "removed")
        const kept = yield* plugin(root, "kept")
        const add = (target: string) => ({ type: "add" as const, target, options: {} })
        source.operations = [add(removed), add(kept)]
        const locations = yield* LocationServiceMap.Service
        yield* Effect.gen(function* () {
          const plugins = yield* Plugin.Service
          yield* plugins.awaitActivation
          const active = () =>
            Effect.map(plugins.list(), (list) =>
              list
                .flatMap((item) =>
                  item.id?.startsWith("fresh.") && item.state.status === "active" ? [String(item.id)] : [],
                )
                .sort(),
            )
          const registered = () =>
            (folders() as string[]).filter((folder) => folder === removed || folder === kept).sort()
          expect(yield* active()).toEqual(["fresh.kept", "fresh.removed"])
          expect(registered()).toEqual([kept, removed])

          source.operations = [add(kept)]
          yield* plugins.refresh()
          expect(yield* active()).toEqual(["fresh.kept"])
          expect(registered()).toEqual([kept])

          // A package added to each folder afterwards: the kept plugin's importer is rescued, the removed one's is not.
          yield* install(removed)
          yield* install(kept)
          const rescued = (folder: string) => {
            const file: string | undefined = resolve("dep", path.join(folder, "index.ts"))
            return file === undefined ? undefined : realpathSync.native(file)
          }
          expect(rescued(kept)).toBe(path.join(kept, "node_modules", "dep", "main.js"))
          expect(rescued(removed)).toBeUndefined()
        }).pipe(Effect.scoped, Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(root) }))))
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            source.operations = []
          }),
        ),
      ),
    CORE_STALL_LIMIT,
  )
})
