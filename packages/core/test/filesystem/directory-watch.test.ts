import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { writeFileSync } from "fs"
import { Deferred, Effect, Fiber, Layer, Stream } from "effect"
import { DirectoryWatch } from "@orbit/core/filesystem/directory-watch"
import { Watcher } from "@orbit/core/filesystem/watcher"
import { processNative } from "../fixture/native-watcher"
import { canLinkFile } from "../fixture/symlink"
import { withTempDir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)
const it = testEffect(Layer.empty)

const realLayer = Watcher.layer().pipe(
  Layer.provide(Layer.succeed(Watcher.Native, processNative(Watcher.binding, Watcher.backend()))),
)

// What a directory watch reports must not depend on the backend (Parcel on Linux and macOS, Bun's fs.watch on Windows), so
// each row runs the same operations on the one that the platform uses and holds it to what both do.
const IGNORE = ["node_modules", ".git", "**/{node_modules,.git}/**"]

// Parcel's inotify backend: a folder watch there ends once folders came into it, and its consumers watch again.
const inotify = Watcher.directoryMode() === "parcel" && Watcher.backend() === "inotify"

// Watches the folder, and returns what it reports as `type relative-path`, with a way to wait for what an operation did: a
// file made after the operation is heard after everything the operation caused, so the events before it are the operation's.
// A watch that ends is watched again, as a consumer does; `ends` counts the ends and `armed` the watches that were ready.
const watching = (folder: string, ignore: readonly string[] = IGNORE) =>
  Effect.gen(function* () {
    const service = yield* Watcher.Service
    const seen: string[] = []
    const counts = { ends: 0, armed: 0 }
    const first = yield* Deferred.make<void>()
    const once: Effect.Effect<void> = service
      .subscribe(
        { path: folder, type: "directory", ignore },
        Effect.sync(() => counts.armed++).pipe(Effect.andThen(Deferred.succeed(first, undefined))),
      )
      .pipe(
        Effect.flatMap(
          Stream.runForEach((item) => Effect.sync(() => seen.push(`${item.type} ${path.relative(folder, item.path)}`))),
        ),
        Effect.andThen(Effect.sync(() => counts.ends++)),
        Effect.andThen(Effect.suspend(() => once)),
      )
    const watch = yield* once.pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(first)
    // On inotify, waits for the end that folders made or moved in cause, and for the watch that follows it to be ready.
    // The row's time limit bounds the wait: a watch that never ends there fails the row.
    const settled = Effect.fnUntraced(function* (ends: number) {
      if (!inotify) return
      while (counts.ends <= ends || counts.armed <= counts.ends) yield* Effect.sleep("20 millis")
    })
    let marks = 0
    const after = Effect.fnUntraced(function* (operation: () => Promise<unknown>) {
      seen.length = 0
      yield* Effect.promise(operation)
      const mark = `mark-${marks++}.txt`
      yield* Effect.promise(() => Bun.write(path.join(folder, mark), "m"))
      // Any report of the mark: Parcel's inotify backend reports a file made just after its watch was made again as an
      // update (1 of 25 loaded runs). The row's time limit bounds the wait.
      while (!seen.includes(`create ${mark}`) && !seen.includes(`update ${mark}`)) yield* Effect.sleep("20 millis")
      // A mark of an earlier operation may still be told of (Windows tells of its data after its name).
      return [...new Set(seen)].filter((line) => !/ mark-\d+\.txt$/.test(line))
    })
    return { after, settled, counts, stop: Fiber.interrupt(watch) }
  })

