// clients-ux-26 §5a rows K3 and K1 (class 12, restart recovery from a real server start): two boots of the server's
// application group over one database, with a fake model. The first boot leaves what a stopped process leaves: a turn
// cut off mid-work and a turn whose last response had finished, both still claimed, and a turn that completed before
// the stop. The second boot's startup recovery continues only the turn left mid-work, once and with the restart notice,
// ends the finished one with no request, and leaves the completed one alone; a fresh prompt sent over HTTP after the
// boot then starts a new turn that no notice reaches. A queued prompt sent over HTTP to the mid-work Session once the
// boot has awaited `revertRuns`, before the sweep runs (where the server starts serving), waits for the recovered turn
// and is answered after it. Mutations: run a step for a finished turn (the finished Session sends a request), drop the
// notice (the mid-work request carries none), publish it on a new turn (the fresh prompt's request carries it), hold
// nothing in `revertRuns` (the queued prompt starts a busy period first, and the turn is never continued).
import fs from "node:fs/promises"
import path from "node:path"
import { expect, setDefaultTimeout } from "bun:test"
import { Bus } from "@orbit/core/bus"
import { Database } from "@orbit/core/database/database"
import { llmClient } from "@orbit/core/effect/app-node-platform"
import { Session } from "@orbit/core/session"
import { SessionEvent } from "@orbit/core/session/event"
import { SessionRestart } from "@orbit/core/session/execution/restart"
import { SessionInbox } from "@orbit/core/session/inbox"
import { SessionMessage } from "@orbit/core/session/message"
import { SessionRunnerModel } from "@orbit/core/session/runner/model"
import { SessionTable } from "@orbit/core/session/sql"
import { Agent } from "@orbit/schema/agent"
import { Location } from "@orbit/schema/location"
import { Money } from "@orbit/schema/money"
import { AbsolutePath } from "@orbit/schema/schema"
import { eq } from "drizzle-orm"
import { Context, DateTime, Effect, Exit, Layer, Scope } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/unstable/http"
import { LanguageModel, LLMClient } from "../../ai/src"
import { OpenAIChat } from "../../ai/src/protocols/openai-chat"
import { TestLLM } from "../../ai/src/testing"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { createRoutes } from "../src/routes"
import { SERVER_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

setDefaultTimeout(SERVER_STALL_LIMIT)

const model = SessionRunnerModel.resolved(
  LanguageModel.make({ id: "restart-model", provider: "test", route: OpenAIChat.route }),
  {
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    cost: [],
    limit: { context: 200_000, output: 8_192 },
  },
)
const RESTARTED = "The server restarted while you were working"

it.live("a real server start continues only the turn its stop left mid-work, and a fresh prompt is a new turn", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped("orbit-restart-limits-")).path
    const project = path.join(root, "project")
    yield* Effect.promise(() =>
      Promise.all(
        [path.join(root, "managed"), path.join(root, "config"), project].map((dir) => fs.mkdir(dir, { recursive: true })),
      ),
    )
    const options = {
      database: { path: path.join(root, "orbit.sqlite") },
      config: { directory: path.join(root, "config") },
      managed: { directory: path.join(root, "managed") },
      fs: { filewatcher: false },
      models: { fetch: false },
      trust: { implicit: true },
    }
    // One server process: its routes, with the fake model it sends requests to.
    const boot = (scope: Scope.Scope) =>
      Effect.gen(function* () {
        const llm = yield* TestLLM.Test.pipe(
          Effect.provide(TestLLM.testLayer({ fallback: TestLLM.text("Answered", "restart-answer") })),
        )
        const context = yield* Layer.buildWithScope(
          createRoutes(options, () => [], [
            llmClient.replace(Layer.succeed(LLMClient.Service, llm)),
            SessionRunnerModel.node.replace(
              Layer.succeed(SessionRunnerModel.Service, { resolve: () => Effect.succeed(model) }),
            ),
          ]).pipe(Layer.provide(HttpServer.layerServices)),
          scope,
        )
        return { context, llm }
      })

    // The first process: a turn it completed, and two it was running when it stopped.
    const first = yield* Scope.make()
    const stopped = yield* boot(first)
    const sessions = Context.get(stopped.context, Session.Service)
    const bus = Context.get(stopped.context, Bus.Service)
    const db = Context.get(stopped.context, Database.Service).db
    const create = () =>
      sessions.create({
        id: Session.ID.create(),
        agent: Agent.ID.make("build"),
        model: model.ref,
        location: Location.Ref.make({ directory: AbsolutePath.make(project) }),
      })
    const completed = yield* create()
    yield* sessions.prompt({ sessionID: completed.id, text: "Earlier work", resume: false })
    yield* sessions.resume(completed.id)
    const midWork = yield* create()
    const finished = yield* create()
    for (const [session, text] of [
      [midWork, "Work left mid-work"],
      [finished, "Work already answered"],
    ] as const) {
      yield* sessions.prompt({ sessionID: session.id, text, resume: false })
      yield* SessionInbox.promote(db, bus, session.id, "steer")
      const base = { sessionID: session.id, assistantMessageID: SessionMessage.ID.create() }
      yield* bus.publish(SessionEvent.Step.Started, {
        ...base,
        agent: Agent.ID.make("build"),
        model: model.ref,
        started: DateTime.toEpochMillis(yield* DateTime.now),
      })
      if (session === midWork) {
        // A response that called a tool of Orbit's, whose stream ended while the tool ran.
        const call = { ...base, id: "restart-call" }
        yield* bus.publish(SessionEvent.Tool.Input.Started, { ...call, name: "read" })
        yield* bus.publish(SessionEvent.Tool.Input.Ended, { ...call, text: "{}" })
        yield* bus.publish(SessionEvent.Tool.Called, { ...call, input: {}, executed: false })
        yield* bus.publish(SessionEvent.Step.Streamed, { ...base, finish: "tool-calls" })
      }
      if (session === finished)
        yield* bus.publish(SessionEvent.Step.Ended, {
          ...base,
          finish: "stop",
          cost: Money.USD.make(0),
          tokens: { input: 10, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
        })
      // The execution claim the stopped process kept.
      yield* db.update(SessionTable).set({ time_suspended: Date.now() }).where(eq(SessionTable.id, session.id)).run().pipe(Effect.orDie)
    }
    yield* Scope.close(first, Exit.void)

    // The second process starts and recovers, as process.ts and fetch.ts do at boot.
    const second = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(second, Exit.void))
    const restarted = yield* boot(second)
    const recovery = Context.get(restarted.context, SessionRestart.Service)
    const after = Context.get(restarted.context, Database.Service).db
    const later = Context.get(restarted.context, Session.Service)
    const claimed = (id: Session.ID) =>
      after
        .select({ claim: SessionTable.time_suspended })
        .from(SessionTable)
        .where(eq(SessionTable.id, id))
        .get()
        .pipe(
          Effect.orDie,
          Effect.map((row) => row?.claim !== null),
        )
    const until = (done: Effect.Effect<boolean>) =>
      Effect.gen(function* () {
        const deadline = Date.now() + 30_000
        while (!(yield* done)) {
          if (Date.now() > deadline) return yield* Effect.die(new Error("timed out waiting for recovery"))
          yield* Effect.sleep("20 millis")
        }
      })
    const handler = Context.get(restarted.context, HttpRouter.HttpRouter)
      .asHttpEffect()
      .pipe(HttpEffect.toWebHandlerWith(restarted.context))
    const post = (id: Session.ID, body: object) =>
      Effect.promise(() =>
        handler(
          new Request(`http://orbit.local/api/session/${id}/prompt`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        ),
      )
    yield* recovery.revertRuns
    // The server serves from here, before the sweep it forks has run: a queued prompt sent now waits for the recovered
    // turn (review round 2).
    expect((yield* post(midWork.id, { text: "Queued during recovery", delivery: "queue" })).status).toBe(200)
    yield* recovery.resumeSuspendedSessions
    yield* until(
      Effect.all([claimed(midWork.id), claimed(finished.id)]).pipe(Effect.map((claims) => claims.every((claim) => !claim))),
    )

    // The requests each turn sent after the start (a title request carries none of their prompts).
    const sent = (text: string) =>
      restarted.llm
        .requests()
        .pipe(
          Effect.map((requests) =>
            requests.map((request) => JSON.stringify(request.messages)).filter((request) => request.includes(text)),
          ),
        )
    // The title request that delivering the queued prompt starts carries the first prompt alone, not the turn's call.
    const continued = (yield* sent("Work left mid-work")).filter((request) => request.includes("restart-call"))
    expect(continued).toHaveLength(2)
    expect(continued[0]).toContain(RESTARTED)
    expect(continued[0]).not.toContain("Queued during recovery")
    expect(continued[1]).toContain("Queued during recovery")
    expect(yield* sent("Work already answered")).toEqual([])
    const told = (id: Session.ID) =>
      later
        .context(id)
        .pipe(
          Effect.map((history) =>
            history.filter((message) => message.type === "synthetic" && message.metadata?.notice === "restart"),
          ),
        )
    expect(yield* told(midWork.id)).toHaveLength(1)
    expect(yield* told(finished.id)).toHaveLength(0)
    // Both busy periods ended as succeeded: the claim is released and an idle marker closes each turn.
    for (const id of [midWork.id, finished.id])
      expect((yield* later.context(id)).at(-1)?.type).toBe("idle")

    // K1: a fresh prompt over HTTP after the boot starts a new turn, with nothing to settle and no notice.
    const before = yield* later.context(completed.id)
    expect((yield* post(completed.id, { text: "Fresh work" })).status).toBe(200)
    yield* until(sent("Fresh work").pipe(Effect.map((requests) => requests.length > 0)))
    yield* later.wait(completed.id)
    const fresh = yield* sent("Fresh work")
    expect(fresh).toHaveLength(1)
    expect(fresh[0]).not.toContain(RESTARTED)
    expect(yield* told(completed.id)).toHaveLength(0)
    // Nothing of the earlier turn was settled again: its rows are as the first process left them.
    expect((yield* later.context(completed.id)).slice(0, before.length)).toEqual(before)
  }).pipe(Effect.scoped),
)
