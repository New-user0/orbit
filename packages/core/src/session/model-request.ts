export * as SessionModelRequest from "./model-request.js"

import {
  DEFAULT_HTTP_TIMEOUT_MS,
  GenerationOptions,
  type GenerationOptionsFields,
  HttpOptions,
  LanguageModel,
  LLM,
  LLMRequest,
  type Media,
  Message,
  SystemPart,
  type ToolCall,
} from "@orbit/ai"
import type { StreamOptions } from "@orbit/ai/route"
import type {
  SessionCompaction,
  SessionContext,
  SessionGenerate,
  SessionRequest,
  SessionRequestKind,
  SessionTitle,
} from "@orbit/plugin/effect/session"
import type { Agent } from "@orbit/schema/agent"
import type { Model } from "@orbit/schema/model"
import type { Content } from "@orbit/schema/tool"
import { Cause, Context, Effect, Layer, Result, Stream } from "effect"
import { HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import { makeLocationNode } from "@orbit/util/effect/app-node"
import { App } from "../app.js"
import { Permission } from "../permission.js"
import { PluginHooks } from "../plugin/hooks.js"
import { ToolNames } from "../tool/names.js"
import { QuestionTool } from "../tool/plugin/question.js"
import { ToolTraits } from "../tool/traits.js"
import { Tool } from "../tool.js"
import { SessionAffinity } from "./affinity.js"
import { SessionModelTransport } from "./model-transport.js"
import { SessionOutput } from "./output.js"
import { SessionProviderContext } from "./provider-context.js"
import { SessionRunnerModel } from "./runner/model.js"
import { SessionSchema } from "./schema.js"
import { SessionSystemPrompt } from "./system-prompt.js"
import { toLLMMessages, type LoweredInsertion } from "./runner/to-llm-message.js"
import type { SessionMessage } from "./message.js"

const IMAGE_BYTES_TRIGGER = 25 * 1024 * 1024 // 25 MiB
const IMAGE_BYTES_TARGET = 15 * 1024 * 1024 // 15 MiB
const IMAGE_REMOVED =
  "[This image was removed to reduce the request size and is no longer visible. Do not make claims about its contents from memory. If needed, retrieve it again with an available tool or ask the user to attach it again.]"
const GENERATION_KEYS = new Set(Object.keys(GenerationOptions.fields))
// Used when the catalog has no output limit for the model.
const OUTPUT_TOKEN_FALLBACK = 32_000
// No reply needs more, however much the model allows.
const OUTPUT_TOKEN_MAX = 256_000
// A summary never needs more, and a request asking for more cannot be shrunk to fit a window the catalog overstates.
const SUMMARY_OUTPUT_MAX = 32_000
// Prompt text is estimated at about 4 characters per token, which can run low on dense text such as code.
const ESTIMATE_ERROR = 0.15
// Never ask for less; only reachable with automatic compaction off, since it keeps the window from filling this far.
const OUTPUT_TOKEN_MIN = 1_024

/** Tool errors, plus the user declining a permission or dismissing a question. */
export type ExecuteError = Tool.Error | Permission.DeclinedError | QuestionTool.CancelledError

export interface Prepared<Event = SessionRequest> {
  readonly event: Event
  readonly request: LLMRequest
  readonly options: StreamOptions
  readonly retry: (event: PluginHooks.Domains["session"]["retry"]) => Effect.Effect<void>
  /** Runs a tool call against the tools this request advertised. */
  readonly executeTool: (
    input: Parameters<Tool.Snapshot["execute"]>[0],
  ) => Effect.Effect<Tool.NormalizedResult, ExecuteError>
  /** The traits of a call against the tools this request advertised, resolved before any hook runs. */
  readonly toolTraits: (call: ToolCall) => Effect.Effect<Tool.ResolvedTraits>
  /** The traits of an advertised tool that do not depend on the call, by the name the model uses. */
  readonly describeTool: (name: string) => ToolTraits.Static | undefined
  /**
   * Whether a larger output limit exists to send instead: this request carried the runner's own lowered cap untouched
   * by hooks and the model's maximum is larger.
   */
  readonly escalation: boolean
}

export interface Input {
  readonly session: SessionSchema.Info
  readonly agent: Agent.ID
  readonly model: SessionRunnerModel.Resolved
  readonly tools?: Tool.Snapshot
  readonly system: Array<SystemPart>
  readonly messages: Array<Message>
  readonly toolChoice?: LLM.RequestInput["toolChoice"]
  /** Only the durable runner may use a stateful WebSocket. */
  readonly webSocket?: "session"
  /** Prompt size, measured by the provider or estimated. The default output limit leaves room for it. */
  readonly inputTokens?: { readonly measured: number; readonly estimated: number }
  /** The configured `output_token_cap`. Lowers the primary request's default limit before hooks see it. */
  readonly outputTokenCap?: number
  /** The request is only measured and never sent; the `context` hook event carries it so side effects can skip it. */
  readonly analysis?: true
  /** Ignore `outputTokenCap` and ask for the model's maximum (the cap was escalated earlier in this response). */
  readonly outputEscalated?: boolean
  /**
   * The turn asked for a structured answer: the request ends with the hand-in tool, whatever the registry, the agent's
   * permissions or a context hook left. `only` offers nothing else, for a step that may do nothing but hand in.
   */
  readonly output?: {
    readonly validator: SessionOutput.Validator
    /** The turn's own schema, in the order the person wrote it; the validator may be a cached one from another key order. */
    readonly schema: Readonly<Record<string, unknown>>
    readonly only: boolean
  }
}

const modelOutputMax = (limit: Model.Info["limit"]) =>
  Math.min(limit.output > 0 ? limit.output : OUTPUT_TOKEN_FALLBACK, OUTPUT_TOKEN_MAX)

/** The default output limit: the catalog limit, lowered to the configured cap and fitted to the room the prompt leaves. */
const outputLimit = (
  limit: Model.Info["limit"],
  kind: "primary" | "compaction",
  inputTokens?: Input["inputTokens"],
  cap?: number,
) => {
  const model = modelOutputMax(limit)
  const requested = kind === "compaction" ? Math.min(model, SUMMARY_OUTPUT_MAX) : Math.min(model, cap ?? model)
  if (inputTokens === undefined || limit.context <= 0) return requested
  const room = limit.context - inputTokens.measured - Math.ceil(inputTokens.estimated * (1 + ESTIMATE_ERROR))
  return Math.min(requested, Math.max(OUTPUT_TOKEN_MIN, room))
}

export const baseTranscript = (input: {
  readonly agent: Agent.Info
  readonly model: SessionRunnerModel.Resolved
  readonly tools: Tool.Snapshot
  readonly initial: string
  readonly messages: ReadonlyArray<SessionMessage.Info>
  /** Derived reminders for the primary request only; compaction, generate and title pass none. */
  readonly insertions?: ReadonlyArray<LoweredInsertion>
  /** The minimal instances keep a prompt's queued-input note and drop its agent hints and editor note. */
  readonly minimal?: boolean
  /** `<data>/tool-output`, so a saved result reaches the model as its wrapper; without it the result goes as stored. */
  readonly toolOutput?: string
}) => {
  const providerMetadataKey = input.model.model.route.providerMetadataKey ?? input.model.model.provider
  return {
    providerMetadataKey,
    system: [
      // An agent's own prompt is kept as written: `SubagentPromptPlugin` fills its guidance slot after the hooks that
      // change the tool set have run.
      input.agent.system
        ? input.agent.system
        : SessionSystemPrompt.make(input.tools.definitions.map((tool) => tool.name)),
      input.initial,
    ]
      .filter((part) => part.length > 0)
      .map(SystemPart.make),
    messages: toLLMMessages(input.messages, input.model.ref, providerMetadataKey, input.insertions, {
      minimal: input.minimal,
      toolOutput: input.toolOutput,
    }),
  }
}

const mimeToModality = (mime: string) => {
  if (mime.startsWith("image/")) return "image"
  if (mime.startsWith("audio/")) return "audio"
  if (mime.startsWith("video/")) return "video"
  if (mime === "application/pdf") return "pdf"
}

const unsupportedMedia = (mime: string, name: string | undefined, capabilities: Model.Capabilities) => {
  const modality = mimeToModality(mime)
  if (!modality || capabilities.input.some((item) => item.startsWith(modality))) return
  return {
    type: "text" as const,
    text: `ERROR: Cannot read ${name ? `"${name}"` : modality} (this model does not support ${modality} input). Inform the user.`,
  }
}

export const unsupportedParts = (messages: LLMRequest["messages"], capabilities: Model.Capabilities) =>
  messages.map((message) =>
    Message.make({
      ...message,
      content: message.content.map((part) => {
        if (part.type === "media") {
          return unsupportedMedia(part.media.mediaType, part.filename, capabilities) ?? part
        }
        if (part.type !== "tool-result" || part.result.type !== "content") return part
        return {
          ...part,
          result: {
            ...part.result,
            value: part.result.value.map((item: Content) => {
              if (item.type !== "file") return item
              return unsupportedMedia(item.mime, item.name, capabilities) ?? item
            }),
          },
        }
      }),
    }),
  )

export const boundImages = (messages: LLMRequest["messages"]) => {
  const isImage = (mime: string) => mime.toLowerCase().startsWith("image/")
  // Remote and provider-referenced media carry no local payload and never count toward the inline budget.
  const size = (media: Media.Asset) => {
    if (media.source.type === "base64") return Buffer.byteLength(media.source.data)
    if (media.source.type === "bytes") return Math.ceil(media.source.data.byteLength / 3) * 4
    return 0
  }
  const imageBytes = messages.reduce(
    (total, message) =>
      total +
      message.content.reduce((sum, part) => {
        if (part.type === "media" && isImage(part.media.mediaType)) return sum + size(part.media)
        if (part.type !== "tool-result" || part.result.type !== "content") return sum
        return (
          sum +
          part.result.value.reduce(
            (bytes: number, item: Content) =>
              bytes + (item.type === "file" && isImage(item.mime) ? Buffer.byteLength(item.uri) : 0),
            0,
          )
        )
      }, 0),
    0,
  )
  if (imageBytes <= IMAGE_BYTES_TRIGGER) return messages

  let removed = 0
  return messages.map((message) =>
    Message.make({
      ...message,
      content: message.content.map((part) => {
        if (part.type === "media" && isImage(part.media.mediaType) && imageBytes - removed > IMAGE_BYTES_TARGET) {
          removed += size(part.media)
          return Message.text(IMAGE_REMOVED)
        }
        if (part.type !== "tool-result" || part.result.type !== "content") return part
        return {
          ...part,
          result: {
            ...part.result,
            value: part.result.value.map((item: Content) => {
              if (item.type !== "file" || !isImage(item.mime) || imageBytes - removed <= IMAGE_BYTES_TARGET) return item
              removed += Buffer.byteLength(item.uri)
              return { type: "text" as const, text: IMAGE_REMOVED }
            }),
          },
        }
      }),
    }),
  )
}

type Definitions = PluginHooks.Domains["session"]["context"]["tools"]

/** Builds the model request for each session flow. Each entry runs its own plugin hook. */
export interface Interface {
  readonly primary: (input: Input) => Effect.Effect<Prepared<SessionContext>>
  readonly compaction: (input: Input) => Effect.Effect<Prepared<SessionCompaction>>
  readonly generate: (input: Input) => Effect.Effect<Prepared<SessionGenerate>>
  readonly title: (input: Input) => Effect.Effect<Prepared<SessionTitle>>
}

export class Service extends Context.Service<Service, Interface>()("@orbit/SessionModelRequest") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const hooks = yield* PluginHooks.Service
    const transport = yield* SessionModelTransport.Service
    const check = yield* SessionOutput.Service
    const app = yield* App.Metadata
    const prepare = Effect.fn("SessionModelRequest.prepare")(function* <
      S extends SessionRequest & { tools?: Definitions },
    >(kind: SessionRequestKind, input: Input, shape: (draft: SessionRequest, tools: Definitions) => Effect.Effect<S>) {
      const session = input.session
      const model = input.model
      const scope = { sessionID: session.id, agent: input.agent, model: model.ref, kind }
      const tools: Tool.Snapshot = input.tools ?? {
        definitions: [],
        execute: () =>
          new Tool.Error({ message: "Tools are not available for this request", code: Tool.ErrorCode.Unavailable }),
        traits: () => Effect.succeed(ToolTraits.conservative),
        describe: () => undefined,
      }
      // Remember which tool each definition object came from. Hooks rename a tool by moving
      // its definition to a new key, so after the hook we find the tool by object identity.
      const given = new Map(
        tools.definitions.map((t) => [{ description: t.description, input: { ...t.inputSchema } }, t] as const),
      )
      // Hooks see the default output limit and may change or remove it. Titles and generate keep the provider default,
      // because their reasoning is hard to budget.
      const cap = input.outputEscalated ? undefined : input.outputTokenCap
      const defaultLimit =
        kind === "primary" || kind === "compaction" ? outputLimit(model.limit, kind, input.inputTokens, cap) : undefined
      const shaped = yield* shape(
        {
          sessionID: session.id,
          model: model.ref,
          system: input.system,
          messages: input.messages,
          options: kind === "primary" || kind === "compaction" ? { maxTokens: defaultLimit } : {},
        },
        // A hook written before the rename that hides `tools.write` still hides `Write`.
        ToolNames.aliased(Object.fromEntries(Array.from(given, ([d, t]) => [t.name, d]))),
      )
      // Match by identity first, then by key. Entries matching neither were invented by a
      // hook and are dropped. `t.name` stays the real name so execution can map renames back.
      const byName = new Map(tools.definitions.map((t) => [t.name, t]))
      const hooked = new Map(
        Object.entries(shaped.tools ?? {}).flatMap(([name, d]) => {
          const t = given.get(d) ?? byName.get(name)
          return t ? [[name, { ...t, description: d.description, inputSchema: d.input }] as const] : []
        }),
      )
      const entries = Object.entries(shaped.options)
      const generation = Object.fromEntries(entries.filter(([k]) => GENERATION_KEYS.has(k))) as GenerationOptionsFields
      const providerOptions = Object.fromEntries(entries.filter(([k]) => !GENERATION_KEYS.has(k)))
      // Added after the hooks and in a fixed place, so nothing removes, renames or reorders it, and the cached prefix of
      // the request does not change from step to step.
      const handIn = input.output
      const advertised = [
        ...(handIn?.only ? [] : Array.from(hooked).filter(([name]) => name !== SessionOutput.NAME)),
        ...(handIn
          ? [
              [
                SessionOutput.NAME,
                {
                  type: "tool" as const,
                  name: SessionOutput.NAME,
                  description: SessionOutput.DESCRIPTION,
                  inputSchema: handIn.schema,
                },
              ] as const,
            ]
          : []),
      ]
      const affinity = SessionAffinity.get(session)
      const base = LLM.request({
        model: model.model,
        http: {
          // Providers receive no session, project or client identity headers; only the User-Agent.
          headers: {
            "User-Agent": App.useragent(app),
          },
        },
        // TODO: Persist cache lineage so nested forks reuse the root session's cache key.
        promptCacheKey: /^ses_[0-9a-f]{64}$/.test(affinity) ? affinity.slice(4) : affinity,
        system: shaped.system,
        messages: boundImages(unsupportedParts(shaped.messages, model.capabilities)),
        tools: advertised.map(([name, t]) => ({ ...t, name })),
        toolChoice: input.toolChoice,
        generation: Object.keys(generation).length === 0 ? undefined : generation,
        providerOptions: Object.keys(providerOptions).length === 0 ? undefined : providerOptions,
      })

      const baseURL = base.model.route.endpoint.baseURL
      const modelHook = yield* hooks.trigger("session", "model.request", {
        ...scope,
        baseURL: typeof baseURL === "string" ? baseURL : undefined,
        headers: { ...base.http?.headers },
      })
      const route =
        modelHook.baseURL !== undefined && modelHook.baseURL !== baseURL
          ? // A route default such as a shorter stream idle limit was chosen for the original endpoint, which a
            // plugin just replaced (possibly with a buffering gateway). A configured chunkTimeout still wins.
            base.model.route.with({
              endpoint: { baseURL: modelHook.baseURL },
              http: { chunkTimeout: DEFAULT_HTTP_TIMEOUT_MS },
            })
          : base.model.route
      const request = LLMRequest.update(base, {
        model: route === base.model.route ? base.model : LanguageModel.update(base.model, { route }),
        http: new HttpOptions({
          ...base.http,
          headers: Object.keys(modelHook.headers).length === 0 ? undefined : modelHook.headers,
        }),
      })
      // History selects native windows against the catalog route before hooks run. A newly installed
      // routing hook must not send an existing opaque window to another deployment; `prepare` has no
      // error channel, so like hook failures this surfaces as a defect.
      const selected = SessionProviderContext.provenance(model)
      if (
        selected &&
        !SessionProviderContext.compatible(
          selected,
          SessionProviderContext.provenance({ model: request.model, ref: model.ref }),
        ) &&
        request.messages.some((message) => message.content.some((part) => part.type === "compaction"))
      )
        return yield* Effect.die(
          new Error("Provider context is incompatible with the route selected by model request hooks"),
        )

      const hasHttpHooks =
        (yield* hooks.has("session", "http.request", model.ref.providerID)) ||
        (yield* hooks.has("session", "http.response", model.ref.providerID))
      const http: StreamOptions["http"] = hasHttpHooks
        ? (req, handler) =>
            Effect.gen(function* () {
              const before = yield* hooks.trigger("session", "http.request", {
                ...scope,
                request: yield* HttpClientRequest.toWeb(req),
              })
              let sent = HttpClientRequest.fromWeb(before.request)
              if (before.request.body)
                sent = HttpClientRequest.bodyUint8Array(
                  sent,
                  new Uint8Array(yield* Effect.promise(() => before.request.clone().arrayBuffer())),
                  before.request.headers.get("content-type") ?? undefined,
                )
              const res = yield* handler(sent)
              const after = yield* hooks.trigger("session", "http.response", {
                ...scope,
                request: before.request,
                response: new Response(
                  [204, 205, 304].includes(res.status) ? null : yield* Stream.toReadableStreamEffect(res.stream),
                  { status: res.status, headers: res.headers },
                ),
              })
              return HttpClientResponse.fromWeb(sent, after.response)
            }).pipe(Effect.mapError((cause) => (cause instanceof Error ? cause : new Error(String(cause)))))
        : undefined
      // HTTP hooks wrap every HTTP request, including the WebSocket fallback path. The route decides
      // which transport actually carries the request, so both hook families are always offered.
      const webSocket =
        input.webSocket === "session" && model.transport === "websocket"
          ? transport.bind(
              session.id,
              {
                handshake: (connect) =>
                  hooks
                    .trigger("session", "experimental.ws.handshake", {
                      ...scope,
                      url: connect.url,
                      headers: connect.headers,
                    })
                    .pipe(Effect.map((event) => ({ url: event.url, headers: event.headers }))),
                send: (frame) =>
                  hooks
                    .trigger("session", "experimental.ws.send", { ...scope, frame })
                    .pipe(Effect.map((event) => event.frame)),
                receive: (frame) =>
                  hooks
                    .trigger("session", "experimental.ws.receive", { ...scope, frame })
                    .pipe(Effect.map((event) => event.frame)),
              },
              model.chunkTimeout,
            )
          : undefined

      // Only the runner's own cap escalates: a hook that changed or removed the limit pins it.
      const maximum = kind === "primary" ? outputLimit(model.limit, kind, input.inputTokens) : undefined
      const escalation =
        maximum !== undefined &&
        defaultLimit !== undefined &&
        shaped.options.maxTokens === defaultLimit &&
        maximum > defaultLimit
      return {
        event: shaped,
        request,
        escalation,
        options: { ...(http ? { http } : {}), ...(webSocket ? { webSocket } : {}) },
        retry: (event: Parameters<Prepared["retry"]>[0]) =>
          hooks.trigger("session", "retry", event).pipe(Effect.asVoid),
        // Permission.assert and the question tool throw declines as defects so tools cannot
        // catch them and turn a "no" into model-visible output. Recover them here as failures.
        executeTool: (call: Parameters<Prepared["executeTool"]>[0]) =>
          handIn && call.call.name === SessionOutput.NAME
            ? // The registry does not know this tool: no gate, no permission, and no hook can rewrite what is checked.
              SessionOutput.execute(check, handIn.validator, call.call.input, session.id)
            : tools.execute({ ...call, definitions: hooked }).pipe(
                Effect.catchCauseFilter(
                  (cause) => {
                    const decline = cause.reasons.flatMap((r) =>
                      Cause.isDieReason(r) &&
                      (r.defect instanceof Permission.DeclinedError || r.defect instanceof QuestionTool.CancelledError)
                        ? [r.defect]
                        : [],
                    )[0]
                    return decline ? Result.succeed(decline) : Result.fail(cause)
                  },
                  (decline) => Effect.fail(decline),
                ),
              ),
        // Both read the same map as `executeTool`, so a tool that a context hook renamed or removed resolves the
        // way the call will execute.
        toolTraits: (call: ToolCall) =>
          handIn && call.name === SessionOutput.NAME
            ? Effect.succeed(SessionOutput.TRAITS)
            : tools.traits({ call, definitions: hooked }),
        describeTool: (name: string) =>
          handIn && name === SessionOutput.NAME ? SessionOutput.STATIC_TRAITS : tools.describe(name, hooked),
      }
    })

    const agentHook =
      (name: "context" | "compaction" | "generate", agent: Agent.ID, outputTokenCap?: number, analysis?: true) =>
      (draft: SessionRequest, tools: Definitions) =>
        hooks.trigger("session", name, { ...draft, agent, tools, outputTokenCap, ...(analysis && { analysis }) })

    return Service.of({
      // Hooks see the cap only when it lowered the limit, so a cap above the model's own maximum leaves the default.
      primary: (input) =>
        prepare(
          "primary",
          input,
          agentHook(
            "context",
            input.agent,
            !input.outputEscalated &&
              input.outputTokenCap !== undefined &&
              input.outputTokenCap < modelOutputMax(input.model.limit)
              ? input.outputTokenCap
              : undefined,
            input.analysis,
          ),
        ),
      compaction: (input) => prepare("compaction", input, agentHook("compaction", input.agent)),
      generate: (input) => prepare("generate", input, agentHook("generate", input.agent)),
      title: (input) => prepare("title", input, (draft) => hooks.trigger("session", "title", draft)),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [PluginHooks.node, SessionModelTransport.node, App.node, SessionOutput.node],
})
