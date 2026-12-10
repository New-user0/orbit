import fs from "fs/promises"
import path from "path"
import { describe, expect, setDefaultTimeout } from "bun:test"
import { Effect, Exit, Fiber, Layer, Logger, Stream } from "effect"
import { Trust } from "@orbit/schema/trust"
import { Bus } from "@orbit/core/bus"
import { Database } from "@orbit/core/database/database"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { KV } from "@orbit/core/kv"
import { AbsolutePath } from "@orbit/core/schema"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)

const it = testEffect(Layer.empty)

// The trust service over a file database, so that a second build over the same file is a new process.
function build(input: { readonly database: string; readonly home: string; readonly implicit?: boolean }) {
  return AppNodeBuilder.build(LayerNode.group([WorkspaceTrust.node, Bus.node, KV.node]), [
    Database.node.replace(Database.configured({ path: input.database })),
    WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: input.implicit ?? false })),
    Global.node.replace(Global.layerWith({ home: input.home })),
  ])
}

const fixture = Effect.gen(function* () {
  const root = (yield* tmpdirScoped()).path
  const folder = (name: string) => AbsolutePath.make(path.join(root, name))
  const folders = { root, home: folder("home"), repo: folder("repo"), other: folder("other") }
  yield* Effect.promise(() =>
    Promise.all([folders.home, folders.repo, folders.other].map((directory) => fs.mkdir(directory))),
  )
  return { ...folders, database: path.join(root, "trust.db") }
})

