// clients-ux-26 part 3 (D4, D11): `GET /api/session/:sessionID/turn/usage?message=<user message ID>` answers what the
// turn that prompt began has spent, as the turn's limits count it (`SessionTurn.usage`): `steps` are the main session's
// logical steps, `cost` and `counted` include subagents and every recorded spend. The CLI reads its result figures from it.
// Each cell drives the route through the server's real HTTP handler; the history it reads is written by the real runner
// or by the events the runner and the recorders publish. An unknown session or message is a typed refusal (classes 7, 13).
import fs from "node:fs/promises"
import path from "node:path"
import { expect, setDefaultTimeout } from "bun:test"
import { App } from "@orbit/core/app"
import { Bus } from "@orbit/core/bus"
import { Database } from "@orbit/core/database/database"
import { llmClient } from "@orbit/core/effect/app-node-platform"
import { Watcher } from "@orbit/core/filesystem/watcher"
import { ModelsDev } from "@orbit/core/models-dev"
import { Session } from "@orbit/core/session"
import { SessionEvent } from "@orbit/core/session/event"
import { SessionInbox } from "@orbit/core/session/inbox"
import { SessionMessage } from "@orbit/core/session/message"
import { SessionRunnerModel } from "@orbit/core/session/runner/model"
import { SessionMessageTable } from "@orbit/core/session/sql"
import { SessionTurn } from "@orbit/core/session/turn"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { Agent } from "@orbit/schema/agent"
import { Location } from "@orbit/schema/location"
import { Money } from "@orbit/schema/money"
import { AbsolutePath } from "@orbit/schema/schema"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Global } from "@orbit/util/global"
import { and, asc, eq } from "drizzle-orm"
import { Context, Effect, Layer, Stream } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/unstable/http"
import { AIError, InvalidProviderOutputError, LanguageModel, LLMClient } from "../../ai/src"
import { OpenAIChat } from "../../ai/src/protocols/openai-chat"
import { TestLLM } from "../../ai/src/testing"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { SERVER_STALL_LIMIT } from "../../core/test/fixture/runner-stall"
import { createEmbeddedRoutes } from "../src/routes"

setDefaultTimeout(SERVER_STALL_LIMIT)

const model = SessionRunnerModel.resolved(
  LanguageModel.make({ id: "turn-usage-model", provider: "test", route: OpenAIChat.route }),
  {
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    cost: [],
    limit: { context: 200_000, output: 8_192 },
  },
)

const tokens = { input: 10, output: 4, reasoning: 0, cache: { read: 0, write: 0 } }
const ANSWER_MARKER = "TURN-USAGE-FIRST-ANSWER"

type Answer = { readonly status: number; readonly text: string; readonly body: any }

