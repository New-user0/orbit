import { expect, test, setDefaultTimeout } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber, Schema } from "effect"
import { eq } from "drizzle-orm"
import { LLMEvent } from "@orbit/ai"
import { Money } from "@orbit/schema/money"
import { Bus } from "@orbit/core/bus"
import { Database } from "@orbit/core/database/database"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { EventTable } from "@orbit/core/event/sql"
import { Event } from "@orbit/schema/event"
import { Agent } from "@orbit/core/agent"
import { SessionEvent } from "@orbit/core/session/event"
import { SessionMessage } from "@orbit/core/session/message"
import { Session } from "@orbit/core/session"
import { SessionProjector } from "@orbit/core/session/projector"
import { SessionMessageTable, SessionTable } from "@orbit/core/session/sql"
import { Project } from "@orbit/core/project"
import { ProjectTable } from "@orbit/core/project/sql"
import { Model } from "@orbit/core/model"
import { Provider } from "@orbit/core/provider"
import { AbsolutePath, RelativePath } from "@orbit/core/schema"
import { Snapshot } from "@orbit/core/snapshot"
import { createLLMEventPublisher } from "@orbit/core/session/runner/publish-llm-event"
import { ToolStream } from "@orbit/ai/protocols/utils/tool-stream"
import { TestLLM } from "@orbit/ai/testing"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { it, testEffect } from "./lib/effect"
import { scenario } from "./lib/runner"
import { Expected } from "./lib/session-message"
import { TestClock } from "effect/testing"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)

const sessionID = Session.ID.make("ses_tool_event_test")
const base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB"

const capture = (
  providerMetadataKey = "anthropic",
  options?: {
    readonly interruptProgress?: boolean
    readonly beforeTextDelta?: Effect.Effect<void>
    readonly displayName?: (name: string) => string | undefined
  },
) => {
  const published: Array<{ readonly type: string; readonly data: unknown }> = []
  const bus: Pick<Bus.Interface, "publish"> = {
    publish: (definition, data) => {
      const publish = Effect.sync(() => {
        const event = { id: Event.ID.create(), type: definition.type, data } as Event.Payload<typeof definition>
        published.push({
          type: definition.durable ? Bus.versionedType(definition.type, definition.durable.version) : definition.type,
          data,
        })
        return event
      })
      if (definition.type === SessionEvent.Text.Delta.type && options?.beforeTextDelta)
        return options.beforeTextDelta.pipe(Effect.andThen(publish))
      return definition.type === SessionEvent.Tool.Progress.type && options?.interruptProgress
        ? publish.pipe(Effect.andThen(Effect.interrupt))
        : publish
    },
  }
  return {
    published,
    publisher: createLLMEventPublisher(bus, {
      sessionID,
      agent: Agent.ID.make("build"),
      model: {
        id: Model.ID.make("model"),
        providerID: Provider.ID.orbit,
      },
      providerMetadataKey,
      displayName: options?.displayName,
      started: 0,
      assistantMessageID: SessionMessage.ID.create(),
    }),
  }
}

const call = LLMEvent.toolCall({ id: "call-image", name: "Read", input: { path: "pixel.png" } })
const hostedResult = LLMEvent.toolResult({
  id: "call-image",
  name: "Read",
  result: {
    type: "content",
    value: [
      { type: "text", text: "Image read successfully" },
      { type: "file", uri: `data:image/png;base64,${base64}`, mime: "image/png", name: "pixel.png" },
    ],
  },
})

test("local tool success serializes media base64 once through canonical content", async () => {
  const { published, publisher } = capture()
  await Effect.runPromise(publisher.publish(call))
  await Effect.runPromise(
    publisher.toolExecution(call.id, call.name, {
      output: { type: "media", mime: "image/png" },
      content: [
        { type: "text", text: "Image read successfully" },
        { type: "file", uri: `data:image/png;base64,${base64}`, mime: "image/png", name: "pixel.png" },
      ],
    }),
  )

  const success = published.find((event) => event.type === "session.tool.success.2")
  expect(success).toBeDefined()
  const serialized = JSON.stringify(success)
  expect(serialized.split(base64)).toHaveLength(2)
  expect(success?.data).not.toHaveProperty("result")
  expect(success?.data).not.toHaveProperty("output")

  expect(success?.data).toMatchObject({
    content: [
      { type: "text", text: "Image read successfully" },
      { type: "file", uri: `data:image/png;base64,${base64}`, mime: "image/png" },
    ],
  })
})

