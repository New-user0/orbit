#!/usr/bin/env bun

import { $ } from "bun"
import { existsSync } from "node:fs"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

type Dependencies = Record<string, string>
type Metadata = {
  dependencies?: Dependencies
  optionalDependencies?: Dependencies
  peerDependencies?: Dependencies
  optionalPeers?: string[]
  bin?: Record<string, string>
  os?: string | string[]
  cpu?: string | string[]
}
type Locked = Omit<Metadata, "optionalPeers"> & {
  version: string
  resolved: string
  integrity: string
  name?: string
  peerDependenciesMeta?: Record<string, { optional: boolean }>
  optional?: boolean
}

const root = fileURLToPath(new URL("../../..", import.meta.url))
const lock: {
  catalog: Dependencies
  packages: Record<string, [string] | [string, string, Metadata, string]>
} = (await import(join(root, "bun.lock"))).default
const names = [
  "schema",
  "codemode",
  "ai",
  "util",
  "compat",
  "protocol",
  "client",
  "plugin",
  "plugin-browser",
  "core",
  "simulation",
  "server",
  "sdk",
]
const temporary = await mkdtemp(join(tmpdir(), "orbit-sdk-package-"))
const consumer = join(temporary, "consumer")
const archives = new Map<string, { path: string; entry: Locked }>()
const wrangler = join(temporary, "wrangler")

