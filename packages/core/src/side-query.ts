export * as SideQuery from "./side-query.js"

import { LLMClient, LLMRequest, Message, SystemPart, Tool, ToolChoice, toDefinitions } from "@orbit/ai"
import { makeGlobalNode } from "@orbit/util/effect/app-node"
import { Context, Duration, Effect, Layer, Schema } from "effect"
import { Agent } from "./agent.js"
import { Bus } from "./bus.js"
import { Database } from "./database/database.js"
import { Instance } from "./instance/service.js"
import type { Model } from "./model.js"
import { Plugin } from "./plugin/service.js"
import { SessionContext } from "./session/context.js"
import { SessionEvent } from "./session/event.js"
import { SessionGenerate } from "./session/generate.js"
import type { SessionSchema } from "./session/schema.js"
import { SessionCompaction } from "./session/compaction.js"
import { SessionStore } from "./session/store.js"
import { SessionUsage } from "./session/usage.js"
import { llmClient } from "./effect/app-node-platform.js"

/**
 * What a side query is for. It annotates the span and the usage event, and callers add their own literal when they
 * start using the service.
 */
export type Purpose =
  | "webfetch.summarize"
  | "permission.classify"
  | "permission.explain"
  | "hook.prompt"
  | "memory.recall"
  | "memory.extract"
  | "session.away_summary"
  | "session.tool_label"
  | "session.prompt_suggestion"

export class UnavailableError extends Schema.TaggedError<UnavailableError>()("SideQuery.UnavailableError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
}) {}

export class InvalidOutputError extends Schema.TaggedError<InvalidOutputError>()("SideQuery.InvalidOutputError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
}) {}

export class TimeoutError extends Schema.TaggedError<TimeoutError>()("SideQuery.TimeoutError", {
  message: Schema.String,
}) {}

/**
 * A side query never fails its Session; callers degrade on any of these. Model and provider text is kept in `cause`,
 * never in `message`, so a caller may show `message` to a person.
 */
export type Error = UnavailableError | InvalidOutputError | TimeoutError

export interface TextInput {
  readonly sessionID: SessionSchema.ID
  readonly purpose: Purpose
  /** Instructions for the model. With `history`, they follow the Session's own system prompt. */
  readonly system: string
  readonly prompt: string
  /**
   * `small` (default) prefers the small model of the Session's provider; `primary` uses the Session's model.
   * `small-only` takes the side agent's own model or the small model, and is unavailable when there is neither.
   */
  readonly model?: "small" | "primary" | "small-only"
  /**
   * Sends the Session's settled transcript before the prompt. Off by default. `{ recent }` sends only its last
   * `recent` messages, with no system prompt at all (`system` and what plugin hooks add are dropped) and no tool
   * definitions; its tool calls and results go as text.
   */
  readonly history?: boolean | { readonly recent: number }
  /** Defaults to 30 seconds. */
  readonly timeout?: Duration.Duration
  /** The request's prompt cache policy; the provider's default when absent. */
  readonly cache?: LLMRequest["cache"]
}

export interface ObjectInput<S extends Tool.ToolSchema<any>> extends TextInput {
  readonly schema: S
}

export interface Interface {
  /**
   * Runs one non-streaming call and returns its text. The text is model output drawn from repository content, so a
   * caller escapes it when it stores it and prints it through `plain` or `terminalTitle`. An answer that is blank or
   * a tool call is an `InvalidOutputError`.
   */
  readonly text: (input: TextInput) => Effect.Effect<{ readonly text: string; readonly model: Model.Ref }, Error>
  /**
   * Runs one non-streaming call that must answer through a single forced tool call, decoded with `schema`. The call
   * is never executed. A missing or undecodable call is an `InvalidOutputError`. The string fields of `value` are
   * model output drawn from repository content, so a caller escapes them as it does `text`.
   */
  readonly object: <S extends Tool.ToolSchema<any>>(
    input: ObjectInput<S>,
  ) => Effect.Effect<{ readonly value: Schema.Schema.Type<S>; readonly model: Model.Ref }, Error>
}

