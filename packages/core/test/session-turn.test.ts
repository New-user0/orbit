import { describe, expect } from "bun:test"
import { asc, eq, sql } from "drizzle-orm"
import { DateTime, Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { LanguageModel, Usage } from "@orbit/ai"
import { OpenAIChat } from "@orbit/ai/protocols"
import { Agent } from "@orbit/core/agent"
import { Bus } from "@orbit/core/bus"
import { Database } from "@orbit/core/database/database"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { EventTable } from "@orbit/core/event/sql"
import { InstructionDiscovery } from "@orbit/core/instruction-discovery"
import { InstructionBuiltIns } from "@orbit/core/instructions/builtins"
import { Instructions } from "@orbit/core/instructions/index"
import { Location } from "@orbit/core/location"
import { McpInstructions } from "@orbit/core/mcp/instructions"
import { Model } from "@orbit/core/model"
import { PluginHooks } from "@orbit/core/plugin/hooks"
import { PluginSupervisor } from "@orbit/core/plugin/supervisor"
import { Project } from "@orbit/core/project"
import { ProjectTable } from "@orbit/core/project/sql"
import { Provider } from "@orbit/core/provider"
import { ReferenceInstructions } from "@orbit/core/reference/instructions"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { SessionContext } from "@orbit/core/session/context"
import { SessionEvent } from "@orbit/core/session/event"
import { SessionInbox } from "@orbit/core/session/inbox"
import { SessionMessage } from "@orbit/core/session/message"
import { SessionProjector } from "@orbit/core/session/projector"
import { SessionRehydration } from "@orbit/core/session/rehydration"
import { SessionReminders } from "@orbit/core/session/reminders"
import { SessionRunnerModel } from "@orbit/core/session/runner/model"
import { InstructionStateTable, SessionInboxTable, SessionMessageTable, SessionTable } from "@orbit/core/session/sql"
import { SessionStore } from "@orbit/core/session/store"
import { SessionTurn } from "@orbit/core/session/turn"
import { SessionUsage } from "@orbit/core/session/usage"
import { SkillInstructions } from "@orbit/core/skill/instructions"
import { Tool } from "@orbit/core/tool"
import { ToolOutput } from "@orbit/core/tool-output"
import { Money } from "@orbit/schema/money"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { testEffect } from "./lib/effect"
import { noMemory } from "./lib/memory"
import { noScratchpad } from "./lib/scratchpad"
import { noVcsSnapshot } from "./lib/vcs-snapshot"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

// Every limit test runs with the Bus a CLI server has (it keeps no event log) and with a persisting one: a limit that
// reads the event log counts nothing on the first, which is the setting every shipped server uses.
const modes = [false, true].map((persist) => ({
  persist,
  it: testEffect(
    AppNodeBuilder.build(
      LayerNode.group([Database.node, Bus.node, SessionProjector.node, SessionInbox.node, SessionStore.node]),
      [Bus.node.replace(persist ? Bus.configured({ persist }) : Bus.configured())],
    ),
  ),
}))
const sessionID = Session.ID.make("ses_turn_test")
const otherSessionID = Session.ID.make("ses_turn_other")
const primary = { id: Model.ID.make("primary"), providerID: Provider.ID.make("provider") }
const backup = { id: Model.ID.make("backup"), providerID: Provider.ID.make("provider") }
const spare = {
  id: Model.ID.make("spare"),
  providerID: Provider.ID.make("provider"),
  variant: Model.VariantID.make("fast"),
}

// Drives the durable events a busy period records, without a model: the same events the runner publishes.
const harness = Effect.gen(function* () {
  const { db } = yield* Database.Service
  const bus = yield* Bus.Service
  const inbox = yield* SessionInbox.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .run()
  yield* db
    .insert(SessionTable)
    .values(
      [sessionID, otherSessionID].map((id) => ({
        id,
        project_id: Project.ID.global,
        slug: id,
        directory: "/project",
        title: "test",
        version: "test",
      })),
    )
    .run()

  // The helpers a test drives one session with. A second session lets a test check that nothing leaks between them.
  const forSession = (id: Session.ID) => ({
    admit: (text: string, input: { turn?: SessionTurn.Options; delivery?: SessionInbox.Delivery } = {}) =>
      inbox.admit({
        id: SessionMessage.ID.create(),
        sessionID: id,
        item: {
          type: "user",
          payload: SessionInbox.UserPayload.make({ text, turn: input.turn }),
          delivery: input.delivery ?? "steer",
        },
      }),
    admitSynthetic: (text: string, delivery: SessionInbox.Delivery, metadata?: Record<string, unknown>) =>
      inbox.admit({
        id: SessionMessage.ID.create(),
        sessionID: id,
        item: { type: "synthetic", payload: SessionInbox.SyntheticPayload.make({ text, metadata }), delivery },
      }),
    promote: (scope: SessionInbox.Promotable) => SessionInbox.promote(db, bus, id, scope),
    // A notice the runner records directly: it carries no delivery.
    notice: (kind: unknown, extra: Record<string, unknown> = {}) =>
      bus.publish(SessionEvent.Synthetic, {
        sessionID: id,
        text: `Notice ${String(kind)}`,
        metadata: { notice: kind, ...extra },
      }),
    idle: bus.publish(SessionEvent.Execution.Succeeded, { sessionID: id }),
    switchModel: (model: Model.Ref) => bus.publish(SessionEvent.ModelSelected, { sessionID: id, model }),
    current: SessionTurn.current(db, id),
  })
  const seq = (id: SessionMessage.ID) =>
    db
      .select({ seq: SessionMessageTable.seq })
      .from(SessionMessageTable)
      .where(eq(SessionMessageTable.id, id))
      .get()
      .pipe(
        Effect.orDie,
        Effect.flatMap((row) => (row ? Effect.succeed(row.seq) : Effect.die(new Error(`Not projected: ${id}`)))),
      )
  const replay = Effect.gen(function* () {
    const recorded = yield* db
      .select()
      .from(EventTable)
      .where(eq(EventTable.aggregate_id, sessionID))
      .orderBy(asc(EventTable.seq))
      .all()
      .pipe(Effect.orDie)
    yield* bus.remove(sessionID)
    yield* db.delete(InstructionStateTable).where(eq(InstructionStateTable.session_id, sessionID)).run()
    yield* db.delete(SessionInboxTable).where(eq(SessionInboxTable.session_id, sessionID)).run()
    yield* db.delete(SessionMessageTable).where(eq(SessionMessageTable.session_id, sessionID)).run()
    yield* Effect.forEach(
      recorded.map((event) => ({
        id: event.id,
        created: event.created,
        aggregateID: event.aggregate_id,
        seq: event.seq,
        type: event.type,
        data: event.data,
      })),
      (event) => bus.replay(event),
      { discard: true },
    )
  })
  return { db, ...forSession(sessionID), other: forSession(otherSessionID), seq, replay }
})

// DateTime values compare by their parts cache as well, so compare the instant instead.
const plain = (turn: SessionTurn.Current) => ({
  ...turn,
  options: turn.options && { ...turn.options, time: DateTime.toEpochMillis(turn.options.time) },
})

for (const { persist, it } of modes) {
  describe(`SessionTurn.current (persist: ${persist})`, () => {
    it.effect("reports nothing for a session with no history", () =>
      Effect.gen(function* () {
        const s = yield* harness

        expect(yield* s.current).toEqual({ boundary: undefined, options: undefined, fallback: undefined, notices: {} })
      }),
    )

    it.effect("starts the first turn with the first input after the session began", () =>
      Effect.gen(function* () {
        const s = yield* harness
        const first = yield* s.admit("First", { turn: { maxSteps: 4 } })
        yield* s.promote("input")

        const turn = yield* s.current

        expect(turn.boundary).toBeUndefined()
        expect(turn.options).toMatchObject({ maxSteps: 4, seq: yield* s.seq(first.id) })
      }),
    )

    it.effect("keeps a queued prompt from inheriting the options or fallback of the turn before it", () =>
      Effect.gen(function* () {
        const s = yield* harness
        const first = yield* s.admit("A", { turn: { maxSteps: 1 } })
        yield* s.promote("input")
        yield* s.notice("fallback", { model: backup })
        yield* s.notice("stop-hook")
        expect(yield* s.current).toMatchObject({
          options: { maxSteps: 1, seq: yield* s.seq(first.id) },
          fallback: backup,
          notices: { "stop-hook": 1, fallback: 1 },
        })

        const queued = yield* s.admit("B", { delivery: "queue" })
        expect(yield* s.promote("input")).toEqual({ delivered: 1, user: true })

        expect(yield* s.current).toEqual({
          boundary: yield* s.seq(queued.id),
          options: undefined,
          fallback: undefined,
          notices: {},
        })
      }),
    )

    it.effect("applies the options a queued prompt brings to the turn it starts", () =>
      Effect.gen(function* () {
        const s = yield* harness
        yield* s.admit("A", { turn: { maxSteps: 1 } })
        yield* s.promote("input")
        const queued = yield* s.admit("B", { delivery: "queue", turn: { maxCost: Money.USD.make(2) } })
        yield* s.promote("input")

        expect(yield* s.current).toMatchObject({
          boundary: yield* s.seq(queued.id),
          options: { maxCost: 2, seq: yield* s.seq(queued.id) },
        })
        expect((yield* s.current).options).not.toHaveProperty("maxSteps")
      }),
    )

    it.effect("starts a turn at each queued prompt, one at a time, and lets steers join the turn in progress", () =>
      Effect.gen(function* () {
        const s = yield* harness
        yield* s.admit("A")
        const first = yield* s.admit("Queue first", { delivery: "queue", turn: { maxSteps: 2 } })
        const second = yield* s.admit("Queue second", { delivery: "queue", turn: { maxSteps: 9 } })

        yield* s.promote("input")
        expect((yield* s.current).boundary).toBeUndefined()

        yield* s.promote("input")
        expect(yield* s.current).toMatchObject({ boundary: yield* s.seq(first.id), options: { maxSteps: 2 } })

        const steer = yield* s.admit("Steer")
        yield* s.promote("steer")
        expect(yield* s.seq(steer.id)).toBeGreaterThan(yield* s.seq(first.id))
        expect(yield* s.current).toMatchObject({ boundary: yield* s.seq(first.id), options: { maxSteps: 2 } })

        yield* s.promote("input")
        expect(yield* s.current).toMatchObject({ boundary: yield* s.seq(second.id), options: { maxSteps: 9 } })
      }),
    )

    it.effect("moves the options window to a steer that carries options, and replaces the options whole", () =>
      Effect.gen(function* () {
        const s = yield* harness
        yield* s.admit("A", { turn: { maxSteps: 1, maxTokens: 500 } })
        yield* s.promote("input")
        yield* TestClock.adjust("5 seconds")
        const steer = yield* s.admit("Steer", { turn: { maxCost: Money.USD.make(2) } })
        yield* s.promote("steer")

        const moved = yield* s.current
        expect(moved.options).toEqual({
          maxCost: Money.USD.make(2),
          seq: yield* s.seq(steer.id),
          time: expect.anything(),
        })
        expect(DateTime.toEpochMillis(moved.options!.time)).toBe(5_000)

        // A steer without options leaves the window where the last one put it.
        yield* TestClock.adjust("5 seconds")
        yield* s.admit("Plain steer")
        yield* s.promote("steer")
        expect(plain(yield* s.current).options).toMatchObject({
          maxCost: 2,
          seq: moved.options?.seq,
          time: 5_000,
        })

        // An empty set of options is still options: it lifts the limits set before it.
        const lifted = yield* s.admit("Lift the limits", { turn: {} })
        yield* s.promote("steer")
        expect(plain(yield* s.current).options).toEqual({ seq: yield* s.seq(lifted.id), time: 10_000 })
      }),
    )

    it.effect("starts a new turn at an idle marker, and the next prompt's options are the turn's own", () =>
      Effect.gen(function* () {
        const s = yield* harness
        yield* s.admit("A", { turn: { maxSteps: 1 } })
        yield* s.promote("input")
        yield* s.notice("fallback", { model: backup })
        yield* s.notice("stop-hook")
        yield* s.idle

        const afterIdle = yield* s.current
        expect(afterIdle).toMatchObject({ options: undefined, fallback: undefined, notices: {} })
        expect(afterIdle.boundary).toBeDefined()

        const next = yield* s.admit("C", { turn: { maxSteps: 7 } })
        yield* s.promote("input")
        expect(yield* s.current).toMatchObject({
          boundary: afterIdle.boundary,
          options: { maxSteps: 7, seq: yield* s.seq(next.id) },
        })
      }),
    )

    it.effect("starts a turn at a queue-delivered synthetic, and never at a steered or runner-recorded one", () =>
      Effect.gen(function* () {
        const s = yield* harness
        yield* s.admit("A", { turn: { maxSteps: 3 } })
        yield* s.promote("input")
        yield* s.notice("stop-hook")
        yield* s.admitSynthetic("Background work finished", "steer")
        yield* s.promote("steer")
        expect(yield* s.current).toMatchObject({
          boundary: undefined,
          options: { maxSteps: 3 },
          notices: { "stop-hook": 1 },
        })

        const queued = yield* s.admitSynthetic("Later work finished", "queue")
        yield* s.promote("input")

        // The notice began the turn, not a prompt, so the turn continues the limits of the one before it.
        expect(yield* s.current).toMatchObject({
          boundary: yield* s.seq(queued.id),
          options: { maxSteps: 3 },
          fallback: undefined,
          notices: {},
        })
      }),
    )

    it.effect("counts notices by kind from the boundary, and starts the counts again at each boundary", () =>
      Effect.gen(function* () {
        const s = yield* harness
        yield* s.admit("A")
        yield* s.promote("input")
        yield* s.notice("stop-hook")
        yield* s.notice("output-limit")
        yield* s.notice("stop-hook")
        yield* s.notice("output-escalation")
        yield* s.notice("stop-hook")
        expect((yield* s.current).notices).toEqual({ "stop-hook": 3, "output-limit": 1, "output-escalation": 1 })

        yield* s.admit("B", { delivery: "queue" })
        yield* s.promote("input")
        expect((yield* s.current).notices).toEqual({})
        yield* s.notice("stop-hook")
        expect((yield* s.current).notices).toEqual({ "stop-hook": 1 })

        yield* s.idle
        expect((yield* s.current).notices).toEqual({})
        yield* s.notice("output-limit")
        expect((yield* s.current).notices).toEqual({ "output-limit": 1 })
      }),
    )

    it.effect("counts only notices whose kind is text", () =>
      Effect.gen(function* () {
        const s = yield* harness
        yield* s.admit("A")
        yield* s.promote("input")
        yield* s.notice("stop-hook")
        yield* s.notice(7)
        yield* s.notice(null)
        yield* s.notice({ kind: "stop-hook" })
        yield* s.notice(["stop-hook"])
        yield* s.notice(undefined)
        yield* s.notice(true)

        expect((yield* s.current).notices).toEqual({ "stop-hook": 1 })
      }),
    )

    // FU-M1-081: a message a client admits (Session.synthetic, the HTTP endpoint or a plugin) is projected with a delivery;
    // only the runner's own notices carry none, and only those set the turn's fallback or use up its counts.
    const clientNotices: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ["fallback", { model: backup }],
      ["stop-hook", {}],
      ["output-limit", {}],
      ["output-escalation", {}],
    ]
    for (const [kind, extra] of clientNotices)
      for (const delivery of ["steer", "queue"] as const)
        it.effect(`ignores a ${kind} notice that a client admits with ${delivery}, and counts the runner's`, () =>
          Effect.gen(function* () {
            const s = yield* harness
            yield* s.admit("A")
            yield* s.promote("input")
            yield* s.admitSynthetic("From a client", delivery, { notice: kind, ...extra })
            expect(yield* s.promote("input")).toEqual({ delivered: 1, user: false })

            expect(yield* s.current).toMatchObject({ fallback: undefined, notices: {} })

            // Control: the same notice, recorded the way the runner records it.
            yield* s.notice(kind, extra)
            expect(yield* s.current).toMatchObject({
              fallback: kind === "fallback" ? backup : undefined,
              notices: { [kind]: 1 },
            })
          }),
        )

    it.effect("keeps kinds named like prototype members as plain counts", () =>
      Effect.gen(function* () {
        const s = yield* harness
        yield* s.admit("A")
        yield* s.promote("input")
        yield* s.notice("__proto__")
        yield* s.notice("constructor")
        yield* s.notice("constructor")

        const notices = (yield* s.current).notices

        expect(Object.keys(notices).toSorted()).toEqual(["__proto__", "constructor"])
        expect(Object.getOwnPropertyDescriptor(notices, "__proto__")?.value).toBe(1)
        expect(Object.getOwnPropertyDescriptor(notices, "constructor")?.value).toBe(2)
      }),
    )

    it.effect("reads a kind the turn holds none of as absent, whatever its name, even in a turn without notices", () =>
      Effect.gen(function* () {
        const s = yield* harness
        yield* s.admit("A")
        yield* s.promote("input")
        const bare = (yield* s.current).notices
        yield* s.notice("stop-hook")
        const counted = (yield* s.current).notices

        for (const notices of [bare, counted]) {
          expect(Object.getPrototypeOf(notices)).toBeNull()
          for (const kind of ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__", "output-limit"]) {
            expect(kind in notices).toBe(false)
            expect(notices[kind]).toBeUndefined()
          }
        }
        expect(counted["stop-hook"]).toBe(1)
      }),
    )

    it.effect("names the model of the latest fallback notice in the turn", () =>
      Effect.gen(function* () {
        const s = yield* harness
        yield* s.admit("A")
        yield* s.promote("input")
        yield* s.notice("fallback", { model: backup })
        expect((yield* s.current).fallback).toEqual(backup)

        yield* s.notice("fallback", { model: spare })
        expect((yield* s.current).fallback).toEqual(spare)
      }),
    )

    it.effect("clears the fallback when the session switches model afterwards, and not before", () =>
      Effect.gen(function* () {
        const s = yield* harness
        yield* s.admit("A")
        yield* s.promote("input")
        yield* s.switchModel(primary)
        yield* s.notice("fallback", { model: backup })
        expect((yield* s.current).fallback).toEqual(backup)

        yield* s.switchModel(spare)
        expect((yield* s.current).fallback).toBeUndefined()

        yield* s.notice("fallback", { model: backup })
        expect((yield* s.current).fallback).toEqual(backup)
      }),
    )

    it.effect("reads no fallback from a notice that does not name a model it can read", () =>
      Effect.gen(function* () {
        const s = yield* harness
        yield* s.admit("A")
        yield* s.promote("input")
        yield* s.notice("fallback", { model: backup })
        const malformed: ReadonlyArray<Record<string, unknown>> = [
          {},
          { model: "provider/backup" },
          { model: { id: "backup" } },
          { model: { id: 1, providerID: "provider" } },
          { model: null },
        ]

        for (const extra of malformed) {
          yield* s.notice("fallback", extra)
          // The latest notice decides: an older, readable one is not brought back.
          expect((yield* s.current).fallback).toBeUndefined()
        }
        expect((yield* s.current).notices).toEqual({ fallback: 1 + malformed.length })
      }),
    )

    it.effect("treats messages projected before delivery was recorded as steers", () =>
      Effect.gen(function* () {
        const s = yield* harness
        const first = yield* s.admit("A", { turn: { maxSteps: 1 } })
        yield* s.promote("input")
        const queued = yield* s.admit("B", { delivery: "queue" })
        yield* s.promote("input")
        expect((yield* s.current).boundary).toBe(yield* s.seq(queued.id))

        yield* s.db.run(sql`update session_message set data = json_remove(data, '$.delivery') where id = ${queued.id}`)

        expect(yield* s.current).toMatchObject({
          boundary: undefined,
          options: { maxSteps: 1, seq: yield* s.seq(first.id) },
        })
      }),
    )

    it.effect("fails when the prompt that carries the options cannot be read", () =>
      Effect.gen(function* () {
        const s = yield* harness
        const first = yield* s.admit("A", { turn: { maxSteps: 1 } })
        yield* s.promote("input")
        yield* s.db.run(
          sql`update session_message set data = json_set(data, '$.turn', json('{"maxSteps":0}')) where id = ${first.id}`,
        )

        const error = yield* s.current.pipe(Effect.flip)

        expect(error._tag).toBe("Session.MessageDecodeError")
      }),
    )

    it.effect("reads only the session it is asked about, however much newer the other session's history is", () =>
      Effect.gen(function* () {
        const s = yield* harness
        yield* s.admit("A", { turn: { maxSteps: 1 } })
        yield* s.promote("input")
        yield* s.idle
        yield* s.admit("B", { turn: { maxSteps: 5 } })
        yield* s.promote("input")
        yield* s.notice("fallback", { model: backup })
        yield* s.notice("stop-hook")

        // Every kind of row the read looks for, in a session whose sequence numbers run well ahead of the first one's.
        for (const _ of Array.from({ length: 8 })) yield* s.other.notice("padding")
        yield* s.other.admit("Other", { turn: { maxTokens: 10 } })
        yield* s.other.promote("input")
        yield* s.other.notice("fallback", { model: spare })
        yield* s.other.switchModel(primary)
        yield* s.other.idle
        const queued = yield* s.other.admit("Other queued", { delivery: "queue", turn: { maxCost: Money.USD.make(9) } })
        yield* s.other.promote("input")
        yield* s.other.notice("stop-hook")
        yield* s.other.notice("stop-hook")
        yield* s.other.notice("fallback", { model: spare })
        yield* s.other.switchModel(backup)
        yield* s.other.notice("fallback", { model: spare })

        expect((yield* s.current).notices).toEqual({ fallback: 1, "stop-hook": 1 })
        expect(yield* s.current).toMatchObject({ options: { maxSteps: 5 }, fallback: backup })
        expect(yield* s.other.current).toMatchObject({
          boundary: yield* s.seq(queued.id),
          options: { maxCost: 9 },
          fallback: spare,
          notices: { "stop-hook": 2, fallback: 2 },
        })
      }),
    )

    if (persist)
    it.effect("gives the same answer after the projection is rebuilt from the recorded events", () =>
      Effect.gen(function* () {
        const s = yield* harness
        yield* s.admit("A", { turn: { maxSteps: 1 } })
        yield* s.promote("input")
        yield* s.notice("stop-hook")
        yield* s.idle
        yield* TestClock.adjust("3 seconds")
        yield* s.admit("B", { delivery: "queue", turn: { maxSteps: 2, fallbackModel: backup } })
        yield* s.promote("input")
        yield* s.notice("fallback", { model: backup })
        yield* s.notice("output-limit")
        yield* s.notice("stop-hook")
        yield* s.notice("output-escalation")
        yield* TestClock.adjust("3 seconds")
        yield* s.admit("Steer", { turn: { maxCost: Money.USD.make(1.5) } })
        yield* s.promote("steer")
        yield* s.switchModel(primary)
        yield* s.notice("fallback", { model: spare })
        yield* s.admitSynthetic("Steered completion", "steer")
        yield* s.promote("steer")

        const before = yield* s.current
        expect(before.boundary).toBeDefined()
        expect(before.options).toMatchObject({ maxCost: Money.USD.make(1.5) })
        expect(before.options).not.toHaveProperty("maxSteps")
        expect(before.fallback).toEqual(spare)
        expect(before.notices).toEqual({ fallback: 2, "output-limit": 1, "stop-hook": 1, "output-escalation": 1 })

        yield* s.replay

        expect(plain(yield* s.current)).toEqual(plain(before))
      }),
    )
  })

  describe(`SessionTurn.usage (persist: ${persist})`, () => {
    const childID = Session.ID.make("ses_turn_child")
    const grandchildID = Session.ID.make("ses_turn_grandchild")
    const strangerID = Session.ID.make("ses_turn_stranger")
    const noTokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }

    // A response, written the way the runner writes one: started, then ended, at `at` milliseconds.
    const respond = (
      id: Session.ID,
      at: number,
      spend: { cost?: number; tokens?: typeof noTokens; finish?: "stop" | "tool-calls" | "error" | "length" | "content-filter" } = {},
    ) =>
      Effect.gen(function* () {
        const bus = yield* Bus.Service
        const assistantMessageID = SessionMessage.ID.create()
        yield* bus.publish(SessionEvent.Step.Started, {
          sessionID: id,
          assistantMessageID,
          agent: Agent.ID.make("build"),
          model: primary,
          started: at,
        })
        yield* bus.publish(SessionEvent.Step.Ended, {
          sessionID: id,
          assistantMessageID,
          finish: spend.finish ?? "stop",
          cost: Money.USD.make(spend.cost ?? 1),
          tokens: spend.tokens ?? { input: 10, output: 4, reasoning: 2, cache: { read: 100, write: 8 } },
        })
        return assistantMessageID
      })
    // A response that failed mid-stream: started, then failed with no usage, so the row carries no cost.
    const respondFailed = (id: Session.ID, at: number) =>
      Effect.gen(function* () {
        const bus = yield* Bus.Service
        const assistantMessageID = SessionMessage.ID.create()
        yield* bus.publish(SessionEvent.Step.Started, {
          sessionID: id,
          assistantMessageID,
          agent: Agent.ID.make("build"),
          model: primary,
          started: at,
        })
        yield* bus.publish(SessionEvent.Step.Failed, {
          sessionID: id,
          assistantMessageID,
          error: { type: "provider.transport", message: "Disconnected" },
        })
      })
    const record = (id: Session.ID, source: "title" | "compaction", cost: number) =>
      Effect.gen(function* () {
        const bus = yield* Bus.Service
        yield* bus.publish(SessionEvent.UsageRecorded, {
          sessionID: id,
          source,
          cost: Money.USD.make(cost),
          tokens: { input: 5, output: 3, reasoning: 1, cache: { read: 50, write: 2 } },
        })
      })
    const children = Effect.gen(function* () {
      const { db } = yield* Database.Service
      yield* db
        .insert(SessionTable)
        .values(
          [
            [childID, sessionID],
            [grandchildID, childID],
            [strangerID, otherSessionID],
          ].map(([id, parent_id]) => ({
            id: id!,
            parent_id,
            project_id: Project.ID.global,
            slug: id!,
            directory: "/project",
            title: "child",
            version: "test",
          })),
        )
        .run()
    })
    const since = (turn: SessionTurn.Current) => ({ seq: turn.options!.seq, time: turn.options!.time })

    it.effect("sums responses and usage records after the window and leaves earlier turns out", () =>
      Effect.gen(function* () {
        const s = yield* harness
        yield* s.admit("Earlier", { turn: { maxSteps: 9 } })
        yield* s.promote("input")
        yield* respond(sessionID, 1_000, { cost: 100 })
        yield* record(sessionID, "compaction", 100)
        yield* s.idle
        yield* s.admit("Now", { delivery: "queue", turn: { maxSteps: 9 } })
        yield* s.promote("input")
        yield* respond(sessionID, 2_000, { cost: 1, finish: "tool-calls" })
        yield* respond(sessionID, 2_100, { cost: 2, finish: "length" })
        yield* respond(sessionID, 2_200, { cost: 4, finish: "content-filter" })
        yield* respond(sessionID, 2_300, { cost: 8 })
        // A mid-stream failure is no step, but what it spent still counts.
        yield* respond(sessionID, 2_400, { cost: 16, finish: "error" })
        yield* record(sessionID, "compaction", 32)
        yield* record(sessionID, "title", 64)
        yield* respond(otherSessionID, 2_500, { cost: 1_000 })

        const turn = yield* s.current

        // Per response: input 10 + cache write 8 + output 4 + reasoning 2, and 5 + 2 + 3 + 1 per record. Cache reads never
        // count toward `tokens`; the breakdown by kind holds them.
        expect(yield* SessionTurn.usage(s.db, sessionID, since(turn))).toEqual({
          steps: 4,
          cost: 1 + 2 + 4 + 8 + 16 + 32 + 64,
          tokens: 5 * 24 + 2 * 11,
          breakdown: {
            input: 5 * 10 + 2 * 5,
            output: 5 * 4 + 2 * 3,
            reasoning: 5 * 2 + 2 * 1,
            cache: { read: 5 * 100 + 2 * 50, write: 5 * 8 + 2 * 2 },
          },
        })
      }),
    )

    it.effect("includes a subagent and its own subagents created inside the window, and nothing before it", () =>
      Effect.gen(function* () {
        const s = yield* harness
        yield* children
        yield* TestClock.adjust("1 second")
        yield* s.admit("Now", { turn: { maxSteps: 9 } })
        yield* s.promote("input")
        // A subagent that was already running spends before this turn began.
        yield* respond(childID, 500, { cost: 1_000 })
        const turn = yield* s.current
        yield* respond(sessionID, 1_000, { cost: 1 })
        yield* respond(childID, 1_500, { cost: 2 })
        yield* respond(grandchildID, 1_600, { cost: 4 })
        yield* record(grandchildID, "title", 8)
        yield* respond(strangerID, 1_700, { cost: 1_000 })

        // A subagent's responses are no steps of this Session.
        expect(yield* SessionTurn.usage(s.db, sessionID, since(turn))).toEqual({
          steps: 1,
          cost: 1 + 2 + 4 + 8,
          tokens: 24 * 3 + 11,
          breakdown: { input: 3 * 10 + 5, output: 3 * 4 + 3, reasoning: 3 * 2 + 1, cache: { read: 3 * 100 + 50, write: 3 * 8 + 2 } },
        })
      }),
    )

    // D3: a stored row with no usage (written before the runner estimated it) counts as what it recorded, and a cost
    // limit counts on instead of refusing the turn.
    it.effect("counts a subagent's response stored with no usage as recorded", () =>
      Effect.gen(function* () {
        const s = yield* harness
        yield* children
        yield* s.admit("Now", { turn: { maxCost: Money.USD.make(5) } })
        yield* s.promote("input")
        const turn = yield* s.current
        yield* respond(sessionID, 1_000)

        yield* respond(childID, 1_100, { cost: 0, tokens: noTokens })
        const spent = yield* SessionTurn.usage(s.db, sessionID, since(turn))
        expect(spent).toMatchObject({ cost: 1, tokens: 24 })
        expect(SessionTurn.exceeded({ maxCost: Money.USD.make(5) }, spent)).toBeUndefined()
      }),
    )

    // What a side query, a retried attempt or a generation records: the same tokens as a usage record.
    const sideQuery = (id: Session.ID, cost: number, tokens = { input: 5, output: 3, reasoning: 1, cache: { read: 50, write: 2 } }) =>
      Effect.gen(function* () {
        const bus = yield* Bus.Service
        yield* bus.publish(SessionEvent.SideQueryRecorded, {
          sessionID: id,
          purpose: "webfetch.summarize",
          cost: Money.USD.make(cost),
          tokens,
        })
      })
    // A response that called a tool, so it is a step whatever else follows it.
    const respondWithTool = (id: Session.ID, at: number, finish: "length" | "tool-calls", cost = 1) =>
      Effect.gen(function* () {
        const bus = yield* Bus.Service
        const assistantMessageID = SessionMessage.ID.create()
        yield* bus.publish(SessionEvent.Step.Started, {
          sessionID: id,
          assistantMessageID,
          agent: Agent.ID.make("build"),
          model: primary,
          started: at,
        })
        yield* bus.publish(SessionEvent.Tool.Input.Started, {
          sessionID: id,
          assistantMessageID,
          id: `call-${at}`,
          name: "echo",
        })
        yield* bus.publish(SessionEvent.Step.Ended, {
          sessionID: id,
          assistantMessageID,
          finish,
          cost: Money.USD.make(cost),
          tokens: { input: 10, output: 4, reasoning: 2, cache: { read: 100, write: 8 } },
        })
      })

    // FU-M2-018: side-query spend counts toward the turn, in the Session and in its subagents.
    it.effect("counts a side query's spend and leaves out one from before the prompt", () =>
      Effect.gen(function* () {
        const s = yield* harness
        yield* children
        yield* sideQuery(sessionID, 100)
        yield* sideQuery(childID, 100)
        yield* TestClock.adjust("1 second")
        yield* s.admit("Now", { turn: { maxCost: Money.USD.make(0.01), maxTokens: 10 } })
        yield* s.promote("input")
        const turn = yield* s.current
        yield* TestClock.adjust("1 second")
        yield* sideQuery(sessionID, 0.02)
        yield* sideQuery(childID, 0.04)
        yield* sideQuery(strangerID, 1_000)

        const spent = yield* SessionTurn.usage(s.db, sessionID, since(turn))
        expect(spent.cost).toBeCloseTo(0.06)
        expect(spent.tokens).toBe(22)
        expect(SessionTurn.exceeded({ maxCost: Money.USD.make(0.05) }, spent)?.type).toBe("limit.cost")
        expect(SessionTurn.exceeded({ maxTokens: 22 }, spent)?.type).toBe("limit.tokens")
        expect(SessionTurn.exceeded({ maxCost: Money.USD.make(0.07), maxTokens: 23 }, spent)).toBeUndefined()
      }),
    )

    // FU-M2-110 (D2): a record with tokens and a cost of zero came from a free model (its catalog entry has zero rates),
    // since a model with no entry is priced where it is resolved, so it counts as zero and its tokens count in full.
    it.effect("counts a side query that carried tokens and no cost at a cost of zero", () =>
      Effect.gen(function* () {
        const s = yield* harness
        yield* s.admit("Now", { turn: { maxCost: Money.USD.make(5), maxTokens: 500 } })
        yield* s.promote("input")
        const turn = yield* s.current
        yield* sideQuery(sessionID, 0)

        const spent = yield* SessionTurn.usage(s.db, sessionID, since(turn))
        expect(spent).toMatchObject({ cost: 0, tokens: 11 })
        expect(SessionTurn.exceeded({ maxCost: Money.USD.make(5), maxTokens: 500 }, spent)).toBeUndefined()
        expect(SessionTurn.exceeded({ maxTokens: 11 }, spent)?.type).toBe("limit.tokens")
      }),
    )

    // FU-M2-078: a cut-off that its escalation or a resume continues is part of one logical step.
    it.effect("counts an escalated cut-off as part of its step and still counts what it cost", () =>
      Effect.gen(function* () {
        const s = yield* harness
        yield* s.admit("Now", { turn: { maxSteps: 1 } })
        yield* s.promote("input")
        const turn = yield* s.current
        const cutOff = yield* respond(sessionID, 1_000, { cost: 1, finish: "length" })
        yield* s.notice("output-escalation", { replaces: cutOff })
        yield* respond(sessionID, 2_000, { cost: 2 })

        expect(yield* SessionTurn.usage(s.db, sessionID, since(turn))).toMatchObject({ steps: 1, cost: 3 })
      }),
    )

    const logicalSteps: ReadonlyArray<
      readonly [string, (s: Effect.Success<typeof harness>) => Effect.Effect<void, unknown, Bus.Service>, number]
    > = [
      [
        "a text-only cut-off and its resume",
        (s) =>
          Effect.gen(function* () {
            yield* respond(sessionID, 1_000, { finish: "length" })
            yield* s.notice("output-limit")
            yield* respond(sessionID, 2_000)
          }),
        1,
      ],
      [
        "three resumes in a row",
        (s) =>
          Effect.gen(function* () {
            yield* respond(sessionID, 1_000, { finish: "length" })
            yield* s.notice("output-limit")
            yield* respond(sessionID, 2_000, { finish: "length" })
            yield* s.notice("output-limit")
            yield* respond(sessionID, 3_000, { finish: "length" })
            yield* s.notice("output-limit")
            yield* respond(sessionID, 4_000)
          }),
        1,
      ],
      [
        "a cut-off that called a tool",
        (s) =>
          Effect.gen(function* () {
            yield* respondWithTool(sessionID, 1_000, "length")
            yield* s.notice("output-limit")
            yield* respond(sessionID, 2_000)
          }),
        2,
      ],
      [
        "a cut-off at the cap, which nothing continues",
        () => respond(sessionID, 1_000, { finish: "length" }),
        1,
      ],
      [
        "an overload retry that left a failed response",
        () =>
          Effect.gen(function* () {
            yield* respondFailed(sessionID, 1_000)
            yield* respond(sessionID, 2_000)
          }),
        1,
      ],
    ]
    for (const [name, spend, steps] of logicalSteps)
      it.effect(`counts ${name} as ${steps} ${steps === 1 ? "step" : "steps"}`, () =>
        Effect.gen(function* () {
          const s = yield* harness
          yield* s.admit("Now", { turn: { maxSteps: 9 } })
          yield* s.promote("input")
          const turn = yield* s.current
          yield* spend(s)

          expect((yield* SessionTurn.usage(s.db, sessionID, since(turn))).steps).toBe(steps)
        }),
      )

    // FU-M1-081: only a notice the runner recorded continues a cut-off reply into the same step.
    for (const kind of ["output-limit", "output-escalation"])
      for (const delivery of ["steer", "queue"] as const)
        it.effect(`does not merge the next response into a cut-off step for a ${kind} notice a client admits with ${delivery}`, () =>
          Effect.gen(function* () {
            const s = yield* harness
            yield* s.admit("Now", { turn: { maxSteps: 9 } })
            yield* s.promote("input")
            const turn = yield* s.current
            yield* respond(sessionID, 1_000, { finish: "length" })
            yield* s.admitSynthetic("From a client", delivery, { notice: kind })
            yield* s.promote("input")
            yield* respond(sessionID, 2_000)

            expect((yield* SessionTurn.usage(s.db, sessionID, since(turn))).steps).toBe(2)

            // Control: the same notice, recorded by the runner, makes the two responses one step.
            yield* s.idle
            yield* s.admit("Again", { delivery: "queue", turn: { maxSteps: 9 } })
            yield* s.promote("input")
            const again = yield* s.current
            yield* respond(sessionID, 3_000, { finish: "length" })
            yield* s.notice(kind)
            yield* respond(sessionID, 4_000)
            expect((yield* SessionTurn.usage(s.db, sessionID, since(again))).steps).toBe(1)
          }),
        )

    it.effect("leaves the response the runner is about to continue out of the steps", () =>
      Effect.gen(function* () {
        const s = yield* harness
        yield* s.admit("Now", { turn: { maxSteps: 9 } })
        yield* s.promote("input")
        const turn = yield* s.current
        const cutOff = yield* respond(sessionID, 1_000, { finish: "length" })

        expect((yield* SessionTurn.usage(s.db, sessionID, since(turn))).steps).toBe(1)
        expect((yield* SessionTurn.usage(s.db, sessionID, since(turn), cutOff)).steps).toBe(0)
      }),
    )

    // FU-M2-113: a response counts from the moment the provider reported it, once.
    it.effect("counts a reported response whose step has not ended, and not again once it has", () =>
      Effect.gen(function* () {
        const s = yield* harness
        yield* s.admit("Now", { turn: { maxCost: Money.USD.make(100) } })
        yield* s.promote("input")
        const turn = yield* s.current
        const bus = yield* Bus.Service
        const assistantMessageID = SessionMessage.ID.create()
        yield* bus.publish(SessionEvent.Step.Started, {
          sessionID,
          assistantMessageID,
          agent: Agent.ID.make("build"),
          model: primary,
          started: 1_000,
        })
        SessionTurn.reportStep(sessionID, assistantMessageID, {
          cost: Money.USD.make(7),
          tokens: { input: 10, output: 4, reasoning: 2, cache: { read: 100, write: 8 } },
        })
        yield* Effect.gen(function* () {
          // The open step's tokens reach the breakdown by kind too. Mutation: leave a kind of the open step out.
          expect(yield* SessionTurn.usage(s.db, sessionID, since(turn))).toMatchObject({
            cost: 7,
            tokens: 24,
            breakdown: { input: 10, output: 4, reasoning: 2, cache: { read: 100, write: 8 } },
          })

          yield* bus.publish(SessionEvent.Step.Ended, {
            sessionID,
            assistantMessageID,
            finish: "tool-calls",
            cost: Money.USD.make(7),
            tokens: { input: 10, output: 4, reasoning: 2, cache: { read: 100, write: 8 } },
          })
          // The step has ended but the table has not been cleared yet: the row now carries it.
          expect(yield* SessionTurn.usage(s.db, sessionID, since(turn))).toMatchObject({ cost: 7, tokens: 24 })
        }).pipe(Effect.ensuring(Effect.sync(() => SessionTurn.settleStep(sessionID, assistantMessageID))))
        expect(yield* SessionTurn.usage(s.db, sessionID, since(turn))).toMatchObject({ cost: 7, tokens: 24 })
      }),
    )

    it.effect("counts a subagent's check against the parent's reported but unended step", () =>
      Effect.gen(function* () {
        const s = yield* harness
        yield* s.admit("Now", { turn: { maxCost: Money.USD.make(5) } })
        yield* s.promote("input")
        yield* children
        const bus = yield* Bus.Service
        const assistantMessageID = SessionMessage.ID.create()
        yield* bus.publish(SessionEvent.Step.Started, {
          sessionID,
          assistantMessageID,
          agent: Agent.ID.make("build"),
          model: primary,
          started: 1_000,
        })
        // The child has no turn of its own; its parent's turn limits it.
        expect(yield* SessionTurn.ancestorLimit(s.db, childID)).toBeUndefined()
        SessionTurn.reportStep(sessionID, assistantMessageID, {
          cost: Money.USD.make(7),
          tokens: { input: 10, output: 4, reasoning: 2, cache: { read: 100, write: 8 } },
        })
        const limit = yield* SessionTurn.ancestorLimit(s.db, childID).pipe(
          Effect.ensuring(Effect.sync(() => SessionTurn.settleStep(sessionID, assistantMessageID))),
        )

        expect(limit?.type).toBe("limit.cost")
        expect(yield* SessionTurn.ancestorLimit(s.db, childID)).toBeUndefined()
      }),
    )

    // An open step counts what was reported for it. The runner reports an estimate for a response with no usage
    // (session-runner.test.ts, `a response with no tokens counts its estimate`), so a report of zeros is a free response
    // and a subagent's limit check goes on.
    for (const [name, turnOptions] of [
      ["cost", { maxCost: Money.USD.make(5) }],
      ["token", { maxTokens: 1_000 }],
    ] as const)
      it.effect(`does not refuse a subagent under the parent's ${name} limit while a step reported as free is open`, () =>
        Effect.gen(function* () {
          const s = yield* harness
          yield* s.admit("Now", { turn: turnOptions })
          yield* s.promote("input")
          yield* children
          const bus = yield* Bus.Service
          const assistantMessageID = SessionMessage.ID.create()
          yield* bus.publish(SessionEvent.Step.Started, {
            sessionID,
            assistantMessageID,
            agent: Agent.ID.make("build"),
            model: primary,
            started: 1_000,
          })
          SessionTurn.reportStep(sessionID, assistantMessageID, { cost: Money.USD.make(0), tokens: noTokens })
          const limit = yield* SessionTurn.ancestorLimit(s.db, childID).pipe(
            Effect.ensuring(Effect.sync(() => SessionTurn.settleStep(sessionID, assistantMessageID))),
          )

          expect(limit).toBeUndefined()
        }),
      )

    // Rows stored before the upgrade with a cost of zero count as recorded: a cost limit goes on counting.
    const zeroSpend: ReadonlyArray<
      [string, (id: Session.ID) => Effect.Effect<void, unknown, Bus.Service>]
    > = [
      ["a response with tokens and a cost of zero", (id) => respond(id, 1_100, { cost: 0 })],
      ["a failed response with no recorded cost", (id) => respondFailed(id, 1_100)],
      ["a usage record with tokens and a cost of zero", (id) => record(id, "title", 0)],
    ]
    for (const [name, spend] of zeroSpend)
      for (const where of ["the session", "a subagent"] as const)
        it.effect(`counts ${name} in ${where} as recorded`, () =>
          Effect.gen(function* () {
            const s = yield* harness
            yield* children
            yield* s.admit("Now", { turn: { maxCost: Money.USD.make(5) } })
            yield* s.promote("input")
            const turn = yield* s.current
            yield* respond(sessionID, 1_000)

            yield* spend(where === "the session" ? sessionID : childID)
            const spent = yield* SessionTurn.usage(s.db, sessionID, since(turn))
            expect(spent.cost).toBe(1)
            expect(SessionTurn.exceeded({ maxCost: Money.USD.make(5) }, spent)).toBeUndefined()
            expect(SessionTurn.exceeded({ maxCost: Money.USD.make(1) }, spent)?.type).toBe("limit.cost")
          }),
        )

    // FU-M2-088: a wake-up finds the turn it continues in a bounded number of reads, however many wake-ups came between.
    const counted = (db: Database.Interface["db"]) => {
      const calls = { reads: 0 }
      const proxy = new Proxy(db, {
        get(target, key) {
          const value: unknown = target[key as keyof typeof target]
          if (typeof value !== "function") return value
          return (...args: unknown[]) => {
            calls.reads += 1
            return (value as (...inner: unknown[]) => unknown).apply(target, args)
          }
        },
      })
      return { db: proxy, calls }
    }
    for (const delivery of ["steer", "queue"] as const)
      it.effect(`reads the options of a ${delivery} wake-up in the same reads after 5 or 60 wake-up turns`, () =>
        Effect.gen(function* () {
          const s = yield* harness
          yield* s.admit("A", { turn: { maxSteps: 3 } })
          yield* s.promote("input")
          yield* s.idle
          const reads: number[] = []
          let done = 0
          for (const total of [5, 60]) {
            for (; done < total; done++) {
              yield* s.admitSynthetic(`Background ${done}`, delivery)
              yield* s.promote("input")
              yield* s.idle
            }
            yield* s.admitSynthetic("Last", delivery)
            yield* s.promote("input")
            const probe = counted(s.db)
            const turn = yield* SessionTurn.current(probe.db, sessionID)
            expect(turn.options).toMatchObject({ maxSteps: 3 })
            reads.push(probe.calls.reads)
            yield* s.idle
            done += 1
          }
          expect(reads[1]).toBe(reads[0]!)
        }),
        { timeout: CORE_STALL_LIMIT },
      )

    // FU-M2-098: a fresh prompt never inherits the spent limit of the turn before it, whatever waited beside it.
    for (const delivery of ["steer", "queue"] as const)
      it.effect(`gives a fresh prompt no options when a background notice waits ahead of it (${delivery})`, () =>
        Effect.gen(function* () {
          const s = yield* harness
          yield* s.admit("A", { turn: { maxSteps: 1 } })
          yield* s.promote("input")
          yield* respond(sessionID, 1_000)
          yield* s.idle
          yield* s.admitSynthetic("Background work finished", delivery)
          const fresh = yield* s.admit("Fresh", { delivery })
          yield* s.promote("input")
          if (delivery === "queue") yield* s.promote("input")

          const turn = yield* s.current
          expect(turn.options).toBeUndefined()
          expect(yield* s.seq(fresh.id)).toBeGreaterThanOrEqual(turn.boundary ?? Number.MAX_SAFE_INTEGER)
        }),
      )

    // The wake-up of a turn that ended at an idle marker continues that turn's limits, steered or queued alike.
    for (const delivery of ["steer", "queue"] as const)
      it.effect(`continues the limits of the turn before the idle marker for a ${delivery} wake-up`, () =>
        Effect.gen(function* () {
          const s = yield* harness
          yield* s.admit("A", { turn: { maxSteps: 3 } })
          yield* s.promote("input")
          yield* s.idle
          yield* s.admitSynthetic("Background work finished", delivery)
          yield* s.promote("input")

          expect((yield* s.current).options).toMatchObject({ maxSteps: 3 })
        }),
      )

    if (persist)
    it.effect("is the same after the session's events are replayed", () =>
      Effect.gen(function* () {
        const s = yield* harness
        yield* s.admit("Now", { turn: { maxSteps: 9 } })
        yield* s.promote("input")
        yield* respond(sessionID, 1_000, { cost: 3 })
        yield* record(sessionID, "compaction", 5)
        yield* respond(sessionID, 2_000, { cost: 7, finish: "error" })
        yield* respond(sessionID, 3_000, { cost: 11, finish: "tool-calls" })
        const turn = yield* s.current
        const before = yield* SessionTurn.usage(s.db, sessionID, since(turn))
        expect(before.steps).toBe(2)

        yield* s.replay

        const replayed = yield* s.current
        expect(replayed.options?.seq).toBe(turn.options?.seq)
        expect(yield* SessionTurn.usage(s.db, sessionID, since(replayed))).toEqual(before)
      }),
    )
  })
}

