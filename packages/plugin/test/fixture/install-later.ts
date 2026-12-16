import { mkdir } from "node:fs/promises"
import path from "node:path"

const installed = 'export default "installed"'
const decoy = 'export default "decoy"'
const dynamic = (name: string) => `const id = await import("${name}").then(m => m.default, () => "fallback")`
const required = (expression: string) =>
  `const id = (() => { try { return ${expression} } catch { return "fallback" } })()`
const manifest = (fields: Record<string, unknown>) => JSON.stringify({ type: "module", ...fields })
const step = (writes: Record<string, string>, expected = "installed") => ({ writes, expected })
const whole = (fields: Record<string, unknown>, files: Record<string, string>, expected?: string) => [
  step({ "package.json": manifest(fields), "index.js": decoy, ...files }, expected),
]
const requireOnly = { exports: { require: "./r.cjs" } }
const importOnly = { exports: { import: "./m.js" } }
const cjs = { "r.cjs": 'module.exports = "installed"' }
const esm = { "m.js": installed }
const main = { main: "main.js" }
const entry = { "main.js": installed }
const layouts = [
  { name: "A1 require-only", source: required('require("opt")'), steps: whole(requireOnly, cjs) },
  { name: "A2 import of require-only", steps: whole(requireOnly, cjs, "fallback") },
  {
    name: "A3 node condition",
    steps: whole({ exports: { ".": { node: "./n.js", browser: "./b.js" } } }, { "n.js": installed, "b.js": decoy }),
  },
  { name: "A4 import-only", steps: whole(importOnly, esm) },
  {
    name: "A5 require of import-only",
    source: required('require("opt").default'),
    steps: whole(importOnly, esm, "fallback"),
  },
  { name: "A6 main in lib", steps: whole({ main: "lib/main.js" }, { "lib/main.js": installed }) },
  {
    name: "A7 pattern",
    source: dynamic("opt/sub"),
    steps: whole({ exports: { "./*": "./lib/*.js" } }, { "lib/sub.js": installed, "sub.js": decoy }),
  },
  {
    name: "A8 array",
    steps: whole({ exports: { ".": [{ browser: "./web.js" }, "./a.js"] } }, { "web.js": decoy, "a.js": installed }),
  },
  { name: "A9 scoped", source: dynamic("@s/opt"), scoped: true, steps: whole(main, entry) },
  {
    name: "A10 index",
    source: required('require(require.resolve("opt")).default'),
    steps: whole({}, { "index.js": installed, "main.js": decoy }),
  },
  {
    name: "A11 require.resolve of require-only",
    source: required('require(require.resolve("opt"))'),
    steps: whole(requireOnly, cjs),
  },
  { name: "B1 whole package", steps: whole(main, entry) },
  {
    name: "B2 manifest first",
    steps: [step({ "package.json": manifest(main) }, "fallback"), step({ ...entry, "index.js": decoy })],
  },
  {
    name: "B3 existing lib",
    steps: [
      step({ "package.json": manifest({ main: "lib/main.js" }), "lib/util.js": decoy }, "fallback"),
      step({ "lib/main.js": installed }),
    ],
  },
  {
    name: "B4 existing dist/a/b",
    steps: [
      step({ "package.json": manifest({ main: "dist/a/b/main.js" }), "dist/a/b/": "" }, "fallback"),
      step({ "dist/a/b/main.js": installed, "dist/a/b/index.js": decoy }),
    ],
  },
  { name: "B5 new nested node_modules", nested: true, steps: whole(main, entry) },
  { name: "B6 new node_modules", empty: true, steps: whole(main, entry) },
]

export const installLater = layouts.flatMap((row) =>
  ["own", "package"].map((kind) => {
    const folder = kind === "package" ? "node_modules/lib" : row.nested ? "src" : ""
    const source = `${row.source ?? dynamic("opt")}
export default { id, async setup() {} }`
    const target = path.join(row.nested || row.empty ? folder : "", "node_modules", row.scoped ? "@s/opt" : "opt")
    return {
      name: `install later ${row.name} from ${kind}`,
      setup: (root: string) => plugin(root, kind, folder, source, row.empty),
      steps: row.steps.map((step) => ({
        expected: step.expected,
        async write(root: string) {
          for (const [file, text] of Object.entries(step.writes)) {
            const at = path.join(root, target, file)
            if (file.endsWith("/")) {
              await mkdir(at, { recursive: true })
              continue
            }
            await Bun.write(at, text)
          }
        },
      })),
    }
  }),
)

async function plugin(root: string, kind: string, folder: string, source: string, empty = false) {
  await Bun.write(path.join(root, "package.json"), manifest({}))
  if (!empty) await Bun.write(path.join(root, "node_modules/other/index.js"), "export {}")
  if (kind === "package") await Bun.write(path.join(root, folder, "package.json"), manifest({ main: "index.js" }))
  if (folder) await Bun.write(path.join(root, folder, "index.js"), source)
  const file = path.join(root, "index.ts")
  const from = kind === "package" ? "lib" : "./src/index.js"
  await Bun.write(file, folder ? `export { default } from "${from}"` : source)
  return file
}

const exits = [
  { name: "X1 entry" },
  { name: "X2 whole package", whole: true },
  { name: "X3 existing lib", subfolder: true, util: true },
  { name: "X4 new lib", subfolder: true },
  { name: "X5 static entry", static: true },
  { name: "X6 static whole package", static: true, whole: true },
]

export const installOnExit = exits.flatMap((row) =>
  ["own", "package"].map((kind) => ({
    name: `${row.name} from ${kind} on child exit`,
    first: row.static ? "Cannot find" : "fallback",
    expected: "installed",
    async setup(root: string) {
      const source = `${row.static ? 'import id from "opt"' : dynamic("opt")}
export default { id, async setup() {} }`
      const entry = await plugin(root, kind, kind === "package" ? "node_modules/lib" : "", source)
      return { entry, ...(await finishOnExit(root, row)) }
    },
  })),
)

export async function finishOnExit(root: string, row: { subfolder?: boolean; whole?: boolean; util?: boolean } = {}) {
  const folder = path.join(root, "node_modules/opt")
  const main = row.subfolder ? "lib/main.js" : "main.js"
  const file = path.join(folder, main)
  const pkg = path.join(folder, "package.json")
  if (!row.whole) await Bun.write(pkg, manifest({ main }))
  if (row.util) await Bun.write(path.join(folder, "lib/util.js"), decoy)
  const preload = path.join(root, "finish.ts")
  await Bun.write(
    preload,
    `import { existsSync, mkdirSync, writeFileSync } from "node:fs"
     process.on("exit", () => {
       if (existsSync(${JSON.stringify(file)})) return
       mkdirSync(${JSON.stringify(path.dirname(file))}, { recursive: true })
       ${row.whole ? `writeFileSync(${JSON.stringify(pkg)}, ${JSON.stringify(manifest({ main }))})` : ""}
       writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(installed)})
     })`,
  )
  return { file, preload: `--preload=${preload.replaceAll("\\", "/")}` }
}

export async function withPreload(preload: string, run: () => Promise<void>) {
  const previous = process.env.BUN_OPTIONS
  process.env.BUN_OPTIONS = preload
  try {
    await run()
  } finally {
    if (previous === undefined) delete process.env.BUN_OPTIONS
    if (previous !== undefined) process.env.BUN_OPTIONS = previous
  }
}