describe("a directory watch reports the same on every backend", () => {
  it.live("a case-only rename is a delete of the old name and a create of the new one", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const watch = yield* watching(tmp.path)
        yield* watch.after(() => Bun.write(path.join(tmp.path, "b.txt"), "b"))
        const seen = yield* watch.after(() => fs.rename(path.join(tmp.path, "b.txt"), path.join(tmp.path, "B.txt")))
        expect(seen).toContain("delete b.txt")
        expect(seen).toContain("create B.txt")
        yield* watch.stop
      }).pipe(Effect.provide(realLayer)),
    ),
  )

  it.live("an ignored folder is not reported, nor what is in it, at any depth", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const watch = yield* watching(tmp.path)
        const seen = yield* watch.after(async () => {
          for (const file of ["node_modules/a.js", "pkg/node_modules/b.js", "x/.git/HEAD", "kept.txt"]) {
            await fs.mkdir(path.dirname(path.join(tmp.path, file)), { recursive: true })
            await Bun.write(path.join(tmp.path, file), "z")
          }
        })
        expect(seen).toContain("create kept.txt")
        expect(seen).toContain("create pkg")
        expect(seen.filter((line) => /node_modules|\.git/.test(line))).toEqual([])
        yield* watch.stop
      }).pipe(Effect.provide(realLayer)),
    ),
  )

  it.live("a change inside a folder is not an update of the folder", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const watch = yield* watching(tmp.path)
        const ends = watch.counts.ends
        const made = yield* watch.after(async () => {
          await fs.mkdir(path.join(tmp.path, "sub"))
          await Bun.write(path.join(tmp.path, "sub", "x.txt"), "x")
        })
        // The folder is reported; what was written in it at once may not be on inotify, whose watch then ends, and its
        // consumer reads the folder again once it watches again. A change after that is reported on every backend.
        expect(made).toContain("create sub")
        expect(made).not.toContain("update sub")
        yield* watch.settled(ends)
        const changed = yield* watch.after(() => Bun.write(path.join(tmp.path, "sub", "x.txt"), "xx"))
        expect(changed).toContain(`update ${path.join("sub", "x.txt")}`)
        expect(changed).not.toContain("update sub")
        const renamed = yield* watch.after(() => fs.rename(path.join(tmp.path, "sub"), path.join(tmp.path, "moved")))
        expect(renamed).toContain("delete sub")
        expect(renamed).toContain("create moved")
        expect(renamed).not.toContain("update moved")
        yield* watch.stop
      }).pipe(Effect.provide(realLayer)),
    ),
  )

  // A tree moved in with one rename: on inotify Parcel watched only its top folder, and an edit in a folder inside it was
  // never reported (the moved tree's inner folders were never watched). The watch ends, and the one that follows reads
  // the whole tree.
  it.live("a tree moved in is reported, and an edit in a folder inside it is reported after", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const folder = path.join(tmp.path, "watched")
        const staging = path.join(tmp.path, "staging", "agents")
        yield* Effect.promise(async () => {
          await fs.mkdir(folder)
          await Bun.write(path.join(staging, "team", "helper.md"), "one")
        })
        const watch = yield* watching(folder)
        const ends = watch.counts.ends
        const moved = yield* watch.after(() => fs.rename(staging, path.join(folder, "agents")))
        expect(moved).toContain("create agents")
        yield* watch.settled(ends)
        const edited = yield* watch.after(() => Bun.write(path.join(folder, "agents", "team", "helper.md"), "two"))
        expect(edited.filter((line) => line.endsWith(path.join("agents", "team", "helper.md"))).length).toBeGreaterThan(
          0,
        )
        yield* watch.stop
      }).pipe(Effect.provide(realLayer)),
    ),
  )

  // A junction needs no privilege on Windows (elsewhere it is made as a symlink); a symlink to a folder needs Developer
  // Mode or an elevated account there, and its row is skipped without one.
  for (const link of [
    { type: "junction" as const, skip: false },
    { type: "dir" as const, skip: !canLinkFile },
  ])
    (link.skip ? it.live.skip : it.live)(
      `a ${link.type} link to a folder outside is reported as itself, and nothing in what it points to is`,
      () =>
        withTempDir((tmp) =>
          Effect.gen(function* () {
            const folder = path.join(tmp.path, "watched")
            const outside = path.join(tmp.path, "outside")
            yield* Effect.promise(() => Promise.all([fs.mkdir(folder), fs.mkdir(outside)]))
            const watch = yield* watching(folder)
            const linked = yield* watch.after(() => fs.symlink(outside, path.join(folder, "link"), link.type))
            // Windows also tells of the link's data being written, as it does of a file's.
            expect(linked).toContain("create link")
            expect(linked.filter((line) => !line.endsWith(" link"))).toEqual([])
            const written = yield* watch.after(() => Bun.write(path.join(outside, "new-outside.txt"), "o"))
            expect(written).toEqual([])
            yield* watch.stop
          }).pipe(Effect.provide(realLayer)),
        ),
    )

  // A plugin folder: an install makes its node_modules, which is a change of the plugin, and what it puts in it is not.
  it.live("a plugin folder's node_modules is reported, and nothing in it or in a node_modules further down", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const watch = yield* watching(tmp.path, Watcher.pluginFolders)
        const seen = yield* watch.after(async () => {
          for (const file of ["node_modules/pkg/index.js", "node_modules/@scope/pkg/index.js", "sub/node_modules/b.js"])
            await Bun.write(path.join(tmp.path, file), "z")
        })
        expect(seen).toContain("create node_modules")
        expect(seen).toContain("create sub")
        expect(seen.filter((line) => line.includes("node_modules") && line !== "create node_modules")).toEqual([])
        yield* watch.stop
      }).pipe(Effect.provide(realLayer)),
    ),
  )
})

// Parcel's inotify backend never watches the folders inside a folder made or moved into a watch. The watch ends once the
// folders stop coming, once for a burst of them (an install, a checkout), and not for a file, a link or a folder that the
// ignore list leaves out, which Parcel does not report.
describe("an inotify folder watch that folders come into", () => {
  ;(inotify ? it.live : it.live.skip)(
    "ends once for a burst of folders, and not for a file, a link or an ignored folder",
    () =>
      withTempDir((tmp) =>
        Effect.gen(function* () {
          const watch = yield* watching(tmp.path)
          yield* watch.after(async () => {
            await Bun.write(path.join(tmp.path, "file.txt"), "f")
            await fs.symlink(tmp.path, path.join(tmp.path, "link"), "dir")
            await fs.mkdir(path.join(tmp.path, "node_modules", "pkg", "lib"), { recursive: true })
          })
          // Three times the time the watch waits for the folders to stop coming.
          yield* Effect.sleep("600 millis")
          expect(watch.counts.ends).toBe(0)
          yield* Effect.promise(async () => {
            for (let index = 0; index < 50; index++)
              await fs.mkdir(path.join(tmp.path, `burst-${index}`, "inner"), { recursive: true })
          })
          yield* watch.settled(0)
          yield* Effect.sleep("600 millis")
          expect(watch.counts).toEqual({ ends: 1, armed: 2 })
          yield* watch.stop
        }).pipe(Effect.provide(realLayer)),
      ),
  )
})

