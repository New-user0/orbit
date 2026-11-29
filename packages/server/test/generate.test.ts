import fs from "node:fs/promises"
import path from "node:path"
import { expect, setDefaultTimeout } from "bun:test"
import { App } from "@orbit/core/app"
import { Bus } from "@orbit/core/bus"
import { Config } from "@orbit/core/config"
import { Database } from "@orbit/core/database/database"
import { llmClient } from "@orbit/core/effect/app-node-platform"
import { Watcher } from "@orbit/core/filesystem/watcher"
import { Generate } from "@orbit/core/generate"
import { ModelResolver } from "@orbit/core/model-resolver"
import { ModelsDev } from "@orbit/core/models-dev"
import { Session } from "@orbit/core/session"
import { SessionRunnerModel } from "@orbit/core/session/runner/model"
import { SessionUsageTable } from "@orbit/core/session/sql"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { Agent } from "@orbit/schema/agent"
import { Location } from "@orbit/schema/location"
import { Money } from "@orbit/schema/money"
import { AbsolutePath } from "@orbit/schema/schema"
import { makeLocationNode } from "@orbit/util/effect/app-node"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Global } from "@orbit/util/global"
import { asc } from "drizzle-orm"
import { Context, Effect, Layer, Predicate } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/unstable/http"
import { LanguageModel, LLMClient } from "../../ai/src"
import { OpenAIChat } from "../../ai/src/protocols/openai-chat"
import { TestLLM } from "../../ai/src/testing"
import { tmpdir, tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"
import { createEmbeddedRoutes } from "../src/routes"

setDefaultTimeout(30_000)

const generate = makeLocationNode({
  service: Generate.Service,
  layer: Layer.effect(
    Generate.Service,
    Effect.gen(function* () {
      const config = yield* Config.Service
      return Generate.Service.of({
        text: () =>
          config.entries().pipe(
            Effect.map((entries) =>
              JSON.stringify({
                model: Config.latest(entries, "model"),
              }),
            ),
          ),
      })
    }),
  ),
  deps: [Config.node],
})

it.live("uses base configuration without depending on process.cwd()", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("orbit-generate-endpoint-")))
    const global = path.join(tmp.path, "global")
    const project = path.join(tmp.path, "project")
    yield* Effect.promise(() => Promise.all([fs.mkdir(global), fs.mkdir(project)]))
    yield* Effect.promise(() =>
      Promise.all([
        fs.writeFile(path.join(global, "orbit.json"), JSON.stringify({ model: "base/default" })),
        fs.writeFile(path.join(project, "orbit.json"), JSON.stringify({ model: "project/default" })),
      ]),
    )
    const handler = yield* ServerFetch.make(
      {
        database: { path: ":memory:" },
        config: { directory: global },
        fs: { filewatcher: false },
        models: { fetch: false },
      },
      { overrides: [Generate.node.replace(generate)] },
    )

    expect(global).not.toBe(process.cwd())
    expect(yield* request(handler, new URL("http://orbit.local/api/experimental/generate"))).toEqual({
      model: { providerID: "base", model: "default" },
    })

    const legacy = new URL("http://orbit.local/api/experimental/generate")
    legacy.searchParams.set("location[directory]", project)
    expect(yield* request(handler, legacy)).toEqual({
      model: { providerID: "base", model: "default" },
    })
  }),
)

function request(handler: (request: Request) => Promise<Response>, url: URL) {
  return Effect.promise(() =>
    handler(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "hello" }),
      }),
    ).then(async (response) => {
      expect(response.status).toBe(200)
      const body: unknown = await response.json()
      if (!Predicate.isObject(body) || !Predicate.isObject(body.data) || typeof body.data.text !== "string")
        throw new Error("Expected a generate response")
      const result: unknown = JSON.parse(body.data.text)
      return result
    }),
  )
}

// FU-M4-182 (E7): the real Generate behind the route, with a fake provider that reports fixed usage and a model that has
// a price, so what a call that names a session spends lands on that session.
const priced = SessionRunnerModel.resolved(
  LanguageModel.make({ id: "generate-model", provider: "test", route: OpenAIChat.route }),
  {
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    cost: [
      {
        input: Money.USDPerMillionTokens.make(1_000),
        output: Money.USDPerMillionTokens.make(0),
        cache: { read: Money.USDPerMillionTokens.make(0), write: Money.USDPerMillionTokens.make(0) },
      },
    ],
    limit: { context: 200_000, output: 8_192 },
  },
)

