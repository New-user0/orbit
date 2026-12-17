import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Context, Effect, Layer } from "effect"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Git } from "@orbit/core/git"
import { Location } from "@orbit/core/location"
import { Lsp } from "@orbit/core/lsp/index"
import { AbsolutePath, RelativePath } from "@orbit/core/schema"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { Global } from "@orbit/util/global"
import { initRepo } from "./fixture/git"
import { tempGlobalLayer } from "./fixture/global"
import { location } from "./fixture/location"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

// Lsp.ignored: which of these absolute paths does git ignore in the Location's repository?
// The matrix: Location spelling (the real folder, a junction to it) x path (ignored, tracked despite a pattern, plain,
// an ignored `..cache` folder that only looks like `..`, outside the worktree) x failure (none, git fails, untrusted).
const repository = Effect.gen(function* () {
  const root = (yield* tmpdirScoped()).path
  const real = path.join(root, "real")
  const link = path.join(root, "link")
  yield* Effect.promise(async () => {
    await fs.mkdir(path.join(real, "ignored"), { recursive: true })
    await fs.mkdir(path.join(real, "..cache"), { recursive: true })
    await fs.mkdir(path.join(real, "src"), { recursive: true })
    await initRepo(real)
    await Bun.write(path.join(real, ".gitignore"), "ignored/\n..cache/\n")
    await Bun.write(path.join(real, "ignored", "tracked.fake"), "x")
    await Bun.write(path.join(real, "ignored", "a.fake"), "x")
    await Bun.write(path.join(real, "..cache", "c.fake"), "x")
    await Bun.write(path.join(real, "src", "b.fake"), "x")
    const add = Bun.spawn(["git", "add", "-f", "ignored/tracked.fake"], { cwd: real })
    await add.exited
    await fs.symlink(real, link, "junction")
  })
  return { root, real, link }
})

// `project` is the folder that `Project.resolve` names for the Location: the repository's real folder, which git is kept
// inside of. It is the Location's own folder when not given.
const lsp = (
  directory: string,
  options?: { readonly untrusted?: boolean; readonly git?: Layer.Layer<Git.Service>; readonly project?: string },
) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(
      AppNodeBuilder.build(Lsp.node, [
        ...(options?.untrusted
          ? [
              Global.node.replace(tempGlobalLayer),
              WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: false })),
            ]
          : []),
        ...(options?.git ? [Git.node.replace(options.git)] : []),
        Location.node.replace(
          Layer.succeed(
            Location.Service,
            Location.Service.of(
              location(
                { directory: AbsolutePath.make(directory) },
                { projectDirectory: options?.project === undefined ? undefined : AbsolutePath.make(options.project) },
              ),
            ),
          ),
        ),
      ]),
    )
    return Context.get(context, Lsp.Service)
  })

const names = (base: string, outside: string) => ({
  ignored: path.join(base, "ignored", "a.fake"),
  tracked: path.join(base, "ignored", "tracked.fake"),
  plain: path.join(base, "src", "b.fake"),
  dots: path.join(base, "..cache", "c.fake"),
  outside: path.join(outside, "elsewhere.fake"),
})

