import { EventStreamCodec } from "@smithy/eventstream-codec"
import { fromUtf8, toUtf8 } from "@smithy/util-utf8"
import { describe, expect } from "bun:test"
import { Effect, Exit, Layer, Option, Stream } from "effect"
import { LanguageModel, LLM, LLMEvent, ToolDefinition, type FinishReason, type LLMRequest } from "../../src/index.js"
import { AnthropicMessages } from "../../src/protocols/anthropic-messages.js"
import { OpenAIChat } from "../../src/protocols/openai-chat.js"
import { AmazonBedrock, Mistral } from "../../src/providers/index.js"
import { configure } from "../../src/providers/openai-compatible-responses.js"
import { Auth, LLMClient } from "../../src/route.js"
import { it } from "../lib/effect.js"
import { dynamicResponse, fixedResponse, type RuntimeEnv } from "../lib/http.js"
import { deltaChunk, toolCallChunk } from "../lib/openai-chunks.js"
import { sseEvents } from "../lib/sse.js"

// A response that never shows it finished must not run a call whose input was rebuilt from cut-off text, and the
// cut-off call must not be what makes the route report `tool-calls`. Two routes could do that: Open Responses for a
// response that calls itself incomplete without a recognized reason, and OpenAI Chat when its compatibility setting
// allows a stream with no finish_reason. Each row ends one of those streams, with controls that prove the call would
// have run.
const tools = [ToolDefinition.make({ name: "write", description: "Write a file", inputSchema: { type: "object" } })]
const cutOff = '{"path":"a.ts","content":"par'
const whole = '{"path":"b.ts","content":"all"}'

const run = (request: LLMRequest, body: string | Layer.Layer<RuntimeEnv>) =>
  Effect.gen(function* () {
    const seen: LLMEvent[] = []
    const exit = yield* LLMClient.stream(request).pipe(
      Stream.runForEach((event) => Effect.sync(() => void seen.push(event))),
      Effect.provide(typeof body === "string" ? fixedResponse(body) : body),
      Effect.exit,
    )
    return {
      seen,
      failure: Option.getOrUndefined(Exit.findErrorOption(exit)),
      calls: seen.filter(LLMEvent.is.toolCall),
      finishes: seen.filter(LLMEvent.is.finish),
    }
  })

interface Fixture {
  readonly route: string
  readonly name: string
  readonly request: LLMRequest
  /** A stream with one call per input, in order, ended the way this row ends it. */
  readonly stream: (...inputs: string[]) => string
  /** The same calls, ended the way a response that finished ends. */
  readonly finished: (...inputs: string[]) => string
  /** The raw finish reason the row's last frame carries. */
  readonly raw: string | undefined
  /** What the route reports when every call in the stream is complete. */
  readonly completeCalls: FinishReason
}

const responses = {
  request: LLM.request({
    model: configure({ apiKey: "test-key", baseURL: "https://responses.example.test/v1" }).model("example-model"),
    prompt: "Write it.",
    tools,
  }),
  // The provider closes each item with the arguments it managed to write.
  calls: (inputs: ReadonlyArray<string>) =>
    inputs.flatMap((input, index) => {
      const item = { type: "function_call", id: `fc_${index}`, call_id: `call_${index}`, name: "write" }
      return [
        { type: "response.output_item.added", item },
        { type: "response.output_item.done", item: { ...item, arguments: input } },
      ]
    }),
  completed: { type: "response.completed", response: { id: "resp_1" } },
}
const responseRows: ReadonlyArray<{ readonly name: string; readonly frame: object; readonly raw?: string }> = [
  { name: "the response is incomplete with no response object", frame: { type: "response.incomplete" } },
  {
    name: "the response is incomplete and says nothing more",
    frame: { type: "response.incomplete", response: { id: "resp_1" } },
  },
  {
    name: "the response is incomplete with null details",
    frame: { type: "response.incomplete", response: { id: "resp_1", incomplete_details: null } },
  },
  {
    name: "the response is incomplete with details that hold no reason",
    frame: { type: "response.incomplete", response: { id: "resp_1", incomplete_details: {} } },
  },
  {
    name: "the response is incomplete for a reason the route does not know",
    frame: { type: "response.incomplete", response: { id: "resp_1", incomplete_details: { reason: "interrupted" } } },
    raw: "interrupted",
  },
]
const responseFixtures = responseRows.map(
  (row): Fixture => ({
    route: "Open Responses",
    name: row.name,
    request: responses.request,
    stream: (...inputs) => sseEvents(...responses.calls(inputs), row.frame),
    finished: (...inputs) => sseEvents(...responses.calls(inputs), responses.completed),
    raw: row.raw,
    completeCalls: "unknown",
  }),
)