/**
 * Session-attributed one-shot model calls. Unlike `Generate`, which is sessionless and location-scoped, the model
 * follows the Session's provider, the transcript is optional, the output may be structured, and the usage lands on
 * the Session. Plugin `generate` hooks scoped to the `side` agent see these requests.
 */
export class Service extends Context.Service<Service, Interface>()("@orbit/SideQuery") {}

const SIDE = Agent.ID.make("side")
const RESULT_TOOL = "side_query_result"
const DEFAULT_TIMEOUT = Duration.seconds(30)

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const database = yield* Database.Service
    const instances = yield* Instance.Service
    const llm = yield* LLMClient.Service
    const store = yield* SessionStore.Service

    const send = Effect.fn("SideQuery.send")(function* (input: TextInput, tool: Tool.AnyTool | undefined) {
      yield* Effect.annotateCurrentSpan({ "side_query.purpose": input.purpose, "session.id": input.sessionID })
      const session = yield* store.get(input.sessionID)
      if (!session) return yield* new UnavailableError({ message: `Session not found: ${input.sessionID}` })
      const timeout = input.timeout ?? DEFAULT_TIMEOUT
      // Set once the request is about to leave, so a deadline that fires before that records nothing, and cleared once
      // the provider's own figures are recorded.
      let sent: { readonly usage: SessionUsage.Recorded; readonly model: Model.Ref } | undefined
      // A call cut off by the deadline or by the caller was probably billed, and its usage never arrives. Recorded once,
      // whichever of the two ends it.
      const recordSent = Effect.suspend(() => {
        const estimate = sent
        sent = undefined
        return estimate
          ? bus.publish(SessionEvent.SideQueryRecorded, {
              sessionID: session.id,
              purpose: input.purpose,
              model: estimate.model,
              ...estimate.usage,
            })
          : Effect.void
      }).pipe(Effect.uninterruptible)
      return yield* Effect.gen(function* () {
        yield* Plugin.awaitActivation
        const context = yield* SessionContext.Service
        const auxiliary = yield* context.selectAuxiliary(session, SIDE)
        const model =
          input.model === "primary"
            ? auxiliary?.primary
            : input.model === "small-only"
              ? auxiliary?.preferred
              : auxiliary?.selected
        if (!model) return yield* new UnavailableError({ message: "No model is available for a side query" })
        const selection = input.history === true ? yield* context.select(session.id) : undefined
        const history = selection
          ? yield* SessionGenerate.transcript(selection, model)
          : typeof input.history === "object"
            ? { system: [], messages: yield* SessionGenerate.recent(session.id, model, input.history.recent) }
            : undefined
        const prepared = yield* context.request.generate({
          session,
          agent: SIDE,
          model,
          // The transcript holds the Session's tool calls and results, which some providers refuse to take
          // without the tool definitions, so history sends them and `text` forbids using them.
          tools: selection?.tools,
          system: [...(history?.system ?? []), ...(input.system ? [SystemPart.make(input.system)] : [])],
          messages: [...(history?.messages ?? []), Message.user(input.prompt)],
        })
        const chosen = tool
          ? LLMRequest.update(prepared.request, {
              tools: [...prepared.request.tools, ...toDefinitions({ [RESULT_TOOL]: tool })],
              toolChoice: ToolChoice.named(RESULT_TOOL),
            })
          : prepared.request.tools.length > 0
            ? LLMRequest.update(prepared.request, { toolChoice: ToolChoice.make("none") })
            : prepared.request
        // A recent window goes out bare: the system parts that `generate` hooks add, such as the model's identity, are
        // dropped with the Session's own.
        const request = LLMRequest.update(chosen, {
          ...(typeof input.history === "object" ? { system: [] } : {}),
          ...(input.cache ? { cache: input.cache } : {}),
        })
        // The estimate for a call that is cut off: the whole prompt and, with no reply to measure, the largest reply
        // the request allows.
        sent = {
          model: model.ref,
          usage: SessionUsage.estimate(model.cost, {
            input: SessionCompaction.estimateRequest(request),
            output: request.generation?.maxTokens ?? model.limit.output,
          }),
        }
        const response = yield* llm.generate(request, prepared.options)
        // Recorded before the output is decoded: the provider billed the call whether or not it is usable.
        const usage = SessionUsage.record(response.usage, model.cost)
        sent = undefined
        yield* bus
          .publish(SessionEvent.SideQueryRecorded, {
            sessionID: session.id,
            purpose: input.purpose,
            model: model.ref,
            ...usage,
          })
          .pipe(Effect.uninterruptible)
        return { response, model: model.ref }
      }).pipe(
        Effect.onInterrupt(() => recordSent),
        instances.provide(session),
        Effect.provideService(Database.Service, database),
        // The deadline covers everything the caller waits for, not only the provider call.
        Effect.timeoutOrElse({
          duration: timeout,
          // The caller sees a slow provider and a missed deadline alike, so the deadline is logged here, once; the
          // `tapError` below leaves TimeoutError out.
          orElse: () =>
            recordSent.pipe(
              Effect.andThen(
                Effect.logWarning("side query timed out", {
                  purpose: input.purpose,
                  timeout: Duration.format(timeout),
                }),
              ),
              Effect.andThen(
                Effect.fail(
                  new TimeoutError({
                    message: `Side query ${input.purpose} timed out after ${Duration.format(timeout)}`,
                  }),
                ),
              ),
            ),
        }),
        // A throwing plugin hook or an incompatible provider context is a defect, and still only costs the caller its answer.
        Effect.catchDefect((defect) =>
          Effect.logWarning("side query failed", { purpose: input.purpose, defect }).pipe(
            Effect.andThen(
              Effect.fail(new UnavailableError({ message: "The side query could not run", cause: defect })),
            ),
          ),
        ),
        // A provider failure (401, 429, 5xx) reaches the caller only as "could not run", so this is the one place that
        // records why.
        Effect.tapError((error) =>
          error instanceof UnavailableError || error instanceof TimeoutError
            ? Effect.void
            : Effect.logWarning("side query failed", { purpose: input.purpose, cause: error }),
        ),
        // Whatever else goes wrong, the caller can only degrade, so it sees one error. The provider's own text stays in
        // `cause`, out of `message`.
        Effect.mapError((error) =>
          error instanceof UnavailableError || error instanceof TimeoutError
            ? error
            : new UnavailableError({ message: "The side query could not run", cause: error }),
        ),
      )
    })

    const text: Interface["text"] = Effect.fn("SideQuery.text")(function* (input) {
      const result = yield* send(input, undefined)
      // A model may answer with a tool call when the provider drops the "none" choice, and that is no answer.
      if (result.response.toolCalls.length > 0 || result.response.text.trim() === "")
        return yield* new InvalidOutputError({ message: "Model did not answer with text" })
      return { text: result.response.text, model: result.model }
    })

    const object: Interface["object"] = Effect.fn("SideQuery.object")(function* (input) {
      const tool = Tool.make({
        description: "Return the structured result by calling this tool.",
        parameters: input.schema,
        success: Schema.Unknown,
      })
      const result = yield* send(input, tool)
      const call = result.response.toolCalls.find((event) => event.name === RESULT_TOOL)
      if (!call) return yield* new InvalidOutputError({ message: `Model did not call the ${RESULT_TOOL} tool` })
      const value = yield* tool
        ._decode(call.input)
        .pipe(
          Effect.mapError(
            (error) => new InvalidOutputError({ message: "The tool input failed schema decode", cause: error }),
          ),
        )
      return { value, model: result.model }
    })

    return Service.of({ text, object })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [Bus.node, Database.node, Instance.node, SessionStore.node, llmClient],
})
