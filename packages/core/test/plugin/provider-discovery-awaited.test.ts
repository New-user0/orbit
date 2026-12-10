import { Config } from "@orbit/core/config"
import { Model } from "@orbit/core/model"
import { Plugin } from "@orbit/core/plugin"
import { PluginHost } from "@orbit/core/plugin/host"
import { LMStudioPlugin } from "@orbit/core/plugin/provider/lmstudio"
import { VLLMPlugin } from "@orbit/core/plugin/provider/vllm"
import { Provider } from "@orbit/core/provider"
import { Document, Info } from "@orbit/schema/config"
import { describe, expect, setDefaultTimeout } from "bun:test"
import { Clock, Effect, Layer, Schema } from "effect"
import { HttpClient } from "effect/unstable/http"
import { waitingClock } from "../lib/clock"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)

const it = testEffect(Layer.merge(PluginTestLayer, Config.testLayer()))
const decode = Schema.decodeUnknownSync(Info)

// A folder whose only model comes from a local server's discovery has no other model in its catalog. The `model.list`
// route answers once `Plugin.awaitApplied` returns, which is once each plugin's start has returned, and the ACP catalog
// reads that answer once. So the first discovery has to be in the catalog when the plugin's start returns, however long
// it takes within its 1 second limit per request. Nothing here polls.
const servers = [
  {
    name: "LM Studio",
    providerID: "lmstudio",
    plugin: LMStudioPlugin,
    respond: (path: string) =>
      path === "/api/v1/models"
        ? Response.json({
            models: [
              { type: "llm", key: "late-model", display_name: "Late", loaded_instances: [], max_context_length: 8192 },
            ],
          })
        : new Response(null, { status: 404 }),
  },
  {
    name: "vLLM",
    providerID: "vllm",
    plugin: VLLMPlugin,
    respond: (path: string) => {
      if (path === "/health") return new Response()
      if (path === "/v1/models")
        return Response.json({ object: "list", data: [{ id: "late-model", owned_by: "vllm", max_model_len: 8192 }] })
      return new Response(null, { status: 404 })
    },
  },
]

describe("local model discovery at activation", () => {
  for (const server of servers) {
    for (const delay of [0, 300]) {
      it.live(
        `${server.name}: the models are available once the plugin has started when each answer takes ${delay} ms`,
        () =>
          Effect.acquireUseRelease(
            Effect.sync(() =>
              Bun.serve({
                port: 0,
                fetch: async (request) => {
                  await Bun.sleep(delay)
                  return server.respond(new URL(request.url).pathname)
                },
              }),
            ),
            (fake) =>
              Effect.gen(function* () {
                const plugins = yield* Plugin.Service
                const models = yield* Model.Service
                const config = yield* Config.Test
                yield* config.setEntries([
                  new Document({
                    type: "document",
                    info: decode({
                      providers: { [server.providerID]: { settings: { baseURL: `${fake.url.origin}/v1` } } },
                    }),
                  }),
                ])
                yield* server.plugin.effect(yield* PluginHost.make(plugins))
                expect((yield* models.available()).map((model) => `${model.providerID}/${model.id}`)).toContain(
                  `${server.providerID}/late-model`,
                )
                expect(
                  yield* models.get(Provider.ID.make(server.providerID), Model.ID.make("late-model")),
                ).toBeDefined()
              }),
            (fake) => Effect.promise(() => fake.stop(true)),
          ),
      )
    }
  }

  // A server that takes the connection and never answers holds the start only for that request's 1 second limit, and
  // leaves no model from it in the catalog. The plugin runs on a clock that moves only while nothing but the clock is
  // waited on (test/lib/clock.ts `waitingClock`); a request that answers holds the clock while it runs, the one that
  // never answers does not. So the start takes exactly 1 s of that clock however slow the machine is, and without the
  // limit it never returns and the row reaches its own time limit.
  const hangs = [
    { server: servers[0]!, hung: "/api/v1/models" },
    { server: servers[1]!, hung: "/health" },
    { server: servers[1]!, hung: "/v1/models" },
  ]
  for (const row of hangs)
    it.live(
      `${row.server.name}: a ${row.hung} request that is never answered ends the start at its 1 second limit, with no model from it`,
      () =>
        Effect.gen(function* () {
          const time = yield* waitingClock
          const asked: string[] = []
          const fake = yield* Effect.acquireRelease(
            Effect.sync(() =>
              Bun.serve({
                port: 0,
                // Bun closes a connection that is idle for 10 s by default, which would answer the hung request.
                idleTimeout: 0,
                fetch: (request) => {
                  const path = new URL(request.url).pathname
                  asked.push(path)
                  return path === row.hung ? new Promise<Response>(() => {}) : row.server.respond(path)
                },
              }),
            ),
            (fake) => Effect.promise(() => fake.stop(true)),
          )
          const plugins = yield* Plugin.Service
          const models = yield* Model.Service
          const config = yield* Config.Test
          const http = yield* HttpClient.HttpClient
          yield* config.setEntries([
            new Document({
              type: "document",
              info: decode({
                providers: { [row.server.providerID]: { settings: { baseURL: `${fake.url.origin}/v1` } } },
              }),
            }),
          ])
          const host = yield* PluginHost.make(plugins)
          const started = time.now()
          yield* row.server.plugin.effect(host).pipe(
            Effect.provideService(
              HttpClient.HttpClient,
              HttpClient.transform(http, (response, request) =>
                new URL(request.url).pathname === row.hung ? response : time.work(response),
              ),
            ),
            Effect.provideService(Clock.Clock, time.clock),
          )
          expect(time.now() - started).toBe(1_000)
          expect(asked).toContain(row.hung)
          expect(
            (yield* models.available()).filter((model) => String(model.providerID) === row.server.providerID),
          ).toEqual([])
        }),
      CORE_STALL_LIMIT,
    )
})