const chat = {
  // Leaving `requireFinishReason` out is the route's default, which is to require one.
  request: (requireFinishReason?: boolean) => {
    const model = OpenAIChat.route
      .with({ endpoint: { baseURL: "https://api.openai.test/v1/" }, auth: Auth.bearer("test") })
      .model({ id: "gpt-4o-mini" })
    return LLM.request({
      model:
        requireFinishReason === undefined
          ? model
          : LanguageModel.update(model, { compatibility: { requireFinishReason } }),
      prompt: "Write it.",
      tools,
    })
  },
  calls: (inputs: ReadonlyArray<string>) =>
    inputs.map((input, index) => toolCallChunk(`call_${index}`, "write", input, index)),
}
const chatFixtures = [
  { name: "the stream ends without a finish_reason", end: [] },
  { name: "the last chunk has an empty finish_reason", end: [deltaChunk({}, "")] },
].map(
  (row): Fixture => ({
    route: "OpenAI Chat",
    name: row.name,
    request: chat.request(false),
    stream: (...inputs) => sseEvents(...chat.calls(inputs), ...row.end),
    finished: (...inputs) => sseEvents(...chat.calls(inputs), deltaChunk({}, "tool_calls")),
    raw: undefined,
    // This route has always reported a stream of complete calls as `tool-calls`, finish_reason or not.
    completeCalls: "tool-calls",
  }),
)

describe("a response that does not show it finished", () => {
  ;[...responseFixtures, ...chatFixtures].forEach((row) => {
    it.effect(`${row.route} drops a call cut off mid-argument when ${row.name}`, () =>
      Effect.gen(function* () {
        const result = yield* run(row.request, row.stream(cutOff))

        expect(result.failure).toBeUndefined()
        // Counted first: Bun's toEqual takes a list of `undefined` markers for an empty list.
        expect(result.calls).toHaveLength(0)
        // The input stays visible as started and never called, for the consumer to settle.
        expect(result.seen.filter(LLMEvent.is.toolInputEnd)).toHaveLength(1)
        expect(result.finishes).toHaveLength(1)
        expect(result.finishes[0].reason).toEqual({ normalized: "unknown", raw: row.raw })
      }),
    )

    it.effect(`${row.route} runs a complete call beside a cut-off one when ${row.name}`, () =>
      Effect.gen(function* () {
        const result = yield* run(row.request, row.stream(whole, cutOff))

        expect(result.calls).toHaveLength(1)
        expect(result.calls[0]).toMatchObject({ id: "call_0", name: "write", input: { path: "b.ts", content: "all" } })
        expect(result.calls[0].partialInput).toBeUndefined()
        expect(result.seen.filter(LLMEvent.is.toolInputEnd)).toHaveLength(2)
        expect(result.finishes[0].reason.normalized).toBe("unknown")
      }),
    )

    it.effect(`${row.route} still runs a complete call when ${row.name}`, () =>
      Effect.gen(function* () {
        const result = yield* run(row.request, row.stream(whole))

        expect(result.calls).toHaveLength(1)
        expect(result.calls[0]).toMatchObject({ id: "call_0", name: "write", input: { path: "b.ts", content: "all" } })
        expect(result.calls[0].partialInput).toBeUndefined()
        expect(result.finishes[0].reason.normalized).toBe(row.completeCalls)
      }),
    )

    // The control: without it, a dropped call could mean that the fixture never produced one. A finished response still
    // never runs arguments that are not valid JSON (FU-M2-104): the call is an input error the model is told about.
    it.effect(`${row.route} fails the same cut-off call as an input error once the response finishes`, () =>
      Effect.gen(function* () {
        const result = yield* run(row.request, row.finished(cutOff))

        expect(result.calls).toHaveLength(0)
        expect(result.seen.filter(LLMEvent.is.toolInputError)).toEqual([
          expect.objectContaining({ id: "call_0", name: "write", raw: cutOff }),
        ])
        expect(result.finishes[0].reason.normalized).toBe("tool-calls")
      }),
    )
  })

  // A call cut off before its first argument token looks like a call with no arguments, so only the finish tells them apart.
  ;(
    [
      ["completed", responses.completed, 1, "tool-calls"],
      [
        "incomplete for max_output_tokens",
        {
          type: "response.incomplete",
          response: { id: "resp_1", incomplete_details: { reason: "max_output_tokens" } },
        },
        0,
        "length",
      ],
      ["incomplete with no reason", { type: "response.incomplete" }, 0, "unknown"],
    ] as const
  ).forEach(([name, frame, calls, normalized]) => {
    it.effect(`Open Responses ${calls ? "runs" : "drops"} a call with no arguments when the response is ${name}`, () =>
      Effect.gen(function* () {
        const result = yield* run(responses.request, sseEvents(...responses.calls([""]), frame))

        expect(result.calls).toHaveLength(calls)
        expect(result.calls.every((call) => call.partialInput === true)).toBe(true)
        expect(result.seen.filter(LLMEvent.is.toolInputEnd)).toHaveLength(1)
        expect(result.finishes[0].reason.normalized).toBe(normalized)
      }),
    )
  })

  // With `requireFinishReason: false` a stream that ends without one has nothing that cut the call off, so a call with
  // no argument text is a call to a tool that takes none. A finish that says the response was cut off still holds it.
  ;(
    [
      ["the stream ends without a finish_reason", [], 1, "tool-calls"],
      ["the last chunk has an empty finish_reason", [deltaChunk({}, "")], 1, "tool-calls"],
      ["finish_reason is tool_calls", [deltaChunk({}, "tool_calls")], 1, "tool-calls"],
      ["finish_reason is length", [deltaChunk({}, "length")], 0, "length"],
    ] as const
  ).forEach(([name, end, calls, normalized]) => {
    it.effect(`OpenAI Chat ${calls ? "runs" : "drops"} a call with no arguments when ${name}`, () =>
      Effect.gen(function* () {
        const result = yield* run(chat.request(false), sseEvents(...chat.calls([""]), ...end))

        expect(result.calls).toHaveLength(calls)
        expect(result.finishes[0].reason.normalized).toBe(normalized)
      }),
    )
  })

  // The cut-off call ahead of it makes the finish `unknown`, but a no-argument call that ended with the stream still runs.
  chatFixtures.forEach((row) => {
    it.effect(`OpenAI Chat runs a call with no arguments behind a cut-off one when ${row.name}`, () =>
      Effect.gen(function* () {
        const result = yield* run(row.request, row.stream(cutOff, ""))

        expect(result.calls).toHaveLength(1)
        expect(result.calls[0]).toMatchObject({ id: "call_1", name: "write", input: {} })
        expect(result.seen.filter(LLMEvent.is.toolInputError)).toHaveLength(0)
        expect(result.finishes[0].reason.normalized).toBe("unknown")
      }),
    )
  })

  it.effect("OpenAI Chat fails a stream without a finish_reason by default and never calls the cut-off call", () =>
    Effect.gen(function* () {
      const result = yield* run(chat.request(), sseEvents(...chat.calls([cutOff])))

      expect(result.failure).toMatchObject({
        reason: { _tag: "InvalidProviderOutput", classification: "incomplete-stream" },
      })
      expect(result.calls).toHaveLength(0)
      expect(result.finishes).toHaveLength(0)
    }),
  )
})