const server = Effect.gen(function* () {
  const root = (yield* tmpdirScoped("orbit-turn-usage-")).path
  const project = path.join(root, "project")
  yield* Effect.promise(() => fs.mkdir(project, { recursive: true }))
  yield* Effect.promise(() => Bun.$`git init -q`.cwd(project).quiet())
  yield* Effect.promise(() => Bun.write(path.join(project, "notes.txt"), "notes\n"))
  const llm = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer({ fallback: TestLLM.text("side", "side_text") })))
  const replacements: LayerNode.Replacements = [
    Global.node.replace(
      Global.layerWith({
        home: path.join(root, "home"),
        config: path.join(root, "config"),
        data: path.join(root, "data"),
        cache: path.join(root, "cache"),
        state: path.join(root, "state"),
        tmp: path.join(root, "tmp"),
      }),
    ),
    Database.node.replace(Database.configured({ path: ":memory:" })),
    Bus.node.replace(Bus.node),
    App.node.replace(App.node),
    ModelsDev.node.replace(ModelsDev.configured({ fetch: false })),
    Watcher.node.replace(Watcher.configured({ enabled: false })),
    WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: true })),
    llmClient.replace(Layer.succeed(LLMClient.Service, llm)),
    SessionRunnerModel.node.replace(Layer.succeed(SessionRunnerModel.Service, { resolve: () => Effect.succeed(model) })),
  ]
  const context = yield* Layer.build(createEmbeddedRoutes({}, replacements).pipe(Layer.provide(HttpServer.layerServices)))
  const sessions = Context.get(context, Session.Service)
  const db = Context.get(context, Database.Service).db
  const bus = Context.get(context, Bus.Service)
  const handler = Context.get(context, HttpRouter.HttpRouter)
    .asHttpEffect()
    .pipe(HttpEffect.toWebHandlerWith(context))
  const request = async (url: string, init?: RequestInit): Promise<Answer> => {
    const response = await handler(new Request(`http://orbit.local${url}`, init))
    const text = await response.text()
    return { status: response.status, text, body: text ? JSON.parse(text) : {} }
  }
  const usageURL = (sessionID: string, messageID: string) =>
    `/api/session/${sessionID}/turn/usage?message=${encodeURIComponent(messageID)}`
  const create = (parentID?: Session.ID) =>
    parentID
      ? sessions.create({ id: Session.ID.create(), agent: Agent.ID.make("build"), parentID })
      : sessions.create({
          id: Session.ID.create(),
          agent: Agent.ID.make("build"),
          model: model.ref,
          location: Location.Ref.make({ directory: AbsolutePath.make(project) }),
        })
  // The agent's steps (requests that carry tools) take the scripted answers in order; a side request such as the title
  // has no tools and is answered with text, so it never takes a step's answer.
  const steps: TestLLM.Response[] = []
  yield* llm.serve((request) =>
    (request.tools?.length ?? 0) > 0
      ? (steps.shift() ?? TestLLM.text("done", "text_done"))
      : TestLLM.text("side", "side_text"),
  )
  return {
    project,
    llm,
    script: (...responses: TestLLM.Response[]) => Effect.sync(() => steps.push(...responses)),
    /** The requests of the agent's steps made so far. */
    stepRequests: llm.requests().pipe(Effect.map((all) => all.filter((request) => (request.tools?.length ?? 0) > 0))),
    db,
    bus,
    sessions,
    request,
    usageURL,
    create,
    /** The route's answer for the turn `messageID` began. */
    usage: (sessionID: string, messageID: string) => Effect.promise(() => request(usageURL(sessionID, messageID))),
    /** A prompt admitted and delivered as the runner delivers it, without running a step. */
    promptDelivered: (sessionID: Session.ID, text: string, turn?: { maxCost?: number; maxSteps?: number }) =>
      Effect.gen(function* () {
        const id = SessionMessage.ID.create()
        yield* sessions.prompt({
          id,
          sessionID,
          text,
          resume: false,
          ...(turn
            ? {
                turn: {
                  ...(turn.maxCost === undefined ? {} : { maxCost: Money.USD.make(turn.maxCost) }),
                  ...(turn.maxSteps === undefined ? {} : { maxSteps: turn.maxSteps }),
                },
              }
            : {}),
        })
        yield* SessionInbox.promote(db, bus, sessionID, "input")
        return id
      }),
    /** A response as the runner records one: started, then ended with its finish and what it cost. */
    respond: (sessionID: Session.ID, finish: "stop" | "length" | "tool-calls", cost: number) =>
      Effect.gen(function* () {
        const assistantMessageID = SessionMessage.ID.create()
        yield* bus.publish(SessionEvent.Step.Started, {
          sessionID,
          assistantMessageID,
          agent: Agent.ID.make("build"),
          model: model.ref,
          started: Date.now(),
        })
        yield* bus.publish(SessionEvent.Step.Ended, {
          sessionID,
          assistantMessageID,
          finish,
          cost: Money.USD.make(cost),
          tokens,
        })
        return assistantMessageID
      }),
    idle: (sessionID: Session.ID) => bus.publish(SessionEvent.Execution.Succeeded, { sessionID }),
    /** The Session's assistant rows, oldest first. */
    assistants: (sessionID: Session.ID) =>
      db
        .select({ id: SessionMessageTable.id })
        .from(SessionMessageTable)
        .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, "assistant")))
        .orderBy(asc(SessionMessageTable.seq))
        .all()
        .pipe(Effect.orDie),
    /** The Session's synthetic rows, oldest first, as stored. */
    synthetics: (sessionID: Session.ID) =>
      db
        .select()
        .from(SessionMessageTable)
        .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, "synthetic")))
        .orderBy(asc(SessionMessageTable.seq))
        .all()
        .pipe(Effect.orDie),
  }
})

// A provider answer that ended before any output, which the runner retries in the same logical step.
const incompleteStream = () =>
  new AIError({
    reason: new InvalidProviderOutputError({
      classification: "incomplete-stream",
      message: "The provider response ended unexpectedly.",
    }),
  })

