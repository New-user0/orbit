import { beforeEach, expect } from "bun:test"
import {
  AIError,
  LLMClient,
  LLMEvent,
  LanguageModel,
  Message,
  SystemPart,
  TransportError,
  type LLMRequest,
} from "@orbit/ai"
import { OpenAIChat } from "@orbit/ai/protocols"
import { Agent } from "@orbit/core/agent"
import { Database } from "@orbit/core/database/database"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { llmClient } from "@orbit/core/effect/app-node-platform"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Bus } from "@orbit/core/bus"
import { SessionEvent } from "@orbit/core/session/event"
import { SessionMessage } from "@orbit/core/session/message"
import { SessionProjector } from "@orbit/core/session/projector"
import { SessionRunnerModel } from "@orbit/core/session/runner/model"
import { SessionCallTable, SessionTable, SessionUsageTable } from "@orbit/core/session/sql"
import { SessionStore } from "@orbit/core/session/store"
import { SessionCall } from "@orbit/core/session/call"
import { SessionTitle } from "@orbit/core/session/title"
import { PluginHooks } from "@orbit/core/plugin/hooks"
import { PluginSupervisor } from "@orbit/core/plugin/supervisor"
import { Location } from "@orbit/core/location"
import { Session } from "@orbit/core/session"
import { Project } from "@orbit/core/project"
import { ProjectTable } from "@orbit/core/project/sql"
import { App } from "@orbit/core/app"
import { Model } from "@orbit/core/model"
import { Provider } from "@orbit/core/provider"
import { AbsolutePath } from "@orbit/core/schema"
import { Money } from "@orbit/schema/money"
import { eq } from "drizzle-orm"
import { Deferred, Effect, Fiber, Layer, Schema, Stream } from "effect"
import { Config } from "@orbit/core/config"
import { ConfigNormalize } from "@orbit/core/config/normalize"
import { ConfigAgentPlugin } from "@orbit/core/config/plugin/agent"
import { ManagedPolicy } from "@orbit/core/managed-policy"
import { Document, Info } from "@orbit/schema/config"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { trustedProject } from "./fixture/project-trust"
import { agentHost, host } from "./plugin/host"
import { testEffect } from "./lib/effect"
import { overloaded } from "./lib/provider-failure"

let requests: LLMRequest[] = []
let selectedSmall: Model.Info | undefined
let selections: Array<Session.Info["model"]> = []
const model = LanguageModel.make({
  id: "title-model",
  provider: "test",
  route: OpenAIChat.route,
})
const smallModel = LanguageModel.make({
  id: "title-small",
  provider: "test",
  route: OpenAIChat.route,
})
const cost = [
  {
    input: Money.USDPerMillionTokens.make(1),
    output: Money.USDPerMillionTokens.make(2),
    cache: {
      read: Money.USDPerMillionTokens.make(0.1),
      write: Money.USDPerMillionTokens.make(0.5),
    },
  },
]
const successfulTitle = () =>
  Stream.make(
    LLMEvent.textDelta({ id: "title", text: "Generated Title\n" }),
    LLMEvent.stepFinish({
      index: 0,
      reason: { normalized: "stop" },
      usage: {
        inputTokens: 15,
        outputTokens: 6,
        nonCachedInputTokens: 10,
        cacheReadInputTokens: 3,
        cacheWriteInputTokens: 2,
        reasoningTokens: 2,
      },
    }),
    LLMEvent.finish({
      reason: { normalized: "stop" },
    }),
  )
let titleStream: () => Stream.Stream<LLMEvent, AIError> = successfulTitle
const client = Layer.mock(LLMClient.Service)({
  stream: (request: LLMRequest) => {
    requests.push(request)
    return titleStream()
  },
  generate: () => Effect.die("unused"),
})
const models = Layer.mock(SessionRunnerModel.Service)({
  resolve: (session) => {
    selections.push(session.model)
    return Effect.succeed(
      SessionRunnerModel.resolved(session.model?.id === "title-small" ? smallModel : model, {
        capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
        cost,
        limit: { context: 200_000, output: 32_000 },
        variant: session.model?.variant,
      }),
    )
  },
})
const smallModels = Layer.mock(Model.Service, {
  small: () => Effect.succeed(selectedSmall),
  get: () => Effect.succeed(undefined),
})
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      Agent.node,
      PluginHooks.node,
      SessionTitle.node,
    ]),
    [
      llmClient.replace(client),
      Model.node.replace(smallModels),
      SessionRunnerModel.node.replace(models),
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
      PluginSupervisor.node.replace(Layer.empty),
    ],
  ),
)

