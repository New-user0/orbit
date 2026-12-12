import fs from "fs/promises"
import http from "node:http"
import net from "node:net"
import path from "path"
import { pathToFileURL } from "url"
import { describe, expect, test } from "bun:test"
import { Effect, Fiber, Logger } from "effect"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { EffectFlock } from "@orbit/util/effect-flock"
import { Global } from "@orbit/util/global"
import { Npm } from "@orbit/util/npm"
import { tmpdir } from "./fixture/tmpdir"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

const win = process.platform === "win32"

const writePackage = (dir: string, pkg: Record<string, unknown>) =>
  Bun.write(
    path.join(dir, "package.json"),
    JSON.stringify({
      version: "1.0.0",
      ...pkg,
    }),
  )

const npmLayer = (cache: string) =>
  AppNodeBuilder.build(Npm.node, [Global.node.replace(Global.layerWith({ cache, state: path.join(cache, "state") }))])

// The same locks as `npmLayer`'s (the folder holding them is the state folder's), for a row that takes one itself.
const flockLayer = (cache: string) =>
  AppNodeBuilder.build(EffectFlock.node, [
    Global.node.replace(Global.layerWith({ cache, state: path.join(cache, "state") })),
  ])

async function createGitFixture(directory: string) {
  const repository = path.join(directory, "repository")
  await fs.mkdir(path.join(repository, "dependency"), { recursive: true })
  await writePackage(repository, {
    name: "fixture-git-plugin",
    exports: "./index.js",
    dependencies: { "fixture-dependency": "file:./dependency" },
  })
  await writePackage(path.join(repository, "dependency"), { name: "fixture-dependency", exports: "./index.js" })
  await Bun.write(path.join(repository, "index.js"), "export default { root: true }\n")
  await Bun.write(path.join(repository, "dependency", "index.js"), "export const dependency = true\n")

  const subdirectory = path.join(repository, "packages", "subdirectory-plugin")
  await fs.mkdir(path.join(subdirectory, "dependency"), { recursive: true })
  await writePackage(subdirectory, {
    name: "fixture-subdirectory-plugin",
    exports: "./index.js",
    dependencies: { "fixture-subdirectory-dependency": "file:./dependency" },
  })
  await writePackage(path.join(subdirectory, "dependency"), {
    name: "fixture-subdirectory-dependency",
    exports: "./index.js",
  })
  await Bun.write(path.join(subdirectory, "index.js"), "export default { subdirectory: true }\n")
  await Bun.write(path.join(subdirectory, "dependency", "index.js"), "export const dependency = true\n")

  await Bun.$`git init -q -b fixture-branch ${repository}`
  await Bun.$`git -C ${repository} add .`
  await Bun.$`git -C ${repository} -c user.name=fixture -c user.email=fixture@example.com commit -qm fixture`
  const commit = await Bun.$`git -C ${repository} rev-parse HEAD`.text().then((value) => value.trim())
  return { repository, commit }
}

async function createRegistryFixture(directory: string) {
  const tarballs = new Map<string, Uint8Array>()
  for (const version of ["1.0.0", "1.1.0"]) {
    const root = path.join(directory, version)
    await fs.mkdir(path.join(root, "package"), { recursive: true })
    await writePackage(path.join(root, "package"), {
      name: "@fixture/registry-plugin",
      version,
      exports: "./index.js",
    })
    await Bun.write(path.join(root, "package", "index.js"), `export const version = "${version}"\n`)
    await Bun.$`tar -czf package.tgz package`.cwd(root)
    tarballs.set(version, await Bun.file(path.join(root, "package.tgz")).bytes())
  }
  const state = { latest: "1.0.0", audits: 0 }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname.startsWith("/-/npm/v1/security/")) {
        state.audits++
        return Response.json({})
      }
      if (decodeURIComponent(url.pathname) === "/@fixture/registry-plugin")
        return Response.json({
          name: "@fixture/registry-plugin",
          "dist-tags": { latest: state.latest },
          versions: Object.fromEntries(
            [...tarballs.keys()].map((version) => [
              version,
              { name: "@fixture/registry-plugin", version, dist: { tarball: `${url.origin}/${version}.tgz` } },
            ]),
          ),
        })
      const tarball = tarballs.get(url.pathname.slice(1).replace(".tgz", ""))
      return tarball ? new Response(tarball) : new Response("missing", { status: 404 })
    },
  })
  return {
    state,
    async configure(cache: string, spec: string) {
      const root = path.join(cache, "npm", await Npm.cacheKey(spec))
      await fs.mkdir(root, { recursive: true })
      await Bun.write(
        path.join(root, ".npmrc"),
        `registry=${server.url}\n@fixture:registry=${server.url}\ncache=${path.join(directory, "npm-cache")}\nfetch-retries=0\naudit=true\n`,
      )
      return root
    },
    async [Symbol.asyncDispose]() {
      await server.stop(true)
    },
  }
}

