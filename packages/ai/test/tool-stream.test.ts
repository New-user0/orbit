import { describe, expect, test } from "bun:test"
import { Effect, Exit, Logger, Stream } from "effect"
import { AIError, FinishReason, LLMEvent, UnknownProviderError } from "../src/schema/index.js"
import { ToolStream } from "../src/protocols/utils/tool-stream.js"
import { it } from "./lib/effect.js"

const ADAPTER = "test-route"

describe("ToolStream", () => {
  it.effect("starts from OpenAI-style deltas and finalizes parsed input", () =>
    Effect.gen(function* () {
      const first = ToolStream.appendOrStart(
        ADAPTER,
        ToolStream.empty<number>(),
        0,
        { id: "call_1", name: "lookup", text: '{"query"' },
        "missing tool",
      )
      if (ToolStream.isError(first)) return yield* first
      const second = ToolStream.appendOrStart(ADAPTER, first.tools, 0, { text: ':"weather"}' }, "missing tool")
      if (ToolStream.isError(second)) return yield* second
      const finished = yield* ToolStream.finish(ADAPTER, second.tools, 0)

      expect(first.events).toEqual([
        { type: "tool-input-start", id: "call_1", name: "lookup" },
        { type: "tool-input-delta", id: "call_1", name: "lookup", text: '{"query"', input: {} },
      ])
      expect(second.events).toEqual([
        { type: "tool-input-delta", id: "call_1", name: "lookup", text: ':"weather"}', input: { query: "weather" } },
      ])
      expect(finished).toEqual({
        tools: {},
        events: [
          { type: "tool-input-end", id: "call_1", name: "lookup" },
          { type: "tool-call", id: "call_1", name: "lookup", input: { query: "weather" } },
        ],
      })
    }),
  )

  test("exposes cumulative partial string values", () => {
    const result = ToolStream.appendOrStart(
      ADAPTER,
      ToolStream.empty<number>(),
      0,
      { id: "call_1", name: "lookup", text: '{"query":"wea' },
      "missing tool",
    )
    if (ToolStream.isError(result)) throw result

    expect(result.events.at(-1)).toEqual({
      type: "tool-input-delta",
      id: "call_1",
      name: "lookup",
      text: '{"query":"wea',
      input: { query: "wea" },
    })
  })

  test("defaults partial input to an empty object when the accumulated value cannot be parsed", () => {
    const result = ToolStream.appendOrStart(
      ADAPTER,
      ToolStream.empty<number>(),
      0,
      { id: "call_1", name: "lookup", text: "x" },
      "missing tool",
    )
    if (ToolStream.isError(result)) throw result

    expect(result.events).toEqual([
      { type: "tool-input-start", id: "call_1", name: "lookup" },
      { type: "tool-input-delta", id: "call_1", name: "lookup", text: "x", input: {} },
    ])
  })

  it.effect("keeps accumulated identity when later deltas contain empty strings", () =>
    Effect.gen(function* () {
      const first = ToolStream.appendOrStart(
        ADAPTER,
        ToolStream.empty<number>(),
        0,
        { id: "call_1", name: "lookup", text: '{"query"' },
        "missing tool",
      )
      if (ToolStream.isError(first)) return yield* first
      const second = ToolStream.appendOrStart(
        ADAPTER,
        first.tools,
        0,
        { id: "", name: "", text: ':"weather"}' },
        "missing tool",
      )
      if (ToolStream.isError(second)) return yield* second
      const finished = yield* ToolStream.finish(ADAPTER, second.tools, 0)

      expect(finished.events).toEqual([
        { type: "tool-input-end", id: "call_1", name: "lookup" },
        { type: "tool-call", id: "call_1", name: "lookup", input: { query: "weather" } },
      ])
    }),
  )

  test("fails appendExisting when the provider skipped the tool start", () => {
    const error = ToolStream.appendExisting(ADAPTER, ToolStream.empty<number>(), 0, "{}", "missing tool")

    expect(error).toBeInstanceOf(AIError)
    if (ToolStream.isError(error)) expect(error.message).toBe("missing tool")
  })

  it.effect("uses final input override without losing accumulated deltas", () =>
    Effect.gen(function* () {
      const tools = ToolStream.start(ToolStream.empty<string>(), "item_1", {
        id: "call_1",
        name: "lookup",
        input: '{"query":"partial"}',
      })
      const finished = yield* ToolStream.finishWithInput(ADAPTER, tools, "item_1", '{"query":"final"}')

      expect(finished).toEqual({
        tools: {},
        events: [
          { type: "tool-input-end", id: "call_1", name: "lookup" },
          { type: "tool-call", id: "call_1", name: "lookup", input: { query: "final" } },
        ],
      })
    }),
  )

  it.effect("fails incomplete local input as an input error that keeps the raw text", () =>
    Effect.gen(function* () {
      const tools = ToolStream.start(ToolStream.empty<string>(), "item_1", {
        id: "call_1",
        name: "lookup",
        input: '{"query":"partial',
      })
      const finished = yield* ToolStream.finish(ADAPTER, tools, "item_1")

      expect(finished).toEqual({
        tools: {},
        events: [
          { type: "tool-input-end", id: "call_1", name: "lookup" },
          { type: "tool-input-error", id: "call_1", name: "lookup", raw: '{"query":"partial' },
        ],
      })
    }),
  )

  it.effect("never repairs malformed string escapes in final local input", () =>
    Effect.gen(function* () {
      const tools = ToolStream.start(ToolStream.empty<string>(), "item_1", {
        id: "call_1",
        name: "lookup",
        input: '{"path":"A\\H","text":"first\tsecond"}',
      })
      const finished = yield* ToolStream.finish(ADAPTER, tools, "item_1")

      expect(finished.events).toEqual([
        { type: "tool-input-end", id: "call_1", name: "lookup" },
        { type: "tool-input-error", id: "call_1", name: "lookup", raw: '{"path":"A\\H","text":"first\tsecond"}' },
      ])
    }),
  )

  it.effect("fails local input that is not JSON as an input error, never as a call with {}", () =>
    Effect.gen(function* () {
      const tools = ToolStream.start(ToolStream.empty<string>(), "item_1", {
        id: "call_1",
        name: "lookup",
        input: "invalid",
      })
      const finished = yield* ToolStream.finish(ADAPTER, tools, "item_1")

      expect(finished.events).toEqual([
        { type: "tool-input-end", id: "call_1", name: "lookup" },
        { type: "tool-input-error", id: "call_1", name: "lookup", raw: "invalid" },
      ])
    }),
  )

  it.effect("fails incomplete input alongside valid parallel tool calls", () =>
    Effect.gen(function* () {
      const valid = ToolStream.start(ToolStream.empty<number>(), 0, {
        id: "call_valid",
        name: "lookup",
        input: '{"query":"weather"}',
      })
      const tools = ToolStream.start(valid, 1, {
        id: "call_invalid",
        name: "lookup",
        input: '{"query":"partial',
      })
      const finished = yield* ToolStream.finishAll(ADAPTER, tools)

      expect(finished).toEqual({
        tools: {},
        events: [
          { type: "tool-input-end", id: "call_valid", name: "lookup" },
          { type: "tool-call", id: "call_valid", name: "lookup", input: { query: "weather" } },
          { type: "tool-input-end", id: "call_invalid", name: "lookup" },
          { type: "tool-input-error", id: "call_invalid", name: "lookup", raw: '{"query":"partial' },
        ],
      })
    }),
  )

  it.effect("keeps malformed provider-executed input terminal", () =>
    Effect.gen(function* () {
      const tools = ToolStream.start(ToolStream.empty<string>(), "item_1", {
        id: "call_1",
        name: "web_search",
        input: '{"query":"partial',
        providerExecuted: true,
      })
      const result = yield* Effect.exit(ToolStream.finish(ADAPTER, tools, "item_1"))

      expect(result._tag).toBe("Failure")
    }),
  )

  it.effect("preserves providerExecuted and clears all tools", () =>
    Effect.gen(function* () {
      const first: ToolStream.State<number> = ToolStream.start(ToolStream.empty<number>(), 0, {
        id: "call_1",
        name: "lookup",
        input: "{}",
      })
      const tools = ToolStream.start(first, 1, {
        id: "call_2",
        name: "web_search",
        input: '{"query":"docs"}',
        providerExecuted: true,
      })
      const finished = yield* ToolStream.finishAll(ADAPTER, tools)

      expect(finished).toEqual({
        tools: {},
        events: [
          { type: "tool-input-end", id: "call_1", name: "lookup" },
          { type: "tool-call", id: "call_1", name: "lookup", input: {} },
          { type: "tool-input-end", id: "call_2", name: "web_search" },
          {
            type: "tool-call",
            id: "call_2",
            name: "web_search",
            input: { query: "docs" },
            providerExecuted: true,
          },
        ],
      })
    }),
  )
})