const server = (options: { readonly trusted: boolean }) =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped("orbit-generate-session-")).path
    const project = path.join(root, "project")
    yield* Effect.promise(() => fs.mkdir(project, { recursive: true }))
    yield* Effect.promise(() => Bun.$`git init -q`.cwd(project).quiet())
    const llm = yield* TestLLM.Test.pipe(
      Effect.provide(TestLLM.testLayer({ fallback: TestLLM.textWithUsage("generated", "generate_text", 40) })),
    )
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
      WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: options.trusted })),
      llmClient.replace(Layer.succeed(LLMClient.Service, llm)),
      ModelResolver.node.replace(
        Layer.succeed(ModelResolver.Service, {
          resolve: () => Effect.succeed(priced),
          resolveModel: () => Effect.succeed(priced),
        }),
      ),
      SessionRunnerModel.node.replace(
        Layer.succeed(SessionRunnerModel.Service, { resolve: () => Effect.succeed(priced) }),
      ),
    ]
    const context = yield* Layer.build(
      createEmbeddedRoutes({}, replacements).pipe(Layer.provide(HttpServer.layerServices)),
    )
    const sessions = Context.get(context, Session.Service)
    const db = Context.get(context, Database.Service).db
    const handler = Context.get(context, HttpRouter.HttpRouter)
      .asHttpEffect()
      .pipe(HttpEffect.toWebHandlerWith(context))
    return {
      project,
      llm,
      // Made through core, which no route stands in front of, so a session can exist in a folder nothing trusts.
      session: () =>
        sessions.create({
          id: Session.ID.create(),
          agent: Agent.ID.make("build"),
          model: priced.ref,
          location: Location.Ref.make({ directory: AbsolutePath.make(project) }),
        }),
      usage: () => db.select().from(SessionUsageTable).orderBy(asc(SessionUsageTable.seq)).all().pipe(Effect.orDie),
      generate: (body: Record<string, unknown>) =>
        Effect.promise(async () => {
          const response = await handler(
            new Request("http://orbit.local/api/experimental/generate", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }),
          )
          const text = await response.text()
          return { status: response.status, body: text ? JSON.parse(text) : {} }
        }),
    }
  })

it.live("POST /api/experimental/generate with sessionID is counted; an unknown session is 404", () =>
  Effect.gen(function* () {
    const s = yield* server({ trusted: true })
    const session = yield* s.session()

    expect(yield* s.generate({ prompt: "hi", sessionID: session.id })).toEqual({
      status: 200,
      body: { data: { text: "generated" } },
    })
    const spent = yield* s.usage()
    expect(spent.map((row) => [row.session_id, row.kind, row.source, row.tokens_input])).toEqual([
      [session.id, "side_query", "generate.text", 40],
    ])
    expect(spent[0]).toMatchObject({ provider_id: "test", model_id: "generate-model" })
    // Forty input tokens at $1,000 a million.
    expect(spent[0]?.cost).toBeCloseTo(0.04)

    // The control: a stateless call names no session and is counted on none.
    expect(yield* s.generate({ prompt: "hi" })).toEqual({ status: 200, body: { data: { text: "generated" } } })
    expect((yield* s.usage()).length).toBe(1)

    // A session that does not exist is the typed 404, and no provider is asked.
    expect(yield* s.generate({ prompt: "hi", sessionID: "ses_generate_missing" })).toEqual({
      status: 404,
      body: expect.objectContaining({ _tag: "SessionNotFoundError" }),
    })
    expect((yield* s.llm.requests()).length).toBe(2)
    expect((yield* s.usage()).length).toBe(1)
  }).pipe(Effect.scoped),
)

// class 12 and class 13: the session's spend is the session's work, so the route asks the session's folder, as
// /api/session/:sessionID/generate does.
it.live(
  "POST /api/experimental/generate refuses the sessionID of an untrusted folder's session with a typed error",
  () =>
    Effect.gen(function* () {
      const s = yield* server({ trusted: false })
      const session = yield* s.session()

      expect(yield* s.generate({ prompt: "hi", sessionID: session.id })).toEqual({
        status: 403,
        body: expect.objectContaining({ _tag: "UntrustedFolderError", directory: s.project }),
      })
      expect(yield* s.llm.requests()).toEqual([])
      expect(yield* s.usage()).toEqual([])

      // The control: the stateless call names no session's folder, so nothing refuses it.
      expect(yield* s.generate({ prompt: "hi" })).toEqual({ status: 200, body: { data: { text: "generated" } } })
    }).pipe(Effect.scoped),
)