describe("Npm.sanitize", () => {
  test("keeps normal scoped package specs unchanged", () => {
    expect(Npm.sanitize("@orbit/acme")).toBe("@orbit/acme")
    expect(Npm.sanitize("@orbit/acme@1.0.0")).toBe("@orbit/acme@1.0.0")
    expect(Npm.sanitize("prettier")).toBe("prettier")
  })

  test("handles git https specs", () => {
    const spec = "acme@git+https://github.com/orbit/acme.git"
    const expected = win ? "acme@git+https_//github.com/orbit/acme.git" : spec
    expect(Npm.sanitize(spec)).toBe(expected)
  })
})

describe("Npm.isRegistryPackage", () => {
  test("accepts registry packages and rejects unsupported install targets", async () => {
    expect(await Npm.isRegistryPackage("plugin")).toBe(true)
    expect(await Npm.isRegistryPackage("@acme/plugin@beta")).toBe(true)
    expect(await Npm.isRegistryPackage("plugin@^1.2.0")).toBe(true)
    expect(await Npm.isRegistryPackage("./plugin")).toBe(false)
    expect(await Npm.isRegistryPackage("github:acme/plugin")).toBe(false)
    expect(await Npm.isRegistryPackage("alias@npm:plugin@1.0.0")).toBe(false)
  })
})

describe("Npm.isInstallablePackage", () => {
  test("accepts registry and npm-compatible Git specs", async () => {
    expect(await Npm.isInstallablePackage("plugin@^1.2.0")).toBe(true)
    expect(await Npm.isInstallablePackage("github:acme/plugin#main")).toBe(true)
    expect(await Npm.isInstallablePackage("git+ssh://git@github.com/acme/plugin.git#main")).toBe(true)
    expect(await Npm.isInstallablePackage("git@github.com:acme/plugin.git")).toBe(true)
    expect(
      await Npm.isInstallablePackage(
        "git+https://github.com/acme/plugins.git#0123456789abcdef0123456789abcdef01234567::path:packages/plugin",
      ),
    ).toBe(true)
    expect(await Npm.isInstallablePackage("./plugin")).toBe(false)
    expect(await Npm.isInstallablePackage("https://example.com/plugin.tgz")).toBe(false)
    expect(await Npm.isInstallablePackage("alias@npm:plugin@1.0.0")).toBe(false)
  })
})

describe("Npm.cacheKey", () => {
  test("canonicalizes registry keys and hashes Git specs", async () => {
    expect(await Npm.cacheKey("@orbit/acme@1.0.0")).toBe(Npm.sanitize("@orbit/acme@1.0.0"))
    expect(await Npm.cacheKey("plugin")).toBe(Npm.sanitize("plugin@latest"))
    expect(await Npm.cacheKey("@orbit/acme")).toBe(Npm.sanitize("@orbit/acme@latest"))
    const spec = "git+ssh://git@github.com/acme/plugin.git#main"
    expect(await Npm.cacheKey(spec)).toMatch(/^git-plugin-[a-f0-9]{12}$/)
    expect(await Npm.cacheKey(spec)).toBe(await Npm.cacheKey(spec))
    expect(await Npm.cacheKey(`${spec}-other`)).not.toBe(await Npm.cacheKey(spec))
  })
})