describe("ToolStream partial input marker", () => {
  const started = (input: string, providerExecuted?: boolean) =>
    ToolStream.start(ToolStream.empty<string>(), "item_1", { id: "call_1", name: "write", input, providerExecuted })
  // Every way a call is finalized goes through the same decision, so each one is checked against the same inputs.
  const finalizers = {
    finish: (input: string, providerExecuted?: boolean) =>
      ToolStream.finish(ADAPTER, started(input, providerExecuted), "item_1"),
    finishWithInput: (input: string, providerExecuted?: boolean) =>
      ToolStream.finishWithInput(ADAPTER, started("", providerExecuted), "item_1", input),
    finishAll: (input: string, providerExecuted?: boolean) =>
      ToolStream.finishAll(ADAPTER, started(input, providerExecuted)),
  }
  // A call is marked (`partialInput`) only when it has no argument text. Text that is not valid JSON is an input error.
  const inputs: ReadonlyArray<{ name: string; input: string; outcome: "call" | "marked" | "input error" }> = [
    { name: "complete JSON", input: '{"path":"a.ts"}', outcome: "call" },
    // Marked for a local call so it waits for the finish. A provider-executed one already ran: nothing is left to hold.
    { name: "no arguments", input: "", outcome: "marked" },
    { name: "JSON cut off in a string", input: '{"path":"a.ts","content":"par', outcome: "input error" },
    { name: "JSON cut off after a key", input: '{"path":', outcome: "input error" },
    { name: "a malformed escape", input: '{"path":"A\\H"}', outcome: "input error" },
    { name: "text that is not JSON", input: "invalid", outcome: "input error" },
  ]
  const verbs = { call: "does not mark", marked: "marks", "input error": "fails as an input error" }

  Object.entries(finalizers).forEach(([finalizer, finalize]) => {
    inputs.forEach((fixture) => {
      it.effect(`${finalizer} ${verbs[fixture.outcome]} ${fixture.name}`, () =>
        Effect.gen(function* () {
          const events = (yield* finalize(fixture.input)).events ?? []
          const calls = events.filter(LLMEvent.is.toolCall)

          if (fixture.outcome === "input error") {
            // Counted first: Bun's toEqual takes a list of `undefined` markers for an empty list.
            expect(calls).toHaveLength(0)
            return expect(events.filter(LLMEvent.is.toolInputError)).toEqual([
              { type: "tool-input-error", id: "call_1", name: "write", raw: fixture.input },
            ])
          }
          expect(events.filter(LLMEvent.is.toolInputError)).toHaveLength(0)
          expect(calls).toHaveLength(1)
          expect(calls[0].partialInput).toBe(fixture.outcome === "marked" ? true : undefined)
        }),
      )

      it.effect(
        `${finalizer} keeps provider-executed ${fixture.name} ${fixture.outcome === "input error" ? "terminal" : "unmarked"}`,
        () =>
          Effect.gen(function* () {
            const exit = yield* Effect.exit(finalize(fixture.input, true))

            if (fixture.outcome === "input error") return expect(Exit.isFailure(exit)).toBe(true)
            const calls = Exit.isSuccess(exit) ? (exit.value.events ?? []).filter(LLMEvent.is.toolCall) : []
            expect(calls).toHaveLength(1)
            expect(calls[0].partialInput).toBeUndefined()
          }),
      )
    })
  })
})

