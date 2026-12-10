import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Deferred, Effect, Fiber, Layer, Logger, References } from "effect"
import { Event, type Entry } from "@orbit/schema/config"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { eq } from "drizzle-orm"
import { Bus } from "@orbit/core/bus"
import { Config } from "@orbit/core/config"
import { Database } from "@orbit/core/database/database"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { FileAccess } from "@orbit/core/file-access"
import { Location } from "@orbit/core/location"
import { AbsolutePath } from "@orbit/core/schema"
import { PermissionMode } from "@orbit/core/permission/mode"
import { Session } from "@orbit/core/session"
import { SessionTable } from "@orbit/core/session/sql"
import { WorkingDirectories } from "@orbit/core/working-directories"
import { recordedFileSystem, sharesTouched } from "./fixture/recorded-fs"
import { shortName } from "./fixture/short-name"
import { location } from "./fixture/location"
import { canLinkFile } from "./fixture/symlink"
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
  nodes,
  provide,
  replacements,
  seed,
  sessionID,
  type Layout,
} from "./lib/working-directories"
import {
  DIRECTORIES_EVENT,
  askedFolders,
  directoriesOf,
  done,
  family,
  read,
  slashed,
  spawn,
  type Reason,
} from "./lib/session-working-directories"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)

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
    const lines: { readonly level: string; readonly text: string }[] = []
    const directories = yield* Effect.gen(function* () {
      yield* insertSession({ id: sessionID, directory: l.project, agent })
      return yield* WorkingDirectories.Service.use((service) => service.current(sessionID))
    }).pipe(
      Effect.provide(
        AppNodeBuilder.build(LayerNode.group([...nodes, WorkingDirectories.node]), replacements(l, entries)),
      ),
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
  // spelling kept. Each scope names a folder no other scope names, so a scope left out is missed. Mutations: concatenate
  // the scopes without the dedupe (the user's folder comes twice and the link to the second folder joins); read no flag
  // scope (its own folder is gone).
  it.live("unions every scope once, config before session", () =>
    Effect.gen(function* () {
      const l = yield* layout
      const folder = (name: string) => path.join(l.root, name)
      const names = ["remote", "user-a", "user-b", "project-dir", "local-dir", "flag-dir", "managed"]
      yield* Effect.promise(async () => {
        await Promise.all(names.map((name) => fs.mkdir(folder(name))))
        await link(folder("user-b"), folder("link-to-b"))
      })
      const result = yield* current(l, [
        directoriesDocument("remote", [folder("remote")]),
        directoriesDocument("user", [folder("user-a"), folder("user-b")]),
        directoriesDocument("project", [folder("project-dir")]),
        directoriesDocument("local", [folder("local-dir")]),
        // The same folder again, and a link to one already listed: neither is a second working directory.
        directoriesDocument("flag", [folder("user-a"), folder("link-to-b"), folder("flag-dir")]),
        directoriesDocument("managed", [folder("managed")]),
      ])
      const expected = yield* Effect.forEach(names, (name) =>
        real(folder(name)).pipe(Effect.map((resolved) => [folder(name), resolved, "config"])),
      )
      expect(result.directories.map((item): string[] => [item.folder, item.real, item.source])).toEqual(expected)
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
      expect(result.directories.map((item): string[] => [item.folder, item.real])).toEqual([
        [l.working, yield* real(l.working)],
      ])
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

      // The working directory itself written as `~/...`, relative to the session folder, and as Git Bash and WSL write
      // it, each spelling in a config of its own, so no other entry names the folder for it. Mutation: read a relative
      // entry from the server process's folder (the relative row asks).
      const decide = (entry: string) =>
        Effect.gen(function* () {
          yield* seed(l)
          return {
            home: yield* answer(path.join(home, "a.txt")),
            working: yield* answer(inside),
            sibling: yield* answer(path.join(l.outside, "a.txt")),
          }
        }).pipe(provide(l, [directoriesDocument("user", [entry])]))
      expect({
        tilde: yield* decide(tilde(home)),
        relative: yield* decide(path.join("..", "working")),
        ...(win ? { gitBash: yield* decide(gitBash(l.working)), wsl: yield* decide(wsl(l.working)) } : {}),
      }).toEqual({
        tilde: { home: "allow", working: "ask", sibling: "ask" },
        relative: { home: "ask", working: "allow", sibling: "ask" },
        ...(win
          ? {
              gitBash: { home: "ask", working: "allow", sibling: "ask" },
              wsl: { home: "ask", working: "allow", sibling: "ask" },
            }
          : {}),
      })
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
      const short = shortName(l.root, "Working Folder Long")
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

  // T9, added by fix round 1 of permissions-6-p1 (class 4). Outside Windows a folder's name may hold `*`, `?` or `\`,
  // which the placed allow reads as wildcards or a separator, so the refusal reads the entry as it resolves from the
  // session folder and where it really leads, not only as written. Each row's folder is refused, and the folder beside
  // it that the misread allow would reach is still asked about; the control rows, with plain names, are allowed.
  // Mutations: check only the entry as written and where it leads (the row whose session folder is a link named with
  // `*` allows both); drop the check of where it leads (the rows of a session folder named with `*` or `\` and of a
  // link to a folder named with one allow the sibling); drop the `\` (the backslash rows allow the sibling).
  it.live("refuses an entry that resolves or leads to a name the placed allow would misread", () =>
    Effect.gen(function* () {
      if (win) return
      const l = yield* layout
      const at = (...parts: string[]) => path.join(l.root, ...parts)
      // Each row: the session folder, when it is not the project, the links made first, as [target, name], and the entry.
      const rows: Record<
        string,
        {
          readonly session?: string
          readonly links?: readonly (readonly [string, string])[]
          readonly entry: string
          readonly folder: string
          readonly sibling: string
        }
      > = {
        "relative, session folder with *": {
          session: at("p*", "proj"),
          entry: "../shared",
          folder: at("p*", "shared"),
          sibling: at("pX", "shared"),
        },
        "relative, session folder through a link named with *": {
          links: [[at("lreal"), at("l*")]],
          session: at("l*", "proj"),
          entry: "../shared",
          folder: at("lreal", "shared"),
          sibling: at("lX", "shared"),
        },
        "relative, session folder with \\": {
          session: at("b\\c", "proj"),
          entry: "../shared",
          folder: at("b\\c", "shared"),
          sibling: at("b", "c", "shared"),
        },
        "link to a folder with ?": {
          links: [[at("w?"), at("to-wq")]],
          entry: at("to-wq"),
          folder: at("w?"),
          sibling: at("wx"),
        },
        "link to a folder with \\": {
          links: [[at("d\\e"), at("to-de")]],
          entry: at("to-de"),
          folder: at("d\\e"),
          sibling: at("d", "e"),
        },
        "control, relative": {
          session: at("plain", "proj"),
          entry: "../shared",
          folder: at("plain", "shared"),
          sibling: at("plainX", "shared"),
        },
        "control, link": {
          links: [[at("wplain"), at("to-plain")]],
          entry: at("to-plain"),
          folder: at("wplain"),
          sibling: at("wplainX"),
        },
      }
      yield* Effect.promise(() =>
        Promise.all(
          Object.values(rows).map(async (row) => {
            await Promise.all([row.folder, row.sibling].map((folder) => fs.mkdir(folder, { recursive: true })))
            await Promise.all([row.folder, row.sibling].map((folder) => fs.writeFile(path.join(folder, "a.txt"), "a")))
            await Promise.all((row.links ?? []).map(([target, name]) => link(target, name)))
            if (row.session !== undefined) await fs.mkdir(row.session, { recursive: true })
          }),
        ),
      )
      const decided = yield* Effect.forEach(Object.entries(rows), ([name, row]) =>
        Effect.gen(function* () {
          yield* seed(l)
          return [
            name,
            {
              folder: yield* answer(path.join(row.folder, "a.txt")),
              sibling: yield* answer(path.join(row.sibling, "a.txt")),
            },
          ] as const
        }).pipe(
          provide(
            l,
            [directoriesDocument("user", [row.entry])],
            row.session === undefined
              ? []
              : [
                  Location.node.replace(
                    Layer.succeed(
                      Location.Service,
                      Location.Service.of(location({ directory: AbsolutePath.make(row.session) })),
                    ),
                  ),
                ],
          ),
        ),
      )
      expect(Object.fromEntries(decided)).toEqual({
        "relative, session folder with *": { folder: "ask", sibling: "ask" },
        "relative, session folder through a link named with *": { folder: "ask", sibling: "ask" },
        "relative, session folder with \\": { folder: "ask", sibling: "ask" },
        "link to a folder with ?": { folder: "ask", sibling: "ask" },
        "link to a folder with \\": { folder: "ask", sibling: "ask" },
        "control, relative": { folder: "allow", sibling: "ask" },
        "control, link": { folder: "allow", sibling: "ask" },
      })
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
      const state: {
        entries: Entry[]
        hold?: { readonly entered: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }
      } = {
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
      }).pipe(Effect.provide(AppNodeBuilder.build(LayerNode.group(nodes), [...replacements(l, [], config), reader])))
      expect(decided).toEqual({
        before: { a: "allow", b: "ask" },
        during: "ask",
        after: { a: "ask", b: "allow" },
      })
    }),
  )
})

// Rows the builder of permissions-6-p1 added for what the rows above leave open: the entries that add nothing, the set
// kept for a reading of the config, a link to a share, and `contains`.
describe("WorkingDirectories entries and contains", () => {
  /**
   * Runs `body` with the service over a config whose entries are `state.entries` at each reading, and gives back what it
   * gave with every log line written.
   */
  const using = <A>(
    l: Layout,
    state: { entries: Entry[] },
    body: (service: WorkingDirectories.Interface) => Effect.Effect<A>,
    more: LayerNode.Replacements = [],
  ) =>
    Effect.gen(function* () {
      const config = Layer.effect(
        Config.Service,
        Effect.gen(function* () {
          const test = yield* Config.Test
          return Config.Service.of({ ...test, entries: () => Effect.sync(() => state.entries) })
        }),
      ).pipe(Layer.provide(Config.testLayer()))
      const lines: { readonly level: string; readonly text: string }[] = []
      const value = yield* Effect.gen(function* () {
        yield* insertSession({ id: sessionID, directory: l.project, agent })
        return yield* WorkingDirectories.Service.use(body)
      }).pipe(
        Effect.provide(
          AppNodeBuilder.build(LayerNode.group([...nodes, WorkingDirectories.node]), [
            ...replacements(l, [], config),
            ...more,
          ]),
        ),
        Effect.provide(
          Logger.layer([
            Logger.make((entry) => void lines.push({ level: entry.logLevel, text: JSON.stringify(entry.message) })),
          ]),
        ),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
      )
      return { value, lines }
    })

  // A place in the session folder or the project is never asked about, so an entry there adds nothing and says nothing;
  // a name with a null byte names no folder and says so once, as does, on Windows, a name relative to a drive the
  // session folder is not on, which Windows would read from the server process's folder on that drive (class 3).
  // Mutations: drop the check of the project's folders (the project and its sub folder are listed); drop the null byte
  // check (the set fails); drop the drive check (the drive-relative entry is read from the process's folder).
  it.live("leaves out an entry in the project and one with a null byte", () =>
    Effect.gen(function* () {
      const l = yield* layout
      const sub = path.join(l.project, "sub")
      yield* Effect.promise(() => fs.mkdir(sub))
      // A drive that is not the session folder's: its folder on that drive is the process's to choose.
      const other = `${l.project[0]!.toUpperCase() === "Q" ? "R" : "Q"}:working`
      const result = yield* current(l, [
        directoriesDocument("user", [l.project, sub, "bad\0name", ...(win ? [other] : []), l.working]),
      ])
      expect(result.directories.map((item): string[] => [item.folder, item.source])).toEqual([[l.working, "config"]])
      expect({
        project: naming(result.lines, l.project).length,
        sub: naming(result.lines, sub),
        nul: result.lines.filter((line) => line.text.includes("null byte")).map((line) => line.level),
      }).toEqual({ project: 0, sub: [], nul: win ? ["Warn", "Warn"] : ["Warn"] })
    }),
  )

  // Added by the test gate of permissions-6-p1. A session in a sub folder of the project: a place anywhere in the
  // project's worktree is never asked about, so an entry naming the worktree or a folder in it beside the session folder
  // adds nothing and says nothing. Mutation: leave the worktree out of the project's folders (both entries are listed).
  it.live("leaves out an entry in the worktree beside a session in a sub folder", () =>
    Effect.gen(function* () {
      const l = yield* layout
      const session = path.join(l.project, "session")
      const beside = path.join(l.project, "beside")
      yield* Effect.promise(() => Promise.all([fs.mkdir(session), fs.mkdir(beside)]))
      const result = yield* using(
        l,
        { entries: [directoriesDocument("user", [l.project, beside, l.working])] },
        (service) => service.current(sessionID),
        [placed(session, l.project)],
      )
      expect(result.value.map((item): string => item.folder)).toEqual([l.working])
      expect([...naming(result.lines, l.project), ...naming(result.lines, beside)]).toEqual([])
    }),
  )

  // Added by the test gate of permissions-6-p1. Each real folder comes once, and a folder inside another working
  // directory is a folder of its own, so both are listed, parent first. Mutation: take a folder inside one already listed
  // for the same folder (the nested one is gone).
  it.live("lists a working directory inside another as its own", () =>
    Effect.gen(function* () {
      const l = yield* layout
      const nested = path.join(l.working, "nested")
      yield* Effect.promise(() => fs.mkdir(nested))
      const result = yield* using(
        l,
        { entries: [directoriesDocument("user", [l.working, nested, l.working])] },
        (service) => service.current(sessionID),
      )
      expect(result.value.map((item): string => item.folder)).toEqual([l.working, nested])
    }),
  )

  // An entry whose links do not end is refused for that reason, with a warning, and not taken for a folder that is not
  // there. Mutation: drop the check of where the entry leads (the loop is logged at debug as missing).
  it.live("refuses an entry whose links do not end with a warning", () =>
    Effect.gen(function* () {
      const l = yield* layout
      const loop = path.join(l.root, "loop-a")
      yield* Effect.promise(async () => {
        await link(path.join(l.root, "loop-b"), loop)
        await link(loop, path.join(l.root, "loop-b"))
      })
      const result = yield* current(l, [directoriesDocument("user", [loop, l.working])])
      expect(result.directories.map((item): string => item.folder)).toEqual([l.working])
      expect(result.lines.filter((line) => line.text.includes("links do not end")).map((line) => line.level)).toEqual([
        "Warn",
      ])
    }),
  )

  /** The Location of a session in `directory` whose project is `projectDirectory`. */
  const placed = (directory: string, projectDirectory: string) =>
    Location.node.replace(
      Layer.succeed(
        Location.Service,
        Location.Service.of(
          location(
            { directory: AbsolutePath.make(directory) },
            { projectDirectory: AbsolutePath.make(projectDirectory) },
          ),
        ),
      ),
    )

  // A worktree at the root of a drive is no folder of the project's for an entry: FileAccess asks about places outside
  // the session folder there. Mutation: drop the root check (the entry is taken for the project's and left out).
  it.live("keeps the working directories of a project at a drive root", () =>
    Effect.gen(function* () {
      const l = yield* layout
      const result = yield* using(
        l,
        { entries: [directoriesDocument("user", [l.working])] },
        (service) => service.current(sessionID),
        [placed(l.project, path.parse(l.project).root)],
      )
      expect(result.value.map((item): string => item.folder)).toEqual([l.working])
    }),
  )

  // The set is made once for a reading of the config, so a bad entry is logged once however many checks read it, and it
  // is made again when the config's entries change. Mutation: make the set at every check (the file is logged three
  // times, not twice).
  it.live("makes the set once for each reading of the config", () =>
    Effect.gen(function* () {
      const l = yield* layout
      const file = path.join(l.root, "a-file")
      yield* Effect.promise(() => fs.writeFile(file, "not a folder"))
      const state = { entries: [directoriesDocument("user", [file, l.working])] }
      const result = yield* using(l, state, (service) =>
        Effect.gen(function* () {
          const first = yield* service.current(sessionID)
          const second = yield* service.current(sessionID)
          state.entries = [directoriesDocument("user", [file, l.outside])]
          const changed = yield* service.current(sessionID)
          return [first, second, changed].map((set) => set.map((item): string => item.folder))
        }),
      )
      expect(result.value).toEqual([[l.working], [l.working], [l.outside]])
      expect(naming(result.lines, file)).toEqual(["Warn", "Warn"])
    }),
  )

  // Added by the test gate of permissions-6-p1. Two checks that meet a new reading of the config at the same moment make
  // the set once: the first holds the lock while it reads the disk, the second waits for it and takes its set, so the bad
  // entry is logged once. Without the lock the second starts while the first waits on the disk, every time. Mutation:
  // drop the lock (both make the set, and the file is logged twice).
  it.live("makes the set once for two checks at the same moment", () =>
    Effect.gen(function* () {
      const l = yield* layout
      const file = path.join(l.root, "a-file")
      yield* Effect.promise(() => fs.writeFile(file, "not a folder"))
      const result = yield* using(l, { entries: [directoriesDocument("user", [file, l.working])] }, (service) =>
        Effect.all([service.current(sessionID), service.current(sessionID)], { concurrency: "unbounded" }).pipe(
          Effect.map((sets) => sets.map((set) => set.map((item): string => item.folder))),
        ),
      )
      expect(result.value).toEqual([[l.working], [l.working]])
      expect(naming(result.lines, file)).toEqual(["Warn"])
    }),
  )

  // Added by the test gate of permissions-6-p2. The session's own part is made once for each list the session has, and
  // again when that list changes, so an entry that is no longer a folder is logged once over two checks, and once more
  // after the list changes. The list is written to the session's row, as the projection of `session.directories.updated`
  // writes it. Mutation: make the session part at every check (the file is logged three times).
  it.live("makes the session part once for each list the session has", () =>
    Effect.gen(function* () {
      const l = yield* layout
      const file = path.join(l.root, "a-file")
      yield* Effect.promise(() => fs.writeFile(file, "not a folder"))
      const lines: { readonly level: string; readonly text: string }[] = []
      const list = (directories: readonly string[]) =>
        Database.Service.use((database) =>
          database.db
            .update(SessionTable)
            .set({ directories: directories.map((folder) => AbsolutePath.make(folder)) })
            .where(eq(SessionTable.id, sessionID))
            .run()
            .pipe(Effect.orDie),
        )
      const sets = yield* Effect.gen(function* () {
        const service = yield* WorkingDirectories.Service
        yield* insertSession({ id: sessionID, directory: l.project, agent })
        yield* list([file, l.working])
        const first = yield* service.current(sessionID)
        const second = yield* service.current(sessionID)
        yield* list([file, l.outside])
        const changed = yield* service.current(sessionID)
        return [first, second, changed].map((set) => set.map((item): string => item.folder))
      }).pipe(
        Effect.provide(
          AppNodeBuilder.build(LayerNode.group([...nodes, WorkingDirectories.node]), replacements(l, [])),
        ),
        Effect.provide(
          Logger.layer([
            Logger.make((entry) => void lines.push({ level: entry.logLevel, text: JSON.stringify(entry.message) })),
          ]),
        ),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
      )
      expect(sets).toEqual([[l.working], [l.working], [l.outside]])
      expect(naming(lines, file)).toEqual(["Warn", "Warn"])
    }),
  )

  // A folder whose path a link leads to a share is not a working directory, and the share is not touched: reading it
  // connects (class 4). The link to a share needs the privilege to make a symbolic link. Mutation: drop the share check
  // of where the entry leads (the share's real path is read, and the entry is refused only after, for its spelling).
  describe.skipIf(!win || !canLinkFile)("a link to a share", () =>
    it.live("refuses an entry that a link leads to a share", () =>
      Effect.gen(function* () {
        const l = yield* layout
        const linked = path.join(l.root, "to-share")
        yield* Effect.promise(() => fs.symlink("\\\\127.0.0.1\\orbit-no-such-share$\\working", linked, "dir"))
        const recorded = recordedFileSystem()
        const result = yield* using(
          l,
          { entries: [directoriesDocument("user", [linked, l.working])] },
          (service) =>
            Effect.gen(function* () {
              return {
                current: yield* service.current(sessionID),
                // The same entry given to `set` is refused as a share, which a client shows. Mutation: refuse it with
                // another reason (this row reads that reason).
                refused: yield* service.set(sessionID, [linked]).pipe(
                  Effect.catchTag("Session.NotFoundError", Effect.die),
                  Effect.flip,
                  Effect.orDie,
                  Effect.map((error) => error.reason),
                ),
              }
            }),
          [FSUtil.node.replace(recorded.layer)],
        )
        expect(result.value.current.map((item): string => item.folder)).toEqual([l.working])
        expect(result.value.refused).toBe("share")
        expect(sharesTouched(recorded.touched)).toEqual([])
        expect(naming(result.lines, linked)).toEqual(["Warn"])
        // Refused for where its links lead, before the path is read whole: making the real path of a share opens it with
        // the platform's own call, which the recorded file system does not see (test gate of permissions-6-p1).
        expect(
          result.lines
            .filter((line) => line.text.includes('skipped: it leads to a network share"'))
            .map((line) => line.level),
        ).toEqual(["Warn"])
      }),
    ),
  )

  // `contains` is what accept-edits and the read-only allow will ask (permissions-7, permissions-8a): a place in a working
  // directory by its name or its real path, with every lead in a real one. Mutations: drop the lead check (the outward
  // row is true); compare only the folder as named (the real-path row is false); compare only the real folder (the named
  // row is false).
  it.live("contains a place by its folder or real folder, with every lead in a real folder", () =>
    Effect.gen(function* () {
      const l = yield* layout
      const alias = path.join(l.root, "alias")
      yield* Effect.promise(() => link(l.working, alias))
      const inside = path.join(l.working, "a.txt")
      const result = yield* using(l, { entries: [directoriesDocument("user", [alias])] }, (service) =>
        Effect.gen(function* () {
          return {
            named: yield* service.contains(sessionID, path.join(alias, "a.txt"), [inside]),
            real: yield* service.contains(sessionID, inside, []),
            outward: yield* service.contains(sessionID, path.join(alias, "out", "x"), [path.join(l.outside, "x")]),
            outside: yield* service.contains(sessionID, path.join(l.outside, "a.txt"), []),
          }
        }),
      )
      expect(result.value).toEqual({ named: true, real: true, outward: false, outside: false })
    }),
  )
})

// permissions-6-p2 (§2a A, §4.0 D3 to D8): the session's own list, set through `WorkingDirectories.set` on a server with
// the real runner, and observed through the runner's questions. Unlike a config entry, which is skipped alone, one entry
// that `set` refuses refuses the whole call: nothing is published and the old list stays.
describe("WorkingDirectories.set", () => {
  // Each row starts a server over a new git repository and runs scripted steps, as the rows of
  // session-working-directories.test.ts do, and takes their limit.
  const limit = CORE_STALL_LIMIT

  // T9 "wildcard rows" (D4 to D6, D13, ownership B3; class 4). A share or device spelling is refused before any disk
  // access, a name holding `*` or `?` (outside Windows also `\`) is refused as written, as it resolves and where it
  // really leads, and a name with a null byte or relative to another drive is refused as relative. The control, a plain
  // folder, is set and lifts the folder question. Mutations: remove the share check (a share is statted, or set); remove
  // the check of where an entry leads (the `~` link to `w*` is set); drop the `\` (the backslash row is set).
  it.live("set refuses share, device and wildcard entries before any disk access", () =>
    Effect.gen(function* () {
      const recorded = recordedFileSystem()
      const f = yield* family({ replace: [FSUtil.node.replace(recorded.layer)] })
      const at = (...parts: string[]) => path.join(f.root, ...parts)
      yield* Effect.promise(async () => {
        if (win) return
        // Where a name may hold the character, the folder is there, so only the refusal keeps it out.
        for (const name of ["w*", "w?", "w\\x"]) await fs.mkdir(at(name))
        await link(at("w*"), path.join(f.home, "to-star"))
      })
      const drive = f.working.slice(0, 2)
      const other = drive[0]!.toUpperCase() === "C" ? "D" : "C"
      const rows: ReadonlyArray<readonly [string, Reason]> = [
        ...(win
          ? ([
              [`\\\\localhost\\${drive[0]}$${f.working.slice(2)}`, "share"],
              [`\\\\?\\${f.working}`, "share"],
              [`\\\\.\\${f.working}`, "share"],
              ["\\\\orbit-test.invalid\\share\\working", "share"],
              [`${other}:working`, "relative"],
            ] as const)
          : ([
              ["\\\\orbit-test.invalid\\share\\working", "wildcard"],
              [at("w\\x"), "wildcard"],
              ["~/to-star", "wildcard"],
            ] as const)),
        [at("w*"), "wildcard"],
        [at("w?"), "wildcard"],
        [`${f.working}\u0000`, "relative"],
      ]
      const refused = yield* Effect.forEach(rows, ([entry]) =>
        Effect.gen(function* () {
          recorded.touched.length = 0
          const error = yield* f.set(f.sessionID, [entry]).pipe(Effect.flip)
          return {
            entry,
            reason: error.reason,
            shares: sharesTouched(recorded.touched),
            named: recorded.touched.filter((file) => /w[*?]/.test(file)),
          }
        }),
      )
      expect(refused).toEqual(rows.map(([entry, reason]) => ({ entry, reason, shares: [], named: [] })))
      expect(yield* f.events(f.sessionID, DIRECTORIES_EVENT)).toEqual([])
      yield* f.push(read("refused", path.join(f.working, "a.txt")), done("refused-done"))
      expect(askedFolders(yield* f.run("Read a.txt"))).toEqual([slashed(path.join(f.working, "*"))])

      // The control: the same folder named plainly is set, and a read in it is not asked about.
      yield* f.set(f.sessionID, [f.working])
      expect(yield* f.events(f.sessionID, DIRECTORIES_EVENT)).toHaveLength(1)
      yield* f.push(read("set", path.join(f.working, "b.txt")), done("set-done"))
      expect(yield* f.run("Read b.txt")).toEqual([])
    }),
    limit,
  )

  // T18's set row (D3; class 7). A folder that is not there, or a file, beside a valid folder refuses the whole call
  // with a typed error naming the entry: nothing is published, the old list stays, and the valid folder is still asked
  // about. Mutation: skip a bad entry and set the rest, as a config entry is skipped (the valid folder is no longer asked
  // about and a second event is written).
  it.live("set: failure matrix of an entry", () =>
    Effect.gen(function* () {
      const f = yield* family()
      const missing = path.join(f.root, "missing")
      const file = path.join(f.root, "a-file")
      // An entry whose links do not end is refused as not there, as a config entry is skipped (class 7).
      const loop = path.join(f.root, "loop-a")
      yield* Effect.promise(async () => {
        await fs.writeFile(file, "not a folder")
        await link(path.join(f.root, "loop-b"), loop)
        await link(loop, path.join(f.root, "loop-b"))
      })
      yield* f.set(f.sessionID, [f.outside])
      const rows = [
        [[missing, f.working], "missing", missing],
        [[f.working, file], "not-directory", file],
        [[f.working, loop], "missing", loop],
      ] as const
      const refused = yield* Effect.forEach(rows, ([entries]) =>
        f.set(f.sessionID, entries).pipe(
          Effect.flip,
          Effect.map((error) => ({ reason: error.reason, directory: error.directory, message: error.message })),
        ),
      )
      // The message a client shows names the entry and says why it was refused.
      const why = { missing: "it is not there", "not-directory": "it is not a folder" }
      expect([...refused]).toEqual(
        rows.map(([, reason, directory]) => ({
          reason,
          directory,
          message: `${directory} cannot be a working directory: ${why[reason]}`,
        })),
      )
      expect(yield* f.events(f.sessionID, DIRECTORIES_EVENT)).toHaveLength(1)
      yield* f.push(
        read("valid", path.join(f.working, "a.txt")),
        done("valid-done"),
        read("old", path.join(f.outside, "a.txt")),
        done("old-done"),
      )
      expect(askedFolders(yield* f.run("Read a.txt"))).toEqual([slashed(path.join(f.working, "*"))])
      expect(yield* f.run("Read the other a.txt")).toEqual([])
    }),
    limit,
  )

  // T13 (D7, D8, D4 of §7; class 3). A subagent reads its root's list at each check. The control: before any set, a
  // subagent's read in the folder is asked about. A set named on the subagent writes its root's list and leaves its own
  // row with none. Forced timing: the next subagent's read is held after it starts, the root sets the folder, and the
  // read, released, is not asked about. Mutation: read the child's own session instead of the root (the held read asks).
  it.live("a subagent sees its root's directories, including one set while it runs", () =>
    Effect.gen(function* () {
      const f = yield* family()
      yield* f.push(
        spawn("first", "Read a.txt"),
        read("first-read", path.join(f.working, "a.txt")),
        done("first-child-done"),
        done("first-done"),
      )
      const before = yield* f.run("Ask a subagent")
      expect(before.map((request) => [request.sessionID === f.sessionID, askedFolders([request])])).toEqual([
        [false, [slashed(path.join(f.working, "*"))]],
      ])
      const child = before[0]!.sessionID

      yield* f.set(child, [f.outside])
      expect(directoriesOf(yield* f.sessions().get(f.sessionID))).toEqual([f.outside])
      expect(directoriesOf(yield* f.sessions().get(child)) ?? []).toEqual([])
      expect(yield* f.events(child, DIRECTORIES_EVENT)).toEqual([])
      yield* f.push(read("root-read", path.join(f.outside, "a.txt")), done("root-done"))
      expect(yield* f.run("Read the other a.txt")).toEqual([])

      const held = yield* f.holdTool("Read", f.sessionID)
      yield* f.push(
        spawn("second", "Read b.txt"),
        read("second-read", path.join(f.working, "b.txt")),
        done("second-child-done"),
        done("second-done"),
      )
      const running = yield* f.run("Ask another subagent").pipe(Effect.forkChild)
      expect(yield* Deferred.await(held.entered).pipe(Effect.timeout(CORE_STALL_LIMIT - 10_000))).not.toBe(f.sessionID)
      yield* f.set(f.sessionID, [f.outside, f.working])
      yield* Deferred.succeed(held.release, undefined)
      expect(yield* Fiber.join(running)).toEqual([])
    }),
    limit,
  )

  // A `~` entry reads Orbit's home folder (`Global.Service`), as a session move does, not the process's: this server's
  // home is a folder of its own, and the folder under it is set and lifts the folder question. The control: before the
  // set, a read there is asked about. Mutation: read `~` from the process's home (`Global.Path.home`; the entry is not
  // there, and the set is refused as missing).
  it.live("set reads a ~ entry from Orbit's home folder", () =>
    Effect.gen(function* () {
      const f = yield* family()
      const folder = path.join(f.home, "tilde-working")
      yield* Effect.promise(async () => {
        await fs.mkdir(folder)
        await fs.writeFile(path.join(folder, "a.txt"), "in the home folder")
        await fs.writeFile(path.join(folder, "b.txt"), "in the home folder")
      })
      yield* f.push(read("before", path.join(folder, "a.txt")), done("before-done"))
      expect(askedFolders(yield* f.run("Read a.txt"))).toEqual([slashed(path.join(folder, "*"))])

      yield* f.set(f.sessionID, ["~/tilde-working"])
      expect(directoriesOf(yield* f.sessions().get(f.sessionID))).toEqual([folder])
      yield* f.push(read("after", path.join(folder, "b.txt")), done("after-done"))
      expect(yield* f.run("Read b.txt")).toEqual([])
    }),
    limit,
  )

  // Class 7: a session that is not there has no top-level session, so `set` fails with the typed not-found error and
  // publishes nothing, and its working directories are the config part alone (none here). The control: the top-level
  // session of the same server is set. Mutation: drop the check for a session that is not there (the walk is handed
  // nothing, and `set` and `current` die).
  it.live("set on a session that is not there fails as not found and writes nothing", () =>
    Effect.gen(function* () {
      const f = yield* family()
      const missing = Session.ID.make("ses_working_directories_missing")
      const result = yield* f.inSession(
        f.sessionID,
        WorkingDirectories.Service.use((service) =>
          Effect.gen(function* () {
            return {
              refused: yield* service.set(missing, [f.working]).pipe(Effect.flip),
              current: yield* service.current(missing),
            }
          }),
        ),
      )
      expect(result.refused).toMatchObject({ _tag: "Session.NotFoundError", sessionID: missing })
      expect(result.current).toEqual([])
      expect(yield* f.events(missing, DIRECTORIES_EVENT)).toEqual([])

      yield* f.set(f.sessionID, [f.working])
      expect(yield* f.events(f.sessionID, DIRECTORIES_EVENT)).toHaveLength(1)
    }),
    limit,
  )
})
