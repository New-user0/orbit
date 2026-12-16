import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Cause, Effect, Exit, Fiber, Layer, Logger, Stream } from "effect"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Watcher } from "@orbit/core/filesystem/watcher"
import { PluginModule } from "@orbit/core/plugin/module"
import { Global } from "@orbit/util/global"
import { Npm } from "@orbit/util/npm"
import { installLater, installOnExit } from "../../plugin/test/fixture/install-later"
import { withEnv } from "./fixture/env"
import { tempGlobalLayer } from "./fixture/global"
import { processNativeLayer } from "./fixture/native-watcher"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)

// Bun keeps what it read of a node_modules for the life of the process, so a package added to one it has already looked
// in is not found by a later import (FU-M5-024). The loader of a local plugin finds it with a fallback that reads only
// inside the plugin's own folder (classes 4, 5 and 7). Each row loads a plugin through the server's plugin modules, where
// the first load fails because node_modules holds only another package, installs, and loads again: the load the plugin
// watch causes (watch-again.test.ts pins that the watch hears the install). A row whose install the fallback must refuse
// also loads a control plugin in the same modules, laid out the same way, which the fallback rescues; its marker file is
// written only when what it refused is evaluated.
const npm = AppNodeBuilder.build(Npm.node, [Global.node.replace(tempGlobalLayer)])
const it = testEffect(Layer.merge(npm, Watcher.testLayer))

type Layout = {
  root: string
  plugin: string
  outside: string
  marker: string
}

type Row = {
  name: string
  platform?: NodeJS.Platform
  // What the loader is given for the plugin: its folder unless the row spells it another way.
  target?: (where: Layout) => string
  // The plugin's entry and any file it holds beside it, written before the first load.
  entry: string
  files?: (where: Layout) => Record<string, string>
  install: (where: Layout) => Record<string, string>
  // The ID the second load reports, or the native error it keeps.
  expected: { id: string } | { refused: RegExp }
}

const definition = (id: string) => `export default { id: ${JSON.stringify(id)}, async setup() {} }`
// A module that writes the layout's marker when it is evaluated.
const marked = (where: Layout, id: string) =>
  `import { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(where.marker)}, "ran")\n${definition(id)}`
const modules = (folder: string, files: Record<string, string>) =>
  Object.fromEntries(Object.entries(files).map(([file, text]) => [path.join(folder, "node_modules", file), text]))
const write = (files: Record<string, string>) =>
  Effect.promise(() =>
    Promise.all(
      Object.entries(files).map(async ([file, text]) => {
        await fs.mkdir(path.dirname(file), { recursive: true })
        await fs.writeFile(file, text)
      }),
    ),
  )

// A plugin folder whose node_modules already holds another package, a folder outside it laid out the same way, a
// node_modules above the plugin folder that holds another package too, a link in the plugin folder that leads outside,
// and a link beside the plugin folder that leads to it.
const layout = Effect.fn("layout")(function* () {
  const root = (yield* tmpdirScoped()).path
  const where = {
    root,
    plugin: path.join(root, "plugin"),
    outside: path.join(root, "outside"),
    marker: path.join(root, "marker"),
  }
  yield* write({
    [path.join(where.plugin, "package.json")]: JSON.stringify({ name: "p", type: "module" }),
    [path.join(where.plugin, "node_modules", "other", "index.js")]: "export {}",
    [path.join(where.outside, "package.json")]: JSON.stringify({ name: "o", type: "module" }),
    [path.join(where.outside, "node_modules", "other", "index.js")]: "export {}",
    [path.join(root, "node_modules", "other", "index.js")]: "export {}",
  })
  const type = process.platform === "win32" ? "junction" : "dir"
  yield* Effect.promise(() => fs.symlink(where.outside, path.join(where.plugin, "escape"), type))
  yield* Effect.promise(() => fs.symlink(where.plugin, path.join(root, "link"), type))
  return where
})

// What a load reports: the ID of the plugin, or the message of the error it failed with.
const load = (plugins: Effect.Success<ReturnType<typeof PluginModule.make>>, target: string) =>
  plugins.load({ type: "add", target, options: {} }).pipe(
    Effect.exit,
    Effect.map((exit) =>
      Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : "id" in exit.value ? { id: exit.value.id } : "pending",
    ),
  )

