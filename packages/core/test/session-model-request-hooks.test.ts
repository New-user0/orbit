import { describe, expect, setDefaultTimeout } from "bun:test"
import { HttpOptions, LanguageModel, mergeHttpOptions } from "@orbit/ai"
import { Anthropic } from "@orbit/ai/providers"
import { OpenAIChat } from "@orbit/ai/protocols"
import { Agent } from "@orbit/schema/agent"
import { Money } from "@orbit/schema/money"
import { Session } from "@orbit/schema/session"
import { SessionMessage } from "@orbit/schema/session-message"
import type { SessionRequestKind } from "@orbit/plugin/effect/session"
import { Location } from "@orbit/core/location"
import { PluginHooks } from "@orbit/core/plugin/hooks"
import { Project } from "@orbit/core/project"
import { AbsolutePath } from "@orbit/core/schema"
import { SessionModelRequest } from "@orbit/core/session/model-request"
import { SessionModelTransport } from "@orbit/core/session/model-transport"
import { SessionRunnerModel } from "@orbit/core/session/runner/model"
import { toSessionError } from "@orbit/core/session/to-session-error"
import { DateTime, Effect, Stream } from "effect"
import { HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)

const it = testEffect(PluginTestLayer)

const KINDS: ReadonlyArray<SessionRequestKind> = ["primary", "compaction", "title", "generate"]

const session = Session.Info.make({
  id: Session.ID.make("ses_hook_kind"),
  projectID: Project.ID.global,
  cost: Money.USD.zero,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
  location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
})
const model = SessionRunnerModel.resolved(OpenAIChat.route.model({ id: "gpt-5.5", provider: "test" }), {
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  cost: [],
  limit: { context: 200_000, output: 32_000 },
})
const transport = SessionModelTransport.Service.of({
  bind: () => ({ execute: () => Effect.die("unused WebSocket execution") }),
  close: () => Effect.void,
  closeAll: Effect.void,
})