describe("Npm.add", () => {
  test("locates cached scoped package specs without reifying", async () => {
    await using tmp = await tmpdir()
    const spec = "@fixture/provider@1.0.0"
    const directory = path.join(
      tmp.path,
      "cache",
      "npm",
      await Npm.cacheKey(spec),
      "1000",
      "node_modules",
      "@fixture",
      "provider",
    )
    await fs.mkdir(directory, { recursive: true })
    await writePackage(directory, { name: "@fixture/provider", exports: "./index.js" })
    await Bun.write(path.join(directory, "index.js"), "export const fixture = true\n")

    const entry = await Effect.gen(function* () {
      const npm = yield* Npm.Service
      return yield* npm.add(spec)
    }).pipe(Effect.scoped, Effect.provide(npmLayer(path.join(tmp.path, "cache"))), Effect.runPromise)

    expect(entry.directory).toBe(directory)
    expect(entry.name).toBe("@fixture/provider")
  })

  test("reifies when package cache directory exists without the package installed", async () => {
    await using tmp = await tmpdir()
    await fs.mkdir(path.join(tmp.path, "fixture-provider"))
    await writePackage(path.join(tmp.path, "fixture-provider"), {
      name: "fixture-provider",
      exports: {
        ".": "./index.js",
        "./tui": "./tui.js",
      },
    })
    await Bun.write(path.join(tmp.path, "fixture-provider", "index.js"), "export const fixture = true\n")
    await Bun.write(path.join(tmp.path, "fixture-provider", "tui.js"), "export const tui = true\n")

    const spec = `fixture-provider@file:${path.join(tmp.path, "fixture-provider")}`
    await fs.mkdir(path.join(tmp.path, "cache", "npm", Npm.sanitize(spec)), { recursive: true })

    const entries = await Effect.gen(function* () {
      const npm = yield* Npm.Service
      return {
        added: yield* npm.add(spec),
        cached: yield* npm.add(spec),
      }
    }).pipe(Effect.scoped, Effect.provide(npmLayer(path.join(tmp.path, "cache"))), Effect.runPromise)

    expect(await fs.stat(path.join(entries.added.directory, "package.json"))).toBeTruthy()
    expect(entries.cached).toEqual(entries.added)
  }, CORE_STALL_LIMIT)

  test.each(["unnamed", "named"])("installs and locates %s Git packages with dependencies", async (kind) => {
    await using tmp = await tmpdir()
    const fixture = await createGitFixture(tmp.path)
    const spec =
      kind === "unnamed"
        ? `git+file://${fixture.repository}#${fixture.commit}`
        : `fixture-named-plugin@git+file://${fixture.repository}#fixture-branch`

    const entries = await Effect.gen(function* () {
      const npm = yield* Npm.Service
      return {
        added: yield* npm.add(spec),
        cached: yield* npm.add(spec),
        resolved: yield* npm.resolve(spec),
      }
    }).pipe(Effect.scoped, Effect.provide(npmLayer(path.join(tmp.path, "cache"))), Effect.runPromise)

    expect(entries.added.directory).toEndWith(path.join("node_modules", entries.added.name))
    expect(entries.added.version).toBe(fixture.commit)
    expect(entries.cached).toEqual(entries.added)
    expect(entries.resolved).toEqual(entries.added)
    expect(
      await fs.stat(path.join(path.dirname(entries.added.directory), "fixture-dependency", "package.json")),
    ).toBeTruthy()
    expect(entries.added.directory).toContain(path.join("npm", await Npm.cacheKey(spec)))
    expect(entries.added.directory).toContain("node_modules")
  }, CORE_STALL_LIMIT)

  test.each(["commit", "branch"])("installs a Git package from an npm ::path: subdirectory at a %s", async (ref) => {
    await using tmp = await tmpdir()
    const fixture = await createGitFixture(tmp.path)
    const spec = `git+file://${fixture.repository}#${ref === "commit" ? fixture.commit : "fixture-branch"}::path:packages/subdirectory-plugin`
    const result = await Effect.gen(function* () {
      const npm = yield* Npm.Service
      return { added: yield* npm.add(spec), outdated: yield* npm.check(spec) }
    }).pipe(Effect.scoped, Effect.provide(npmLayer(path.join(tmp.path, "cache"))), Effect.runPromise)

    expect(result.added.directory).toEndWith(path.join("node_modules", "fixture-subdirectory-plugin"))
    expect(result.added.name).toBe("fixture-subdirectory-plugin")
    expect(result.added.version).toBe(fixture.commit)
    expect(await Bun.file(path.join(result.added.directory, "index.js")).text()).toContain("subdirectory: true")
    expect(
      await fs.stat(path.join(path.dirname(result.added.directory), "fixture-subdirectory-dependency", "package.json")),
    ).toBeTruthy()
    expect(result.outdated).toBeFalse()
  }, CORE_STALL_LIMIT)

  // Several real Git installs and updates exceed Bun's default timeout on Windows.
  test("checks and updates mutable Git packages without changing pinned installs", async () => {
    await using tmp = await tmpdir()
    const fixture = await createGitFixture(tmp.path)
    const cache = path.join(tmp.path, "cache")
    const repository = pathToFileURL(fixture.repository).href
    const mutable = `git+${repository}#fixture-branch`
    const pinned = `git+${repository}#${fixture.commit}`

    const result = await Effect.gen(function* () {
      const npm = yield* Npm.Service
      const mutableEntry = yield* npm.add(mutable)
      const pinnedEntry = yield* npm.add(pinned)
      yield* Effect.promise(async () => {
        await Bun.write(path.join(fixture.repository, "index.js"), 'export default { root: "second" }\n')
        await Bun.$`git -C ${fixture.repository} add .`
        await Bun.$`git -C ${fixture.repository} -c user.name=fixture -c user.email=fixture@example.com commit -qm second`
      })
      const before = yield* Effect.promise(() => Bun.file(path.join(mutableEntry.directory, "index.js")).text())
      const outdated = yield* npm.check(mutable)
      const pinnedOutdated = yield* npm.check(pinned)
      const unchanged = yield* Effect.promise(() => Bun.file(path.join(mutableEntry.directory, "index.js")).text())
      const updated = yield* npm.update(mutable)
      const pinnedUpdated = yield* npm.update(pinned)
      return {
        before,
        outdated,
        pinnedOutdated,
        unchanged,
        updated: yield* Effect.promise(() => Bun.file(path.join(updated.directory, "index.js")).text()),
        pinned: yield* Effect.promise(() => Bun.file(path.join(pinnedUpdated.directory, "index.js")).text()),
        current: yield* npm.check(mutable),
      }
    }).pipe(Effect.scoped, Effect.provide(npmLayer(cache)), Effect.runPromise)
    expect(result.before).toContain("root: true")
    expect(result.outdated).toBeTrue()
    expect(result.pinnedOutdated).toBeFalse()
    expect(result.unchanged).toContain("root: true")
    expect(result.updated).toContain('root: "second"')
    expect(result.pinned).toContain("root: true")
    expect(result.current).toBeFalse()
  }, CORE_STALL_LIMIT)

  // Symlink creation needs elevated privileges on Windows.
  test.skipIf(win)("records Git revisions when the cache directory is reached through a symlink", async () => {
    await using tmp = await tmpdir()
    const fixture = await createGitFixture(tmp.path)
    await fs.mkdir(path.join(tmp.path, "cache"))
    await fs.symlink(path.join(tmp.path, "cache"), path.join(tmp.path, "link"))
    const mutable = `git+${pathToFileURL(fixture.repository).href}#fixture-branch`

    const result = await Effect.gen(function* () {
      const npm = yield* Npm.Service
      const added = yield* npm.add(mutable)
      const current = yield* npm.check(mutable)
      yield* Effect.promise(async () => {
        await Bun.write(path.join(fixture.repository, "index.js"), 'export default { root: "second" }\n')
        await Bun.$`git -C ${fixture.repository} add .`
        await Bun.$`git -C ${fixture.repository} -c user.name=fixture -c user.email=fixture@example.com commit -qm second`
      })
      return { added, current, outdated: yield* npm.check(mutable) }
    }).pipe(Effect.scoped, Effect.provide(npmLayer(path.join(tmp.path, "link"))), Effect.runPromise)

    expect(result.added.version).toBe(fixture.commit)
    expect(result.current).toBeFalse()
    expect(result.outdated).toBeTrue()
  }, CORE_STALL_LIMIT)
})

