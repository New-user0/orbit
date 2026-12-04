import fs from "node:fs/promises"
import path from "node:path"
import { expect, setDefaultTimeout } from "bun:test"
import { Effect, Schedule } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { Global } from "@orbit/util/global"
import { ServerFetch } from "../src/fetch"
import { startServer } from "./fixture/server"

setDefaultTimeout(30_000)

it.live(
  "browsing parents and siblings reuses the current Location and its MCP process",
  () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const current = path.join(tmp.path, "root", "current")
      const starts = path.join(tmp.path, "starts")
      yield* Effect.promise(async () => {
        await fs.mkdir(current, { recursive: true })
        await fs.mkdir(path.join(tmp.path, "root", ".git"))
        await fs.mkdir(path.join(tmp.path, "root", "sibling", "nested"), { recursive: true })
        await fs.writeFile(path.join(tmp.path, "root", "sibling", "file.txt"), "outside")
        await fs.writeFile(starts, "")
        // In the folder the Location opens: the empty `.git` above it names no repository, so the server takes `current`
        // as the project, and nothing above the project is read (D7).
        await fs.writeFile(
          path.join(current, "orbit.json"),
          JSON.stringify({
            mcp: {
              servers: {
                filesystem: {
                  type: "local",
                  command: [process.execPath, path.join(import.meta.dir, "fixture", "mcp-starts.cjs"), starts],
                },
              },
            },
          }),
        )
      })
      const server = yield* startServer(path.join(tmp.path, "config"))
      const list = (directory: string) =>
        Effect.promise(async () => {
          const url = new URL("/api/fs/list", server.base)
          url.searchParams.set("location[directory]", current)
          url.searchParams.set("path", directory)
          const response = await fetch(url, { headers: server.headers })
          expect(response.status).toBe(200)
          const result = await response.json()
          expect(result.location.directory).toBe(current)
          return result.data
        })
      const loaded = Effect.promise(async () => {
        const response = await fetch(new URL("/api/debug/location", server.base), { headers: server.headers })
        expect(response.status).toBe(200)
        return response.json()
      })
      const count = Effect.promise(
        async () => (await fs.readFile(starts, "utf8")).trim().split("\n").filter(Boolean).length,
      )

      yield* list(".")
      expect(yield* loaded).toEqual([{ directory: current }])
      expect(
        yield* count.pipe(
          Effect.repeat({ while: (n) => n === 0, schedule: Schedule.spaced("25 millis") }),
          Effect.timeout("10 seconds"),
        ),
      ).toBe(1)

      yield* list("..")
      const sibling = yield* list("../sibling")
      expect(sibling).toEqual([
        { path: path.join("..", "sibling", "nested") + path.sep, type: "directory" },
        { path: path.join("..", "sibling", "file.txt"), type: "file" },
      ])
      expect(yield* list(path.join(tmp.path, "root", "sibling"))).toEqual(sibling)
      yield* list("../sibling/nested")
      yield* list("../sibling")
      expect(yield* loaded).toEqual([{ directory: current }])
      expect(yield* count).toBe(1)
    }),
  15_000,
)

