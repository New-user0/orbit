import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Context, Deferred, Effect, Layer, Logger, PlatformError, Schema } from "effect"
import { Document, Info } from "@orbit/schema/config"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Config } from "@orbit/core/config"
import { Location } from "@orbit/core/location"
import { LspDiagnostics } from "@orbit/core/lsp/collector"
import { Lsp } from "@orbit/core/lsp/index"
import { LspReminder } from "@orbit/core/lsp/reminder"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import type { SessionReminders } from "@orbit/core/session/reminders"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { tempGlobalLayer } from "./fixture/global"
import { location } from "./fixture/location"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

// The step drain reads every touched file of a session (up to 500) and asks for each, at that drain, whether its folder
// is still trusted. Every row runs the production drain: `LspReminder.durable(...).run` over the real collector and the
// real Lsp. Without `serve` no language server is configured, so what is measured is the decision alone; with it the
// test language server handles `.fake` files.

const session = Session.ID.make("ses_lsp_drain")
const server = path.join(import.meta.dir, "fixtures", "lsp", "fake-server.ts")

const build = (filesystem?: Layer.Layer<FSUtil.Service>, serve = false) =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped()).path
    const project = path.join(root, "project")
    const untrusted = path.join(root, "untrusted")
    const trusted = path.join(root, "trusted")
    yield* Effect.promise(() =>
      Promise.all([project, untrusted, trusted].map((folder) => fs.mkdir(path.join(folder, ".git"), { recursive: true }))),
    )
    const context = yield* Layer.build(
      AppNodeBuilder.build(LayerNode.group([LspDiagnostics.node, Lsp.node, WorkspaceTrust.node]), [
        Config.node.replace(
          Config.testLayer(
            serve
              ? [
                  new Document({
                    type: "document",
                    info: Schema.decodeUnknownSync(Info)({
                      lsp: { fake: { command: [process.execPath, server], extensions: [".fake"] } },
                    }),
                  }),
                ]
              : [],
          ),
        ),
        ...(filesystem === undefined ? [] : [FSUtil.node.replace(filesystem)]),
        Global.node.replace(tempGlobalLayer),
        WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: false })),
        Location.node.replace(
          Layer.succeed(
            Location.Service,
            Location.Service.of(
              location({ directory: AbsolutePath.make(project) }, { projectDirectory: AbsolutePath.make(project) }),
            ),
          ),
        ),
      ]),
    )
    const trust = Context.get(context, WorkspaceTrust.Service)
    yield* trust.grant(project, { persist: false, via: "test" })
    yield* trust.grant(trusted, { persist: false, via: "test" })
    const collector = Context.get(context, LspDiagnostics.Service)
    const lsp = Context.get(context, Lsp.Service)
    const touch = (files: readonly string[]) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => Promise.all(files.map((file) => Bun.write(file, "a HINT\n"))))
        yield* collector.touch(session, files, {})
      })
    const drain = () =>
      LspReminder.durable(collector, project).run({
        session: { id: session },
        tools: ["Bash", "PowerShell"],
        step: 1,
        firstStep: true,
        messages: [],
      } as unknown as SessionReminders.Input)
    return { project, untrusted, trusted, lsp, touch, drain }
  })