describe("Npm.resolve", () => {
  test("locates a cached package without installing it", async () => {
    await using tmp = await tmpdir()
    const cache = path.join(tmp.path, "cache")
    const spec = "fixture-plugin@1.0.0"
    const directory = path.join(cache, "npm", Npm.sanitize(spec), "1000", "node_modules", "fixture-plugin")
    const missing = await Effect.gen(function* () {
      const npm = yield* Npm.Service
      return yield* npm.resolve(spec)
    }).pipe(Effect.scoped, Effect.provide(npmLayer(cache)), Effect.runPromise)
    expect(missing.version).toBeUndefined()

    await fs.mkdir(directory, { recursive: true })
    await writePackage(directory, {
      name: "fixture-plugin",
      exports: { ".": "./index.js", "./tui": "./tui.js" },
    })
    await Bun.write(path.join(directory, "index.js"), "export default {}\n")
    await Bun.write(path.join(directory, "tui.js"), "export default {}\n")

    const resolved = await Effect.gen(function* () {
      const npm = yield* Npm.Service
      return yield* npm.resolve(spec)
    }).pipe(Effect.scoped, Effect.provide(npmLayer(cache)), Effect.runPromise)
    expect(resolved.directory).toBe(directory)
    expect(resolved.version).toBe("1.0.0")
  })
})