// Class 4: a file staged in Orbit's own temporary folder needs no grant, but only while that folder is this user's own
// and not a link. Another user can plant a link where this user's folder goes under the shared temporary folder, so a
// write through it, or straight into where it leads, is decided by the folder it lands in. The control is the same
// folder as a plain folder. A symlink outside Windows, a junction on Windows. Mutation: drop the `Global.ownFolder`
// check from `fs.write` (the link row writes into the victim's folder).
for (const link of [false, true])
  it.live(
    link
      ? "a write into a temporary folder that is a link is decided by the folder it lands in"
      : "a write into a temporary folder that is a plain folder needs no grant",
    () =>
      Effect.gen(function* () {
        const root = (yield* tmpdirScoped()).path
        const repo = path.join(root, "repo")
        const victim = path.join(root, "victim-home")
        const tmp = path.join(root, link ? "tmp-link" : "tmp")
        yield* Effect.promise(async () => {
          await fs.mkdir(repo)
          await fs.mkdir(victim)
          if (link) await fs.symlink(victim, tmp, process.platform === "win32" ? "junction" : "dir")
        })
        const handler = yield* ServerFetch.make(
          {
            database: { path: ":memory:" },
            config: { directory: path.join(root, "config") },
            managed: { directory: path.join(root, "managed-missing") },
            fs: { filewatcher: false },
            models: { fetch: false },
            trust: { implicit: false },
          },
          { overrides: [Global.node.replace(Global.layerWith({ tmp }))] },
        )
        const send = (route: string, body: string, query: Record<string, string> = {}) => {
          const url = new URL(route, "http://orbit.local")
          url.searchParams.set("location[directory]", repo)
          Object.entries(query).forEach(([key, value]) => url.searchParams.set(key, value))
          return handler(
            new Request(url, {
              method: "POST",
              headers: { "content-type": route.endsWith("trust") ? "application/json" : "application/octet-stream" },
              body,
            }),
          ).then(async (response) => ({
            status: response.status,
            refused: ((await response.json().catch(() => undefined)) as { directory?: string } | undefined)?.directory,
          }))
        }
        const write = (file: string) => send("/api/experimental/fs/write", "written", { path: file })
        const out = yield* Effect.promise(async () => ({
          granted: (await send("/api/location/trust", JSON.stringify({ trust: true, persist: false }))).status,
          spelled: await write(path.join(tmp, "staged.txt")),
          led: await write(path.join(victim, "staged.txt")),
          victim: await fs.readdir(victim),
          staged: link ? undefined : await Bun.file(path.join(tmp, "staged.txt")).text(),
        }))
        expect(out).toEqual({
          granted: 200,
          spelled: link ? { status: 403, refused: victim } : { status: 200, refused: undefined },
          led: { status: 403, refused: victim },
          victim: [],
          staged: link ? undefined : "written",
        })
      }),
    15_000,
  )

// Class 7: a temporary folder that cannot be looked at is not taken for this user's own. With a file where a folder on
// the way to it should be, POSIX answers ENOTDIR and `Global.ownFolder` fails, and Windows reports the folder missing;
// either way a write there is decided by the folder it lands in, which is not trusted, so it is refused as untrusted.
// Mutation: count a failed look as this user's own folder (`orElseSucceed(() => true)`); the write then skips the grant
// and fails on the disk instead (POSIX).
it.live("a write into a temporary folder that cannot be looked at is decided by the folder it lands in", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped()).path
    const repo = path.join(root, "repo")
    const tmp = path.join(root, "in-the-way", "tmp")
    yield* Effect.promise(async () => {
      await fs.mkdir(repo)
      await fs.writeFile(path.join(root, "in-the-way"), "not a folder")
    })
    const handler = yield* ServerFetch.make(
      {
        database: { path: ":memory:" },
        config: { directory: path.join(root, "config") },
        managed: { directory: path.join(root, "managed-missing") },
        fs: { filewatcher: false },
        models: { fetch: false },
        trust: { implicit: false },
      },
      { overrides: [Global.node.replace(Global.layerWith({ tmp }))] },
    )
    const send = (route: string, body: string, query: Record<string, string> = {}) => {
      const url = new URL(route, "http://orbit.local")
      url.searchParams.set("location[directory]", repo)
      Object.entries(query).forEach(([key, value]) => url.searchParams.set(key, value))
      return handler(
        new Request(url, {
          method: "POST",
          headers: { "content-type": route.endsWith("trust") ? "application/json" : "application/octet-stream" },
          body,
        }),
      ).then(async (response) => ({
        status: response.status,
        tag: ((await response.json().catch(() => undefined)) as { _tag?: string } | undefined)?._tag,
      }))
    }
    const out = yield* Effect.promise(async () => ({
      granted: (await send("/api/location/trust", JSON.stringify({ trust: true, persist: false }))).status,
      staged: await send("/api/experimental/fs/write", "written", { path: path.join(tmp, "staged.txt") }),
    }))
    expect(out).toEqual({ granted: 200, staged: { status: 403, tag: "UntrustedFolderError" } })
  }),
)
