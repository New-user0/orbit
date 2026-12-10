import { describe, expect } from "bun:test"
import { $ } from "bun"
import { realpathSync } from "fs"
import fs from "fs/promises"
import path from "path"
import { Effect, Logger } from "effect"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Bus } from "@orbit/core/bus"
import { Database } from "@orbit/core/database/database"
import { Project } from "@orbit/core/project"
import { AbsolutePath } from "@orbit/core/schema"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Global } from "@orbit/util/global"
import { Hash } from "@orbit/util/hash"
import { plant, withCurrentDirectoryOnPath } from "./fixture/decoy"
import { tempGlobalLayer } from "./fixture/global"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

// Class 1 (M3 verification round 6): `Project.resolve` runs `hg log` in a folder that holds `.hg` to name the project, and
// Mercurial loads the `[extensions]` (Python) and `[hooks]` of that folder's own `.hg/hgrc` into the command. It runs when
// a client opens the folder, before anyone is asked, so no `hg` may start in a folder that is not trusted. The oracle is a
// program named `hg` that the test puts first on PATH and that records each run, so the rows pass or fail without
// Mercurial installed. The trusted rows are the control: the same folder, with the same program, does start it.

const graph = (implicit: boolean) =>
  AppNodeBuilder.build(LayerNode.group([Project.node, Database.node, Bus.node]), [
    WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit })),
    Global.node.replace(tempGlobalLayer),
  ])
const untrusted = testEffect(graph(false))
const trusted = testEffect(graph(true))

/** A folder of `.hg` and an `hg` on PATH that records its runs; the reader returns them. */
const fakeHg = Effect.gen(function* () {
  const root = (yield* tmpdirScoped()).path
  const project = path.join(root, "project")
  const bin = path.join(root, "bin")
  yield* Effect.promise(async () => {
    await fs.mkdir(path.join(project, ".hg"), { recursive: true })
    await fs.mkdir(path.join(project, "app"), { recursive: true })
    // The folder's own configuration, which a real `hg` would load: a hook and an extension that name a marker file.
    await Bun.write(
      path.join(project, ".hg", "hgrc"),
      `[hooks]\nprecommand = echo ran > ${JSON.stringify(path.join(root, "hook.txt"))}\n[extensions]\nmarker = ${path.join(project, "marker.py")}\n`,
    )
    await fs.mkdir(bin)
  })
  const ran = yield* Effect.promise(async () => {
    if (process.platform === "win32") return plant(bin, "hg")
    const log = path.join(bin, "ran.txt")
    await Bun.write(path.join(bin, "hg"), `#!/bin/sh\necho "hg $@" >> ${JSON.stringify(log)}\nexit 1\n`)
    await fs.chmod(path.join(bin, "hg"), 0o755)
    return async () => ((await Bun.file(log).exists()) ? (await Bun.file(log).text()).split("\n").filter(Boolean) : [])
  })
  const name = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH"
  const before = process.env[name]
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      process.env[name] = bin + path.delimiter + (before ?? "")
    }),
    () =>
      Effect.sync(() => {
        if (before === undefined) delete process.env[name]
        else process.env[name] = before
      }),
  )
  return { project, ran: () => Effect.promise(ran) }
})

describe("Project.resolve and a folder with .hg that is not trusted", () => {
  for (const start of ["", "app"])
    untrusted.live(
      `starts no hg (${start === "" ? "the folder itself" : "a folder below it"})`,
      () =>
        Effect.gen(function* () {
          const found = yield* fakeHg
          const project = yield* Project.Service
          const result = yield* withCurrentDirectoryOnPath(
            project.resolve(AbsolutePath.make(path.join(found.project, start))),
          )
          expect(yield* found.ran()).toEqual([])
          expect(result.vcs?.type).toBe("hg")
          // Identified without a first changeset, and not as `global`, whose saved approvals every such folder would share.
          expect(result.id).not.toBe(Project.ID.make("global"))
          const other = yield* fakeHg
          expect((yield* project.resolve(AbsolutePath.make(other.project))).id).not.toBe(result.id)
          expect(yield* project.resolve(AbsolutePath.make(path.join(found.project, start)))).toMatchObject({
            id: result.id,
          })
        }),
      CORE_STALL_LIMIT,
    )

  for (const start of ["", "app"])
    trusted.live(
      `a trusted one still starts hg (control, ${start === "" ? "the folder itself" : "a folder below it"})`,
      () =>
        Effect.gen(function* () {
          const found = yield* fakeHg
          const project = yield* Project.Service
          yield* withCurrentDirectoryOnPath(project.resolve(AbsolutePath.make(path.join(found.project, start))))
          expect((yield* found.ran()).some((line) => line.includes("log"))).toBe(true)
        }),
      CORE_STALL_LIMIT,
    )
})