test("provider-executed success derives content and retains provider result state", async () => {
  const { published, publisher } = capture()
  await Effect.runPromise(publisher.publish(LLMEvent.toolCall({ ...call, providerExecuted: true })))
  await Effect.runPromise(
    publisher.publish(
      LLMEvent.toolResult({
        ...hostedResult,
        providerExecuted: true,
        providerMetadata: { anthropic: { result: { type: "content", value: [] } } },
      }),
    ),
  )
  const success = published.find((event) => event.type === "session.tool.success.2")
  expect(success?.data).not.toHaveProperty("result")
  expect(success?.data).toMatchObject({
    executed: true,
    content: [
      { type: "text", text: "Image read successfully" },
      { type: "file", uri: `data:image/png;base64,${base64}`, mime: "image/png" },
    ],
    resultState: { result: { type: "content" } },
  })
})

test("a provider-executed error result fails the call with the fallback code", async () => {
  const { published, publisher } = capture()
  await Effect.runPromise(publisher.publish(LLMEvent.toolCall({ ...call, providerExecuted: true })))
  await Effect.runPromise(
    publisher.publish(
      LLMEvent.toolResult({
        id: call.id,
        name: call.name,
        result: { type: "error", value: { reason: "blocked" } },
        providerExecuted: true,
      }),
    ),
  )
  expect(published.find((event) => event.type === "session.tool.failed.2")?.data).toMatchObject({
    error: { type: "tool.execution", message: '{"reason":"blocked"}' },
    executed: true,
  })
})

testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SessionProjector.node]), [
    Bus.node.replace(Bus.configured({ persist: true })),
  ]),
).effect("commits a hosted tool result when cancellation races with the aggregate lock", () =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const bus = yield* Bus.Service
    const held = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const queued = yield* Deferred.make<void>()
    const assistantMessageID = SessionMessage.ID.create()
    yield* database.db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* database.db
      .insert(SessionTable)
      .values({ id: sessionID, project_id: Project.ID.global, slug: "publish", directory: "/project", version: "test" })
      .run()
    const publisher = createLLMEventPublisher(
      {
        publish: (definition, data, options) =>
          (definition.type === SessionEvent.Tool.Success.type ? Deferred.succeed(queued, undefined) : Effect.void).pipe(
            Effect.andThen(bus.publish(definition, data, options)),
          ),
      },
      {
        sessionID,
        assistantMessageID,
        agent: Agent.defaultID,
        model: { id: Model.ID.make("test-model"), providerID: Provider.ID.orbit },
        providerMetadataKey: "openai",
        started: 0,
      },
    )
    yield* publisher.publish(LLMEvent.toolCall({ ...call, providerExecuted: true }))
    yield* Effect.acquireRelease(
      bus.listen((event) =>
        event.type === SessionEvent.Renamed.type
          ? Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release)))
          : Effect.void,
      ),
      (unsubscribe) => unsubscribe,
    )
    // Listener delivery holds the aggregate lock after this unrelated event commits.
    const holder = yield* bus
      .publish(SessionEvent.Renamed, { sessionID, title: "Hold publication" })
      .pipe(Effect.forkScoped({ startImmediately: true }))
    yield* Deferred.await(held)
    const publication = yield* publisher
      .publish(LLMEvent.toolResult({ ...hostedResult, providerExecuted: true }))
      .pipe(Effect.forkScoped({ startImmediately: true }))
    yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
    yield* Deferred.await(queued)
    const cancellation = yield* Fiber.interrupt(publication).pipe(Effect.forkChild({ startImmediately: true }))
    yield* Effect.yieldNow

    expect(cancellation.pollUnsafe()).toBeUndefined()
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(holder)
    yield* Fiber.join(cancellation)
    expect(Exit.hasInterrupts(yield* Fiber.await(publication))).toBe(true)
    expect(yield* publisher.failUnsettledTools({ type: "aborted", message: "Interrupted" })).toBe(false)

    const events = yield* database.db
      .select({ type: EventTable.type })
      .from(EventTable)
      .where(eq(EventTable.aggregate_id, sessionID))
      .all()
    expect(events.filter((event) => event.type === "session.tool.success.2")).toHaveLength(1)
    expect(events.some((event) => event.type === "session.tool.failed.2")).toBe(false)
    const message = yield* database.db
      .select()
      .from(SessionMessageTable)
      .where(eq(SessionMessageTable.id, assistantMessageID))
      .get()
    expect(message?.data).toMatchObject({
      content: [{ type: "tool", id: call.id, executed: true, state: { status: "completed" } }],
    })
  }),
)

