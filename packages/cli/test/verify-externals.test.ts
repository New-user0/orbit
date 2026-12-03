import { afterAll, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { BunPlugin, PluginBuilder } from "bun"
import { autoload } from "../script/autoload"
import { buildExternal, buildPlugins, refuseExternals } from "../script/build-plugins"
import { leftToRuntime, verifyExternals, verifyRuntimeLookups } from "../script/verify-artifact"
import { removeTree } from "../../core/test/fixture/remove-tree"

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
// external. A static import of a `//` or URL specifier builds without being resolved. The metafile also marks as
// external a static import that it dropped (a TypeScript import used only as a type, or a re-export nothing uses),
// which leaves nothing to the runtime. The metafile does not list `import.meta.require` or `new Worker` at all, so the
// last rows check the sources for them.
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
}, 120_000)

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
  // asked for both ways: Bun carries them too, so their packages in the folder never run.
  const lookups = [
    ...carried.map((name) => ["import", name, `${name}/index.js`]),
    ["import", "node-fetch/lib/index.js", "node-fetch/lib/index.js"],
    ["import", "some-missing-pkg", "some-missing-pkg/index.js"],
    ["require", "required-pkg", "required-pkg/index.js"],
    ...["ws", "undici"].flatMap((name) => [
      ["import", name, `${name}/index.js`],
      ["require", name, `${name}/index.js`],
    ]),
  ]
  const directory = await fs.mkdtemp(path.join(root, "compiled-"))
  await Bun.write(
    path.join(directory, "entry.ts"),
    lookups
      .map(([kind, name]) =>
        kind === "import"
          ? `await import(${JSON.stringify(name)}).catch(() => undefined)`
          : `try { require(${JSON.stringify(name)}) } catch {}`,
      )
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
}, 180_000)

// The bundler does not follow a lookup through `import.meta.require`, or a `new Worker` of a literal name, and the
// metafile does not list either, so verifyExternals cannot see them: verifyRuntimeLookups reads the source of each
// input instead. Each row is one spelling, with the file of the folder that it asks for.
const runtimeLookups = [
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
  ["a call of import.meta.require of a file", `import.meta.require("./meta-file.js")`, "meta-file.js"],
  [
    "a call of import.meta.require whose name starts with a module of the runtime",
    `import.meta.require("fs" + "-extra")`,
    "node_modules/fs-extra/index.js",
  ],
  ["a Worker of a package", `new Worker("worker-pkg")`, "node_modules/worker-pkg/index.js"],
  ["a Worker of a file", `new Worker("./worker-file.js")`, "worker-file.js"],
  ["a Worker of a template literal", "new Worker(`./worker-template.js`)", "worker-template.js"],
  ["a worker_threads Worker of a file", `new threads.Worker("./threads-file.js")`, "threads-file.js"],
] as const

test.each(runtimeLookups)("fails %s", async (_, source) => {
  const meta = await metafile(
    { "lookup.ts": `import threads from "node:worker_threads"\nconsole.log(threads)\n${source}\n` },
    ["lookup.ts"],
  )
  expect(() => verifyExternals(meta)).not.toThrow()
  await expect(verifyRuntimeLookups(meta)).rejects.toThrow(
    /Build leaves lookups to the runtime, .* \(in .*lookup\.ts\)/,
  )
})

// The controls: a call of import.meta.require with the name of a module of the runtime, a Worker whose name is computed,
// the other properties of import.meta, and the words in a string.
test("passes import.meta.require of a module of the runtime, a computed Worker and the rest of import.meta", async () => {
  const meta = await metafile(
    {
      "clean.ts": [
        `const fs = import.meta.require("node:fs")`,
        `const path = import.meta.require('path')`,
        `const workerPath = import.meta.dir + "/w.js"`,
        `const { url, dir } = import.meta`,
        `if (process.env.NEVER) console.log(new Worker(workerPath), new Worker(new URL("./w.js", import.meta.url)))`,
        `console.log(fs, path, url, dir, import.meta.url, "'import.meta' must not contain escaped characters")`,
      ].join("\n"),
    },
    ["clean.ts"],
  )
  await expect(verifyRuntimeLookups(meta)).resolves.toBeUndefined()
})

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
// every lookup has written its marker, or 60 s, because a worker writes its marker after the binary started it.
test("each lookup that verifyRuntimeLookups refuses loads the folder's code in the compiled binary", async () => {
  const directory = await fs.mkdtemp(path.join(root, "lookups-"))
  const markers = runtimeLookups.map(([, , file]) => `${file.replaceAll("/", "_")}.marker`)
  await Bun.write(
    path.join(directory, "entry.ts"),
    [
      `import threads from "node:worker_threads"`,
      `import fs from "node:fs"`,
      ...runtimeLookups.map(([, source]) => `try {\n${source}\n} catch {}`),
      `const end = Date.now() + 60_000`,
      `while (Date.now() < end && !${JSON.stringify(markers)}.every((name) => fs.existsSync(name))) await Bun.sleep(50)`,
      `console.log(threads)`,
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
  await Promise.all(
    runtimeLookups.map(([, , file], index) =>
      Bun.write(
        path.join(repository, file),
        `require("fs").writeFileSync(process.cwd() + "/${markers[index]}", "ran")\nmodule.exports = {}\n`,
      ),
    ),
  )
  const child = Bun.spawn([built.outputs[0].path], { cwd: repository, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  expect(await child.exited).toBe(0)
  const ran = (await fs.readdir(repository)).filter((name) => name.endsWith(".marker"))
  expect(ran.toSorted()).toEqual(markers.toSorted())
}, 180_000)