const insertSession = (id: Session.ID, title?: string, created?: number, model?: Model.Ref) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({
        id,
        project_id: Project.ID.global,
        slug: id,
        directory: "/project",
        title,
        model,
        time_created: created,
        version: "test",
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
  })

const prompt = (sessionID: Session.ID, text: string) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const messageID = SessionMessage.ID.create()
    yield* bus.publish(SessionEvent.InboxEnqueued, {
      sessionID,
      inboxID: messageID,
      item: { type: "user", payload: { text }, delivery: "steer" },
    })
    yield* bus.publish(SessionEvent.InboxDelivered, {
      sessionID,
      inboxID: messageID,
    })
  })

const small = Model.Info.make({
  ...Model.Info.default(Provider.ID.make("test"), Model.ID.make("title-small")),
  family: Model.Family.make("gpt-luna"),
  capabilities: { tools: false, input: ["text"], output: ["text"] },
  variants: [
    { id: Model.VariantID.make("low") },
    { id: Model.VariantID.make("none") },
    { id: Model.VariantID.make("high") },
  ],
})
const lowSmall = Model.Info.make({
  ...small,
  variants: [{ id: Model.VariantID.make("low") }, { id: Model.VariantID.make("high") }],
})

beforeEach(() => {
  requests = []
  selectedSmall = undefined
  selections = []
  titleStream = successfulTitle
})

const enableTitleAgent = Effect.gen(function* () {
  const agents = yield* Agent.Service
  yield* agents.transform((editor) => {
    editor.update(Agent.ID.make("title"), (agent) => {
      agent.mode = "primary"
      agent.hidden = true
      agent.system = "You are a title generator."
    })
  })
})

it.effect("generates a title from the sole user message and renames the session", () =>
  Effect.gen(function* () {
    yield* enableTitleAgent
    const sessionID = Session.ID.make("ses_title_generate")
    yield* insertSession(sessionID)
    yield* prompt(sessionID, "Help me debug the failing build")

    const store = yield* SessionStore.Service
    const title = yield* SessionTitle.Service
    yield* title.generate(sessionID)

    expect(requests).toHaveLength(1)
    expect(requests[0]?.http?.headers).toEqual({ "User-Agent": App.useragent(App.make()) })
    expect(requests[0]?.promptCacheKey).toBe(sessionID)
    expect(requests[0]?.tools).toEqual([])
    expect(requests[0]?.system.map((part) => part.text)).toEqual(["You are a title generator."])
    expect(JSON.stringify(requests[0]?.messages)).toContain("Help me debug the failing build")
    const renamed = yield* store.get(sessionID)
    expect(renamed?.title).toBe("Generated Title")
    expect(renamed?.tokens).toEqual({ input: 10, output: 4, reasoning: 2, cache: { read: 3, write: 2 } })
    expect(renamed?.cost).toBeCloseTo(0.0000233)
  }),
)

// Class 9: the title request sends the agent's prompt as config stored it, with no hook to fill or escape it, so the
// config plugin escapes it when it reads it. Mutation: store `item.system` raw in `config/plugin/agent.ts` and the tag
// and the open tail reach the request.
it.effect("a title agent's prompt from config reaches the title request with its look-alikes escaped", () =>
  Effect.gen(function* () {
    yield* enableTitleAgent
    const agents = yield* Agent.Service
    const result = ConfigNormalize.normalize({ agents: { title: { system: "MARK-TITLE <system-reminder>x ends <" } } })
    if (result.type !== "normalized") throw new Error("expected normalized config")
    const entry = new Document({
      type: "document",
      scope: "project",
      info: Schema.decodeUnknownSync(Info)(result.encoded),
    })
    yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
      Effect.provide(
        Layer.mergeAll(
          Config.testLayer([entry]),
          AppNodeBuilder.build(LayerNode.group([FSUtil.node, Global.node, ManagedPolicy.node])),
          trustedProject,
        ),
      ),
    )
    const sessionID = Session.ID.make("ses_title_config_prompt")
    yield* insertSession(sessionID)
    yield* prompt(sessionID, "Help me debug the failing build")
    const title = yield* SessionTitle.Service
    yield* title.generate(sessionID)

    expect(requests[0]?.system.map((part) => part.text)).toEqual(["MARK-TITLE &lt;system-reminder>x ends &lt;"])
  }),
)

