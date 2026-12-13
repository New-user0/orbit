import fs from "node:fs/promises"
import path from "node:path"
import { App } from "@orbit/core/app"
import { Bus } from "@orbit/core/bus"
import { Database } from "@orbit/core/database/database"
import { llmClient } from "@orbit/core/effect/app-node-platform"
import { Watcher } from "@orbit/core/filesystem/watcher"
import { ModelsDev } from "@orbit/core/models-dev"
import { Session } from "@orbit/core/session"
import { SessionRestart } from "@orbit/core/session/execution/restart"
import { SessionMessage } from "@orbit/core/session/message"
import { SessionRunnerModel } from "@orbit/core/session/runner/model"
import { SessionInboxTable, SessionMessageTable } from "@orbit/core/session/sql"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { Agent } from "@orbit/schema/agent"
import { Location } from "@orbit/schema/location"
import { AbsolutePath } from "@orbit/schema/schema"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Global } from "@orbit/util/global"
import { and, asc, eq } from "drizzle-orm"
import { Context, Effect, Exit, Layer, Scope } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/unstable/http"
import { LanguageModel, LLMClient } from "../../../ai/src"
import { OpenAIChat } from "../../../ai/src/protocols/openai-chat"
import { TestLLM } from "../../../ai/src/testing"
import { createEmbeddedRoutes, createRoutes } from "../../src/routes"

/**
 * A server that can stop and start again over one database in `root`, as a process restart does, with one Session in
 * `project`. Each `boot` builds the server's routes with its own scripted model (the agent's steps take `steps` in order,
 * a side request is answered with text) in a scope of its own; `stop` closes that scope as a stopping process does, so a
 * drain in flight is interrupted for shutdown and keeps its claim; `recover` runs the startup recovery that process.ts
 * runs before and after it serves. The model has no price in the catalog, so its spend is priced at the fixed tier.
 */
export const restartableSession = Effect.fnUntraced(function* (root: string, project: string) {
  const options = {
    database: { path: path.join(root, "orbit.sqlite") },
    config: { directory: path.join(root, "config") },
    managed: { directory: path.join(root, "managed") },
    fs: { filewatcher: false },
    models: { fetch: false },
    trust: { implicit: true },
  }
  yield* Effect.promise(() =>
    Promise.all([options.config.directory, options.managed.directory].map((dir) => fs.mkdir(dir, { recursive: true }))),
  )
  const model = scriptedModel()
  const boot = Effect.fnUntraced(function* (steps: TestLLM.Response[]) {
    const scope = yield* Scope.make()
    const llm = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer({ fallback: TestLLM.text("side", "side_text") })))
    const context = yield* Layer.buildWithScope(
      createRoutes(options, () => [], [
        Global.node.replace(
          Global.layerWith({
            home: path.join(root, "home"),
            config: path.join(root, "config"),
            data: path.join(root, "data"),
            cache: path.join(root, "cache"),
            state: path.join(root, "state"),
            tmp: path.join(root, "tmp"),
          }),
        ),
        llmClient.replace(Layer.succeed(LLMClient.Service, llm)),
        SessionRunnerModel.node.replace(Layer.succeed(SessionRunnerModel.Service, { resolve: () => Effect.succeed(model) })),
      ]).pipe(Layer.provide(HttpServer.layerServices)),
      scope,
    )
    yield* llm.serve((request) =>
      (request.tools?.length ?? 0) > 0
        ? (steps.shift() ?? TestLLM.text("done", "text_done"))
        : TestLLM.text("side", "side_text"),
    )
    const recovery = Context.get(context, SessionRestart.Service)
    const db = Context.get(context, Database.Service).db
    const sessions = Context.get(context, Session.Service)
    return {
      /** A new Session in `project` on the scripted model. */
      create: (title: string) =>
        sessions.create({
          id: Session.ID.create(),
          agent: Agent.ID.make("build"),
          model: model.ref,
          title,
          location: Location.Ref.make({ directory: AbsolutePath.make(project) }),
        }),
      handler: Context.get(context, HttpRouter.HttpRouter).asHttpEffect().pipe(HttpEffect.toWebHandlerWith(context)),
      stepRequests: llm.requests().pipe(Effect.map((all) => all.filter((request) => (request.tools?.length ?? 0) > 0))),
      stop: Scope.close(scope, Exit.void),
      recover: Effect.andThen(recovery.revertRuns, recovery.resumeSuspendedSessions),
      /** A Session's rows of one type, oldest first, as stored. */
      rows: (sessionID: Session.ID, type: "idle" | "assistant" | "user" | "synthetic") =>
        db
          .select()
          .from(SessionMessageTable)
          .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, type)))
          .orderBy(asc(SessionMessageTable.seq))
          .all()
          .pipe(Effect.orDie),
    }
  })
  return { boot }
})

