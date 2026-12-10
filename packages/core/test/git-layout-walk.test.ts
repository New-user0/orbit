import { describe, expect, setDefaultTimeout } from "bun:test"
import path from "path"
import { Effect } from "effect"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { GitLayout } from "@orbit/core/git/layout"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { FSUtil } from "@orbit/util/fs-util"
import { named, searchable, shared, used, walk, walks } from "../../flow/test/fixture/git-pointers"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)

// sweep-m6-b-git-trust (classes 3, 6): where the walk of `GitAccess.precheck` from a folder up to its project stops. Git
// looks at each folder's `.git` and then at the folder itself as a bare repository, and goes up only when it takes
// neither, so the walk (`GitLayout.nearest`) must stop wherever git may stop and judge what is there (`GitLayout.leads`),
// and go on only past a shape that git passes over for sure; the repository above must never answer for a folder whose
// own git directory git uses. Each shape is made in `sub` below the repository `repo`, and git's own answer in `sub` is
// the oracle. Flow's walk is held to the same table in `packages/flow/test/git-walk.test.ts`.
//
// Mutations (each fails the named rows): dropping the bare-folder step fails "a folder that is itself a git directory";
// taking a `.git` file only when its `HEAD` says so fails the `gitdir:` row; reading the `HEAD` link instead of stopping
// at it fails the three link rows; letting a `HEAD` past 4 KiB be passed over fails both of its rows; dropping the `HEAD`
// text check fails "whose HEAD names no ref"; a missing `HEAD` that does not pass over fails the three rows that go on;
// passing over a `commondir` that cannot be followed fails "names a place that is not there"; reading an `objects` link
// with `stat` fails the `objects` link row; taking a missing `objects` for one fails "names a folder with no objects";
// reading a `commondir` link with `stat` only fails "whose commondir is a link that leads nowhere"; parsing a `.git`
// file or a `commondir` as one line again fails its two-line-break row; dropping the `objects` link check in `leads`
// fails the `objects` link row; naming the common directory even when it is the git directory fails the own-`HEAD` row.
// The search check is pinned by the mode 000 row, which runs outside Windows.

const it = testEffect(AppNodeBuilder.build(LayerNode.group([FSUtil.node])))

describe("GitLayout.nearest stops wherever git may stop, and passes over only what git passes over", () => {
  for (const row of walks.filter((item) => item.when !== false))
    it.live(`${row.name}: ${row.stops ? "stops at the folder" : "goes on to the repository above"}`, () =>
      Effect.gen(function* () {
        const files = yield* FSUtil.Service
        const root = (yield* tmpdirScoped()).path
        const found = yield* Effect.promise(() => walk(root, row.fill))
        yield* Effect.addFinalizer(() => Effect.promise(() => searchable(found.sub)))

        const git = yield* Effect.promise(() => used(found.sub, found.repo))
        if (row.git === "passes") expect(git === undefined || git === path.join(found.repo, ".git")).toBe(true)
        if (row.git === "takes") expect(git === undefined || git === path.join(found.repo, ".git")).toBe(false)

        const layout = yield* GitLayout.nearest(files, found.sub, found.repo)
        if (!row.stops) {
          expect(layout).toMatchObject({ worktree: found.repo, verified: true })
          return
        }
        expect(layout).toMatchObject({ worktree: found.sub, verified: false })
        const places = (yield* GitLayout.leads(files, layout!))?.map(String)
        if (row.leads === "none") return expect(places).toBeUndefined()
        if (row.leads === "own") return expect(places).toEqual([found.sub, layout!.gitDirectory])
        expect(places).toContain(path.join(found.other, ".git"))
      }),
    )
})

// The round 6 review's case (class 3, class 4): a folder whose path holds a name the platform allows, which a reading of
// a pointer's text by the Windows rule refused everywhere, so a trusted linked worktree or separate git directory there
// got no git. Each shape (`named` in the shared fixture, which flow's `git-walk.test.ts` drives through `Git.pointer`)
// leads where git itself goes; a shape whose pointer text would hold a line break is refused, the stricter answer.
// Mutations: read a part outside Windows by the Windows rule in `GitPointer.place`, or ban a leading space on Windows
// again; the linked worktree and separate git directory rows then lead nowhere.
describe("GitLayout follows each shape git makes in a folder whose name the platform allows", () => {
  for (const row of named)
    it.live(
      `${row.shape.name}, in a folder named ${JSON.stringify(row.name)}: ${row.refused ? "refused" : "where git goes"}`,
      () =>
        Effect.gen(function* () {
          const files = yield* FSUtil.Service
          const root = (yield* tmpdirScoped()).path
          const shaped = yield* Effect.promise(() => row.shape.build(path.join(root, row.name)))

          const layout = yield* GitLayout.nearest(files, shaped.work, shaped.work)
          const places = layout === undefined ? undefined : (yield* GitLayout.leads(files, layout))?.map(String)

          expect(yield* Effect.promise(() => used(shaped.work, shaped.work))).toBe(shaped.places[1])
          expect(yield* Effect.promise(() => shared(shaped.work))).toBe(shaped.places.at(-1))
          expect(places).toEqual(row.refused ? undefined : [...shaped.places])
        }),
    )
})