// Parcel keeps what it read of a folder by its path, whatever the ignore list: a watch made while another of the path is
// open takes what that one read. Two consumers watch one folder with different lists (a configured plugin folder and a
// plugin module's watch of it, or two plugins' watch of one skills folder); a tree moves in and both watches end. The
// first watches again at once, the second lets go of its old watch a second later: the first's new watch waits for it,
// and reads the tree itself. Before, it took the old one's tree, without the moved tree's folders, and never heard an
// edit in them (0 of 10 in a script).
describe("two inotify watches of one folder", () => {
  ;(inotify ? it.live : it.live.skip)("a watch made again while the other is let go of late reads the whole tree", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const folder = path.join(tmp.path, "watched")
        const staging = path.join(tmp.path, "staging", "agents")
        yield* Effect.promise(async () => {
          await fs.mkdir(folder)
          await Bun.write(path.join(staging, "team", "helper.md"), "one")
        })
        const service = yield* Watcher.Service
        // The second consumer, which takes a second for each update it is told of.
        const ready = yield* Deferred.make<void>()
        yield* service
          .subscribe({ path: folder, type: "directory", ignore: [".git"] }, Deferred.succeed(ready, undefined))
          .pipe(
            Effect.flatMap(Stream.runForEach(() => Effect.sleep("1 second"))),
            Effect.forkChild({ startImmediately: true }),
          )
        yield* Deferred.await(ready)
        const watch = yield* watching(folder)
        const ends = watch.counts.ends
        yield* watch.after(() => fs.rename(staging, path.join(folder, "agents")))
        yield* watch.settled(ends)
        // An edit that is not heard is made again; one that is never heard ends in the row's time limit.
        const edit = path.join("agents", "team", "helper.md")
        for (let index = 0; ; index++) {
          const seen = yield* watch.after(() => Bun.write(path.join(folder, edit), `edit ${index}`))
          if (seen.some((line) => line.endsWith(edit))) break
        }
        yield* watch.stop
      }).pipe(Effect.provide(realLayer)),
    ),
  )

  // The second watch is made the moment after the tree moved in, before the first ends: it takes the first's tree, which
  // has the moved folder but none inside it, and is told of nothing that would end it. The first's end ends it too.
  ;(inotify ? it.live : it.live.skip)(
    "a watch made while the other is about to end for a tree moved in ends with it",
    () =>
      withTempDir((tmp) =>
        Effect.gen(function* () {
          const folder = path.join(tmp.path, "watched")
          const staging = path.join(tmp.path, "staging", "agents")
          yield* Effect.promise(async () => {
            await fs.mkdir(folder)
            await Bun.write(path.join(staging, "team", "helper.md"), "one")
          })
          const first = yield* watching(folder, [".git"])
          yield* Effect.promise(() => fs.rename(staging, path.join(folder, "agents")))
          const second = yield* watching(folder)
          yield* second.settled(0)
          // An edit that is not heard is made again; one that is never heard ends in the row's time limit.
          const edit = path.join("agents", "team", "helper.md")
          for (let index = 0; ; index++) {
            const seen = yield* second.after(() => Bun.write(path.join(folder, edit), `edit ${index}`))
            if (seen.some((line) => line.endsWith(edit))) break
          }
          yield* first.stop
          yield* second.stop
        }).pipe(Effect.provide(realLayer)),
      ),
  )
})

// Orbit's own watch is ready when its subscribe answers: a file written in that turn is heard. The serial probe
// (test/serial/directory-ready.test.ts) holds the primitive to that under load; this row holds the watch built on it.
describe("a directory watch over Bun's fs.watch", () => {
  it.live("hears a file written in the turn its subscribe answers", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const native = yield* Watcher.makeNative(Watcher.binding, Watcher.backend(), "fs")
        for (let index = 0; index < 20; index++) {
          const folder = path.join(tmp.path, `ready-${index}`)
          yield* Effect.promise(() => fs.mkdir(folder))
          const heard: string[] = []
          const subscription = yield* native
            .subscribe({
              target: folder,
              type: "directory",
              ignore: [],
              publish: (update) => heard.push(path.basename(update.path)),
            })
            .pipe(Effect.tap(() => Effect.sync(() => writeFileSync(path.join(folder, "x.txt"), "x"))))
          // A file that is never heard ends in the row's time limit.
          while (!heard.includes("x.txt")) yield* Effect.sleep("20 millis")
          yield* Effect.promise(() => subscription!.unsubscribe())
        }
      }),
    ),
  )
})

