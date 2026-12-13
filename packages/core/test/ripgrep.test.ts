import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Exit, Layer, Sink, Stream } from "effect"
import { ChildProcessSpawner } from "effect/unstable/process"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Environment } from "@orbit/core/environment/index"
import { Location } from "@orbit/core/location"
import { Ripgrep } from "@orbit/core/ripgrep"
import { RelativePath } from "@orbit/core/schema"
import { tmpdir, tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { tempLocationLayer } from "./fixture/location"
import { hostEnvironmentLayer } from "./fixture/environment"

const it = testEffect(AppNodeBuilder.build(Ripgrep.node, [Location.node.replace(tempLocationLayer)]))

describe("Ripgrep", () => {
  for (const hidden of [undefined, false, true]) {
    for (const limit of hidden === false ? [1, 10] : [10]) {
      it.live(`glob honors hidden=${hidden} before limit=${limit}`, () =>
        Effect.gen(function* () {
          const tmp = yield* tmpdirScoped()
          yield* Effect.promise(() =>
            Promise.all(
              ["src/visible.ts", ".hidden.ts", "src/.hidden.ts", ".hidden/nested.ts", ".git/config.ts"].map((file) =>
                Bun.write(path.join(tmp.path, file), "needle\n"),
              ),
            ),
          )
          const ripgrep = yield* Ripgrep.Service
          const files = yield* ripgrep.glob({
            cwd: tmp.path,
            pattern: "**/*.ts",
            limit,
            ...(hidden === undefined ? {} : { hidden }),
          })

          expect(files.map((item) => item.path).sort()).toEqual(
            // Hidden files are listed unless the call says `hidden: false`.
            (hidden === false
              ? ["src/visible.ts"]
              : [".hidden.ts", ".hidden/nested.ts", "src/.hidden.ts", "src/visible.ts"]
            ).map((file) => RelativePath.make(file)),
          )
        }),
      )
    }
  }

  it.live("globs files as an array", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => fs.mkdir(path.join(tmp.path, "src")))
          yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, "src", "match.ts"), "needle\n"))

          const ripgrep = yield* Ripgrep.Service
          const result = yield* ripgrep.glob({ cwd: tmp.path, pattern: "**/*.ts", limit: 10 })
          expect(result.map((item) => item.path)).toEqual([RelativePath.make("src/match.ts")])
        }),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )

  it.live("greps files with include filtering", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => fs.mkdir(path.join(tmp.path, "src")))
          yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, "src", "match.ts"), "needle\n"))
          yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, "src", "skip.txt"), "needle\n"))

          const ripgrep = yield* Ripgrep.Service
          const result = yield* ripgrep.grep({
            cwd: tmp.path,
            pattern: "needle",
            include: "*.ts",
            limit: 10,
          })
          expect(result).toHaveLength(1)
          expect(result[0]?.entry.path).toBe(RelativePath.make("src/match.ts"))
          expect(result[0]?.submatches[0]?.text).toBe("needle")
        }),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )

  // A grep limit counts matches, so it leaves room for each match's context rows: a limit of 1 with one line on each side
  // answers with three rows. Mutations: ignore the limit (all nine rows); count context rows against it (one row).
  it.live("a grep limit leaves room for each match's context rows", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* Effect.promise(() =>
        Bun.write(path.join(tmp.path, "a.txt"), "x\nneedle 1\nx\nx\nneedle 2\nx\nx\nneedle 3\nx\n"),
      )
      const ripgrep = yield* Ripgrep.Service
      const rows = yield* ripgrep.grep({ cwd: tmp.path, pattern: "needle", limit: 1, before: 1, after: 1 })
      expect(rows.map((row) => row.line)).toEqual([1, 2, 3])
    }),
  )

  it.live("keeps ignored files out of catch-all find results", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => fs.mkdir(path.join(tmp.path, "node_modules", "pkg"), { recursive: true }))
          yield* Effect.promise(() => fs.mkdir(path.join(tmp.path, "src")))
          yield* Effect.promise(() => Bun.$`git init -q ${tmp.path}`)
          yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, ".gitignore"), "node_modules/\n"))
          yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, "node_modules", "pkg", "index.js"), "ignored\n"))
          yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, "src", "index.js"), "included\n"))

          const ripgrep = yield* Ripgrep.Service
          const files = yield* ripgrep.find({ cwd: tmp.path, pattern: "*", limit: 10 })
          expect(files.map((item) => item.path)).toContain(RelativePath.make("src/index.js"))
          expect(files.map((item) => item.path)).not.toContain(RelativePath.make("node_modules/pkg/index.js"))
        }),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )

  it.live("never includes git metadata", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => fs.mkdir(path.join(tmp.path, ".orbit")))
          yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, ".orbit", "config"), "needle\n"))
          yield* Effect.promise(() => fs.mkdir(path.join(tmp.path, ".git")))
          yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, ".git", "config"), "needle\n"))
          const ripgrep = yield* Ripgrep.Service

          const files = yield* ripgrep.find({ cwd: tmp.path, pattern: "**/*", limit: 10 })
          expect(files.map((item) => item.path)).toContain(RelativePath.make(".orbit/config"))
          expect(files.map((item) => item.path)).not.toContain(RelativePath.make(".git/config"))

          const observed: string[] = []
          const limited = yield* ripgrep.find({
            cwd: tmp.path,
            pattern: "**/*",
            limit: 1,
            onEntry: (entry) => Effect.sync(() => observed.push(entry.path)),
          })
          expect(observed).toEqual(limited.map((item) => item.path))

          const matches = yield* ripgrep.grep({ cwd: tmp.path, pattern: "needle", include: "config", limit: 10 })
          expect(matches.map((item) => item.entry.path)).toContain(RelativePath.make(".orbit/config"))
          expect(matches.map((item) => item.entry.path)).not.toContain(RelativePath.make(".git/config"))
        }),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )

  it.live("excludes protected directory trees from catch-all find results", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => fs.mkdir(path.join(tmp.path, "Pictures")))
          yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, "Pictures", "private.jpg"), "private\n"))
          yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, "visible.txt"), "visible\n"))

          const ripgrep = yield* Ripgrep.Service
          const files = yield* ripgrep.find({
            cwd: tmp.path,
            pattern: "*",
            limit: 10,
            exclude: ["Pictures/**"],
          })

          expect(files.map((item) => item.path)).toContain(RelativePath.make("visible.txt"))
          expect(files.map((item) => item.path)).not.toContain(RelativePath.make("Pictures/private.jpg"))
        }),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )

  it.live("returns a bounded preview for matches on oversized lines", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            fs.writeFile(path.join(tmp.path, "generated.ts"), `Cloudflare${"x".repeat(70 * 1024)}\n`),
          )

          const ripgrep = yield* Ripgrep.Service
          const matches = yield* ripgrep.grep({
            cwd: tmp.path,
            pattern: "Cloudflare",
            limit: 10,
          })

          expect(matches).toHaveLength(1)
          expect(matches[0]?.entry.path).toBe(RelativePath.make("generated.ts"))
          expect(matches[0]?.text).toBe(
            `Cloudflare${"x".repeat(Ripgrep.MAX_LINE_COLUMNS - 10)}… [line truncated: ${10 + 70 * 1024} chars]\n`,
          )
          expect(matches[0]?.submatches).toEqual([{ text: "Cloudflare", start: 0, end: 10 }])
        }),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )

  it.live("excludes every version-control folder from grep, glob and find", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* Effect.promise(() =>
        Promise.all(
          ["ok.ts", ".github/workflow.yml", ".gitignore", ...Ripgrep.VCS_DIRECTORIES.flatMap((dir) => [`${dir}/deep/inner.ts`, `sub/${dir}`])].map((file) =>
            Bun.write(path.join(tmp.path, file), "needle\n"),
          ),
        ),
      )
      const ripgrep = yield* Ripgrep.Service
// A file named like a version-control folder (a worktree's `.git` pointer) is excluded too; .github and .gitignore are not.
      const kept = [".github/workflow.yml", ".gitignore", "ok.ts"].map((file) => RelativePath.make(file))
      // The adapter gives no order: ripgrep searches in parallel.
      expect((yield* ripgrep.grep({ cwd: tmp.path, pattern: "needle", limit: 20 })).map((row) => row.entry.path).toSorted()).toEqual(kept)
      expect((yield* ripgrep.files({ cwd: tmp.path, pattern: "needle", limit: 20 })).toSorted()).toEqual(kept)
      expect((yield* ripgrep.count({ cwd: tmp.path, pattern: "needle", limit: 20 })).map((row) => row.path).toSorted()).toEqual(kept)
      expect((yield* ripgrep.glob({ cwd: tmp.path, pattern: "**/*", hidden: true, limit: 20 })).map((e) => e.path).toSorted()).toEqual(kept)
      expect((yield* ripgrep.find({ cwd: tmp.path, pattern: "*", hidden: true, limit: 20 })).map((e) => e.path).toSorted()).toEqual(kept)
    }),
  )

  it.live("clips long lines to a window and shifts submatches, converting bytes to characters", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const line = "é".repeat(1_000) + "needle" + "z".repeat(1_000) + "needle"
      yield* Effect.promise(() => Bun.write(path.join(tmp.path, "long.txt"), `short needle\n${line}\n`))
      const ripgrep = yield* Ripgrep.Service
      const [short, long] = yield* ripgrep.grep({ cwd: tmp.path, pattern: "needle", limit: 10 })
      // Not clipped: text intact, offsets in characters.
      expect(short!.text).toBe("short needle\n")
      expect(short!.submatches).toEqual([{ text: "needle", start: 6, end: 12 }])
      expect(long!.text.length).toBeLessThan(Ripgrep.MAX_LINE_COLUMNS + 60)
      expect(long!.text).toStartWith("…")
      expect(long!.text).toContain(`[line truncated: ${line.length} chars]`)
      // The second match is outside the window and dropped.
      expect(long!.submatches).toHaveLength(1)
      expect(long!.text.slice(long!.submatches[0]!.start, long!.submatches[0]!.end)).toBe("needle")
    }),
  )

  it.live("reports unclipped submatch offsets in UTF-16 characters, not bytes", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* Effect.promise(() =>
        Bun.write(path.join(tmp.path, "mb.txt"), `${"é".repeat(10)}needle\n${"\u{1F600}".repeat(10)}needle\n`),
      )
      const ripgrep = yield* Ripgrep.Service
      const [two, four] = yield* ripgrep.grep({ cwd: tmp.path, pattern: "needle", limit: 10 })
      expect(two!.submatches).toEqual([{ text: "needle", start: 10, end: 16 }])
      expect(four!.submatches).toEqual([{ text: "needle", start: 20, end: 26 }])
      for (const row of [two!, four!]) {
        const submatch = row.submatches[0]!
        expect(row.text.slice(submatch.start, submatch.end)).toBe("needle")
      }
    }),
  )

  it.live("keeps a single match longer than the window, cut at the window end", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const line = "a".repeat(200) + "S" + "m".repeat(1_000) + "E" + "b".repeat(100)
      yield* Effect.promise(() => Bun.write(path.join(tmp.path, "long.txt"), `${line}\n`))
      const ripgrep = yield* Ripgrep.Service
      const [row] = yield* ripgrep.grep({ cwd: tmp.path, pattern: "S.*E", limit: 10 })
      expect(row!.submatches).toHaveLength(1)
      const submatch = row!.submatches[0]!
      // The window starts 100 characters before the match; the lead marker takes one.
      expect(submatch.start).toBe(101)
      expect(submatch.end).toBeGreaterThan(submatch.start + 300)
      expect(submatch.text).toBe(row!.text.slice(submatch.start, submatch.end))
    }),
  )

  for (const [name, prefix, suffix] of [
    ["start edge", "\u{1F600}".repeat(3_000) + "x", "\u{1F600}".repeat(2_000)],
    ["end edge", "a".repeat(200), "x" + "\u{1F600}".repeat(2_000)],
  ] as const) {
    it.live(`never splits a surrogate pair at the ${name} of the window`, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        yield* Effect.promise(() => Bun.write(path.join(tmp.path, "long.txt"), `${prefix}needle${suffix}\n`))
        const ripgrep = yield* Ripgrep.Service
        const [row] = yield* ripgrep.grep({ cwd: tmp.path, pattern: "needle", limit: 10 })
        expect(row!.text).toContain("[line truncated: ")
        expect(row!.text.isWellFormed()).toBe(true)
        expect(row!.submatches).toHaveLength(1)
        expect(row!.text.slice(row!.submatches[0]!.start, row!.submatches[0]!.end)).toBe("needle")
      }),
    )
  }

  it.live("clips an ASCII line so the first match starts 100 characters into the window", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* Effect.promise(() =>
        Bun.write(path.join(tmp.path, "long.txt"), `${"a".repeat(800)}needle${"b".repeat(800)}\n`),
      )
      const ripgrep = yield* Ripgrep.Service
      const [row] = yield* ripgrep.grep({ cwd: tmp.path, pattern: "needle", limit: 10 })
      expect(row!.submatches).toEqual([{ text: "needle", start: 101, end: 107 }])
    }),
  )

  it.live("keeps a multiline match of short lines whole", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const fields = Array.from({ length: 30 }, (_, index) => `  field_${index}: Some<${"x".repeat(30)}>,`)
      const record = `struct S {\n${fields.join("\n")}\n}\n`
      yield* Effect.promise(() => Bun.write(path.join(tmp.path, "s.rs"), `${record}other\n`))
      const ripgrep = yield* Ripgrep.Service
      const [row] = yield* ripgrep.grep({ cwd: tmp.path, pattern: "struct S \\{.*?\\n\\}", multiline: true, limit: 10 })
      expect(record.length).toBeGreaterThan(Ripgrep.MAX_LINE_COLUMNS * 2)
      expect(row!.text).toBe(record)
      expect(row!.submatches).toHaveLength(1)
      expect(row!.text.slice(row!.submatches[0]!.start, row!.submatches[0]!.end)).toBe(record.trimEnd())
    }),
  )

  it.live("clips only the over-long line of a multiline match", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const record = `begin\n${"y".repeat(3_000)}\nmid\nend\n`
      yield* Effect.promise(() => Bun.write(path.join(tmp.path, "m.txt"), record))
      const ripgrep = yield* Ripgrep.Service
      const [row] = yield* ripgrep.grep({ cwd: tmp.path, pattern: "begin.*end", multiline: true, limit: 10 })
      const lines = row!.text.split("\n")
      expect(lines[0]).toBe("begin")
      expect(lines[1]).toBe(`${"y".repeat(Ripgrep.MAX_LINE_COLUMNS)}… [line truncated: 3000 chars]`)
      expect(lines.slice(2)).toEqual(["mid", "end", ""])
      const submatch = row!.submatches[0]!
      expect(submatch.start).toBe(0)
      // The match runs into the cut, so it ends there.
      expect(row!.text.slice(submatch.start, submatch.end)).toBe(submatch.text)
      expect(submatch.text).toStartWith("begin\nyyy")
      expect(submatch.text).not.toContain("mid")
    }),
  )

  it.live("keeps one huge multiline match inside the record budget", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* Effect.promise(() =>
        Bun.write(path.join(tmp.path, "big.txt"), `start\n${"line of text\n".repeat(20_000)}end\n`),
      )
      const ripgrep = yield* Ripgrep.Service
      const [row] = yield* ripgrep.grep({ cwd: tmp.path, pattern: "start.*end", multiline: true, limit: 10 })
      expect(row!.text.length).toBeLessThan(Ripgrep.MAX_RECORD_CHARS + 200)
      expect(row!.text).toMatch(/\[match continues for \d+ more lines\]\n$/)
      expect(row!.text.isWellFormed()).toBe(true)
      expect(row!.text.slice(row!.submatches[0]!.start, row!.submatches[0]!.end)).toBe(row!.submatches[0]!.text)
    }),
  )

  it.live("clips a long context row from its start", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* Effect.promise(() => Bun.write(path.join(tmp.path, "c.txt"), `needle\n${"c".repeat(800)}\n`))
      const ripgrep = yield* Ripgrep.Service
      const rows = yield* ripgrep.grep({ cwd: tmp.path, pattern: "needle", after: 1, limit: 10 })
      expect(rows).toHaveLength(2)
      expect(rows[1]!.submatches).toEqual([])
      expect(rows[1]!.text).toBe(`${"c".repeat(Ripgrep.MAX_LINE_COLUMNS)}… [line truncated: 800 chars]\n`)
    }),
  )

  it.live("shows lines that are not valid UTF-8 with replacement characters and keeps the rest", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* Effect.promise(() =>
        Promise.all([
          Bun.write(path.join(tmp.path, "a-latin.txt"), Buffer.from([...Buffer.from("caf"), 0xe9, 0x0a, ...Buffer.from("ab "), 0xff, ...Buffer.from(" needle\n")])),
          Bun.write(path.join(tmp.path, "b-clean.txt"), "clean needle\n"),
        ]),
      )
      const ripgrep = yield* Ripgrep.Service
      // In file order: each file's rows come together, and the files in no set order.
      const rows = (yield* ripgrep.grep({ cwd: tmp.path, pattern: "needle", before: 1, limit: 10 })).toSorted((a, b) =>
        a.entry.path.localeCompare(b.entry.path),
      )
      expect(rows.map((row) => row.entry.path)).toEqual(["a-latin.txt", "a-latin.txt", "b-clean.txt"].map((file) => RelativePath.make(file)))
      expect(rows[0]!.text).toBe("caf\uFFFD\n")
      expect(rows[0]!.submatches).toEqual([])
      expect(rows[1]!.text).toBe("ab \uFFFD needle\n")
      for (const row of rows.slice(1)) {
        const submatch = row.submatches[0]!
        expect(row.text.slice(submatch.start, submatch.end)).toBe("needle")
        expect(submatch.text).toBe("needle")
      }
      expect(rows[1]!.submatches[0]!.start).toBe(5)
    }),
  )

  it.live("skips a path that is not valid UTF-8 without failing the search", () =>
    Effect.gen(function* () {
      if (process.platform !== "linux") return
      const tmp = yield* tmpdirScoped()
      yield* Effect.promise(() =>
        Promise.all([
          fs.writeFile(Buffer.concat([Buffer.from(tmp.path + "/bad-"), Buffer.from([0xff]), Buffer.from(".txt")]), "needle\n"),
          Bun.write(path.join(tmp.path, "good.txt"), "needle\n"),
        ]),
      )
      const ripgrep = yield* Ripgrep.Service
      const rows = yield* ripgrep.grep({ cwd: tmp.path, pattern: "needle", limit: 10 })
      expect(rows.map((row) => row.entry.path)).toContain(RelativePath.make("good.txt"))
      expect(rows).toHaveLength(2)
    }),
  )
})