// FU-M4-004 (D4): the turn's figure is every spend the turn's limit counts: its own responses, a subagent's, and the
// title, compaction and side-query records. An earlier turn's spend is not this turn's. Control: the responses of the
// Session alone (what `orb run` summed before) are below it. Mutation: read assistant rows only.
it.live("turn usage counts subagent, title, compaction and side-query spend", () =>
  Effect.gen(function* () {
    const s = yield* server
    const session = yield* s.create()
    // An earlier turn whose spend belongs to its own prompt.
    const earlier = yield* s.promptDelivered(session.id, "Earlier")
    yield* s.respond(session.id, "stop", 7)
    yield* s.idle(session.id)

    const prompt = yield* s.promptDelivered(session.id, "Work", { maxCost: 5 })
    yield* s.respond(session.id, "tool-calls", 0.1)
    const child = yield* s.create(session.id)
    yield* s.respond(child.id, "stop", 0.5)
    yield* s.bus.publish(SessionEvent.UsageRecorded, {
      sessionID: session.id,
      source: "title",
      cost: Money.USD.make(0.02),
      tokens,
    })
    yield* s.bus.publish(SessionEvent.UsageRecorded, {
      sessionID: session.id,
      source: "compaction",
      cost: Money.USD.make(0.03),
      tokens,
    })
    yield* s.bus.publish(SessionEvent.SideQueryRecorded, {
      sessionID: session.id,
      purpose: "webfetch.summarize",
      cost: Money.USD.make(0.04),
      tokens,
    })
    yield* s.respond(session.id, "stop", 0.1)

    const answer = yield* s.usage(session.id, prompt)
    expect(answer.status).toBe(200)
    const usage = answer.body.data
    // Own responses 0.2, the subagent 0.5, title 0.02, compaction 0.03, side query 0.04.
    expect(usage.cost).toBeCloseTo(0.79, 10)
    expect(usage.cost).toBeGreaterThan(0.2)
    // Six records of 14 tokens each: two own responses, the subagent's, title, compaction and side query.
    expect(usage.counted).toBe(84)
    // Only the Session's own responses are its steps.
    expect(usage.steps).toBe(2)

    // The earlier prompt's turn holds its own response alone; the later turn's spend counts toward the later prompt.
    const before = yield* s.usage(session.id, earlier)
    expect(before.status).toBe(200)
    expect(before.body.data).toMatchObject({ steps: 1, cost: 7, counted: 14 })
  }).pipe(Effect.scoped),
)