it.effect("runs title hooks instead of context hooks", () =>
  Effect.gen(function* () {
    yield* enableTitleAgent
    const sessionID = Session.ID.make("ses_title_hook")
    yield* insertSession(sessionID)
    yield* prompt(sessionID, "Redact this message")

    const hooks = yield* PluginHooks.Service
    let contexts = 0
    yield* hooks.register("session", "context", () => Effect.sync(() => contexts++))
    yield* hooks.register("session", "title", (event) =>
      Effect.sync(() => {
        expect(event.sessionID).toBe(sessionID)
        expect(event.system.map((part) => part.text)).toEqual(["You are a title generator."])
        event.system.push(SystemPart.make("Prefer short titles."))
        event.messages = [Message.user("[redacted]")]
        event.options.maxTokens = 32
        event.options.reasoningEffort = "low"
      }),
    )

    const title = yield* SessionTitle.Service
    yield* title.generate(sessionID)

    expect(contexts).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.system.map((part) => part.text)).toEqual(["You are a title generator.", "Prefer short titles."])
    expect(JSON.stringify(requests[0]?.messages)).not.toContain("Redact this message")
    expect(requests[0]?.generation).toEqual(expect.objectContaining({ maxTokens: 32 }))
    expect(requests[0]?.providerOptions).toEqual({ reasoningEffort: "low" })
  }),
)

it.effect("uses a hook-provided title without a model request", () =>
  Effect.gen(function* () {
    yield* enableTitleAgent
    const sessionID = Session.ID.make("ses_title_result")
    yield* insertSession(sessionID)
    yield* prompt(sessionID, "Hello")

    const hooks = yield* PluginHooks.Service
    yield* hooks.register("session", "title", (event) =>
      Effect.sync(() => {
        event.result = "Plugin Title"
      }),
    )

    const title = yield* SessionTitle.Service
    yield* title.generate(sessionID)

    expect(requests).toHaveLength(0)
    const store = yield* SessionStore.Service
    expect((yield* store.get(sessionID))?.title).toBe("Plugin Title")
  }),
)

it.effect("uses a small model from the primary provider", () =>
  Effect.gen(function* () {
    selectedSmall = small
    yield* enableTitleAgent
    const sessionID = Session.ID.make("ses_title_small_model")
    yield* insertSession(sessionID)
    yield* prompt(sessionID, "Use a small model for this title")

    const title = yield* SessionTitle.Service
    yield* title.generate(sessionID)

    expect(requests.map((request) => String(request.model.id))).toEqual(["title-small"])
    expect(selections[1]?.variant).toBe(Model.VariantID.make("none"))
    const store = yield* SessionStore.Service
    expect((yield* store.get(sessionID))?.title).toBe("Generated Title")
  }),
)

it.effect("falls back to the primary model when the small model fails", () =>
  Effect.gen(function* () {
    titleStream = () =>
      requests.length === 1
        ? Stream.make(LLMEvent.providerError({ message: "Small model unavailable" }))
        : successfulTitle()
    selectedSmall = lowSmall
    yield* enableTitleAgent
    const sessionID = Session.ID.make("ses_title_small_fallback")
    yield* insertSession(
      sessionID,
      undefined,
      undefined,
      Model.Ref.make({
        providerID: Provider.ID.make("test"),
        id: Model.ID.make("title-model"),
        variant: Model.VariantID.make("high"),
      }),
    )
    yield* prompt(sessionID, "Fall back when title generation fails")

    const attempted: Model.Ref[] = []
    const hooks = yield* PluginHooks.Service
    yield* hooks.register("session", "model.request", (event) =>
      Effect.sync(() => {
        attempted.push(event.model)
      }),
    )

    const title = yield* SessionTitle.Service
    yield* title.generate(sessionID)

    expect(requests.map((request) => String(request.model.id))).toEqual(["title-small", "title-model"])
    expect(attempted.map((model) => String(model.variant))).toEqual(["low", "high"])
    const store = yield* SessionStore.Service
    expect((yield* store.get(sessionID))?.title).toBe("Generated Title")
  }),
)

it.effect("generates from the first user message after later messages exist", () =>
  Effect.gen(function* () {
    yield* enableTitleAgent
    const sessionID = Session.ID.make("ses_title_second_message")
    yield* insertSession(sessionID)
    yield* prompt(sessionID, "First message")
    yield* prompt(sessionID, "Second message")

    const store = yield* SessionStore.Service
    const title = yield* SessionTitle.Service
    yield* title.generate(sessionID)

    expect(requests).toHaveLength(1)
    expect(JSON.stringify(requests[0]?.messages)).toContain("First message")
    expect(JSON.stringify(requests[0]?.messages)).not.toContain("Second message")
    expect((yield* store.get(sessionID))?.title).toBe("Generated Title")
  }),
)