// sweep-m6-b-grep T9, the supporting adapter row (D6); the Grep row is in tool-search.test.ts. A ripgrep that cannot
// start its threads says so on stderr and exits; it is run once more with one thread, and only once. The spawner is
// wrapped: the starts it is told to fail answer with that failure, and every later start runs the real ripgrep, so a
// retry that never stops still succeeds and is caught by the count of starts. Mutations: no retry; retry forever.
describe("Ripgrep: a thread failure", () => {
  const live = testEffect(Layer.empty)
  const oneThread = (args: ReadonlyArray<string>) =>
    args.some((arg, index) => (arg === "-j" || arg === "--threads") && args[index + 1] === "1") ||
    args.includes("-j1") ||
    args.includes("--threads=1")
  for (const failures of [1, 2])
    live.live(`${failures === 1 ? "is retried once with one thread" : "twice fails the search"}`, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        yield* Effect.promise(() => Bun.write(path.join(tmp.path, "a.txt"), "needle a\n"))
        const starts: string[][] = []
        const environment = Layer.effect(
          Environment.Service,
          Effect.gen(function* () {
            const host = yield* Environment.Service
            return Environment.Service.of({
              ...host,
              spawner: ChildProcessSpawner.make((command) =>
                Effect.gen(function* () {
                  if (command._tag !== "StandardCommand") return yield* host.spawner.spawn(command)
                  starts.push([...command.args])
                  if (starts.length > failures) return yield* host.spawner.spawn(command)
                  return ChildProcessSpawner.makeHandle({
                    pid: ChildProcessSpawner.ProcessId(1),
                    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(2)),
                    isRunning: Effect.succeed(false),
                    kill: () => Effect.void,
                    stdin: Sink.drain,
                    stdout: Stream.empty,
                    stderr: Stream.make(
                      new TextEncoder().encode(
                        "rg: failed to spawn thread: Resource temporarily unavailable (os error 11) EAGAIN\n",
                      ),
                    ),
                    all: Stream.empty,
                    getInputFd: () => Sink.drain,
                    getOutputFd: () => Stream.empty,
                    unref: Effect.succeed(Effect.void),
                  })
                }),
              ),
            })
          }),
        ).pipe(Layer.provide(hostEnvironmentLayer))
        const exit = yield* Ripgrep.Service.use((ripgrep) =>
          ripgrep.grep({ cwd: tmp.path, pattern: "needle", limit: 10 }),
        ).pipe(
          Effect.provide(
            AppNodeBuilder.build(Ripgrep.node, [
              Location.node.replace(tempLocationLayer),
              Environment.node.replace(environment),
            ]),
          ),
          Effect.exit,
        )
        expect(starts.map(oneThread)).toEqual([false, true])
        if (failures === 1) {
          expect(Exit.isSuccess(exit) ? exit.value.map((row) => row.entry.path) : exit).toEqual([
            RelativePath.make("a.txt"),
          ])
          return
        }
        expect(Exit.isFailure(exit)).toBe(true)
      }),
    )
})

