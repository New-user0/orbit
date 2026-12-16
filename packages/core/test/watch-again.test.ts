import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Exit, Fiber, Layer, Schema, Stream } from "effect"
import { Directory, Document, Info } from "@orbit/schema/config"
import { Config } from "@orbit/core/config"
import { ConfigPluginSource } from "@orbit/core/config/plugin/source"
import { Location } from "@orbit/core/location"
import { AbsolutePath } from "@orbit/core/schema"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { location } from "./fixture/location"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Watcher } from "@orbit/core/filesystem/watcher"
import { PluginModule } from "@orbit/core/plugin/module"
import { Global } from "@orbit/util/global"
import { Npm } from "@orbit/util/npm"
import { tempGlobalLayer } from "./fixture/global"
import { lateNative, processNative } from "./fixture/native-watcher"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)

// A watch of a folder that went away ends (test/filesystem/watcher-overlap.test.ts), so every consumer that keeps a record
// of what it watches must forget it when its stream ends, or it never watches the folder again: an edit made after the
// folder was removed and made again is then heard by nothing. Each row removes and makes the folder again, then edits.
const watcher = Watcher.layer().pipe(
  Layer.provide(Layer.succeed(Watcher.Native, processNative(Watcher.binding, Watcher.backend()))),
)
const it = testEffect(Layer.merge(AppNodeBuilder.build(Npm.node, [Global.node.replace(tempGlobalLayer)]), watcher))

// A wait that has no count of its own: the test's time limit bounds it.
const until = Effect.fnUntraced(function* (condition: () => boolean) {
  while (!condition()) yield* Effect.sleep("20 millis")
})

describe("a consumer watches again after the watch of its folder ended", () => {
  it.live("a plugin module watches the helper again, for an edit after the helper's folder was made again", () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const entry = path.join(directory.path, "plugin/index.ts")
      const helper = path.join(directory.path, "shared/helper.ts")
      const source = (id: string) => `export default { id: "${id}", async setup() {} }`
      yield* Effect.promise(async () => {
        await Bun.write(entry, 'export { default } from "../shared/helper.ts"')
        await Bun.write(helper, source("one"))
      })
      const modules = yield* PluginModule.make()
      const operation = { type: "add" as const, target: path.dirname(entry), options: {} }
      expect(yield* modules.load(operation)).toMatchObject({ id: "one" })
      let changes = 0
      yield* modules.changes().pipe(
        Stream.runForEach(() => Effect.sync(() => changes++)),
        Effect.forkScoped({ startImmediately: true }),
      )
      yield* Effect.promise(async () => {
        await fs.rm(path.dirname(helper), { recursive: true })
        await Bun.write(helper, source("two"))
      })
      yield* until(() => changes > 0)
      // The load after a change watches what it imports again.
      expect(yield* modules.load(operation)).toMatchObject({ id: "two" })
      const before = changes
      yield* Effect.sleep("300 millis")
      yield* Effect.promise(() => Bun.write(helper, source("three")))
      yield* until(() => changes > before)
    }),
  )

  // The plugin source watches a configured plugin outside the config roots, once. The watch ends when its folder goes away, and
  // the scan that follows watches it again.
  it.live("the plugin source watches a configured plugin folder again after its watch ended", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      const plugin = path.join(root, "external", "plugin")
      yield* Effect.promise(() => Bun.write(path.join(plugin, "server.ts"), "export default 1;"))
      const entries = [
        new Document({
          type: "document",
          path: AbsolutePath.make(path.join(root, "orbit.json")),
          info: Schema.decodeUnknownSync(Info)({ plugins: [plugin] }),
        }),
      ]
      const test = Watcher.testLayer
      const layer = Layer.merge(
        AppNodeBuilder.build(LayerNode.group([ConfigPluginSource.node]), [
          Config.node.replace(Config.testLayer(entries)),
          Watcher.node.replace(test),
          Location.node.replace(
            Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(root) }))),
          ),
        ]),
        test,
      )
      yield* Effect.gen(function* () {
        const source = yield* ConfigPluginSource.Service
        const native = yield* Watcher.Test
        const watches = () =>
          Effect.map(native.subscriptions(), (items) => items.filter((item) => item.path === plugin).length)
        yield* source.operations()
        expect(yield* watches()).toBe(1)
        // A plugin folder holds its dependencies, which an install changes by the thousand: they are left out of the watch.
        const watched = (yield* native.subscriptions()).find((item) => item.path === plugin)
        expect(watched?.type === "directory" ? [...(watched.ignore ?? [])].sort() : undefined).toEqual(
          [...Watcher.pluginFolders].sort(),
        )
        yield* native.end({ type: "update", path: plugin })
        // The watch is forgotten as its stream ends, so a scan after that watches the folder again. The time limit of the test bounds the wait.
        while ((yield* watches()) < 2) {
          yield* source.operations()
          yield* Effect.sleep("20 millis")
        }
        expect(yield* watches()).toBe(2)
      }).pipe(Effect.provide(layer))
    }),
  )
})