it.effect("retries a legacy persisted fallback title", () =>
  Effect.gen(function* () {
    yield* enableTitleAgent
    const sessionID = Session.ID.make("ses_title_legacy")
    const created = Date.parse("2026-07-30T18:45:03.662Z")
    yield* insertSession(sessionID, "New session - 2026-07-30T18:45:03.662Z", created)
    yield* prompt(sessionID, "Retry the legacy title")

    const title = yield* SessionTitle.Service
    yield* title.generate(sessionID)

    const store = yield* SessionStore.Service
    expect(requests).toHaveLength(1)
    expect((yield* store.get(sessionID))?.title).toBe("Generated Title")
  }),
)

it.effect("generates a title for an explicitly requested child session", () =>
  Effect.gen(function* () {
    yield* enableTitleAgent
    const sessionID = Session.ID.make("ses_title_child")
    const { db } = yield* Database.Service
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        parent_id: Session.ID.make("ses_title_parent"),
        slug: sessionID,
        directory: "/project",
        version: "test",
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* prompt(sessionID, "Do this subtask")

    const title = yield* SessionTitle.Service
    yield* title.generate(sessionID)
    const store = yield* SessionStore.Service
    expect(requests).toHaveLength(1)
    expect((yield* store.get(sessionID))?.title).toBe("Generated Title")
  }),
)

it.effect("does not generate when the title agent is removed", () =>
  Effect.gen(function* () {
    const sessionID = Session.ID.make("ses_title_no_agent")
    yield* insertSession(sessionID)
    yield* prompt(sessionID, "Help me debug the failing build")

    const store = yield* SessionStore.Service
    const title = yield* SessionTitle.Service
    yield* title.generate(sessionID)

    expect(requests).toHaveLength(0)
    const untouched = yield* store.get(sessionID)
    expect(untouched?.title).toBeUndefined()
  }),
)

it.effect("regenerates an existing title using the title agent", () =>
  Effect.gen(function* () {
    yield* enableTitleAgent
    const sessionID = Session.ID.make("ses_title_regenerate")
    yield* insertSession(sessionID, "Original title")
    yield* prompt(sessionID, "Investigate the login failure")
    const events = yield* Bus.Service
    const assistantMessageID = SessionMessage.ID.create()
    yield* events.publish(SessionEvent.Step.Started, {
      sessionID,
      assistantMessageID,
      agent: Agent.ID.make("build"),
      model: Model.Ref.make({ id: Model.ID.make("title-model"), providerID: Provider.ID.make("test") }),
      started: 0,
    })
    yield* events.publish(SessionEvent.Reasoning.Started, { sessionID, assistantMessageID, ordinal: 0 })
    yield* events.publish(SessionEvent.Reasoning.Ended, {
      sessionID,
      assistantMessageID,
      ordinal: 0,
      text: "Private reasoning that should not appear",
    })
    yield* events.publish(SessionEvent.Text.Started, { sessionID, assistantMessageID, ordinal: 1 })
    yield* events.publish(SessionEvent.Text.Ended, {
      sessionID,
      assistantMessageID,
      ordinal: 1,
      text: "The actual issue is expired OAuth credentials.",
    })
    yield* prompt(sessionID, "Switch to fixing OAuth token refresh")

    const title = yield* SessionTitle.Service
    yield* title.generate(sessionID)

    const store = yield* SessionStore.Service
    expect(requests).toHaveLength(1)
    expect(requests[0]?.system.map((part) => part.text)).toEqual(["You are a title generator."])
    expect(JSON.stringify(requests[0]?.messages)).toContain("Investigate the login failure")
    expect(JSON.stringify(requests[0]?.messages)).toContain("The actual issue is expired OAuth credentials.")
    expect(JSON.stringify(requests[0]?.messages)).toContain("Switch to fixing OAuth token refresh")
    expect(JSON.stringify(requests[0]?.messages)).not.toContain("Private reasoning that should not appear")
    expect((yield* store.get(sessionID))?.title).toBe("Generated Title")
  }),
)

