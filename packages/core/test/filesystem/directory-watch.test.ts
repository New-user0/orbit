import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Deferred, Effect, Fiber, Layer, Stream } from "effect"
import { DirectoryWatch } from "@orbit/core/filesystem/directory-watch"
import { Watcher } from "@orbit/core/filesystem/watcher"
import { processNative } from "../fixture/native-watcher"
import { withTempDir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

setDefaultTimeout(60_000)
const it = testEffect(Layer.empty)

const realLayer = Watcher.layer().pipe(
  Layer.provide(Layer.succeed(Watcher.Native, processNative(Watcher.binding, Watcher.backend()))),
)

// What a directory watch reports must not depend on the backend (Parcel on Linux and macOS, Bun's fs.watch on Windows), so
// each row runs the same operations on the one that the platform uses and holds it to what both do.
const IGNORE = ["node_modules", ".git", "**/{node_modules,.git}/**"]

// Watches the folder, and returns what it reports as `type relative-path`, with a way to wait for what an operation did: a
// file made after the operation is heard after everything the operation caused, so the events before it are the operation's.
const watching = (folder: string) =>
  Effect.gen(function* () {
    const service = yield* Watcher.Service
    const seen: string[] = []
    const ready = yield* Deferred.make<void>()
    const watch = yield* service
      .subscribe({ path: folder, type: "directory", ignore: IGNORE }, Deferred.succeed(ready, undefined))
      .pipe(
        Effect.flatMap(
          Stream.runForEach((item) => Effect.sync(() => seen.push(`${item.type} ${path.relative(folder, item.path)}`))),
        ),
        Effect.forkChild({ startImmediately: true }),
      )
    yield* Deferred.await(ready)
    let marks = 0
    const after = Effect.fnUntraced(function* (operation: () => Promise<unknown>) {
      seen.length = 0
      yield* Effect.promise(operation)
      const mark = `mark-${marks++}.txt`
      yield* Effect.promise(() => Bun.write(path.join(folder, mark), "m"))
      // The row's time limit bounds the wait.
      while (!seen.includes(`create ${mark}`)) yield* Effect.sleep("20 millis")
      return [...new Set(seen)].filter((line) => !line.endsWith(mark))
    })
    return { after, stop: Fiber.interrupt(watch) }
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
        const made = yield* watch.after(async () => {
          await fs.mkdir(path.join(tmp.path, "sub"))
          await Bun.write(path.join(tmp.path, "sub", "x.txt"), "x")
        })
        expect(made).toContain("create sub")
        expect(made).toContain("create sub/x.txt".split("/").join(path.sep))
        expect(made).not.toContain("update sub")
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
                    Effect.flatMap(Stream.runForEach((item) => Effect.sync(() => heard.push(path.basename(item.path))))),
                    Effect.forkChild({ startImmediately: true }),
                  )
                yield* Deferred.await(ready)
                const writer = Bun.spawn(
                  [process.execPath, path.join(import.meta.dir, "..", "fixture", "burst-writer.ts"), folder, String(count)],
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
  const drive = (folder: string, options: { limit?: number; beforeWalk?: () => Promise<void> } = {}) => {
    let listener: Listener = () => {}
    const seen: string[] = []
    let closes = 0
    const subscription = DirectoryWatch.make(
      folder,
      [],
      (update) => seen.push(`${update.type} ${path.relative(folder, update.path) || "."}`),
      undefined,
      {
        ...options,
        watch: (_directory, _options, next) => {
          listener = next
          return { close: () => void closes++, on: () => {} }
        },
      },
    )
    return {
      seen,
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

  it.live("reports the folder as changed as a whole, without walking it, when it is over the limit", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => many(tmp.path, 20))
        const watch = drive(tmp.path, { limit: 5 })
        watch.drop()
        yield* until(() => watch.seen.includes("update ."))
        watch.seen.length = 0
        yield* Effect.promise(() => Bun.write(path.join(tmp.path, "later.txt"), "l"))
        watch.drop()
        // At once, in the turn of the event: nothing is walked, so nothing has to be waited for.
        expect(watch.seen).toEqual(["update ."])
        yield* Effect.promise(() => watch.subscription.unsubscribe())
      }),
    ),
  )
})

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
})

const FILES = 20_000
// A walk that does not let the event loop run stops it for most of a second at this size; measured here: 7 to 12 ms.
const STALL_MS = 250
