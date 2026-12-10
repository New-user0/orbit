import { Bus } from "@orbit/core/bus"
import { Config } from "@orbit/core/config"
import { Integration } from "@orbit/core/integration"
import { Model } from "@orbit/core/model"
import { Plugin } from "@orbit/core/plugin"
import { PluginHost } from "@orbit/core/plugin/host"
import { LMStudioPlugin, make } from "@orbit/core/plugin/provider/lmstudio"
import { ProviderPlugins } from "@orbit/core/plugin/provider"
import { Provider } from "@orbit/core/provider"
import { Document, Event, Info } from "@orbit/schema/config"
import { describe, expect, test, setDefaultTimeout } from "bun:test"
import { Duration, Effect, Fiber, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)

const it = testEffect(Layer.merge(PluginTestLayer, Config.testLayer()))
const decode = Schema.decodeUnknownSync(Info)

const addPlugin = Effect.fn(function* (origin: string, interval: Duration.Input = "1 hour") {
  const plugin = yield* Plugin.Service
  const host = yield* PluginHost.make(plugin)
  yield* make(origin, interval).effect(host)
})

function eventually<A>(
  effect: Effect.Effect<A>,
  predicate: (value: A) => boolean,
  remaining = 3000,
): Effect.Effect<A, Error> {
  return Effect.gen(function* () {
    const value = yield* effect
    if (predicate(value)) return value
    if (remaining === 0) return yield* Effect.fail(new Error("Timed out waiting for value"))
    yield* Effect.promise(() => Bun.sleep(1))
    return yield* eventually(effect, predicate, remaining - 1)
  })
}

