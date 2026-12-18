import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { expect } from "bun:test"
import { App } from "@orbit/core/app"
import { Bus } from "@orbit/core/bus"
import { Database } from "@orbit/core/database/database"
import { EventTable } from "@orbit/core/event/sql"
import { Watcher } from "@orbit/core/filesystem/watcher"
import { InstructionDiscovery } from "@orbit/core/instruction-discovery"
import { Location } from "@orbit/core/location"
import { LocationServiceMap } from "@orbit/core/location-service-map"
import { ModelsDev } from "@orbit/core/models-dev"
import { ProjectTrust } from "@orbit/core/project-trust"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { SessionTrust } from "@orbit/core/session/trust"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { WorktreeTable } from "@orbit/core/worktree/sql"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { AppProcess } from "@orbit/util/process"
import { Context, Effect, Exit, Layer, Scope } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/unstable/http"
import { git, repository } from "../../../core/test/fixture/git"
import { removeTree } from "../../../core/test/fixture/remove-tree"
import { createEmbeddedRoutes } from "../../src/routes"

// The world of the trust-question table (`packages/cli/test/trust-question.test.tsx`, sweep-m6-a-instructions re-plan
// round 4): a real server, a trusted project and `~/team`, a folder nobody opened, with what a question about that folder
// can leave behind and the core deciders it reaches. It lives here because the CLI's tests import no Core module.

export const key = (file: string) => (process.platform === "win32" ? path.resolve(file).toLowerCase() : path.resolve(file))
const inside = (folder: string, file: string) => key(file) === key(folder) || key(file).startsWith(key(folder) + path.sep)
const strings = (value: unknown): string[] =>
  typeof value === "string" ? [value] : value !== null && typeof value === "object" ? Object.values(value).flatMap(strings) : []

// The processes the server starts, with the folder each starts in.
const started: { readonly cwd: string; readonly command: string }[] = []
const record = (command: Parameters<AppProcess.Interface["spawn"]>[0]) => {
  if (command._tag === "StandardCommand")
    started.push({ cwd: path.resolve(command.options.cwd ?? "."), command: [command.command, ...command.args].join(" ") })
}
const recording = Layer.effect(
  AppProcess.Service,
  AppProcess.Service.pipe(
    Effect.map((proc) =>
      AppProcess.Service.of({
        ...proc,
        spawn: (command) => (record(command), proc.spawn(command)),
        run: (command, options) => (record(command), proc.run(command, options)),
        runStream: (command, options) => (record(command), proc.runStream(command, options)),
      }),
    ),
  ),
).pipe(Layer.provide(LayerNode.compile(AppProcess.node)))

/**
 * A real server over an in-memory database, with a home folder, a trusted git project whose `ORBIT.md` imports
 * `~/team/rules.md`, and `~/team`, a git repository nobody opened, whose `rules.md` imports a file beside it: that import
 * is held by `~/team`. The project's Location is open, as a client working there opens it. `linked` makes `~/team` a
 * linked worktree of `~/team-main`.
 */