// An install, a checkout or a build in a watched folder changes more files at once than Windows keeps for a watch, and it
// drops them all. The watch then compares the folder with what it knew, so the real file that follows the burst is heard,
// 6 of 10 times lost over fs.watch alone with 2000 files, and every time with 5000.
describe("a directory watch after a burst of changes in an ignored folder", () => {
  for (const count of [2000, 5000])
    it.live(`hears the real file that follows ${count} ignored files`, () =>
      withTempDir((tmp) =>
        Effect.gen(function* () {
          const service = yield* Watcher.Service
          yield* Effect.forEach(
            Array.from({ length: 10 }, (_, index) => index),
            (index) =>
              Effect.gen(function* () {
                const folder = path.join(tmp.path, `burst-${index}`)
                yield* Effect.promise(() => fs.mkdir(folder))
                const heard: string[] = []
                const ready = yield* Deferred.make<void>()
                const watch = yield* service
                  .subscribe({ path: folder, type: "directory", ignore: IGNORE }, Deferred.succeed(ready, undefined))
                  .pipe(
                    Effect.flatMap(
                      Stream.runForEach((item) => Effect.sync(() => heard.push(path.basename(item.path)))),
                    ),
                    Effect.forkChild({ startImmediately: true }),
                  )
                yield* Deferred.await(ready)
                const writer = Bun.spawn(
                  [
                    process.execPath,
                    path.join(import.meta.dir, "..", "fixture", "burst-writer.ts"),
                    folder,
                    String(count),
                  ],
                  { stdout: "ignore", stderr: "ignore" },
                )
                yield* Effect.promise(() => writer.exited)
                // A real file that is never heard ends in the row's time limit.
                while (!heard.includes("real.txt")) yield* Effect.sleep("20 millis")
                expect(heard.filter((name) => /^f\d+\.js$/.test(name))).toEqual([])
                yield* Fiber.interrupt(watch)
              }),
          )
        }).pipe(Effect.provide(realLayer)),
      ),
    )
})