test("interrupted progress metadata remains in the terminal failure snapshot", async () => {
  const { published, publisher } = capture("anthropic", { interruptProgress: true })
  await Effect.runPromise(publisher.publish(call))
  const exit = await Effect.runPromiseExit(publisher.progress(call.id, { phase: "visible" }))
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
  await Effect.runPromise(publisher.failUnsettledTools({ type: "aborted", message: "interrupted" }))

  expect(published.find((event) => event.type === "session.tool.failed.2")?.data).toMatchObject({
    metadata: { phase: "visible" },
  })
})

test("interrupted subagent failures expose their existing child session to the model", async () => {
  const { published, publisher } = capture("anthropic", { interruptProgress: true })
  const subagent = LLMEvent.toolCall({
    id: "call-subagent",
    name: "Agent",
    input: { agent: "general", description: "Recover child", prompt: "Continue working" },
  })
  await Effect.runPromise(publisher.publish(subagent))
  await Effect.runPromiseExit(publisher.progress(subagent.id, { sessionID: "ses_existing_child", status: "running" }))
  await Effect.runPromise(publisher.failUnsettledTools({ type: "aborted", message: "Tool execution interrupted" }))

  expect(published.find((event) => event.type === "session.tool.failed.2")?.data).toMatchObject({
    error: { type: "aborted", message: "Tool execution interrupted (sessionID: ses_existing_child)" },
    metadata: { sessionID: "ses_existing_child", status: "running" },
  })
})

test("cancelled subagent failures expose their existing child session to the model", async () => {
  const { published, publisher } = capture("anthropic", { interruptProgress: true })
  const subagent = LLMEvent.toolCall({
    id: "call-subagent",
    name: "subagent",
    input: { agent: "general", description: "Recover child", prompt: "Continue working" },
  })
  await Effect.runPromise(publisher.publish(subagent))
  await Effect.runPromiseExit(publisher.progress(subagent.id, { sessionID: "ses_existing_child", status: "running" }))
  await Effect.runPromise(
    publisher.failTool(subagent.id, { type: "tool.cancelled", message: "Cancelled: a call failed" }),
  )

  expect(published.find((event) => event.type === "session.tool.failed.2")?.data).toMatchObject({
    error: { type: "tool.cancelled", message: "Cancelled: a call failed (sessionID: ses_existing_child)" },
  })
})

test("interrupted non-subagent failures do not expose their progress session IDs", async () => {
  const { published, publisher } = capture()
  await Effect.runPromise(publisher.publish(call))
  await Effect.runPromise(publisher.progress(call.id, { sessionID: "ses_private", status: "running" }))
  await Effect.runPromise(publisher.failUnsettledTools({ type: "aborted", message: "Tool execution interrupted" }))

  expect(published.find((event) => event.type === "session.tool.failed.2")?.data).toMatchObject({
    error: { type: "aborted", message: "Tool execution interrupted" },
    metadata: { sessionID: "ses_private", status: "running" },
  })
})

test("local failure metadata completes the progress snapshot", async () => {
  const { published, publisher } = capture()
  await Effect.runPromise(publisher.publish(call))
  await Effect.runPromise(publisher.progress(call.id, { phase: "running", provider: "old" }))
  await Effect.runPromise(
    publisher.failTool(call.id, { type: "tool.execution", message: "failed" }, { provider: "exa" }),
  )

  expect(published.find((event) => event.type === "session.tool.failed.2")?.data).toMatchObject({
    metadata: { phase: "running", provider: "exa" },
  })
})

// A client that replays the call later names the places the tool resolved, not the spelling of the call's input: the
// settled record keeps them whatever progress came after (class 8).
test("a settled call keeps the places the tool reported, whatever progress followed", async () => {
  const place = "D:\\outside\\config\\notes.md"
  const settled = [
    {
      name: "success",
      type: "session.tool.success.2",
      settle: (publisher: ReturnType<typeof capture>["publisher"]) =>
        publisher.toolExecution(call.id, call.name, {
          output: { type: "text" },
          content: [{ type: "text", text: "ok" }],
          metadata: { bytes: 1 },
        }),
    },
    {
      name: "failure",
      type: "session.tool.failed.2",
      settle: (publisher: ReturnType<typeof capture>["publisher"]) =>
        publisher.failTool(call.id, { type: "tool.execution", message: "failed" }),
    },
  ]
  for (const item of settled) {
    const { published, publisher } = capture()
    await Effect.runPromise(publisher.publish(call))
    await Effect.runPromise(publisher.progress(call.id, { places: [place] }))
    await Effect.runPromise(publisher.progress(call.id, { phase: "later" }))
    await Effect.runPromise(item.settle(publisher))

    expect([item.name, published.find((event) => event.type === item.type)?.data]).toEqual([
      item.name,
      expect.objectContaining({ metadata: expect.objectContaining({ places: [place] }) }),
    ])
  }
})

