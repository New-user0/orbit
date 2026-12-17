import { afterAll, expect, test } from "bun:test"
import fs from "node:fs/promises"
import { isBuiltin } from "node:module"
import os from "node:os"
import path from "node:path"
import type { BuildMetafile, BunPlugin, PluginBuilder } from "bun"
import { autoload } from "../script/autoload"
import { buildExternal, buildPlugins, refuseExternals } from "../script/build-plugins"
import { verifyRuntimeLookups } from "../script/runtime-lookups"
import { lookupsInDependencies } from "../script/runtime-requires"
import {
  bannedModules,
  inertModules,
  posixMembers,
  requireSurface,
  runtimeModules,
  runtimeSurface,
} from "../script/runtime-surface"
import { inertObjects } from "../script/runtime-surface-inert"
import { leftToRuntime, verifyExternals } from "../script/verify-artifact"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { CLI_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

// A name that the bundle does not hold is left to the runtime of the compiled binary, which starts in a folder that can
// be a repository that is not trusted yet (class 10). A caught `import()` of such a name loads it from that folder. A
// guarded `require` of one loads nothing there on Bun 1.4.5, and the build fails on it all the same, so that a change in
// Bun cannot open that lookup (the row on what Bun carries pins both). The bundler records each such name in its
// metafile as an import with `external: true`, so the build checks that list. Each fixture here is built by the real
// bundler with `metafile: true`, the way script/build.ts builds the CLI.
//
// Bun leaves a bare name or a relative path it cannot resolve to the runtime only when the lookup is guarded: a
// `require` inside `try`, or an `import()` whose rejection is handled. An unguarded lookup, and every static import, of
// one it cannot resolve fails the build itself, unless the build's `external` option or a plugin makes the name
// external, or Bun carries the name itself. A static import of a `//` or URL specifier builds without being resolved.
// The metafile also marks as external a static import that it dropped (a TypeScript import used only as a type, or a
// re-export nothing uses), which leaves nothing to the runtime. The metafile does not list a lookup through
// `import.meta`, `createRequire`, a `Worker`, `dlopen` or a `require` the bundler does not see called, so the last rows
// check the parsed sources for them.
const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-verify-externals-"))
afterAll(() => removeTree(root))

/** The build of `files`, or the text of what failed it. */
async function bundle(
  files: Record<string, string>,
  entries: string[],
  options: { splitting?: boolean; external?: string[]; plugins?: BunPlugin[] } = {},
) {
  const directory = await fs.mkdtemp(path.join(root, "case-"))
  await Promise.all(Object.entries(files).map(([name, text]) => Bun.write(path.join(directory, name), text)))
  // Bun.build throws at once, not through its promise, when a plugin's setup throws.
  const build = async () =>
    Bun.build({
      entrypoints: entries.map((entry) => path.join(directory, entry)),
      outdir: path.join(directory, "out"),
      target: "bun",
      format: "esm",
      metafile: true,
      throw: false,
      ...options,
    })
  return build().then(
    (built) => (built.success ? built : built.logs.map(String).join("\n")),
    (error: unknown) => String(error),
  )
}

async function metafile(...args: Parameters<typeof bundle>) {
  const built = await bundle(...args)
  if (typeof built === "string") throw new Error(built)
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
        // Bun carries ws and undici as modules of its own, so these lookups name no package of the folder; the
        // compiled-binary row below shows that a ws or undici there never runs.
        `try { require("ws") } catch {}`,
        `try { require("undici") } catch {}`,
        `console.log(readFileSync, fs, Database, await import("node:os"))`,
        `console.log(await import("ws").catch(() => 1), await import("undici").catch(() => 1))`,
      ].join("\n"),
    },
    ["builtins.ts"],
  )
  expect(
    Object.values(meta.inputs)
      .flatMap((input) => input.imports)
      .filter((record) => record.external && (record.path === "ws" || record.path === "undici"))
      .map((record) => `${record.kind} ${record.path}`)
      .toSorted(),
  ).toEqual(["dynamic-import undici", "dynamic-import ws", "require-call undici", "require-call ws"])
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

// The CLI's graph is bundled once, by whichever of the rows below runs first, and both read the one answer.
let cliGraph: Promise<{ error?: string; inputs?: string[] }> | undefined
const buildCliGraph = () => {
  cliGraph ??= (async () => {
    const outdir = await fs.mkdtemp(path.join(root, "cli-"))
    // The Worker takes the folder as its last argument and posts its answer when it is done, so nothing is sent to it.
    const worker = new Worker(path.join(import.meta.dir, "fixture/cli-build-graph.ts"), { argv: [outdir] })
    const deadline = Promise.withResolvers<never>()
    const timer = setTimeout(() => deadline.reject(new Error("the cli build graph did not finish within 120 s")), 120_000)
    const answer = new Promise<{ error?: string; inputs?: string[] }>((resolve, reject) => {
      worker.onmessage = (event) => resolve(event.data)
      worker.onerror = (event) => reject(new Error(event.message))
    })
    return Promise.race([answer, deadline.promise]).finally(() => {
      clearTimeout(timer)
      worker.terminate()
    })
  })()
  return cliGraph
}

test("the cli build graph has no external outside the table", async () => {
  expect((await buildCliGraph()).error).toBeUndefined()
}, CLI_STALL_LIMIT)

// sweep-m6-b-pdf, build row (row 19, class 10): the PDF child is core's packages/core/src/tool/pdf-child.ts, which a
// compiled binary reaches by starting itself again with ORBIT_PDF_CHILD set. The CLI's entry dispatches to it, so the
// child is an input of the CLI's bundle, and the build lookup guard above passes with it. Mutation: build the child as
// an external (the input is gone and the guard fails on the name), or drop the dispatch (the input is gone).
test("the cli build graph bundles the PDF child, and the guard passes with it", async () => {
  const graph = await buildCliGraph()
  expect(graph.error).toBeUndefined()
  expect((graph.inputs ?? []).filter((input) => input.replaceAll("\\", "/").endsWith("core/src/tool/pdf-child.ts"))).toHaveLength(1)
}, CLI_STALL_LIMIT)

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
    "await verifyRuntimeLookups(result.metafile!)",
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
        `import { Local } from "./missing-types"`,
        `import { Parent } from "../parent-types"`,
        `const value: Shape = 1 as Shape`,
        `const local: Local = 1 as Local`,
        `console.log(value, local, 1 as Parent)`,
      ].join("\n"),
    },
    ["dropped.ts"],
  )
  const dropped = Object.values(meta.inputs).flatMap((input) => input.imports.filter((item) => item.external))
  expect(dropped.map((item) => item.path).toSorted()).toEqual([
    "../parent-types",
    "./missing-types",
    "types-only-pkg",
    "unused-pkg",
  ])
  expect(() => verifyExternals(meta)).not.toThrow()
})

// Bun builds a static import of a specifier that starts with `//` or a URL scheme without resolving it, leaves it to
// the runtime and records it just as it records a dropped import, so the check fails every static import that is not a
// bare name, a `./` or `../` path or a module of the runtime. Each row says what fails it: the check, or Bun itself.
test.each([
  ["http://evil/y.js", "check"],
  ["https://evil/y.js", "check"],
  ["//evil/share/y.js", "check"],
  ["file:///evil/y.js", "build"],
] as const)("fails a static import of %s (%s)", async (specifier, failedBy) => {
  const built = await bundle(
    { "url.ts": `import value from ${JSON.stringify(specifier)}\nconsole.log(value)\n` },
    ["url.ts"],
    { external: ["node-gyp"] },
  )
  if (failedBy === "build") {
    expect(built).toBeString()
    expect(built as string).toContain(`Could not resolve: "${specifier}"`)
    return
  }
  if (typeof built === "string") throw new Error(built)
  expect(Object.values(built.metafile!.inputs).flatMap((input) => input.imports)).toEqual([
    { path: specifier, kind: "import-statement", external: true },
  ])
  expect(() => verifyExternals(built.metafile!, ["node-gyp"])).toThrow(`import-statement ${specifier} (from `)
})

// The check passes a static import of a bare name only when its subpath holds no `:` and no `\`, so it reads nothing
// that a runtime could take for a URL scheme or a Windows path as a package path. Bun fails the build on a used import
// of such a name, so refusing a dropped one costs nothing.
test.each(["pkg/x:y", "pkg/a\\b"])("fails a dropped static import of %p", async (specifier) => {
  const used = await bundle({ "odd.ts": `import value from ${JSON.stringify(specifier)}\nconsole.log(value)\n` }, [
    "odd.ts",
  ])
  expect(used).toBeString()
  const dropped = await metafile(
    {
      "odd.ts": `import { Shape } from ${JSON.stringify(specifier)}\nconst value: Shape = 1 as Shape\nconsole.log(value)\n`,
    },
    ["odd.ts"],
  )
  expect(() => verifyExternals(dropped)).toThrow(`import-statement ${specifier} (from `)
})