describe("SessionModelRequest HTTP hooks", () => {
  it.effect("tags every Session request kind on http.request and http.response", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const seen: Array<{ hook: string; kind: SessionRequestKind; agent: Agent.ID }> = []
      yield* hooks.register("session", "http.request", (event) =>
        Effect.sync(() => {
          seen.push({ hook: "request", kind: event.kind, agent: event.agent })
        }),
      )
      yield* hooks.register("session", "http.response", (event) =>
        Effect.sync(() => {
          seen.push({ hook: "response", kind: event.kind, agent: event.agent })
        }),
      )
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))

      for (const kind of KINDS) {
        const prepared = yield* requests[kind]({
          session,
          agent: Agent.ID.make("build"),
          model,
          system: [],
          messages: [],
        })
        const http = prepared.options.http
        if (!http) throw new Error(`Expected HTTP middleware for ${kind}`)
        yield* http(HttpClientRequest.post("https://example.test/v1/chat/completions"), (request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}", { status: 200 }))),
        )
      }

      expect(seen).toEqual(
        KINDS.flatMap((kind) => [
          { hook: "request", kind, agent: Agent.ID.make("build") },
          { hook: "response", kind, agent: Agent.ID.make("build") },
        ]),
      )
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  describe("stream idle limit after a model.request reroute", () => {
    const firstParty = (chunkTimeout?: number) => {
      const anthropic = Anthropic.configure({ apiKey: "test" }).model("claude-sonnet-4-6")
      return SessionRunnerModel.resolved(
        chunkTimeout === undefined
          ? anthropic
          : LanguageModel.update(anthropic, { defaults: { http: new HttpOptions({ chunkTimeout }) } }),
        {
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          cost: [],
          limit: { context: 200_000, output: 32_000 },
        },
      )
    }
    const cases = [
      {
        name: "keeps the first-party 90 s limit when no hook moves the endpoint",
        baseURL: undefined,
        expected: 90_000,
      },
      {
        name: "resets to 300 s when a hook moves the endpoint to a gateway",
        baseURL: "https://gateway.example.test/v1",
        expected: 300_000,
      },
    ]
    for (const item of cases)
      it.effect(item.name, () =>
        Effect.gen(function* () {
          const hooks = yield* PluginHooks.Service
          if (item.baseURL !== undefined)
            yield* hooks.register("session", "model.request", (event) =>
              Effect.sync(() => {
                event.baseURL = item.baseURL
              }),
            )
          const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
          const prepared = yield* requests.primary({
            session,
            agent: Agent.ID.make("build"),
            model: firstParty(),
            system: [],
            messages: [],
          })
          // The client merges route defaults, then model defaults, then the request.
          const http = mergeHttpOptions(
            prepared.request.model.route.defaults.http,
            prepared.request.model.defaults?.http,
            prepared.request.http,
          )
          expect(http?.chunkTimeout).toBe(item.expected)
        }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
      )

    it.effect("lets a configured chunkTimeout win over the reset", () =>
      Effect.gen(function* () {
        const hooks = yield* PluginHooks.Service
        yield* hooks.register("session", "model.request", (event) =>
          Effect.sync(() => {
            event.baseURL = "https://gateway.example.test/v1"
          }),
        )
        const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
        const prepared = yield* requests.primary({
          session,
          agent: Agent.ID.make("build"),
          model: firstParty(600_000),
          system: [],
          messages: [],
        })
        const http = mergeHttpOptions(
          prepared.request.model.route.defaults.http,
          prepared.request.model.defaults?.http,
          prepared.request.http,
        )
        expect(http?.chunkTimeout).toBe(600_000)
      }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
    )
  })

  it.effect("offers the WebSocket executor alongside HTTP hooks and routes the WebSocket hooks", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const seen: string[] = []
      yield* hooks.register("session", "http.request", () => Effect.sync(() => void seen.push("http.request")))
      yield* hooks.register("session", "experimental.ws.handshake", (event) =>
        Effect.sync(() => {
          seen.push(`handshake:${event.kind}:${event.url}`)
          event.headers.authorization = "Bearer minted"
          delete event.headers["api-key"]
        }),
      )
      yield* hooks.register("session", "experimental.ws.send", (event) =>
        Effect.sync(() => {
          seen.push(`send:${event.kind}:${event.frame}`)
          event.frame = `${event.frame}+plugin`
        }),
      )
      yield* hooks.register("session", "experimental.ws.receive", (event) =>
        Effect.sync(() => {
          seen.push(`receive:${event.kind}:${event.frame}`)
          event.frame = event.frame.toUpperCase()
        }),
      )
      const bound: Array<{ url: string; headers: Record<string, string> }> = []
      const frames: string[] = []
      const websocketTransport = SessionModelTransport.Service.of({
        bind: (_sessionID, interceptor) => ({
          execute: () =>
            Effect.gen(function* () {
              if (!interceptor?.handshake || !interceptor.send || !interceptor.receive)
                throw new Error("Expected a full WebSocket interceptor")
              bound.push(
                yield* interceptor.handshake({ url: "wss://example.test/v1/responses", headers: { "api-key": "k" } }),
              )
              frames.push(yield* interceptor.send("create"))
              frames.push(yield* interceptor.receive("created"))
              return { frames: Stream.empty, complete: Effect.void }
            }),
        }),
        close: () => Effect.void,
        closeAll: Effect.void,
      })
      const requests = yield* SessionModelRequest.Service.pipe(
        Effect.provide(SessionModelRequest.layer),
        Effect.provideService(SessionModelTransport.Service, websocketTransport),
      )
      const prepared = yield* requests.primary({
        session,
        agent: Agent.ID.make("build"),
        model: SessionRunnerModel.resolved(OpenAIChat.route.model({ id: "gpt-5.5", provider: "test" }), {
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          cost: [],
          limit: { context: 200_000, output: 32_000 },
          transport: "websocket",
        }),
        system: [],
        messages: [],
        webSocket: "session",
      })

      expect(prepared.options.http).toBeDefined()
      expect(prepared.options.webSocket).toBeDefined()
      yield* prepared.options.webSocket!.execute({} as never)
      expect(bound).toEqual([{ url: "wss://example.test/v1/responses", headers: { authorization: "Bearer minted" } }])
      expect(frames).toEqual(["create+plugin", "CREATED"])
      expect(seen).toEqual([
        "handshake:primary:wss://example.test/v1/responses",
        "send:primary:create",
        "receive:primary:created",
      ])
    }),
  )
})

describe("SessionModelRequest without tools", () => {
  it.effect("turns away a tool call in a request that offered no tools as tool.unavailable", () =>
    Effect.gen(function* () {
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const prepared = yield* requests.title({
        session,
        agent: Agent.ID.make("build"),
        model,
        system: [],
        messages: [],
      })

      const error = yield* prepared
        .executeTool({
          sessionID: session.id,
          agent: Agent.ID.make("build"),
          messageID: SessionMessage.ID.make("msg_no_tools"),
          call: { type: "tool-call", id: "call_no_tools", name: "Edit", input: {} },
        })
        .pipe(Effect.flip)
      expect(toSessionError(error)).toEqual({
        type: "tool.unavailable",
        message: "Tools are not available for this request",
      })
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )
})