// D4, one figure: a turn's figure ends where the person's next turn began, however late it is read, so a client that
// reads an earlier turn after a later one ran (stream-json after a queued delivery or a reconnect) never counts the
// later spend twice. The next turn begins at a prompt promoted after an idle marker, at a queued prompt (the runner
// delivers one after the work before it, with no idle marker between), and at a prompt steered into a wake-up. A
// wake-up continues the turn before it (D5), so its spend stays in the earlier figure; a prompt steered into a running
// turn joins it, and an idle marker before the earlier prompt (a turn that ended before it began) does not change that.
// Mutations: no upper bound; bound at any later user prompt; bound at a wake-up; leave out the queued rule or the idle
// rule; take an idle marker from before the earlier prompt, or from after the later one; end at the last later turn.
const nextTurns = [
  { name: "a prompt after the idle marker", prior: false, idle: true, wakeUp: false, delivery: "steer", bounded: true },
  {
    name: "a queued prompt with no idle marker",
    prior: false,
    idle: false,
    wakeUp: false,
    delivery: "queue",
    bounded: true,
  },
  { name: "a prompt steered into a wake-up", prior: false, idle: true, wakeUp: true, delivery: "steer", bounded: true },
  {
    name: "a prompt steered into the running turn",
    prior: false,
    idle: false,
    wakeUp: false,
    delivery: "steer",
    bounded: false,
  },
  {
    name: "a prompt steered into the running turn after an ended turn",
    prior: true,
    idle: false,
    wakeUp: false,
    delivery: "steer",
    bounded: false,
  },
] as const
for (const next of nextTurns)
  it.live(`an earlier turn's figure ends at the next turn: ${next.name}`, () =>
    Effect.gen(function* () {
      const s = yield* server
      const session = yield* s.create()
      if (next.prior) {
        yield* s.promptDelivered(session.id, "Before")
        yield* s.respond(session.id, "stop", 16)
        yield* s.idle(session.id)
      }
      const earlier = yield* s.promptDelivered(session.id, "Earlier")
      yield* s.respond(session.id, "tool-calls", 4)
      if (next.idle) yield* s.idle(session.id)
      if (next.wakeUp) {
        const posted = yield* Effect.promise(() =>
          s.request(`/api/session/${session.id}/synthetic`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ text: "A background task finished.", delivery: "steer", resume: false }),
          }),
        )
        expect(posted.status).toBe(200)
        yield* SessionInbox.promote(s.db, s.bus, session.id, "input")
        yield* s.respond(session.id, "tool-calls", 2)
      }
      const later = SessionMessage.ID.create()
      yield* s.sessions.prompt({
        id: later,
        sessionID: session.id,
        text: "Later",
        delivery: next.delivery,
        resume: false,
      })
      yield* SessionInbox.promote(s.db, s.bus, session.id, "input")
      yield* s.respond(session.id, "stop", 0.5)
      yield* s.bus.publish(SessionEvent.UsageRecorded, {
        sessionID: session.id,
        source: "title",
        cost: Money.USD.make(0.25),
        tokens,
      })
      // The later turn ends too, and a third begins: an idle marker after a prompt does not make that prompt the start of
      // a new turn, and each figure ends at the first turn after it, not at the last.
      yield* s.idle(session.id)
      yield* s.promptDelivered(session.id, "Last")
      yield* s.respond(session.id, "stop", 8)

      const before = yield* s.usage(session.id, earlier)
      expect(before.status).toBe(200)
      const own = next.wakeUp ? { steps: 2, cost: 6, counted: 28 } : { steps: 1, cost: 4, counted: 14 }
      expect(before.body.data).toMatchObject(next.bounded ? own : { steps: 2, cost: 4.75, counted: 42 })
      if (!next.bounded) return
      const after = yield* s.usage(session.id, later)
      expect(after.status).toBe(200)
      expect(after.body.data).toMatchObject({ steps: 1, cost: 0.75, counted: 28 })
    }).pipe(Effect.scoped),
  )

// The bound holds for what a subagent spent and for a response reported but not yet recorded. A subagent's response or
// usage record written before the next turn was delivered is the earlier turn's, and one written after it is the later
// turn's. An unrecorded response counts in the turn that holds its row, as it will once recorded. A reported response
// with no row yet is in flight, so only the turn that has not ended counts it. Each spend lands in exactly one figure.
// Mutations: drop the upper time bound of a subagent's responses or of its usage records, either sequence bound of the
// Session's open responses, or either time bound of a subagent's open responses; count a rowless response in an ended
// turn.
it.live("an earlier turn's figure ends at the next turn for subagents and unrecorded responses", () =>
  Effect.gen(function* () {
    const s = yield* server
    const session = yield* s.create()
    const child = yield* s.create(session.id)
    const open = (sessionID: Session.ID) =>
      Effect.gen(function* () {
        const assistantMessageID = SessionMessage.ID.create()
        yield* s.bus.publish(SessionEvent.Step.Started, {
          sessionID,
          assistantMessageID,
          agent: Agent.ID.make("build"),
          model: model.ref,
          started: Date.now(),
        })
        return assistantMessageID
      })
    const earlier = yield* s.promptDelivered(session.id, "Earlier")
    yield* s.respond(session.id, "tool-calls", 1)
    yield* s.respond(child.id, "stop", 2)
    const ownEarly = yield* open(session.id)
    const childEarly = yield* open(child.id)
    yield* s.idle(session.id)
    // Each row's time is its event's: the next turn's delivery and the rows after it fall in later milliseconds.
    yield* Effect.sleep("5 millis")
    const later = yield* s.promptDelivered(session.id, "Later")
    yield* Effect.sleep("5 millis")
    yield* s.respond(child.id, "stop", 8)
    yield* s.bus.publish(SessionEvent.UsageRecorded, {
      sessionID: child.id,
      source: "title",
      cost: Money.USD.make(512),
      tokens,
    })
    const ownLate = yield* open(session.id)
    const childLate = yield* open(child.id)
    const rowless = SessionMessage.ID.create()
    const reported = [
      [session.id, ownEarly, 16],
      [child.id, childEarly, 32],
      [session.id, ownLate, 64],
      [child.id, childLate, 128],
      [session.id, rowless, 256],
    ] as const
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        reported.forEach(([sessionID, messageID, cost]) =>
          SessionTurn.reportStep(sessionID, messageID, { cost: Money.USD.make(cost), tokens }),
        ),
      ),
      () =>
        Effect.sync(() => reported.forEach(([sessionID, messageID]) => SessionTurn.settleStep(sessionID, messageID))),
    )

    const before = yield* s.usage(session.id, earlier)
    expect(before.status).toBe(200)
    // Its own response, the subagent's first response, and the open responses of both that the earlier turn holds.
    expect(before.body.data).toMatchObject({ steps: 1, cost: 1 + 2 + 16 + 32 })
    const after = yield* s.usage(session.id, later)
    expect(after.status).toBe(200)
    // The subagent's later response and usage record, the open responses of the later turn, and the response with no
    // row yet.
    expect(after.body.data).toMatchObject({ steps: 0, cost: 8 + 512 + 64 + 128 + 256 })
  }).pipe(Effect.scoped),
)