try {
  for (const name of names) {
    const directory = join(root, "packages", name)
    await $`bun run build`.cwd(directory)
    const original = await Bun.file(join(directory, "package.json")).text()
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- package manifests are validated by their package builds.
    const pkg = JSON.parse(original) as {
      name: string
      version: string
      dependencies?: Dependencies
      exports?: Record<string, string | { import: string; types: string }>
      imports?: Record<string, Record<string, string>>
    }
    const archive = join(temporary, `${name}.tgz`)

    if (pkg.dependencies) {
      const unpacked = Object.entries(pkg.dependencies)
        .filter(([dependency, version]) => version.startsWith("workspace:") && !archives.has(dependency))
        .map(([dependency]) => dependency)
      if (unpacked.length > 0)
        throw new Error(`${pkg.name} has unpacked workspace dependencies: ${unpacked.join(", ")}`)
      pkg.dependencies = Object.fromEntries(
        Object.entries(pkg.dependencies).map(([dependency, version]) => {
          const spec = version === "catalog:" ? lock.catalog[dependency] : version
          if (!spec) throw new Error(`Missing ${dependency} in bun.lock catalog`)
          const local = archives.get(dependency)
          // npm resolves a packed dependency from its installed package, but lockfile URLs from the consumer.
          return [dependency, local ? `file:${local.path}` : spec]
        }),
      )
    }
    if (pkg.exports) {
      pkg.exports = Object.fromEntries(
        Object.entries(pkg.exports).map(([key, value]) => {
          if (typeof value !== "string") return [key, value]
          return [key, { import: output(name, value), types: output(name, value, true) }]
        }),
      )
    }
    if (pkg.imports) {
      pkg.imports = Object.fromEntries(
        Object.entries(pkg.imports).map(([key, conditions]) => [
          key,
          Object.fromEntries(
            Object.entries(conditions).map(([condition, value]) => [
              condition,
              output(name, value, condition === "types"),
            ]),
          ),
        ]),
      )
    }

    await Bun.write(join(directory, "package.json"), JSON.stringify(pkg, null, 2) + "\n")
    try {
      await $`bun pm pack --filename ${archive} --ignore-scripts --quiet`.cwd(directory)
    } finally {
      await Bun.write(join(directory, "package.json"), original)
    }
    const hash = new Bun.CryptoHasher("sha512").update(await Bun.file(archive).arrayBuffer())
    archives.set(pkg.name, {
      path: archive.replaceAll("\\", "/"),
      entry: {
        version: pkg.version,
        resolved: `file:../${name}.tgz`,
        integrity: "sha512-" + hash.digest("base64"),
        dependencies: pkg.dependencies,
      },
    })
  }

  const packages = await writeConsumerLock(consumer)
  await Promise.all([
    Bun.write(
      join(consumer, "wrangler.jsonc"),
      JSON.stringify({
        name: "orbit-sdk-packed-consumer",
        main: "worker.js",
        compatibility_date: "2026-07-15",
        compatibility_flags: ["nodejs_compat"],
        durable_objects: { bindings: [{ name: "ORBIT", class_name: "OrbitDO" }] },
        migrations: [{ tag: "v1", new_sqlite_classes: ["OrbitDO"] }],
      }),
    ),
    Bun.write(
      join(consumer, "worker.js"),
      `import { bodyDigest } from "@orbit/core/models-dev"
import { OrbitWorkerd } from "@orbit/sdk/workerd"

export class OrbitDO {
  constructor(state) {
    this.configurations = 0
    this.orbit = state.blockConcurrencyWhile(() => OrbitWorkerd.create({
      storage: state.storage,
      app: { version: "packed-workerd" },
      models: { fetch: false },
      instances: {
        key: session => String(session.metadata.thread),
        configure: key => {
          this.configurations++
          return {
            plugins: [{
              id: "packed-instance",
              async setup(ctx) {
                if (ctx.app.version !== "packed-workerd" || ctx.location.directory !== "/workspace") {
                  throw new Error("Selected instance did not inherit the host configuration")
                }
                await ctx.session.hook("prompt", event => {
                  event.prompt.text += ":" + key
                })
              },
            }],
          }
        },
      },
    }))
  }

  async fetch() {
    if (bodyDigest("packed-workerd") !== "5fc174bf63e8dd108ebb6c53d85e7bbc4525b2f4c1c43280364cdbfd9b37aaf5") {
      throw new Error("Packed workerd SHA-256 mismatch")
    }
    const orbit = await this.orbit
    const sessions = await Promise.all([1, 2].map(() => orbit.sessions.create({
      location: { directory: "/workspace" },
      metadata: { thread: "packed-thread" },
    })))
    const admitted = await Promise.all(sessions.map(session => orbit.sessions.prompt({
      sessionID: session.id,
      text: "Packed prompt",
      resume: false,
    })))
    if (this.configurations !== 1 || admitted.some(item => item.payload.text !== "Packed prompt:packed-thread")) {
      throw new Error("Packed instance configuration did not share or prepare prompts correctly")
    }
    return Response.json(await orbit.server.info())
  }
}

export default {
  fetch(request, env) {
    return env.ORBIT.get(env.ORBIT.idFromName("packed-consumer")).fetch(request)
  },
}
`,
    ),
    Bun.write(join(wrangler, "package.json"), JSON.stringify({ name: "orbit-sdk-wrangler", private: true })),
    Bun.write(
      join(wrangler, "boot.mjs"),
      `import { Miniflare } from "miniflare"

const miniflare = new Miniflare({
  compatibilityDate: "2026-07-15",
  compatibilityFlags: ["nodejs_compat"],
  modules: true,
  scriptPath: process.argv[2],
  durableObjects: { ORBIT: { className: "OrbitDO", useSQLite: true } },
})

try {
  const response = await miniflare.dispatchFetch("http://orbit.local/health")
  if (response.status !== 200) throw new Error(
    "Packed workerd health returned " + response.status + ": " + await response.text(),
  )
  const body = await response.json()
  if (body.version !== "packed-workerd" || body.pid !== 1 || !Array.isArray(body.urls)) {
    throw new Error("Unexpected packed workerd health: " + JSON.stringify(body))
  }
} finally {
  await miniflare.dispose()
}
`,
    ),
    Bun.write(
      join(consumer, "imports.mjs"),
      `const modules = await Promise.all([
  import("@orbit/sdk"),
  import("@orbit/sdk/effect"),
  import("@orbit/sdk/workerd"),
  import("@orbit/sdk/workerd/effect"),
])

for (const module of modules) {
  const api = module.Orbit ?? module.OrbitWorkerd
  if (typeof api?.create !== "function") throw new Error("Packed SDK entrypoint is missing create()")
}
`,
    ),
    // A $ref and a pattern hand-in, each wrong then right, are checked in the Worker that the packed core builds beside
    // its session modules: the web's under Bun, worker_threads under Node, which has no web Worker. Each answer equals
    // the inline validator's, and each was checked in a Worker that said it had started.
    Bun.write(
      join(consumer, "structured-output.mjs"),
      `import { Effect } from "effect"
import { SessionOutput } from "@orbit/core/session/output"

const word = { type: "object", properties: { a: { type: "string", pattern: "^[a-z]+$" } }, required: ["a"] }
const named = { type: "object", $defs: { word: { type: "string" } }, properties: { a: { $ref: "#/$defs/word" } } }
const started = { count: 0 }
const handIn = (schema, input) => {
  const compiled = SessionOutput.compile(schema)
  if (!compiled.ok) throw new Error(compiled.message)
  const failures = compiled.validator.validate(input)
  const inline = failures.length === 0 ? "accepted" : "output.rejected: " + SessionOutput.rejection(failures)
  return Effect.runPromise(
    Effect.gen(function* () {
      const check = yield* SessionOutput.Service
      const counted = {
        ...check,
        run: (entry, message, options) =>
          check.run(entry, message, { ...options, onStarted: () => started.count++ }),
      }
      return yield* SessionOutput.execute(counted, compiled.validator, input, "ses_packed")
    }).pipe(Effect.match({ onSuccess: () => "accepted", onFailure: (error) => error.code + ": " + error.message })),
  ).then((result) => ({ result, inline }))
}
const results = [
  await handIn(word, { a: "Not a word" }),
  await handIn(word, { a: "word" }),
  await handIn(named, { a: 1 }),
  await handIn(named, { a: "x" }),
]
const answers = results.map((item) => item.result)
const expected = ["rejected", "accepted", "rejected", "accepted"]
if (
  started.count !== 4 ||
  results.some((item) => item.result !== item.inline) ||
  answers.some((answer, index) => !answer.startsWith(expected[index] === "accepted" ? "accepted" : "output.rejected: "))
) {
  throw new Error("Packed structured-output check gave " + JSON.stringify({ started: started.count, results }))
}
`,
    ),
  ])

  // `--bun-and-node` checks the packed packages under Bun and Node only, which CI does on every push
  // (.github/workflows/check.yml). The workerd rows after them still fail on the Bun globals that the packed core
  // reaches (`Bun.Glob`, `Bun.stringWidth`, `Bun.isStandaloneExecutable`: FU-M6-020 in docs/follow-ups.md), so they run
  // only without it.
  const workerd = !process.argv.includes("--bun-and-node")
  await $`npm ci --ignore-scripts --no-audit --no-fund`.cwd(consumer)
  await checkInstalled(consumer, packages)
  const runtimes = (await $`npm ls effect --all --parseable`.cwd(consumer).text()).trim().split("\n")
  if (runtimes.length !== 1) {
    throw new Error(`Packed SDK consumer resolved multiple Effect runtimes:\n${runtimes.join("\n")}`)
  }
  await $`bun imports.mjs`.cwd(consumer)
  await $`bun structured-output.mjs`.cwd(consumer)
  await $`node imports.mjs`.cwd(consumer)
  await $`node structured-output.mjs`.cwd(consumer)
  if (workerd) await verifyWorkerd(consumer)
  console.log(workerd ? "packed SDK consumer OK" : "packed SDK consumer OK under Bun and Node")
} finally {
  await rm(temporary, { recursive: true, force: true })
}