describe("LMStudioPlugin", () => {
  test("is registered as a built-in provider plugin", () => {
    expect(LMStudioPlugin.id).toBe("orbit.provider.lmstudio")
    expect(ProviderPlugins.map((item) => item.id)).toContain("orbit.provider.lmstudio")
  })

  it.live("discovers local language models with their capabilities and effective context", () =>
    Effect.acquireUseRelease(
      Effect.sync(() =>
        Bun.serve({
          port: 0,
          fetch: () =>
            Response.json({
              models: [
                {
                  type: "llm",
                  key: "google/gemma-4-26b-a4b",
                  display_name: "Gemma 4 26B A4B",
                  architecture: "gemma4",
                  loaded_instances: [{ config: { context_length: 32_768 } }, { config: { context_length: 16_384 } }],
                  max_context_length: 262_144,
                  capabilities: { vision: true, trained_for_tool_use: true },
                },
                {
                  type: "llm",
                  key: "deepseek-r1",
                  display_name: "DeepSeek R1",
                  architecture: "deepseek",
                  loaded_instances: [],
                  max_context_length: 131_072,
                  capabilities: { vision: false, trained_for_tool_use: false },
                },
                {
                  type: "llm",
                  key: "unknown-context",
                  display_name: "Unknown Context",
                  loaded_instances: [],
                  max_context_length: 0,
                },
                {
                  type: "embedding",
                  key: "nomic-embed",
                  display_name: "Nomic Embed",
                  loaded_instances: [],
                  max_context_length: 2048,
                },
              ],
            }),
        }),
      ),
      (server) =>
        Effect.gen(function* () {
          const providers = yield* Provider.Service
          const modelState = yield* Model.Service
          yield* addPlugin(server.url.origin)
          const providerID = Provider.ID.make("lmstudio")
          const gemma = yield* eventually(
            modelState.get(providerID, Model.ID.make("google/gemma-4-26b-a4b")),
            (model) => model !== undefined,
          )

          expect(yield* providers.get(providerID)).toEqual({
            id: providerID,
            name: "LM Studio",
            activation: "enabled",
            package: "@orbit/ai/providers/openai-compatible",
            settings: { baseURL: `${server.url.origin}/v1`, provider: "lmstudio", apiKey: "" },
          })
          expect((yield* providers.available()).map((provider) => provider.id)).toContain(providerID)
          expect(gemma).toMatchObject({
            family: "gemma4",
            name: "Gemma 4 26B A4B",
            capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
            limit: { context: 16_384, output: 32_000 },
          })
          expect(yield* modelState.get(providerID, Model.ID.make("deepseek-r1"))).toMatchObject({
            capabilities: { tools: false, input: ["text"], output: ["text"] },
            limit: { context: 131_072, output: 32_000 },
          })
          expect(yield* modelState.get(providerID, Model.ID.make("unknown-context"))).toMatchObject({
            limit: { context: 200_000, output: 32_000 },
          })
          expect(yield* modelState.get(providerID, Model.ID.make("nomic-embed"))).toBeUndefined()
        }),
      (server) => Effect.promise(() => server.stop(true)),
    ),
  )

  it.live("refreshes the catalog when LM Studio models change", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const models: Array<Record<string, unknown>> = []
        return {
          models,
          server: Bun.serve({ port: 0, fetch: () => Response.json({ models }) }),
        }
      }),
      ({ models, server }) =>
        Effect.gen(function* () {
          const providers = yield* Provider.Service
          const modelState = yield* Model.Service
          const providerID = Provider.ID.make("lmstudio")
          yield* addPlugin(server.url.origin, "5 millis")
          expect(yield* providers.get(providerID)).toBeUndefined()

          models.push({
            type: "llm",
            key: "qwen/qwen3-coder",
            display_name: "Qwen 3 Coder",
            architecture: "qwen3",
            loaded_instances: [],
            max_context_length: 65_536,
            capabilities: { vision: false, trained_for_tool_use: true },
          })
          expect(
            yield* eventually(
              modelState.get(providerID, Model.ID.make("qwen/qwen3-coder")),
              (model) => model !== undefined,
            ),
          ).toMatchObject({ name: "Qwen 3 Coder" })

          models.splice(0)
          yield* eventually(providers.get(providerID), (provider) => provider === undefined)
        }),
      ({ server }) => Effect.promise(() => server.stop(true)),
    ),
  )

  it.live(
    "discovers from configured endpoints with bearer authentication",
    () =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const requests: Array<{ authorization: string | null; path: string }> = []
          const model = (key: string) => ({
            type: "llm",
            key,
            display_name: key,
            loaded_instances: [],
            max_context_length: 32_768,
          })
          return {
            requests,
            initial: Bun.serve({ port: 0, fetch: () => Response.json({ models: [model("initial-model")] }) }),
            configured: Bun.serve({
              port: 0,
              fetch: (request) => {
                requests.push({
                  authorization: request.headers.get("authorization"),
                  path: new URL(request.url).pathname,
                })
                return Response.json({ models: [model("configured-model")] })
              },
            }),
          }
        }),
        ({ requests, initial, configured }) =>
          Effect.gen(function* () {
            const bus = yield* Bus.Service
            const providers = yield* Provider.Service
            const modelState = yield* Model.Service
            const config = yield* Config.Test
            const providerID = Provider.ID.make("lmstudio")
            yield* addPlugin(initial.url.origin)
            yield* eventually(
              modelState.get(providerID, Model.ID.make("initial-model")),
              (model) => model !== undefined,
            )

            const baseURL = `${configured.url.origin}/proxy/v1`
            yield* config.setEntries([configuration(baseURL, "secret")])
            yield* bus.publish(Event.Updated, {})
            yield* eventually(
              modelState.get(providerID, Model.ID.make("configured-model")),
              (model) => model !== undefined,
            )

            expect(requests).toContainEqual({ authorization: "Bearer secret", path: "/proxy/api/v1/models" })
            expect(yield* modelState.get(providerID, Model.ID.make("initial-model"))).toBeUndefined()
            expect((yield* providers.get(providerID))?.settings).toEqual({
              baseURL,
              provider: "lmstudio",
              apiKey: "secret",
            })

            requests.splice(0)
            yield* config.setEntries([configuration(baseURL, "secret"), configuration(baseURL, null)])
            yield* bus.publish(Event.Updated, {})
            yield* eventually(providers.get(providerID), (provider) => provider?.settings?.apiKey === "")
            expect(requests).toContainEqual({ authorization: null, path: "/proxy/api/v1/models" })
          }),
        ({ initial, configured }) => Effect.promise(() => Promise.all([initial.stop(true), configured.stop(true)])),
      ),
    CORE_STALL_LIMIT,
  )

  // Forced: the first server holds the first discovery, and the config change is published while it is held, before the
  // plugin has started. A plugin that subscribed only after that discovery would miss it and keep the first server, and
  // one that ended its activation with that dropped answer would leave the new server's models to the unawaited reload.
  it.live("uses a config change published while the first discovery is held", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const asked = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const model = (key: string) => ({
          type: "llm",
          key,
          display_name: key,
          loaded_instances: [],
          max_context_length: 32_768,
        })
        return {
          asked,
          release,
          first: Bun.serve({
            port: 0,
            fetch: async () => {
              asked.resolve()
              await release.promise
              return Response.json({ models: [model("first-model")] })
            },
          }),
          next: Bun.serve({ port: 0, fetch: () => Response.json({ models: [model("configured-model")] }) }),
        }
      }),
      (state) =>
        Effect.gen(function* () {
          const bus = yield* Bus.Service
          const providers = yield* Provider.Service
          const modelState = yield* Model.Service
          const config = yield* Config.Test
          const providerID = Provider.ID.make("lmstudio")
          const start = yield* addPlugin(state.first.url.origin).pipe(Effect.forkChild)
          yield* Effect.promise(() => state.asked.promise)

          const baseURL = `${state.next.url.origin}/v1`
          yield* config.setEntries([configuration(baseURL, null)])
          yield* bus.publish(Event.Updated, {})
          state.release.resolve()
          yield* Fiber.join(start)

          // Activation ends only once the new endpoint's models are in, as the ACP catalog's single read needs.
          expect(yield* modelState.get(providerID, Model.ID.make("configured-model"))).toBeDefined()
          expect(yield* modelState.get(providerID, Model.ID.make("first-model"))).toBeUndefined()
          expect((yield* providers.get(providerID))?.settings?.baseURL).toBe(baseURL)
        }),
      (state) =>
        Effect.promise(() => {
          state.release.resolve()
          return Promise.all([state.first.stop(true), state.next.stop(true)])
        }),
    ),
  )

  it.live("shares discovery requests across plugin instances", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const requests = { count: 0 }
        return {
          requests,
          server: Bun.serve({
            port: 0,
            fetch: () => {
              requests.count++
              return Response.json({
                models: [
                  {
                    type: "llm",
                    key: "shared-model",
                    display_name: "Shared Model",
                    loaded_instances: [],
                    max_context_length: 32_768,
                  },
                ],
              })
            },
          }),
        }
      }),
      ({ requests, server }) =>
        Effect.gen(function* () {
          const modelState = yield* Model.Service
          yield* addPlugin(server.url.origin)
          yield* addPlugin(server.url.origin)
          yield* eventually(
            modelState.get(Provider.ID.make("lmstudio"), Model.ID.make("shared-model")),
            (model) => model !== undefined,
          )
          expect(requests.count).toBe(1)
        }),
      ({ server }) => Effect.promise(() => server.stop(true)),
    ),
  )

  it.live("replaces the credential-gated Models.dev catalog when discovery succeeds", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const models = [
          {
            type: "llm",
            key: "discovered-model",
            display_name: "Discovered Model",
            loaded_instances: [],
            max_context_length: 32_768,
          },
        ]
        return { models, server: Bun.serve({ port: 0, fetch: () => Response.json({ models }) }) }
      }),
      ({ models, server }) =>
        Effect.gen(function* () {
          const providers = yield* Provider.Service
          const modelState = yield* Model.Service
          const integrations = yield* Integration.Service
          const providerID = Provider.ID.make("lmstudio")
          yield* integrations.transform((editor) => {
            editor.update(Integration.ID.make("lmstudio"), (integration) => {
              integration.name = "LMStudio"
            })
            editor.method.update({
              integrationID: Integration.ID.make("lmstudio"),
              method: { type: "env", names: ["LMSTUDIO_API_KEY"] },
            })
          })
          yield* providers.transform((editor) => {
            editor.update(providerID, (provider) => {
              provider.name = "LMStudio"
              provider.package = "@orbit/ai/providers/openai-compatible"
              provider.integrationID = Integration.ID.make("lmstudio")
            })
            editor.models.update(providerID, Model.ID.make("static-model"), () => {})
          })

          expect((yield* providers.available()).map((provider) => provider.id)).not.toContain(providerID)
          yield* addPlugin(server.url.origin, "5 millis")
          yield* eventually(
            modelState.get(providerID, Model.ID.make("discovered-model")),
            (model) => model !== undefined,
          )

          expect(yield* integrations.get(Integration.ID.make("lmstudio"))).toBeUndefined()
          expect((yield* providers.get(providerID))?.integrationID).toBeUndefined()
          expect(yield* modelState.get(providerID, Model.ID.make("static-model"))).toBeUndefined()
          expect((yield* providers.available()).map((provider) => provider.id)).toContain(providerID)

          yield* integrations.transform((editor) => {
            editor.update(Integration.ID.make("lmstudio"), (integration) => {
              integration.name = "Configured LM Studio"
            })
            editor.method.update({ integrationID: Integration.ID.make("lmstudio"), method: { type: "key" } })
          })
          expect((yield* providers.available()).map((provider) => provider.id)).toContain(providerID)

          models.splice(0)
          yield* eventually(
            providers.snapshot(),
            (snapshot) => snapshot.records.get(providerID)?.models.has(Model.ID.make("static-model")) === true,
          )
          expect(yield* modelState.get(providerID, Model.ID.make("discovered-model"))).toBeUndefined()
          expect(yield* modelState.get(providerID, Model.ID.make("static-model"))).toBeUndefined()
          expect(yield* integrations.get(Integration.ID.make("lmstudio"))).toBeDefined()
          expect((yield* providers.get(providerID))?.integrationID).toBe(Integration.ID.make("lmstudio"))
        }),
      ({ server }) => Effect.promise(() => server.stop(true)),
    ),
  )

  // The first discovery is awaited at start, and the loop after it waits the interval before it asks again. The test
  // clock is held, so that wait never ends here. The answer it keeps is dated in real time, so a loop that asked again
  // without the wait would reach LM Studio once 20 ms of real time had passed.
  it.effect("asks once at start and waits the interval before it asks again", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const state = { asked: 0 }
        const server = Bun.serve({
          port: 0,
          fetch: (request) => {
            if (new URL(request.url).pathname === "/api/v1/models") state.asked++
            return Response.json({ models: [] })
          },
        })
        return { state, server }
      }),
      ({ state, server }) =>
        Effect.gen(function* () {
          yield* addPlugin(server.url.origin, "20 millis")
          expect(state.asked).toBe(1)

          yield* TestClock.withLive(Effect.sleep("200 millis"))
          expect(state.asked).toBe(1)
        }),
      ({ server }) => Effect.promise(() => server.stop(true)),
    ),
  )
})

function configuration(baseURL: string, apiKey: string | null) {
  return new Document({
    type: "document",
    info: decode({ providers: { lmstudio: { settings: { baseURL, apiKey } } } }),
  })
}
