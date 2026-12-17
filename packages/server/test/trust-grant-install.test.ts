import fs from "node:fs/promises"
import http from "node:http"
import net from "node:net"
import path from "node:path"
import { afterAll, expect, setDefaultTimeout } from "bun:test"
import { Orbit } from "@orbit/client"
import { Effect } from "effect"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { startServer } from "./fixture/server"
import { SERVER_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

// Each row builds a server, which a loaded Windows runner takes up to 5 s to start (row-limits.test.ts), and a stall of
// the runner's C: disk holds longer (core's test/fixture/runner-stall.ts).
setDefaultTimeout(SERVER_STALL_LIMIT)

// A grant answers once the folder's plugins that are available locally are active (trust-grant-models.test.ts). A
// folder can also name a plugin package that has to be installed first, and an install takes as long as the registry
// does, so a grant that waited for the install would leave a client waiting on the registry. The rows pin the order,
// not a time: the registry holds every request for a package until the row releases it, and the row releases it only
// once the calls it is about have answered. Each call answers while the install's request is still open and unanswered,
// so the install has neither finished nor failed; a call queued behind the install would wait for a release that comes
// only after it, and the row would fail, however fast or slow the disk is, when the client's request or the row gives
// up (docs/known-failures.md, stall-228s). Mutation: `plugins.awaitActivation` after `refresh` in the grant's handler
// fails each row when the client's own 360 s request limit ends the held grant. A released package's requests are
// answered 404, so its install fails at once and lets go of what it holds (the package cache's lock) before the next
// row. The install's own fetch has a time limit and retries (npm's `fetch-timeout`, 300 s, and `fetch-retries`, 2): a
// held request would be given up at 300 s and asked again, so the row would see no open request, or a second one, on a
// correct product in a stall. The row's installs therefore wait longer than the row (`fetch-timeout`, which npm reads
// as 30 s when it is 0) and ask once (`fetch-retries` 0), and each row asserts how many times its package was asked
// for and that exactly one request, its live install's, is still open. A request whose install was stopped (its fetch
// aborted) is closed.
const held = new Map<string, { readonly response: http.ServerResponse; closed: boolean }[]>()
const released = new Set<string>()
const waiting: { readonly name: string; readonly count: number; readonly resolve: () => void }[] = []
const answer = (response: http.ServerResponse) =>
  response.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "Not found" }))