// Windows tells a watch that it dropped its changes with one event that has no name, and the watch then walks the folder to find
// what changed. The walk lets the event loop run, so events come while it is under way. The system is the one thing that
// is stood in for here: the watch of Bun is replaced by one that says when to drop.
describe("a directory watch that is told the system dropped its changes", () => {
  type Listener = (event: string, name: string | null) => void
  const drive = (
    folder: string,
    options: { limit?: number; beforeWalk?: () => Promise<void>; ignore?: readonly string[] } = {},
  ) => {
    let listener: Listener = () => {}
    const seen: string[] = []
    // Every path the watch reads, as it gives it to the system, through the reads it makes of its own.
    const read: string[] = []
    const record = <A>(file: string, value: A) => {
      read.push(file)
      return value
    }
    let closes = 0
    const subscription = DirectoryWatch.make(
      folder,
      options.ignore ?? [],
      (update) => seen.push(`${update.type} ${path.relative(folder, update.path) || "."}`),
      undefined,
      {
        ...options,
        watch: (_directory, _options, next) => {
          listener = next
          return { close: () => void closes++, on: () => {} }
        },
        reads: {
          readdir: (file) => record(file, DirectoryWatch.systemReads.readdir(file)),
          readdirSync: (file) => record(file, DirectoryWatch.systemReads.readdirSync(file)),
          lstat: (file) => record(file, DirectoryWatch.systemReads.lstat(file)),
          lstatSync: (file) => record(file, DirectoryWatch.systemReads.lstatSync(file)),
        },
      },
    )
    return {
      seen,
      read,
      subscription,
      closes: () => closes,
      drop: () => listener("rename", null),
      tell: (event: "rename" | "change", name: string) => listener(event, name),
    }
  }
  // A folder with more entries than one batch of the walk.
  const many = async (folder: string, count = 700) => {
    await fs.mkdir(folder, { recursive: true })
    await Promise.all(Array.from({ length: count }, (_, index) => Bun.write(path.join(folder, `f${index}.txt`), "x")))
  }
  const until = (condition: () => boolean) =>
    Effect.gen(function* () {
      while (!condition()) yield* Effect.sleep("10 millis")
    })

  it.live("reports the folder as changed when the system drops its changes before the first look is over", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => many(tmp.path))
        const watch = drive(tmp.path)
        // The first look has just begun: there is nothing to compare with, and the folder as a whole is reported.
        watch.drop()
        yield* until(() => watch.seen.includes("update ."))
        expect(watch.seen.filter((line) => line.startsWith("create"))).toEqual([])
        yield* Effect.promise(() => watch.subscription.unsubscribe())
      }),
    ),
  )

  it.live("reports what changed while the system dropped its changes, and a change that comes during the walk", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => many(tmp.path))
        const watch = drive(tmp.path)
        watch.drop()
        yield* until(() => watch.seen.includes("update ."))
        watch.seen.length = 0
        // Made while the watch was told nothing, then the drop, and then a change that is told while the walk is under way.
        yield* Effect.promise(() => Bun.write(path.join(tmp.path, "dropped.txt"), "d"))
        watch.drop()
        yield* Effect.promise(() => Bun.write(path.join(tmp.path, "told.txt"), "t"))
        watch.tell("rename", "told.txt")
        yield* until(() => watch.seen.includes("create dropped.txt") && watch.seen.includes("create told.txt"))
        yield* Effect.promise(() => watch.subscription.unsubscribe())
      }),
    ),
  )

  it.live("walks again when the system drops its changes again during a walk", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => many(tmp.path, 20))
        let walks = 0
        let gate: (() => void) | undefined
        const held = new Promise<void>((resolve) => (gate = resolve))
        // The first look is not held, the walk after it is.
        const watch = drive(tmp.path, {
          beforeWalk: () => (++walks === 2 ? held : Promise.resolve()),
        })
        watch.drop()
        yield* until(() => watch.seen.includes("update ."))
        yield* Effect.promise(() => Bun.write(path.join(tmp.path, "first.txt"), "1"))
        watch.drop()
        yield* until(() => walks === 2)
        // Dropped once more while that walk is held, and a change made after the walk was told to begin.
        yield* Effect.promise(() => Bun.write(path.join(tmp.path, "second.txt"), "2"))
        watch.drop()
        gate?.()
        yield* until(() => walks === 3 && watch.seen.includes("create second.txt"))
        expect(watch.seen).toContain("create first.txt")
        yield* Effect.promise(() => watch.subscription.unsubscribe())
      }),
    ),
  )

  it.live("reports nothing after it is closed, whatever the walk was doing", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => many(tmp.path, 20))
        let walks = 0
        let gate: (() => void) | undefined
        const held = new Promise<void>((resolve) => (gate = resolve))
        const watch = drive(tmp.path, { beforeWalk: () => (++walks === 2 ? held : Promise.resolve()) })
        watch.drop()
        yield* until(() => watch.seen.includes("update ."))
        yield* Effect.promise(() => Bun.write(path.join(tmp.path, "late.txt"), "l"))
        watch.drop()
        yield* until(() => walks === 2)
        // Closed while the walk is held: what it finds is not reported, and nothing told afterwards is.
        yield* Effect.promise(() => watch.subscription.unsubscribe())
        const reported = watch.seen.length
        gate?.()
        yield* Effect.promise(() => Bun.sleep(300))
        watch.tell("rename", "late.txt")
        watch.drop()
        yield* Effect.promise(() => Bun.sleep(100))
        expect({ reported: watch.seen.length, closes: watch.closes() }).toEqual({ reported, closes: 1 })
      }),
    ),
  )

  it.live("reports the folder as changed as a whole, without waiting for a walk, when it is over the limit", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => many(tmp.path, 20))
        const watch = drive(tmp.path, { limit: 5 })
        watch.drop()
        yield* until(() => watch.seen.includes("update ."))
        watch.seen.length = 0
        yield* Effect.promise(() => Bun.write(path.join(tmp.path, "later.txt"), "l"))
        watch.drop()
        // At once, in the turn of the event: no walk has to be waited for.
        expect(watch.seen).toEqual(["update ."])
        yield* Effect.promise(() => watch.subscription.unsubscribe())
      }),
    ),
  )

  it.live("compares again, and reports what changed, once the folder came under the limit", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => many(tmp.path, 20))
        let walks = 0
        const watch = drive(tmp.path, { limit: 5, beforeWalk: async () => void walks++ })
        watch.drop()
        yield* until(() => walks === 1 && watch.seen.includes("update ."))
        // Down to 3 entries: the walk that follows the next drop finds the folder under the limit.
        yield* Effect.promise(() =>
          Promise.all(Array.from({ length: 17 }, (_, index) => fs.rm(path.join(tmp.path, `f${index + 3}.txt`)))),
        )
        watch.drop()
        yield* until(() => walks === 2 && watch.seen.filter((line) => line === "update .").length === 3)
        watch.seen.length = 0
        yield* Effect.promise(() => Bun.write(path.join(tmp.path, "after.txt"), "a"))
        watch.drop()
        yield* until(() => walks === 3 && watch.seen.includes("create after.txt"))
        expect(watch.seen).toEqual(["create after.txt"])
        yield* Effect.promise(() => watch.subscription.unsubscribe())
      }),
    ),
  )

  // A link may point outside the folder, to another host (a share, which a stat opens a connection to and signs in to),
  // or to the folder itself. The walk records it as an entry, and never lists or stats what it points to.
  for (const link of [
    { type: "junction" as const, skip: false },
    { type: "dir" as const, skip: !canLinkFile },
  ])
    (link.skip ? it.live.skip : it.live)(
      `never reads through a ${link.type} link to a folder outside, or to the folder itself`,
      () =>
        withTempDir((tmp) =>
          Effect.gen(function* () {
            const folder = path.join(tmp.path, "watched")
            const outside = path.join(tmp.path, "outside")
            yield* Effect.promise(async () => {
              await many(folder, 20)
              await many(outside, 20)
              await fs.symlink(outside, path.join(folder, "link"), link.type)
              await fs.symlink(folder, path.join(folder, "loop"), link.type)
            })
            const started = performance.now()
            const watch = drive(folder)
            // The first look ends, and the system drops its changes after it: the walk compares.
            watch.drop()
            yield* until(() => watch.seen.includes("update ."))
            const looked = performance.now() - started
            yield* Effect.promise(async () => {
              await Bun.write(path.join(outside, "new-outside.txt"), "o")
              await Bun.write(path.join(folder, "mark.txt"), "m")
            })
            watch.drop()
            yield* until(() => watch.seen.includes("create mark.txt"))
            // Paths as the watch gives them to the system: one through a link starts with the link's own path.
            const through = [path.join(folder, "link"), path.join(folder, "loop")].map((file) => file + path.sep)
            expect(watch.read.filter((file) => through.some((prefix) => file.startsWith(prefix)))).toEqual([])
            expect(watch.seen.filter((line) => line.includes("link") || line.includes("loop"))).toEqual([])
            expect(looked).toBeLessThan(LOOK_MS)
            yield* Effect.promise(() => watch.subscription.unsubscribe())
          }),
        ),
    )

  // A plugin folder with an install in it: the walk lists node_modules, which is watched, and reads nothing in it.
  it.live("does not read what a plugin folder's node_modules holds", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await many(path.join(tmp.path, "src"), 20)
          await many(path.join(tmp.path, "node_modules", "pkg"), 20)
          await many(path.join(tmp.path, "node_modules", "@scope", "pkg"), 20)
        })
        const watch = drive(tmp.path, { ignore: Watcher.pluginFolders })
        watch.drop()
        yield* until(() => watch.seen.includes("update ."))
        yield* Effect.promise(() => Bun.write(path.join(tmp.path, "src", "made.txt"), "m"))
        watch.drop()
        yield* until(() => watch.seen.includes(`create ${path.join("src", "made.txt")}`))
        const modules = path.join(tmp.path, "node_modules")
        expect(watch.read.filter((file) => file.startsWith(modules + path.sep))).toEqual([])
        expect(watch.read).toContain(modules)
        yield* Effect.promise(() => watch.subscription.unsubscribe())
      }),
    ),
  )

  // Windows answers EPERM, not "not there", for a path that is being deleted while a handle on it is still open (CI run
  // 48886470889: `config/reload.test.ts` "hears an edit in .orbit after it was removed and made again" failed on the
  // EPERM that the watch's event read of `.orbit\orbit.json` threw). Such a path is going: its event is a delete, and a
  // change of it is nothing, as a walk takes a read that fails. The read fails here on every run. Mutation: let the
  // read's error out of the event (the first `tell` throws EPERM).
  it.live("takes a path whose read fails while it is deleted as not there", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const going = path.join(tmp.path, "going.txt")
        yield* Effect.promise(() => Bun.write(going, "g"))
        let listener: (event: string, name: string | null) => void = () => {}
        const seen: string[] = []
        const subscription = DirectoryWatch.make(
          tmp.path,
          [],
          (update) => seen.push(`${update.type} ${path.relative(tmp.path, update.path)}`),
          undefined,
          {
            watch: (_directory, _options, next) => {
              listener = next
              return { close: () => {}, on: () => {} }
            },
            reads: {
              ...DirectoryWatch.systemReads,
              lstatSync: (file) => {
                if (file === going)
                  throw Object.assign(new Error(`EPERM: operation not permitted, lstat '${file}'`), { code: "EPERM" })
                return DirectoryWatch.systemReads.lstatSync(file)
              },
            },
          },
        )
        listener("change", "going.txt")
        listener("rename", "going.txt")
        expect(seen).toEqual(["delete going.txt"])
        yield* Effect.promise(() => subscription.unsubscribe())
      }),
    ),
  )

  // A stat follows a link to what it points to, which is not there; the watch looks at the link's own entry, which is.
  it.live("tells a link to nothing as an entry that is there, from its event and from a walk", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const folder = path.join(tmp.path, "watched")
        const nothing = path.join(tmp.path, "nothing")
        yield* Effect.promise(() => many(folder, 20))
        const watch = drive(folder)
        watch.drop()
        yield* until(() => watch.seen.includes("update ."))
        yield* Effect.promise(() => fs.symlink(nothing, path.join(folder, "told"), "junction"))
        watch.tell("rename", "told")
        expect(watch.seen).toContain("create told")
        yield* Effect.promise(async () => {
          await fs.symlink(nothing, path.join(folder, "walked"), "junction")
          await Bun.write(path.join(folder, "mark.txt"), "m")
        })
        watch.drop()
        yield* until(() => watch.seen.includes("create mark.txt"))
        expect(watch.seen).toContain("create walked")
        expect(watch.seen.filter((line) => line.startsWith("delete"))).toEqual([])
        yield* Effect.promise(() => watch.subscription.unsubscribe())
      }),
    ),
  )

  // What a folder held goes with it: made again, while the system dropped its changes, what it holds is new.
  it.live("reports what a folder holds as made, when it was removed and made again", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await many(tmp.path, 20)
          await Bun.write(path.join(tmp.path, "sub", "inner", "a.txt"), "a")
        })
        const watch = drive(tmp.path)
        watch.drop()
        yield* until(() => watch.seen.includes("update ."))
        yield* Effect.promise(() => fs.rm(path.join(tmp.path, "sub"), { recursive: true }))
        watch.tell("rename", "sub")
        expect(watch.seen).toContain("delete sub")
        watch.seen.length = 0
        yield* Effect.promise(() => Bun.write(path.join(tmp.path, "sub", "inner", "a.txt"), "a"))
        watch.drop()
        const inner = path.join("sub", "inner", "a.txt")
        // A comparison reports all it found in one turn.
        yield* until(() => watch.seen.includes("create sub"))
        expect(watch.seen.toSorted()).toEqual(
          ["create sub", `create ${path.join("sub", "inner")}`, `create ${inner}`].toSorted(),
        )
        yield* Effect.promise(() => watch.subscription.unsubscribe())
      }),
    ),
  )

  // What a folder held goes with it when it becomes a file: the comparison after that has nothing of it to report.
  it.live("forgets what a folder held when it is replaced by a file of the same name", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await many(tmp.path, 20)
          await Bun.write(path.join(tmp.path, "sub", "x.txt"), "x")
        })
        const watch = drive(tmp.path)
        watch.drop()
        yield* until(() => watch.seen.includes("update ."))
        yield* Effect.promise(async () => {
          await fs.rm(path.join(tmp.path, "sub"), { recursive: true })
          await Bun.write(path.join(tmp.path, "sub"), "now a file")
        })
        // The one event that is told: the name `sub` changed. That of its file is among those the system dropped.
        watch.tell("rename", "sub")
        expect(watch.seen.at(-1)).toBe("create sub")
        watch.seen.length = 0
        yield* Effect.promise(() => Bun.write(path.join(tmp.path, "mark.txt"), "m"))
        watch.drop()
        yield* until(() => watch.seen.includes("create mark.txt"))
        expect(watch.seen).toEqual(["create mark.txt"])
        yield* Effect.promise(() => watch.subscription.unsubscribe())
      }),
    ),
  )

  // A link to a share: a stat of it opens a connection to the host, which for an address that answers nothing takes tens
  // of seconds, and signs in to one that does. The watch never looks past the link's own entry. Windows only, where the
  // spelling names a share, and only for an account that may make a symlink.
  ;(process.platform !== "win32" || !canLinkFile ? it.live.skip : it.live)(
    "never reads through a link to a share, and looks at the folder and at the link's event at once",
    () =>
      withTempDir((tmp) =>
        Effect.gen(function* () {
          const folder = path.join(tmp.path, "watched")
          const link = path.join(folder, "share")
          yield* Effect.promise(async () => {
            await many(folder, 20)
            await fs.symlink("\\\\192.0.2.1\\x", link, "dir")
          })
          const started = performance.now()
          const watch = drive(folder)
          watch.drop()
          yield* until(() => watch.seen.includes("update ."))
          const looked = performance.now() - started
          const told = performance.now()
          watch.tell("change", "share")
          const heard = performance.now() - told
          expect(watch.seen).toContain("update share")
          expect(watch.read.filter((file) => file.startsWith(link + path.sep))).toEqual([])
          expect({ looked: looked < LOOK_MS, heard: heard < LOOK_MS }).toEqual({ looked: true, heard: true })
          yield* Effect.promise(() => watch.subscription.unsubscribe())
        }),
      ),
  )
})

