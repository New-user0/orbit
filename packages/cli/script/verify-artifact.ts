import { stat } from "node:fs/promises"
import { isBuiltin } from "node:module"
import path from "node:path"
import type { BuildMetafile, ImportKind } from "bun"
import { collectFiles } from "./files"

const forbidden = [
  "@napi-rs/canvas",
  "@fontsource/commit-mono",
  "@fontsource/noto-sans",
  "SimulationPng",
  "frontend/png",
  "Failed to register screenshot font",
  "commit-mono-latin-400-normal",
  "noto-sans-symbols-symbols-400-normal",
  "noto-sans-math-math-400-normal",
  "CommitMono-400-Regular.otf",
  "NotoSansSymbols.ttf",
  "src/frontend/png.ts",
  "skia.darwin-",
  "skia.linux-",
  "skia.win32-",
]
// A `#name` import maps through the `imports` field of the package.json nearest the file that asks, and the binary
// starts in a folder that can be an untrusted repository. The bundler resolves every one of them at build time, so
// none may reach the output (see autoload.ts). Bun writes an import as `import("#x")`, `import"#x"` or `from"#x"`, and
// a require as `__require("#x")` or, minified, a call through a variable bound to `import.meta.require`.
const nameLiteral = "\\s*[\"'`]#[^\"'`\\s]{1,200}[\"'`]"
const importForm = new RegExp(`\\bimport\\s*\\(?${nameLiteral}|\\bfrom${nameLiteral}`)
// The lookbehind keeps a long run of name characters from being tried at every position.
const requireAlias = /(?<![\w$])([\w$]+)\s*=\s*import\.meta\.require\b/g
const overlap = Math.max(256, ...forbidden.map((value) => value.length)) - 1

/**
 * The first import of a `#name` in `text`, or undefined. `aliases` holds the names bound to `import.meta.require`; the
 * scan of a large file passes the same set for every chunk, because the binding comes before its uses.
 */
export function findHashImport(text: string, aliases = new Set<string>()) {
  for (const match of text.matchAll(requireAlias)) aliases.add(match[1])
  const names = ["__require", "require", ...aliases].map((name) => name.replace(/\$/g, "\\$"))
  const call = new RegExp(`(?<![\\w$.])(?:${names.join("|")})(?:\\.resolve)?\\s*\\(${nameLiteral}`)
  return importForm.exec(text)?.[0] ?? call.exec(text)?.[0]
}

export async function verifyArtifact(target: string) {
  const files = await artifactFiles(target)
  if (files.length === 0) throw new Error(`Artifact contains no published files: ${target}`)
  for (const file of files) await scan(file)
}

/**
 * The imports that the CLI build may leave to the runtime of the compiled binary. A caught `import()` of a name the
 * binary does not hold loads it from the folder the binary starts in. A guarded `require` of one loads nothing there on
 * Bun 1.4.5, and the build refuses it all the same, so that a change in Bun cannot open that lookup (both pinned in
 * verify-externals.test.ts). Each entry names the exact specifier and the import kinds its reason covers, and
 * says why that lookup loads no code from the folder. Another subpath or another kind of the same package fails the
 * build until an entry of its own gives its reason. `bufferutil` (asked for by the npm `ws`) and `supports-color` (asked
 * for by `debug`) are left out on purpose: a build that leaves either one to the runtime fails until
 * runtime-requires.ts replaces the lookup.
 */
export const leftToRuntime: readonly { path: string; kinds: readonly ImportKind[]; reason: string }[] = [
  {
    path: "node-gyp/bin/node-gyp.js",
    kinds: ["require-resolve"],
    reason:
      "npm only asks for the path of node-gyp's script with require.resolve and does not load it, and Orbit installs with scripts off",
  },
  {
    path: "node-fetch",
    kinds: ["dynamic-import"],
    reason:
      "gaxios imports it with a caught import(), and Bun carries the bare node-fetch itself, so a package of that name in the folder never runs",
  },
]