// sweep-m6-b-grep (D5, D6), adapter rows with a wrapped spawner, as above. Only a ripgrep that wrote nothing is run again
// with one thread: rows already handed to the caller are never handed over twice. And ripgrep's output is read up to
// `Ripgrep.MAX_OUTPUT_BYTES` and no further, in whole lines: the caller is told, and the search answers without waiting
// for a ripgrep that would go on writing. Mutations: retry a thread failure after rows were read (two starts); read past
// the bound (the search waits for an exit that never comes); leave the caller untold.
describe("Ripgrep: what a search reads", () => {
  const live = testEffect(Layer.empty)
  const handle = (input: {
    readonly stdout: Stream.Stream<Uint8Array>
    readonly stderr?: string
    readonly exitCode: Effect.Effect<ChildProcessSpawner.ExitCode>
  }) =>
    ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(1),
      exitCode: input.exitCode,
      isRunning: Effect.succeed(false),
      kill: () => Effect.void,
      stdin: Sink.drain,
      stdout: input.stdout,
      stderr: input.stderr === undefined ? Stream.empty : Stream.make(new TextEncoder().encode(input.stderr)),
      all: input.stdout,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
      unref: Effect.succeed(Effect.void),
    })
  /** Runs `search` on a ripgrep whose every start answers `answer`, and records the arguments of each start. */
  const withSpawner = <A, E>(
    answer: () => ChildProcessSpawner.ChildProcessHandle,
    search: (ripgrep: Ripgrep.Interface) => Effect.Effect<A, E>,
  ) =>
    Effect.gen(function* () {
      const starts: string[][] = []
      const environment = Layer.effect(
        Environment.Service,
        Effect.gen(function* () {
          const host = yield* Environment.Service
          return Environment.Service.of({
            ...host,
            spawner: ChildProcessSpawner.make((command) =>
              Effect.sync(() => {
                if (command._tag === "StandardCommand") starts.push([...command.args])
                return answer()
              }),
            ),
          })
        }),
      ).pipe(Layer.provide(hostEnvironmentLayer))
      const result = yield* Ripgrep.Service.use(search).pipe(
        Effect.provide(
          AppNodeBuilder.build(Ripgrep.node, [
            Location.node.replace(tempLocationLayer),
            Environment.node.replace(environment),
          ]),
        ),
      )
      return { starts, result }
    })

  live.live("a thread failure after rows were read is not run again", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const run = yield* withSpawner(
        () =>
          handle({
            stdout: Stream.make(new TextEncoder().encode("a.txt\0")),
            stderr: "rg: failed to spawn thread: Resource temporarily unavailable (os error 11) EAGAIN\n",
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(2)),
          }),
        (ripgrep) => ripgrep.files({ cwd: tmp.path, pattern: "needle" }),
      )
      expect(run.starts).toHaveLength(1)
      expect(run.result).toEqual([RelativePath.make("a.txt")])
    }),
  )

  // A search with a limit reads one result past it and then stops ripgrep, whose output may go on: it answers with the
  // limit's worth, and its caller is told of no result past the limit. Mutations: read to the end of the output (the
  // search waits for an end that never comes); answer with the result past the limit; tell the caller of it.
  live.live("a limit stops the read one result past it, and nothing past it is answered or told", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const told: string[] = []
      const run = yield* withSpawner(
        () =>
          handle({
            stdout: Stream.make(new TextEncoder().encode("a.txt\0b.txt\0c.txt\0")).pipe(Stream.concat(Stream.never)),
            exitCode: Effect.never,
          }),
        (ripgrep) =>
          ripgrep.find({
            cwd: tmp.path,
            pattern: "*",
            limit: 2,
            onEntry: (entry) => Effect.sync(() => void told.push(entry.path)),
          }),
      ).pipe(Effect.timeout("20 seconds"))
      expect(run.result.map((entry) => entry.path)).toEqual([RelativePath.make("a.txt"), RelativePath.make("b.txt")])
      expect(told).toEqual(["a.txt", "b.txt"])
    }),
  )

  // A ripgrep that ends with a code other than "found", "found nothing" or "some error" (2) failed, and its own words, or
  // the code when it said nothing, are the failure. It is not a thread failure, so it is not run again. Mutations: let
  // such a code pass as a result; drop the code from the message.
  for (const stderr of ["rg: something went badly wrong\n", ""])
    live.live(`a ripgrep that ends with code 101 ${stderr ? "and says why" : "silently"} fails the search`, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const run = yield* withSpawner(
          () => handle({ stdout: Stream.empty, stderr, exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(101)) }),
          (ripgrep) => ripgrep.grep({ cwd: tmp.path, pattern: "needle" }).pipe(Effect.flip),
        )
        expect(run.starts).toHaveLength(1)
        expect(run.result).toBeInstanceOf(Ripgrep.Error)
        expect(run.result.message).toBe(stderr ? "rg: something went badly wrong" : "ripgrep failed with code 101")
      }),
    )

  // Every reader of a ripgrep file list (class 9; coordinator decision of 13 Dec, after review round 4): Grep's files and
  // count modes, Glob's `glob` and the file picker's `find`. Each one is a list mode of the table below: its search, how
  // ripgrep writes one record of it with `--null`, and that record's result as a string.
  const listModes = [
    {
      mode: "files",
      record: (name: string) => `${name}\0`,
      search: (ripgrep: Ripgrep.Interface, cwd: string, onCapped?: () => Effect.Effect<void>) =>
        ripgrep.files({ cwd, pattern: "needle", onCapped }).pipe(Effect.map((rows) => rows.map(String))),
    },
    {
      mode: "count",
      record: (name: string) => `${name}\u00007\n`,
      search: (ripgrep: Ripgrep.Interface, cwd: string, onCapped?: () => Effect.Effect<void>) =>
        ripgrep
          .count({ cwd, pattern: "needle", onCapped })
          .pipe(Effect.map((rows) => rows.map((row) => (row.count === 7 ? row.path : `${row.path} (${row.count})`)))),
    },
    {
      mode: "glob",
      record: (name: string) => `${name}\0`,
      search: (ripgrep: Ripgrep.Interface, cwd: string) =>
        ripgrep
          .glob({ cwd, pattern: "*", limit: Number.MAX_SAFE_INTEGER })
          .pipe(Effect.map((rows) => rows.map((row) => row.path))),
    },
    {
      mode: "find",
      record: (name: string) => `${name}\0`,
      search: (ripgrep: Ripgrep.Interface, cwd: string) =>
        ripgrep
          .find({ cwd, pattern: "*", limit: Number.MAX_SAFE_INTEGER })
          .pipe(Effect.map((rows) => rows.map((row) => row.path))),
    },
  ] as const

  // Each list mode reads ripgrep's `--null` records in whole records up to the bound: records of 1,000 bytes come in
  // chunks of 1 MiB from a ripgrep that never exits, so records run across chunks, and more than the bound is written.
  // Each record names a file with a line break, a carriage return, an escape and a right-to-left override in it, so it is
  // one result and never several. Files and count tell their caller of the bound. Mutations: read one mode by lines (or
  // drop `--null`); start each chunk afresh (a record across two chunks is lost or cut); read past the bound; count a
  // record's bytes without its end; leave the caller untold.
  for (const row of listModes)
    live.live(`${row.mode}: output past the bound is not read, and a record is one result`, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const stem = "x\ny\rz\u001b[2J‮"
        const name = `${stem}${"x".repeat(1_000 - Buffer.byteLength(row.record(`${stem}.txt`)))}.txt`
        const record = row.record(name)
        expect(Buffer.byteLength(record)).toBe(1_000)
        const output = new TextEncoder().encode(record.repeat(Ripgrep.MAX_OUTPUT_BYTES / 1_000 + 1_100))
        const size = 1024 * 1024
        let capped = 0
        const run = yield* withSpawner(
          () =>
            handle({
              stdout: Stream.fromIterable(
                Array.from({ length: Math.ceil(output.length / size) }, (_, index) =>
                  output.subarray(index * size, (index + 1) * size),
                ),
              ),
              exitCode: Effect.never,
            }),
          (ripgrep) => row.search(ripgrep, tmp.path, () => Effect.sync(() => void capped++)),
        ).pipe(Effect.timeout("20 seconds"))
        expect(run.starts[0]).toContain("--null")
        if (row.mode === "files" || row.mode === "count") expect(capped).toBe(1)
        expect(run.result.length).toBe(Math.floor(Ripgrep.MAX_OUTPUT_BYTES / 1_000))
        expect(run.result.filter((file) => file !== name)).toEqual([])
      }),
    )

  // A record ripgrep did not finish, as when it is stopped, is not a result: only whole records are. Mutation: pass on
  // the text after the last record.
  for (const row of listModes)
    live.live(`${row.mode}: the text after ripgrep's last whole record is not a result`, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const run = yield* withSpawner(
          () =>
            handle({
              stdout: Stream.make(new TextEncoder().encode(`${row.record("a.txt")}${row.record("b.txt").slice(0, -1)}`)),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            }),
          (ripgrep) => row.search(ripgrep, tmp.path),
        )
        expect(run.result).toEqual(["a.txt"])
      }),
    )

  // An empty record names no file and holds no JSON, so it is no result and does not fail the search (class 7): two NULs
  // in a row in a list of paths, or a blank line between ripgrep's JSON records. A count record always holds its count,
  // so it is never empty. Mutation: pass on empty records (a path list gains the result "", a search fails on its JSON).
  const json = (record: object) => JSON.stringify(record)
  const emptyRecords = [
    ...listModes
      .filter((row) => row.mode !== "count")
      .map((row) => ({
        mode: row.mode,
        stdout: `${row.record("a.txt")}\0${row.record("b.txt")}`,
        search: (ripgrep: Ripgrep.Interface, cwd: string) => row.search(ripgrep, cwd),
      })),
    {
      mode: "grep",
      stdout: [
        json({ type: "begin", data: { path: { text: "a.txt" } } }),
        "",
        json({
          type: "match",
          data: {
            path: { text: "a.txt" },
            lines: { text: "needle\n" },
            line_number: 1,
            absolute_offset: 0,
            submatches: [{ match: { text: "needle" }, start: 0, end: 6 }],
          },
        }),
        "",
        json({ type: "end", data: { path: { text: "a.txt" }, binary_offset: null, stats: {} } }),
        "",
      ].join("\n"),
      search: (ripgrep: Ripgrep.Interface, cwd: string) =>
        ripgrep
          .grep({ cwd, pattern: "needle" })
          .pipe(Effect.map((rows) => rows.map((row) => `${row.entry.path}:${row.line}`))),
    },
  ]
  for (const row of emptyRecords)
    live.live(`${row.mode}: an empty record from ripgrep is not a result`, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const run = yield* withSpawner(
          () =>
            handle({
              stdout: Stream.make(new TextEncoder().encode(row.stdout)),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            }),
          (ripgrep) => row.search(ripgrep, tmp.path),
        )
        expect(run.result).toEqual(row.mode === "grep" ? ["a.txt:1"] : ["a.txt", "b.txt"])
      }),
    )
})