// FU-M2-076 (D1, D11): `steps` is what `--max-steps` counts: a step is one logical model response, so a pre-output retry
// and the success it led to are one step. Control: a response that called a tool and the answer after it are two.
// Mutation: count attempts (requests) instead of logical steps.
it.live("turn usage steps count logical steps", () =>
  Effect.gen(function* () {
    const s = yield* server
    const retried = yield* s.create()
    const retriedPrompt = SessionMessage.ID.create()
    yield* s.script(Stream.fail(incompleteStream()), TestLLM.textWithUsage("Done.", "text_retried", 4_000))
    yield* s.sessions.prompt({ id: retriedPrompt, sessionID: retried.id, text: "Work", resume: false })
    yield* s.sessions.resume(retried.id)
    // Two attempts reached the model: the one that ended early, and its retry.
    expect(yield* s.stepRequests).toHaveLength(2)
    const one = yield* s.usage(retried.id, retriedPrompt)
    expect(one.status).toBe(200)
    expect(one.body.data.steps).toBe(1)

    // Control: two logical steps.
    const twice = yield* s.create()
    const twicePrompt = SessionMessage.ID.create()
    yield* s.script(
      TestLLM.tool("call_read", "Read", { file_path: path.join(s.project, "notes.txt") }),
      TestLLM.textWithUsage("Read it.", "text_twice", 4_000),
    )
    yield* s.sessions.prompt({ id: twicePrompt, sessionID: twice.id, text: "Read", resume: false })
    yield* s.sessions.resume(twice.id)
    const two = yield* s.usage(twice.id, twicePrompt)
    expect(two.status).toBe(200)
    expect(two.body.data.steps).toBe(2)
  }).pipe(Effect.scoped),
)

// FU-M4-201: only the runner's own notices (no delivery) continue a text-only cut-off in the same logical step. A client
// that admits a synthetic message carrying `output-limit` or `output-escalation` metadata, steered or queued, through the
// synthetic route, does not: the cut-off and the next response are two steps. Control: the runner's notice makes them
// one. Mutation: drop the `delivery` check.
for (const delivery of ["steer", "queue"] as const)
  for (const notice of ["output-limit", "output-escalation"] as const)
    it.live(`a delivered output-limit notice does not continue a cut-off (${delivery}, ${notice})`, () =>
      Effect.gen(function* () {
        const s = yield* server
        const session = yield* s.create()
        const prompt = yield* s.promptDelivered(session.id, "Write a long answer")
        const cut = yield* s.respond(session.id, "length", 0.1)
        const posted = yield* Effect.promise(() =>
          s.request(`/api/session/${session.id}/synthetic`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              text: "Continue where the answer stopped.",
              metadata: { notice, ...(notice === "output-escalation" ? { replaces: cut } : {}) },
              delivery,
              resume: false,
            }),
          }),
        )
        expect(posted.status).toBe(200)
        yield* SessionInbox.promote(s.db, s.bus, session.id, "input")
        yield* s.respond(session.id, "stop", 0.1)

        const answer = yield* s.usage(session.id, prompt)
        expect(answer.status).toBe(200)
        expect(answer.body.data.steps).toBe(2)

        // Control: the runner's own notice, which carries no delivery, continues the cut-off in the same step.
        const control = yield* s.create()
        const controlPrompt = yield* s.promptDelivered(control.id, "Write a long answer")
        const controlCut = yield* s.respond(control.id, "length", 0.1)
        yield* s.bus.publish(SessionEvent.Synthetic, {
          sessionID: control.id,
          text: "Continue where the answer stopped.",
          metadata: { notice, ...(notice === "output-escalation" ? { replaces: controlCut } : {}) },
        })
        yield* s.respond(control.id, "stop", 0.1)
        const counted = yield* s.usage(control.id, controlPrompt)
        expect(counted.status).toBe(200)
        expect(counted.body.data.steps).toBe(1)
      }).pipe(Effect.scoped),
    )