export async function world(options: { readonly linked?: boolean } = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "orbit-trust-question-")))
  const home = path.join(root, "home")
  const project = path.join(root, "project")
  const team = path.join(home, "team")
  const main = path.join(home, "team-main")
  await Promise.all(["config", "managed", "home"].map((name) => fs.mkdir(path.join(root, name), { recursive: true })))
  await Effect.runPromise(repository(project))
  if (options.linked) {
    await Effect.runPromise(repository(main))
    await git(main, "worktree", "add", "--detach", team)
  }
  if (!options.linked) await Effect.runPromise(repository(team))
  await Bun.write(path.join(project, "ORBIT.md"), "PROJECT MARKER\n@~/team/rules.md\n")
  await Bun.write(path.join(team, "rules.md"), "TEAM RULES MARKER\n@./style.md\n")
  await Bun.write(path.join(team, "style.md"), "TEAM STYLE MARKER\n")

  const scope = Effect.runSync(Scope.make())
  const context = await Effect.runPromise(
    Layer.build(
      createEmbeddedRoutes({ managed: { directory: path.join(root, "managed") } }, [
        Global.node.replace(
          Global.layerWith({
            home,
            config: path.join(root, "config"),
            data: path.join(root, "data"),
            cache: path.join(root, "cache"),
            state: path.join(root, "state"),
            tmp: path.join(root, "tmp"),
          }),
        ),
        Database.node.replace(Database.configured({ path: ":memory:" })),
        App.node.replace(App.node),
        Bus.node.replace(Bus.node),
        ModelsDev.node.replace(ModelsDev.configured({ fetch: false })),
        Watcher.node.replace(Watcher.configured({ enabled: false })),
        WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: false })),
        AppProcess.node.replace(recording),
      ]).pipe(Layer.provide(HttpServer.layerServices)),
    ).pipe(Scope.provide(scope)),
  )
  const handler = Context.get(context, HttpRouter.HttpRouter).asHttpEffect().pipe(HttpEffect.toWebHandlerWith(context))
  const workspaces = Context.get(context, WorkspaceTrust.Service)
  const locations = Context.get(context, LocationServiceMap.Service)
  const database = Context.get(context, Database.Service)
  const files = Context.get(context, FSUtil.Service)
  const request = async (route: string, init: { method?: string; body?: unknown; raw?: BodyInit } = {}) => {
    const response = await handler(
      new Request(new URL(route, "http://orbit.local"), {
        method: init.method ?? "GET",
        headers:
          init.raw !== undefined
            ? { "content-type": "application/octet-stream" }
            : init.body === undefined
              ? undefined
              : { "content-type": "application/json" },
        body: init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body)),
      }),
    )
    const text = await response.text()
    return { status: response.status, body: text === "" ? undefined : JSON.parse(text) }
  }
  const at = (directory: string) => `location[directory]=${encodeURIComponent(directory)}`
  // Runs `effect` with the services of the project's Location, which is open.
  const inProject = <A, E>(effect: (services: Context.Context<never>) => Effect.Effect<A, E>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        return yield* effect(yield* locations.contextEffect(Location.Ref.make({ directory: AbsolutePath.make(project) })))
      }).pipe(Effect.scoped),
    )
  const grant = (folder: string) => Effect.runPromise(workspaces.grant(folder, { persist: true, via: "test" }))
  const trusted = async (folder: string) => (await Effect.runPromise(workspaces.status(folder))).trusted
  const warnings = () =>
    inProject((services) =>
      Effect.gen(function* () {
        const discovery = service(services, InstructionDiscovery.Service)
        yield* discovery.rescan()
        return (yield* discovery.warnings()).flatMap((item) => (item.kind === "import" ? [key(String(item.directory))] : []))
      }),
    )
  // The core deciders of a question about a folder, asked in the project's Location.
  const outward = (importer: string) => inProject((s) => service(s, ProjectTrust.Service).outward(importer))
  const folder = (directory: string) =>
    inProject((s) =>
      service(s, ProjectTrust.Service)
        .folder(AbsolutePath.make(directory))
        .pipe(Effect.map((state) => ({ directory: state.directory, trusted: state.trusted }))),
    )
  const requireAt = (directory: string) =>
    Effect.runPromise(
      SessionTrust.requireAt(AbsolutePath.make(directory)).pipe(
        Effect.provideService(FSUtil.Service, files),
        Effect.provideService(WorkspaceTrust.Service, workspaces),
        Effect.flip,
        Effect.map((error) => ({ tag: error._tag, directory: error.directory })),
      ),
    )
  // The folder a move of the session goes to, which the model's `session_move` asks before anything else.
  const destination = (sessionID: string, directory: string) =>
    Effect.runPromise(
      Context.get(context, Session.Service)
        .destination(Session.ID.make(sessionID), directory)
        .pipe(
          Effect.flip,
          Effect.map((error) => ({ tag: error._tag, directory: "directory" in error ? error.directory : undefined })),
        ),
    )
  // What a question about the folder can leave behind: the Open list, working-tree rows and events that name the folder
  // (or, for a linked worktree, its main checkout), and processes started in it.
  const mine = (file: string) => inside(team, file) || (options.linked === true && inside(main, file))
  const left = async () => {
    const listed = await request("/api/project")
    const trees = await Effect.runPromise(database.db.select({ directory: WorktreeTable.directory }).from(WorktreeTable).all().pipe(Effect.orDie))
    const events = await Effect.runPromise(database.db.select({ type: EventTable.type, data: EventTable.data }).from(EventTable).all().pipe(Effect.orDie))
    return {
      open: (listed.body as { id: string }[]).map((item) => item.id).toSorted(),
      trees: trees.filter((item) => mine(item.directory)).length,
      events: events.filter((item) => /^(project|worktree)\./.test(item.type) && strings(item.data).some(mine)).map((item) => item.type),
      started: started.filter((item) => mine(item.cwd)).map((item) => item.command),
    }
  }

  await grant(project)
  // A client working in the project opens its Location, and the import discovery has held `~/team`'s import.
  expect((await request(`/api/location?${at(project)}`)).status).toBe(200)
  const holder = options.linked ? main : team
  for (let attempt = 0; attempt < 100 && !(await warnings()).includes(key(holder)); attempt++) await Bun.sleep(50)
  expect(await warnings()).toEqual([key(holder)])

  return {
    root,
    home,
    project,
    team,
    main,
    holder,
    handler,
    request,
    at,
    inProject,
    grant,
    trusted,
    warnings,
    left,
    outward,
    folder,
    requireAt,
    destination,
    /** Forgets the processes started so far, so `left` counts only those a row's question starts. */
    forget: () => void started.splice(0),
    [Symbol.asyncDispose]: async () => {
      await Effect.runPromise(Scope.close(scope, Exit.void))
      await removeTree(root)
    },
  }
}

// A Location's services, typed for the one service a helper asks for.
const service = <I, S>(services: Context.Context<never>, tag: Context.Key<I, S>) => Context.get(services as Context.Context<I>, tag)