async function writeConsumerLock(consumer: string) {
  const sdk = archives.get("@orbit/sdk")?.entry
  if (!sdk) throw new Error("Packed SDK archive was not created")
  const manifest = { name: "orbit-sdk-consumer", dependencies: { "@orbit/sdk": sdk.resolved } }
  const packages: Record<string, Locked> = {}
  const overrides: Dependencies = {}
  const versions = new Map<string, Set<string>>()

  function visit(chain: string[], optional: boolean): string {
    const location = "node_modules/" + chain.join("/node_modules/")
    const previous = packages[location]
    // A required path discovered later also makes the node's required descendants non-optional.
    if (previous && (optional || !previous.optional)) return previous.version
    const name = chain[chain.length - 1]
    const pkg = lockedPackage(chain.join("/"), name)
    packages[location] = { ...pkg, optional: optional || undefined }
    if (!versions.has(name)) versions.set(name, new Set())
    versions.get(name)?.add(pkg.version)

    function follow(dependency: string, range: string, optionalEdge = false) {
      for (let depth = chain.length; depth >= 0; depth--) {
        const target = [...chain.slice(0, depth), dependency]
        if (!Object.hasOwn(lock.packages, target.join("/"))) continue
        const version = visit(target, optional || optionalEdge)
        if (!range.startsWith("file:") && !range.startsWith("npm:") && !Bun.semver.satisfies(version, range))
          overrides[dependency] = version
        return
      }
      if (!optionalEdge) throw new Error(`Missing ${dependency}@${range} in bun.lock for ${location}`)
    }

    for (const dependency in pkg.dependencies) follow(dependency, pkg.dependencies[dependency])
    for (const dependency in pkg.optionalDependencies) follow(dependency, pkg.optionalDependencies[dependency], true)
    for (const peer in pkg.peerDependencies) {
      if (!pkg.peerDependenciesMeta?.[peer]) follow(peer, pkg.peerDependencies[peer])
    }
    return pkg.version
  }

  visit(["@orbit/sdk"], false)
  for (const name of Object.keys(overrides)) {
    const locked = versions.get(name)!
    if (locked.size > 1)
      throw new Error(`Cannot override ${name} with multiple bun.lock versions: ${[...locked].join(", ")}`)
  }
  await Bun.write(
    join(consumer, "package.json"),
    JSON.stringify({ ...manifest, private: true, type: "module", overrides }),
  )
  await Bun.write(
    join(consumer, "package-lock.json"),
    JSON.stringify({ lockfileVersion: 3, requires: true, packages: { "": manifest, ...packages } }),
  )
  return packages
}

