import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Deferred, Effect, Fiber, Layer, Logger, References } from "effect"
import { Event, type Entry } from "@orbit/schema/config"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Bus } from "@orbit/core/bus"
import { Config } from "@orbit/core/config"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { FileAccess } from "@orbit/core/file-access"
import { PermissionMode } from "@orbit/core/permission/mode"
import { recordedFileSystem, sharesTouched } from "./fixture/recorded-fs"
import { shortName } from "./fixture/short-name"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { insertSession } from "./lib/session-row"
import {
  agent,
  answer,
  ask,
  directoriesDocument,
  layout,
  link,
  loadWorkingDirectories,
  nodes,
  provide,
  replacements,
  seed,
  sessionID,
  type Layout,
} from "./lib/working-directories"

// permissions-6-p1: the working directories of a session from the config (`additional_directories`), what the
// `WorkingDirectories` service makes of each entry, and how the folder question decides a place in one. Every row that
// expects no question has a row in the same run that is asked, so no row passes because nothing is ever asked.

const win = process.platform === "win32"

// The drive forms of a Windows path that Git Bash and WSL write: `/c/...` and `/mnt/c/...`.
const gitBash = (file: string) => `/${file[0]!.toLowerCase()}${file.slice(2).replaceAll("\\", "/")}`
const wsl = (file: string) => `/mnt${gitBash(file)}`

const real = (folder: string) => Effect.promise(() => fs.realpath(folder)).pipe(Effect.map(FSUtil.normalizePath))

/** What `WorkingDirectories.current` gives the session over a config of `entries`, with every log line it wrote. */
const current = (l: Layout, entries: Entry[]) =>
  Effect.gen(function* () {
    const module = yield* loadWorkingDirectories
    const lines: { readonly level: string; readonly text: string }[] = []
    const directories = yield* Effect.gen(function* () {
      yield* insertSession({ id: sessionID, directory: l.project, agent })
      return yield* module.Service.use((service) => service.current(sessionID))
    }).pipe(
      Effect.provide(AppNodeBuilder.build(LayerNode.group([...nodes, module.node]), replacements(l, entries))),
      Effect.provide(
        Logger.layer([
          Logger.make((entry) => void lines.push({ level: entry.logLevel, text: JSON.stringify(entry.message) })),
        ]),
      ),
      Effect.provideService(References.MinimumLogLevel, "Debug"),
    )
    return { directories, lines }
  })

// The log lines that name `folder`, by level.
const naming = (lines: readonly { readonly level: string; readonly text: string }[], folder: string) =>
  lines.filter((line) => line.text.includes(JSON.stringify(folder).slice(1, -1))).map((line) => line.level)

describe("WorkingDirectories.current", () => {
  // T4. Every scope names working directories, and they are one list: config order, each real folder once, the first
  // spelling kept. Mutation: concatenate the scopes without the dedupe (the user's folder comes twice and the link to the
  // second folder joins).
  it.live("unions every scope once, config before session", () =>
    Effect.gen(function* () {
      const l = yield* layout
      const folder = (name: string) => path.join(l.root, name)
      yield* Effect.promise(async () => {
        await Promise.all(["remote", "user-a", "user-b", "project-dir", "local-dir", "managed"].map((name) => fs.mkdir(folder(name))))
        await link(folder("user-b"), folder("link-to-b"))
      })
      const result = yield* current(l, [
        directoriesDocument("remote", [folder("remote")]),
        directoriesDocument("user", [folder("user-a"), folder("user-b")]),
        directoriesDocument("project", [folder("project-dir")]),
        directoriesDocument("local", [folder("local-dir")]),
        // The same folder again, and a link to one already listed: neither is a second working directory.
        directoriesDocument("flag", [folder("user-a"), folder("link-to-b")]),
        directoriesDocument("managed", [folder("managed")]),
      ])
      const expected = yield* Effect.forEach(
        ["remote", "user-a", "user-b", "project-dir", "local-dir", "managed"],
        (name) => real(folder(name)).pipe(Effect.map((resolved) => [folder(name), resolved, "config"])),
      )
      expect(result.directories.map((item) => [item.folder, item.real, item.source])).toEqual(expected)
    }),
  )

  // T18 (class 7): one bad entry costs only itself. A folder that is not there is skipped with one debug line (the
  // reference says nothing), a file with one warning (the reference warns), and an entry whose links do not end with one
  // line; the good sibling still applies. Mutation: fail the whole list on one bad entry (the sibling is gone).
  it.live("failure matrix of an entry", () =>
    Effect.gen(function* () {
      const l = yield* layout
      const missing = path.join(l.root, "missing")
      const file = path.join(l.root, "a-file")
      const loop = path.join(l.root, "loop-a")
      yield* Effect.promise(async () => {
        await fs.writeFile(file, "not a folder")
        await link(path.join(l.root, "loop-b"), loop)
        await link(loop, path.join(l.root, "loop-b"))
      })
      const result = yield* current(l, [directoriesDocument("user", [missing, file, loop, l.working])])
      expect(result.directories.map((item) => [item.folder, item.real])).toEqual([[l.working, yield* real(l.working)]])
      expect({
        missing: naming(result.lines, missing),
        file: naming(result.lines, file),
        loop: naming(result.lines, loop).length,
      }).toEqual({ missing: ["Debug"], file: ["Warn"], loop: 1 })
    }),
  )
})