test("a scheduling hint is published live but never reaches a failure's metadata", async () => {
  const { published, publisher } = capture()
  await Effect.runPromise(publisher.publish(call))
  await Effect.runPromise(publisher.hint(call.id, { queued: true }))
  await Effect.runPromise(publisher.failTool(call.id, { type: "tool.cancelled", message: "Not run" }))

  expect(published.find((event) => event.type === SessionEvent.Tool.Progress.type)?.data).toMatchObject({
    id: call.id,
    metadata: { queued: true },
  })
  const failed = published.find((event) => event.type === "session.tool.failed.2")?.data
  expect(failed).not.toHaveProperty("metadata")
})

test("a hint for a call that has settled is dropped", async () => {
  const { published, publisher } = capture()
  await Effect.runPromise(publisher.publish(call))
  await Effect.runPromise(publisher.failTool(call.id, { type: "tool.cancelled", message: "Not run" }))
  await Effect.runPromise(publisher.hint(call.id, {}))

  expect(published.filter((event) => event.type === SessionEvent.Tool.Progress.type)).toEqual([])
})

test("failure snapshot retains canonical progress above the default byte limit", async () => {
  const { published, publisher } = capture("anthropic", { interruptProgress: true })
  await Effect.runPromise(publisher.publish(call))
  const detail = "x".repeat(60 * 1024)
  await Effect.runPromiseExit(publisher.progress(call.id, { detail }))
  await Effect.runPromise(publisher.failUnsettledTools({ type: "aborted", message: "interrupted" }))

  expect(published.find((event) => event.type === "session.tool.failed.2")?.data).toMatchObject({
    metadata: { detail },
  })
})

test("failure before progress omits partial output fields", async () => {
  const { published, publisher } = capture()
  await Effect.runPromise(publisher.publish(call))
  await Effect.runPromise(publisher.failUnsettledTools({ type: "aborted", message: "interrupted" }))

  const failed = published.find((event) => event.type === "session.tool.failed.2")?.data
  expect(failed).not.toHaveProperty("content")
  expect(failed).not.toHaveProperty("metadata")
})

test("provider metadata is flattened using the route key", async () => {
  const { published, publisher } = capture()
  await Effect.runPromise(
    publisher.publish(
      LLMEvent.reasoningStart({ id: "reasoning", providerMetadata: { anthropic: { signature: "signed" } } }),
    ),
  )

  expect(published.find((event) => event.type === "session.reasoning.started.1")?.data).toMatchObject({
    state: { signature: "signed" },
  })
})

test("reasoning state from start, empty delta, and end is merged", async () => {
  const { published, publisher } = capture()
  await Effect.runPromise(
    publisher.publish(
      LLMEvent.reasoningStart({ id: "reasoning", providerMetadata: { anthropic: { blockType: "thinking" } } }),
    ),
  )
  await Effect.runPromise(
    publisher.publish(
      LLMEvent.reasoningDelta({
        id: "reasoning",
        text: "",
        providerMetadata: { anthropic: { signature: "signed" }, gateway: { traceID: "trace" } },
      }),
    ),
  )
  await Effect.runPromise(
    publisher.publish(
      LLMEvent.reasoningEnd({ id: "reasoning", providerMetadata: { anthropic: { stopReason: "tool_use" } } }),
    ),
  )

  expect(published.find((event) => event.type === "session.reasoning.ended.1")?.data).toMatchObject({
    state: { blockType: "thinking", signature: "signed", stopReason: "tool_use" },
  })
})

for (const kind of ["text", "reasoning"] as const) {
  it.effect(`publishes the trailing ${kind} chunk while the provider is paused`, () =>
    Effect.gen(function* () {
      const { published, publisher } = capture()
      yield* publisher.publish(LLMEvent[kind === "text" ? "textStart" : "reasoningStart"]({ id: kind }))
      yield* publisher.publish(
        LLMEvent[kind === "text" ? "textDelta" : "reasoningDelta"]({ id: kind, text: "Running the comm" }),
      )
      yield* TestClock.adjust("100 millis")
      expect(
        published.filter((event) => event.type === `session.${kind}.delta`).map((event) => event.data),
      ).toMatchObject([{ delta: "Running the comm" }])

      yield* publisher.publish(LLMEvent[kind === "text" ? "textDelta" : "reasoningDelta"]({ id: kind, text: "and." }))
      yield* TestClock.adjust("100 millis")
      expect(
        published.filter((event) => event.type === `session.${kind}.delta`).map((event) => event.data),
      ).toMatchObject([{ delta: "Running the comm" }, { delta: "and." }])
      expect(published.some((event) => event.type === `session.${kind}.ended.1`)).toBe(false)
      yield* publisher.flush()
    }),
  )
}