// FU-M4-201, `to-llm-message.ts` `withoutReplaced`: a client's synthetic message that names a response in
// `output-escalation` metadata does not take that response out of the next request; only the runner's own escalation
// notice replaces the attempt it names. Mutation: drop the `delivery` check where the request drops replaced attempts.
for (const delivery of ["steer", "queue"] as const)
  it.live(`a delivered output-limit notice does not continue a cut-off: the next request keeps the response it names (${delivery})`, () =>
    Effect.gen(function* () {
      const s = yield* server
      const session = yield* s.create()
      yield* s.script(TestLLM.text(ANSWER_MARKER, "text_first"))
      yield* s.sessions.prompt({ sessionID: session.id, text: "First", resume: false })
      yield* s.sessions.resume(session.id)
      const [first] = yield* s.assistants(session.id)
      expect(first).toBeDefined()
      const before = (yield* s.stepRequests).length

      const posted = yield* Effect.promise(() =>
        s.request(`/api/session/${session.id}/synthetic`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            text: "CLIENT-NOTICE-MARKER",
            metadata: { notice: "output-escalation", replaces: first!.id },
            delivery,
            resume: false,
          }),
        }),
      )
      expect(posted.status).toBe(200)
      yield* s.sessions.resume(session.id)
      const sent = (yield* s.stepRequests).slice(before)
      expect(sent.length).toBeGreaterThan(0)
      const carried = JSON.stringify(sent[0])
      expect(carried).toContain("CLIENT-NOTICE-MARKER")
      expect(carried).toContain(ANSWER_MARKER)

      // Control: the runner's own escalation notice replaces the attempt it names, so the next request leaves it out.
      const control = yield* s.create()
      yield* s.script(TestLLM.text("RUNNER-REPLACED-MARKER", "text_control"))
      yield* s.sessions.prompt({ sessionID: control.id, text: "First", resume: false })
      yield* s.sessions.resume(control.id)
      const [replaced] = yield* s.assistants(control.id)
      yield* s.bus.publish(SessionEvent.Synthetic, {
        sessionID: control.id,
        text: "RUNNER-NOTICE-MARKER",
        metadata: { notice: "output-escalation", replaces: replaced!.id },
      })
      const controlBefore = (yield* s.stepRequests).length
      yield* s.sessions.prompt({ sessionID: control.id, text: "Next", resume: false })
      yield* s.sessions.resume(control.id)
      const controlSent = (yield* s.stepRequests).slice(controlBefore)
      expect(controlSent.length).toBeGreaterThan(0)
      expect(JSON.stringify(controlSent[0])).not.toContain("RUNNER-REPLACED-MARKER")
    }).pipe(Effect.scoped),
  )

// FU-M4-201, `projector.ts` `replacedToCopy`: a fork copies a client's synthetic message as it was written; only the
// runner's own escalation notice has the attempt it names remapped to that attempt's copy. Mutation: drop the
// `delivery` check where the fork remaps `replaces`.
it.live("a delivered output-limit notice does not continue a cut-off: a fork keeps the response a client's notice names", () =>
  Effect.gen(function* () {
    const s = yield* server
    const session = yield* s.create()
    yield* s.promptDelivered(session.id, "Write a long answer")
    const cut = yield* s.respond(session.id, "length", 0.1)
    yield* s.bus.publish(SessionEvent.Synthetic, {
      sessionID: session.id,
      text: "Runner notice",
      metadata: { notice: "output-escalation", replaces: cut },
    })
    const posted = yield* Effect.promise(() =>
      s.request(`/api/session/${session.id}/synthetic`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text: "Client notice",
          metadata: { notice: "output-escalation", replaces: cut },
          delivery: "steer",
          resume: false,
        }),
      }),
    )
    expect(posted.status).toBe(200)
    yield* SessionInbox.promote(s.db, s.bus, session.id, "input")

    const forked = yield* Effect.promise(() =>
      s.request(`/api/session/${session.id}/fork`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
    )
    expect(forked.status).toBe(200)
    const fork = Session.ID.make(forked.body.data.id)
    const [copiedCut] = yield* s.assistants(fork)
    expect(copiedCut).toBeDefined()
    expect(copiedCut!.id).not.toBe(cut)
    const notices = yield* s.synthetics(fork)
    const runner = notices.find((row) => "text" in row.data && row.data.text === "Runner notice")
    const client = notices.find((row) => "text" in row.data && row.data.text === "Client notice")
    // Control: the runner's notice follows the attempt to its copy.
    expect(runner?.data).toMatchObject({ metadata: { replaces: copiedCut!.id } })
    expect(client?.data).toMatchObject({ metadata: { replaces: cut } })
  }).pipe(Effect.scoped),
)