function lockedPackage(key: string, name: string): Locked {
  const entry = lock.packages[key]
  if (entry[0].includes("@workspace:")) {
    const packed = archives.get(name)
    if (!packed) throw new Error(`Missing packed workspace for ${key}`)
    return packed.entry
  }
  if (entry.length !== 4 || entry[1] !== "")
    throw new Error(`Expected a default registry package in bun.lock for ${key}: ${entry[0]}`)
  const split = entry[0].lastIndexOf("@")
  const real = entry[0].slice(0, split)
  const version = entry[0].slice(split + 1)
  const meta = entry[2]
  return {
    name: real === name ? undefined : real,
    version,
    resolved: `https://registry.npmjs.org/${real}/-/${real.slice(real.lastIndexOf("/") + 1)}-${version}.tgz`,
    integrity: entry[3],
    dependencies: meta.dependencies,
    optionalDependencies: meta.optionalDependencies,
    peerDependencies: meta.peerDependencies,
    peerDependenciesMeta:
      meta.optionalPeers && Object.fromEntries(meta.optionalPeers.map((peer) => [peer, { optional: true }])),
    bin: meta.bin,
    os: meta.os,
    cpu: meta.cpu,
  }
}

async function checkInstalled(consumer: string, packages: Record<string, Locked>) {
  const installed = new Set<string>()
  const errors: string[] = []

  async function walk(directory: string) {
    for (const name of await readdir(join(consumer, directory))) {
      if (name.startsWith(".")) continue
      const location = `${directory}/${name}`
      if (name.startsWith("@")) {
        await walk(location)
        continue
      }
      installed.add(location)
      const version = (await Bun.file(join(consumer, location, "package.json")).json()).version
      const expected = packages[location]?.version
      if (!expected || expected !== version)
        errors.push(`${location}: installed ${version}, bun.lock ${expected ?? "missing"}`)
      if (existsSync(join(consumer, location, "node_modules"))) await walk(`${location}/node_modules`)
    }
  }

  await walk("node_modules")
  for (const location of Object.keys(packages)) {
    if (!installed.has(location) && !packages[location].optional)
      errors.push(`${location}: installed missing, bun.lock ${packages[location].version}`)
  }
  if (errors.length) throw new Error(`Packed SDK consumer differs from bun.lock:\n${errors.join("\n")}`)
}

/** Bundles the packed consumer for workerd and boots it there. */
async function verifyWorkerd(consumer: string) {
  await $`bun --conditions=workerd imports.mjs`.cwd(consumer)
  // Only local workerd checks use Wrangler, so its pinned install floats outside the consumer until it is in bun.lock.
  await $`npm install --ignore-scripts --no-audit --no-fund --package-lock=false wrangler@4.110.0`.cwd(wrangler)
  // Through node, so the same line runs on Windows, where the package manager writes the command as wrangler.cmd, and
  // with wrangler's own usage reports turned off.
  await $`node ${join(wrangler, "node_modules/wrangler/bin/wrangler.js")} deploy --dry-run --config wrangler.jsonc --outdir dist`
    .cwd(consumer)
    .env({ ...process.env, WRANGLER_SEND_METRICS: "false" })

  const transpiler = new Bun.Transpiler({ loader: "js" })
  const bundled = await Bun.file(join(consumer, "dist/worker.js")).text()
  const bunGlobals = Array.from(new Set(bundled.match(/\bBun\.[A-Za-z_$][\w$]*/g) ?? []))
  if (bunGlobals.length > 0) throw new Error(`Packed workerd bundle references Bun globals: ${bunGlobals.join(", ")}`)
  const leaked = [
    ...transpiler
      .scanImports(bundled)
      .filter((imported) => imported.kind !== "dynamic-import")
      .map((imported) => imported.path),
    ...Array.from(bundled.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g), (match) => match[1]),
  ].filter((specifier) => specifier === "bun" || specifier.startsWith("bun:"))
  if (leaked.length > 0) throw new Error(`Packed workerd bundle statically imports Bun builtins: ${leaked.join(", ")}`)

  // Boot in workerd to catch eager Node initializers; lazy createRequire calls
  // in native-only code are valid and must not fail a bundle-wide text check.
  await $`node ${join(wrangler, "boot.mjs")} ${join(consumer, "dist/worker.js")}`.cwd(consumer)
}

function output(name: string, value: string, types = false) {
  const root = name === "core" && types ? "./dist/types/" : "./dist/"
  return value.replace("./src/", root).replace(/\.ts$/, types ? ".d.ts" : ".js")
}
