import { Config } from "@orbit/core/config"
import { Model } from "@orbit/core/model"
import { Plugin } from "@orbit/core/plugin"
import { PluginHost } from "@orbit/core/plugin/host"
import { LMStudioPlugin } from "@orbit/core/plugin/provider/lmstudio"
import { VLLMPlugin } from "@orbit/core/plugin/provider/vllm"
import { Provider } from "@orbit/core/provider"
import { Document, Info } from "@orbit/schema/config"
import { describe, expect } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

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
})