it.effect("batches text deltas and flushes pending text before the terminal event", () =>
  Effect.gen(function* () {
    const { published, publisher } = capture()
    yield* Effect.forEach(
      [
        LLMEvent.textStart({ id: "text" }),
        LLMEvent.textDelta({ id: "text", text: "one" }),
        LLMEvent.textDelta({ id: "text", text: " two" }),
        LLMEvent.textDelta({ id: "text", text: " three" }),
      ],
      publisher.publish,
      { discard: true },
    )

    expect(published.filter((event) => event.type === "session.text.delta")).toHaveLength(0)
    yield* TestClock.adjust("99 millis")
    expect(published.filter((event) => event.type === "session.text.delta")).toHaveLength(0)
    yield* TestClock.adjust("1 millis")
    expect(published.filter((event) => event.type === "session.text.delta").map((event) => event.data)).toMatchObject([
      { delta: "one two three" },
    ])

    yield* publisher.publish(LLMEvent.textDelta({ id: "text", text: " four" }))
    yield* publisher.publish(LLMEvent.textDelta({ id: "text", text: " five" }))
    yield* publisher.publish(LLMEvent.textEnd({ id: "text" }))
    expect(published.slice(-2).map((event) => event.type)).toEqual(["session.text.delta", "session.text.ended.1"])
    expect(published.at(-2)?.data).toMatchObject({ delta: " four five" })
    const count = published.length
    yield* TestClock.adjust("1 second")
    expect(published).toHaveLength(count)
  }),
)

it.effect("publishes batched deltas before the next block starts", () =>
  Effect.gen(function* () {
    const { published, publisher } = capture()
    const types = () =>
      published
        .map((event) => event.type)
        .filter((type) => type !== "session.step.started.1" && type !== "session.step.streamed")
    yield* Effect.forEach(
      [
        LLMEvent.reasoningStart({ id: "reasoning" }),
        LLMEvent.reasoningDelta({ id: "reasoning", text: "Plan the edits." }),
        LLMEvent.textStart({ id: "text" }),
        LLMEvent.textDelta({ id: "text", text: "Now the edits:" }),
        LLMEvent.toolInputStart({ id: "call", name: "Edit" }),
      ],
      publisher.publish,
      { discard: true },
    )
    expect(types()).toEqual([
      "session.reasoning.started.1",
      "session.reasoning.delta",
      "session.text.started.1",
      "session.text.delta",
      "session.tool.input.started.1",
    ])

    // Blocks stay open: later chunks still batch, and nothing is published twice.
    yield* publisher.publish(LLMEvent.textDelta({ id: "text", text: " more" }))
    yield* TestClock.adjust("1 second")
    yield* publisher.publish(LLMEvent.textEnd({ id: "text" }))
    expect(published.filter((event) => event.type === "session.text.delta").map((event) => event.data)).toMatchObject([
      { delta: "Now the edits:" },
      { delta: " more" },
    ])
    expect(published.find((event) => event.type === "session.text.ended.1")?.data).toMatchObject({
      text: "Now the edits: more",
    })
  }),
)

it.effect("retains new chunks and orders text-end behind an in-flight timer publication", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const { published, publisher } = capture("anthropic", {
      beforeTextDelta: Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
    })
    yield* publisher.publish(LLMEvent.textStart({ id: "text" }))
    yield* publisher.publish(LLMEvent.textDelta({ id: "text", text: "comm" }))
    yield* TestClock.adjust("100 millis")
    yield* Deferred.await(entered)
    yield* publisher.publish(LLMEvent.textDelta({ id: "text", text: "and." }))
    const ending = yield* publisher
      .publish(LLMEvent.textEnd({ id: "text" }))
      .pipe(Effect.forkChild({ startImmediately: true }))
    expect(published.some((event) => event.type === "session.text.ended.1")).toBe(false)
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(ending)
    expect(published.slice(-3)).toMatchObject([
      { type: "session.text.delta", data: { delta: "comm" } },
      { type: "session.text.delta", data: { delta: "and." } },
      { type: "session.text.ended.1", data: { text: "command." } },
    ])
  }),
)