// A link loop held the first look for more than 120 s when the walk followed links; a folder of 20 entries is looked at in
// milliseconds.
const LOOK_MS = 5000

// A folder of tens of thousands of entries must not stop the process while it is looked at: walked in one go, 20,000 files
// stopped the event loop for 0.74 s and 99,000 for 4 s. The longest gap between two turns of a timer is measured while the
// watch makes its first look and then compares after the system dropped its changes.
describe("a directory watch of a large folder", () => {
  it.live("lets the event loop run while it looks at the folder", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const writer = Bun.spawn(
          [process.execPath, path.join(import.meta.dir, "..", "fixture", "tree-writer.ts"), tmp.path, String(FILES)],
          { stdout: "ignore", stderr: "ignore" },
        )
        yield* Effect.promise(() => writer.exited)
        let longest = 0
        let last = performance.now()
        const timer = setInterval(() => {
          const now = performance.now()
          longest = Math.max(longest, now - last)
          last = now
        }, 5)
        const seen: string[] = []
        let listener: (event: string, name: string | null) => void = () => {}
        const subscription = DirectoryWatch.make(tmp.path, [], (update) => seen.push(update.type), undefined, {
          watch: (_directory, _options, next) => {
            listener = next
            return { close: () => {}, on: () => {} }
          },
        })
        // The first look: told to compare at once, it reports the folder as changed when the look is over.
        listener("rename", null)
        while (!seen.includes("update")) yield* Effect.sleep("10 millis")
        seen.length = 0
        yield* Effect.promise(() => Bun.write(path.join(tmp.path, "made.txt"), "m"))
        listener("rename", null)
        while (!seen.includes("create")) yield* Effect.sleep("10 millis")
        clearInterval(timer)
        yield* Effect.promise(() => subscription.unsubscribe())
        console.error(`longest stall of the event loop: ${longest.toFixed(0)} ms for ${FILES} files`)
        expect(longest).toBeLessThan(STALL_MS)
      }),
    ),
  )

  // An install, a build or a checkout tells of thousands of files one event each, which the system hands over many at a
  // time. Each event costs the watch what it knows of that one path, not a look at every entry it knows of.
  for (const row of [
    { name: "deleted", change: (file: string) => fs.rm(file) },
    { name: "made", change: (file: string) => Bun.write(file + ".new", "n") },
  ])
    it.live(`lets the event loop run while it is told of ${CHANGES} files ${row.name} in it`, () =>
      withTempDir((tmp) =>
        Effect.gen(function* () {
          const writer = Bun.spawn(
            [process.execPath, path.join(import.meta.dir, "..", "fixture", "tree-writer.ts"), tmp.path, String(FILES)],
            { stdout: "ignore", stderr: "ignore" },
          )
          yield* Effect.promise(() => writer.exited)
          const seen: string[] = []
          let listener: (event: string, name: string | null) => void = () => {}
          const subscription = DirectoryWatch.make(tmp.path, [], (update) => seen.push(update.type), undefined, {
            watch: (_directory, _options, next) => {
              listener = next
              return { close: () => {}, on: () => {} }
            },
          })
          listener("rename", null)
          while (!seen.includes("update")) yield* Effect.sleep("10 millis")
          // Every other file of one folder, so the folder still holds thousands of entries.
          const names = Array.from({ length: CHANGES }, (_, index) => path.join("d0", `f${index * 4}.txt`))
          yield* Effect.promise(() => Promise.all(names.map((name) => row.change(path.join(tmp.path, name)))))
          const told = names.map((name) => (row.name === "made" ? name + ".new" : name))
          let longest = 0
          let last = performance.now()
          const timer = setInterval(() => {
            const now = performance.now()
            longest = Math.max(longest, now - last)
            last = now
          }, 5)
          const started = performance.now()
          for (let from = 0; from < told.length; from += EVENTS_AT_ONCE) {
            for (const name of told.slice(from, from + EVENTS_AT_ONCE)) listener("rename", name)
            yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)))
          }
          const took = performance.now() - started
          clearInterval(timer)
          yield* Effect.promise(() => subscription.unsubscribe())
          console.error(
            `longest stall of the event loop: ${longest.toFixed(0)} ms, ${took.toFixed(0)} ms in all, for ${CHANGES} files ${row.name} in ${FILES}`,
          )
          expect(seen.filter((type) => type === (row.name === "made" ? "create" : "delete")).length).toBe(CHANGES)
          expect(longest).toBeLessThan(STALL_MS)
        }),
      ),
    )
})

