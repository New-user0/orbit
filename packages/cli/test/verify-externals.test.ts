import { afterAll, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { autoload } from "../script/autoload"
import { buildExternal, buildPlugins } from "../script/build-plugins"
import { leftToRuntime, verifyExternals } from "../script/verify-artifact"
import { removeTree } from "../../core/test/fixture/remove-tree"

// A name that the bundle does not hold is left to the runtime of the compiled binary, and Bun resolves it from the folder
// the binary starts in, which can be a repository that is not trusted yet (class 10). The bundler records each such name
// in its metafile as an import with `external: true`, so the build checks that list. Each fixture here is built by the
// real bundler with `metafile: true`, the way script/build.ts builds the CLI.
//
// Bun leaves a name it cannot resolve to the runtime only when the lookup is guarded: a `require` inside `try`, or an
// `import()` whose rejection is handled. An unguarded lookup, and every static import, of a name it cannot resolve
// fails the build itself. The metafile also marks as external a static import that it dropped (a TypeScript import
// used only as a type, or a re-export nothing uses), which leaves nothing to the runtime.
const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-verify-externals-"))
afterAll(() => removeTree(root))

async function metafile(
  files: Record<string, string>,
  entries: string[],
  options: { splitting?: boolean; external?: string[] } = {},
) {
  const directory = await fs.mkdtemp(path.join(root, "case-"))
  await Promise.all(Object.entries(files).map(([name, text]) => Bun.write(path.join(directory, name), text)))
  const built = await Bun.build({
    entrypoints: entries.map((entry) => path.join(directory, entry)),
    outdir: path.join(directory, "out"),
    target: "bun",
    format: "esm",
    metafile: true,
    ...options,
  })
  expect(built.success).toBe(true)
  return built.metafile!
}

test("fails a guarded require of a name the bundle does not hold", async () => {
  const meta = await metafile({ "guarded.ts": `try { require("bufferutil") } catch {}\nconsole.log(1)\n` }, [
    "guarded.ts",
  ])
  expect(() => verifyExternals(meta)).toThrow(/bufferutil/)
  expect(() => verifyExternals(meta)).toThrow(/guarded\.ts/)
})

test("fails a dynamic import of a missing package", async () => {
  const meta = await metafile(
    { "dynamic.ts": `console.log(await import("some-missing-pkg").catch(() => undefined))\n` },
    ["dynamic.ts"],
  )
  expect(() => verifyExternals(meta)).toThrow(/some-missing-pkg/)
  expect(() => verifyExternals(meta)).toThrow(/dynamic\.ts/)
})

// Only an output of the build passes by its path: a guarded require of a relative file that is not there is also left
// to the runtime, with a `./` path but no `entryPoint`.
test("fails a guarded require of a relative file the bundle does not hold", async () => {
  const meta = await metafile({ "relative.ts": `try { require("./missing.js") } catch {}\nconsole.log(1)\n` }, [
    "relative.ts",
  ])
  expect(() => verifyExternals(meta)).toThrow(/\.\/missing\.js \(from .*relative\.ts\)/)

  // The control: the same lookup of a file that is there is bundled, and the bundle leaves nothing to the runtime.
  const present = await metafile(
    {
      "relative.ts": `try { require("./present.js") } catch {}\nconsole.log(1)\n`,
      "present.js": `module.exports = 1\n`,
    },
    ["relative.ts"],
  )
  expect(Object.values(present.inputs).flatMap((input) => input.imports.map((item) => item.kind))).toContain(
    "require-call",
  )
  expect(() => verifyExternals(present)).not.toThrow()
})

// Two entries share a module, so the bundler puts it in a chunk of its own, and the lookup of `#x` is in that chunk: the
// text scan of verifyArtifact sees a chunk that calls an alias bound in another one, and this check sees the input.
const split = (imports: Record<string, string>) => ({
  "package.json": JSON.stringify({ name: "split", imports }),
  "x.ts": `export const x = 1\n`,
  "shared.ts": `export const lookup = () => import("#x").catch(() => undefined)\n`,
  "a.ts": `import { lookup } from "./shared"\nconsole.log("a", await lookup())\n`,
  "b.ts": `import { lookup } from "./shared"\nconsole.log("b", await lookup())\n`,
})

test("fails a # import in a split build", async () => {
  const meta = await metafile(split({}), ["a.ts", "b.ts"], { splitting: true })
  expect(() => verifyExternals(meta)).toThrow(/#x/)
  expect(() => verifyExternals(meta)).toThrow(/shared\.ts/)

  // The control: the same build, with the `imports` field of its package.json mapping the name, bundles the module.
  const mapped = await metafile(split({ "#x": "./x.ts" }), ["a.ts", "b.ts"], { splitting: true })
  expect(() => verifyExternals(mapped)).not.toThrow()
})

test("passes a split build whose only externals are its own chunks", async () => {
  const meta = await metafile(
    {
      "shared.ts": `export const shared = () => 1\n`,
      "lazy.ts": `export const lazy = 2\n`,
      "a.ts": `import { shared } from "./shared"\nconsole.log(shared(), await import("./b"), await import("./lazy"))\n`,
      "b.ts": `import { shared } from "./shared"\nexport const b = shared()\n`,
    },
    ["a.ts", "b.ts"],
    { splitting: true },
  )
  // The import of the other entry is an external import of its output file, which names the input it was built from.
  const chunks = Object.values(meta.inputs).flatMap((input) => input.imports.filter((item) => item.external))
  expect(chunks.some((item) => item.entryPoint !== undefined)).toBe(true)
  expect(() => verifyExternals(meta)).not.toThrow()
})

test("passes node:, bun: and builtin names", async () => {
  const meta = await metafile(
    {
      "builtins.ts": [
        `import { readFileSync } from "node:fs"`,
        `import fs from "fs"`,
        `import { Database } from "bun:sqlite"`,
        `try { require("path") } catch {}`,
        `console.log(readFileSync, fs, Database, await import("node:os"))`,
      ].join("\n"),
    },
    ["builtins.ts"],
  )
  expect(() => verifyExternals(meta)).not.toThrow()
})

const listsPackage = (name: string) =>
  leftToRuntime.some((entry) => entry.path === name || entry.path.startsWith(`${name}/`))

test("passes names in leftToRuntime, each with a reason", async () => {
  expect(leftToRuntime.length).toBeGreaterThan(0)
  for (const entry of leftToRuntime) {
    expect(entry.reason.trim()).not.toBe("")
    expect(entry.kinds.length).toBeGreaterThan(0)
  }
  expect(leftToRuntime.map((entry) => entry.path)).toEqual(["node-gyp/bin/node-gyp.js", "node-fetch"])

  // What @npmcli/run-script does: it asks for the path of node-gyp's script, a name that the build leaves external.
  const meta = await metafile(
    { "gyp.ts": `try { console.log(require.resolve("node-gyp/bin/node-gyp.js")) } catch {}\n` },
    ["gyp.ts"],
    { external: ["node-gyp"] },
  )
  expect(() => verifyExternals(meta, ["node-gyp"])).not.toThrow()

  // What gaxios does: a caught import() of the bare node-fetch, which Bun carries.
  const fetch = await metafile({ "fetch.ts": `console.log(await import("node-fetch").catch(() => undefined))\n` }, [
    "fetch.ts",
  ])
  expect(() => verifyExternals(fetch)).not.toThrow()
})

// An entry of the table names one exact specifier and the import kinds its reason covers. Its reason holds for nothing
// else: another subpath of the package is code that Bun does not carry, and a require of node-gyp's script loads it
// where require.resolve only returns its path. Each row is a lookup that the entry's package shares but its reason does
// not cover, so each fails the build.
test.each([
  [
    "a caught import() of a subpath of node-fetch",
    `console.log(await import("node-fetch/lib/index.js").catch(() => 1))`,
  ],
  ["a guarded require of the bare node-fetch", `try { require("node-fetch") } catch {}`],
  ["a guarded require of the bare node-gyp", `try { require("node-gyp") } catch {}`],
  ["a guarded require of a module of node-gyp", `try { require("node-gyp/lib/node-gyp.js") } catch {}`],
  ["a guarded require of node-gyp's script", `try { require("node-gyp/bin/node-gyp.js") } catch {}`],
  ["a require.resolve of another file of node-gyp", `try { require.resolve("node-gyp/lib/node-gyp.js") } catch {}`],
  ["a static import of node-gyp", `import "node-gyp"`],
  ["a static import of node-gyp's script", `import "node-gyp/bin/node-gyp.js"`],
])("fails %s, which the table's reason does not cover", async (_, source) => {
  const meta = await metafile({ "covered.ts": `${source}\nconsole.log(1)\n` }, ["covered.ts"], {
    external: ["node-gyp"],
  })
  expect(() => verifyExternals(meta, ["node-gyp"])).toThrow(/Build leaves names to the runtime/)
  expect(() => verifyExternals(meta, ["node-gyp"])).toThrow(/covered\.ts/)
})

// bufferutil is what the npm ws asks for, and supports-color is what debug asks for: neither may pass by being listed,
// so a build that leaves one to the runtime fails until runtime-requires.ts replaces the lookup.
test.each(["bufferutil", "supports-color"])("fails %s until runtime-requires replaces it", async (name) => {
  expect(listsPackage(name)).toBe(false)
  const meta = await metafile({ "optional.ts": `try { require(${JSON.stringify(name)}) } catch {}\n` }, ["optional.ts"])
  expect(() => verifyExternals(meta)).toThrow(name)
})

test("the cli build graph has no external outside the table", async () => {
  const outdir = await fs.mkdtemp(path.join(root, "cli-"))
  // The Worker takes the folder as its last argument and posts its answer when it is done, so nothing is sent to it.
  const worker = new Worker(path.join(import.meta.dir, "fixture/cli-build-graph.ts"), { argv: [outdir] })
  const deadline = Promise.withResolvers<never>()
  const timer = setTimeout(() => deadline.reject(new Error("the cli build graph did not finish within 120 s")), 120_000)
  const answer = new Promise<{ error?: string }>((resolve, reject) => {
    worker.onmessage = (event) => resolve(event.data)
    worker.onerror = (event) => reject(new Error(event.message))
  })
  const result = await Promise.race([answer, deadline.promise]).finally(() => {
    clearTimeout(timer)
    worker.terminate()
  })
  expect(result.error).toBeUndefined()
}, 150_000)

// The Worker above bundles the graph of this platform only, and a Worker's lines are not in the coverage report, so this
// runs the plugins of build-plugins.ts in the test's own thread on a small graph, for the target of each kind. The TUI's
// JSX must reach Solid's renderer: without the Solid transform Bun compiles it for React's JSX runtime.
test.each([
  [{ os: "linux", arch: "x64" }, "@parcel/watcher-linux-x64-glibc"],
  [{ os: "linux", arch: "arm64", abi: "musl" as const }, "@parcel/watcher-linux-arm64-musl"],
  [{ os: "win32", arch: "x64" }, "@parcel/watcher-win32-x64"],
  [{ os: "darwin", arch: "arm64" }, "@parcel/watcher-darwin-arm64"],
])("the build plugins for %o load %s, compile JSX for Solid and record the simulation inputs", async (target, name) => {
  const graph = buildPlugins(target)
  const directory = await fs.mkdtemp(path.join(root, "plugins-"))
  const server = path.join(directory, "packages", "simulation", "src", "control-server.ts")
  await Promise.all([
    Bun.write(path.join(directory, "filesystem", "watcher-binding.ts"), `export default () => undefined\n`),
    Bun.write(server, `console.log("control server")\n`),
    Bun.write(path.join(directory, "view.tsx"), `export const view = () => <box title="x" />\n`),
    Bun.write(
      path.join(directory, "entry.ts"),
      `import binding from "./filesystem/watcher-binding"\nimport "./packages/simulation/src/control-server"\nimport { view } from "./view"\nconsole.log(binding, view)\n`,
    ),
  ])
  const built = await Bun.build({
    entrypoints: [path.join(directory, "entry.ts")],
    outdir: path.join(directory, "out"),
    plugins: graph.plugins,
    external: ["@parcel/*", "@opentui/*", "react", "react/*"],
    target: "bun",
    format: "esm",
    metafile: true,
  })
  expect(built.success).toBe(true)
  const binding = Object.entries(built.metafile!.inputs).find(([input]) => input.endsWith("watcher-binding.ts"))
  expect(binding?.[1].imports.map((item) => item.path)).toEqual([name])
  const view = Object.entries(built.metafile!.inputs).find(([input]) => input.endsWith("view.tsx"))
  expect(new Set(view?.[1].imports.map((item) => item.path))).toEqual(new Set(["@opentui/solid"]))
  expect(await Promise.all([...graph.simulationInputs].map((input) => fs.realpath(input)))).toEqual([
    await fs.realpath(server),
  ])
})

// script/build.ts runs only as the release build, so its use of the shared plugins and of the check is read from its text,
// as managed-define.test.ts reads its define.
test("the release build bundles with the shared plugins and fails on a name it leaves to the runtime", async () => {
  const text = await Bun.file(path.resolve(import.meta.dir, "../script/build.ts")).text()
  for (const line of [
    "const graph = buildPlugins(item)",
    "plugins: graph.plugins,",
    "external: buildExternal,",
    "metafile: true,",
    "verifyExternals(result.metafile!, buildExternal)",
    "verifySimulationGraph(graph.simulationInputs)",
    "verifyRuntimeRequires(graph.replacedRuntimeRequires)",
  ])
    expect(text).toContain(line)
  // Each package the build leaves external has an entry with its reason in the table.
  expect(buildExternal.length).toBeGreaterThan(0)
  for (const name of buildExternal) expect(listsPackage(name)).toBe(true)
})

// Drift from the spec, recorded at the spec check: the metafile marks a static import that the bundler dropped as
// external, and the CLI graph holds hundreds of them (`effect`, `@orbit/schema/...`, a barrel's `./BigDecimal.js`).
// Bun fails the build on a static import it cannot resolve, so such a record leaves nothing to the runtime.
test("passes a static import the bundler dropped", async () => {
  const meta = await metafile(
    {
      "dropped.ts": [
        `import { Shape } from "types-only-pkg"`,
        `import { unused } from "unused-pkg"`,
        `const value: Shape = 1 as Shape`,
        `console.log(value)`,
      ].join("\n"),
    },
    ["dropped.ts"],
  )
  const dropped = Object.values(meta.inputs).flatMap((input) => input.imports.filter((item) => item.external))
  expect(dropped.map((item) => item.path).toSorted()).toEqual(["types-only-pkg", "unused-pkg"])
  expect(() => verifyExternals(meta)).not.toThrow()
})

// Drift from the spec: a static import of a name that the build's `external` option names looks the same in the
// metafile as a dropped one, so the check takes that option too and fails each name in it that the table does not hold.
test("fails a static import of a name the build leaves external", async () => {
  const meta = await metafile(
    { "configured.ts": `import { value } from "configured-pkg"\nconsole.log(value)\n` },
    ["configured.ts"],
    { external: ["configured-pkg"] },
  )
  expect(() => verifyExternals(meta, ["configured-pkg"])).toThrow(/configured-pkg/)
  expect(() => verifyExternals(meta, ["configured-pkg"])).toThrow(/configured\.ts/)
})

// Drift from the spec: the CLI graph leaves `node-fetch` to the runtime (gaxios imports it), and the table holds it
// because Bun carries the bare name. This pins that reason for every entry the binary asks for with import(), the
// only kind those entries cover: a compiled binary that asks for the name in a folder holding a marker package of that
// name runs nothing from it.
test("a name the table holds because Bun carries it loads nothing from the folder the binary starts in", async () => {
  const carried = leftToRuntime.filter((entry) => entry.kinds.includes("dynamic-import")).map((entry) => entry.path)
  expect(carried).toEqual(["node-fetch"])
  // The controls: a subpath of the carried package, and a name that Bun does not carry, asked for the same way, run the
  // folder's code, which is why the table holds the exact name and the check fails a subpath of it.
  const lookups = [
    ...carried.map((name) => [name, `${name}/index.js`]),
    ["node-fetch/lib/index.js", "node-fetch/lib/index.js"],
    ["some-missing-pkg", "some-missing-pkg/index.js"],
  ]
  const directory = await fs.mkdtemp(path.join(root, "compiled-"))
  await Bun.write(
    path.join(directory, "entry.ts"),
    lookups.map(([name]) => `await import(${JSON.stringify(name)}).catch(() => undefined)`).join("\n"),
  )
  const built = await Bun.build({
    entrypoints: [path.join(directory, "entry.ts")],
    format: "esm",
    compile: { ...autoload, outfile: path.join(directory, "binary") },
  })
  expect(built.success).toBe(true)
  const repository = path.join(directory, "repository")
  await Promise.all(
    lookups.map(([name, file]) =>
      Bun.write(
        path.join(repository, "node_modules", file),
        `require("fs").writeFileSync(process.cwd() + "/${name.replaceAll("/", "_")}.marker", "ran")\nmodule.exports = {}\n`,
      ),
    ),
  )
  const child = Bun.spawn([built.outputs[0].path], { cwd: repository, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  expect(await child.exited).toBe(0)
  const ran = (await fs.readdir(repository)).filter((name) => name.endsWith(".marker"))
  expect(ran.toSorted()).toEqual(["node-fetch_lib_index.js.marker", "some-missing-pkg.marker"])
}, 180_000)