// A plugin that misses a package is loaded again once the package is installed: the loader tracks
// `<plugin>/node_modules/<name>`, and the watch waits for each part of that path to be made. Each change is followed by a
// load, as the plugin host does, until one finds the package. A change that is never heard ends in the row's time limit.
describe("a plugin whose package is installed later", () => {
  const dependency = (plugin: string) => path.join(plugin, "node_modules", "example-dep")
  const install = async (plugin: string) => {
    await Bun.write(
      path.join(dependency(plugin), "package.json"),
      JSON.stringify({ name: "example-dep", type: "module", main: "index.js" }),
    )
    await Bun.write(path.join(dependency(plugin), "index.js"), 'export default { id: "installed", async setup() {} }')
  }
  const rows = [
    { name: "is loaded again by the plugin modules, when the install makes node_modules", other: false, wait: 0 },
    {
      name: "is loaded again by the plugin modules, when the install comes a while after the load",
      other: false,
      wait: 300,
    },
    // Bun keeps what it read of a node_modules for the life of the process, so a package added to one it has already
    // looked in is not found by a later import (docs/follow-ups.md): the row holds the watch to telling of the install.
    { name: "is told of by the plugin modules, when node_modules holds another package", other: true, wait: 0 },
  ]
  for (const row of rows)
    it.live(row.name, () =>
      Effect.gen(function* () {
        const plugin = path.join((yield* tmpdirScoped()).path, "plugin")
        yield* Effect.promise(async () => {
          await Bun.write(path.join(plugin, "package.json"), JSON.stringify({ name: "p", type: "module" }))
          await Bun.write(path.join(plugin, "index.ts"), 'export { default } from "example-dep"')
          if (row.other) await Bun.write(path.join(plugin, "node_modules", "other", "index.js"), "export {}")
        })
        const modules = yield* PluginModule.make()
        const operation = { type: "add" as const, target: plugin, options: {} }
        expect(Exit.isFailure(yield* modules.load(operation).pipe(Effect.exit))).toBe(true)
        let changes = 0
        yield* modules.changes().pipe(
          Stream.runForEach(() => Effect.sync(() => changes++)),
          Effect.forkScoped({ startImmediately: true }),
        )
        // The load returns once the watch is ready, so an install at once comes after it.
        if (row.wait) yield* Effect.sleep(row.wait)
        yield* Effect.promise(() => install(plugin))
        if (row.other) {
          yield* until(() => changes > 0)
          // The load after the change still does not find the package: Bun's resolver kept the folder's old listing.
          return expect(Exit.isFailure(yield* modules.load(operation).pipe(Effect.exit))).toBe(true)
        }
        const loaded = yield* Effect.gen(function* () {
          for (let seen = 0; ; ) {
            yield* until(() => changes > seen)
            seen = changes
            const exit = yield* modules.load(operation).pipe(Effect.exit)
            if (Exit.isSuccess(exit)) return exit.value
          }
        })
        expect(loaded).toMatchObject({ id: "installed" })
      }),
    )

  it.live("is offered again by the plugin source, when the install makes node_modules", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      const plugin = path.join(root, "external", "plugin")
      yield* Effect.promise(() => Bun.write(path.join(plugin, "server.ts"), "export default 1;"))
      const entries = [
        new Document({
          type: "document",
          path: AbsolutePath.make(path.join(root, "orbit.json")),
          info: Schema.decodeUnknownSync(Info)({ plugins: [plugin] }),
        }),
      ]
      // A native watch of a folder that is armed some time after it is asked for, as Parcel's is on a busy machine: the
      // install, which comes the moment operations() returns, is heard only when operations() waits for it.
      const late = lateNative(300)
      yield* Effect.gen(function* () {
        const source = yield* ConfigPluginSource.Service
        yield* source.operations()
        const changed = yield* source.changes().pipe(Stream.runHead, Effect.forkScoped({ startImmediately: true }))
        yield* Effect.promise(() => install(plugin))
        yield* Fiber.join(changed)
      }).pipe(
        Effect.provide(
          AppNodeBuilder.build(LayerNode.group([ConfigPluginSource.node]), [
            Config.node.replace(Config.testLayer(entries)),
            Watcher.node.replace(Watcher.layer().pipe(Layer.provide(Layer.succeed(Watcher.Native, late)))),
            Location.node.replace(
              Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(root) }))),
            ),
          ]),
        ),
      )
    }),
  )
})