// Windows refuses to read an entry that is being deleted (EPERM), and a folder removed with what it holds is told of entry
// by entry while they are (CI, run 48961565377: `config/reload.test.ts` failed with "EPERM: operation not permitted, lstat
// '…\.orbit\orbit.jsonc'" thrown from the watch's event). The read of the system is stood in for, refusing as Windows does
// for the one entry; the watch reports it as gone, as its walk does, and goes on with the next event.
describe("a directory watch told of an entry that Windows is deleting", () => {
  it.live("reports the entry as deleted, and throws nothing from the system's event", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const deleting = path.join(tmp.path, "orbit.jsonc")
        yield* Effect.promise(() => Bun.write(deleting, "{}"))
        yield* Effect.promise(() => Bun.write(path.join(tmp.path, "kept.txt"), "k"))
        const refused = Object.assign(new Error(`EPERM: operation not permitted, lstat '${deleting}'`), {
          code: "EPERM",
        })
        const seen: string[] = []
        let listener: (event: string, name: string | null) => void = () => {}
        const subscription = DirectoryWatch.make(
          tmp.path,
          [],
          (update) => seen.push(`${update.type} ${path.basename(update.path)}`),
          undefined,
          {
            watch: (_directory, _options, next) => {
              listener = next
              return { close: () => {}, on: () => {} }
            },
            reads: {
              ...DirectoryWatch.systemReads,
              lstatSync: (file) => {
                if (file === deleting) throw refused
                return DirectoryWatch.systemReads.lstatSync(file)
              },
            },
          },
        )
        expect(() => listener("change", "orbit.jsonc")).not.toThrow()
        expect(() => listener("rename", "orbit.jsonc")).not.toThrow()
        listener("change", "kept.txt")
        expect(seen).toEqual(["delete orbit.jsonc", "update kept.txt"])
        yield* Effect.promise(() => subscription.unsubscribe())
      }),
    ),
  )
})

// How many changes the rows above make, and how many events the system hands over at once: a buffer of 64 KB holds about
// a thousand.
const CHANGES = 3000
const EVENTS_AT_ONCE = 1000

const FILES = 20_000
// A walk that does not let the event loop run stops it for most of a second at this size; measured here: 7 to 12 ms, and
// at most 90 ms with CI's load (4 CPUs, two test workers, coverage, four busy loops). The rows of many changes stopped it
// for up to 1.2 s a batch when each event looked at every known entry or listed its folder again; now at most 52 ms, and
// 106 ms with CI's load.
const STALL_MS = 250
