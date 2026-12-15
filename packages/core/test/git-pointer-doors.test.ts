import { describe, expect } from "bun:test"
import path from "path"
import { Effect, Layer } from "effect"
import { ProjectTrust } from "@orbit/core/project-trust"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { plant, revParse } from "../../flow/test/fixture/git-pointers"
import { traced } from "./fixture/git-trace"
import { testEffect } from "./lib/effect"
import { calls, done, resultOf, runner } from "./lib/permission-runner"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

// sweep-m6-b-git-trust, FU-M4-344, row T14 (classes 1, 3, 12): the doors that start git for a Location from the real
// runner meet the pointer precheck. The Location's folder `work` is trusted; its `.git` file leads into the runner's
// repository `repo`, which nobody trusted, and whose config includes a file that names a file system monitor and a clean
// filter, each writing a mark. A step starts no git at all: git's trace (`GIT_TRACE2`) has no `rev-parse`, and no mark is
// left. Each door runs alone in a server of its own, with the other doors of the step switched off, so that what is traced
// is its own git: the undo snapshot that a step captures as it starts, and the ignore check of a language server's
// results (`Lsp.ignored`). Both ask about the project's folder `work`. The session starts in `work/sub`, the folder the
// Git provider asks about first when trust arrives; refused there, it never asks about `work`, so a door's own question
// is not answered before the step.
//
// Mutation: delete the `precheck` call in `GitAccess.check`. Each door then shows a `rev-parse` line.

const it = testEffect(Layer.empty)
const server = path.join(import.meta.dir, "fixtures", "lsp", "fake-server.ts")
const SOURCE = ["plain", "multi", "impl here", "fn here", "list", "single", "outside", ""].join("\n")

const pointing = (user: Record<string, unknown>) =>
  Effect.gen(function* () {
    const s = yield* runner({
      directory: path.join("work", "sub"),
      files: { "work/.git": "gitdir: ../repo/.git\n", "work/a.txt": "two\n", "work/sub/main.fake": SOURCE },
      user,
      replace: [WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: false }))],
    })
    yield* Effect.promise(() => plant(s.root, s.repo))
    yield* s.inLocation(ProjectTrust.Service.use((trust) => trust.grant({ persist: false, via: "test" })))
    return { ...s, marked: () => Effect.promise(() => Bun.file(path.join(s.root, "CLONE-fsmonitor")).exists()) }
  })

describe("every door that starts git meets the precheck (runner)", () => {
  it.live(
    "a step's undo snapshot: refused",
    () =>
      Effect.gen(function* () {
        // The git snapshot of the step's instructions is off; the undo snapshot is the step's only git.
        const s = yield* pointing({ git_status: false })
        yield* s.push(done())

        const run = yield* traced(s.prompt("hello"))

        expect(revParse(run.git)).toEqual([])
        expect(yield* s.marked()).toBe(false)
        expect((yield* s.requests).length).toBe(1)
      }),
    CORE_STALL_LIMIT,
  )

  it.live(
    "an LSP tool call whose results are checked against git's ignore list (Lsp.ignored): refused",
    () =>
      Effect.gen(function* () {
        const s = yield* pointing({
          git_status: false,
          snapshots: false,
          lsp: { fake: { command: [process.execPath, server], extensions: [".fake"] } },
        })
        yield* s.push(
          calls({ id: "refs", name: "LSP", input: { action: "references", line: 6, character: 1, path: "main.fake" } }),
          done(),
        )

        const run = yield* traced(s.prompt("find references"))

        expect(revParse(run.git)).toEqual([])
        expect(yield* s.marked()).toBe(false)
        // The tool answered, unfiltered: nothing is held to be ignored where git may not run.
        expect(resultOf((yield* s.requests)[1], "refs")).toContain("1 reference")
      }),
    CORE_STALL_LIMIT,
  )
})