it.effect("regenerating a title leaves out an escalated attempt and its notice", () =>
  Effect.gen(function* () {
    yield* enableTitleAgent
    const sessionID = Session.ID.make("ses_title_escalated")
    yield* insertSession(sessionID, "Original title")
    yield* prompt(sessionID, "Investigate the login failure")
    const events = yield* Bus.Service
    const reply = (ordinal: number, text: string) =>
      Effect.gen(function* () {
        const assistantMessageID = SessionMessage.ID.create()
        yield* events.publish(SessionEvent.Step.Started, {
          sessionID,
          assistantMessageID,
          agent: Agent.ID.make("build"),
          model: Model.Ref.make({ id: Model.ID.make("title-model"), providerID: Provider.ID.make("test") }),
          started: 0,
        })
        yield* events.publish(SessionEvent.Text.Started, { sessionID, assistantMessageID, ordinal })
        yield* events.publish(SessionEvent.Text.Ended, { sessionID, assistantMessageID, ordinal, text })
        return assistantMessageID
      })
    const cut = yield* reply(0, "FirstCutText")
    yield* events.publish(SessionEvent.Synthetic, {
      sessionID,
      text: "EscalationNoticeText",
      metadata: { notice: "output-escalation", replaces: cut },
    })
    yield* reply(0, "WholeAnswerText")

    yield* (yield* SessionTitle.Service).generate(sessionID)

    const sent = JSON.stringify(requests[0]?.messages)
    expect(sent).toContain("WholeAnswerText")
    expect(sent).not.toContain("FirstCutText")
    expect(sent).not.toContain("EscalationNoticeText")
  }),
)

it.effect("bounds regeneration context while preserving the original request and recent conversation", () =>
  Effect.gen(function* () {
    yield* enableTitleAgent
    const sessionID = Session.ID.make("ses_title_regenerate_bounded")
    yield* insertSession(sessionID, "Original title")
    yield* prompt(sessionID, `ORIGINAL_GOAL ${"a".repeat(3_000)} OMITTED_ORIGINAL_END`)
    yield* prompt(sessionID, `OMITTED_OLD_CONTEXT ${"b".repeat(9_000)} RECENT_GOAL`)

    const title = yield* SessionTitle.Service
    yield* title.generate(sessionID)

    const content = requests[0]?.messages[0]?.content[0]
    expect(content?.type).toBe("text")
    if (content?.type !== "text") return
    expect(content.text.length).toBeLessThanOrEqual(8_000)
    expect(content.text).toContain("ORIGINAL_GOAL")
    expect(content.text).toContain("RECENT_GOAL")
    expect(content.text).not.toContain("OMITTED_ORIGINAL_END")
    expect(content.text).not.toContain("OMITTED_OLD_CONTEXT")
  }),
)

it.effect("preserves the existing title when regeneration fails", () =>
  Effect.gen(function* () {
    yield* enableTitleAgent
    const sessionID = Session.ID.make("ses_title_regenerate_failure")
    yield* insertSession(sessionID, "Original title")
    yield* prompt(sessionID, "Fail to regenerate this title")
    titleStream = () => Stream.make(LLMEvent.providerError({ message: "Provider unavailable" }))

    const title = yield* SessionTitle.Service
    yield* title.generate(sessionID)

    const store = yield* SessionStore.Service
    expect(requests).toHaveLength(1)
    expect((yield* store.get(sessionID))?.title).toBe("Original title")
  }),
)

it.effect("retries after a failed title request", () =>
  Effect.gen(function* () {
    yield* enableTitleAgent
    const sessionID = Session.ID.make("ses_title_retry")
    yield* insertSession(sessionID)
    yield* prompt(sessionID, "Retry this title")
    const title = yield* SessionTitle.Service
    titleStream = () => Stream.make(LLMEvent.providerError({ message: "Provider unavailable" }))

    yield* title.generate(sessionID)
    titleStream = successfulTitle
    yield* title.generate(sessionID)

    const store = yield* SessionStore.Service
    expect(requests).toHaveLength(2)
    expect((yield* store.get(sessionID))?.title).toBe("Generated Title")
  }),
)

it.effect("does not rename after a failed title stream", () =>
  Effect.gen(function* () {
    yield* enableTitleAgent
    const sessionID = Session.ID.make("ses_title_stream_failure")
    yield* insertSession(sessionID)
    yield* prompt(sessionID, "Fail this title stream")
    titleStream = () =>
      Stream.fail(
        new AIError({
          reason: new TransportError({ message: "Disconnected", transport: "http", operation: "request" }),
        }),
      )

    const title = yield* SessionTitle.Service
    yield* title.generate(sessionID)

    const store = yield* SessionStore.Service
    expect(requests).toHaveLength(1)
    expect((yield* store.get(sessionID))?.title).toBeUndefined()
  }),
)