describe("the language-server drain", () => {
  // Class 7: a refusal is one log line. A session keeps its touched files across steps, so a file in a folder that is
  // not trusted is refused at every drain; it is reported at the first and not again. The file in a trusted folder
  // outside the project is the control: it is never reported. Mutation: drop the `skipped` check, or the `add`, in
  // `allowed` (index.ts), and each drain logs both files again (6 lines).
  it.live("logs a refused touched file once, however many steps drain it", () =>
    Effect.gen(function* () {
      const h = yield* build()
      const refused = [path.join(h.untrusted, "a.fake"), path.join(h.untrusted, "b.fake")]
      const allowed = path.join(h.trusted, "ok.fake")
      yield* h.touch([...refused, allowed, path.join(h.project, "in.fake")])
      const lines: string[] = []
      const logger = Logger.layer([
        Logger.make((entry) => {
          const text = JSON.stringify(entry.message)
          if (text.includes("language server skipped a file whose folder is not trusted")) lines.push(text)
        }),
      ])
      for (let step = 0; step < 3; step++) expect(yield* h.drain().pipe(Effect.provide(logger))).toEqual([])
      expect(lines).toHaveLength(refused.length)
      refused.forEach((file) => expect(lines.filter((line) => line.includes(JSON.stringify(file).slice(1, -1)))).toHaveLength(1))
      expect(lines.some((line) => line.includes("ok.fake"))).toBe(false)
    }),
  )

  // The drain runs at every step boundary, and each file's decision waits on the file system (the owner walk and the
  // real path), so the files are asked together, not one after another. Forced: the file system holds the first call
  // that names each touched file until every one of them has made such a call, which only happens when their decisions
  // run at the same time. Run one after another, the first file waits for the others for good and the row runs out of
  // its time. Mutation: drop `concurrency` from `current`'s `forEach` (index.ts).
  it.live("decides the touched files of a step together, not one after another", () =>
    Effect.gen(function* () {
      const files = new Set<string>()
      const arrived = new Set<string>()
      const all = yield* Deferred.make<void>()
      const gated = Layer.effect(
        FSUtil.Service,
        FSUtil.Service.pipe(
          Effect.map((real) =>
            FSUtil.Service.of({
              ...real,
              real: (file) =>
                Effect.gen(function* () {
                  if (files.has(file) && !arrived.has(file)) {
                    arrived.add(file)
                    if (arrived.size === files.size) yield* Deferred.succeed(all, undefined)
                    yield* Deferred.await(all)
                  }
                  return yield* real.real(file)
                }),
            }),
          ),
        ),
      ).pipe(Layer.provide(LayerNode.compile(FSUtil.node)))
      const h = yield* build(gated)
      const touched = Array.from({ length: 8 }, (_, index) => path.join(h.project, `many-${index}.fake`))
      yield* h.touch(touched)
      touched.forEach((file) => files.add(file))
      expect(yield* h.drain()).toEqual([])
      expect([...arrived].sort()).toEqual([...touched].sort())
    }),
  )

  // Class 7: one bad entry costs only itself. A session keeps its touched files for good, so a file whose real path
  // cannot be read, because a folder on its path became a file or the system refuses the walk, meets every drain, and a
  // sibling's published problem must still be handed over. The first row is a real file system: on POSIX the walk fails
  // with ENOTDIR, which counts as a file that is not there and keeps its own spelling, so nothing is logged (Windows
  // answers "not there" itself, so the row pins this only on POSIX). The second holds on every platform: the file system
  // fails that one file as the system does under a folder it may not read: `stat` and `real` fail, and `resolve` dies, as
  // it does for any failure but a missing file; that file is skipped with one log line over two
  // drains. Mutation: take the real path with `fs.resolve` again in `allowed` (index.ts), and the drain dies and hands
  // over nothing; drop the log in `allowed`'s error branch, and no line is written.
  const unreadable = [
    {
      name: "a folder on its path became a file",
      filesystem: () => undefined,
      prepare: (project: string) =>
        Effect.promise(async () => {
          await fs.rm(path.join(project, "build"), { recursive: true })
          await Bun.write(path.join(project, "build"), "")
        }),
      logged: 0,
    },
    {
      name: "the system refuses its real path",
      filesystem: (bad: (file: string) => boolean) =>
        Layer.effect(
          FSUtil.Service,
          FSUtil.Service.pipe(
            Effect.map((real) => {
              const refused = (method: string, file: string) =>
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method,
                  pathOrDescriptor: file,
                  cause: Object.assign(new Error(`EACCES: permission denied, ${method}`), { code: "EACCES" }),
                })
              return FSUtil.Service.of({
                ...real,
                stat: (file) => (bad(file) ? Effect.fail(refused("stat", file)) : real.stat(file)),
                real: (file) =>
                  bad(file)
                    ? Effect.fail(new FSUtil.FileSystemError({ method: "real", cause: refused("realpath", file) }))
                    : real.real(file),
                resolve: (file) => (bad(file) ? Effect.die(refused("realPath", file)) : real.resolve(file)),
              })
            }),
          ),
        ).pipe(Layer.provide(LayerNode.compile(FSUtil.node))),
      prepare: () => Effect.void,
      logged: 1,
    },
  ] as const

  unreadable.forEach((row) =>
    it.live(`still hands over a sibling's problems when ${row.name}`, () =>
      Effect.gen(function* () {
        const holder = { bad: "" }
        const h = yield* build(
          row.filesystem((file) => file === holder.bad),
          true,
        )
        holder.bad = path.join(h.project, "build", "a.fake")
        const good = path.join(h.project, "good.fake")
        yield* h.touch([holder.bad, good])
        yield* row.prepare(h.project)
        expect((yield* h.lsp.diagnostics([good]))[good]?.length).toBe(1)
        const lines: string[] = []
        const logger = Logger.layer([
          Logger.make((entry) => {
            const text = JSON.stringify(entry.message)
            if (text.includes("language server skipped a file whose real path cannot be read")) lines.push(text)
          }),
        ])
        const first = yield* h.drain().pipe(Effect.provide(logger))
        expect(first.map((entry) => entry.data?.content ?? "")).toEqual(["good.fake:\n  hint 1:3 found HINT"])
        expect(yield* h.drain().pipe(Effect.provide(logger))).toEqual([])
        expect(lines).toHaveLength(row.logged)
      }),
    ),
  )

  // A file that is not there has no real path, and that is not a refusal: it keeps its own spelling and goes on to the
  // usual answers, here that no language server handles it (none is configured). Only a walk the system refuses skips
  // the file. Mutation: answer a file that is not there as refused in `allowed` (index.ts), and the request says its
  // folder is not trusted.
  it.live("does not refuse a file in a trusted folder because it is not there", () =>
    Effect.gen(function* () {
      const h = yield* build()
      const missing = path.join(h.project, "missing.fake")
      const error = yield* h.lsp.request("textDocument/hover", missing, {}).pipe(Effect.flip)
      expect(error.message).toBe("No language server is available for missing.fake.")
    }),
  )
})