// FU-M2-104 (class 7, and class 8: an approval was built from arguments the model never finished). Argument text that is
// not valid JSON never runs with arguments rebuilt from it: a `tool-calls` or `stop` finish turns it into an input error
// the model is told about, and any other ending drops it. Empty argument text is a call to a tool that takes none, so a
// clean finish still runs it with `{}`. One row per route that streams calls through the shared tool-stream helper.
type Ending = "tool-calls" | "stop" | "length" | "none" | "failure"
const released = (ending: Ending) => ending === "tool-calls" || ending === "stop"
const malformed = '{"path":"a.ts",}'
const later = '{"path":"c.ts","content":"end"}'

const encoder = new TextEncoder()
const sseBytes = (...chunks: ReadonlyArray<unknown>) =>
  encoder.encode(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join(""))
const bytes = (parts: ReadonlyArray<Uint8Array>) => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  parts.reduce((offset, part) => {
    out.set(part, offset)
    return offset + part.length
  }, 0)
  return out
}
const codec = new EventStreamCodec(toUtf8, fromUtf8)
const awsFrame = (type: string, payload: object) =>
  codec.encode({
    headers: {
      ":message-type": { type: "string", value: "event" },
      ":event-type": { type: "string", value: type },
      ":content-type": { type: "string", value: "application/json" },
    },
    body: encoder.encode(JSON.stringify(payload)),
  })

interface Route {
  readonly route: string
  readonly request: LLMRequest
  readonly contentType: string
  /** A response opened and holding one closed call per input, in order. */
  readonly calls: (inputs: ReadonlyArray<string>) => Uint8Array
  /** The frames that end it each clean or cut-off way. A route that reports any response with a call as `tool-calls` has no `stop`. */
  readonly ends: Partial<Record<Exclude<Ending, "none" | "failure">, Uint8Array>>
  /** What closes the body after the last frame. */
  readonly close: Uint8Array
}