describe("SessionTurn.exceeded", () => {
  const spent = { steps: 2, cost: 3, tokens: 100 }
  const table: ReadonlyArray<readonly [string, SessionTurn.Options, SessionTurn.Usage, string | undefined]> = [
    ["no limit", {}, spent, undefined],
    ["under every limit", { maxSteps: 3, maxCost: Money.USD.make(4), maxTokens: 101 }, spent, undefined],
    ["steps reached", { maxSteps: 2 }, spent, "limit.steps"],
    ["cost reached", { maxCost: Money.USD.make(3) }, spent, "limit.cost"],
    ["tokens reached", { maxTokens: 100 }, spent, "limit.tokens"],
    ["cost limit, nothing spent", { maxCost: Money.USD.make(50) }, { steps: 0, cost: 0, tokens: 0 }, undefined],
  ]
  for (const [name, options, usage, type] of table)
    modes[0]!.it.effect(name, () =>
      Effect.sync(() => {
        expect(SessionTurn.exceeded(options, usage)?.type).toBe(type)
      }),
    )
})

// clients-ux-26 part 1. `exceeded` loses its `priced` argument (FU-M2-110, D2): a limit check takes the turn's options
// and what it spent, and an unpriced model is priced where it is resolved instead of refused.
const exceeded = SessionTurn.exceeded as (
  options: SessionTurn.Options,
  spent: SessionTurn.Usage,
) => ReturnType<typeof SessionTurn.exceeded>
const turnTokens = { input: 10, output: 4, reasoning: 2, cache: { read: 100, write: 8 } }
const noTurnTokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }

// A response written the way the runner writes one, started and ended, with the cost and tokens it recorded.
const respondWith = (id: Session.ID, at: number, spend: { readonly cost: number; readonly tokens?: typeof turnTokens }) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const assistantMessageID = SessionMessage.ID.create()
    yield* bus.publish(SessionEvent.Step.Started, {
      sessionID: id,
      assistantMessageID,
      agent: Agent.ID.make("build"),
      model: primary,
      started: at,
    })
    yield* bus.publish(SessionEvent.Step.Ended, {
      sessionID: id,
      assistantMessageID,
      finish: "tool-calls",
      cost: Money.USD.make(spend.cost),
      tokens: spend.tokens ?? turnTokens,
    })
  })

for (const { persist, it } of modes)
  describe(`clients-ux-26 part 1 limits (persist: ${persist})`, () => {
    // The limit the runner checks before each request: the turn's options against what the turn spent under them.
    const limitOf = (s: Effect.Success<typeof harness>) =>
      Effect.gen(function* () {
        const turn = yield* s.current
        if (!turn.options) return undefined
        return exceeded(turn.options, yield* SessionTurn.usage(s.db, sessionID, turn.options))
      })
    const spentOf = (s: Effect.Success<typeof harness>) =>
      Effect.gen(function* () {
        const turn = yield* s.current
        return yield* SessionTurn.usage(s.db, sessionID, turn.options!)
      })

    // FU-M4-007 (D5): a wake-up runs as a new prompt with the same limits, so its steps start again at its boundary,
    // while what the turn spent keeps counting from the person's prompt.
    for (const delivery of ["steer", "queue"] as const)
      it.effect(`a wake-up starts a fresh step count and keeps the cost (${delivery})`, () =>
        Effect.gen(function* () {
          const s = yield* harness
          yield* s.admit("Work", { turn: { maxSteps: 2, maxCost: Money.USD.make(3) } })
          yield* s.promote("input")
          yield* respondWith(sessionID, 1_000, { cost: 1 })
          yield* respondWith(sessionID, 1_100, { cost: 1 })
          expect((yield* limitOf(s))?.type).toBe("limit.steps")
          yield* s.idle
          yield* s.admitSynthetic("Background work finished", delivery)
          yield* s.promote("input")

          expect(yield* limitOf(s)).toBeUndefined()
          expect(yield* spentOf(s)).toMatchObject({ steps: 0, cost: 2 })
          yield* respondWith(sessionID, 2_000, { cost: 0.5 })
          expect(yield* limitOf(s)).toBeUndefined()
          yield* respondWith(sessionID, 2_100, { cost: 0.25 })
          expect((yield* limitOf(s))?.type).toBe("limit.steps")
          expect(yield* spentOf(s)).toMatchObject({ steps: 2, cost: 2.75 })

          // Control: the person's own prompt starts its own turn, fresh on steps and on spend alike.
          yield* s.idle
          yield* s.admit("Next", { delivery: "queue", turn: { maxSteps: 2, maxCost: Money.USD.make(3) } })
          yield* s.promote("input")
          expect(yield* limitOf(s)).toBeUndefined()
          expect(yield* spentOf(s)).toMatchObject({ steps: 0, cost: 0 })
        }),
      )

    // Forced timing (FU-M4-007): the completion notice is admitted in the same tick as the idle marker, before any
    // delay, while a subagent's spend from that tick is on the books. The step count still starts at the wake-up and
    // the spend still counts from the prompt, the subagent's included.
    for (const delivery of ["steer", "queue"] as const)
      it.effect(`a wake-up fired at once after the turn ends (${delivery})`, () =>
        Effect.gen(function* () {
          const s = yield* harness
          const childID = Session.ID.make("ses_turn_wake_child")
          yield* s.db
            .insert(SessionTable)
            .values({
              id: childID,
              parent_id: sessionID,
              project_id: Project.ID.global,
              slug: childID,
              directory: "/project",
              title: "child",
              version: "test",
            })
            .run()
          yield* s.admit("Work", { turn: { maxSteps: 2, maxCost: Money.USD.make(2) } })
          yield* s.promote("input")
          yield* respondWith(sessionID, 0, { cost: 0.5 })
          yield* respondWith(sessionID, 0, { cost: 0.5 })
          yield* respondWith(childID, 0, { cost: 0.5 })
          yield* s.idle
          yield* s.admitSynthetic("Background work finished", delivery)
          yield* s.promote("input")

          expect(yield* spentOf(s)).toMatchObject({ steps: 0, cost: 1.5 })
          expect(yield* limitOf(s)).toBeUndefined()
          yield* respondWith(sessionID, 0, { cost: 0.5 })
          expect(yield* spentOf(s)).toMatchObject({ steps: 1, cost: 2 })
          expect((yield* limitOf(s))?.type).toBe("limit.cost")
        }),
      )

    // D3: a response or record stored with no tokens (before the upgrade, or from a provider that omits usage) counts as
    // recorded, so a token limit does not refuse the turn over it. The runner records an estimate instead of zeros from
    // now on (session-runner.test.ts, the test of the same name).
    it.effect("a response with no tokens counts its estimate", () =>
      Effect.gen(function* () {
        const s = yield* harness
        yield* s.admit("Work", { turn: { maxTokens: 500 } })
        yield* s.promote("input")
        yield* respondWith(sessionID, 1_000, { cost: 1 })
        // Control: a row with tokens counts them.
        expect(yield* spentOf(s)).toMatchObject({ tokens: 24 })
        expect(yield* limitOf(s)).toBeUndefined()

        yield* respondWith(sessionID, 1_100, { cost: 0, tokens: noTurnTokens })
        const bus = yield* Bus.Service
        yield* bus.publish(SessionEvent.UsageRecorded, {
          sessionID,
          source: "title",
          cost: Money.USD.make(0),
          tokens: noTurnTokens,
        })
        expect(yield* spentOf(s)).toMatchObject({ tokens: 24, cost: 1 })
        expect(yield* limitOf(s)).toBeUndefined()
      }),
    )
  })