// Forced timing: a client reads the figure the moment the terminal event arrives, before anything else runs. The read
// is fired inside the bus listener for `session.execution.succeeded`, and it must already hold the turn's last step.
it.live("a read right after the terminal event includes the last step", () =>
  Effect.gen(function* () {
    const s = yield* server
    yield* s.script(
      TestLLM.tool("call_read", "Read", { file_path: path.join(s.project, "notes.txt") }),
      TestLLM.textWithUsage("Last step.", "text_last", 4_000),
    )
    const session = yield* s.create()
    const prompt = SessionMessage.ID.create()
    const reads: Array<Promise<Answer>> = []
    const unsubscribe = yield* s.bus.listen((event) =>
      Effect.sync(() => {
        if (event.type !== "session.execution.succeeded") return
        if ((event.data as { sessionID?: string }).sessionID !== session.id) return
        reads.push(s.request(s.usageURL(session.id, prompt)))
      }),
    )
    yield* s.sessions.prompt({ id: prompt, sessionID: session.id, text: "Read", resume: false })
    yield* s.sessions.resume(session.id)
    yield* unsubscribe
    expect(reads).toHaveLength(1)
    const answer = yield* Effect.promise(() => reads[0]!)
    expect(answer.status).toBe(200)
    expect(answer.body.data.steps).toBe(2)
    expect(answer.body.data.cost).toBeGreaterThan(0)
  }).pipe(Effect.scoped),
)

// Classes 7 and 13: an unknown session and a message the session does not hold are typed refusals, not a zero figure.
it.live("turn usage refuses an unknown session and an unknown message", () =>
  Effect.gen(function* () {
    const s = yield* server
    const session = yield* s.create()
    const prompt = yield* s.promptDelivered(session.id, "Work")
    yield* s.respond(session.id, "stop", 0.1)

    const missing = yield* s.usage("ses_turn_usage_missing", prompt)
    expect(missing.status).toBe(404)
    expect(missing.body).toMatchObject({ _tag: "SessionNotFoundError" })

    const unknown = yield* s.usage(session.id, SessionMessage.ID.create())
    expect(unknown.status).toBe(404)
    expect(unknown.body).toMatchObject({ _tag: "MessageNotFoundError" })

    // A message of another session is not this session's prompt.
    const other = yield* s.create()
    const otherPrompt = yield* s.promptDelivered(other.id, "Elsewhere")
    const foreign = yield* s.usage(session.id, otherPrompt)
    expect(foreign.status).toBe(404)
    expect(foreign.body).toMatchObject({ _tag: "MessageNotFoundError" })
  }).pipe(Effect.scoped),
)