// A consumer that starts `changes()` is told of a change made the moment after, of a configured plugin folder or of a
// plugin folder in a config folder: the change of either is told through one PubSub, which the stream subscribes to in
// the turn it starts. A merge of two streams subscribed later, and lost such a change (the CI failure of the install row
// above, at once on every try here).
describe("the plugin source", () => {
  const rows = [
    {
      name: "a configured plugin folder",
      tell: (where: { plugin: string; config: string }) =>
        Effect.gen(function* () {
          const native = yield* Watcher.Test
          yield* native.emit({ type: "create", path: path.join(where.plugin, "node_modules") })
        }),
    },
    {
      name: "a plugin folder in a config folder",
      tell: (where: { plugin: string; config: string }) =>
        Effect.gen(function* () {
          const config = yield* Config.Service
          yield* config.notify([path.join(where.config, "plugins", "local", "index.ts")])
        }),
    },
  ]
  for (const row of rows)
    it.live(`tells a consumer of a change of ${row.name} made the moment it starts listening`, () =>
      Effect.gen(function* () {
        const root = (yield* tmpdirScoped()).path
        const where = { plugin: path.join(root, "external", "plugin"), config: path.join(root, ".orbit") }
        yield* Effect.promise(() => Bun.write(path.join(where.plugin, "server.ts"), "export default 1;"))
        const entries = [
          new Document({
            type: "document",
            path: AbsolutePath.make(path.join(root, "orbit.json")),
            info: Schema.decodeUnknownSync(Info)({ plugins: [where.plugin] }),
          }),
          new Directory({ type: "directory", path: AbsolutePath.make(where.config), scope: "project" }),
        ]
        // One of each, so that what the row tells reaches the plugin source.
        const test = Watcher.testLayer
        const configLayer = Config.testLayer(entries)
        yield* Effect.gen(function* () {
          const source = yield* ConfigPluginSource.Service
          yield* source.operations()
          const changed = yield* source.changes().pipe(Stream.runHead, Effect.forkScoped({ startImmediately: true }))
          yield* row.tell(where)
          // A change that was lost ends in the row's time limit.
          yield* Fiber.join(changed)
        }).pipe(
          Effect.provide(
            Layer.merge(
              AppNodeBuilder.build(LayerNode.group([ConfigPluginSource.node]), [
                Config.node.replace(configLayer),
                Watcher.node.replace(test),
                Location.node.replace(
                  Layer.succeed(
                    Location.Service,
                    Location.Service.of(location({ directory: AbsolutePath.make(root) })),
                  ),
                ),
              ]),
              Layer.merge(test, configLayer),
            ),
          ),
        )
      }),
    )
})