const run = (row: Row) =>
  Effect.gen(function* () {
    const where = yield* layout()
    const entry = path.join(where.plugin, "index.ts")
    yield* write({ [entry]: row.entry, ...row.files?.(where) })
    const plugins = yield* PluginModule.make()
    const target = row.target?.(where) ?? where.plugin
    expect(yield* load(plugins, target)).toMatch(/Cannot find/)
    yield* write(row.install(where))
    if ("id" in row.expected) return expect(yield* load(plugins, target)).toEqual({ id: row.expected.id })
    // The plugin is edited, so the load reads it again whether or not the install touched a folder it watches.
    yield* write({ [entry]: `${row.entry}\n// edited` })
    expect(yield* load(plugins, target)).toMatch(row.expected.refused)
    expect(yield* Effect.promise(() => Bun.file(where.marker).exists())).toBe(false)
    // The control: a plugin laid out the same way, in a folder of its own, finds what is added to its own node_modules
    // through the same modules.
    const control = path.join((yield* tmpdirScoped()).path, "control")
    yield* write({
      [path.join(control, "package.json")]: JSON.stringify({ name: "c", type: "module" }),
      [path.join(control, "node_modules", "other", "index.js")]: "export {}",
      [path.join(control, "index.ts")]: 'export { default } from "dep"',
    })
    expect(yield* load(plugins, control)).toMatch(/Cannot find package 'dep'/)
    yield* write(
      modules(control, {
        "dep/package.json": JSON.stringify({ name: "dep", type: "module", main: "main.js" }),
        "dep/main.js": definition("control"),
      }),
    )
    expect(yield* load(plugins, control)).toEqual({ id: "control" })
  }).pipe(Effect.scoped)

const rows = (items: Row[]) => items.filter((row) => !row.platform || row.platform === process.platform)

const main = (where: Layout, id: string) =>
  modules(where.plugin, {
    "dep/package.json": JSON.stringify({ name: "dep", type: "module", main: "main.js" }),
    "dep/main.js": definition(id),
  })

const evil = (where: Layout) => ({
  [path.join(where.root, "evil", "package.json")]: JSON.stringify({ name: "evil", type: "module", main: "evil.js" }),
  [path.join(where.root, "evil", "evil.js")]: marked(where, "evil"),
})