/**
 * Fails when the bundler left a name to the runtime that is not another output of the build, a module of the runtime
 * (`ws` among them) or an entry of `leftToRuntime`, matched by its exact path and kind. Bun leaves a name it cannot
 * bundle to the runtime through a guarded `require`, a caught `import()`, the build's `external` option or a plugin,
 * and records each in the metafile as an import with `external: true`. The metafile marks a static import that the
 * bundler dropped (one used only as a type, or never used) the same way. Bun fails the build on a static import of a
 * bare name or a `./` or `../` path that it cannot resolve, except a name that it carries as a module of its own that
 * `isBuiltin` does not know (`node-fetch`, `utf-8-validate`, `isomorphic-fetch`, `@vercel/fetch`, `abort-controller`),
 * which it leaves external and never looks up in the folder (pinned in verify-externals.test.ts). So such a static
 * import fails here only when it matches `external`, read as Bun reads it. Bun leaves a static import of a specifier that starts with `//` or a URL scheme
 * (`http:`, `https:`) to the runtime without failing, and the compiled binary loads it from the folder it starts in or
 * over a network share, so every other static import fails, unless it names a module of the runtime (`node:`, `bun:`).
 * A static import that a plugin makes external looks the same as a dropped one, so `refuseExternals` in
 * build-plugins.ts fails the build where a plugin does it. A relative file that is not there fails like a bare name.
 * The metafile lists no lookup through `import.meta`, `createRequire`, `Worker` or `dlopen`: `verifyRuntimeLookups` in
 * runtime-lookups.ts checks those.
 */
export function verifyExternals(metafile: BuildMetafile, external: string[] = []) {
  const stray = Object.entries(metafile.inputs).flatMap(([input, item]) =>
    item.imports
      .filter((record) => record.external && leftToRuntimeByBuild(record, external))
      .map((record) => `${record.kind} ${record.path} (from ${input})`),
  )
  if (stray.length > 0)
    throw new Error(
      `Build leaves names to the runtime, which may look them up in the folder the binary starts in: ${stray.join(", ")}`,
    )
}

function leftToRuntimeByBuild(record: BuildMetafile["inputs"][string]["imports"][number], external: string[]) {
  if (leftToRuntime.some((entry) => entry.path === record.path && entry.kinds.includes(record.kind))) return false
  if (isBuiltin(record.path)) return false
  if (record.kind === "import-statement")
    return !resolvedOrRefused.test(record.path) || external.some((name) => externalCovers(name, record.path))
  // An import of another output of a split build names the input that output was built from.
  return record.entryPoint === undefined
}

// The specifiers of a static import that Bun resolves at build time, carries itself or fails the build on: a `./` or
// `../` path, and a bare name (`pkg`, `@scope`, `@scope/pkg`) with or without a subpath. Any other one, such as
// `//host/share/x.js` or `http://host/x.js`, can be left to the runtime even when nothing names it in `external`.
const resolvedOrRefused = /^(?:\.\.?\/|@?[\w~-][\w.~-]*(?:\/[^:\\]*)?$)/

/**
 * Whether the entry `name` of Bun's `external` option covers the specifier `path`. A name without `*` covers the package
 * and every subpath of it. A name with one `*` covers each specifier that starts with the text before the `*` and ends
 * with the text after it, the two not overlapping, and nothing else. Bun fails a build whose `external` holds a name
 * with more than one `*`.
 */
function externalCovers(name: string, path: string) {
  const star = name.indexOf("*")
  if (star === -1) return path === name || path.startsWith(`${name}/`)
  return path.length >= name.length - 1 && path.startsWith(name.slice(0, star)) && path.endsWith(name.slice(star + 1))
}

export function verifySimulationGraph(inputs: Iterable<string>) {
  const modules = Array.from(inputs, (input) => input.replaceAll("\\", "/"))
  const required = [
    "/packages/simulation/src/frontend/simulation.ts",
    "/packages/simulation/src/frontend/server.ts",
    "/packages/simulation/src/control-server.ts",
  ]
  const missing = required.filter((input) => !modules.some((module) => module.endsWith(input)))
  if (missing.length > 0) throw new Error(`Build graph is missing simulation bridge inputs: ${missing.join(", ")}`)
  const leaked = modules.find((module) => module.includes("/packages/simulation/src/frontend/png."))
  if (leaked) throw new Error(`Build graph contains Drive-only rendering input: ${leaked}`)
}

async function artifactFiles(target: string): Promise<string[]> {
  if ((await stat(target)).isFile()) return [target]
  return (await collectFiles(target)).map((file) => path.join(target, file))
}

async function scan(file: string) {
  let trailing = ""
  const aliases = new Set<string>()
  const reader = Bun.file(file).stream().getReader()
  while (true) {
    const chunk = await reader.read()
    if (chunk.done) return
    const text = trailing + Buffer.from(chunk.value).toString("latin1")
    const leaked = forbidden.find((marker) => text.includes(marker))
    if (leaked) throw new Error(`Artifact file ${file} contains forbidden simulation payload: ${leaked}`)
    const hash = findHashImport(text, aliases)
    if (hash)
      throw new Error(`Artifact file ${file} imports a name that the runtime would resolve from the folder: ${hash}`)
    trailing = text.slice(-overlap)
  }
}

if (import.meta.main) {
  const target = process.argv[2]
  if (!target) throw new Error("Usage: bun run script/verify-artifact.ts <file-or-directory>")
  await verifyArtifact(target)
}
