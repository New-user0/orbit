import { define } from "@orbit/plugin/effect/plugin"
import type { Entry } from "@orbit/schema/config"
import { Clock, Duration, Effect, FiberHandle, Schema, Semaphore, Stream } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import { Config } from "../../config.js"
import { Model } from "../../model.js"
import type { PluginInternal } from "../internal.js"
import { foldSettings } from "./configured.js"

const providerID = "ollama"

const Details = Schema.Struct({
  parent_model: Schema.String.pipe(Schema.optional),
  format: Schema.String,
  family: Schema.String,
  families: Schema.Array(Schema.String).pipe(Schema.optional),
  parameter_size: Schema.String,
  quantization_level: Schema.String,
})

const RemoteModel = Schema.Struct({
  name: Schema.String,
  model: Schema.String,
  remote_model: Schema.String.pipe(Schema.optional),
  remote_host: Schema.String.pipe(Schema.optional),
  modified_at: Schema.String,
  size: Schema.Int,
  digest: Schema.String,
  details: Details,
})

const TagsResponse = Schema.Struct({ models: Schema.Array(RemoteModel) })
const ShowRequest = Schema.Struct({ model: Schema.String })
const ShowResponse = Schema.Struct({
  parameters: Schema.String.pipe(Schema.optional),
  license: Schema.String.pipe(Schema.optional),
  modified_at: Schema.String.pipe(Schema.optional),
  details: Details.pipe(Schema.optional),
  template: Schema.String.pipe(Schema.optional),
  capabilities: Schema.Array(Schema.String).pipe(Schema.optional),
  model_info: Schema.Record(Schema.String, Schema.Unknown).pipe(Schema.optional),
})

type DiscoveredModel = typeof RemoteModel.Type & { show: typeof ShowResponse.Type }
type Discovery = {
  checked: number
  apiKey?: string
  models?: DiscoveredModel[]
  shows: Map<string, { digest: string; info: typeof ShowResponse.Type }>
}

const discovery = new Map<string, Discovery>()
const discoveryLock = Semaphore.makeUnsafe(1)