describe("WorkspaceTrust", () => {
  it.live("persists a grant across two builds over one file database", () =>
    Effect.gen(function* () {
      const folders = yield* fixture

      const granted = yield* Effect.gen(function* () {
        const trust = yield* WorkspaceTrust.Service
        expect(yield* trust.status(folders.repo)).toEqual({
          directory: folders.repo,
          trusted: false,
          persistent: true,
        })
        const status = yield* trust.grant(folders.repo, { persist: true, via: "test" })
        // A grant that lasts only until the process stops, in the same build.
        yield* trust.grant(folders.other, { persist: false, via: "test" })
        expect(yield* trust.status(folders.other)).toMatchObject({ trusted: true, source: "session" })
        return status
      }).pipe(Effect.provide(build(folders)))
      expect(granted).toEqual({ directory: folders.repo, trusted: true, persistent: true, source: "saved" })

      yield* Effect.gen(function* () {
        const trust = yield* WorkspaceTrust.Service
        expect(yield* trust.status(folders.repo)).toEqual(granted)
        // The session grant ended with the first build.
        expect(yield* trust.status(folders.other)).toEqual({
          directory: folders.other,
          trusted: false,
          persistent: true,
        })
        const [grant, ...rest] = yield* trust.list()
        expect(rest).toEqual([])
        expect(grant).toMatchObject({ directory: folders.repo, via: "test" })
        expect(grant?.time).toBeGreaterThan(0)
      }).pipe(Effect.provide(build(folders)))
    }),
  )

  // Another process that serves the same database, such as the background service, ends a stored grant by removing its
  // record. A grant for this process that the stored one replaced must not keep the folder trusted after that.
  it.live("a stored grant replaces a grant for this process, so a revoke made by another process ends it", () =>
    Effect.gen(function* () {
      const folders = yield* fixture
      yield* Effect.gen(function* () {
        const trust = yield* WorkspaceTrust.Service
        const kv = yield* KV.Service
        expect(yield* trust.grant(folders.repo, { persist: false, via: "test" })).toMatchObject({ source: "session" })
        expect(yield* trust.grant(folders.repo, { persist: true, via: "test" })).toMatchObject({ source: "saved" })
        yield* kv.remove(`trust/${WorkspaceTrust.key(folders.repo)}`)
        expect(yield* trust.status(folders.repo)).toEqual({ directory: folders.repo, trusted: false, persistent: true })
      }).pipe(Effect.provide(build(folders)))
    }),
  )

  it.live("never stores a grant for the home directory or a filesystem root", () =>
    Effect.gen(function* () {
      const folders = yield* fixture
      const systemRoot = path.parse(folders.root).root
      yield* Effect.gen(function* () {
        const trust = yield* WorkspaceTrust.Service
        const kv = yield* KV.Service
        for (const directory of [folders.home, systemRoot]) {
          expect(yield* trust.status(directory)).toMatchObject({ trusted: false, persistent: false })
          // Asking to persist trusts it until this process stops, and says so.
          expect(yield* trust.grant(directory, { persist: true, via: "test" })).toMatchObject({
            trusted: true,
            persistent: false,
            source: "session",
          })
        }
        expect(yield* trust.list()).toEqual([])
        expect((yield* kv.scan({ prefix: "trust/" })).entries).toEqual([])

        // A record that got there some other way never counts for them either.
        yield* trust.revoke(folders.home)
        yield* kv.set(`trust/${WorkspaceTrust.key(folders.home)}`, {
          directory: folders.home,
          time: 1,
          via: "elsewhere",
        })
        expect(yield* trust.status(folders.home)).toMatchObject({ trusted: false, persistent: false })
      }).pipe(Effect.provide(build(folders)))

      // Nothing the first build granted outlives it.
      yield* Effect.gen(function* () {
        const trust = yield* WorkspaceTrust.Service
        expect(yield* trust.status(folders.home)).toMatchObject({ trusted: false })
        expect(yield* trust.status(systemRoot)).toMatchObject({ trusted: false })
      }).pipe(Effect.provide(build(folders)))
    }),
  )

  it.live("trusts every folder but home and filesystem roots in implicit mode", () =>
    Effect.gen(function* () {
      const folders = yield* fixture
      const systemRoot = path.parse(folders.root).root
      yield* Effect.gen(function* () {
        const trust = yield* WorkspaceTrust.Service
        expect(yield* trust.status(folders.repo)).toEqual({
          directory: folders.repo,
          trusted: true,
          persistent: true,
          source: "implicit",
        })
        expect(yield* trust.status(folders.home)).toMatchObject({ trusted: false, persistent: false })
        expect(yield* trust.status(systemRoot)).toMatchObject({ trusted: false, persistent: false })
        // An explicit grant still works where implicit trust does not reach, and a saved one outranks implicit.
        expect(yield* trust.grant(folders.home, { persist: false, via: "test" })).toMatchObject({
          trusted: true,
          source: "session",
        })
        expect(yield* trust.grant(folders.repo, { persist: true, via: "test" })).toMatchObject({ source: "saved" })
        // Revoking cannot take implicit trust away.
        expect(yield* trust.revoke(folders.repo)).toMatchObject({ trusted: true, source: "implicit" })
      }).pipe(Effect.provide(build({ ...folders, implicit: true })))
    }),
  )

  it.live("revokes a grant and publishes trust.updated for each change", () =>
    Effect.gen(function* () {
      const folders = yield* fixture
      yield* Effect.gen(function* () {
        const trust = yield* WorkspaceTrust.Service
        const bus = yield* Bus.Service
        const events = yield* bus
          .subscribe(Trust.Event.Updated)
          .pipe(Stream.take(4), Stream.runCollect, Effect.forkScoped({ startImmediately: true }))

        yield* trust.grant(folders.repo, { persist: true, via: "test" })
        expect(yield* trust.revoke(folders.repo)).toEqual({
          directory: folders.repo,
          trusted: false,
          persistent: true,
        })
        expect(yield* trust.list()).toEqual([])
        yield* trust.grant(folders.repo, { persist: false, via: "test" })
        expect(yield* trust.status(folders.repo)).toMatchObject({ trusted: true, source: "session" })
        expect(yield* trust.revoke(folders.repo)).toMatchObject({ trusted: false })

        const published = yield* Fiber.join(events)
        expect(published.map((event) => event.data)).toEqual([
          { directory: folders.repo, trusted: true },
          { directory: folders.repo, trusted: false },
          { directory: folders.repo, trusted: true },
          { directory: folders.repo, trusted: false },
        ])
        // The event belongs to no Location, so every Location's config hears it.
        expect(published.map((event) => event.location)).toEqual([undefined, undefined, undefined, undefined])
      }).pipe(Effect.provide(build(folders)))
    }),
  )

  it.live("answers to one key however the folder is reached", () =>
    Effect.gen(function* () {
      const folders = yield* fixture
      const link = path.join(folders.root, "link")
      yield* Effect.promise(() => fs.symlink(folders.repo, link, process.platform === "win32" ? "junction" : undefined))
      yield* Effect.gen(function* () {
        const trust = yield* WorkspaceTrust.Service
        yield* trust.grant(link, { persist: true, via: "test" })
        expect(yield* trust.status(folders.repo)).toMatchObject({ trusted: true, directory: folders.repo })
        expect(yield* trust.status(folders.repo + path.sep)).toMatchObject({ trusted: true, directory: folders.repo })
        expect(yield* trust.list()).toHaveLength(1)
      }).pipe(Effect.provide(build(folders)))
    }),
  )

  it.live("does not trust a stored record that is not a grant", () =>
    Effect.gen(function* () {
      const folders = yield* fixture
      yield* Effect.gen(function* () {
        const trust = yield* WorkspaceTrust.Service
        const kv = yield* KV.Service
        yield* kv.set(`trust/${WorkspaceTrust.key(folders.repo)}`, "yes")
        yield* trust.grant(folders.other, { persist: true, via: "test" })
        expect(yield* trust.status(folders.repo)).toMatchObject({ trusted: false })
        expect((yield* trust.list()).map((grant) => grant.directory)).toEqual([folders.other])
      }).pipe(Effect.provide(build(folders)))
    }),
  )

  it.effect("keys folders by case only where the file system ignores it", () =>
    Effect.sync(() => {
      expect(WorkspaceTrust.key("C:\\Repo", "win32")).toBe(WorkspaceTrust.key("c:\\repo", "win32"))
      expect(WorkspaceTrust.key("C:\\Repo", "win32")).toBe("c:\\repo")
      expect(WorkspaceTrust.key("/home/Dev/Repo", "linux")).not.toBe(WorkspaceTrust.key("/home/dev/repo", "linux"))
    }),
  )

  const windows = process.platform === "win32" ? it.live : it.live.skip
  windows("shares one key between C:\\Repo and c:\\repo", () =>
    Effect.gen(function* () {
      const folders = yield* fixture
      // A folder that exists is reported with the case the disk gives it; one that does not keeps the case it was
      // asked for, so only the key can make its spellings one.
      const ghost = path.join(folders.root, "Ghost")
      const drive = (directory: string, change: (text: string) => string) => change(directory[0]) + directory.slice(1)
      yield* Effect.gen(function* () {
        const trust = yield* WorkspaceTrust.Service
        yield* trust.grant(
          drive(folders.repo, (letter) => letter.toUpperCase()),
          { persist: true, via: "test" },
        )
        expect(yield* trust.status(drive(folders.repo, (letter) => letter.toLowerCase()))).toMatchObject({
          trusted: true,
          source: "saved",
        })
        yield* trust.grant(ghost.toUpperCase(), { persist: true, via: "test" })
        expect(yield* trust.status(ghost.toLowerCase())).toMatchObject({ trusted: true, source: "saved" })
        expect(yield* trust.list()).toHaveLength(2)
        expect(yield* trust.revoke(ghost.toLowerCase())).toMatchObject({ trusted: false })
        expect(yield* trust.status(ghost.toUpperCase())).toMatchObject({ trusted: false })
      }).pipe(Effect.provide(build(folders)))
    }),
  )

  // `orb trust` takes the Git Bash spelling of a folder (`/c/x`) as the drive folder it names, never as a folder
  // `\c\x` on the drive this process runs from.
  windows("answers for a folder spelled as Git Bash spells it as for its drive spelling", () =>
    Effect.gen(function* () {
      const folders = yield* fixture
      const bash = (directory: string) => `/${directory[0]!.toLowerCase()}${directory.slice(2).replaceAll("\\", "/")}`
      yield* Effect.gen(function* () {
        const trust = yield* WorkspaceTrust.Service
        yield* trust.grant(folders.repo, { persist: true, via: "test" })
        expect(yield* trust.status(bash(folders.repo))).toMatchObject({
          directory: folders.repo,
          trusted: true,
          source: "saved",
        })
      }).pipe(Effect.provide(build(folders)))
    }),
  )

  // A name the disk refuses outright (longer than any file system takes) is untrusted, as the reference answers for a
  // name its saved folders do not hold: the decision never stops with a defect, and nothing is granted to such a name
  // (class 7, FU-M4-371).
  it.live("answers untrusted for a name no file system takes, and stores no grant for it", () =>
    Effect.gen(function* () {
      const folders = yield* fixture
      const long = path.join(folders.root, "a".repeat(40_000))
      const untrusted = { directory: AbsolutePath.make(FSUtil.normalizePath(long)), trusted: false, persistent: false }
      const lines: unknown[] = []
      const logger = Logger.make((entry) => lines.push(entry.message))
      yield* Effect.gen(function* () {
        const trust = yield* WorkspaceTrust.Service
        const kv = yield* KV.Service
        const bus = yield* Bus.Service
        // Subscribed before the refused calls, so the first event it gets after them shows whether they published.
        const first = yield* bus
          .subscribe(Trust.Event.Updated)
          .pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped({ startImmediately: true }))

        const calls = {
          status: trust.status(long),
          "grant to keep": trust.grant(long, { persist: true, via: "test" }),
          "grant for this process": trust.grant(long, { persist: false, via: "test" }),
          revoke: trust.revoke(long),
          "status after the grants": trust.status(long),
          // Another spelling of the same name is answered with the folder's normalised path.
          "status by another spelling": trust.status([folders.root, "x", "..", "a".repeat(40_000)].join(path.sep)),
          // On Windows the Git Bash spelling (`/c/…`) names the same drive folder.
          ...(process.platform === "win32"
            ? {
                "status by the Git Bash spelling": trust.status(
                  `/${long[0]!.toLowerCase()}${long.slice(2).replaceAll("\\", "/")}`,
                ),
              }
            : {}),
        }
        for (const [call, effect] of Object.entries(calls)) {
          const before = lines.length
          const exit = yield* Effect.exit(effect)
          expect({ call, answer: Exit.isSuccess(exit) ? exit.value : String(exit.cause).slice(0, 300) }).toEqual({
            call,
            answer: untrusted,
          })
          expect({ call, lines: lines.length - before }).toEqual({ call, lines: 1 })
        }
        expect((yield* kv.scan({ prefix: "trust/", limit: 1000 })).entries).toEqual([])
        expect(yield* trust.list()).toEqual([])

        // The control: a folder that is there is trusted once it is granted, and its event is the first one published.
        expect(yield* trust.grant(folders.repo, { persist: true, via: "test" })).toMatchObject({
          directory: folders.repo,
          trusted: true,
        })
        expect((yield* Fiber.join(first)).map((event) => event.data)).toEqual([
          { directory: folders.repo, trusted: true },
        ])
      }).pipe(Effect.provide(Logger.layer([logger])), Effect.provide(build(folders)))
    }),
  )

  // A folder below a part this user may not search is a name the disk refuses (EACCES) rather than one that is missing,
  // so it is untrusted as well, and no grant above that part covers it: there is no real path to walk up from (class 4).
  // Windows has no such name: it reads a folder's name through its parent, so a denied ACL leaves the folder's real path
  // readable. A user the denial does not hold (root) has nothing to check here.
  const posix = process.platform === "win32" ? it.live.skip : it.live
  posix("a folder below a part this user may not search is untrusted and covered by no grant above it", () =>
    Effect.gen(function* () {
      const folders = yield* fixture
      const outer = path.join(folders.root, "outer")
      const denied = path.join(outer, "denied")
      const inside = path.join(denied, "inside")
      const open = path.join(outer, "open")
      yield* Effect.promise(() => fs.mkdir(inside, { recursive: true }).then(() => fs.mkdir(open)))
      yield* Effect.acquireRelease(
        Effect.promise(() => fs.chmod(denied, 0o000)),
        () => Effect.promise(() => fs.chmod(denied, 0o755)),
      )
      const holds = yield* Effect.promise(() =>
        fs.realpath(inside).then(
          () => false,
          () => true,
        ),
      )
      if (!holds) return
      yield* Effect.gen(function* () {
        const trust = yield* WorkspaceTrust.Service
        yield* trust.grant(outer, { persist: false, via: "test" })

        // The control: a folder below a part that opens is covered by the grant above it.
        expect(yield* trust.status(path.join(open, "inside"))).toMatchObject({ trusted: true, granted: outer })
        const exit = yield* Effect.exit(trust.status(inside))
        expect(Exit.isSuccess(exit) ? exit.value : String(exit.cause).slice(0, 300)).toEqual({
          directory: AbsolutePath.make(FSUtil.normalizePath(inside)),
          trusted: false,
          persistent: false,
        })
      }).pipe(Effect.provide(build(folders)))
    }),
  )
})