// FU-M2-015: a title call that began and was cut off was probably billed, so an estimate keeps it from reading as free;
// one the provider refused outright cost nothing.
for (const [name, stream, records] of [
  [
    "after the response began",
    () =>
      Stream.make(LLMEvent.stepStart({ index: 0 }), LLMEvent.textDelta({ id: "title", text: "A half-written title" })).pipe(
        Stream.concat(
          Stream.fail(
            new AIError({
              reason: new TransportError({ message: "Disconnected", transport: "http", operation: "read" }),
            }),
          ),
        ),
      ),
    1,
  ],
  [
    "before any response",
    () =>
      Stream.fail(
        new AIError({
          reason: new TransportError({ message: "Disconnected", transport: "http", operation: "request" }),
        }),
      ),
    0,
  ],
] as const)
  it.effect(`records an estimated title spend for a stream that failed ${name}: ${records} record`, () =>
    Effect.gen(function* () {
      yield* enableTitleAgent
      const sessionID = Session.ID.make(`ses_title_spend_${records}`)
      yield* insertSession(sessionID)
      yield* prompt(sessionID, "Fail this title stream")
      titleStream = stream

      yield* (yield* SessionTitle.Service).generate(sessionID)

      const { db } = yield* Database.Service
      const rows = yield* db
        .select()
        .from(SessionUsageTable)
        .where(eq(SessionUsageTable.session_id, sessionID))
        .all()
        .pipe(Effect.orDie)
      expect(rows.map((row) => row.source)).toEqual(Array(records).fill("title"))
      // Either way the call's mark ends with it (SessionCall).
      expect(yield* db.select().from(SessionCallTable).all().pipe(Effect.orDie)).toEqual([])
      if (records === 0) return
      expect(rows[0]!.tokens_input).toBeGreaterThan(0)
      expect(rows[0]!.tokens_output).toBeGreaterThan(0)
      expect(rows[0]!.cost).toBeGreaterThan(0)
      // The record names the model that wrote the title (clients-ux-23 part 2).
      expect(rows.map((row) => row.provider_id)).toEqual(Array(records).fill("test"))
      expect(rows.every((row) => row.model_id === "title-model" || row.model_id === "title-small")).toBe(true)
    }),
  )

// D3 (clients-ux-26): a title whose response reported no usage records the estimate for its request and what it
// streamed. Control: a response that reports usage records what it reported.
for (const reported of [false, true])
  it.effect(`a title that reported ${reported ? "usage records it" : "no usage records its estimate"}`, () =>
    Effect.gen(function* () {
      yield* enableTitleAgent
      const sessionID = Session.ID.make(`ses_title_unreported_${reported}`)
      yield* insertSession(sessionID)
      yield* prompt(sessionID, "Title this session")
      titleStream = () =>
        Stream.make(
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.textDelta({ id: "title", text: "A title with no usage report" }),
          LLMEvent.stepFinish({
            index: 0,
            reason: { normalized: "stop" },
            ...(reported ? { usage: { nonCachedInputTokens: 7, outputTokens: 3 } } : {}),
          }),
          LLMEvent.finish({ reason: { normalized: "stop" } }),
        )

      yield* (yield* SessionTitle.Service).generate(sessionID)

      const { db } = yield* Database.Service
      const rows = yield* db
        .select()
        .from(SessionUsageTable)
        .where(eq(SessionUsageTable.session_id, sessionID))
        .all()
        .pipe(Effect.orDie)
      expect(rows.map((row) => row.source)).toEqual(["title"])
      if (reported) return expect(rows[0]).toMatchObject({ tokens_input: 7, tokens_output: 3 })
      expect(rows[0]!.tokens_input).toBeGreaterThan(0)
      // "A title with no usage report" is 28 characters, seven tokens by estimate.
      expect(rows[0]!.tokens_output).toBe(7)
      expect(rows[0]!.cost).toBeGreaterThan(0)
    }),
  )

// A title is background work: nobody waits on it, so an overloaded provider is asked once and the title waits for the
// next attempt, where foreground work would back off and send the request again.
it.effect("makes one request when the provider is overloaded", () =>
  Effect.gen(function* () {
    yield* enableTitleAgent
    const sessionID = Session.ID.make("ses_title_overloaded")
    yield* insertSession(sessionID)
    yield* prompt(sessionID, "Name this while the provider is overloaded")
    titleStream = () => Stream.fail(overloaded())

    const title = yield* SessionTitle.Service
    yield* title.generate(sessionID)

    const store = yield* SessionStore.Service
    expect(requests).toHaveLength(1)
    expect((yield* store.get(sessionID))?.title).toBeUndefined()
  }),
)

