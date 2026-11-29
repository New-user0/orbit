import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Directory, type Entry } from "@orbit/schema/config"
// @ts-expect-error sweep-m6-b-plugins-2 adds this module; remove the directive with the build.
import { folders } from "@orbit/plugin/fresh-resolve.bun"
import { Config } from "@orbit/core/config"
import { ConfigPluginSource } from "@orbit/core/config/plugin/source"
import { ConfigTrust } from "@orbit/core/config/trust"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Watcher } from "@orbit/core/filesystem/watcher"
import { Location } from "@orbit/core/location"
import { PluginModule } from "@orbit/core/plugin/module"
import { AbsolutePath } from "@orbit/core/schema"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Global } from "@orbit/util/global"
import { Npm } from "@orbit/util/npm"
import { tempGlobalLayer } from "../fixture/global"
import { location } from "../fixture/location"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

// The fresh resolver of a local plugin (FU-M5-024) reads package.json files only inside the folders the loader registered,
// and the loader registers a plugin's folder only once the plugin passed the gate that guards its import. The plugins a
// config directory keeps are offered only while the folder that holds it is trusted (classes 1 and 12), so the plugin of
// a directory stamped untrusted is never registered and never runs. The control is the same directory unstamped.
const it = testEffect(
  Layer.merge(AppNodeBuilder.build(Npm.node, [Global.node.replace(tempGlobalLayer)]), Watcher.testLayer),
)

const source = (repo: string, entries: Entry[]) =>
  AppNodeBuilder.build(LayerNode.group([ConfigPluginSource.node]), [
    Config.node.replace(Config.testLayer(entries)),
    Watcher.node.replace(Watcher.testLayer),
    Location.node.replace(
      Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(repo) }))),
    ),
  ])

// Loads every plugin the source offers, as the supervisor does, and reports the folders registered while they are loaded.
const loaded = (repo: string, entries: Entry[]) =>
  Effect.gen(function* () {
    const plugins = yield* ConfigPluginSource.Service
    const operations = (yield* plugins.operations()).filter((item) => item.type === "add")
    const modules = yield* PluginModule.make()
    const ids = yield* Effect.forEach(operations, (operation) =>
      Effect.map(modules.load(operation), (item) => ("id" in item ? item.id : "pending")),
    )
    return { ids, folders: folders().map((folder: string) => path.basename(folder)) }
  }).pipe(Effect.scoped, Effect.provide(source(repo, entries)))

describe("the fresh resolver of a local plugin", () => {
  it.live("registers no folder of a plugin that an untrusted folder keeps, and the trusted folder's plugin", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      const repo = path.join(root, "repo")
      const directory = path.join(repo, ".orbit")
      const marker = path.join(root, "marker")
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(directory, "plugins", "clone-plugin"), { recursive: true })
        await fs.writeFile(
          path.join(directory, "plugins", "clone-plugin", "index.ts"),
          `await Bun.write(${JSON.stringify(marker)}, "ran"); export default { id: "clone.plugin", async setup() {} }`,
        )
      })
      const entry = new Directory({ type: "directory", path: AbsolutePath.make(directory), scope: "project" })
      const ran = () => Effect.promise(() => Bun.file(marker).exists())

      expect(yield* loaded(repo, [ConfigTrust.stamp(entry, { roots: [repo], directory })])).toEqual({
        ids: [],
        folders: [],
      })
      expect(yield* ran()).toBe(false)
      // The control: the directory as a trusted folder's load reports it registers the plugin's folder while it loads.
      expect(yield* loaded(repo, [entry])).toEqual({ ids: ["clone.plugin"], folders: ["clone-plugin"] })
      expect(yield* ran()).toBe(true)
      // The plugin modules end with their scope, and the folders they registered with them.
      expect(folders()).toEqual([])
    }),
  )
})