/** The model every scripted Session runs on: tools and text, no price in the catalog. */
const scriptedModel = () =>
  SessionRunnerModel.resolved(LanguageModel.make({ id: "turn-bound-model", provider: "test", route: OpenAIChat.route }), {
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    cost: [],
    limit: { context: 200_000, output: 8_192 },
  })

/**
 * The server's routes over `root`, answered in memory, and one Session in `project` whose model is scripted: the agent's
 * steps (requests that carry tools) take `steps` in order, and a side request such as the title is answered with text.
 * The model has no price in the catalog, so its spend is priced at the fixed tier. A client outside the server package
 * reads the Session's rows here rather than from Core.
 */
export const scriptedSession = Effect.fnUntraced(function* (root: string, project: string, steps: TestLLM.Response[]) {
  const llm = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer({ fallback: TestLLM.text("side", "side_text") })))
  const model = scriptedModel()
  const replacements: LayerNode.Replacements = [
    Global.node.replace(
      Global.layerWith({
        home: path.join(root, "home"),
        config: path.join(root, "config"),
        data: path.join(root, "data"),
        cache: path.join(root, "cache"),
        state: path.join(root, "state"),
        tmp: path.join(root, "tmp"),
      }),
    ),
    Database.node.replace(Database.configured({ path: ":memory:" })),
    Bus.node.replace(Bus.node),
    App.node.replace(App.node),
    ModelsDev.node.replace(ModelsDev.configured({ fetch: false })),
    Watcher.node.replace(Watcher.configured({ enabled: false })),
    WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: true })),
    llmClient.replace(Layer.succeed(LLMClient.Service, llm)),
    SessionRunnerModel.node.replace(Layer.succeed(SessionRunnerModel.Service, { resolve: () => Effect.succeed(model) })),
  ]
  const context = yield* Layer.build(createEmbeddedRoutes({}, replacements).pipe(Layer.provide(HttpServer.layerServices)))
  const sessions = Context.get(context, Session.Service)
  const db = Context.get(context, Database.Service).db
  yield* llm.serve((request) =>
    (request.tools?.length ?? 0) > 0
      ? (steps.shift() ?? TestLLM.text("done", "text_done"))
      : TestLLM.text("side", "side_text"),
  )
  const session = yield* sessions.create({
    id: Session.ID.create(),
    agent: Agent.ID.make("build"),
    model: model.ref,
    title: "Budget run",
    location: Location.Ref.make({ directory: AbsolutePath.make(project) }),
  })
  return {
    handler: Context.get(context, HttpRouter.HttpRouter).asHttpEffect().pipe(HttpEffect.toWebHandlerWith(context)),
    sessionID: session.id,
    /** The requests of the agent's steps made so far. */
    stepRequests: llm.requests().pipe(Effect.map((all) => all.filter((request) => (request.tools?.length ?? 0) > 0))),
    /** The Session's rows of one type, oldest first, as stored. */
    rows: (type: "idle" | "assistant" | "user" | "synthetic") =>
      db
        .select()
        .from(SessionMessageTable)
        .where(and(eq(SessionMessageTable.session_id, session.id), eq(SessionMessageTable.type, type)))
        .orderBy(asc(SessionMessageTable.seq))
        .all()
        .pipe(Effect.orDie),
    /** Whether the message waits in the Session's inbox. */
    queued: (id: SessionMessage.ID) =>
      db
        .select({ id: SessionInboxTable.id })
        .from(SessionInboxTable)
        .where(and(eq(SessionInboxTable.session_id, session.id), eq(SessionInboxTable.id, id)))
        .get()
        .pipe(
          Effect.orDie,
          Effect.map((row) => row !== undefined),
        ),
  }
})