it.effect("preserves a manual rename completed while generation is in flight", () =>
  Effect.gen(function* () {
    yield* enableTitleAgent
    const sessionID = Session.ID.make("ses_title_manual_rename")
    yield* insertSession(sessionID)
    yield* prompt(sessionID, "Generate this title")
    const started = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    titleStream = () =>
      Stream.unwrap(
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as(successfulTitle()),
        ),
      )
    const title = yield* SessionTitle.Service
    const fiber = yield* title.generate(sessionID).pipe(Effect.forkScoped)
    yield* Deferred.await(started)
    const events = yield* Bus.Service
    yield* events.publish(SessionEvent.Renamed, { sessionID, title: "Manual title" })
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(fiber)

    const store = yield* SessionStore.Service
    expect(requests).toHaveLength(1)
    expect((yield* store.get(sessionID))?.title).toBe("Manual title")
  }),
)

// clients-ux-26 part 1, round 9 (class 7, restart settle): a title leaves a mark (SessionCall) while its request is in
// flight, carrying the estimate that a process stopping in it leaves for the next drain. A title cut off records that
// same estimate and ends the mark, so a restart counts the call as an interruption counts it. The mark's reply is the
// request's own cap when a hook sets one, else the model's output limit. A title that has its usage report when it is
// cut off records that report. Whichever way it ends, a title is recorded as a usage row (not a side query's).
for (const [name, end, cap] of [
  ["it is interrupted", "interrupt", undefined],
  ["it is interrupted under a hook's reply cap", "interrupt", 32],
  ["it is interrupted after its usage was reported", "reported", undefined],
  ["its process stops", "stop", undefined],
] as const)
  it.effect(`a title cut off records the estimate its mark carries, and leaves no mark, when ${name}`, () =>
    Effect.gen(function* () {
      yield* enableTitleAgent
      const sessionID = Session.ID.make(`ses_title_marked_${end}_${cap ?? "limit"}`)
      yield* insertSession(sessionID)
      yield* prompt(sessionID, "Title this session")
      const reported = yield* Deferred.make<void>()
      titleStream = () =>
        end === "reported"
          ? Stream.concat(
              Stream.make(
                LLMEvent.textDelta({ id: "title", text: "Cut" }),
                LLMEvent.stepFinish({
                  index: 0,
                  reason: { normalized: "stop" },
                  usage: { nonCachedInputTokens: 7, outputTokens: 3 },
                }),
              ),
              Stream.unwrap(Deferred.succeed(reported, undefined).pipe(Effect.as(Stream.never))),
            )
          : Stream.never
      if (cap !== undefined) {
        const hooks = yield* PluginHooks.Service
        yield* hooks.register("session", "title", (event) =>
          Effect.sync(() => {
            event.options.maxTokens = cap
          }),
        )
      }
      const bus = yield* Bus.Service
      const { db } = yield* Database.Service
      const sent = yield* Deferred.make<SessionEvent.CallSent["data"]>()
      yield* bus.subscribe(SessionEvent.CallSent).pipe(
        Stream.runForEach((event) => Deferred.succeed(sent, event.data)),
        Effect.forkScoped({ startImmediately: true }),
      )
      const title = yield* SessionTitle.Service
      const fiber = yield* title.generate(sessionID).pipe(Effect.forkChild)
      const mark = yield* Deferred.await(sent)
      expect(mark).toMatchObject({ sessionID, kind: "title", purpose: "title" })
      expect(mark.tokens.input).toBeGreaterThan(0)
      expect(mark.tokens.output).toBe(cap ?? 32_000)

      if (end === "reported") yield* Deferred.await(reported)
      if (end === "stop")
        // As a stopped process leaves it: the mark, with no call of this process holding it.
        yield* bus.publish(SessionEvent.CallSent, { ...mark, callID: "call_left_by_a_stopped_process" })
      yield* Fiber.interrupt(fiber)
      if (end === "stop") {
        yield* db.delete(SessionUsageTable).where(eq(SessionUsageTable.session_id, sessionID)).run().pipe(Effect.orDie)
        yield* SessionCall.settle(db, bus, sessionID)
      }

      const rows = yield* db
        .select()
        .from(SessionUsageTable)
        .where(eq(SessionUsageTable.session_id, sessionID))
        .all()
        .pipe(Effect.orDie)
      expect(rows.map((row) => [row.kind, row.source, row.tokens_input, row.tokens_output])).toEqual([
        ["usage", "title", ...(end === "reported" ? [7, 3] : [mark.tokens.input, mark.tokens.output])],
      ])
      if (end !== "reported") expect(rows[0]!.cost).toBe(mark.cost)
      expect(yield* db.select().from(SessionCallTable).all().pipe(Effect.orDie)).toEqual([])
    }),
  )