it.effect("batches reasoning deltas and flushes pending reasoning before the terminal event", () =>
  Effect.gen(function* () {
    const { published, publisher } = capture()
    yield* Effect.forEach(
      [
        LLMEvent.reasoningStart({ id: "reasoning" }),
        LLMEvent.reasoningDelta({ id: "reasoning", text: "one" }),
        LLMEvent.reasoningDelta({ id: "reasoning", text: " two" }),
        LLMEvent.reasoningDelta({ id: "reasoning", text: " three" }),
        LLMEvent.reasoningEnd({ id: "reasoning" }),
      ],
      publisher.publish,
      { discard: true },
    )

    expect(
      published.filter((event) => event.type === "session.reasoning.delta").map((event) => event.data),
    ).toMatchObject([{ delta: "one two three" }])
    expect(published.slice(-2).map((event) => event.type)).toEqual([
      "session.reasoning.delta",
      "session.reasoning.ended.1",
    ])
  }),
)

test("authoritative end values replace accumulated deltas in the durable ended events", async () => {
  const { published, publisher } = capture()
  await Effect.runPromise(
    Effect.forEach(
      [
        LLMEvent.textStart({ id: "text" }),
        LLMEvent.textDelta({ id: "text", text: "Hel" }),
        LLMEvent.textEnd({ id: "text", text: "Hello!" }),
        LLMEvent.reasoningStart({ id: "reasoning" }),
        LLMEvent.reasoningDelta({ id: "reasoning", text: "Thin" }),
        LLMEvent.reasoningEnd({ id: "reasoning", text: "Thinking done." }),
      ],
      publisher.publish,
      { discard: true },
    ),
  )

  expect(published.find((event) => event.type === "session.text.ended.1")?.data).toMatchObject({ text: "Hello!" })
  expect(published.find((event) => event.type === "session.reasoning.ended.1")?.data).toMatchObject({
    text: "Thinking done.",
  })
})

const startedData = async (
  displayName: ((name: string) => string | undefined) | undefined,
  event = LLMEvent.toolInputStart({ id: "call", name: "Read" }),
) => {
  const { published, publisher } = capture("anthropic", { displayName })
  await Effect.runPromise(publisher.publish(event))
  return published.find((item) => item.type === "session.tool.input.started.1")?.data as object
}

test("tool input started carries the declared display name, escaped, and only when declared", async () => {
  // A set-title sequence, one that erases the line, C1 CSI, and a right-to-left override.
  const hostile = "\u001b]0;x\u0007a\u001b[2Kb\u009bc\u202ed"
  const escaped = "\\x1b]0;x\\x07a\\x1b[2Kb\\x9bc\\u{202e}d"
  const cases: ReadonlyArray<readonly [string, ((name: string) => string | undefined) | undefined, unknown]> = [
    ["plain name", () => "Read file", "Read file"],
    ["hostile name", () => hostile, escaped],
    ["line breaks", () => " a\r\nb ", "a\\nb"],
    ["no lookup", undefined, undefined],
    ["lookup declares none", () => undefined, undefined],
  ]
  for (const [label, lookup, expected] of cases) {
    const data = await startedData(lookup)
    expect(data, label).toMatchObject({ name: "Read" })
    if (expected === undefined) expect("displayName" in data, label).toBe(false)
    else expect((data as { displayName?: string }).displayName, label).toBe(expected as string)
  }
})

test("a provider-hosted tool is given no display name", async () => {
  const data = await startedData(
    () => "Read file",
    LLMEvent.toolInputStart({ id: "call", name: "Read", providerExecuted: true }),
  )
  expect("displayName" in data).toBe(false)
})

test("tool input deltas are accumulated without being published", async () => {
  const { published, publisher } = capture()
  await Effect.runPromise(
    Effect.forEach(
      [
        LLMEvent.toolInputStart({ id: "call", name: "Read" }),
        LLMEvent.toolInputDelta({ id: "call", name: "Read", text: '{"path":' }),
        LLMEvent.toolInputDelta({ id: "call", name: "Read", text: '"file.txt"}' }),
        LLMEvent.toolInputEnd({ id: "call", name: "Read" }),
      ],
      publisher.publish,
      { discard: true },
    ),
  )

  expect(published.some((event) => event.type === "session.tool.input.delta")).toBe(false)
  expect(published.find((event) => event.type === "session.tool.input.ended.1")?.data).toMatchObject({
    text: '{"path":"file.txt"}',
  })
})