describe("the folder question in a working directory", () => {
  // T6 (class 4). Each spelling that FileAccess resolves names the same place, so each is in the working directory, and a
  // working directory written in any spelling `resolveNamed` takes is the same folder. Mutation: compare the spelled
  // path with `===` (the `~`, relative and drive-form rows ask).
  it.live("decides each spelling of a file in a working directory as inside", () =>
    Effect.gen(function* () {
      const l = yield* layout
      // A working directory in the home folder, for the `~` spellings.
      const home = (yield* tmpdirScoped("orbit-working-", Global.Path.home)).path
      yield* Effect.promise(() => fs.writeFile(path.join(home, "a.txt"), "home"))
      const tilde = (file: string) => `~/${path.relative(Global.Path.home, file).replaceAll("\\", "/")}`
      const inside = path.join(l.working, "a.txt")
      const files = yield* Effect.gen(function* () {
        yield* seed(l)
        return {
          plain: yield* answer(inside),
          tilde: yield* answer(tilde(path.join(home, "a.txt"))),
          relative: yield* answer(path.join("..", "working", "a.txt")),
          ...(win ? { gitBash: yield* answer(gitBash(inside)), wsl: yield* answer(wsl(inside)) } : {}),
          // Control: a sibling folder outside every working directory is asked about.
          sibling: yield* answer(path.join(l.outside, "a.txt")),
        }
      }).pipe(provide(l, [directoriesDocument("user", [l.working, home])]))
      expect(files).toEqual({
        plain: "allow",
        tilde: "allow",
        relative: "allow",
        ...(win ? { gitBash: "allow", wsl: "allow" } : {}),
        sibling: "ask",
      })

      // The working directory itself written as `~/...`, relative to the session folder, and as Git Bash writes it.
      const entries = [tilde(home), path.join("..", "working"), ...(win ? [gitBash(l.working)] : [])]
      const spelled = yield* Effect.gen(function* () {
        yield* seed(l)
        return {
          home: yield* answer(path.join(home, "a.txt")),
          working: yield* answer(inside),
          sibling: yield* answer(path.join(l.outside, "a.txt")),
        }
      }).pipe(provide(l, [directoriesDocument("user", entries)]))
      expect(spelled).toEqual({ home: "allow", working: "allow", sibling: "ask" })
    }),
  )

  // T8 (class 4, Windows). A working directory and a file in it named in another case, or by the folder's 8.3 short name,
  // are the same folder; the long name decides. Mutation: compare case-sensitively (the case rows ask).
  it.live("other case and 8.3 spellings of a working directory", () =>
    Effect.gen(function* () {
      if (!win) return
      const l = yield* layout
      const long = path.join(l.root, "Working Folder Long")
      yield* Effect.promise(async () => {
        await fs.mkdir(long)
        await fs.writeFile(path.join(long, "a.txt"), "long")
      })
      const short = yield* Effect.promise(() => shortName(l.root, "Working Folder Long"))
      // A Windows run whose volume makes no short names fails here, not by checking fewer spellings.
      expect(short).toEqual(expect.stringContaining("~"))
      const upper = path.join(l.root, "WORKING FOLDER LONG")
      const row = (entry: string, file: string) =>
        Effect.gen(function* () {
          yield* seed(l)
          return {
            inside: yield* answer(file),
            // Control: a different folder is asked about.
            other: yield* answer(path.join(l.outside, "a.txt")),
          }
        }).pipe(provide(l, [directoriesDocument("user", [entry])]))
      expect({
        "entry in another case": yield* row(upper, path.join(long, "a.txt")),
        "file in another case": yield* row(long, path.join(upper, "a.txt")),
        "entry by its short name": yield* row(path.join(l.root, short!), path.join(long, "a.txt")),
        "file by its short name": yield* row(long, path.join(l.root, short!, "a.txt")),
      }).toEqual({
        "entry in another case": { inside: "allow", other: "ask" },
        "file in another case": { inside: "allow", other: "ask" },
        "entry by its short name": { inside: "allow", other: "ask" },
        "file by its short name": { inside: "allow", other: "ask" },
      })
    }),
  )

  // T9 (class 4). A share or device spelling is refused before any disk access, since statting one connects, and a name
  // holding `*` or `?` is refused because a placed allow would read it as a wildcard. Mutation: remove the share check (a
  // share is statted); remove the wildcard check (the wildcard rows allow `wx`).
  it.live("refuses share, device and wildcard entries before any disk access", () =>
    Effect.gen(function* () {
      const l = yield* layout
      const wx = path.join(l.root, "wx")
      yield* Effect.promise(async () => {
        await fs.mkdir(wx)
        await fs.writeFile(path.join(wx, "a.txt"), "wx")
        // Where a name may hold the wildcard, the folder is there, so only the refusal keeps it out.
        if (!win) await fs.mkdir(path.join(l.root, "w*"))
      })
      const drive = l.working.slice(0, 2)
      const shares = win
        ? [
            `\\\\localhost\\${drive[0]}$${l.working.slice(2)}`,
            `\\\\?\\${l.working}`,
            `\\\\.\\${l.working}`,
            `\\\\orbit-test.invalid\\share\\working`,
          ]
        : []
      const wildcards = [path.join(l.root, "w*"), path.join(l.root, "w?")]
      const recorded = recordedFileSystem()
      const decided = yield* Effect.gen(function* () {
        yield* seed(l)
        return {
          working: yield* answer(path.join(l.working, "a.txt")),
          wx: yield* answer(path.join(wx, "a.txt")),
        }
      }).pipe(
        provide(l, [directoriesDocument("user", [...shares, ...wildcards])], [FSUtil.node.replace(recorded.layer)]),
      )
      expect(decided).toEqual({ working: "ask", wx: "ask" })
      expect(sharesTouched(recorded.touched)).toEqual([])
      expect(recorded.touched.filter((file) => /w[*?]/.test(file))).toEqual([])

      // Control: the same folders named plainly are working directories.
      const plain = yield* Effect.gen(function* () {
        yield* seed(l)
        return {
          working: yield* answer(path.join(l.working, "a.txt")),
          wx: yield* answer(path.join(wx, "a.txt")),
        }
      }).pipe(provide(l, [directoriesDocument("user", [l.working, wx])]))
      expect(plain).toEqual({ working: "allow", wx: "allow" })
    }),
  )
})