// Class 5 and class 3 (round 7): `.hg/orbit` is a file the folder supplies, and Orbit never writes it. An untrusted folder
// must not choose its project ID with it (`global`, another project's ID, a path), and a trusted one keeps a valid one.
describe("a shipped .hg/orbit", () => {
  const other = "a".repeat(40)
  const own = "b".repeat(40)
  const spellings = [
    ["global", "global"],
    ["another project's ID", other],
    ["a path out of the data folder", "../".repeat(40) + "elsewhere"],
    ["a short hash", "abc123"],
  ] as const
  const plantId = (project: string, id: string) =>
    Effect.promise(() => Bun.write(path.join(project, ".hg", "orbit"), id + "\n"))

  for (const [name, id] of spellings)
    untrusted.live(
      `an untrusted folder gets its own ID, not ${name}`,
      () =>
        Effect.gen(function* () {
          const found = yield* fakeHg
          yield* plantId(found.project, id)
          const projects = yield* Project.Service
          const result = yield* projects.resolve(AbsolutePath.make(found.project))
          expect(result.id).not.toBe(Project.ID.make(id))
          expect(result.id).toMatch(/^[0-9a-f]{40}$/)
        }),
      CORE_STALL_LIMIT,
    )

  // The warnings `Project.resolve` logs about a dropped `.hg/orbit`, with the ID it resolves to.
  const resolveLogged = (project: string) =>
    Effect.gen(function* () {
      const lines: string[] = []
      const logger = Logger.make((entry) => {
        const message = Array.isArray(entry.message) ? entry.message.join(" ") : String(entry.message)
        if (message.includes("ignored a project ID")) lines.push(entry.logLevel + " " + message)
      })
      const projects = yield* Project.Service
      const result = yield* projects.resolve(AbsolutePath.make(project)).pipe(Effect.provide(Logger.layer([logger])))
      return { id: result.id, lines }
    })

  for (const [name, id] of [
    ["a 40-character ID (control)", own],
    ["a 64-character ID", "c".repeat(64)],
  ] as const)
    trusted.live(
      `a trusted folder keeps ${name}, and logs nothing about it`,
      () =>
        Effect.gen(function* () {
          const found = yield* fakeHg
          yield* plantId(found.project, id)
          const result = yield* resolveLogged(found.project)
          expect(result.id).toBe(Project.ID.make(id))
          expect(result.lines).toEqual([])
        }),
      CORE_STALL_LIMIT,
    )

  for (const [name, id] of spellings.filter(([, id]) => id !== other))
    trusted.live(
      `a trusted folder drops ${name}, which is not an ID of the shape Orbit makes, with one log line`,
      () =>
        Effect.gen(function* () {
          const found = yield* fakeHg
          yield* plantId(found.project, id)
          const result = yield* resolveLogged(found.project)
          expect(result.id).not.toBe(Project.ID.make(id))
          expect(result.lines).toEqual([
            `Warn ignored a project ID of an unknown shape in ${path.join(found.project, ".hg")}`,
          ])
        }),
      CORE_STALL_LIMIT,
    )
})

// The git counterpart (class 5, class 3): `.git/orbit` is also a file the folder supplies. A folder that is not trusted
// is identified by its path, whatever ID a shipped file names, and a trusted one reads it. (Its first commit would need git,
// which starts only in a trusted folder: `project-git-trust.test.ts`.)
describe("a shipped .git/orbit", () => {
  const other = "a".repeat(40)
  const git = Effect.gen(function* () {
    const dir = (yield* tmpdirScoped()).path
    yield* Effect.promise(async () => {
      await $`git init`.cwd(dir).quiet()
      await $`git config commit.gpgsign false`.cwd(dir).quiet()
      await $`git config user.email test@orbit.test`.cwd(dir).quiet()
      await $`git config user.name Test`.cwd(dir).quiet()
      await $`git commit --allow-empty -m root`.cwd(dir).quiet()
      await Bun.write(path.join(dir, ".git", "orbit"), other)
    })
    return { dir, root: (yield* Effect.promise(() => $`git rev-list --max-parents=0 HEAD`.cwd(dir).text())).trim() }
  })

  untrusted.live(
    "an untrusted folder is named by its path, not by the shipped ID",
    () =>
      Effect.gen(function* () {
        const found = yield* git
        const projects = yield* Project.Service
        const result = yield* projects.resolve(AbsolutePath.make(found.dir))
        expect(result.id).toBe(Project.ID.make(Hash.fast(`directory:${realpathSync.native(found.dir)}`)))
        expect(result.id).not.toBe(Project.ID.make(other))
        expect(result.previous).toBeUndefined()
      }),
    CORE_STALL_LIMIT,
  )

  trusted.live(
    "a trusted folder reads it as the previous ID (control)",
    () =>
      Effect.gen(function* () {
        const found = yield* git
        const projects = yield* Project.Service
        const result = yield* projects.resolve(AbsolutePath.make(found.dir))
        // The shipped ID names the folder; `previous` is an earlier name only, never the folder's own.
        expect(result.id).toBe(Project.ID.make(other))
        expect(result.previous).toBeUndefined()
      }),
    CORE_STALL_LIMIT,
  )
})