// Coordinator decision of 12 Dec, after review round 2 of p3 (`counted` plus the breakdown, replacing "total = sum"):
// the route reports the counted tokens, `counted`, beside the full breakdown. `counted` is what `maxTokens` counts under
// the definition loop-robustness-12 gave it, the sum of the breakdown's input, output, reasoning and cache-write
// tokens; tokens read from the cache are reported in the breakdown and not counted. The limit check reads the same
// figure. The response, the subagent's response and a usage record each add their kinds. Mutations: count cache reads
// in `counted`; stop at one token more than the limit; leave the usage records or the subagent out of the breakdown;
// name the field `tokens` again (no `counted` in the answer).
it.live("turn usage reports its tokens by kind, and the counted tokens are the sum of the kinds maxTokens counts", () =>
  Effect.gen(function* () {
    const s = yield* server
    const session = yield* s.create()
    const prompt = yield* s.promptDelivered(session.id, "Work")
    const reply = SessionMessage.ID.create()
    const kinds = { input: 100, output: 20, reasoning: 3, cache: { read: 400, write: 7 } }
    yield* s.bus.publish(SessionEvent.Step.Started, {
      sessionID: session.id,
      assistantMessageID: reply,
      agent: Agent.ID.make("build"),
      model: model.ref,
      started: Date.now(),
    })
    yield* s.bus.publish(SessionEvent.Step.Ended, {
      sessionID: session.id,
      assistantMessageID: reply,
      finish: "stop",
      cost: Money.USD.make(0.1),
      tokens: kinds,
    })
    const child = yield* s.create(session.id)
    yield* s.respond(child.id, "stop", 0.2)
    yield* s.bus.publish(SessionEvent.UsageRecorded, {
      sessionID: session.id,
      source: "title",
      cost: Money.USD.make(0.01),
      tokens: { input: 5, output: 1, reasoning: 0, cache: { read: 2, write: 1 } },
    })

    const answer = yield* s.usage(session.id, prompt)
    expect(answer.status).toBe(200)
    const usage = answer.body.data
    // The reply, the subagent's 10 in and 4 out, and the title record.
    expect(usage.breakdown).toEqual({ input: 115, output: 25, reasoning: 3, cache: { read: 402, write: 8 } })
    expect(Object.keys(usage).toSorted()).toEqual(["breakdown", "cost", "counted", "steps"])
    expect(usage.counted).toBe(
      usage.breakdown.input + usage.breakdown.output + usage.breakdown.reasoning + usage.breakdown.cache.write,
    )
    expect(usage.counted).toBe(151)
    // `maxTokens` stops the turn at the route's figure and not before it: the limit check's own reading is the route's.
    const spent = { steps: usage.steps, cost: usage.cost, tokens: usage.counted }
    expect(SessionTurn.exceeded({ maxTokens: 151 }, spent)).toMatchObject({ type: "limit.tokens" })
    expect(SessionTurn.exceeded({ maxTokens: 152 }, spent)).toBeUndefined()
  }).pipe(Effect.scoped),
)

// The route reports the turn as its limits count it. A prompt steered into a turn that an earlier prompt gave limits
// joins that turn, so its figure counts from the prompt that set the limits, as the limit check does; a prompt with no
// limits after the turn ended counts from itself. A message that is not a user prompt is not a turn's prompt. Mutations:
// count from the asked prompt alone; accept any message of the session.
it.live("turn usage counts from the prompt that set the turn's limits, and refuses a message that is not a prompt", () =>
  Effect.gen(function* () {
    const s = yield* server
    const session = yield* s.create()
    yield* s.promptDelivered(session.id, "Work", { maxCost: 5 })
    const first = yield* s.respond(session.id, "tool-calls", 0.25)
    const steered = yield* s.promptDelivered(session.id, "Also this")
    yield* s.respond(session.id, "stop", 0.5)

    const joined = yield* s.usage(session.id, steered)
    expect(joined.status).toBe(200)
    expect(joined.body.data).toMatchObject({ steps: 2, cost: 0.75 })

    // Control: after the turn ends, a prompt without limits begins a turn of its own.
    yield* s.idle(session.id)
    const later = yield* s.promptDelivered(session.id, "Next")
    yield* s.respond(session.id, "stop", 0.125)
    const own = yield* s.usage(session.id, later)
    expect(own.status).toBe(200)
    expect(own.body.data).toMatchObject({ steps: 1, cost: 0.125 })

    // A prompt steered into a limited turn with limits of its own sets the turn's limits again, so the count starts at
    // it. Mutation: read the turn as it stood before the prompt, which still names the earlier prompt's limits.
    yield* s.idle(session.id)
    yield* s.promptDelivered(session.id, "Limited", { maxCost: 5 })
    yield* s.respond(session.id, "tool-calls", 0.25)
    const relimited = yield* s.promptDelivered(session.id, "Limited again", { maxCost: 4 })
    yield* s.respond(session.id, "stop", 0.0625)
    const restarted = yield* s.usage(session.id, relimited)
    expect(restarted.status).toBe(200)
    expect(restarted.body.data).toMatchObject({ steps: 1, cost: 0.0625 })

    const response = yield* s.usage(session.id, first)
    expect(response.status).toBe(404)
    expect(response.body).toMatchObject({ _tag: "MessageNotFoundError" })
  }).pipe(Effect.scoped),
)