// T4's forced row: a config change that lands while a request is being decided. The request is held where Permission
// reads the session's mode, after it has placed the working allows; the config then moves the working directory from
// `a` to `b` and says so, and the request goes on. A request for a file in each folder is decided by one list, old or new,
// so it is asked about either way; a mix of the two (the allow for `a` from the old list and for `b` from the new) would
// let it through. Afterwards the new list decides alone.
describe("a config change while a request is decided", () => {
  it.live("decides a held request by one consistent set", () =>
    Effect.gen(function* () {
      const l = yield* layout
      const a = path.join(l.root, "a")
      const b = path.join(l.root, "b")
      yield* Effect.promise(async () => {
        for (const folder of [a, b]) {
          await fs.mkdir(folder)
          await fs.writeFile(path.join(folder, "x.txt"), "x")
        }
      })
      const state: { entries: Entry[]; hold?: { readonly entered: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> } } = {
        entries: [directoriesDocument("user", [a])],
      }
      const config = Layer.effect(
        Config.Service,
        Effect.gen(function* () {
          const test = yield* Config.Test
          return Config.Service.of({ ...test, entries: () => Effect.sync(() => state.entries) })
        }),
      ).pipe(Layer.provide(Config.testLayer()))
      const reader = PermissionMode.readerNode.replace(
        Layer.succeed(
          PermissionMode.Reader,
          PermissionMode.Reader.of({
            install: () => Effect.void,
            resolve: () => {
              const read = { root: sessionID, rootMode: "default" as const, chain: [sessionID] }
              const hold = state.hold
              if (hold === undefined) return Effect.succeed(read)
              state.hold = undefined
              return Deferred.succeed(hold.entered, undefined).pipe(
                Effect.andThen(Deferred.await(hold.release)),
                Effect.as(read),
              )
            },
          }),
        ),
      )
      const decided = yield* Effect.gen(function* () {
        yield* seed(l)
        const access = yield* FileAccess.Service
        const bus = yield* Bus.Service
        const both = access.externalRequest(
          [
            yield* access.resolve({ path: path.join(a, "x.txt") }),
            yield* access.resolve({ path: path.join(b, "x.txt") }),
          ],
          { sessionID, agent },
        )!
        const before = { a: yield* answer(path.join(a, "x.txt")), b: yield* answer(path.join(b, "x.txt")) }
        const hold = { entered: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
        state.hold = hold
        const held = yield* ask(both).pipe(Effect.forkScoped({ startImmediately: true }))
        yield* Deferred.await(hold.entered)
        state.entries = [directoriesDocument("user", [b])]
        yield* bus.publish(Event.Updated, {})
        yield* Deferred.succeed(hold.release, undefined)
        const during = yield* Fiber.join(held)
        const after = { a: yield* answer(path.join(a, "x.txt")), b: yield* answer(path.join(b, "x.txt")) }
        return { before, during, after }
      }).pipe(
        Effect.provide(
          AppNodeBuilder.build(LayerNode.group(nodes), [...replacements(l, [], config), reader]),
        ),
      )
      expect(decided).toEqual({
        before: { a: "allow", b: "ask" },
        during: "ask",
        after: { a: "ask", b: "allow" },
      })
    }),
  )
})