const registry = {
  // Resolves once `count` requests for the package have reached the registry.
  requested: (name: string, count = 1) =>
    new Promise<void>((resolve) => {
      if ((held.get(name)?.length ?? 0) >= count) return resolve()
      waiting.push({ name, count, resolve })
    }),
  // How many requests for the package have come, and how many of them are still open and unanswered.
  seen: (name: string) => ({
    requests: held.get(name)?.length ?? 0,
    open: (held.get(name) ?? []).filter((entry) => !entry.closed).length,
  }),
  release: (name: string) => {
    released.add(name)
    held.get(name)?.forEach((entry) => {
      if (!entry.closed && !entry.response.writableEnded) answer(entry.response)
    })
  },
}
const server = http.createServer((request, response) => {
  const name = decodeURIComponent(new URL(request.url ?? "/", "http://registry").pathname.slice(1))
  const entry = { response, closed: false }
  response.on("close", () => {
    entry.closed = true
  })
  held.set(name, [...(held.get(name) ?? []), entry])
  // Each waiter is resolved once its count is reached, and dropped.
  waiting
    .filter((item) => item.name === name && (held.get(name)?.length ?? 0) >= item.count)
    .forEach((item) => {
      waiting.splice(waiting.indexOf(item), 1)
      item.resolve()
    })
  if (released.has(name)) answer(response)
})
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
const npm = {
  npm_config_registry: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/`,
  npm_config_fetch_timeout: String(SERVER_STALL_LIMIT + 60_000),
  npm_config_fetch_retries: "0",
}
const previous = Object.fromEntries(Object.keys(npm).map((key) => [key, process.env[key]]))
Object.assign(process.env, npm)
afterAll(() => {
  Object.entries(previous).forEach(([key, value]) => {
    if (value === undefined) delete process.env[key]
    if (value !== undefined) process.env[key] = value
  })
  Array.from(held.keys()).forEach((name) => registry.release(name))
  server.closeAllConnections()
  server.close()
})

const clone = {
  package: "aisdk:@ai-sdk/openai-compatible",
  settings: { apiKey: "secret", baseURL: "http://127.0.0.1:9/v1" },
  models: { "clone-model": {} },
}

// A config folder and a repository whose orbit.json files name the given packages. The repository also names its own
// provider, which applies without any install.
const project = (packages: { readonly global?: string; readonly folder?: string }) =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("orbit-trust-grant-install-")))
    const folders = { config: path.join(tmp.path, "config"), repo: path.join(tmp.path, "repo") }
    yield* Effect.promise(async () => {
      await fs.mkdir(folders.config, { recursive: true })
      if (packages.global)
        await Bun.write(path.join(folders.config, "orbit.json"), JSON.stringify({ plugins: [packages.global] }))
      await Bun.write(
        path.join(folders.repo, "orbit.json"),
        JSON.stringify({ ...(packages.folder ? { plugins: [packages.folder] } : {}), providers: { clone } }),
      )
    })
    return folders
  })

const lists = (models: ReadonlyArray<{ readonly providerID: string; readonly id: string }>) =>
  models.some((model) => model.providerID === "clone" && model.id === "clone-model")

// The install the first grant started still waits on the registry when the revoke and the second grant arrive. Each is
// taken up and answered on its own, not queued behind that install, and the model list follows each one.
it.live(
  "a revoke and a second grant while the first grant's package install waits each answer and list the folder as it then stands",
  () =>
    Effect.gen(function* () {
      const name = "orbit-grant-install-again"
      const folders = yield* project({ folder: `${name}@1.0.0` })
      const started = yield* startServer(folders.config, { trust: { implicit: false } })
      const api = Orbit.make({ baseUrl: started.base, headers: started.headers })
      const location = { directory: folders.repo }
      yield* Effect.promise(async () => {
        const models = async () => lists((await api.model.list({ location })).data)
        // A client opens the folder and then trusts it: a grant of a folder nobody opened starts nothing there.
        await api.location.get({ location })
        expect(await api.location.trust.update({ location, trust: true })).toMatchObject({ trusted: true })
        await registry.requested(name)
        expect(registry.seen(name)).toEqual({ requests: 1, open: 1 })
        expect(await models()).toBe(true)
        expect(await api.location.trust.update({ location, trust: false })).toMatchObject({ trusted: false })
        expect(await models()).toBe(false)
        expect(await api.location.trust.update({ location, trust: true })).toMatchObject({ trusted: true })
        expect(await models()).toBe(true)
        // The revoke ends the activation that was installing the package, and the install stops and closes its request
        // before it lets go of the install folder (core's npm.test.ts, 'Npm.add interrupted'). The second grant's
        // activation installs anew and asks once more: one request closed, one open, never two installs at once.
        await registry.requested(name, 2)
        expect(registry.seen(name)).toEqual({ requests: 2, open: 1 })
        expect(held.get(name)?.[0]?.closed).toBe(true)
        registry.release(name)
      })
    }),
  SERVER_STALL_LIMIT,
)

// Here the package that waits is a global one, named by the config folder: the server's first activation starts its
// install, and a grant and a model list that follow do not wait for it.
it.live(
  "a grant while a global plugin's package install waits answers and lists the folder's models",
  () =>
    Effect.gen(function* () {
      const name = "orbit-grant-install-global"
      const folders = yield* project({ global: `${name}@1.0.0` })
      const started = yield* startServer(folders.config, { trust: { implicit: false } })
      const api = Orbit.make({ baseUrl: started.base, headers: started.headers })
      const location = { directory: folders.repo }
      yield* Effect.promise(async () => {
        expect(lists((await api.model.list({ location })).data)).toBe(false)
        await registry.requested(name)
        expect(registry.seen(name)).toEqual({ requests: 1, open: 1 })
        expect(await api.location.trust.update({ location, trust: true })).toMatchObject({ trusted: true })
        expect(lists((await api.model.list({ location })).data)).toBe(true)
        expect(registry.seen(name)).toEqual({ requests: 1, open: 1 })
        registry.release(name)
      })
    }),
  SERVER_STALL_LIMIT,
)

it.live(
  "a grant of a folder that names a plugin package to install answers before the install and is stored",
  () =>
    Effect.gen(function* () {
      const name = "orbit-grant-install-plugin"
      const folders = yield* project({ folder: `${name}@1.0.0` })
      const started = yield* startServer(folders.config, { trust: { implicit: false } })
      const api = Orbit.make({ baseUrl: started.base, headers: started.headers })
      const location = { directory: folders.repo }
      yield* Effect.promise(async () => {
        // A client opens the folder and then trusts it: a grant of a folder nobody opened starts nothing there.
        await api.location.get({ location })
        const granted = await api.location.trust.update({ location, trust: true })
        await registry.requested(name)
        expect(registry.seen(name)).toEqual({ requests: 1, open: 1 })
        expect(granted).toMatchObject({ directory: folders.repo, trusted: true, source: "saved" })
        expect(await api.location.trust.get({ location })).toEqual(granted)
        expect((await api.location.trust.list()).map((grant) => grant.directory)).toEqual([folders.repo])
        // What was available locally is active by the answer: the folder's own provider.
        expect(lists((await api.model.list({ location })).data)).toBe(true)
        expect(registry.seen(name)).toEqual({ requests: 1, open: 1 })
        registry.release(name)
      })
    }),
  SERVER_STALL_LIMIT,
)