// A file that is not there is watched for by name in the nearest folder above it that is: nothing below that folder is
// watched or read, so a node_modules of thousands of packages, or the home folder, is not walked.
const itTest = testEffect(
  Layer.merge(AppNodeBuilder.build(Npm.node, [Global.node.replace(tempGlobalLayer)]), Watcher.testLayer),
)
describe("what a plugin module watches for a file that is not there", () => {
  const rows = [
    {
      name: "a helper whose folder is not there either",
      files: { "plugin/index.ts": 'export { default } from "../shared/new/helper.ts"' },
      watched: { path: ".", names: ["shared"] },
    },
    {
      name: "a package missing from a node_modules that holds others",
      files: {
        "plugin/package.json": JSON.stringify({ name: "p", type: "module" }),
        "plugin/index.ts": 'export { default } from "example-dep"',
        "plugin/node_modules/other/index.js": "export {}",
      },
      watched: { path: "plugin/node_modules", names: ["example-dep"] },
    },
  ]
  for (const row of rows)
    itTest.live(row.name, () =>
      Effect.gen(function* () {
        const directory = yield* tmpdirScoped()
        yield* Effect.promise(() =>
          Promise.all(
            Object.entries(row.files).map(([file, text]) => Bun.write(path.join(directory.path, file), text)),
          ),
        )
        const modules = yield* PluginModule.make()
        yield* modules
          .load({ type: "add" as const, target: path.join(directory.path, "plugin"), options: {} })
          .pipe(Effect.exit)
        const native = yield* Watcher.Test
        const subscriptions = yield* native.subscriptions()
        expect(subscriptions.filter((item) => item.type === "directory")).toEqual([])
        expect(subscriptions.filter((item) => item.type === "entries")).toEqual([
          { path: path.join(directory.path, row.watched.path), type: "entries", names: row.watched.names },
        ])
      }),
    )
})