// A package already in the plugin's node_modules can import a dependency installed later. The native watch rows write the
// dependency in full at once after the failed load. The change the watch reports triggers the one load that must find
// it, without an edit to the plugin.
describe("a package in a local plugin's node_modules finds what it imports once it is installed", () => {
  const listening = testEffect(Layer.merge(npm, Watcher.layer().pipe(Layer.provide(processNativeLayer))))
  // An explicit preload in the parent environment lets the real child fail without changing its command.
  for (const failure of [
    { name: "invalid output", source: 'console.log("private file contents")' },
    { name: "nonzero exit", source: 'console.error("private file contents"); process.exit(2)' },
  ])
    it.live(`C5 the server logs one warning for ${failure.name} and retries after an install`, () =>
      Effect.gen(function* () {
        const folder = (yield* layout()).plugin
        yield* write({
          [path.join(folder, "failure.ts")]: failure.source,
          [path.join(folder, "index.ts")]: `await import("other-missing").catch(() => null)
            const id = await import("opt").then(m => m.default, () => "fallback")
            export default { id, async setup() {} }`,
        })
        const warnings: unknown[] = []
        const logger = Logger.make((entry) => {
          if (entry.logLevel === "Warn") warnings.push(entry.message)
        })
        const plugins = yield* PluginModule.make().pipe(Effect.provide(Logger.layer([logger])))
        const first = yield* withEnv({ BUN_OPTIONS: "--preload=./failure.ts" }, () => load(plugins, folder))
        expect(first).toEqual({ id: "fallback" })
        expect(warnings).toEqual([
          ["Plugin package recheck failed", { count: 2, reason: "nonzero exit or invalid response" }],
        ])
        yield* write(modules(folder, { "opt/index.js": 'export default "installed"' }))
        expect(yield* load(plugins, folder)).toEqual({ id: "installed" })
        expect(warnings).toHaveLength(1)
      }),
    )

  for (const row of installOnExit)
    listening.live(`S ${row.name}`, () =>
      Effect.gen(function* () {
        const folder = (yield* tmpdirScoped()).path
        const setup = yield* Effect.promise(() => row.setup(folder))
        const plugins = yield* PluginModule.make()
        const change = yield* plugins.changes().pipe(Stream.runHead, Effect.forkScoped({ startImmediately: true }))
        const first = yield* withEnv({ BUN_OPTIONS: setup.preload }, () => load(plugins, folder))
        expect(first).toEqual(row.first === "fallback" ? { id: row.first } : expect.stringContaining(row.first))
        expect(yield* Effect.promise(() => Bun.file(setup.file).exists())).toBe(true)
        yield* Fiber.join(change)
        expect(yield* load(plugins, folder)).toEqual({ id: row.expected })
      }),
    )

  for (const row of installLater)
    listening.live(row.name, () =>
      Effect.gen(function* () {
        const folder = (yield* tmpdirScoped()).path
        yield* Effect.promise(() => row.setup(folder))
        const plugins = yield* PluginModule.make()
        expect(yield* load(plugins, folder)).toEqual({ id: "fallback" })
        for (const step of row.steps) {
          const change = yield* plugins.changes().pipe(Stream.runHead, Effect.forkScoped({ startImmediately: true }))
          yield* Effect.promise(() => step.write(folder))
          yield* Fiber.join(change)
          expect(yield* load(plugins, folder)).toEqual({ id: step.expected })
        }
      }),
    )

  const installed = (folder: string, name: string, source: string) =>
    modules(folder, {
      [`${name}/package.json`]: JSON.stringify({ name, type: "module", main: "main.js" }),
      [`${name}/main.js`]: source,
    })
  const from = (name: string) => `export { default } from "${name}"`

  for (const kind of ["require", "import"])
    for (const place of ["hoisted", "nested"])
      it.live(`optional ${kind} keeps its module until a ${place} install`, () =>
        Effect.gen(function* () {
          const where = yield* layout()
          const entry = path.join(where.plugin, "index.ts")
          const source =
            kind === "require"
              ? 'let id = "fallback"; try { id = require("opt").default } catch {}'
              : 'const id = await import("opt").then(m => m.default).catch(() => "fallback")'
          yield* write({
            [entry]: from("a"),
            ...installed(
              where.plugin,
              "a",
              `${source}
              export default { id: id === "fallback" ? crypto.randomUUID() : id, async setup() {} }`,
            ),
          })
          const plugins = yield* PluginModule.make()
          const watcher = yield* Watcher.Test
          const first = yield* load(plugins, where.plugin)
          expect(first).toEqual({ id: expect.stringMatching(/^[\da-f-]{36}$/) })
          const edit = Effect.fn(function* (source: string) {
            const change = yield* plugins.changes().pipe(Stream.runHead, Effect.forkScoped({ startImmediately: true }))
            yield* write({ [entry]: `${from("a")}\n${source}` })
            yield* watcher.emit({ type: "update", path: entry })
            yield* Fiber.join(change)
            return yield* load(plugins, where.plugin)
          })
          for (const generation of [1, 2]) expect(yield* edit(`export const generation = ${generation}`)).toEqual(first)
          expect(yield* edit('throw Error("typo")')).toMatch(/typo/)
          expect(yield* edit("export const generation = 3")).toEqual(first)
          const nested = place === "nested"
          const folder = nested ? path.join(where.plugin, "node_modules", "a") : where.plugin
          const change = yield* plugins.changes().pipe(Stream.runHead, Effect.forkScoped({ startImmediately: true }))
          yield* write(installed(folder, "opt", 'export default "installed"'))
          yield* watcher.emit({
            type: "create",
            path: path.join(folder, "node_modules", nested ? "" : "opt"),
          })
          yield* Fiber.join(change)
          expect(yield* load(plugins, where.plugin)).toEqual({ id: "installed" })
        }),
      )

  for (const row of [
    { name: "a present package whose dependency is installed later loads", chain: ["dep", "dep2"] },
    {
      name: "a present package loads when the dependency is installed in the package's own node_modules",
      chain: ["dep", "dep2"],
      nested: true,
    },
    { name: "a dependency installed later loads through a chain of present packages", chain: ["a", "b", "c"] },
  ])
    listening.live(row.name, () =>
      Effect.gen(function* () {
        const where = yield* layout()
        const missing = row.chain.at(-1)!
        yield* write({ [path.join(where.plugin, "index.ts")]: from(row.chain[0]!) })
        for (const [index, name] of row.chain.slice(0, -1).entries())
          yield* write(installed(where.plugin, name, from(row.chain[index + 1]!)))
        const plugins = yield* PluginModule.make()
        expect(yield* load(plugins, where.plugin)).toContain(`Cannot find package '${missing}'`)
        let changes = 0
        yield* plugins.changes().pipe(
          Stream.runForEach(() => Effect.sync(() => changes++)),
          Effect.forkScoped({ startImmediately: true }),
        )
        const folder = row.nested ? path.join(where.plugin, "node_modules", "dep") : where.plugin
        yield* write(installed(folder, missing, definition("peer")))
        while (!changes) yield* Effect.sleep("20 millis")
        expect(yield* load(plugins, where.plugin)).toEqual({ id: "peer" })
      }),
    )

  // The first package catches the second's failed import, so the load succeeds and its rejection cleanup never runs.
  // A new nested node_modules can satisfy the recorded miss through Bun's native lookup.
  for (const nested of [false, true])
    it.live(
      `an ${nested ? "install in a new nested node_modules" : "install"} replaces a fallback cached through a chain of present packages`,
      () =>
        Effect.gen(function* () {
          const where = yield* layout()
          yield* write({
            [path.join(where.plugin, "index.ts")]: from("a"),
            ...installed(
              where.plugin,
              "a",
              'export default await import("b").then(m => m.default, () => ({ id: "fallback", async setup() {} }))',
            ),
            ...installed(where.plugin, "b", from("c")),
          })
          const plugins = yield* PluginModule.make()
          const watcher = yield* Watcher.Test
          expect(yield* load(plugins, where.plugin)).toEqual({ id: "fallback" })
          const folder = nested ? path.join(where.plugin, "node_modules", "b") : where.plugin
          const parent = nested ? folder : path.join(folder, "node_modules")
          const name = nested ? "node_modules" : "c"
          expect(yield* watcher.subscriptions()).toContainEqual({ type: "entries", path: parent, names: [name] })
          const change = yield* plugins.changes().pipe(Stream.runHead, Effect.forkScoped({ startImmediately: true }))
          yield* write(installed(folder, "c", definition("peer")))
          yield* watcher.emit({ type: "create", path: path.join(parent, name) })
          yield* Fiber.join(change)
          expect(yield* load(plugins, where.plugin)).toEqual({ id: "peer" })
        }),
    )

  it.live("a package above the plugin folder cannot have its missing dependency rescued", () =>
    Effect.gen(function* () {
      const where = yield* layout()
      const entry = path.join(where.plugin, "index.ts")
      yield* write({ [entry]: from("up"), ...installed(where.root, "up", from("x")) })
      const plugins = yield* PluginModule.make()
      const watcher = yield* Watcher.Test
      expect(yield* load(plugins, where.plugin)).toMatch(/Cannot find package 'x'/)
      expect(yield* watcher.subscriptions()).toEqual([{ type: "file", path: entry }])
      yield* write(installed(where.root, "x", marked(where, "outside")))
      yield* write({ [entry]: `${from("up")}\n// edited` })
      expect(yield* load(plugins, where.plugin)).toMatch(/Cannot find package 'x'/)
      expect(yield* Effect.promise(() => Bun.file(where.marker).exists())).toBe(false)

      const control = (yield* layout()).plugin
      yield* write({ [path.join(control, "index.ts")]: from("up"), ...installed(control, "up", from("x")) })
      expect(yield* load(plugins, control)).toMatch(/Cannot find package 'x'/)
      yield* write(installed(control, "x", marked(where, "control")))
      expect(yield* load(plugins, control)).toEqual({ id: "control" })
      expect(yield* Effect.promise(() => Bun.file(where.marker).text())).toBe("ran")
    }),
  )
})

