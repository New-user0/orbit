import { describe, expect, setDefaultTimeout } from "bun:test"
import path from "path"
import { Effect, Layer } from "effect"
import { testEffect } from "./lib/effect"
import { askedFolders, directoriesOf, done, family, read, slashed } from "./lib/session-working-directories"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

const it = testEffect(Layer.empty)

// The row starts a server over a new git repository and runs two scripted prompts.
setDefaultTimeout(CORE_STALL_LIMIT)

describe("Session.fork", () => {
  // permissions-6-p2 T14 (§2a C, §4.0 D12; class 3). A fork is a root of its own and starts with no session directories,
  // as the reference loses them on fork, which fails safe: its read in the folder is asked about. The control: the source,
  // which has the folder, reads there with no question. This row calls `Session.fork` itself; the row through the fork
  // route (`POST /api/session/:sessionID/fork`), the entry point §4.0 names, is in
  // `server/test/session-working-directories.test.ts`. Mutation: copy `directories` at fork (the fork's read is not asked
  // about).
  it.live("a fork starts with no session directories", () =>
    Effect.gen(function* () {
      const f = yield* family()
      yield* f.set(f.sessionID, [f.working])
      yield* f.push(read("source", path.join(f.working, "a.txt")), done("source-done"))
      expect(yield* f.run("Read a.txt")).toEqual([])

      const fork = yield* f.sessions().fork({ sessionID: f.sessionID })
      expect(directoriesOf(fork) ?? []).toEqual([])
      expect(directoriesOf(yield* f.sessions().get(fork.id)) ?? []).toEqual([])
      yield* f.push(read("fork", path.join(f.working, "b.txt")), done("fork-done"))
      expect(askedFolders(yield* f.run("Read b.txt", fork.id))).toEqual([slashed(path.join(f.working, "*"))])
      // The source keeps its own.
      expect(directoriesOf(yield* f.sessions().get(f.sessionID))).toEqual([f.working])
    }),
  )
})