// The watch of a part of the path is made after the part is there, and what was written before it is told of by nothing:
// the watch tells of a change once it is made, so a load reads what the install wrote by then.
describe("a plugin module that waited for a package", () => {
  itTest.live("tells of a change once it watches the package, though nothing in it was heard", () =>
    Effect.gen(function* () {
      const plugin = path.join((yield* tmpdirScoped()).path, "plugin")
      yield* Effect.promise(async () => {
        await Bun.write(path.join(plugin, "package.json"), JSON.stringify({ name: "p", type: "module" }))
        await Bun.write(path.join(plugin, "index.ts"), 'export { default } from "example-dep"')
      })
      const modules = yield* PluginModule.make()
      yield* modules.load({ type: "add" as const, target: plugin, options: {} }).pipe(Effect.exit)
      let changes = 0
      yield* modules.changes().pipe(
        Stream.runForEach(() => Effect.sync(() => changes++)),
        Effect.forkScoped({ startImmediately: true }),
      )
      const dependency = path.join(plugin, "node_modules", "example-dep")
      yield* Effect.promise(() => Bun.write(path.join(dependency, "index.js"), "export default {}"))
      // The one event the system gives: node_modules was made. What the install wrote in it came before any watch of it.
      const native = yield* Watcher.Test
      yield* native.emit({ type: "create", path: path.join(plugin, "node_modules") })
      yield* until(() => changes > 0)
      expect((yield* native.subscriptions()).at(-1)).toEqual({
        path: dependency,
        type: "directory",
        ignore: [...Watcher.dependencyFolders].toSorted(),
      })
    }),
  )

  // A folder watch on inotify ends, with no update, once folders came into it: the end is a change, the load it causes
  // watches the package again, and that watch is a change once it is in place, so what was written meanwhile is loaded.
  itTest.live(
    "tells of a change when the watch of the package ended with nothing to tell, and once it watches it again",
    () =>
      Effect.gen(function* () {
        const plugin = path.join((yield* tmpdirScoped()).path, "plugin")
        const dependency = path.join(plugin, "node_modules", "example-dep")
        yield* Effect.promise(async () => {
          await Bun.write(path.join(plugin, "package.json"), JSON.stringify({ name: "p", type: "module" }))
          await Bun.write(path.join(plugin, "index.ts"), 'export { default } from "example-dep"')
        })
        const modules = yield* PluginModule.make()
        const operation = { type: "add" as const, target: plugin, options: {} }
        yield* modules.load(operation).pipe(Effect.exit)
        let changes = 0
        yield* modules.changes().pipe(
          Stream.runForEach(() => Effect.sync(() => changes++)),
          Effect.forkScoped({ startImmediately: true }),
        )
        const native = yield* Watcher.Test
        const watches = () =>
          Effect.map(native.subscriptions(), (items) => items.filter((item) => item.path === dependency).length)
        // Still not loadable (its entry is not there yet), so each load waits for it again.
        yield* Effect.promise(() =>
          Bun.write(
            path.join(dependency, "package.json"),
            JSON.stringify({ name: "example-dep", main: "lib/index.js" }),
          ),
        )
        yield* native.emit({ type: "create", path: path.join(plugin, "node_modules") })
        yield* until(() => changes > 0)
        expect(yield* watches()).toBe(1)
        // Told of a folder that came into it, as a watch is, then ended a while after.
        const told = changes
        yield* native.emit({ type: "create", path: path.join(dependency, "lib") })
        yield* until(() => changes > told)
        const before = changes
        yield* native.close(dependency)
        // The row's time limit bounds the waits.
        yield* until(() => changes > before)
        const ended = changes
        yield* modules.load(operation).pipe(Effect.exit)
        yield* until(() => changes > ended)
        expect(yield* watches()).toBe(2)
      }),
  )
})

// A folder watch on inotify ends, with no update, once folders came into it: the plugin source tells of a change, and the
// scan it causes watches the configured folder again.
describe("the plugin source after the watch of a configured folder ended with nothing to tell", () => {
  it.live("tells of a change, and the next scan watches the folder again", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      const plugin = path.join(root, "external", "plugin")
      yield* Effect.promise(() => Bun.write(path.join(plugin, "server.ts"), "export default 1;"))
      const entries = [
        new Document({
          type: "document",
          path: AbsolutePath.make(path.join(root, "orbit.json")),
          info: Schema.decodeUnknownSync(Info)({ plugins: [plugin] }),
        }),
      ]
      const test = Watcher.testLayer
      yield* Effect.gen(function* () {
        const source = yield* ConfigPluginSource.Service
        const native = yield* Watcher.Test
        const watches = () =>
          Effect.map(native.subscriptions(), (items) => items.filter((item) => item.path === plugin).length)
        yield* source.operations()
        expect(yield* watches()).toBe(1)
        const changed = yield* source.changes().pipe(Stream.runHead, Effect.forkScoped({ startImmediately: true }))
        yield* native.emit({ type: "create", path: path.join(plugin, "lib") })
        yield* Fiber.join(changed)
        const ended = yield* source.changes().pipe(Stream.runHead, Effect.forkScoped({ startImmediately: true }))
        yield* native.close(plugin)
        // The row's time limit bounds the wait: an end that is not a change is never heard.
        yield* Fiber.join(ended)
        yield* source.operations()
        expect(yield* watches()).toBe(2)
      }).pipe(
        Effect.provide(
          Layer.merge(
            AppNodeBuilder.build(LayerNode.group([ConfigPluginSource.node]), [
              Config.node.replace(Config.testLayer(entries)),
              Watcher.node.replace(test),
              Location.node.replace(
                Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(root) }))),
              ),
            ]),
            test,
          ),
        ),
      )
    }),
  )
})