// Ollama serves no more than OLLAMA_CONTEXT_LENGTH and silently drops the oldest messages beyond it, so Orbit must
// compact against the served window rather than the model's trained maximum.
export function make(
  origin = "http://127.0.0.1:11434",
  interval: Duration.Input = "30 seconds",
  served = Number(process.env.OLLAMA_CONTEXT_LENGTH) || undefined,
) {
  return define({
    id: "orbit.provider.ollama",
    effect: Effect.fn(function* (ctx) {
      const http = HttpClient.filterStatusOk(yield* HttpClient.HttpClient)
      const config = yield* Config.Service
      const source = { current: configured(yield* config.entries(), origin) }
      const loaded = { models: [] as DiscoveredModel[], hash: "[]" }

      yield* ctx.integration.transform((integrations) => {
        if (loaded.models.length === 0) return
        integrations.remove(providerID)
      })

      yield* ctx.provider.transform((providers) => {
        if (loaded.models.length === 0) return
        for (const model of providers.get(providerID)?.models.values() ?? []) {
          providers.models.remove(providerID, model.id)
        }
        providers.update(providerID, (provider) => {
          provider.name = "Ollama"
          provider.activation = "enabled"
          provider.package = "@orbit/ai/providers/openai-compatible"
          provider.settings = {
            baseURL: source.current.baseURL,
            provider: providerID,
            apiKey: source.current.apiKey ?? "",
          }
          provider.integrationID = undefined
        })
        for (const item of loaded.models) {
          providers.models.update(providerID, item.model, (model) => {
            model.modelID = Model.ID.make(item.model)
            model.name = item.name || item.model
            model.family = item.show.details?.family
              ? Model.Family.make(item.show.details.family)
              : item.details.family
                ? Model.Family.make(item.details.family)
                : undefined
            const native = item.show.capabilities?.includes("tools") ?? false
            // Models without native tool calling still get tools, described in the prompt and parsed from the reply.
            if (!native) model.compatibility = { ...model.compatibility, toolCalling: "text" }
            model.capabilities = {
              tools: true,
              input: ["text", ...(item.show.capabilities?.includes("vision") ? ["image"] : [])],
              output: ["text"],
            }
            const context = Object.entries(item.show.model_info ?? {}).flatMap(([key, value]) =>
              key.endsWith(".context_length") && typeof value === "number" && value > 0 ? [value] : [],
            )[0]
            const limit = served ? Math.min(context ?? served, served) : context
            if (limit !== undefined) model.limit.context = limit
          })
        }
      })

      const discover = Effect.fn("OllamaPlugin.discover")(function* () {
        const current = source.current
        if (!current.tagsEndpoint || !current.showEndpoint) return undefined
        const marks: { prior?: Discovery; written?: Discovery } = {}
        return yield* discoveryLock.withPermit(
          Effect.gen(function* () {
            // The time comes from the Effect clock, the one the refresh loop sleeps on, so a test that moves that clock
            // moves the freshness of a cached discovery with it.
            const now = yield* Clock.currentTimeMillis
            const cached = discovery.get(current.tagsEndpoint)
            marks.prior = cached
            if (cached && cached.apiKey === current.apiKey && now - cached.checked < Duration.toMillis(interval))
              return { source: current, models: cached.models }
            const previous: Discovery =
              cached && cached.apiKey === current.apiKey
                ? cached
                : { checked: 0, apiKey: current.apiKey, shows: new Map() }
            marks.written = { ...previous, checked: now, apiKey: current.apiKey }
            discovery.set(current.tagsEndpoint, marks.written)
            const tagsRequest = current.apiKey
              ? HttpClientRequest.get(current.tagsEndpoint).pipe(
                  HttpClientRequest.acceptJson,
                  HttpClientRequest.bearerToken(current.apiKey),
                )
              : HttpClientRequest.get(current.tagsEndpoint).pipe(HttpClientRequest.acceptJson)
            const response = yield* http
              .execute(tagsRequest)
              .pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(TagsResponse)), Effect.timeout("1 second"))
            const summaries = response.models
              .filter((model) => model.model.length > 0)
              .toSorted((a, b) => a.model.localeCompare(b.model))
            const shows = new Map<string, { digest: string; info: typeof ShowResponse.Type }>()
            const models = yield* Effect.forEach(
              summaries,
              (model) =>
                Effect.gen(function* () {
                  const saved = previous.shows.get(model.model)
                  const info =
                    saved?.digest === model.digest
                      ? saved.info
                      : yield* HttpClientRequest.post(current.showEndpoint).pipe(
                          HttpClientRequest.acceptJson,
                          current.apiKey ? HttpClientRequest.bearerToken(current.apiKey) : (request) => request,
                          HttpClientRequest.schemaBodyJson(ShowRequest)({ model: model.model }),
                          Effect.flatMap(http.execute),
                          Effect.flatMap(HttpClientResponse.schemaBodyJson(ShowResponse)),
                          Effect.timeout("1 second"),
                        )
                  shows.set(model.model, { digest: model.digest, info })
                  return { ...model, show: info }
                }).pipe(Effect.orElseSucceed(() => undefined)),
              { concurrency: 4 },
            )
            const filtered = models.filter(
              (model): model is DiscoveredModel =>
                model !== undefined && (model.show.capabilities?.includes("completion") ?? false),
            )
            discovery.set(current.tagsEndpoint, {
              checked: yield* Clock.currentTimeMillis,
              apiKey: current.apiKey,
              models: filtered,
              shows,
            })
            return { source: current, models: filtered }
          }).pipe(
            // A discovery that was interrupted, timed out or failed leaves the cache as it was before it began, so the
            // next one asks again instead of answering "no models" until the interval ends (FU-M3-385).
            Effect.onError(() =>
              Effect.sync(() => {
                if (!marks.written || discovery.get(current.tagsEndpoint) !== marks.written) return
                if (marks.prior) discovery.set(current.tagsEndpoint, marks.prior)
                else discovery.delete(current.tagsEndpoint)
              }),
            ),
          ),
        )
      })

      const refresh = Effect.fn("OllamaPlugin.refresh")(function* () {
        const result = yield* discover()
        if (!result?.models || result.source !== source.current) return
        const hash = JSON.stringify(result.models)
        if (hash === loaded.hash) return
        loaded.models = result.models
        loaded.hash = hash
        yield* ctx.integration.reload()
        yield* ctx.provider.reload()
      })

      // Keep the last successful inventory through transient outages instead of flickering model availability. While
      // nothing was discovered yet, a failed discovery is tried again after 1 second, doubling up to the interval.
      const keep = (answered: boolean, backoff: number): Effect.Effect<void> => {
        const wait = answered || loaded.models.length > 0 ? Duration.toMillis(interval) : backoff
        return Effect.sleep(wait).pipe(
          Effect.andThen(refresh().pipe(Effect.as(true), Effect.orElseSucceed(() => false))),
          Effect.flatMap((ok) => keep(ok, Math.min(backoff * 2, Duration.toMillis(interval)))),
        )
      }
      const firstPause = Math.min(1_000, Duration.toMillis(interval))
      const loop = yield* FiberHandle.make<void>()
      // Subscribe before the first discovery is awaited: a config change published while it runs moves the source, and
      // the answer from the old source is then dropped by refresh.
      const reload = Effect.fn("OllamaPlugin.reload")(function* () {
        const next = configured(yield* config.entries(), origin)
        if (
          next.baseURL === source.current.baseURL &&
          next.apiKey === source.current.apiKey &&
          next.tagsEndpoint === source.current.tagsEndpoint
        )
          return
        source.current = next
        loaded.models = []
        loaded.hash = "[]"
        yield* ctx.integration.reload()
        yield* ctx.provider.reload()
        const answered = yield* refresh().pipe(Effect.as(true), Effect.orElseSucceed(() => false))
        // A new source is a first read again: the old loop ends here and its pauses start over at 1 second, instead of
        // going on from the pause the old source's loop had doubled to.
        yield* FiberHandle.run(loop, keep(answered, firstPause))
      })
      yield* ctx.event.subscribe().pipe(
        Stream.filter((event) => event.type === "config.updated"),
        Stream.runForEach(reload),
        Effect.forkScoped({ startImmediately: true }),
      )
      // The first run is awaited, so a session that starts right after the location resolves its default model from
      // the discovered catalog instead of finding it empty. Each request has its own 1 second limit. When a config
      // change moved the source during that run, its answer was dropped and the new source's run is in the reload fiber,
      // which nothing waits for: the run is awaited again until it read the source that is current.
      const read = { source: source.current, answered: false }
      read.answered = yield* refresh().pipe(Effect.as(true), Effect.orElseSucceed(() => false))
      while (read.source !== source.current) {
        read.source = source.current
        read.answered = yield* refresh().pipe(Effect.as(true), Effect.orElseSucceed(() => false))
      }
      yield* FiberHandle.run(loop, keep(read.answered, firstPause))
    }),
  } satisfies PluginInternal.InternalPlugin)
}

export const OllamaPlugin = make()

function configured(entries: readonly Entry[], origin: string) {
  const settings = foldSettings(entries, providerID, undefined)
  const baseURL = (
    typeof settings?.baseURL === "string" ? settings.baseURL : `${origin.replace(/\/+$/, "")}/v1`
  ).replace(/\/+$/, "")
  const apiKey = typeof settings?.apiKey === "string" ? settings.apiKey : undefined
  if (!URL.canParse(baseURL)) return { baseURL, apiKey }
  const url = new URL(baseURL)
  if (url.protocol !== "http:" && url.protocol !== "https:") return { baseURL, apiKey }
  const prefix = url.pathname.endsWith("/v1") ? url.pathname.slice(0, -3) : url.pathname.replace(/\/+$/, "")
  url.pathname = `${prefix}/api/tags`
  url.search = ""
  url.hash = ""
  const tagsEndpoint = url.toString()
  url.pathname = `${prefix}/api/show`
  return { baseURL, apiKey, tagsEndpoint, showEndpoint: url.toString() }
}