test("provider-executed tool metadata is flattened using the route key", async () => {
  const { published, publisher } = capture("openai")
  await Effect.runPromise(
    publisher.publish(
      LLMEvent.toolCall({
        id: "hosted",
        name: "web_search",
        input: { query: "Effect" },
        providerExecuted: true,
        providerMetadata: { openai: { itemId: "call" } },
      }),
    ),
  )
  await Effect.runPromise(
    publisher.publish(
      LLMEvent.toolResult({
        id: "hosted",
        name: "web_search",
        result: { type: "json", value: { found: true } },
        providerExecuted: true,
        providerMetadata: { openai: { itemId: "result" } },
      }),
    ),
  )

  expect(published.find((event) => event.type === "session.tool.called.1")?.data).toMatchObject({
    state: { itemId: "call" },
  })
  expect(published.find((event) => event.type === "session.tool.success.2")?.data).toMatchObject({
    resultState: { itemId: "result" },
  })
})

test("binary failure emits no success event", async () => {
  const { published, publisher } = capture()
  await Effect.runPromise(publisher.publish(call))
  await Effect.runPromise(publisher.failTool(call.id, { type: "tool.execution", message: "Cannot read binary file" }))
  expect(published.some((event) => event.type === "session.tool.success.2")).toBe(false)
  expect(published.some((event) => event.type === "session.tool.failed.2")).toBe(true)
})

test("success event data can carry provider-executed result state", () => {
  const decoded = Schema.decodeUnknownSync(SessionEvent.Tool.Success.data)({
    sessionID,
    assistantMessageID: SessionMessage.ID.create(),
    id: "call-old",
    content: [{ type: "file", uri: `data:image/png;base64,${base64}`, mime: "image/png" }],
    executed: true,
    resultState: {
      result: {
        type: "content",
        value: [{ type: "file", uri: `data:image/png;base64,${base64}`, mime: "image/png" }],
      },
    },
  })
  expect(decoded.resultState).toMatchObject({ result: { type: "content" } })
})

test("step finish records settlement without publishing step ended", async () => {
  const { published, publisher } = capture()
  await Effect.runPromise(publisher.publish(LLMEvent.stepStart({ index: 0 })))
  await Effect.runPromise(publisher.publish(LLMEvent.stepFinish({ index: 0, reason: { normalized: "stop" } })))

  expect(published.map((event) => event.type)).toEqual(["session.step.started.1"])
  expect(publisher.record().finish).toMatchObject({ finish: "stop" })
})

test("content-filter finish retains failure evidence until step closeout", async () => {
  const { published, publisher } = capture()
  await Effect.runPromise(publisher.publish(LLMEvent.stepStart({ index: 0 })))
  await Effect.runPromise(
    publisher.publish(
      LLMEvent.stepFinish({
        index: 0,
        reason: { normalized: "content-filter", raw: "refusal" },
        providerMetadata: {
          anthropic: {
            stopDetails: { type: "refusal", category: "safety", explanation: "Blocked" },
          },
        },
        usage: {
          nonCachedInputTokens: 8,
          outputTokens: 3,
          reasoningTokens: 1,
        },
      }),
    ),
  )

  expect(published.map((event) => event.type)).toEqual(["session.step.started.1"])
  const settlement = publisher.record().finish
  expect(settlement).toMatchObject({
    finish: "content-filter",
    rawFinish: "refusal",
    providerState: {
      stopDetails: { type: "refusal", category: "safety", explanation: "Blocked" },
    },
    tokens: { input: 8, output: 2, reasoning: 1 },
  })
  if (!settlement) throw new Error("Expected content-filter settlement")
  await Effect.runPromise(
    publisher.publishStepFailure({
      cost: Money.USD.make(1.25),
      tokens: settlement.tokens,
      snapshot: Snapshot.ID.make("tree-end"),
      files: [RelativePath.make("src/changed.ts")],
    }),
  )
  expect(published.map((event) => event.type)).toEqual(["session.step.started.1", "session.step.failed.1"])
  expect(published.at(-1)?.data).toMatchObject({
    error: { type: "provider.content-filter", message: "Provider blocked the response" },
    finish: "content-filter",
    rawFinish: "refusal",
    providerState: {
      stopDetails: { type: "refusal", category: "safety", explanation: "Blocked" },
    },
    cost: 1.25,
    tokens: { input: 8, output: 2, reasoning: 1 },
    snapshot: "tree-end",
    files: ["src/changed.ts"],
  })
})