// FU-M2-110 (D2) and FU-M4-302: a model with no price is priced where it is resolved for a request, which every recorder
// shares (`SessionContext.resolveModel`): at the rate of the Location's default model (`Model.Service.default`, which the
// configured `model` sets), or else at a fixed tier.
describe("clients-ux-26 part 1 pricing", () => {
  const usd = (value: number) => Money.USDPerMillionTokens.make(value)
  const rate = (input: number, output: number, read: number, write: number): Model.Info["cost"] => [
    { input: usd(input), output: usd(output), cache: { read: usd(read), write: usd(write) } },
  ]
  // A model's own price. Its cache reads are free, so a response of cache reads alone costs exactly zero.
  const own = rate(3, 15, 0, 3.75)
  const defaultRate = rate(1, 2, 0.1, 1.25)
  const fixedTier = rate(5, 25, 0.5, 6.25)
  // The spellings of no price: no entry at all (what every catalog lists for a model it gives no price) and a price
  // that applies only past a context size, which leaves a smaller request without one.
  const unpriced: ReadonlyArray<readonly [string, Model.Info["cost"]]> = [
    ["no entry at all", []],
    ["a price past a context size alone", [{ ...rate(3, 15, 0, 3.75)[0]!, tier: { type: "context", size: 100_000 } }]],
  ]
  // A free model: a base entry of zero rates, which is a price.
  const zeroRates = rate(0, 0, 0, 0)
  const costs = new Map<string, Model.Info["cost"]>()
  const state = { defaultModel: undefined as Model.Info | undefined }
  const defaultModel = (cost: Model.Info["cost"]) =>
    Model.Info.make({ ...Model.Info.default(Provider.ID.make("test"), Model.ID.make("default-model")), cost })
  const language = (id: string) => LanguageModel.make({ id, provider: "test", route: OpenAIChat.route })
  const runnerModels = Layer.mock(SessionRunnerModel.Service)({
    resolve: (session) =>
      Effect.succeed(
        SessionRunnerModel.resolved(language(session.model?.id ?? "unset"), {
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          cost: costs.get(session.model?.id ?? "unset") ?? [],
          limit: { context: 200_000, output: 32_000 },
        }),
      ),
  })
  const catalog = Layer.mock(Model.Service, {
    default: () => Effect.sync(() => state.defaultModel),
    get: (_providerID, id) => Effect.sync(() => (id === state.defaultModel?.id ? state.defaultModel : undefined)),
    available: () => Effect.sync(() => (state.defaultModel ? [state.defaultModel] : [])),
    all: () => Effect.sync(() => (state.defaultModel ? [state.defaultModel] : [])),
    small: () => Effect.undefined,
  })
  const empty = Instructions.empty
  const it = testEffect(
    AppNodeBuilder.build(
      LayerNode.group([
        Database.node,
        Bus.node,
        Project.node,
        SessionProjector.node,
        SessionStore.node,
        Agent.node,
        SessionContext.node,
        SessionReminders.node,
        InstructionBuiltIns.node,
        PluginHooks.node,
        ToolOutput.node,
      ]),
      [
        SessionReminders.node.replace(SessionReminders.configured(SessionReminders.production)),
        Model.node.replace(catalog),
        SessionRunnerModel.node.replace(runnerModels),
        InstructionBuiltIns.node.replace(
          Layer.mock(InstructionBuiltIns.Service, {
            preferences: () => Effect.succeed(empty),
            toolResults: () => empty,
            load: () => Effect.succeed(empty),
          }),
        ),
        noScratchpad,
        noMemory,
        noVcsSnapshot,
        SessionRehydration.node.replace(SessionRehydration.noopLayer),
        InstructionDiscovery.node.replace(
          Layer.mock(InstructionDiscovery.Service, { project: true, global: true, load: () => Effect.succeed(empty) }),
        ),
        SkillInstructions.node.replace(Layer.mock(SkillInstructions.Service, { load: () => Effect.succeed(empty) })),
        ReferenceInstructions.node.replace(
          Layer.mock(ReferenceInstructions.Service, { load: () => Effect.succeed(empty) }),
        ),
        McpInstructions.node.replace(Layer.mock(McpInstructions.Service, { load: () => Effect.succeed(empty) })),
        PluginSupervisor.node.replace(Layer.empty),
        Tool.node.replace(Layer.mock(Tool.Service, {})),
        Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
      ],
    ),
  )
  const pricingID = Session.ID.make("ses_turn_pricing")

  // Resolves a model for a request of the Session, as every recorder does, and returns the price it carries.
  const setup = Effect.gen(function* () {
    const { db } = yield* Database.Service
    const store = yield* SessionStore.Service
    const context = yield* SessionContext.Service
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: pricingID,
        project_id: Project.ID.global,
        slug: pricingID,
        directory: "/project",
        title: "pricing",
        version: "test",
      })
      .run()
    const session = (yield* store.get(pricingID))!
    const priceOf = (id: string) =>
      context
        .resolveModel({ ...session, model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make(id) }) })
        .pipe(Effect.map((resolved) => resolved.cost))
    return { db, priceOf }
  })
  const reset = (input: { readonly default?: Model.Info["cost"]; readonly unpriced?: Model.Info["cost"] }) => {
    costs.clear()
    costs.set("priced", own)
    costs.set("free", zeroRates)
    costs.set("unpriced", input.unpriced ?? [])
    state.defaultModel = input.default === undefined ? undefined : defaultModel(input.default)
  }
  // What one million tokens of each kind cost at a price, which tells every rate of it apart.
  const rates = (cost: Model.Info["cost"]) => ({
    input: SessionUsage.calculateCost(cost, { ...noTurnTokens, input: 1_000_000 }),
    output: SessionUsage.calculateCost(cost, { ...noTurnTokens, output: 1_000_000 }),
    read: SessionUsage.calculateCost(cost, { ...noTurnTokens, cache: { read: 1_000_000, write: 0 } }),
    write: SessionUsage.calculateCost(cost, { ...noTurnTokens, cache: { read: 0, write: 1_000_000 } }),
  })
  // Everything the Session recorded counts: the window starts before its first row.
  const window = { seq: -1, time: DateTime.makeUnsafe(0) }
  const reported = { input: 1_000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } }

  for (const [spelling, cost] of unpriced) {
    it.effect(`an unpriced model is priced at the default model's rate (${spelling})`, () =>
      Effect.gen(function* () {
        reset({ default: defaultRate, unpriced: cost })
        const s = yield* setup
        const price = yield* s.priceOf("unpriced")
        const recorded = SessionUsage.record(
          Usage.from({ nonCachedInputTokens: reported.input, outputTokens: reported.output }),
          price,
        )
        expect(recorded.cost).toBeGreaterThan(0)
        expect(recorded.cost).toBeCloseTo(SessionUsage.calculateCost(defaultRate, reported), 12)
        // Control: a model with a price keeps its own.
        expect(rates(yield* s.priceOf("priced"))).toEqual(rates(own))

        // The recorded step counts at that rate, and a cost limit counts it instead of refusing the turn.
        yield* respondWith(pricingID, 1_000, { cost: recorded.cost, tokens: recorded.tokens })
        const spent = yield* SessionTurn.usage(s.db, pricingID, window)
        expect(spent.cost).toBeCloseTo(recorded.cost, 12)
        expect(exceeded({ maxCost: Money.USD.make(100) }, spent)).toBeUndefined()
        expect(exceeded({ maxCost: Money.USD.make(recorded.cost) }, spent)?.type).toBe("limit.cost")
      }),
    )

    // FU-M4-302: the open step (reported, not yet ended) uses the same pricing; a model priced at zero counts zero, and
    // so does a response from a priced model that costs exactly zero.
    it.effect(`an open step with tokens from an unpriced model is counted (${spelling})`, () =>
      Effect.gen(function* () {
        reset({ default: defaultRate, unpriced: cost })
        const s = yield* setup
        const bus = yield* Bus.Service
        const open = (model: string, usage: Usage) =>
          Effect.gen(function* () {
            const assistantMessageID = SessionMessage.ID.create()
            yield* bus.publish(SessionEvent.Step.Started, {
              sessionID: pricingID,
              assistantMessageID,
              agent: Agent.ID.make("build"),
              model: primary,
              started: 1_000,
            })
            SessionTurn.reportStep(pricingID, assistantMessageID, SessionUsage.record(usage, yield* s.priceOf(model)))
            return assistantMessageID
          })
        const unpricedStep = yield* open(
          "unpriced",
          Usage.from({ nonCachedInputTokens: reported.input, outputTokens: reported.output }),
        )
        const spent = yield* SessionTurn.usage(s.db, pricingID, window).pipe(
          Effect.ensuring(Effect.sync(() => SessionTurn.settleStep(pricingID, unpricedStep))),
        )
        expect(spent.cost).toBeGreaterThan(0)
        expect(spent.cost).toBeCloseTo(SessionUsage.calculateCost(defaultRate, reported), 12)
        expect(exceeded({ maxCost: Money.USD.make(100) }, spent)).toBeUndefined()

        // Control: a priced model's response of cache reads alone costs zero, and counts zero.
        const freeStep = yield* open("priced", Usage.from({ cacheReadInputTokens: 5_000 }))
        const free = yield* SessionTurn.usage(s.db, pricingID, window).pipe(
          Effect.ensuring(Effect.sync(() => SessionTurn.settleStep(pricingID, freeStep))),
        )
        expect(free.cost).toBe(0)
        expect(exceeded({ maxCost: Money.USD.make(100) }, free)).toBeUndefined()

        // Control: a free model keeps its zero rates, so a response that used tokens counts zero under a cost limit.
        expect(rates(yield* s.priceOf("free"))).toEqual(rates(zeroRates))
        const zeroPricedStep = yield* open(
          "free",
          Usage.from({ nonCachedInputTokens: reported.input, outputTokens: reported.output }),
        )
        const zeroPriced = yield* SessionTurn.usage(s.db, pricingID, window).pipe(
          Effect.ensuring(Effect.sync(() => SessionTurn.settleStep(pricingID, zeroPricedStep))),
        )
        expect(zeroPriced).toMatchObject({ cost: 0, tokens: reported.input + reported.output })
        expect(exceeded({ maxCost: Money.USD.make(Number.MIN_VALUE) }, zeroPriced)).toBeUndefined()
      }),
    )
  }

  // A default model with a base input or output rate lends that price, whatever its other rates.
  for (const [name, cost] of [
    ["an input rate alone", rate(3, 0, 0, 0)],
    ["an output rate alone", rate(0, 15, 0, 0)],
  ] as const)
    it.effect(`a default model with ${name} prices a model with no price`, () =>
      Effect.gen(function* () {
        reset({ default: cost })
        const s = yield* setup
        expect(rates(yield* s.priceOf("unpriced"))).toEqual(rates(cost))
      }),
    )

  // A free default model charges nothing, so it is no rate for a model whose price is unknown: an unknown cost is not
  // zero (class 7). The model that is itself free still counts zero ("a model with zero rates (a free model) keeps its
  // own rate" below). Without any available model, `Model.Service.default()` is undefined; with models but no
  // configured `model`, it is the newest available one (`catalog.test.ts`, "falls back to newest available model when
  // no default is configured"), which the default rows here stand for.
  for (const [name, fallback] of [
    ["the default model has no price", [] as Model.Info["cost"]],
    ["the default model has a price past a context size alone", unpriced[1]![1]],
    ["the default model is free", zeroRates],
    ["the default model charges for cache reads alone", rate(0, 0, 0.3, 0)],
    ["no model is available", undefined],
  ] as const)
    it.effect(`falls back to the fixed tier when ${name}`, () =>
      Effect.gen(function* () {
        reset({ default: fallback })
        const s = yield* setup
        // $5 input, $25 output, $0.50 cache read and $6.25 cache write per million tokens.
        expect(rates(yield* s.priceOf("unpriced"))).toEqual({
          input: Money.USD.make(5),
          output: Money.USD.make(25),
          read: Money.USD.make(0.5),
          write: Money.USD.make(6.25),
        })
        expect(rates(yield* s.priceOf("unpriced"))).toEqual(rates(fixedTier))

        // Control: a default model with a price is the rate instead.
        reset({ default: defaultRate })
        expect(rates(yield* s.priceOf("unpriced"))).toEqual(rates(defaultRate))
      }),
    )

  // What counts as a price of the model's own: a base entry, whatever its rates, zeros included. A price that applies
  // only past a context size leaves every smaller request without one, so it is not one.
  for (const [name, cost, keeps] of [
    ["an input rate alone", rate(3, 0, 0, 0), true],
    ["an output rate alone", rate(0, 15, 0, 0), true],
    ["a cache read rate alone", rate(0, 0, 0.3, 0), true],
    ["zero rates (a free model)", zeroRates, true],
    ["a price past a context size alone", unpriced[1]![1], false],
  ] as const)
    it.effect(`a model with ${name} ${keeps ? "keeps its own rate" : "is priced at the default model's rate"}`, () =>
      Effect.gen(function* () {
        reset({ default: defaultRate, unpriced: cost })
        const s = yield* setup
        expect(rates(yield* s.priceOf("unpriced"))).toEqual(rates(keeps ? cost : defaultRate))
      }),
    )
})