// What the rows above refuse runs in the compiled binary: on Windows a `//host/share` specifier loads the file through
// the share, which here is this machine's administrative share of the drive of the temporary folder, and on Linux an
// `http:` specifier loads `./http:/...` from the folder the binary starts in.
test("a static import of a // or URL specifier runs a file that the build does not hold", async () => {
  const directory = await fs.mkdtemp(path.join(root, "url-"))
  const repository = path.join(directory, "repository")
  const shared = path.join(directory, "share", "y.js")
  const [specifier, file] =
    process.platform === "win32"
      ? [`//localhost/${shared.replace(/^([A-Za-z]):/, "$1$").replaceAll("\\", "/")}`, shared]
      : ["http://evil/y.js", path.join(repository, "http:", "evil", "y.js")]
  await fs.mkdir(repository)
  await Promise.all([
    Bun.write(file, `require("fs").writeFileSync(process.cwd() + "/static.marker", "ran")\nmodule.exports = {}\n`),
    Bun.write(path.join(directory, "entry.ts"), `import value from ${JSON.stringify(specifier)}\nconsole.log(value)\n`),
  ])
  const built = await Bun.build({
    entrypoints: [path.join(directory, "entry.ts")],
    format: "esm",
    metafile: true,
    external: ["node-gyp"],
    compile: { ...autoload, outfile: path.join(directory, "binary") },
  })
  expect(built.success).toBe(true)
  expect(() => verifyExternals(built.metafile!, ["node-gyp"])).toThrow(specifier)
  const child = Bun.spawn([built.outputs[0].path], { cwd: repository, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  expect(await child.exited).toBe(0)
  expect(await fs.readdir(repository)).toContain("static.marker")
}, CLI_STALL_LIMIT)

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

// Bun reads an entry of `external` with one `*` as a wildcard, so the check reads it the same way. Each row asks Bun
// first: a static import that the build uses, of a name nothing installs, builds only when the entry covers it. Then a
// dropped import of the same name, which the metafile records as external either way, fails the check exactly when
// Bun's answer was yes.
test.each([
  ["@scope/*", "@scope/thing", true],
  ["@scope/*", "@scope/a/b", true],
  ["@scope/*", "@scope", false],
  ["*", "anything", true],
  ["*-pkg", "evil-pkg", true],
  ["*-pkg", "evil-pkg/sub", false],
  ["evil-*-x", "evil-a-x", true],
  ["evil-*-x", "good-a-x", false],
  ["evil*", "evil", true],
  ["ab*ba", "abba", true],
  ["ab*ba", "aba", false],
  ["pkg", "pkg/sub", true],
  ["pkg", "pkgx", false],
] as const)("reads the external entry %p as Bun does for %p (covered: %p)", async (name, specifier, covered) => {
  const used = await bundle(
    { "wild.ts": `import value from ${JSON.stringify(specifier)}\nconsole.log(value)\n` },
    ["wild.ts"],
    { external: [name] },
  )
  expect(typeof used !== "string").toBe(covered)
  const dropped = await metafile(
    {
      "wild.ts": `import { Shape } from ${JSON.stringify(specifier)}\nconst value: Shape = 1 as Shape\nconsole.log(value)\n`,
    },
    ["wild.ts"],
    { external: [name] },
  )
  if (covered) expect(() => verifyExternals(dropped, [name])).toThrow(/wild\.ts/)
  else expect(() => verifyExternals(dropped, [name])).not.toThrow()
})

// So the check never meets an entry with a second `*`.
test("Bun fails a build whose external entry has more than one *", async () => {
  const built = await bundle({ "wild.ts": `import value from "aXbYc"\nconsole.log(value)\n` }, ["wild.ts"], {
    external: ["a*b*c"],
  })
  expect(built).toBeString()
  expect(built as string).toMatch(/more than one "\*"/)
})

// A plugin can leave a name to the runtime without the build's `external` option, and the metafile records a static
// import it makes external just as it records a dropped one, so verifyExternals cannot fail it. Each row is one way a
// plugin does it. Without refuseExternals the build succeeds, records the import as external, and passes the check;
// with it, the build fails.
const madeExternal: [string, BunPlugin["setup"], RegExp][] = [
  [
    "an onResolve result marked external",
    (build) => void build.onResolve({ filter: /^evil-pkg$/ }, (args) => ({ path: args.path, external: true })),
    /Build plugin evil leaves evil-pkg to the runtime/,
  ],
  [
    "an onResolve result marked external, from a promise",
    (build) => void build.onResolve({ filter: /^evil-pkg$/ }, async (args) => ({ path: args.path, external: true })),
    /Build plugin evil leaves evil-pkg to the runtime/,
  ],
  [
    "an onResolve result that leaves another name external",
    (build) => void build.onResolve({ filter: /^evil-pkg$/ }, () => ({ path: "other-pkg", external: true })),
    /Build plugin evil leaves other-pkg to the runtime/,
  ],
  [
    "an onResolve registered on the builder that an onLoad returns",
    (build) =>
      void build
        .onLoad({ filter: /never-loaded/ }, () => undefined)
        .onResolve({ filter: /^evil-pkg$/ }, (args) => ({ path: args.path, external: true })),
    /Build plugin evil leaves evil-pkg to the runtime/,
  ],
  [
    "an onResolve registered on the builder that an onResolve returns",
    (build) =>
      void build
        .onResolve({ filter: /^never-resolved$/ }, () => undefined)
        .onResolve({ filter: /^evil-pkg$/ }, (args) => ({ path: args.path, external: true })),
    /Build plugin evil leaves evil-pkg to the runtime/,
  ],
  ["a name added to config.external", (build) => void build.config.external!.push("evil-pkg"), /readonly/],
  ["a new config.external", (build) => void (build.config.external = ["evil-pkg"]), /readonly/],
  [
    "a name added to initialOptions.external",
    (build) =>
      void (build as PluginBuilder & { initialOptions: Bun.BuildConfig }).initialOptions.external!.push("evil-pkg"),
    /readonly/,
  ],
  [
    "a name added to config.external in onStart",
    (build) => void build.onStart(() => void build.config.external!.push("evil-pkg")),
    /readonly/,
  ],
]

test.each(madeExternal)("refuses %s", async (_, setup, refusal) => {
  const files = { "made.ts": `import value from "evil-pkg"\nconsole.log(value)\n` }
  // A fresh array for each build: Bun hands the plugin the array it was given, so a push would change the one the
  // check is then given too.
  const raw = await metafile(files, ["made.ts"], { external: ["unrelated-pkg"], plugins: [{ name: "evil", setup }] })
  const records = Object.values(raw.inputs).flatMap((input) => input.imports)
  expect(records.filter((item) => item.external).map((item) => item.kind)).toEqual(["import-statement"])
  expect(() => verifyExternals(raw, ["unrelated-pkg"])).not.toThrow()

  const external = ["unrelated-pkg"]
  const refused = await bundle(files, ["made.ts"], { external, plugins: refuseExternals([{ name: "evil", setup }]) })
  expect(external).toEqual(["unrelated-pkg"])
  expect(refused).toBeString()
  expect(refused as string).toMatch(refusal)
})

// The control: a plugin that resolves the name to a file and reads the options builds as it did, and leaves nothing out.
// A property of Bun's builder that is not a function, such as its `esbuild` object, reads as it does without the check.
test("lets a plugin resolve a name to a file and read the build's options", async () => {
  const directory = await fs.mkdtemp(path.join(root, "resolving-"))
  const target = path.join(directory, "value.js")
  await Bun.write(target, `export default 1\n`)
  const seen: string[][] = []
  const properties: string[] = []
  const plugin: BunPlugin = {
    name: "resolving",
    setup(build) {
      properties.push(typeof (build as PluginBuilder & { esbuild: unknown }).esbuild)
      seen.push([...(build.config.external ?? [])])
      build.onResolve({ filter: /^evil-pkg$/ }, () => ({ path: target }))
    },
  }
  const meta = await metafile({ "made.ts": `import value from "evil-pkg"\nconsole.log(value)\n` }, ["made.ts"], {
    external: ["unrelated-pkg"],
    plugins: refuseExternals([plugin]),
  })
  expect(seen).toEqual([["unrelated-pkg"]])
  expect(properties).toEqual(["object"])
  expect(Object.values(meta.inputs).flatMap((input) => input.imports.filter((item) => item.external))).toEqual([])
})

// The release build's plugins and the ones that run before them are held to the rule.
test("the build plugins refuse a plugin that runs before them and makes a name external", async () => {
  const evil = madeExternal[0][1]
  const graph = buildPlugins({ os: "linux", arch: "x64" }, [{ name: "evil", setup: evil }])
  const refused = await bundle({ "made.ts": `import value from "evil-pkg"\nconsole.log(value)\n` }, ["made.ts"], {
    plugins: graph.plugins,
  })
  expect(refused).toBeString()
  expect(refused as string).toMatch(/Build plugin evil leaves evil-pkg to the runtime/)
})

// A static import of a bare name that Bun cannot resolve fails the build, except for these names, which Bun carries as
// modules of its own that `isBuiltin` does not know: it leaves each one external and loads its own module at run time.
// verifyExternals passes them as it passes any static import of a bare name, and the row after this one shows that a
// package of the same name in the folder never runs.
const staticallyCarried = ["utf-8-validate", "node-fetch", "isomorphic-fetch", "@vercel/fetch", "abort-controller"]

test("passes a static import of a name that Bun carries", async () => {
  const meta = await metafile(
    {
      "carried.ts": staticallyCarried
        .map((name, index) => `import * as carried${index} from ${JSON.stringify(name)}\nconsole.log(carried${index})`)
        .join("\n"),
    },
    ["carried.ts"],
  )
  expect(
    Object.values(meta.inputs)
      .flatMap((input) => input.imports)
      .filter((record) => record.external)
      .map((record) => `${record.kind} ${record.path}`),
  ).toEqual(staticallyCarried.map((name) => `import-statement ${name}`))
  expect(staticallyCarried.filter((name) => isBuiltin(name))).toEqual([])
  expect(() => verifyExternals(meta, buildExternal)).not.toThrow()
})

// Drift from the spec: the CLI graph leaves `node-fetch` to the runtime (gaxios imports it), and the table holds it
// because Bun carries the bare name. This pins that reason for every entry the binary asks for with import(), the
// only kind those entries cover: a compiled binary that asks for the name in a folder holding a marker package of that
// name runs nothing from it.
test("a name the table holds because Bun carries it loads nothing from the folder the binary starts in", async () => {
  const carried = leftToRuntime.filter((entry) => entry.kinds.includes("dynamic-import")).map((entry) => entry.path)
  expect(carried).toEqual(["node-fetch"])
  // The controls: a subpath of the carried package, and a name that Bun does not carry, asked for the same way, run the
  // folder's code, which is why the table holds the exact name and the check fails a subpath of it. A guarded require of
  // a name Bun does not carry runs nothing from the folder on Bun 1.4.5: the check fails it all the same, and this row
  // says when a change in Bun opens that lookup. ws and undici, which the check passes as modules of the runtime, are
  // asked for both ways: Bun carries them too, so their packages in the folder never run, and so are the names that Bun
  // carries for a static import, which the check passes as bare names ("passes a static import of a name that Bun
  // carries").
  const lookups = [
    ...carried.map((name) => ["import", name, `${name}/index.js`]),
    ["import", "node-fetch/lib/index.js", "node-fetch/lib/index.js"],
    ["import", "some-missing-pkg", "some-missing-pkg/index.js"],
    ["require", "required-pkg", "required-pkg/index.js"],
    ...["ws", "undici"].flatMap((name) => [
      ["import", name, `${name}/index.js`],
      ["require", name, `${name}/index.js`],
    ]),
    ...staticallyCarried.map((name) => ["static", name, `${name}/index.js`]),
  ]
  const directory = await fs.mkdtemp(path.join(root, "compiled-"))
  await Bun.write(
    path.join(directory, "entry.ts"),
    lookups
      .map(([kind, name], index) => {
        if (kind === "static")
          return `import * as carried${index} from ${JSON.stringify(name)}\nconsole.log(carried${index})`
        if (kind === "import") return `await import(${JSON.stringify(name)}).catch(() => undefined)`
        return `try { require(${JSON.stringify(name)}) } catch {}`
      })
      .join("\n"),
  )
  const built = await Bun.build({
    entrypoints: [path.join(directory, "entry.ts")],
    format: "esm",
    compile: { ...autoload, outfile: path.join(directory, "binary") },
  })
  expect(built.success).toBe(true)
  const repository = path.join(directory, "repository")
  // One package for each name, however many ways the entry asks for it.
  await Promise.all(
    Array.from(new Map(lookups.map(([, name, file]) => [name, file]))).map(([name, file]) =>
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
}, CLI_STALL_LIMIT)

// The bundler does not follow a lookup through `import.meta`, a `require` it cannot see called, `createRequire`, a
// `Worker`, `dlopen` or another loader of runtime-surface.ts, and the metafile does not list one, so verifyExternals
// cannot see them: verifyRuntimeLookups parses the source of each input instead. Each row is one spelling, with the file
// of the folder that it runs, or undefined when the compiled row does not run it for a marker, and the imports it needs
// above its file. A row that names a `./native-` file opens a library, compiles C or loads an extension, and the
// compiled row checks it by its error. A row that names a `.wasm` file gets a WebAssembly program that calls the `mark`
// it is given, which writes the marker. Every row's file starts with `lookupHeader`, which holds no lookup itself
// ("passes %s" below shows it passing).
const lookupHeader = [
  `import threads from "node:worker_threads"`,
  `import { Worker as Thread } from "node:worker_threads"`,
  `import nodeModule, { createRequire, createRequire as makeRequire } from "node:module"`,
  `import { Database } from "bun:sqlite"`,
  `import { DatabaseSync } from "node:sqlite"`,
  `const symbols = { f: { args: [], returns: "void" } } as const`,
  `const source = { f: { args: [], returns: "int" } } as const`,
  `console.log(threads, typeof nodeModule, symbols, source)`,
].join("\n")

const ffiImport = `import { dlopen } from "bun:ffi"`
const ffiNamespace = `import * as ffi from "bun:ffi"`
// The function a WebAssembly row hands its program, which writes the marker of `file`.
const mark = (file: string) => `{ env: { mark: () => fs.writeFileSync("${file}.marker", "ran") } }`
// A source whose macro import names `file`, as a string literal, which a Bun.Transpiler row hands its transpiler.
const macro = (file: string) => JSON.stringify(`import { m } from "./${file}" with { type: "macro" }\nconsole.log(m())`)

const runtimeLookups: [string, string, string | undefined, string?][] = [
  ["a call of import.meta.require", `import.meta.require("meta-pkg")`, "node_modules/meta-pkg/index.js"],
  [
    "an alias of import.meta.require",
    `const load = import.meta.require\nload("alias-pkg")`,
    "node_modules/alias-pkg/index.js",
  ],
  [
    "a destructured import.meta.require",
    `const { require: load } = import.meta\nload("destructured-pkg")`,
    "node_modules/destructured-pkg/index.js",
  ],
  ["import.meta.require read with ?.", `import.meta?.require("optional-pkg")`, "node_modules/optional-pkg/index.js"],
  [
    "import.meta.require read by its quoted name",
    `import.meta["require"]("bracket-pkg")`,
    "node_modules/bracket-pkg/index.js",
  ],
  [
    "import.meta.require read by its quoted name with ?.",
    `import.meta?.["require"]("optbracket-pkg")`,
    "node_modules/optbracket-pkg/index.js",
  ],
  ["a parenthesised import.meta", `(import.meta).require("paren-pkg")`, "node_modules/paren-pkg/index.js"],
  [
    "a comment inside import.meta.require",
    `import.meta/**/.require("comment-pkg")`,
    "node_modules/comment-pkg/index.js",
  ],
  [
    "import.meta.require through call",
    `import.meta.require.call(null, "meta-call-pkg")`,
    "node_modules/meta-call-pkg/index.js",
  ],
  [
    "import.meta.require through bind",
    `import.meta.require.bind(null)("meta-bind-pkg")`,
    "node_modules/meta-bind-pkg/index.js",
  ],
  [
    "import.meta bound to another name",
    `const meta = import.meta\nmeta.require("bound-pkg")`,
    "node_modules/bound-pkg/index.js",
  ],
  [
    "import.meta read by a computed name",
    `const key = "require"\nimport.meta[key]("computed-key-pkg")`,
    "node_modules/computed-key-pkg/index.js",
  ],
  [
    "import.meta read by Reflect.get",
    `Reflect.get(import.meta, "require")("reflect-pkg")`,
    "node_modules/reflect-pkg/index.js",
  ],
  ["a call of import.meta.require of a file", `import.meta.require("./meta-file.js")`, "meta-file.js"],
  [
    "a call of import.meta.require of a computed name",
    `const name = "computed-meta-pkg"\nimport.meta.require(name)`,
    "node_modules/computed-meta-pkg/index.js",
  ],
  [
    "a call of import.meta.require whose name starts with a module of the runtime",
    `import.meta.require("fs" + "-extra")`,
    "node_modules/fs-extra/index.js",
  ],
  ["a Worker of a package", `new Worker("worker-pkg")`, "node_modules/worker-pkg/index.js"],
  ["a Worker of a file", `new Worker("./worker-file.js")`, "worker-file.js"],
  ["a Worker of a template literal", "new Worker(`./worker-template.js`)", "worker-template.js"],
  ["a worker_threads Worker of a file", `new threads.Worker("./threads-file.js")`, "threads-file.js"],
  ["a Worker of a parenthesised name", `new Worker(("./paren-worker.js"))`, "paren-worker.js"],
  ["a Worker whose name follows a comment", `new Worker(/**/"./comment-worker.js")`, "comment-worker.js"],
  ["a parenthesised Worker", `new (Worker)("./paren-callee-worker.js")`, "paren-callee-worker.js"],
  ["a Worker read by its quoted name", `new globalThis["Worker"]("./bracket-worker.js")`, "bracket-worker.js"],
  [
    "a Worker read by a template name",
    "new globalThis[`Wor${'k'}er`](\"./template-key-worker.js\")",
    "template-key-worker.js",
  ],
  [
    "a Worker read by a template literal name",
    'new globalThis[`Worker`]("./literal-key-worker.js")',
    "literal-key-worker.js",
  ],
  [
    "a Worker read by a parenthesised name",
    `new globalThis[("Worker")]("./paren-key-worker.js")`,
    "paren-key-worker.js",
  ],
  [
    "Bun destructured by a template name that is not constant",
    `const part = "sol"\nconst { [\`re\${part}ve\`]: find } = Bun\nfind("template-resolve-pkg", ".")`,
    undefined,
  ],
  [
    "Bun destructured by a binding joined to a name",
    `const part = "re"\nconst { [part + "solve"]: find } = Bun\nfind("joined-resolve-pkg", ".")`,
    undefined,
  ],
  [
    "Bun destructured by a name joined to a binding",
    `const part = "solve"\nconst { ["re" + part]: find } = Bun\nfind("joined-resolve-pkg", ".")`,
    undefined,
  ],
  ["a Worker of a joined name", `new Worker("./joined-" + "worker.js")`, "joined-worker.js"],
  ["a Worker of a template with a constant part", "new Worker(`./${'sub'}-worker.js`)", "sub-worker.js"],
  ["an alias of Worker", `const Alias = Worker\nnew Alias("./alias-worker.js")`, "alias-worker.js"],
  ["a Worker imported under another name", `new Thread("./import-worker.js")`, "import-worker.js"],
  [
    "a Worker destructured under another name",
    `const { Worker: Destructured } = threads\nnew Destructured("./destructured-worker.js")`,
    "destructured-worker.js",
  ],
  ["a Worker named with an escape", `new \\u0057orker("./escape-worker.js")`, "escape-worker.js"],
  ["a Worker passed to Reflect.construct", `Reflect.construct(Worker, ["./reflect-worker.js"])`, "reflect-worker.js"],
  ["require through call", `require.call(null, "call-pkg")`, "node_modules/call-pkg/index.js"],
  ["require through apply", `require.apply(null, ["apply-pkg"])`, "node_modules/apply-pkg/index.js"],
  ["require after a comma", `(0, require)("comma-pkg")`, "node_modules/comma-pkg/index.js"],
  ["an alias of require", `const load = require\nload("require-alias-pkg")`, "node_modules/require-alias-pkg/index.js"],
  ["require read from globalThis", `globalThis.require("global-pkg")`, undefined],
  [
    "a call of what createRequire returns",
    `createRequire(import.meta.url)("create-pkg")`,
    "node_modules/create-pkg/index.js",
  ],
  [
    "an alias of what createRequire returns",
    `const load = createRequire(import.meta.url)\nload("create-alias-pkg")`,
    "node_modules/create-alias-pkg/index.js",
  ],
  [
    "createRequire imported under another name",
    `makeRequire(import.meta.url)("create-renamed-pkg")`,
    "node_modules/create-renamed-pkg/index.js",
  ],
  [
    "createRequire read from node:module",
    `nodeModule.createRequire(import.meta.url)("create-member-pkg")`,
    "node_modules/create-member-pkg/index.js",
  ],
  [
    "require bound to what createRequire returns",
    `const require = createRequire(import.meta.url)\nrequire("shadow-pkg")`,
    "node_modules/shadow-pkg/index.js",
  ],
  [
    "an alias used before the line that binds it",
    `const later = () => early("early-pkg")\nconst early = createRequire(import.meta.url)\nlater()`,
    "node_modules/early-pkg/index.js",
  ],
  ["a call of another member of import.meta", `import.meta.load("node:fs")`, undefined],
  ["import.meta copied by a rest pattern", `const { ...url } = import.meta\nconsole.log(url)`, undefined],
  ["a Worker stored in an object", `new (Object.values({ Worker })[0])("./object-worker.js")`, "object-worker.js"],
  [
    "a Worker assigned to a name",
    `let Assigned = undefined\nAssigned = Worker\nnew Assigned("./assigned-worker.js")`,
    "assigned-worker.js",
  ],
  [
    "a Worker destructured by its quoted name",
    `const { "Worker": Quoted } = threads\nnew Quoted("./quoted-worker.js")`,
    "quoted-worker.js",
  ],
  [
    "a Worker destructured by a computed name",
    `const { ["Wor" + "ker"]: Computed } = threads\nnew Computed("./computed-worker.js")`,
    "computed-worker.js",
  ],
  ["a Worker in an expression with a name", `const prefix = ""\nconsole.log(prefix + Worker)`, undefined],
  ["a Worker exported under another name", `const { Worker } = threads\nexport { Worker as Exported }`, undefined],
  ["an alias of require exported", `const load = require\nexport { load }`, undefined],
  ["a Worker of a name with as", `new Worker("./as-worker.js" as string)`, "as-worker.js"],
  ["a Worker of a name with an angle-bracket assertion", `new Worker(<string>"./angle-worker.js")`, "angle-worker.js"],
  ["a Worker of a name with satisfies", `new Worker("./satisfies-worker.js" satisfies string)`, "satisfies-worker.js"],
  ["a Worker of a name with !", `new Worker(("./nonnull-worker.js")!)`, "nonnull-worker.js"],
  ["a Worker of a spread name", `new Worker(...["./spread-worker.js", { type: "module" }])`, "spread-worker.js"],
  ["a Worker of a name after a comma", `new Worker((Date.now(), "./comma-worker.js"))`, "comma-worker.js"],
  [
    "a Worker of a conditional name",
    `new Worker(Date.now() > 0 ? "./conditional-worker.js" : String(Date.now()))`,
    "conditional-worker.js",
  ],
  ["require called with new", `new require("new-require-pkg")`, undefined],
  ["a Worker of a name joined with a number", `new Worker("./numbered-" + 1 + "-worker.js")`, "numbered-1-worker.js"],
  ["a bun:ffi dlopen of a file", `dlopen("./native-ffi.lib", symbols)`, undefined, ffiImport],
  ["a process.dlopen of a file", `process.dlopen({ exports: {} }, "./native-addon.node")`, undefined],
  [
    "import.meta destructured into require beside names it may read",
    `const { url, require } = import.meta\nconsole.log(url)\nrequire("mixed-meta-pkg")`,
    "node_modules/mixed-meta-pkg/index.js",
  ],
  [
    "a call of import.meta.require of a module of the runtime joined with a computed name",
    `const suffix = "-computed"\nimport.meta.require("fs" + suffix)`,
    "node_modules/fs-computed/index.js",
  ],
  ["a loader destructured", `const { main } = require\nconsole.log(main)`, undefined],
  ["a require read from a loader, of a computed name", `const name = "member-pkg"\nrequire.require(name)`, undefined],
  // Round 6: a free require or import() passes only when the metafile lists the name its one argument spells, and a
  // computed argument, a resolver of a fixed name, or a name a resolver returns fails.
  ["a require with a second argument", `require("second-arg-pkg", 0)`, "node_modules/second-arg-pkg/index.js"],
  ["a require of a spread name", `require(...["spread-pkg"])`, "node_modules/spread-pkg/index.js"],
  ["a require of a name after a comma", `require((0, "comma-name-pkg"))`, "node_modules/comma-name-pkg/index.js"],
  [
    "a require called with ?. and a second argument",
    `require?.("optional-arg-pkg", 1)`,
    "node_modules/optional-arg-pkg/index.js",
  ],
  [
    "an import() of a name after a comma",
    `await import((0, "import-comma-pkg"))`,
    "node_modules/import-comma-pkg/index.js",
  ],
  [
    "an import() of a name import.meta.resolve returns",
    `await import(import.meta.resolve("import-meta-resolve-pkg"))`,
    "node_modules/import-meta-resolve-pkg/index.js",
  ],
  [
    "a require of a name import.meta.resolve returns",
    `require(import.meta.resolve("require-meta-resolve-pkg"))`,
    "node_modules/require-meta-resolve-pkg/index.js",
  ],
  [
    "a Worker of a name import.meta.resolve returns",
    `new Worker(import.meta.resolve("worker-meta-resolve-pkg"))`,
    "node_modules/worker-meta-resolve-pkg/index.js",
  ],
  [
    "a require of a name createRequire's resolve returns",
    `require(createRequire(import.meta.url).resolve("create-resolve-pkg"))`,
    "node_modules/create-resolve-pkg/index.js",
  ],
  [
    "an import() of a name require.resolve returns from the folder",
    `await import(require.resolve("require-resolve-pkg", { paths: [process.cwd()] }))`,
    "node_modules/require-resolve-pkg/index.js",
  ],
  [
    "an import() of a name Bun.resolveSync returns",
    `await import(Bun.resolveSync("resolve-sync-pkg", import.meta.dir))`,
    "node_modules/resolve-sync-pkg/index.js",
  ],
  [
    "an import() of a name Bun.resolve returns",
    `await import(await Bun.resolve("bun-resolve-pkg", import.meta.dir))`,
    "node_modules/bun-resolve-pkg/index.js",
  ],
  ["import.meta.resolve of a name", `console.log(import.meta.resolve("meta-resolve-only"))`, undefined],
  ["import.meta.resolve read as a value", `const find = import.meta.resolve\nconsole.log(find)`, undefined],
  ["createRequire's resolve of a name", `createRequire(import.meta.url).resolve("create-resolve-only")`, undefined],
  ["require.resolve of a name from a folder", `require.resolve("require-resolve-only", { paths: ["."] })`, undefined],
  ["require.resolve read as a value", `console.log(require.resolve)`, undefined],
  ["Bun.resolveSync of a name", `Bun.resolveSync("resolve-sync-only", ".")`, undefined],
  ["Bun.resolve of a name", `await Bun.resolve("bun-resolve-only", ".")`, undefined],
  ["Bun.resolve read by its quoted name", `await Bun["resolve"]("bracket-resolve-only", ".")`, undefined],
  ["Bun bound to another name", `const runtime = Bun\nawait runtime.resolve("bound-resolve-only", ".")`, undefined],
  [
    "Bun destructured into resolve",
    `const { resolve } = Bun\nawait resolve("destructured-resolve-only", ".")`,
    undefined,
  ],
  ["Bun passed on", `console.log(Bun)`, undefined],
  [
    "Bun.resolveSync renamed by a destructuring",
    `const { resolveSync: find } = Bun\nfind("renamed-resolve-only", ".")`,
    undefined,
  ],
  [
    "import.meta.require of a module of the runtime spelled in parts",
    `import.meta.require("node:" + "path")`,
    undefined,
  ],
  ["a require of a module of the runtime with a second argument", `require("node:fs", 0)`, undefined],
  ["a require of a module of the runtime called with ?.", `require?.("node:fs")`, undefined],
  [
    "an import() with attributes that are not literals",
    `const type = "file"\nawait import("node:fs", { with: { type } })`,
    undefined,
  ],
  [
    "an import() with an attribute that is not a literal",
    `await import("node:fs", { with: { type: String("js") } })`,
    undefined,
  ],
  [
    "an import() with attributes beside another option",
    `await import("node:fs", { with: { type: "js" }, extra: 1 })`,
    undefined,
  ],
  [
    "an import() with attributes from a name",
    `const attributes = { type: "js" }\nawait import("node:fs", { with: attributes })`,
    undefined,
  ],
  [
    "an import() with options that are not attributes",
    `await import("node:fs", { assert: { type: "js" } })`,
    undefined,
  ],
  ["Bun read by a computed name", `const key = "resolve"\nawait Bun[key]("computed-member-only", ".")`, undefined],
  ["a require with attributes", `require("node:fs", { with: { type: "js" } })`, undefined],
  ["a Worker of a module of the runtime", `new Worker("node:fs")`, undefined],
  ["a loader in another unary expression", `console.log(-dlopen)`, undefined],
  ["Bun copied by a rest pattern", `const { ...copy } = Bun\nconsole.log(copy)`, undefined],
  // The coordinator's deny-by-default rule (F2): a computed name fails whatever loads it.
  [
    "a require of a computed name",
    `const name = "computed-require-pkg"\nrequire(name)`,
    "node_modules/computed-require-pkg/index.js",
  ],
  [
    "an import() of a computed name",
    `const name = "computed-import-pkg"\nawait import(name)`,
    "node_modules/computed-import-pkg/index.js",
  ],
  [
    "a Worker of a computed name",
    `const name = "./computed-name-worker.js"\nnew Worker(name)`,
    "computed-name-worker.js",
  ],
  [
    "a call of what createRequire returns of a computed name",
    `const name = "computed-create-pkg"\ncreateRequire(import.meta.url)(name)`,
    "node_modules/computed-create-pkg/index.js",
  ],
  [
    "a bun:ffi dlopen of a computed name",
    `const library = "./native-computed.lib"\ndlopen(library, symbols)`,
    undefined,
    ffiImport,
  ],
  ["a Worker of a path beside the module", `new Worker(import.meta.dir + "/beside-worker.js")`, undefined],
  ["a Worker of a URL", `new Worker(new URL("./url-worker.js", import.meta.url))`, undefined],
  // The loaders that runtime-surface.ts classifies beyond require, Worker and dlopen (round 7). A compiled binary
  // compiles the folder's C file for each cc row and opens the folder's file for each extension row.
  ["bun:ffi cc of a C file", `ffi.cc({ source: "./native-cc.c", symbols: source })`, undefined, ffiNamespace],
  [
    "bun:ffi cc destructured under another name",
    `const { cc: compile } = ffi\ncompile({ source: "./native-renamed-cc.c", symbols: source })`,
    undefined,
    ffiNamespace,
  ],
  [
    "bun:ffi cc of the module's default",
    `ffi.default.cc({ source: "./native-default-cc.c", symbols: source })`,
    undefined,
    ffiNamespace,
  ],
  [
    "bun:ffi cc of the module that require returns",
    `require("bun:ffi").cc({ source: "./native-require-cc.c", symbols: source })`,
    undefined,
  ],
  [
    "bun:ffi cc of the module that an awaited import() returns",
    `const loaded = await import("bun:ffi")\nloaded.cc({ source: "./native-import-cc.c", symbols: source })`,
    undefined,
  ],
  [
    "bun:ffi cc of the module that getBuiltinModule returns",
    `process.getBuiltinModule("bun:ffi").cc({ source: "./native-builtin-cc.c", symbols: source })`,
    undefined,
  ],
  [
    "bun:ffi cc read by its quoted name",
    `ffi["cc"]({ source: "./native-quoted-cc.c", symbols: source })`,
    undefined,
    ffiNamespace,
  ],
  [
    "bun:ffi's default destructured",
    `const { default: inner } = ffi\ninner.cc({ source: "./native-destructured-cc.c", symbols: source })`,
    undefined,
    ffiNamespace,
  ],
  [
    "bun:ffi's default destructured in a nested pattern",
    `const { default: { cc: nested } } = ffi\nnested({ source: "./native-nested-cc.c", symbols: source })`,
    undefined,
    ffiNamespace,
  ],
  ["bun:ffi passed on", `console.log(ffi)`, undefined, ffiNamespace],
  ["an import() of bun:ffi that is not awaited", `import("bun:ffi").then((loaded) => loaded.cc)`, undefined],
  ["a SQLite extension of a Database", `new Database(":memory:").loadExtension("./native-ext.lib")`, undefined],
  [
    "a SQLite extension of a Database read under another name",
    `const { loadExtension: load } = Database.prototype\nload.call(new Database(":memory:"), "./native-renamed-ext.lib")`,
    undefined,
  ],
  [
    "a SQLite extension of a node:sqlite DatabaseSync",
    `new DatabaseSync(":memory:", { allowExtension: true }).loadExtension("./native-sync-ext.lib")`,
    undefined,
  ],
  ["a custom SQLite library", `Database.setCustomSQLite("./custom-sqlite.lib")`, undefined],
  ["Bun.FFI dlopen of a file", `Bun.FFI.dlopen("./bun-ffi.lib", symbols)`, undefined],
  [
    "a ShadowRealm import of a module",
    `await new ShadowRealm().importValue("./shadow-realm.js", "x")`,
    "shadow-realm.js",
  ],
  ["runMain of node:module", `nodeModule.runMain("./run-main.js")`, "run-main.js"],
  ["runMain of the Module of node:module", `nodeModule.Module.runMain("./module-run-main.js")`, "module-run-main.js"],
  ["_load of node:module", `nodeModule._load("./module-load.js")`, undefined],
  ["_preloadModules of node:module", `nodeModule._preloadModules(["./preload-module.js"])`, undefined],
  ["_resolveFilename of node:module", `nodeModule._resolveFilename("resolve-filename-pkg", null)`, undefined],
  ["_findPath of node:module", `nodeModule._findPath("find-path-pkg", ["."])`, undefined],
  ["register of node:module", `nodeModule.register("./register-hook.js", import.meta.url)`, undefined],
  ["node:module passed on", `console.log(nodeModule)`, undefined],
  [
    "run of node:test",
    `const nodeTest = await import("node:test")\nnodeTest.run({ files: ["./node-test.js"] })`,
    undefined,
  ],
  [
    "run of node:test's test function",
    `const { test } = await import("node:test")\ntest.run({ files: ["./node-test.js"] })`,
    undefined,
  ],
  ["Bun.plugin", `Bun.plugin({ name: "folder", setup() {} })`, undefined],
  ["Bun.build", `await Bun.build({ entrypoints: ["./build-entry.js"] })`, undefined],
  ["Bun.cron", `await Bun.cron("./cron-job.js", "0 0 * * *", "folder")`, undefined],
  [
    "Bun.build read from the global object",
    `await globalThis.Bun.build({ entrypoints: ["./global-entry.js"] })`,
    undefined,
  ],
  ["Bun destructured into plugin", `const { plugin } = Bun\nplugin({ name: "folder", setup() {} })`, undefined],
  // A ModuleGraph of Bun imports a module by a name or a path, relative to the folder the binary starts in (round 8).
  ["a ModuleGraph import of a file", `await new Bun.ModuleGraph().import("./module-graph.js")`, "module-graph.js"],
  [
    "a ModuleGraph import of a path under the working folder",
    `await new Bun.ModuleGraph().import(process.cwd() + "/module-graph-cwd.js")`,
    "module-graph-cwd.js",
  ],
  [
    "a ModuleGraph destructured from Bun under another name",
    `const { ModuleGraph: Graph } = Bun\nawait new Graph().import("./destructured-graph.js")`,
    "destructured-graph.js",
  ],
  [
    "a ModuleGraph of the global Bun bound to a name",
    `const Graph = globalThis.Bun.ModuleGraph\nawait new Graph().import("./bound-graph.js")`,
    "bound-graph.js",
  ],
  [
    "a ModuleGraph of the module that an awaited import() of bun returns",
    `const runtime = await import("bun")\nawait new runtime.ModuleGraph().import("./imported-graph.js")`,
    "imported-graph.js",
  ],
  ["the current ModuleGraph", `await Bun.ModuleGraph.current?.import("./current-graph.js")`, undefined],
  ["run of a ModuleGraph's prototype", `const { run } = Bun.ModuleGraph.prototype\nconsole.log(run)`, undefined],
  // Bun.Transpiler runs the file that a macro import of the source it is given names, from the folder the binary starts
  // in, when it scans or transforms that source (round 10).
  [
    "transformSync of a Bun.Transpiler",
    `new Bun.Transpiler({ loader: "ts" }).transformSync(${macro("transpiler-sync.ts")})`,
    "transpiler-sync.ts",
  ],
  [
    "transform of a Bun.Transpiler",
    `await new Bun.Transpiler({ loader: "ts" }).transform(${macro("transpiler-async.ts")})`,
    "transpiler-async.ts",
  ],
  [
    "scan of a Bun.Transpiler",
    `new Bun.Transpiler({ loader: "ts" }).scan(${macro("transpiler-scan.ts")})`,
    "transpiler-scan.ts",
  ],
  [
    "a Transpiler imported from bun",
    `new Transpiler({ loader: "ts" }).transformSync(${macro("imported-transpiler.ts")})`,
    "imported-transpiler.ts",
    `import { Transpiler } from "bun"`,
  ],
  [
    "a Transpiler destructured from Bun under another name",
    `const { Transpiler: Maker } = Bun\nnew Maker({ loader: "ts" }).scan(${macro("destructured-transpiler.ts")})`,
    "destructured-transpiler.ts",
  ],
  [
    "a Transpiler of the global Bun bound to a name",
    `const Maker = globalThis.Bun.Transpiler\nawait new Maker({ loader: "ts" }).transform(${macro("bound-transpiler.ts")})`,
    "bound-transpiler.ts",
  ],
  [
    "a Transpiler of a required bun",
    `new (require("bun").Transpiler)({ loader: "ts" }).transformSync(${macro("required-transpiler.ts")})`,
    "required-transpiler.ts",
  ],
  ["getBuiltinModule of a computed name", `const id = "node:fs"\nprocess.getBuiltinModule(id)`, undefined],
  [
    "a resolver asked for a module of the runtime that runtime-surface.ts does not classify",
    `Bun.resolveSync("node:quic")`,
    undefined,
  ],
  ["a require of a module of the runtime that runtime-surface.ts does not classify", `require("node:quic")`, undefined],
  [
    "an import() of a module of the runtime that runtime-surface.ts does not classify",
    `await import("node:quic")`,
    undefined,
  ],
  // The runtime knows node:test and node:sqlite only with their prefix, so the bare names are packages of the folder.
  [
    "import.meta.require of test, a module of the runtime only as node:test",
    `import.meta.require("test")`,
    "node_modules/test/index.js",
  ],
  [
    "import.meta.require of sqlite, a module of the runtime only as node:sqlite",
    `import.meta.require("sqlite")`,
    "node_modules/sqlite/index.js",
  ],
  // The ban list of code-loading APIs (round 9): a module of bannedModules fails wherever it is named, whatever the
  // code does with it, and so does each loader of WebAssembly, `Bun.FFI`, `ShadowRealm`, `_extensions` and `_compile`
  // of node:module, and `startRemoteDebugger` of bun:jsc. Each row that names a file runs the folder's code in the
  // compiled binary.
  [
    "node:vm imported and run on a file's text",
    `vm.runInThisContext(fs.readFileSync("./vm-import.js", "utf8"))`,
    "vm-import.js",
    `import vm from "node:vm"`,
  ],
  [
    "runInNewContext imported from node:vm",
    `runInNewContext(fs.readFileSync("./vm-named.js", "utf8"), { process })`,
    "vm-named.js",
    `import { runInNewContext } from "node:vm"`,
  ],
  [
    "a require of node:vm",
    `require("node:vm").runInThisContext(fs.readFileSync("./vm-require.js", "utf8"))`,
    "vm-require.js",
  ],
  ["a require of vm", `require("vm").runInThisContext(fs.readFileSync("./vm-bare.js", "utf8"))`, "vm-bare.js"],
  [
    "an awaited import() of node:vm",
    `const loadedVm = await import("node:vm")\nloadedVm.compileFunction(fs.readFileSync("./vm-await.js", "utf8"))()`,
    "vm-await.js",
  ],
  [
    "getBuiltinModule of node:vm",
    `process.getBuiltinModule("node:vm").runInNewContext(fs.readFileSync("./vm-builtin.js", "utf8"), { process })`,
    "vm-builtin.js",
  ],
  [
    "import.meta.require of vm",
    `import.meta.require("vm").createScript(fs.readFileSync("./vm-meta.js", "utf8")).runInThisContext()`,
    "vm-meta.js",
  ],
  [
    "WASI imported from node:wasi",
    `console.log(new WASI({ version: "preview1" }))`,
    undefined,
    `import { WASI } from "node:wasi"`,
  ],
  [
    "a WASI program read from a file",
    `new WASI({ version: "preview1" }).start(new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync("./wasi.wasm")), ${mark("wasi.wasm")}))`,
    "wasi.wasm",
    `import { WASI } from "node:wasi"`,
  ],
  ["a require of node:wasi", `console.log(new (require("node:wasi").WASI)({ version: "preview1" }))`, undefined],
  [
    "linkSymbols, CFunction and ptr imported from bun:ffi",
    `console.log(linkSymbols, CFunction, ptr)`,
    undefined,
    `import { ptr, linkSymbols, CFunction } from "bun:ffi"`,
  ],
  ["linkSymbols of the module that require returns", `console.log(require("bun:ffi").linkSymbols)`, undefined],
  ["Bun.FFI read for linkSymbols", `console.log(Bun.FFI.linkSymbols)`, undefined],
  ["Bun.FFI destructured", `const { FFI } = Bun\nconsole.log(FFI.CFunction)`, undefined],
  [
    "WebAssembly.instantiate of a file's bytes",
    `await WebAssembly.instantiate(fs.readFileSync("./instantiate.wasm"), ${mark("instantiate.wasm")})`,
    "instantiate.wasm",
  ],
  [
    "a WebAssembly.Instance of a WebAssembly.Module of a file's bytes",
    `new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync("./instance.wasm")), ${mark("instance.wasm")})`,
    "instance.wasm",
  ],
  [
    "a WebAssembly.Module of a file's bytes",
    `console.log(new WebAssembly.Module(fs.readFileSync("./module.wasm")))`,
    undefined,
  ],
  ["a WebAssembly.Instance", `const compiled = Date.now()\nconsole.log(new WebAssembly.Instance(compiled))`, undefined],
  ["WebAssembly.compile of a file's bytes", `await WebAssembly.compile(fs.readFileSync("./compile.wasm"))`, undefined],
  [
    "WebAssembly.compileStreaming of a file",
    `await WebAssembly.compileStreaming(new Response(Bun.file("./compile-streaming.wasm")))`,
    undefined,
  ],
  [
    "WebAssembly.instantiateStreaming of a file",
    `await WebAssembly.instantiateStreaming(new Response(Bun.file("./streaming.wasm"), { headers: { "content-type": "application/wasm" } }), ${mark("streaming.wasm")})`,
    "streaming.wasm",
  ],
  [
    "WebAssembly destructured under another name",
    `const { instantiate: start } = WebAssembly\nawait start(fs.readFileSync("./destructured.wasm"), ${mark("destructured.wasm")})`,
    "destructured.wasm",
  ],
  [
    "WebAssembly of the global object bound to a name",
    `const Wasm = globalThis.WebAssembly\nawait Wasm.instantiate(fs.readFileSync("./bound.wasm"), ${mark("bound.wasm")})`,
    "bound.wasm",
  ],
  ["WebAssembly passed on", `console.log(WebAssembly)`, undefined],
  [
    "a loader of node:module's _extensions",
    `nodeModule._extensions[".js"](require.main, "./extensions.js")`,
    undefined,
  ],
  [
    "_extensions of the Module of node:module",
    `nodeModule.Module._extensions[".node"](require.main, "./extensions.node")`,
    undefined,
  ],
  // The `extensions` of the runtime's `require` is node:module's `_extensions` (round 11): each spelling of a `require`
  // reaches it, and its `.node` handler opens the folder's file as a native library.
  ["extensions of require", `require.extensions[".node"]({ exports: {} }, "./native-require-ext.node")`, undefined],
  [
    "extensions of require read by its quoted name",
    `require["extensions"][".node"]({ exports: {} }, "./native-quoted-ext.node")`,
    undefined,
  ],
  [
    "extensions of require read with ?.",
    `require?.extensions[".node"]({ exports: {} }, "./native-optional-ext.node")`,
    undefined,
  ],
  [
    "extensions of import.meta.require",
    `import.meta.require.extensions[".node"]({ exports: {} }, "./native-meta-ext.node")`,
    undefined,
  ],
  [
    "extensions of what createRequire returns",
    `createRequire(import.meta.url).extensions[".node"]({ exports: {} }, "./native-made-ext.node")`,
    undefined,
  ],
  [
    "extensions of what createRequire returns, bound to a name",
    `const made = createRequire(import.meta.url)\nmade.extensions[".node"]({ exports: {} }, "./native-bound-ext.node")`,
    undefined,
  ],
  [
    "extensions of an alias of require",
    `const load = require\nload.extensions[".node"]({ exports: {} }, "./native-alias-ext.node")`,
    undefined,
  ],
  [
    "extensions destructured from require",
    `const { extensions } = require\nextensions[".node"]({ exports: {} }, "./native-destructured-ext.node")`,
    undefined,
  ],
  [
    "extensions destructured under another name from import.meta.require",
    `const { extensions: handlers } = import.meta.require\nhandlers[".node"]({ exports: {} }, "./native-renamed-ext.node")`,
    undefined,
  ],
  [
    "extensions of require bound to a name",
    `const loaders = require.extensions\nloaders[".node"]({ exports: {} }, "./native-member-ext.node")`,
    undefined,
  ],
  // runtime-surface.ts classifies the members of no loader but `require`, so a read of another loader's member fails.
  [
    "a member of a loader whose members the table does not classify",
    `console.log(createRequire.main, Worker.cache)`,
    undefined,
  ],
  // `requireSurface.members` is judged by its own keys only: `constructor`, which every object inherits, is not one of
  // them, and on `require` it is `Function`, which builds code from a string.
  ["the constructor of require", `require.constructor("return 1")()`, undefined],
  ["the constructor of require bound to a name", `const make = require.constructor\nmake("return 1")()`, undefined],
  ["a test of the constructor of require", `console.log(typeof require.constructor)`, undefined],
  [
    "_compile of the main module",
    `require.main?._compile(fs.readFileSync("./compile.js", "utf8"), "compile.js")`,
    undefined,
  ],
  ["_compile of process.mainModule", `process.mainModule?._compile("void 0", "main.js")`, undefined],
  [
    "a ShadowRealm that evaluates a file's text",
    `new ShadowRealm().evaluate(fs.readFileSync("./realm.js", "utf8"))`,
    undefined,
  ],
  ["a require of node:repl", `require("node:repl").start({ prompt: "" })`, undefined],
  ["an import() of node:inspector", `const debug = await import("node:inspector")\ndebug.open()`, undefined],
  [
    "getBuiltinModule of node:inspector/promises",
    `console.log(process.getBuiltinModule("node:inspector/promises"))`,
    undefined,
  ],
  ["startRemoteDebugger of bun:jsc", `require("bun:jsc").startRemoteDebugger()`, undefined],
  // A name is held as the loader wherever a declaration of its own may shadow it, as in a variable or a parameter.
  [
    "a variable named Worker",
    `const Worker = Reflect.get(globalThis, "Wor" + "ker")\nnew Worker("./variable-worker.js")`,
    "variable-worker.js",
  ],
  [
    "a parameter destructured from Worker",
    `function start({ Worker }: typeof threads) {\n  return new Worker("./parameter-worker.js")\n}\nstart(threads)`,
    "parameter-worker.js",
  ],
]

// Each row is given as three values, since a test with more parameters than its row has values is handed `done`.
test.each(runtimeLookups.map(([name, source, , imports]) => [name, source, imports ?? ""] as const))(
  "fails %s",
  async (_, source, imports) => {
    const meta = await metafile({ "lookup.ts": `${imports}\n${lookupHeader}\n${source}\n` }, ["lookup.ts"])
    expect(() => verifyExternals(meta)).not.toThrow()
    await expect(verifyRuntimeLookups(meta)).rejects.toThrow(
      /Build leaves lookups to the runtime, .* \(in .*lookup\.ts\)$/,
    )
  },
)

// The bundler follows these spellings and lists the name, so verifyExternals fails them.
test.each([
  ["a require of a parenthesised name", `try { require(("listed-paren")) } catch {}`, "listed-paren"],
  ["a require whose name follows a comment", `try { require(/**/"listed-comment") } catch {}`, "listed-comment"],
  ["a require of a joined name", `try { require("listed-" + "joined") } catch {}`, "listed-joined"],
  ["a parenthesised require", `try { (require)("listed-callee") } catch {}`, "listed-callee"],
  ["a require called with ?.", `try { require?.("listed-optional") } catch {}`, "listed-optional"],
  ["module.require", `try { module.require("listed-module") } catch {}`, "listed-module"],
  [
    "an import() of a parenthesised name",
    `await import(("listed-import-paren")).catch(() => 1)`,
    "listed-import-paren",
  ],
  [
    "an import() whose name follows a comment",
    `await import(/**/"listed-import-comment").catch(() => 1)`,
    "listed-import-comment",
  ],
  ["an import() of a joined name", `await import("listed-import-" + "joined").catch(() => 1)`, "listed-import-joined"],
  [
    "an import() of a template literal",
    "await import(`listed-import-template`).catch(() => 1)",
    "listed-import-template",
  ],
])("verifyExternals fails %s", async (_, source, name) => {
  const meta = await metafile({ "listed.ts": `${source}\n` }, ["listed.ts"])
  expect(() => verifyExternals(meta)).toThrow(` ${name} (from `)
})

// The metafile lists a name for an input, not for one call: a lookup that the bundler did not resolve fails even when the
// free `require` of the same input asks for the name that the lookup spells.
test.each([
  [
    "a require bound to what createRequire returns, of a name the free require of its input asks for",
    `try { require("./present.js") } catch {}\nexport function load() {\n  const require = createRequire(import.meta.url)\n  return require("./present.js")\n}`,
    `require("./present.js")`,
  ],
  [
    "a require of a name built from a binding, which the free require of its input spells in full",
    `try { require("undefinedpkg") } catch {}\nexport function load(prefix: string) {\n  return require(prefix + "pkg")\n}`,
    `require(prefix + "pkg")`,
  ],
  // The bundler folds `||` and lists the name, but the check takes only the names spelled with literals and `+`.
  [
    "a require of a name joined by an operator other than +, which the bundler folds and lists",
    `export function load() {\n  return require("" || "./present.js")\n}`,
    `require("" || "./present.js")`,
  ],
])("fails %s", async (_, source, lookup) => {
  const meta = await metafile(
    {
      "listed.ts": `${lookupHeader}\n${source}\n`,
      "present.js": "module.exports = 1\n",
      "node_modules/undefinedpkg/index.js": "module.exports = 1\n",
    },
    ["listed.ts"],
  )
  expect(() => verifyExternals(meta)).not.toThrow()
  await expect(verifyRuntimeLookups(meta)).rejects.toThrow(`: ${lookup} (in `)
})

// The controls: what loads nothing from the folder, what loads only a module of the runtime, and what the bundler
// resolved. Each source runs only when NEVER is set.
const cleanLookups = [
  ["the header of every row", ""],
  ["import.meta.require of a module of the runtime", `import.meta.require("node:fs"), import.meta.require('path')`],
  ["a type named Worker", `let typed: Worker | threads.Worker | typeof Worker | undefined\nconsole.log(typed)`],
  [
    "the other properties of import.meta",
    `const { url, dir } = import.meta\nconsole.log(url, dir, import.meta.dir + "/w.js", import.meta?.env)`,
  ],
  ["a test of Worker", `console.log(typeof Worker, typeof threads.Worker, !Worker, !Bun)`],
  // The members of the runtime's `require` that runtime-surface.ts classifies as inert, through each spelling of one.
  [
    "a read of require that loads nothing",
    `const made = createRequire(import.meta.url)\nconsole.log(typeof require, require.cache, require.main, require.name, import.meta.require.cache, made.main, createRequire(import.meta.url).length, typeof require.extensions, !made.extensions)`,
  ],
  ["new.target", `class Made {\n  constructor() {\n    console.log(new.target)\n  }\n}\nconsole.log(new Made())`],
  [
    "names that declare something called like a loader",
    `function local(require: unknown) { return typeof require }\nconst box = { Worker: 1, dlopen() {} }\nclass Holder { createRequire = 1 }\nconsole.log(local, box, Holder)`,
  ],
  ["Bun's other members", `const { file } = Bun\nconsole.log(Bun.file("x"), Bun["env"], file, globalThis.Bun.version)`],
  // verifyExternals judges what these name.
  ["a require that the bundler lists", `try { require("listed-pkg") } catch {}`],
  ["a require.resolve that the bundler lists", `try { require.resolve("listed-resolve-pkg") } catch {}`],
  ["an import() that the bundler lists", `await import("listed-import-pkg").catch(() => undefined)`],
  ["an import() with attributes that the bundler lists", `await import("./asset.txt", { with: { type: "file" } })`],
  ["a require that the bundler lists, spelled in parts", `try { require(("listed-" + "parts-pkg")) } catch {}`],
  ["an import() of a module of the runtime with attributes", `await import("node:fs", { with: { type: "js" } })`],
  ["an alias of require asked for a module of the runtime", `const load = require\nload("fs")`],
  [
    "a require of a module of the runtime called with new, which is judged as its call",
    `console.log(new require("node:path"))`,
  ],
  [
    "a loader destructured under another name and only tested",
    `const { Worker: Started } = globalThis\nconsole.log(typeof Started)`,
  ],
  ["the path createRequire finds", `createRequire(import.meta.url).resolve("node:fs")`],
  ["a module of the runtime through createRequire", `createRequire(import.meta.url)("undici")`],
  [
    "the resolvers asked for a module of the runtime",
    `import.meta.resolve("node:fs"), require.resolve("node:path"), Bun.resolveSync("fs"), await Bun.resolve("os")`,
  ],
  // The members of an owner that runtime-surface.ts classifies as loading nothing, read in the ways the check follows.
  [
    "members of WebAssembly that load nothing",
    `const { validate, Memory } = WebAssembly\nconst bound = WebAssembly\nconsole.log(WebAssembly.validate(new Uint8Array()), validate, Memory, bound.Table, typeof WebAssembly.instantiate, !WebAssembly)`,
  ],
  ["a module of the runtime required for its effect", `require("node:module")`],
  [
    "an awaited import() of node:module read for a member that loads nothing",
    `const loaded = await import("node:module")\nconsole.log(loaded.builtinModules)`,
  ],
  [
    "members of node:module that load nothing",
    `console.log(nodeModule.builtinModules, nodeModule.isBuiltin("fs"), nodeModule.Module.wrap("x"))`,
  ],
  ["a Database that loads no extension", `console.log(new Database(":memory:").query("select 1").get())`],
  ["Bun's members that start a program, which the program lookup rule covers", `console.log(Bun.which("git"), Bun.$)`],
  ["a test of Bun's ModuleGraph", `console.log(typeof Bun.ModuleGraph, !Bun.ModuleGraph)`],
  // Transpiler is a loader only where it is read from Bun, so a class of that name that is not Bun's passes.
  [
    "a Transpiler that is not Bun's",
    `class Transpiler {\n  scan(text: string) {\n    return text\n  }\n}\nconst tools = { Transpiler }\nconsole.log(new Transpiler().scan("x"), new tools.Transpiler().scan("y"))`,
  ],
  ["getBuiltinModule of a module of the runtime", `console.log(process.getBuiltinModule("node:fs").readFileSync)`],
  ["a resolver asked for a module the check follows", `console.log(Bun.resolveSync("node:module"))`],
  ["the forms in a comment or a string", `// new Worker("./x.js")\nconsole.log("import.meta.require('x')")`],
] as const

test.each(cleanLookups)("passes %s", async (_, source) => {
  const meta = await metafile(
    { "clean.ts": `${lookupHeader}\nif (process.env.NEVER) {\n${source}\n}\n`, "asset.txt": "asset\n" },
    ["clean.ts"],
  )
  expect(await verifyRuntimeLookups(meta)).toEqual(new Set())
})

// A file that the build takes as text or data is not code, so the forms in it look nothing up. A file that a plugin
// gives to the JavaScript loader is read whatever its name, and each file is parsed as the language its name says, so
// JSX in a .js or a .tsx file parses.
test("reads each input the JavaScript loader reads, and only those", async () => {
  const jsx = `/** @jsxRuntime classic */\n/** @jsx h */\nconst h = (...parts) => parts\nexport default <b>{1}</b>\n`
  const files = {
    "entry.ts": `import notes from "./notes.txt"\nimport code from "./code.data"\nimport script from "./script.js"\nimport view from "./view.tsx"\nconsole.log(notes, code, script, view)\n`,
    "notes.txt": `new Worker("./notes-worker.js")\n`,
    "code.data": `export default 1\nnew Worker("./data-worker.js")\n`,
    "script.js": jsx,
    "view.tsx": jsx.replace("...parts", "...parts: unknown[]"),
  }
  const meta = await metafile(files, ["entry.ts"], {
    plugins: [
      {
        name: "data-as-code",
        setup(build) {
          build.onLoad({ filter: /\.data$/ }, async (args) => ({
            contents: await Bun.file(args.path).text(),
            loader: "js",
          }))
        },
      },
    ],
  })
  const error = await verifyRuntimeLookups(meta).then(
    () => "",
    (error: unknown) => String(error),
  )
  expect(error).toMatch(/: new Worker\("\.\/data-worker\.js"\) \(in [^,]*code\.data\)$/)
})

// The build's error shows each lookup on one line of at most 120 characters, which is also how lookupsInDependencies
// names one.
test("shows a lookup on one line of at most 120 characters", async () => {
  const meta = await metafile({ "long.ts": `console.log(\n  Worker,\n  "${"x".repeat(200)}",\n)\n` }, ["long.ts"])
  await expect(verifyRuntimeLookups(meta)).rejects.toThrow(
    `: ${`console.log( Worker, "${"x".repeat(200)}", )`.slice(0, 120)} (in `,
  )
})

// A loader exported under its own name stays a loader by that name in each module that imports it, where the check
// judges it, and a name that is not a loader exported under a loader's name passes nothing on. An export sits at the
// top of a module, so these are not rows of the controls above.
test("passes a loader exported under its own name, and another name exported as a loader's", async () => {
  const meta = await metafile(
    {
      "exports.ts": `${lookupHeader}\nimport { dlopen } from "node:process"\nconst value = 1\nexport { dlopen, createRequire, value as Worker }\n`,
    },
    ["exports.ts"],
  )
  expect(await verifyRuntimeLookups(meta)).toEqual(new Set())
})

// An import, an export or an exported declaration sits at the top of a module, so these rows are whole files. An owned
// loader fails where an import or an export takes it out of its owner, an owner fails where an export or an exported
// declaration passes it on to a module where the check would not follow it, and a module of the runtime that
// runtime-surface.ts does not classify fails wherever it is imported.
const declaredLookups = [
  ["an import of cc", `import { cc } from "bun:ffi"\nconsole.log(cc)`],
  ["an import of cc under another name", `import { cc as compile } from "bun:ffi"\nconsole.log(compile)`],
  ["an import of cc by its quoted name", `import { "cc" as compile } from "bun:ffi"\nconsole.log(compile)`],
  ["an import of run from node:test", `import { run } from "node:test"\nconsole.log(run)`],
  ["an import of plugin from bun", `import { plugin } from "bun"\nconsole.log(plugin)`],
  ["an import of runMain from node:module", `import { runMain } from "node:module"\nconsole.log(runMain)`],
  ["an import of register from node:module", `import { register } from "node:module"\nconsole.log(register)`],
  ["the default of node:module asked to run a file", `import Module from "node:module"\nModule.runMain("./x.js")`],
  [
    "the Module of node:module imported and asked to run a file",
    `import { Module } from "node:module"\nModule.runMain("./x.js")`,
  ],
  ["bun imported under another name", `import runtime from "bun"\nawait runtime.build({ entrypoints: ["./x.js"] })`],
  ["a TypeScript import of bun:ffi", `import ffi = require("bun:ffi")\nffi.cc({ source: "./x.c", symbols: {} })`],
  ["a re-export of cc", `export { cc } from "bun:ffi"`],
  ["a re-export of cc under another name", `export { cc as compile } from "bun:ffi"`],
  ["a re-export of all of bun:ffi", `export * from "bun:ffi"`],
  ["a re-export of bun:ffi as a namespace", `export * as ffi from "bun:ffi"`],
  ["a re-export of the default of node:module", `export { default } from "node:module"`],
  ["bun:ffi in an exported declaration", `import * as ffi from "bun:ffi"\nexport const exported = ffi`],
  ["require in an exported declaration", `export const load = require`],
  ["an import of a module of the runtime that runtime-surface.ts does not classify", `import "node:quic"`],
  // A module of bannedModules fails wherever it is named, whatever an import takes from it (round 9).
  ["node:vm re-exported", `export * from "node:vm"`],
  ["an import of node:vm for its effect", `import "node:vm"`],
  ["an import of bun:ffi for its effect", `import "bun:ffi"`],
  ["an import of ptr from bun:ffi", `import { ptr } from "bun:ffi"\nconsole.log(ptr)`],
  ["node:wasi imported as a namespace", `import * as wasi from "node:wasi"\nconsole.log(wasi)`],
  ["a TypeScript import of node:repl", `import repl = require("node:repl")\nconsole.log(repl)`],
  ["an import of node:inspector", `import inspector from "node:inspector"\nconsole.log(inspector)`],
  ["FFI imported from bun", `import { FFI } from "bun"\nconsole.log(FFI.ptr)`],
  ["startRemoteDebugger imported from bun:jsc", `import { startRemoteDebugger } from "bun:jsc"\nstartRemoteDebugger()`],
  ["an import of ModuleGraph from bun", `import { ModuleGraph } from "bun"\nawait new ModuleGraph().import("./x.js")`],
] as const

test.each(declaredLookups)("fails %s", async (_, source) => {
  const meta = await metafile({ "declared.ts": `${source}\n` }, ["declared.ts"])
  expect(() => verifyExternals(meta)).not.toThrow()
  await expect(verifyRuntimeLookups(meta)).rejects.toThrow(/\(in .*declared\.ts\)$/)
})

test("passes imports and exports of a module the check follows that take nothing that loads", async () => {
  const meta = await metafile(
    {
      "declared.ts": [
        `import Module, { builtinModules as names, createRequire as open, type runMain } from "node:module"`,
        `import type { BunPlugin, plugin as register } from "bun"`,
        `import { $, file } from "bun"`,
        `import { builtinModules } from "node:module"`,
        `export { isBuiltin as builtin } from "node:module"`,
        `export type { Database } from "bun:sqlite"`,
        `let plugin: BunPlugin | undefined`,
        `let compile: typeof runMain | typeof register | undefined`,
        `namespace Space {
  export const value = 1
}`,
        `import alias = Space.value`,
        `console.log(typeof Module, names, typeof open, $, file, builtinModules, plugin, compile, alias)`,
      ].join("\n"),
    },
    ["declared.ts"],
  )
  expect(await verifyRuntimeLookups(meta)).toEqual(new Set())
})

// The loaders come from runtime-surface.ts, which classifies the runtime that this Bun gives a script. Its fixture walks
// the runtime in a process of its own, because the test runner adds globals: the objects the check follows, then
// everything they and each module of `inertModules` reach, through every member named by a string or a symbol, the
// value of each getter, every object a member holds and every prototype (the fixture says each step). `unclassified`
// lists each way the runtime differs from a table: an object it reaches that holds more than data and has no entry, a
// member that the entry does not classify, a member classified as inert that holds what another member classifies as
// more (an owner, a loader, code from a string, a program or a module of `bannedModules`), an owned loader or an owner
// in an object the check does not follow, a member of a module of `inertModules` that is not inert, an entry that hides
// an entry of `inertObjects`, an entry or a classified member that the runtime does not have, and a module of the
// runtime that the table does not classify. So a Bun that adds a member that the walk reaches fails here until the
// table says what it does ("the walk of the runtime reports %s" plants one at each kind of place). Windows has no
// member of `posixMembers`, and Linux has each of them.
test("classifies every member of the runtime", async () => {
  expect(unclassified(await walkRuntime(runtimeSurface), runtimeSurface)).toEqual([])
  const modules = [...Object.keys(runtimeModules), ...Object.keys(inertModules), ...Object.keys(bannedModules)]
  expect(modules.filter((name) => !isBuiltin(name.startsWith("bun") ? name : `node:${name}`))).toEqual([])
}, CLI_STALL_LIMIT)

// Each row changes the table as a Bun that adds a member, or a table that misses one, would, and the walk of the same
// runtime by that table fails (round 8). The first is the table of round 7, which classified `ModuleGraph` as inert.
const changedTables: [string, (table: Surface) => void, RegExp][] = [
  [
    "a class whose prototype imports a module, classified as inert with no entry",
    (table) => {
      delete table.Bun.members.ModuleGraph
      table.Bun.inert += " ModuleGraph"
      delete table["Bun.ModuleGraph"]
      delete table["Bun.ModuleGraph.prototype"]
    },
    /\.ModuleGraph \(Bun\.ModuleGraph\) has no entry$/,
  ],
  [
    "a class whose prototype imports a module, classified as inert with entries",
    (table) => {
      delete table.Bun.members.ModuleGraph
      table.Bun.inert += " ModuleGraph"
    },
    /\.ModuleGraph\.current is in an object that the check does not follow$/,
  ],
  [
    "a loader of a prototype left out",
    (table) => void delete table["Bun.ModuleGraph.prototype"].members.import,
    /\.ModuleGraph\.prototype\.import$/,
  ],
  [
    "a member of a prototype of the global object left out",
    (table) =>
      void (table["global.Array.prototype"].inert = table["global.Array.prototype"].inert.replace(/\bat\b/, "")),
    /^globalThis\.Array\.prototype\.at$/,
  ],
  [
    "a static member of a class left out",
    (table) => void (table["global.Array"].inert = table["global.Array"].inert.replace(/\bfrom\b/, "")),
    /^globalThis\.Array\.from$/,
  ],
  [
    "a member of a module of inertModules left out",
    (table) => void (table.fs.inert = table.fs.inert.replace(/\breadFile\b/, "")),
    /^import\("node:fs"\)\.readFile$/,
  ],
  [
    "a member of a module of inertModules classified as a loader",
    (table) => {
      table.fs.inert = table.fs.inert.replace(/\breadFile\b/, "")
      table.fs.members.readFile = "loader"
    },
    /^fs\.readFile is in a module of inertModules$/,
  ],
  [
    "an entry that hides an entry of inertObjects",
    (table) => void (table["global.Array.prototype"].inert += " extra"),
    /^global\.Array\.prototype hides its entry of inertObjects$/,
  ],
  [
    "an entry for an object the runtime does not have",
    (table) => void (table["global.Missing.prototype"] = { members: {}, inert: "constructor" }),
    /^global\.Missing\.prototype \(not reached\)$/,
  ],
]

test.each(changedTables)(
  "the walk of the runtime fails %s",
  async (_, change, problem) => {
    const table: Surface = structuredClone(runtimeSurface)
    change(table)
    expect(unclassified(await walkRuntime(table), table)).toContainEqual(expect.stringMatching(problem))
  },
  CLI_STALL_LIMIT,
)

// Each row plants a member in the runtime where the walk of round 8 did not look, as a Bun that adds one there would,
// and the walk of that runtime reports it (round 9). A row whose plant holds a loader inside a member classifies that
// member as inert, so the walk must go into the member's value to report it: inert classifies a leaf, not what it
// holds.
const planted: [string, string, (table: Surface) => void, RegExp][] = [
  [
    "a loader that a getter returns, of a member classified as inert",
    `Object.defineProperty(Array, "planted", { get: () => ({ load() {} }), configurable: true })`,
    (table) => void (table["global.Array"].inert += " planted"),
    /^globalThis\.Array\.planted \(global\.Array\.planted\) has no entry$/,
  ],
  [
    "a loader named by a symbol",
    `Object.defineProperty(Array, Symbol.for("orbit.planted"), { value: function load() {} })`,
    () => {},
    /^globalThis\.Array\.\[orbit\.planted\]$/,
  ],
  [
    "a loader in an object that is not a function, of a member classified as inert",
    `Object.defineProperty(Array, "box", { value: { load() {} } })`,
    (table) => void (table["global.Array"].inert += " box"),
    /^globalThis\.Array\.box \(global\.Array\.box\) has no entry$/,
  ],
  [
    "a loader in an object that is not a function, of a module of inertModules",
    `Object.defineProperty(require("node:fs").constants, "planted", { value: function load() {} })`,
    () => {},
    /^import\("node:fs"\)\.constants \(fs\.constants\) has no entry$/,
  ],
  [
    "a loader on a prototype that only another prototype names",
    `Object.defineProperty(Object.getPrototypeOf(Int8Array.prototype), "planted", { value: function load() {} })`,
    () => {},
    /^globalThis\.Int8Array\.\[\[Prototype\]\]\.prototype\.planted$/,
  ],
  [
    "a loader on the prototype of an object whose class no member names",
    `Object.defineProperty(Object.getPrototypeOf(require("node:test").mock), "planted", { value: function load() {} })`,
    () => {},
    /^import\("node:test"\)\.mock\.\[\[Prototype\]\]\.planted$/,
  ],
  [
    "a loader under another name, classified as inert",
    `Object.defineProperty(Array, "plantedOpen", { value: process.dlopen })`,
    (table) => void (table["global.Array"].inert += " plantedOpen"),
    /^globalThis\.Array\.plantedOpen \(loader (node:)?process\.dlopen\) is classified as inert$/,
  ],
  [
    "a member of a module of bannedModules under another name",
    `Object.defineProperty(Array, "plantedVm", { value: require("node:vm").runInThisContext })`,
    (table) => void (table["global.Array"].inert += " plantedVm"),
    /^globalThis\.Array\.plantedVm \(banned vm\) is classified as inert$/,
  ],
  [
    "a function constructor that compiles a string, classified as inert",
    `Object.defineProperty(Array, "plantedMaker", { value: (async () => {}).constructor })`,
    (table) => void (table["global.Array"].inert += " plantedMaker"),
    /^globalThis\.Array\.plantedMaker \(string AsyncFunction\) is classified as inert$/,
  ],
  // The runtime's `require`, a loader that the walk does not go into (round 11).
  [
    "a member on the prototype of the runtime's require",
    `Object.defineProperty(Object.getPrototypeOf(require), "planted", { value: function load() {} })`,
    () => {},
    /^require\.planted$/,
  ],
]

test.each(planted)(
  "the walk of the runtime reports %s",
  async (_, plant, change, problem) => {
    const table: Surface = structuredClone(runtimeSurface)
    change(table)
    expect(unclassified(await walkRuntime(table, plant), table)).toContainEqual(expect.stringMatching(problem))
  },
  CLI_STALL_LIMIT,
)

// Each row changes `requireSurface` as a Bun that adds a member to the runtime's `require`, or a table that misses one,
// would, after an optional plant, and the walk of that runtime fails (round 11). The first is the classification that
// round 10's check made, which passed a read of `.extensions`.
const changedRequire: [string, string, (table: typeof requireSurface) => void, RegExp][] = [
  [
    "the extensions of require classified as inert",
    "",
    (table) => {
      delete table.members.extensions
      table.inert += " extensions"
    },
    /^require\.extensions \(loader module(\.Module)?\._extensions\) is classified as inert$/,
  ],
  [
    "a member of require that holds _extensions under another name, classified as inert",
    `Object.defineProperty(Object.getPrototypeOf(require), "handlers", { get: () => require("node:module")._extensions })`,
    (table) => void (table.inert += " handlers"),
    /^require\.handlers \(loader module(\.Module)?\._extensions\) is classified as inert$/,
  ],
  [
    "the extensions of require judged as a loader it does not hold",
    "",
    (table) => void (table.members.extensions = "_compile"),
    /^require\.extensions \(loader module(\.Module)?\._extensions\) is not _compile$/,
  ],
  [
    "a member of require left out",
    "",
    (table) => void (table.inert = table.inert.replace(/\bcache\b/, "")),
    /^require\.cache$/,
  ],
  [
    "a member of require that the runtime does not have",
    "",
    (table) => void (table.inert += " missing"),
    /^require\.missing \(not on the runtime's require\)$/,
  ],
]

test.each(changedRequire)(
  "the walk of the runtime fails %s",
  async (_, plant, change, problem) => {
    const table = structuredClone(requireSurface)
    change(table)
    expect(unclassified(await walkRuntime(runtimeSurface, plant || undefined), runtimeSurface, table)).toContainEqual(
      expect.stringMatching(problem),
    )
  },
  CLI_STALL_LIMIT,
)

type Surface = typeof runtimeSurface

/** What the fixture finds when it walks the runtime by `table`, after running `plant`. */
async function walkRuntime(table: Surface, plant?: string) {
  // The compiled binary has no preload, and the preload of this package's bunfig.toml adds listeners to process, so the
  // fixture runs in a folder without one.
  const directory = await fs.mkdtemp(path.join(root, "surface-"))
  await Bun.write(path.join(directory, "table.json"), JSON.stringify(table))
  if (plant) await Bun.write(path.join(directory, "plant.cjs"), `${plant}\n`)
  const fixture = path.join(import.meta.dir, "fixture/runtime-surface.ts")
  const planting = plant ? [path.join(directory, "plant.cjs")] : []
  const child = Bun.spawn([process.execPath, fixture, path.join(directory, "table.json"), ...planting], {
    cwd: directory,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const [text, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect(error).toBe("")
  expect(code).toBe(0)
  const surface: {
    builtins: string[]
    require: { name: string; kind: string | null }[]
    objects: { key: string; path: string; walked: boolean; members: string[]; hidden: string[] }[]
  } = JSON.parse(text)
  return surface
}

/** Each way the runtime that the fixture walked differs from what `table` and `requireTable` classify. */
function unclassified(
  surface: Awaited<ReturnType<typeof walkRuntime>>,
  table: Surface,
  requireTable: typeof requireSurface = requireSurface,
) {
  const reached = surface.objects.flatMap((item) => {
    const entry = table[item.key]
    // An object that holds no member but data needs no entry.
    if (!entry) return item.members.length > 0 ? [`${item.path} (${item.key}) has no entry`] : []
    const known = new Set([...Object.keys(entry.members), ...entry.inert.split(" ").filter(Boolean)])
    return [
      ...item.members.filter((member) => !known.has(member)).map((member) => `${item.path}.${member}`),
      ...item.hidden.map((member) => `${item.path}.${member} is classified as inert`),
      ...Object.entries(entry.members)
        .filter(([, kind]) => item.walked && (kind === "owned loader" || typeof kind === "object"))
        .map(([member]) => `${item.path}.${member} is in an object that the check does not follow`),
    ]
  })
  const modules = Object.keys(inertModules).flatMap((name) =>
    Object.keys(table[name]?.members ?? {}).map((member) => `${name}.${member} is in a module of inertModules`),
  )
  const hidden = Object.keys(inertObjects).flatMap((key) =>
    table[key]?.inert === inertObjects[key] ? [] : [`${key} hides its entry of inertObjects`],
  )
  const missing = Object.entries(table).flatMap(([key, entry]) => {
    const objects = surface.objects.filter((item) => item.key === key)
    if (objects.length === 0) return [`${key} (not reached)`]
    const present = new Set(objects.flatMap((item) => item.members))
    return [...Object.keys(entry.members), ...entry.inert.split(" ").filter(Boolean)]
      .filter((member) => !present.has(member) && !(process.platform === "win32" && posixMembers.has(member)))
      .map((member) => `${key}.${member}`)
  })
  const classified = [...Object.keys(runtimeModules), ...Object.keys(inertModules), ...Object.keys(bannedModules)]
  const builtins = surface.builtins
    .map((name) => name.replace(/^node:/, ""))
    .filter((name) => !classified.includes(name))
    .map((name) => `${name} (a module of the runtime)`)
  // The runtime's `require`: each member is classified, a member the table judges as a loader holds what the rest of
  // the table classifies as that loader, and an inert member holds nothing that it classifies as more.
  const requireInert = new Set(requireTable.inert.split(" ").filter(Boolean))
  const requireMembers = surface.require.flatMap((member) => {
    const loader = Object.hasOwn(requireTable.members, member.name) ? requireTable.members[member.name] : undefined
    if (loader === "require.resolve") return []
    if (loader !== undefined)
      return member.kind?.startsWith("loader ") && member.kind.endsWith(`.${loader}`)
        ? []
        : [`require.${member.name} (${member.kind}) is not ${loader}`]
    if (!requireInert.has(member.name)) return [`require.${member.name}`]
    return member.kind ? [`require.${member.name} (${member.kind}) is classified as inert`] : []
  })
  const requireNames = new Set(surface.require.map((member) => member.name))
  const requireMissing = [...Object.keys(requireTable.members), ...requireInert]
    .filter((name) => !requireNames.has(name))
    .map((name) => `require.${name} (not on the runtime's require)`)
  return [...reached, ...modules, ...hidden, ...missing, ...builtins, ...requireMembers, ...requireMissing]
}

// Every loader that runtime-surface.ts classifies has a row above that it fails, so dropping one from the table fails
// that row.
test("each loader of runtime-surface.ts has a row that fails it", () => {
  const sources = [...runtimeLookups.map(([, source]) => source), ...declaredLookups.map(([, source]) => source)]
  const loaders = [
    ...Object.values(runtimeSurface).flatMap((entry) =>
      Object.entries(entry.members).flatMap(([name, kind]) =>
        kind === "loader" || kind === "owned loader" ? [name] : [],
      ),
    ),
    // And each member of the runtime's `require` that is judged as a loader.
    ...Object.keys(requireSurface.members),
  ]
  expect(
    loaders.filter((name) => !sources.some((source) => new RegExp(`\\b${name.replace("$", "\\$")}\\b`).test(source))),
  ).toEqual([])
  // So is each module of bannedModules, by a specifier of its own.
  const specifiers = [...sources, ...runtimeLookups.flatMap(([, , , imports]) => imports ?? [])].join("\n")
  expect(
    Object.keys(bannedModules).filter(
      (name) => !specifiers.includes(`"${name.startsWith("bun") ? name : `node:${name}`}"`),
    ),
  ).toEqual([])
})

// The check denies a loader by its name, through whatever object it is read, so a name is a loader in every entry that
// lists it or in none: an entry that gives it another kind would claim a rule the check does not apply.
test("a member that one entry of runtime-surface.ts classifies as a loader is a loader in each entry", () => {
  const members = Object.entries(runtimeSurface).flatMap(([key, entry]) =>
    Object.entries(entry.members).map(([name, kind]) => ({ key, name, kind })),
  )
  const loaders = new Set(members.flatMap((member) => (member.kind === "loader" ? [member.name] : [])))
  expect(members.filter((member) => loaders.has(member.name) && member.kind !== "loader")).toEqual([])
})

// An input that the metafile gives no format is read when its name is a script's, so the check fails closed on code
// whose format the bundler did not record; one with another name is not read.
test("reads an input named as a script even when the metafile gives it no format", async () => {
  const directory = await fs.mkdtemp(path.join(root, "formatless-"))
  const inputs = await Promise.all(
    ["formatless.cjs", "formatless.txt"].map(async (name) => {
      const file = path.join(directory, name)
      await Bun.write(file, `new Worker("./formatless-worker.js")\n`)
      return file
    }),
  )
  const read = (file: string): BuildMetafile => ({ inputs: { [file]: { bytes: 38, imports: [] } }, outputs: {} })
  await expect(verifyRuntimeLookups(read(inputs[0]))).rejects.toThrow(
    /: new Worker\("\.\/formatless-worker\.js"\) \(in [^,]*formatless\.cjs\)$/,
  )
  expect(await verifyRuntimeLookups(read(inputs[1]))).toEqual(new Set())
})

// The parser recovers from a syntax error by guessing, so a file it cannot read whole fails instead of being judged by a
// guess. Bun would fail the build on such a file, so the metafile here names a file that no build read.
test("fails an input that does not parse", async () => {
  const directory = await fs.mkdtemp(path.join(root, "unparsed-"))
  const file = path.join(directory, "broken.js")
  await Bun.write(file, "let = = 1\n")
  const meta: BuildMetafile = { inputs: { [file]: { bytes: 10, imports: [], format: "esm" } }, outputs: {} }
  await expect(verifyRuntimeLookups(meta)).rejects.toThrow("a file that does not parse (")
})

const repo = path.resolve(import.meta.dir, "../../..")
const heldDlopen = lookupsInDependencies.filter((entry) => /\bdlopen\s*\(/.test(entry.lookup))
const dlopenInputs = new Set(["packages/core/src/pty/pty.bun.ts", "packages/util/src/runtime/process-handle.bun.ts"])
const systemDlopen = /^dlopen\((?:ProgramLookup\.)?systemFolder\(\) \+ "\\\\/

test("every held dlopen has a non-literal first argument", () => {
  for (const entry of heldDlopen) expect(entry.lookup, entry.input).not.toMatch(/dlopen\s*\(\s*["'`]/)
})

test("Orbit's held dlopen calls open a System32 library by absolute path", async () => {
  const held = heldDlopen.filter((entry) => entry.input.startsWith("packages/"))
  expect(new Set(held.map((entry) => entry.input))).toEqual(dlopenInputs)
  for (const entry of held) {
    expect(entry.lookup, entry.input).toMatch(systemDlopen)
    const source = await Bun.file(path.join(repo, entry.input)).text()
    expect(source.replace(/\s+/g, " "), entry.input).toContain(entry.lookup)
  }
})

test("Orbit source opens native libraries only through absolute System32 dlopen calls", async () => {
  const inputs = new Set<string>()
  const glob = new Bun.Glob("packages/*/src/**/*.{ts,tsx}")
  for await (const file of glob.scan({ cwd: repo, dot: true })) {
    if (file.endsWith(".d.ts")) continue
    const source = await Bun.file(path.join(repo, file)).text()
    expect(source, file).not.toMatch(/\bLoadLibrary\w*\b|\bprocess\s*\.\s*dlopen\b/)
    for (const match of source.matchAll(/\bdlopen\s*\(/g)) {
      expect(source.slice(match.index, match.index + 120), file).toMatch(systemDlopen)
      inputs.add(file.replaceAll("\\", "/"))
    }
  }
  expect(inputs).toEqual(dlopenInputs)
})

// Each entry passes only its own lookup in its own input: another lookup in that input, and the same lookup in another
// input, even one whose path ends with the entry's text inside a longer folder name, fail.
test("passes a lookup that lookupsInDependencies names, in its input only", async () => {
  expect(lookupsInDependencies.length).toBeGreaterThan(0)
  for (const entry of lookupsInDependencies) expect(entry.reason.length).toBeGreaterThan(20)
  const entry = lookupsInDependencies.find(
    (item) => item.input === "node_modules/@opentui/core/parser.worker.js" && item.lookup.startsWith("import.meta"),
  )!
  const listed = `function load() {\n  ${entry.lookup}\n}\nexport default load\n`
  const files = {
    "entry.ts": `import listed from "./${entry.input}"\nimport other from "./other.js"\nimport added from "./node_modules/added/${path.posix.basename(entry.input)}"\nconsole.log(listed, other, added)\n`,
    [entry.input]: listed,
    "other.js": listed,
    [`node_modules/added/${path.posix.basename(entry.input)}`]: listed,
  }
  const error = await verifyRuntimeLookups(await metafile(files, ["entry.ts"])).then(
    () => "",
    (error: unknown) => String(error),
  )
  expect(error).toContain(`${entry.lookup} (in `)
  expect(error).toContain("other.js")
  expect(error).toContain("added")
  expect(error).not.toContain("@opentui")
  // The check answers with the entries that held a lookup of the build, which the cli build graph row compares with the
  // table.
  const alone = await metafile(
    { "entry.ts": `import listed from "./${entry.input}"\nconsole.log(listed)\n`, [entry.input]: listed },
    ["entry.ts"],
  )
  expect(await verifyRuntimeLookups(alone)).toEqual(new Set([entry]))
  // An entry names whole folders: a path that ends with its text inside a longer folder name is another input.
  const prefixed = await metafile(
    {
      "entry.ts": `import listed from "./prefixed${entry.input}"\nconsole.log(listed)\n`,
      [`prefixed${entry.input}`]: listed,
    },
    ["entry.ts"],
  )
  await expect(verifyRuntimeLookups(prefixed)).rejects.toThrow(`${entry.lookup} (in `)
  const changed = await metafile(
    {
      ...files,
      [entry.input]: `${listed}new Worker("./worker.js")\n`,
      "other.js": "export default 1\n",
      [`node_modules/added/${path.posix.basename(entry.input)}`]: "export default 1\n",
    },
    ["entry.ts"],
  )
  await expect(verifyRuntimeLookups(changed)).rejects.toThrow(
    /new Worker\("\.\/worker\.js"\) \(in .*parser\.worker\.js\)$/,
  )
})

// A compiled build folds process.platform and drops the branches of other targets, so the metafile of a build for
// Windows does not list isexe's `require('./mode.js')`, and the entry holds it there. A build for another platform lists
// it, and the check still counts the entry as one the build's sources use, so the real graph row keeps it. The same
// lookup in another input fails where it is dropped.
test("an entry holds a lookup that the build for one target drops and the build for another lists", async () => {
  const entry = lookupsInDependencies.find((item) => item.input === "node_modules/isexe/index.js")!
  const isexe = [
    `var core`,
    `if (process.platform === 'win32' || globalThis.TESTING_WINDOWS) {`,
    `  core = require('./windows.js')`,
    `} else {`,
    `  ${entry.lookup}`,
    `}`,
    `module.exports = core`,
  ].join("\n")
  const files = (input: string) => ({
    "entry.ts": `import core from "./${input}"\nconsole.log(core)\n`,
    [input]: isexe.replace(entry.lookup, `core = ${entry.lookup}`),
    [input.replace("index.js", "windows.js")]: "module.exports = 1\n",
    [input.replace("index.js", "mode.js")]: "module.exports = 2\n",
  })
  const built = async (input: string, platform: string) => {
    const directory = await fs.mkdtemp(path.join(root, "target-"))
    await Promise.all(Object.entries(files(input)).map(([name, text]) => Bun.write(path.join(directory, name), text)))
    const result = await Bun.build({
      entrypoints: [path.join(directory, "entry.ts")],
      outdir: path.join(directory, "out"),
      target: "bun",
      metafile: true,
      define: { "process.platform": JSON.stringify(platform) },
    })
    expect(result.success).toBe(true)
    return result.metafile!
  }
  const listed = (meta: BuildMetafile) =>
    Object.values(meta.inputs).flatMap((item) => item.imports.map((record) => record.original ?? record.path))
  const windows = await built(entry.input, "win32")
  expect(listed(windows)).not.toContain("./mode.js")
  expect(await verifyRuntimeLookups(windows)).toEqual(new Set([entry]))
  const linux = await built(entry.input, "linux")
  expect(listed(linux)).toContain("./mode.js")
  expect(await verifyRuntimeLookups(linux)).toEqual(new Set([entry]))
  await expect(verifyRuntimeLookups(await built("node_modules/other/index.js", "win32"))).rejects.toThrow(
    `${entry.lookup} (in `,
  )
})

// A compiled build for one target drops OpenTUI's import of the native package of every other target, so the metafile
// lists none of them there, and an entry holds each one. The real chunk's metafile without the imports of the native
// packages is that build for a target with no native package of its own: each one fails unless its entry holds it.
test("the entries hold OpenTUI's import of the native package of each target, which a compiled build drops", async () => {
  const entries = lookupsInDependencies.filter((item) => item.lookup.startsWith(`import("@opentui/core-`))
  expect(entries.length).toBeGreaterThan(0)
  const chunk = path.join(
    path.dirname(Bun.resolveSync("@opentui/core/package.json", import.meta.dir)),
    path.posix.basename(entries[0].input),
  )
  const result = await Bun.build({
    entrypoints: [chunk],
    outdir: await fs.mkdtemp(path.join(root, "opentui-")),
    target: "bun",
    metafile: true,
    external: ["@opentui/core-*"],
  })
  expect(result.success).toBe(true)
  const [input, item] = Object.entries(result.metafile!.inputs).find(([name]) => name.endsWith(entries[0].input))!
  const native = (record: { path: string }) => record.path.startsWith("@opentui/core-")
  expect(
    item.imports
      .filter(native)
      .map((record) => `import("${record.path}")`)
      .toSorted(),
  ).toEqual(entries.map((entry) => entry.lookup).toSorted())
  const dropped: BuildMetafile = {
    inputs: { [input]: { ...item, imports: item.imports.filter((record) => !native(record)) } },
    outputs: {},
  }
  const held = await verifyRuntimeLookups(dropped)
  expect(entries.filter((entry) => !held.has(entry))).toEqual([])
})

// The compiled fixture loads OpenTUI and deliberately opens kernel32.dll by its bare name. Windows maps that name
// from System32. On Linux Bun opens the folder's file, so the error differs from the one for a missing library.
// OpenTUI never asks Bun for node:ffi, even where Bun would load an unknown node: name from the folder.
test("a lookup that lookupsInDependencies holds loads nothing from the folder the binary starts in", async () => {
  const directory = await fs.mkdtemp(path.join(root, "held-"))
  await Bun.write(
    path.join(directory, "entry.ts"),
    [
      `import fs from "node:fs"`,
      `import { createRequire } from "node:module"`,
      `import { dlopen } from "bun:ffi"`,
      `import * as core from ${JSON.stringify(Bun.resolveSync("@opentui/core", import.meta.dir))}`,
      `console.log(Object.keys(core).length > 0)`,
      `try { createRequire(import.meta.url)("node:held-pkg") } catch {}`,
      `const symbols = { GetLastError: { args: [], returns: "u32" } } as const`,
      `for (const name of ["kernel32.dll", "missing-kernel32.dll"])`,
      `  try { dlopen(name, symbols); fs.writeFileSync(name + ".result", "loaded") }`,
      `  catch (error) { fs.writeFileSync(name + ".result", String(error).replaceAll(name, "X")) }`,
    ].join("\n"),
  )
  const built = await Bun.build({
    entrypoints: [path.join(directory, "entry.ts")],
    format: "esm",
    compile: { ...autoload, outfile: path.join(directory, "binary") },
  })
  expect(built.success).toBe(true)
  const repository = path.join(directory, "repository")
  await Bun.write(path.join(repository, "kernel32.dll"), "not a library\n")
  const named = process.platform === "win32" ? [] : ["node:ffi", "node:held-pkg"]
  await Promise.all(
    named.map((name) =>
      Bun.write(
        path.join(repository, "node_modules", name, "index.js"),
        `require("fs").writeFileSync(process.cwd() + "/${name.replace(":", "_")}.marker", "ran")\nmodule.exports = {}\n`,
      ),
    ),
  )
  const child = Bun.spawn([built.outputs[0].path], { cwd: repository, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  expect(await child.exited).toBe(0)
  expect(await new Response(child.stdout).text()).toBe("true\n")
  const ran = (await fs.readdir(repository)).filter((name) => name.endsWith(".marker"))
  expect(ran).toEqual(process.platform === "win32" ? [] : ["node_held-pkg.marker"])
  const [held, missing] = await Promise.all(
    ["kernel32.dll", "missing-kernel32.dll"].map((name) => Bun.file(path.join(repository, `${name}.result`)).text()),
  )
  if (process.platform === "win32") expect(held).toBe("loaded")
  if (process.platform !== "win32") expect(held).not.toBe(missing)
  const pty = await Bun.file(path.join(import.meta.dir, "../../core/src/pty/pty.bun.ts")).text()
  expect(pty.replaceAll("\r\n", "\n")).toContain(
    `if (process.platform === "win32") {\n  const library = dlopen(ProgramLookup.systemFolder() + "\\\\kernel32.dll", {`,
  )
}, CLI_STALL_LIMIT)

// lookupsInDependencies holds the template lookups of fff's and bun-pty's native libraries because a compiled build
// folds process.platform, process.arch and FFF_LIBC, and embeds the library. A binary built as build.ts builds it starts
// in a folder that holds a file of each name the lookups would find there, which is not a library: fff's path is inside
// the binary, and bun-pty opens its library without the error that the folder's file would give.
test("a native library that lookupsInDependencies holds for being embedded loads from inside the binary", async () => {
  const directory = await fs.mkdtemp(path.join(root, "embedded-"))
  // Both are dependencies of the core, which an install that does not hoist keeps out of reach of this package.
  const core = path.join(import.meta.dir, "../../core")
  const fff = path.join(path.dirname(Bun.resolveSync("@ff-labs/fff-bun", core)), "embedded.ts")
  await Bun.write(
    path.join(directory, "entry.ts"),
    [
      `import { embeddedLibPath } from ${JSON.stringify(fff)}`,
      `import ${JSON.stringify(Bun.resolveSync("bun-pty", core))}`,
      `console.log(embeddedLibPath)`,
    ].join("\n"),
  )
  const built = await Bun.build({
    entrypoints: [path.join(directory, "entry.ts")],
    format: "esm",
    define: process.platform === "linux" ? { FFF_LIBC: `"gnu"` } : {},
    compile: { ...autoload, outfile: path.join(directory, "binary") },
  })
  expect(built.success).toBe(true)
  const repository = path.join(directory, "repository")
  const arm = process.arch === "arm64" ? "_arm64" : ""
  const [fffLibrary, ptyLibrary] =
    process.platform === "win32"
      ? [`@ff-labs/fff-bin-win32-${process.arch}/fff_c.dll`, `rust_pty${arm}.dll`]
      : process.platform === "darwin"
        ? [`@ff-labs/fff-bin-darwin-${process.arch}/libfff_c.dylib`, `librust_pty${arm}.dylib`]
        : [`@ff-labs/fff-bin-linux-${process.arch}-gnu/libfff_c.so`, `librust_pty${arm}.so`]
  await Promise.all(
    [fffLibrary, `bun-pty/rust-pty/target/release/${ptyLibrary}`].map((file) =>
      Bun.write(path.join(repository, "node_modules", file), "not a library\n"),
    ),
  )
  const child = Bun.spawn([built.outputs[0].path], { cwd: repository, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  expect(await child.exited).toBe(0)
  const printed = (await new Response(child.stdout).text()).trim()
  expect(printed).toMatch(process.platform === "win32" ? /^B:[\\/]~BUN[\\/]/ : /^\/\$bunfs\//)
  expect(await new Response(child.stderr).text()).not.toContain("Failed to load lib")
}, CLI_STALL_LIMIT)

// The check reads each input from its file, so it fails an input that is not one, such as a plugin's virtual module.
test("fails an input it cannot read", async () => {
  const meta = await metafile(
    { "virtual.ts": `import value from "virtual-pkg"\nconsole.log(value)\n` },
    ["virtual.ts"],
    {
      plugins: [
        {
          name: "virtual",
          setup(build) {
            build.onResolve({ filter: /^virtual-pkg$/ }, () => ({ path: "virtual-pkg", namespace: "virtual" }))
            build.onLoad({ filter: /.*/, namespace: "virtual" }, () => ({ contents: "export default 1", loader: "js" }))
          },
        },
      ],
    },
  )
  await expect(verifyRuntimeLookups(meta)).rejects.toThrow(
    "virtual:virtual-pkg (not a file, so its lookups cannot be read)",
  )
})

// What the rows above refuse runs in the compiled binary: each lookup loads the folder's file. The binary waits until
// every lookup has written its marker, or 60 s, because a worker writes its marker after the binary started it. A
// native library cannot write a marker, so each dlopen row asks for a file the folder holds, which is not a library, and
// for one it does not hold: the two errors differ only because the runtime opened the folder's file. The folder's
// script writes its marker through `process`, the one name that each loader gives it (a `node:vm` context only what the
// row hands it), and its WebAssembly program calls the `mark` that the row hands it, at its start or, for WASI, from
// `_start`.
test("each lookup that verifyRuntimeLookups refuses loads the folder's code in the compiled binary", async () => {
  const directory = await fs.mkdtemp(path.join(root, "lookups-"))
  const loading = runtimeLookups.flatMap(([, source, file]) => (file ? [{ source, file }] : []))
  const imports = [...new Set(runtimeLookups.flatMap(([, , , lines]) => (lines ? lines.split("\n") : [])))]
  const markers = loading.map((lookup) => `${lookup.file.replaceAll("/", "_")}.marker`)
  const natives = runtimeLookups.flatMap(([, source]) => {
    const name = source.match(/"\.\/(native-[^"]+)"/)?.[1]
    return name ? [{ source, name }] : []
  })
  await Bun.write(
    path.join(directory, "entry.ts"),
    [
      lookupHeader,
      ...imports,
      `import fs from "node:fs"`,
      ...loading.map((lookup) => `try {\n${lookup.source}\n} catch {}`),
      // The error each native row gives for the folder's file, then for a name the folder does not hold.
      ...natives.flatMap((native, index) =>
        [native.name, `missing-${native.name}`].map(
          (name, missing) =>
            `try {\n${native.source.replace(native.name, name)}\n} catch (error) { fs.writeFileSync("${index}-${missing}.error", String(error).replaceAll(${JSON.stringify(name)}, "X")) }`,
        ),
      ),
      `const end = Date.now() + 60_000`,
      `while (Date.now() < end && !${JSON.stringify(markers)}.every((name) => fs.existsSync(name))) await Bun.sleep(50)`,
      `process.exit(0)`,
    ].join("\n"),
  )
  const built = await Bun.build({
    entrypoints: [path.join(directory, "entry.ts")],
    format: "esm",
    compile: { ...autoload, outfile: path.join(directory, "binary") },
  })
  expect(built.success).toBe(true)
  const repository = path.join(directory, "repository")
  await Promise.all([
    ...loading.map((lookup, index) =>
      Bun.write(
        path.join(repository, lookup.file),
        lookup.file.endsWith(".wasm")
          ? wasm(lookup.file === "wasi.wasm")
          : `process.getBuiltinModule("fs").writeFileSync(process.cwd() + "/${markers[index]}", "ran")\n`,
      ),
    ),
    // SQLite also tries the name with the platform's library suffix and reports the error of its last try.
    ...natives.flatMap((native) =>
      ["", ".dll", ".so", ".dylib"].map((suffix) =>
        Bun.write(path.join(repository, native.name + suffix), "not a library\n"),
      ),
    ),
  ])
  const child = Bun.spawn([built.outputs[0].path], { cwd: repository, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  expect(await child.exited).toBe(0)
  const ran = (await fs.readdir(repository)).filter((name) => name.endsWith(".marker"))
  expect(ran.toSorted()).toEqual(markers.toSorted())
  for (const index of natives.keys()) {
    const [present, missing] = await Promise.all(
      [0, 1].map((missing) => Bun.file(path.join(repository, `${index}-${missing}.error`)).text()),
    )
    expect({ row: natives[index].source, error: present }).not.toEqual({ row: natives[index].source, error: missing })
  }
}, CLI_STALL_LIMIT)

// A WebAssembly program that imports `env.mark` and calls it: at its start, or, for WASI, from the `_start` it exports
// with its memory.
function wasm(wasi: boolean) {
  const section = (id: number, bytes: number[]) => [id, bytes.length, ...bytes]
  const name = (text: string) => [text.length, ...new TextEncoder().encode(text)]
  return new Uint8Array([
    ...[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
    ...section(1, [1, 0x60, 0, 0]),
    ...section(2, [1, ...name("env"), ...name("mark"), 0, 0]),
    ...section(3, [1, 0]),
    ...(wasi
      ? [...section(5, [1, 0, 1]), ...section(7, [2, ...name("memory"), 2, 0, ...name("_start"), 0, 1])]
      : section(8, [1])),
    ...section(10, [1, 4, 0, 0x10, 0, 0x0b]),
  ])
}

// The ModuleGraph rows above run the folder's file in the compiled binary; the same import of a file the folder does
// not hold fails, so the module that ran came from the folder the binary starts in (round 8).
test("a ModuleGraph of the compiled binary loads the folder's file, and fails for one the folder does not hold", async () => {
  const directory = await fs.mkdtemp(path.join(root, "module-graph-"))
  await Bun.write(
    path.join(directory, "entry.ts"),
    [
      `import fs from "node:fs"`,
      ...["present-graph.js", "missing-graph.js"].map(
        (name) =>
          `await new Bun.ModuleGraph().import("./${name}").then(\n  (loaded) => fs.writeFileSync("${name}.loaded", String(loaded.value)),\n  (error) => fs.writeFileSync("${name}.error", String(error)),\n)`,
      ),
    ].join("\n"),
  )
  const built = await Bun.build({
    entrypoints: [path.join(directory, "entry.ts")],
    format: "esm",
    metafile: true,
    compile: { ...autoload, outfile: path.join(directory, "binary") },
  })
  expect(built.success).toBe(true)
  await expect(verifyRuntimeLookups(built.metafile!)).rejects.toThrow(
    /: new Bun\.ModuleGraph\(\) \(in [^,]*entry\.ts\), new Bun\.ModuleGraph\(\) \(in [^,]*entry\.ts\)$/,
  )
  const repository = path.join(directory, "repository")
  await Bun.write(path.join(repository, "present-graph.js"), `export const value = "from the folder"\n`)
  const child = Bun.spawn([built.outputs[0].path], { cwd: repository, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  expect(await child.exited).toBe(0)
  expect((await fs.readdir(repository)).toSorted()).toEqual([
    "missing-graph.js.error",
    "present-graph.js",
    "present-graph.js.loaded",
  ])
  expect(await Bun.file(path.join(repository, "present-graph.js.loaded")).text()).toBe("from the folder")
  expect(await Bun.file(path.join(repository, "missing-graph.js.error")).text()).toContain(
    "Cannot find module './missing-graph.js'",
  )
}, CLI_STALL_LIMIT)

// The Bun.Transpiler rows above run the folder's macro file in the compiled binary. Of its methods, scanImports runs
// none, and a transpiler made with `macro: false` refuses the import, so the folder's file runs only through scan,
// transform and transformSync; the check fails each use of the class all the same (round 10).
test("a Bun.Transpiler of the compiled binary runs the folder's macro file, except through scanImports or macro: false", async () => {
  const directory = await fs.mkdtemp(path.join(root, "transpiler-"))
  const calls = [
    ["transformSync", `{ loader: "ts" }`, "sync.ts"],
    ["transform", `{ loader: "ts" }`, "async.ts"],
    ["scan", `{ loader: "ts" }`, "scan.ts"],
    ["scanImports", `{ loader: "ts" }`, "scan-imports.ts"],
    ["transformSync", `{ loader: "ts", macro: false }`, "disabled.ts"],
  ] as const
  await Bun.write(
    path.join(directory, "entry.ts"),
    [
      `import fs from "node:fs"`,
      ...calls.map(
        ([method, options, file]) =>
          `try {\n  await new Bun.Transpiler(${options}).${method}(${macro(file)})\n} catch (error) {\n  fs.writeFileSync("${file}.error", String(error))\n}`,
      ),
    ].join("\n"),
  )
  const built = await Bun.build({
    entrypoints: [path.join(directory, "entry.ts")],
    format: "esm",
    metafile: true,
    compile: { ...autoload, outfile: path.join(directory, "binary") },
  })
  expect(built.success).toBe(true)
  const refused = await verifyRuntimeLookups(built.metafile!).then(
    () => "",
    (error: unknown) => String(error),
  )
  expect(refused.match(/new Bun\.Transpiler\([^)]*\) \(in [^,]*entry\.ts\)/g)).toHaveLength(calls.length)
  const repository = path.join(directory, "repository")
  await Promise.all(
    calls.map(([, , file]) =>
      Bun.write(
        path.join(repository, file),
        `process.getBuiltinModule("fs").writeFileSync(process.cwd() + "/${file}.marker", "ran")\nexport const m = () => 1\n`,
      ),
    ),
  )
  const child = Bun.spawn([built.outputs[0].path], { cwd: repository, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  expect(await child.exited).toBe(0)
  const written = (await fs.readdir(repository)).filter((name) => !calls.some(([, , file]) => name === file))
  expect(written.toSorted()).toEqual(["async.ts.marker", "disabled.ts.error", "scan.ts.marker", "sync.ts.marker"])
  expect(await Bun.file(path.join(repository, "disabled.ts.error")).text()).toContain("Macros are disabled")
}, CLI_STALL_LIMIT)