test("content-filter finish preserves partial streamed text and never ends the step successfully", async () => {
  const { published, publisher } = capture()
  await Effect.runPromise(
    Effect.forEach(
      [
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.textStart({ id: "text" }),
        LLMEvent.textDelta({ id: "text", text: "Partial" }),
        LLMEvent.stepFinish({ index: 0, reason: { normalized: "content-filter" } }),
      ],
      (event) => publisher.publish(event),
      { discard: true },
    ),
  )
  await Effect.runPromise(publisher.publishStepFailure())

  expect(published.some((event) => event.type === "session.step.ended.1")).toBe(false)
  expect(published.find((event) => event.type === "session.text.ended.1")?.data).toMatchObject({ text: "Partial" })
  expect(published.find((event) => event.type === "session.step.failed.1")?.data).toMatchObject({
    error: { type: "provider.content-filter" },
  })
})

test("content-filter failure explains the refusal when the provider gives a reason", async () => {
  const { published, publisher } = capture()
  await Effect.runPromise(publisher.publish(LLMEvent.stepStart({ index: 0 })))
  await Effect.runPromise(
    publisher.publish(
      LLMEvent.stepFinish({
        index: 0,
        reason: {
          normalized: "content-filter",
          raw: "refusal",
          category: "cyber",
          explanation: "This request was declined because it could enable cyber harm.",
        },
      }),
    ),
  )
  await Effect.runPromise(publisher.publishStepFailure())

  expect(published.at(-1)?.data).toMatchObject({
    error: {
      type: "provider.content-filter",
      message: "Provider blocked the response (cyber): This request was declined because it could enable cyber harm.",
    },
  })
})

test("failing uncalled tool inputs leaves called and settled tools alone", async () => {
  const { published, publisher } = capture()
  await Effect.runPromise(
    Effect.forEach(
      [
        LLMEvent.toolInputStart({ id: "cut", name: "read" }),
        LLMEvent.toolInputDelta({ id: "cut", name: "read", text: '{"path":' }),
        LLMEvent.toolCall({ id: "whole", name: "read", input: { path: "file.txt" } }),
        LLMEvent.toolInputStart({ id: "done", name: "read" }),
      ],
      publisher.publish,
      { discard: true },
    ),
  )
  await Effect.runPromise(publisher.failTool("done", { type: "tool.execution", message: "settled" }))
  const settledBefore = published.filter((event) => event.type === "session.tool.failed.2").length

  expect(
    await Effect.runPromise(
      publisher.failUnsettledTools({ type: "tool.input-truncated", message: "cut off" }, "uncalled"),
    ),
  ).toBe(true)

  const failed = published.filter((event) => event.type === "session.tool.failed.2")
  expect(settledBefore).toBe(1)
  expect(failed).toHaveLength(2)
  expect(failed[1]?.data).toMatchObject({ id: "cut", error: { type: "tool.input-truncated" } })
})

// FU-M2-104 (class 7, class 8). A native route streams the argument text and the shared tool-stream helper closes the
// call, so these events are what a provider's stream becomes, not a hand-written input error. After a clean finish,
// argument text that is not valid JSON must reach the runner as `tool.input-json`: never as a call whose arguments were
// rebuilt from it, which the tool would act on and ask about. The harness tool records each call it is handed, the
// point where a tool asks for itself and acts.
const streamedCall = (id: string, raw: string) =>
  Effect.gen(function* () {
    const opened = ToolStream.appendOrStart(
      "test",
      ToolStream.empty<number>(),
      0,
      { id, name: "echo", text: raw },
      "no tool",
    )
    if (ToolStream.isError(opened)) return yield* opened
    const closed = yield* ToolStream.finish("test", opened.tools, 0)
    return [...opened.events, ...(closed.events ?? [])]
  })

scenario("a malformed native tool call is recorded as tool.input-json and never executed or asked", function* (s) {
  yield* s.llm.push(TestLLM.toolCalls(...(yield* streamedCall("call-malformed", '{"text":"par'))), TestLLM.stop())

  yield* s.runPrompt("Write it")

  expect(s.executions).toEqual([])
  expect(s.authorizations).toHaveLength(0)
  expect(
    (yield* s.context).find(
      (message) => message.type === "assistant" && message.content.some((item) => item.type === "tool"),
    ),
  ).toMatchObject({
    content: [Expected.failedTool({ id: "call-malformed", executed: false }, { error: { type: "tool.input-json" } })],
  })
})

// The control: the same stream with whole arguments is handed to the tool, which asks and acts.
scenario("a whole native tool call from the same stream is executed and asked", function* (s) {
  yield* s.llm.push(TestLLM.toolCalls(...(yield* streamedCall("call-whole", '{"text":"all"}'))), TestLLM.stop())

  yield* s.runPrompt("Write it")

  expect(s.executions).toEqual(["all"])
  expect(s.authorizations).toHaveLength(1)
})