describe("Lsp.ignored", () => {
  for (const spelling of ["real", "link"] as const)
    it.live(`hides ignored files and only those, Location at the ${spelling} folder`, () =>
      Effect.gen(function* () {
        const { root, real, link } = yield* repository
        const base = spelling === "real" ? real : link
        const service = yield* lsp(base)
        const file = names(base, root)
        const hidden = yield* service.ignored(Object.values(file))
        // The outside file is not asked about, so it cannot fail the batch and hide the others.
        expect([...hidden].sort()).toEqual([file.dots, file.ignored].sort())
      }), CORE_STALL_LIMIT,
    )

  it.live("a path in the real spelling is handled when the Location is the junction", () =>
    Effect.gen(function* () {
      const { root, real, link } = yield* repository
      const service = yield* lsp(link)
      const hidden = yield* service.ignored([names(real, root).ignored, names(link, root).ignored])
      expect([...hidden].sort()).toEqual([names(real, root).ignored, names(link, root).ignored].sort())
    }), CORE_STALL_LIMIT,
  )

  // The Location is a subfolder, so the ignored file at the repository root is outside the Location.
  for (const spelling of ["real", "link"] as const)
    it.live(`hides an ignored file outside the Location, Location at the ${spelling} subfolder`, () =>
      Effect.gen(function* () {
        const { real, link } = yield* repository
        yield* Effect.promise(() => fs.mkdir(path.join(real, "sub"), { recursive: true }))
        const base = spelling === "real" ? real : link
        const service = yield* lsp(path.join(base, "sub"), { project: real })
        const file = path.join(base, "ignored", "a.fake")
        // In the link Location, the real spelling of the same file is handled too.
        const other = path.join(real, "ignored", "a.fake")
        expect([...(yield* service.ignored([file, other, path.join(base, "src", "b.fake")]))].sort()).toEqual(
          [...new Set([file, other])].sort(),
        )
      }), CORE_STALL_LIMIT,
    )

  // A folder in an ignored folder can be a link (a pnpm `node_modules` entry, a linked workspace package). Git will not
  // answer for a path beyond a link everywhere, so the path is answered by the link itself: a result below the link in
  // the ignored folder stays hidden, and one below a link in a folder that is not ignored still shows.
  it.live("hides an ignored file below a linked folder, and shows one below a link that is not ignored", () =>
    Effect.gen(function* () {
      const { root, real } = yield* repository
      const outside = path.join(root, "outside")
      yield* Effect.promise(async () => {
        await fs.mkdir(outside, { recursive: true })
        await Bun.write(path.join(outside, "index.fake"), "x")
        await fs.symlink(outside, path.join(real, "ignored", "linked"), "junction")
        await fs.symlink(outside, path.join(real, "src", "linked"), "junction")
      })
      const service = yield* lsp(real)
      const below = path.join(real, "ignored", "linked", "index.fake")
      const shown = path.join(real, "src", "linked", "index.fake")
      expect([...(yield* service.ignored([below, shown, names(real, root).ignored]))].sort()).toEqual(
        [below, names(real, root).ignored].sort(),
      )
    }),
  )

  it.live("a failing git check shows every result", () =>
    Effect.gen(function* () {
      const { root, real } = yield* repository
      const actual = Context.get(yield* Layer.build(AppNodeBuilder.build(Git.node, [])), Git.Service)
      const failing = Layer.succeed(
        Git.Service,
        Git.Service.of({
          ...actual,
          index: {
            ...actual.index,
            ignored: () =>
              Effect.fail(new Git.OperationError({ operation: "list_files", directory: AbsolutePath.make(real), message: "forced" })),
          },
        }),
      )
      const service = yield* lsp(real, { git: failing })
      expect([...(yield* service.ignored(Object.values(names(real, root))))]).toEqual([])
    }),
  )

  // FU-M3-154 (a), D1: paths are asked about in batches of 50, as the reference does, and a batch that git refuses costs
  // only its own paths. A path in a nested repository makes `check-ignore` exit 128 for its whole batch. 120 results:
  // three ignored ones in the first batch, the nested path in the second, two ignored ones in the third. The control has
  // a clean second batch. Mutation: one batch for all paths.
  it.live("a failing batch hides nothing only for its own 50 paths", () =>
    Effect.gen(function* () {
      const { real } = yield* repository
      yield* Effect.promise(async () => {
        const nested = path.join(real, "nested")
        await fs.mkdir(nested, { recursive: true })
        await initRepo(nested)
        await Bun.write(path.join(nested, "x.fake"), "x")
        const add = Bun.spawn(["git", "add", "nested"], { cwd: real, stdout: "ignore", stderr: "ignore" })
        expect(await add.exited).toBe(0)
      })
      const service = yield* lsp(real)
      const ignoredAt = new Set([0, 1, 2, 105, 110])
      const results = (second: string) =>
        Array.from({ length: 120 }, (_, index) =>
          index === 60
            ? second
            : ignoredAt.has(index)
              ? path.join(real, "ignored", `i${index}.fake`)
              : path.join(real, "src", `p${index}.fake`),
        )
      const expected = [...ignoredAt].map((index) => path.join(real, "ignored", `i${index}.fake`)).sort()
      // The control: every batch is clean.
      expect([...(yield* service.ignored(results(path.join(real, "src", "p60.fake"))))].sort()).toEqual(expected)
      expect([...(yield* service.ignored(results(path.join(real, "nested", "x.fake"))))].sort()).toEqual(expected)
    }), CORE_STALL_LIMIT,
  )

  // D1: each batch has its own time limit (5 s). A check that never answers for the second batch costs that batch only,
  // and the call still ends. Mutation: no time limit on a batch.
  it.live("a batch that does not answer in time hides nothing only for its own paths", () =>
    Effect.gen(function* () {
      const { real } = yield* repository
      const actual = Context.get(yield* Layer.build(AppNodeBuilder.build(Git.node, [])), Git.Service)
      const stalled = Layer.succeed(
        Git.Service,
        Git.Service.of({
          ...actual,
          index: {
            ...actual.index,
            ignored: (input) =>
              input.paths.includes(RelativePath.make("src/p60.fake")) ? Effect.never : actual.index.ignored(input),
          },
        }),
      )
      const service = yield* lsp(real, { git: stalled })
      const ignoredAt = new Set([0, 1, 2, 55, 105, 110])
      const results = Array.from({ length: 120 }, (_, index) =>
        ignoredAt.has(index) ? path.join(real, "ignored", `i${index}.fake`) : path.join(real, "src", `p${index}.fake`),
      )
      const expected = [0, 1, 2, 105, 110].map((index) => path.join(real, "ignored", `i${index}.fake`)).sort()
      expect([...(yield* service.ignored(results))].sort()).toEqual(expected)
    }), CORE_STALL_LIMIT,
  )

  // The lookup of the repository has its own time limit too, and one that never answers ignores nothing. Mutation: no
  // time limit on the lookup.
  it.live("a repository lookup that does not answer in time ignores nothing", () =>
    Effect.gen(function* () {
      const { root, real } = yield* repository
      const actual = Context.get(yield* Layer.build(AppNodeBuilder.build(Git.node, [])), Git.Service)
      const stalled = Layer.succeed(
        Git.Service,
        Git.Service.of({ ...actual, repo: { ...actual.repo, discover: () => Effect.never } }),
      )
      const service = yield* lsp(real, { git: stalled })
      expect([...(yield* service.ignored(Object.values(names(real, root))))]).toEqual([])
    }), CORE_STALL_LIMIT,
  )

  it.live("asks nothing while the folder is untrusted", () =>
    Effect.gen(function* () {
      const { root, real } = yield* repository
      const service = yield* lsp(real, { untrusted: true })
      expect([...(yield* service.ignored(Object.values(names(real, root))))]).toEqual([])
    }),
  )
})