const anthropicStop = (reason: string) =>
  sseBytes(
    { type: "message_delta", delta: { stop_reason: reason }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  )
const bedrockStop = (reason: string) => awsFrame("messageStop", { stopReason: reason })
const mistralFinish = (reason: string) => sseBytes({ choices: [{ delta: {}, finish_reason: reason }] })
const chatFinish = (reason: string) => sseBytes(deltaChunk({}, reason))
const done = encoder.encode("data: [DONE]\n\n")

const routes: ReadonlyArray<Route> = [
  {
    route: "Anthropic Messages",
    request: LLM.request({
      model: AnthropicMessages.route
        .with({ endpoint: { baseURL: "https://api.anthropic.test/v1/" }, auth: Auth.header("x-api-key", "test") })
        .model({ id: "claude-sonnet-4-5" }),
      prompt: "Write it.",
      tools,
    }),
    contentType: "text/event-stream",
    calls: (inputs) =>
      sseBytes(
        { type: "message_start", message: { usage: { input_tokens: 5 } } },
        ...inputs.flatMap((input, index) => [
          {
            type: "content_block_start",
            index,
            content_block: { type: "tool_use", id: `call_${index}`, name: "write" },
          },
          ...(input === ""
            ? []
            : [{ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: input } }]),
          { type: "content_block_stop", index },
        ]),
      ),
    ends: {
      "tool-calls": anthropicStop("tool_use"),
      stop: anthropicStop("end_turn"),
      length: anthropicStop("max_tokens"),
    },
    close: new Uint8Array(),
  },
  {
    route: "Bedrock Converse",
    request: LLM.request({
      model: AmazonBedrock.configure({ baseURL: "https://bedrock-runtime.test", apiKey: "test-bearer" }).model(
        "anthropic.claude-sonnet-4-5-20250929-v1:0",
      ),
      prompt: "Write it.",
      tools,
    }),
    contentType: "application/vnd.amazon.eventstream",
    calls: (inputs) =>
      bytes([
        awsFrame("messageStart", { role: "assistant" }),
        ...inputs.flatMap((input, index) => [
          awsFrame("contentBlockStart", {
            contentBlockIndex: index,
            start: { toolUse: { toolUseId: `call_${index}`, name: "write" } },
          }),
          ...(input === ""
            ? []
            : [awsFrame("contentBlockDelta", { contentBlockIndex: index, delta: { toolUse: { input } } })]),
          awsFrame("contentBlockStop", { contentBlockIndex: index }),
        ]),
      ]),
    ends: { "tool-calls": bedrockStop("tool_use"), stop: bedrockStop("end_turn"), length: bedrockStop("max_tokens") },
    close: new Uint8Array(),
  },
  {
    route: "Mistral Chat",
    request: LLM.request({
      model: Mistral.configure({ apiKey: "fixture" }).model("mistral-large-latest"),
      prompt: "Write it.",
      tools,
    }),
    contentType: "text/event-stream",
    calls: (inputs) =>
      sseBytes(
        ...inputs.map((input, index) => ({
          choices: [
            {
              delta: { tool_calls: [{ index, id: `Ab12Cd34${index}`, function: { name: "write", arguments: input } }] },
              finish_reason: null,
            },
          ],
        })),
      ),
    ends: { "tool-calls": mistralFinish("tool_calls"), stop: mistralFinish("stop"), length: mistralFinish("length") },
    close: done,
  },
  {
    route: "Open Responses",
    request: responses.request,
    contentType: "text/event-stream",
    calls: (inputs) => sseBytes(...responses.calls(inputs)),
    ends: {
      "tool-calls": sseBytes(responses.completed),
      length: sseBytes({
        type: "response.incomplete",
        response: { id: "resp_1", incomplete_details: { reason: "max_output_tokens" } },
      }),
    },
    close: done,
  },
  {
    route: "OpenAI Chat",
    request: chat.request(),
    contentType: "text/event-stream",
    calls: (inputs) => sseBytes(...chat.calls(inputs)),
    ends: { "tool-calls": chatFinish("tool_calls"), stop: chatFinish("stop"), length: chatFinish("length") },
    close: done,
  },
]