// A registry that holds every request until it is released, and counts the requests and those still open: a request
// whose client went away (its fetch was aborted) is closed.
async function createHeldRegistry() {
  const held: { readonly response: http.ServerResponse; closed: boolean }[] = []
  const waiting: { readonly count: number; readonly resolve: () => void }[] = []
  const server = http.createServer((_request, response) => {
    const entry = { response, closed: false }
    held.push(entry)
    response.on("close", () => {
      entry.closed = true
    })
    waiting.filter((item) => held.length >= item.count).forEach((item) => item.resolve())
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/`,
    // Resolves once `count` requests have come.
    requests: (count: number) =>
      new Promise<void>((resolve) => {
        if (held.length >= count) return resolve()
        waiting.push({ count, resolve })
      }),
    seen: () => ({ requests: held.length, open: held.filter((entry) => !entry.closed).length }),
    async [Symbol.asyncDispose]() {
      held.forEach((entry) => {
        if (!entry.closed) entry.response.writeHead(404).end()
      })
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

// An install interrupted while its request waits on the registry (a trust revoke ends the activation that started it)
// stops that request and settles before it lets go of the install folder's lock, so a second install of the package,
// which the lock admits next, never runs beside it. Before, the interrupted install's Arborist went on in the
// background with its request open, and the second install asked for the package beside it: two installs of one folder
// at once (server trust-grant-install.test.ts saw it in a third of its runs; docs/known-failures.md, stall-228s).
// Mutation: hand Arborist no abort signal and wait for nothing on interruption (`Effect.tryPromise` without the
// signal), and the first request is still open when the second comes.
describe("Npm.add interrupted", () => {
  test(
    "an install interrupted while its request is held closes that request before a second install asks",
    async () => {
      await using tmp = await tmpdir()
      await using registry = await createHeldRegistry()
      const cache = path.join(tmp.path, "cache")
      const spec = "fixture-held-plugin@1.0.0"
      const root = path.join(cache, "npm", await Npm.cacheKey(spec))
      await fs.mkdir(root, { recursive: true })
      await Bun.write(
        path.join(root, ".npmrc"),
        [
          `registry=${registry.url}`,
          `cache=${path.join(tmp.path, "npm-cache")}`,
          "fetch-retries=0",
          `fetch-timeout=${CORE_STALL_LIMIT}`,
          "audit=false",
          "",
        ].join("\n"),
      )
      const seen = await Effect.gen(function* () {
        const npm = yield* Npm.Service
        const first = yield* npm.add(spec).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Effect.promise(() => registry.requests(1))
        yield* Fiber.interrupt(first)
        const second = yield* npm.add(spec).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Effect.promise(() => registry.requests(2))
        const seen = registry.seen()
        yield* Fiber.interrupt(second)
        return seen
      }).pipe(Effect.scoped, Effect.provide(npmLayer(cache)), Effect.runPromise)
      expect(seen).toEqual({ requests: 2, open: 1 })
    },
    CORE_STALL_LIMIT,
  )

  // An install that the abort does not stop (a Git clone the signal cannot reach, a write that hangs) stands in for
  // Arborist here: it settles only when the row says so.
  const ignoring = (settleLimit: number, lockMargin = Npm.LOCK_MARGIN) => {
    const events: string[] = []
    const pending: PromiseWithResolvers<unknown>[] = []
    const waiting: { readonly count: number; readonly resolve: () => void }[] = []
    const runner = {
      settleLimit,
      lockMargin,
      reify: () => {
        const install = Promise.withResolvers<unknown>()
        pending.push(install)
        events.push(`install ${pending.length}`)
        waiting
          .filter((item) => pending.length >= item.count)
          .forEach((item) => {
            waiting.splice(waiting.indexOf(item), 1)
            item.resolve()
          })
        return install.promise
      },
    }
    const started = (count: number) =>
      new Promise<void>((resolve) => {
        if (pending.length >= count) return resolve()
        waiting.push({ count, resolve })
      })
    return { events, pending, runner, started }
  }

  // The interruption returns at once, without waiting for an install it cannot stop, and the install folder's lock
  // stays held until that install settles, so a second install of the package starts only then. The row asks for the
  // lock itself while the first install is unsettled, and is refused. Mutations: make the interruption wait until the
  // install settles (`Effect.promise` of it as the callback's cleanup), and the first interruption never returns, so
  // the row fails at its limit; let go of the lock at once on interruption, and the row takes the lock.
  test(
    "an interrupted install returns at once, and a second install of the package waits until the first has settled",
    async () => {
      await using tmp = await tmpdir()
      const cache = path.join(tmp.path, "cache")
      const spec = "fixture-ignoring-plugin@1.0.0"
      const root = path.join(cache, "npm", await Npm.cacheKey(spec))
      const fake = ignoring(Npm.SETTLE_LIMIT)
      await Effect.gen(function* () {
        const npm = yield* Npm.Service
        const flock = yield* EffectFlock.Service
        const first = yield* npm.add(spec).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Effect.promise(() => fake.started(1))
        yield* Fiber.interrupt(first)
        fake.events.push("interrupted")
        const taken = yield* flock
          .acquire(`npm-install:${root}`, undefined, { timeoutMs: 500 })
          .pipe(Effect.scoped, Effect.as("taken"), Effect.catchTag("LockTimeoutError", () => Effect.succeed("held")))
        fake.events.push(`lock ${taken}`)
        const second = yield* npm.add(spec).pipe(Effect.forkChild({ startImmediately: true }))
        fake.events.push("settled")
        fake.pending[0]!.reject(new Error("aborted"))
        yield* Effect.promise(() => fake.started(2))
        fake.pending[1]!.reject(new Error("aborted"))
        yield* Fiber.interrupt(second)
      }).pipe(
        Effect.provideService(Npm.Runner, fake.runner),
        Effect.scoped,
        Effect.provide(npmLayer(cache)),
        Effect.provide(flockLayer(cache)),
        Effect.runPromise,
      )
      expect(fake.events).toEqual(["install 1", "interrupted", "lock held", "settled", "install 2"])
    },
    CORE_STALL_LIMIT,
  )

  // An install that never settles holds the lock only until the bound (`settleLimit`, `Npm.SETTLE_LIMIT` in the
  // product, 3 s here), and then lets go of it with one log line naming the folder. A second install waits for the lock
  // the bound and `lockMargin` (2 s here) together, so it is let in then rather than giving up first. Mutation: wait
  // for the lock `lockMargin` alone, and the second install fails with `LockTimeoutError` before the bound.
  test(
    "the lock of an interrupted install that never settles is let go at the bound, with one log line, to an install waiting for it",
    async () => {
      await using tmp = await tmpdir()
      const cache = path.join(tmp.path, "cache")
      const spec = "fixture-never-plugin@1.0.0"
      const root = path.join(cache, "npm", await Npm.cacheKey(spec))
      const fake = ignoring(3_000, 2_000)
      const logs: string[] = []
      const logger = Logger.make((entry) => {
        logs.push(Array.isArray(entry.message) ? entry.message.join(" ") : String(entry.message))
      })
      await Effect.gen(function* () {
        const npm = yield* Npm.Service
        const first = yield* npm.add(spec).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Effect.promise(() => fake.started(1))
        yield* Fiber.interrupt(first)
        const second = yield* npm.add(spec).pipe(Effect.forkChild({ startImmediately: true }))
        // The second install either starts, once the bound lets go of the lock, or ends with an error.
        const outcome = yield* Effect.raceFirst(
          Effect.promise(() => fake.started(2)).pipe(Effect.as("started")),
          Fiber.await(second).pipe(Effect.map((exit) => `ended: ${JSON.stringify(exit)}`)),
        )
        fake.events.push(outcome)
        fake.pending[1]?.reject(new Error("aborted"))
        yield* Fiber.interrupt(second)
      }).pipe(
        Effect.provideService(Npm.Runner, fake.runner),
        Effect.provide(Logger.layer([logger])),
        Effect.scoped,
        Effect.provide(npmLayer(cache)),
        Effect.runPromise,
      )
      expect(fake.events).toEqual(["install 1", "install 2", "started"])
      expect(logs.filter((line) => line.startsWith("An interrupted package install"))).toEqual([
        `An interrupted package install in ${root} is still running after 3000 ms; its lock is let go`,
      ])
    },
    CORE_STALL_LIMIT,
  )
})

describe("Npm.check and Npm.update", () => {
  test("installs and updates without requesting registry audits", async () => {
    await using tmp = await tmpdir()
    await using registry = await createRegistryFixture(tmp.path)
    const cache = path.join(tmp.path, "cache")
    const spec = "@fixture/registry-plugin@latest"
    await registry.configure(cache, spec)

    await Effect.gen(function* () {
      const npm = yield* Npm.Service
      expect((yield* npm.add(spec)).version).toBe("1.0.0")
      expect(registry.state.audits).toBe(0)

      registry.state.latest = "1.1.0"
      expect((yield* npm.update(spec)).version).toBe("1.1.0")
      expect(registry.state.audits).toBe(0)
      expect((yield* npm.resolve(spec)).version).toBe("1.1.0")
    }).pipe(Effect.scoped, Effect.provide(npmLayer(cache)), Effect.runPromise)
  })

  test("checks a mutable registry target without mutation and explicitly updates it", async () => {
    await using tmp = await tmpdir()
    await using registry = await createRegistryFixture(tmp.path)
    const cache = path.join(tmp.path, "cache")
    const mutable = "@fixture/registry-plugin@latest"
    const root = await registry.configure(cache, mutable)

    const result = await Effect.gen(function* () {
      const npm = yield* Npm.Service
      const installed = yield* npm.add(mutable)
      const current = yield* npm.check(mutable)
      registry.state.latest = "1.1.0"
      const outdated = yield* npm.check(mutable)
      const before = yield* Effect.promise(() => Bun.file(path.join(installed.directory, "index.js")).text())
      yield* Effect.promise(() => Promise.all([fs.mkdir(path.join(root, "1")), fs.mkdir(path.join(root, "2"))]))
      const updated = yield* npm.update(mutable)
      const unchanged = yield* npm.update(mutable)
      return {
        current,
        outdated,
        before,
        after: yield* Effect.promise(() => Bun.file(path.join(updated.directory, "index.js")).text()),
        version: updated.version,
        changedDirectory: installed.directory !== updated.directory,
        unchangedDirectory: unchanged.directory === updated.directory,
        generations: yield* Effect.promise(() => fs.readdir(root)),
        updated: yield* npm.check(mutable),
      }
    }).pipe(Effect.scoped, Effect.provide(npmLayer(cache)), Effect.runPromise)

    expect(result.current).toBeFalse()
    expect(result.outdated).toBeTrue()
    expect(result.before).toContain('version = "1.0.0"')
    expect(result.after).toContain('version = "1.1.0"')
    expect(result.version).toBe("1.1.0")
    expect(result.changedDirectory).toBeTrue()
    expect(result.unchangedDirectory).toBeTrue()
    expect(result.generations).not.toContain("1")
    expect(result.generations).not.toContain("2")
    expect(result.updated).toBeFalse()
  })

  test("never reports a pinned registry target as outdated", async () => {
    await using tmp = await tmpdir()
    await using registry = await createRegistryFixture(tmp.path)
    const cache = path.join(tmp.path, "cache")
    const pinned = "@fixture/registry-plugin@1.0.0"
    await registry.configure(cache, pinned)

    const outdated = await Effect.gen(function* () {
      const npm = yield* Npm.Service
      yield* npm.add(pinned)
      registry.state.latest = "1.1.0"
      return yield* npm.check(pinned)
    }).pipe(Effect.scoped, Effect.provide(npmLayer(cache)), Effect.runPromise)

    expect(outdated).toBeFalse()
  })
})