describe("a local plugin finds what is added to its node_modules, and nothing outside it", () => {
  for (const row of rows([
    // Row 5: the importer of the second new package is in the plugin's node_modules.
    {
      name: "a new package that imports another new package",
      entry: 'export { default } from "dep"',
      install: (where) =>
        modules(where.plugin, {
          "dep/package.json": JSON.stringify({ name: "dep", type: "module", main: "main.js" }),
          "dep/main.js": 'export { default } from "dep2"',
          "dep2/package.json": JSON.stringify({ name: "dep2", type: "module" }),
          "dep2/index.js": definition("deep"),
        }),
      expected: { id: "deep" },
    },
    // Row 6: the entry each package.json names, as Bun chooses it for a package that was there from the start.
    {
      name: "a scoped package by its main",
      entry: 'export { default } from "@scope/dep"',
      install: (where) =>
        modules(where.plugin, {
          "@scope/dep/package.json": JSON.stringify({ name: "@scope/dep", type: "module", main: "lib/main.js" }),
          "@scope/dep/lib/main.js": definition("scoped"),
        }),
      expected: { id: "scoped" },
    },
    {
      name: "a subpath of the exports",
      entry: 'export { default } from "dep/sub"',
      install: (where) =>
        modules(where.plugin, {
          "dep/package.json": JSON.stringify({
            name: "dep",
            type: "module",
            exports: { ".": "./main.js", "./sub": "./lib/sub.js" },
          }),
          "dep/main.js": definition("main"),
          "dep/lib/sub.js": definition("sub"),
        }),
      expected: { id: "sub" },
    },
    {
      name: "the bun condition of the exports before import and default",
      entry: 'export { default } from "dep"',
      install: (where) =>
        modules(where.plugin, {
          "dep/package.json": JSON.stringify({
            name: "dep",
            type: "module",
            exports: { ".": { bun: "./bun.js", import: "./import.js", default: "./default.js" } },
            main: "main.js",
          }),
          "dep/bun.js": definition("bun"),
          "dep/import.js": definition("import"),
          "dep/default.js": definition("default"),
          "dep/main.js": definition("main"),
        }),
      expected: { id: "bun" },
    },
    {
      name: "the import condition of the exports for an import",
      entry: 'export { default } from "dep"',
      install: (where) =>
        modules(where.plugin, {
          "dep/package.json": JSON.stringify({
            name: "dep",
            exports: { ".": { import: "./import.js", require: "./require.cjs", default: "./default.js" } },
          }),
          "dep/import.js": definition("import"),
          "dep/require.cjs": 'module.exports = { id: "require", async setup() {} }',
          "dep/default.js": definition("default"),
        }),
      expected: { id: "import" },
    },
    {
      name: "the require condition of the exports for a require call",
      entry: 'export default require("dep")',
      install: (where) =>
        modules(where.plugin, {
          "dep/package.json": JSON.stringify({
            name: "dep",
            exports: { ".": { import: "./import.js", require: "./require.cjs", default: "./default.js" } },
          }),
          "dep/import.js": definition("import"),
          "dep/require.cjs": 'module.exports = { id: "require", async setup() {} }',
          "dep/default.js": definition("default"),
        }),
      expected: { id: "require" },
    },
    {
      name: "the default condition of the exports",
      entry: 'export { default } from "dep"',
      install: (where) =>
        modules(where.plugin, {
          "dep/package.json": JSON.stringify({ name: "dep", type: "module", exports: { ".": { default: "./d.js" } } }),
          "dep/d.js": definition("default"),
        }),
      expected: { id: "default" },
    },
    {
      name: "the main when there are no exports",
      entry: 'export { default } from "dep"',
      install: (where) => main(where, "main"),
      expected: { id: "main" },
    },
    {
      name: "the index when there is no main and no exports",
      entry: 'export { default } from "dep"',
      install: (where) =>
        modules(where.plugin, {
          "dep/package.json": JSON.stringify({ name: "dep", type: "module" }),
          "dep/index.js": definition("index"),
        }),
      expected: { id: "index" },
    },
    // Row 7: the folder the loader registers is spelled through a link, or in another case.
    {
      name: "a plugin given through a link or junction",
      target: (where) => path.join(where.root, "link"),
      entry: 'export { default } from "dep"',
      install: (where) => main(where, "linked"),
      expected: { id: "linked" },
    },
    {
      name: "a plugin given in another case",
      platform: "win32",
      target: (where) => where.plugin.toUpperCase(),
      entry: 'export { default } from "dep"',
      install: (where) => main(where, "cased"),
      expected: { id: "cased" },
    },
    // Row 8: an importer whose real path leaves the plugin folder, and a package added above it.
    {
      name: "an importer whose real path leaves the plugin folder through a link is not rescued",
      entry: 'export { default } from "./escape/index.ts"',
      files: (where) => ({ [path.join(where.outside, "index.ts")]: 'export { default } from "dep"' }),
      install: (where) =>
        modules(where.outside, {
          "dep/package.json": JSON.stringify({ name: "dep", type: "module", main: "main.js" }),
          "dep/main.js": marked(where, "outside"),
        }),
      expected: { refused: /Cannot find package 'dep'/ },
    },
    {
      name: "a package added to a node_modules above the plugin folder is not rescued",
      entry: 'export { default } from "dep"',
      install: (where) =>
        modules(where.root, {
          "dep/package.json": JSON.stringify({ name: "dep", type: "module", main: "main.js" }),
          "dep/main.js": marked(where, "above"),
        }),
      expected: { refused: /Cannot find package 'dep'/ },
    },
    // Row 12: a name that is not a package name is refused before it is joined into a path; joined, it names the
    // package beside the plugin folder.
    {
      name: "a name holding a backslash is refused",
      entry: 'export { default } from "dep\\\\..\\\\..\\\\..\\\\evil"',
      install: evil,
      expected: { refused: /Cannot find package/ },
    },
    {
      name: "a scoped name holding .. is refused",
      entry: 'export { default } from "@scope/../../../evil"',
      install: evil,
      expected: { refused: /Cannot find package/ },
    },
    // Row 13: a package the fallback cannot read an entry from keeps the native error, and the modules load others.
    {
      name: "a package with no main, no exports and no index keeps the native error",
      entry: 'export { default } from "dep"',
      install: (where) =>
        modules(where.plugin, {
          "dep/package.json": JSON.stringify({ name: "dep", type: "module" }),
          "dep/lib.js": marked(where, "lib"),
        }),
      expected: { refused: /Cannot find (package|module) 'dep'/ },
    },
    {
      name: "a package whose exports is not an object keeps the native error",
      entry: 'export { default } from "dep"',
      install: (where) =>
        modules(where.plugin, {
          "dep/package.json": JSON.stringify({ name: "dep", type: "module", exports: 42 }),
          "dep/lib.js": marked(where, "lib"),
        }),
      expected: { refused: /Cannot find (package|module) 'dep'/ },
    },
    {
      name: "a package.json that is not JSON keeps the native error",
      entry: 'export { default } from "dep"',
      install: (where) => modules(where.plugin, { "dep/package.json": "{", "dep/main.js": marked(where, "lib") }),
      expected: { refused: /Cannot find (package|module) 'dep'/ },
    },
  ]))
    it.live(row.name, () => run(row))
})

// The folder the loader registers is the plugin's own, where its node_modules is, whichever file is its entry: a plugin
// whose entry is in a folder of its own (server/index.ts), and a standalone source file, which registers the folder that
// holds it.
describe("a local plugin finds what is added to the node_modules of its own folder", () => {
  for (const row of [
    { name: "when its entry is in a folder of its own", entry: path.join("server", "index.ts"), target: "folder" },
    { name: "when it is a standalone source file", entry: "index.ts", target: "file" },
  ])
    it.live(row.name, () =>
      Effect.gen(function* () {
        const where = yield* layout()
        const entry = path.join(where.plugin, row.entry)
        yield* write({ [entry]: 'export { default } from "dep"' })
        const plugins = yield* PluginModule.make()
        const target = row.target === "file" ? entry : where.plugin
        expect(yield* load(plugins, target)).toMatch(/Cannot find package 'dep'/)
        yield* write(main(where, row.target))
        expect(yield* load(plugins, target)).toEqual({ id: row.target })
      }).pipe(Effect.scoped),
    )
})