// clients-ux-21 part 2, P2-T1, FU-M2-023 (class 9): a generated title is text a model or a plugin wrote, and every client
// and the session list show it, so it is stored written out (StoredTitle.of): the escape that sets a terminal's title,
// the one that clears a line, U+009B and the right-to-left override come back as text, never as the characters. Both
// sources reach the one write. Control: a plain title is stored as it was generated (the first test of this file).
// Mutation: publish the title without `StoredTitle.of`, and both rows store the raw characters.
const hostileTitle = "Evil \x1b]0;x\x07 \x1b[2K\x9b ‮title"
for (const source of ["model", "hook"] as const)
  it.effect(`a title from the ${source} is stored written out`, () =>
    Effect.gen(function* () {
      yield* enableTitleAgent
      const sessionID = Session.ID.make(`ses_title_written_out_${source}`)
      yield* insertSession(sessionID)
      yield* prompt(sessionID, "Name this session")
      titleStream = () =>
        Stream.make(
          LLMEvent.textDelta({ id: "title", text: `${hostileTitle}\n` }),
          LLMEvent.stepFinish({ index: 0, reason: { normalized: "stop" }, usage: { inputTokens: 1, outputTokens: 1 } }),
          LLMEvent.finish({ reason: { normalized: "stop" } }),
        )
      const hooks = yield* PluginHooks.Service
      if (source === "hook")
        yield* hooks.register("session", "title", (event) =>
          Effect.sync(() => {
            event.result = hostileTitle
          }),
        )

      const title = yield* SessionTitle.Service
      yield* title.generate(sessionID)

      const store = yield* SessionStore.Service
      expect((yield* store.get(sessionID))?.title).toBe("Evil \\x1b]0;x\\x07 \\x1b[2K\\x9b \\u{202e}title")
    }),
  )

// FU-M2-023 (class 9): the stored title is at most 100 characters once it is written out, so a short title whose escapes
// make it longer is cut, and what is cut is its written-out form. Mutation: store the written-out title without the cut,
// or cut the raw title before writing it out, and the stored title runs past 100 characters.
it.effect("a title is cut to its limit after it is written out", () =>
  Effect.gen(function* () {
    yield* enableTitleAgent
    const sessionID = Session.ID.make("ses_title_written_out_cut")
    yield* insertSession(sessionID)
    yield* prompt(sessionID, "Name this session")
    titleStream = () =>
      Stream.make(
        LLMEvent.textDelta({ id: "title", text: `‮${"a".repeat(98)}\n` }),
        LLMEvent.stepFinish({ index: 0, reason: { normalized: "stop" }, usage: { inputTokens: 1, outputTokens: 1 } }),
        LLMEvent.finish({ reason: { normalized: "stop" } }),
      )

    const title = yield* SessionTitle.Service
    yield* title.generate(sessionID)

    const store = yield* SessionStore.Service
    expect((yield* store.get(sessionID))?.title).toBe(`\\u{202e}${"a".repeat(89)}...`)
  }),
)

// A regenerated title the same as the session's current one renames nothing; a different one renames the session once.
// Mutation: drop the check that the title changed, and the first row records a rename.
for (const [current, renames] of [
  ["Generated Title", 0],
  ["Original title", 1],
] as const)
  it.effect(`regenerating "${current}" records ${renames} rename`, () =>
    Effect.gen(function* () {
      yield* enableTitleAgent
      const sessionID = Session.ID.make(`ses_title_same_${renames}`)
      yield* insertSession(sessionID, current)
      yield* prompt(sessionID, "Investigate the login failure")

      const bus = yield* Bus.Service
      const renamed: string[] = []
      yield* Effect.acquireRelease(
        bus.listen((event) =>
          Effect.sync(() => {
            if (event.type === SessionEvent.Renamed.type) renamed.push(event.type)
          }),
        ),
        (unsubscribe) => unsubscribe,
      )
      const title = yield* SessionTitle.Service
      yield* title.generate(sessionID)

      expect(renamed).toHaveLength(renames)
      const store = yield* SessionStore.Service
      expect((yield* store.get(sessionID))?.title).toBe("Generated Title")
    }),
  )