// The body of a response that holds these calls and ends this way. A failure is the connection breaking after the calls.
const respond = (route: Route, inputs: ReadonlyArray<string>, ending: Ending) => {
  const head = route.calls(inputs)
  const headers = { "content-type": route.contentType }
  if (ending === "failure")
    return dynamicResponse((input) =>
      Effect.sync(() => {
        const chunks = [head]
        return input.respond(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              const chunk = chunks.shift()
              if (chunk) return controller.enqueue(chunk)
              controller.error(new Error("connection reset"))
            },
          }),
          { headers },
        )
      }),
    )
  const end = ending === "none" ? [] : [route.ends[ending]!]
  return fixedResponse(bytes([head, ...end, route.close]).slice().buffer, { headers })
}

const endings = (route: Route) =>
  (["tool-calls", "stop", "length", "none", "failure"] as const).filter(
    (ending) => ending === "none" || ending === "failure" || route.ends[ending] !== undefined,
  )

describe("a call whose arguments are not valid JSON", () => {
  routes.forEach((route) => {
    endings(route).forEach((ending) => {
      ;(
        [
          ["cut off mid-value", cutOff],
          ["complete but malformed", malformed],
        ] as const
      ).forEach(([shape, input]) => {
        it.effect(
          `${route.route} fails a call whose arguments are not valid JSON as an input error when the response finishes (${shape}, ${ending})`,
          () =>
            Effect.gen(function* () {
              const result = yield* run(route.request, respond(route, [input], ending))
              const errors = result.seen.filter(LLMEvent.is.toolInputError)

              // Counted first: Bun's toEqual takes a list of `undefined` markers for an empty list.
              expect(result.calls).toHaveLength(0)
              if (!released(ending)) {
                // Dropped: the input stays started and never called, for the consumer to settle.
                expect(errors).toHaveLength(0)
                if (ending === "failure") expect(result.failure).toBeDefined()
                return
              }
              expect(result.failure).toBeUndefined()
              expect(errors).toEqual([expect.objectContaining({ name: "write", raw: input })])
              expect(result.seen.filter(LLMEvent.is.toolInputEnd)).toHaveLength(1)
              expect(["tool-calls", "stop"]).toContain(result.finishes[0]?.reason.normalized)
            }),
        )
      })
    })

    // The controls: the same fixture with whole arguments runs them, and with no argument text runs the call with `{}`.
    ;(["tool-calls", "stop"] as const)
      .filter((ending) => route.ends[ending] !== undefined)
      .forEach((ending) => {
        it.effect(
          `${route.route} runs a call whose arguments are whole JSON when the response finishes (${ending})`,
          () =>
            Effect.gen(function* () {
              const result = yield* run(route.request, respond(route, [whole], ending))

              expect(result.failure).toBeUndefined()
              expect(result.seen.filter(LLMEvent.is.toolInputError)).toHaveLength(0)
              expect(result.calls).toHaveLength(1)
              expect(result.calls[0]).toMatchObject({ name: "write", input: { path: "b.ts", content: "all" } })
              expect(result.calls[0].partialInput).toBeUndefined()
            }),
        )

        it.effect(`${route.route} runs a call with no argument text as {} when the response finishes (${ending})`, () =>
          Effect.gen(function* () {
            const result = yield* run(route.request, respond(route, [""], ending))

            expect(result.failure).toBeUndefined()
            expect(result.seen.filter(LLMEvent.is.toolInputError)).toHaveLength(0)
            expect(result.calls).toHaveLength(1)
            expect(result.calls[0]).toMatchObject({ name: "write", input: {} })
          }),
        )
      })

    // [name, inputs, the calls and input errors released at tool-calls, in order]
    ;(
      [
        [
          "a malformed call sits between complete ones",
          [whole, malformed, later],
          [
            ["call", { path: "b.ts", content: "all" }],
            ["input error", malformed],
            ["call", { path: "c.ts", content: "end" }],
          ],
        ],
        // The second input error arrives while the first is still held, so it joins the queue behind it.
        [
          "a complete call sits between malformed ones",
          [malformed, whole, cutOff],
          [
            ["input error", malformed],
            ["call", { path: "b.ts", content: "all" }],
            ["input error", cutOff],
          ],
        ],
      ] as const
    ).forEach(([name, inputs, expected]) => {
      it.effect(`${route.route} keeps provider order when ${name}`, () =>
        Effect.gen(function* () {
          const result = yield* run(route.request, respond(route, inputs, "tool-calls"))

          expect(result.failure).toBeUndefined()
          expect(
            result.seen.flatMap((event) => {
              if (LLMEvent.is.toolCall(event)) return [["call", event.input]]
              if (LLMEvent.is.toolInputError(event)) return [["input error", event.raw]]
              return []
            }),
          ).toEqual(expected)
        }),
      )
    })
  })
})