describe("ToolStream.gateOnFinish", () => {
  const input = (id: string) => [
    LLMEvent.toolInputStart({ id, name: "write" }),
    LLMEvent.toolInputEnd({ id, name: "write" }),
  ]
  const recovered = (id: string) =>
    LLMEvent.toolCall({ id, name: "write", input: { path: "a.ts" }, partialInput: true })
  const whole = (id: string) => LLMEvent.toolCall({ id, name: "read", input: { path: "b.ts" } })
  const hosted = (id: string) =>
    LLMEvent.toolCall({ id, name: "web_search", input: { query: "q" }, providerExecuted: true })
  const stepFinish = (normalized: FinishReason) => LLMEvent.stepFinish({ index: 0, reason: { normalized } })
  const finish = (normalized: FinishReason) => LLMEvent.finish({ reason: { normalized } })
  const failure = new AIError({ reason: new UnknownProviderError({ message: "stream failed" }) })

  const gate = (events: Stream.Stream<LLMEvent, AIError>) =>
    Effect.gen(function* () {
      const seen: LLMEvent[] = []
      const exit = yield* events.pipe(
        ToolStream.gateOnFinish,
        Stream.runForEach((event) => Effect.sync(() => void seen.push(event))),
        Effect.exit,
      )
      return { seen, exit }
    })
  const script = (...events: LLMEvent[]) => Stream.fromIterable(events)

  const verdicts = {
    "tool-calls": "released",
    stop: "released",
    length: "dropped",
    "content-filter": "dropped",
    error: "dropped",
    unknown: "dropped",
  } satisfies Record<FinishReason, "released" | "dropped">

  FinishReason.literals.forEach((reason) => {
    it.effect(`${verdicts[reason]} a recovered call when the response finishes with ${reason}`, () =>
      Effect.gen(function* () {
        const call = recovered("call_1")
        const result = yield* gate(
          script(LLMEvent.stepStart({ index: 0 }), ...input("call_1"), call, stepFinish(reason), finish(reason)),
        )

        expect(Exit.isSuccess(result.exit)).toBe(true)
        expect(result.seen).toEqual([
          LLMEvent.stepStart({ index: 0 }),
          ...input("call_1"),
          // A released call is the event right before the step finish, and a dropped one leaves only its input events.
          ...(verdicts[reason] === "released" ? [call] : []),
          stepFinish(reason),
          finish(reason),
        ])
      }),
    )
  })

  it.effect("drops a recovered call when the stream fails before a finish", () =>
    Effect.gen(function* () {
      const result = yield* gate(
        script(...input("call_1"), recovered("call_1")).pipe(Stream.concat(Stream.fail(failure))),
      )

      expect(result.seen).toEqual(input("call_1"))
      expect(result.exit).toEqual(Exit.fail(failure))
    }),
  )

  it.effect("drops a recovered call when the stream ends without a finish", () =>
    Effect.gen(function* () {
      const result = yield* gate(script(...input("call_1"), recovered("call_1")))

      expect(result.seen).toEqual(input("call_1"))
      expect(Exit.isSuccess(result.exit)).toBe(true)
    }),
  )

  it.effect("passes calls without the marker unchanged and in order", () =>
    Effect.gen(function* () {
      const [first, second, search] = [whole("call_1"), whole("call_3"), hosted("call_4")]
      const held = recovered("call_2")
      const result = yield* gate(script(first, held, second, search, stepFinish("tool-calls"), finish("tool-calls")))

      // The held call keeps its place: the calls that arrived behind it leave with it, in arrival order.
      expect(result.seen).toEqual([first, held, second, search, stepFinish("tool-calls"), finish("tool-calls")])
      expect(result.seen[0]).toBe(first)
    }),
  )

  describe("provider order", () => {
    const blank = (id: string) => LLMEvent.toolCall({ id, name: "enter", input: {}, partialInput: true })
    const start = (id: string) => LLMEvent.toolInputStart({ id, name: "write" })
    const delta = (id: string, text: string) => LLMEvent.toolInputDelta({ id, name: "write", text, input: {} })
    const ids = (events: ReadonlyArray<LLMEvent>) => events.filter(LLMEvent.is.toolCall).map((event) => event.id)

    // [name, events, ids at tool-calls, ids at length]
    ;(
      [
        ["a later tool call", [start("a"), blank("a"), start("b"), whole("b")], ["a", "b"], ["a", "b"]],
        [
          "a later text block",
          [start("a"), blank("a"), LLMEvent.textStart({ id: "t" }), whole("b")],
          ["a", "b"],
          ["a", "b"],
        ],
        [
          "a later reasoning block",
          [start("a"), blank("a"), LLMEvent.reasoningStart({ id: "r" }), whole("b")],
          ["a", "b"],
          ["a", "b"],
        ],
        // The no-argument call is the last block, so the output limit may have cut it off.
        ["nothing after it", [start("a"), blank("a")], ["a"], []],
        [
          "an unmarked call that arrives without any block start",
          [start("a"), blank("a"), whole("b")],
          ["a", "b"],
          ["b"],
        ],
        // Half-written arguments are never proven complete by a block that follows.
        [
          "a later block after half-written arguments",
          [start("a"), delta("a", '{"path"'), recovered("a"), start("b"), whole("b")],
          ["a", "b"],
          ["b"],
        ],
        [
          "two blank calls with a block after the second",
          [start("a"), blank("a"), start("b"), blank("b"), LLMEvent.textStart({ id: "t" })],
          ["a", "b"],
          ["a", "b"],
        ],
      ] as const
    ).forEach(([name, events, released, cutOff]) => {
      it.effect(`orders calls with ${name} as the provider sent them`, () =>
        Effect.gen(function* () {
          const done = yield* gate(script(...events, stepFinish("tool-calls"), finish("tool-calls")))
          const limited = yield* gate(script(...events, stepFinish("length"), finish("length")))

          expect(ids(done.seen)).toEqual(released)
          expect(ids(limited.seen)).toEqual(cutOff)
        }),
      )
    })

    it.effect("passes the calls queued behind a held one when the stream fails or ends without a finish", () =>
      Effect.gen(function* () {
        const events = [blank("a"), whole("b")]

        const failed = yield* gate(script(...events).pipe(Stream.concat(Stream.fail(failure))))
        const ended = yield* gate(script(...events))

        expect(ids(failed.seen)).toEqual(["b"])
        expect(failed.exit).toEqual(Exit.fail(failure))
        expect(ids(ended.seen)).toEqual(["b"])
      }),
    )
  })

  it.effect("passes unmarked calls when the response is cut off", () =>
    Effect.gen(function* () {
      const result = yield* gate(script(whole("call_1"), recovered("call_2"), stepFinish("length"), finish("length")))

      expect(result.seen).toEqual([whole("call_1"), stepFinish("length"), finish("length")])
    }),
  )

  it.effect("releases several recovered calls in the order they arrived", () =>
    Effect.gen(function* () {
      const calls = ["call_1", "call_2", "call_3"].map(recovered)
      const result = yield* gate(script(...calls, stepFinish("stop"), finish("stop")))

      expect(result.seen).toEqual([...calls, stepFinish("stop"), finish("stop")])
    }),
  )

  it.effect("passes a recovered call that arrives after a releasing finish", () =>
    Effect.gen(function* () {
      const late = recovered("call_late")

      // Nothing is left to wait for, so the call is not held for a finish that never comes.
      expect((yield* gate(script(stepFinish("tool-calls"), finish("tool-calls"), late))).seen).toEqual([
        stepFinish("tool-calls"),
        finish("tool-calls"),
        late,
      ])
      expect((yield* gate(script(stepFinish("stop"), late, finish("stop")))).seen).toEqual([
        stepFinish("stop"),
        late,
        finish("stop"),
      ])
    }),
  )

  it.effect("keeps holding a recovered call that arrives after a finish that dropped", () =>
    Effect.gen(function* () {
      const late = recovered("call_late")

      expect((yield* gate(script(stepFinish("length"), late))).seen).toEqual([stepFinish("length")])
      // The latest finish decides, so an earlier clean finish does not vouch for a later cut-off one.
      expect((yield* gate(script(stepFinish("tool-calls"), stepFinish("length"), late))).seen).toEqual([
        stepFinish("tool-calls"),
        stepFinish("length"),
      ])
    }),
  )

  // Each step is decided by its own finish. A hand-scripted or multi-step stream is the only way to reach this: every
  // route ends its response after one step.
  const steps = [
    {
      name: "a step that dropped, then one that released",
      finishes: ["length", "tool-calls"],
      released: [false, true],
    },
    {
      name: "a step that released, then one that dropped",
      finishes: ["tool-calls", "length"],
      released: [true, false],
    },
    {
      name: "a step that released, then one that released",
      finishes: ["stop", "tool-calls"],
      released: [true, true],
    },
    {
      name: "a step that dropped, then one that dropped",
      finishes: ["unknown", "content-filter"],
      released: [false, false],
    },
  ] as const
  steps.forEach((row) => {
    it.effect(`decides a recovered call by the finish of its own step: ${row.name}`, () =>
      Effect.gen(function* () {
        const calls = [recovered("call_1"), recovered("call_2")]
        const result = yield* gate(
          script(
            ...row.finishes.flatMap((reason, index) => [
              LLMEvent.stepStart({ index }),
              calls[index],
              stepFinish(reason),
            ]),
          ),
        )

        expect(result.seen).toEqual(
          row.finishes.flatMap((reason, index) => [
            LLMEvent.stepStart({ index }),
            ...(row.released[index] ? [calls[index]] : []),
            stepFinish(reason),
          ]),
        )
      }),
    )
  })

  it.effect("holds a recovered call in a new step even after a releasing finish let a late one through", () =>
    Effect.gen(function* () {
      const [late, next] = [recovered("call_late"), recovered("call_next")]
      const result = yield* gate(
        script(
          LLMEvent.stepStart({ index: 0 }),
          stepFinish("tool-calls"),
          late,
          LLMEvent.stepStart({ index: 1 }),
          next,
          stepFinish("length"),
        ),
      )

      expect(result.seen).toEqual([
        LLMEvent.stepStart({ index: 0 }),
        stepFinish("tool-calls"),
        late,
        LLMEvent.stepStart({ index: 1 }),
        stepFinish("length"),
      ])
    }),
  )

  it.effect("lets the finish event decide when a stream has no step finish", () =>
    Effect.gen(function* () {
      const call = recovered("call_1")

      expect((yield* gate(script(call, finish("tool-calls")))).seen).toEqual([call, finish("tool-calls")])
      expect((yield* gate(script(call, finish("length")))).seen).toEqual([finish("length")])
    }),
  )

  it.effect("logs one warning for the calls it drops, and none for calls it releases or never held", () =>
    Effect.gen(function* () {
      const warnings: string[] = []
      const logger = Logger.make((entry) => {
        if (entry.logLevel !== "Warn") return
        warnings.push(String(Array.isArray(entry.message) ? entry.message[0] : entry.message))
      })
      yield* Effect.gen(function* () {
        yield* gate(script(recovered("call_1"), recovered("call_2"), stepFinish("length"), finish("length")))
        yield* gate(script(recovered("call_1"), stepFinish("tool-calls"), finish("tool-calls")))
        yield* gate(script(whole("call_1"), stepFinish("length"), finish("length")))
      }).pipe(Effect.provide(Logger.layer([logger])))

      expect(warnings).toEqual([
        'Dropped 2 tool call(s) with no argument text or with argument text that is not valid JSON: the response finished with "length"',
      ])
    }),
  )

  // The input error of a streamed call whose argument text is not valid JSON waits for the finish like a marked call: an
  // output limit may have cut the text off, and then the input is settled as truncated, not reported as malformed.
  describe("input errors", () => {
    const malformed = (id: string) => LLMEvent.toolInputError({ id, name: "write", raw: '{"path":' })
    const outcome = (events: ReadonlyArray<LLMEvent>) =>
      events.flatMap((event) => {
        if (LLMEvent.is.toolCall(event)) return [`call ${event.id}`]
        if (LLMEvent.is.toolInputError(event)) return [`input error ${event.id}`]
        return []
      })

    FinishReason.literals.forEach((reason) => {
      it.effect(`${verdicts[reason]} a streamed input error when the response finishes with ${reason}`, () =>
        Effect.gen(function* () {
          const error = malformed("call_1")
          const result = yield* gate(
            script(LLMEvent.stepStart({ index: 0 }), ...input("call_1"), error, stepFinish(reason), finish(reason)),
          )

          expect(result.seen).toEqual([
            LLMEvent.stepStart({ index: 0 }),
            ...input("call_1"),
            ...(verdicts[reason] === "released" ? [error] : []),
            stepFinish(reason),
            finish(reason),
          ])
        }),
      )
    })

    it.effect("drops a streamed input error when the stream fails or ends without a finish", () =>
      Effect.gen(function* () {
        const failed = yield* gate(
          script(...input("call_1"), malformed("call_1"), whole("call_2")).pipe(Stream.concat(Stream.fail(failure))),
        )
        const ended = yield* gate(script(...input("call_1"), malformed("call_1"), whole("call_2")))

        expect(outcome(failed.seen)).toEqual(["call call_2"])
        expect(failed.exit).toEqual(Exit.fail(failure))
        expect(outcome(ended.seen)).toEqual(["call call_2"])
      }),
    )

    // Only a cut-off call is held, and a call with no streamed start cannot be one: text tools decode each block whole.
    it.effect("passes an input error whose input never started in this step, whatever the finish", () =>
      Effect.gen(function* () {
        const limited = yield* gate(script(malformed("call_1"), stepFinish("length"), finish("length")))
        const ended = yield* gate(script(malformed("call_1")))

        expect(outcome(limited.seen)).toEqual(["input error call_1"])
        expect(outcome(ended.seen)).toEqual(["input error call_1"])
      }),
    )

    // A final argument text can arrive with no deltas (Open Responses `output_item.done`), so no streamed text marks it.
    // A block that follows still does not vouch for text that failed to parse.
    it.effect("keeps holding an input error when a later block starts", () =>
      Effect.gen(function* () {
        const events = [
          LLMEvent.toolInputStart({ id: "a", name: "write" }),
          malformed("a"),
          LLMEvent.toolInputStart({ id: "b", name: "write" }),
          whole("b"),
        ]
        const done = yield* gate(script(...events, stepFinish("tool-calls"), finish("tool-calls")))
        const limited = yield* gate(script(...events, stepFinish("length"), finish("length")))

        expect(outcome(done.seen)).toEqual(["input error a", "call b"])
        expect(outcome(limited.seen)).toEqual(["call b"])
      }),
    )

    it.effect("passes a streamed input error that arrives after a releasing finish", () =>
      Effect.gen(function* () {
        const result = yield* gate(script(...input("call_1"), stepFinish("stop"), malformed("call_1"), finish("stop")))

        expect(outcome(result.seen)).toEqual(["input error call_1"])
      }),
    )
  })
})
