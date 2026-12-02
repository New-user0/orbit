import { describe, expect } from "bun:test"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Queue, Scope, Stream } from "effect"
import { TestLLM } from "@orbit/ai/testing"
import type { Permission } from "@orbit/schema/permission"
import { Agent } from "@orbit/core/agent"
import { Bus } from "@orbit/core/bus"
import { Database } from "@orbit/core/database/database"
import { Instance } from "@orbit/core/instance"
import { PermissionMode } from "@orbit/core/permission/mode"
import { Session } from "@orbit/core/session"
import { SessionEvent } from "@orbit/core/session/event"
import { modeServer, modeServerFiles } from "../fixture/mode-server"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { AGENT_EVENT, armed, eventRows, isRevert, modeEvents, runSelect } from "../lib/permission-run"

// permissions-5b-p3 (§2.11, owner answer of 29 Nov, clients-ux-18 C9): a selection made with `scope: "run"` is undone
// by the server when the busy period that follows it ends, inside the step that releases the execution claim, so the
// revert commits before the session can be seen idle. Any selection without the scope, and policy's revocation, disarm
// it. Each scripted model step records the mode in force for the session when the step runs, which is what a permission
// check in that step reads (permissions-7-p1 turns that mode into decisions; until it lands an Edit asks in every mode,
// so the rows assert the mode the step ran under rather than the Edit's outcome). Every hold is a Deferred, so each row
// reaches its risky moment every time.

const it = testEffect(Layer.empty)

const ROW_LIMIT = 60_000

/** A server with one top-level session that runs as `build`. */
const start = Effect.fn("start")(function* (options: { readonly allowBypass?: boolean } = {}) {
  const root = (yield* tmpdirScoped()).path
  const location = yield* modeServerFiles(root, {})
  const llm = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
  const scope = yield* Scope.make()
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
  const context = yield* Layer.buildWithScope(modeServer(root, llm), scope)
  const sessions = Context.get(context, Session.Service)
  const bus = Context.get(context, Bus.Service)
  const db = Context.get(context, Database.Service).db
  // A title, so that no title request reaches the scripted model.
  const created = yield* sessions.create({
    location,
    title: "run scope",
    agent: Agent.ID.make("build"),
    allowBypass: options.allowBypass,
  })
  const modes = yield* Context.get(context, Instance.Service).provide(created)(
    PermissionMode.Service.use(Effect.succeed),
  )
  const sessionID = created.id
  const observed: Permission.Mode[] = []
  const ran = yield* Queue.unbounded<void>()
  return {
    llm,
    sessions,
    bus,
    sessionID,
    modes,
    observed,
    /** Waits until the next scripted step has recorded its mode, which a request's arrival alone does not mean. */
    ran: Queue.take(ran).pipe(Effect.timeout("30 seconds")),
    select: runSelect(modes),
    /** A model step that records the mode in force when it runs, then waits for `hold` when given, then answers. */
    step: (id: string, hold?: Deferred.Deferred<void>) =>
      Stream.fromEffect(
        modes.resolve(sessionID).pipe(
          Effect.orDie,
          Effect.flatMap((resolved) => Effect.sync(() => observed.push(resolved.rootMode))),
          Effect.andThen(Queue.offer(ran, undefined)),
          Effect.andThen(hold === undefined ? Effect.void : Deferred.await(hold)),
        ),
      ).pipe(Stream.flatMap(() => Stream.fromIterable(TestLLM.text("Done.", id)))),
    events: () => modeEvents(db, sessionID),
    agents: () =>
      eventRows(db, sessionID).pipe(
        Effect.map((rows) => rows.filter((row) => row.type === AGENT_EVENT).map((row) => row.data.agent)),
      ),
    armed: () => armed(db, sessionID),
  }
})

describe("a run's selection is undone when its busy period ends", () => {
  it.live(
    "two prompts with a re-send between them keep the run's mode for both",
    () =>
      Effect.gen(function* () {
        const s = yield* start()
        // The revert is held inside the step that releases the claim, so the test can look at the session meanwhile.
        const reverting = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        yield* s.bus.listen((event) =>
          isRevert(event)
            ? Deferred.succeed(reverting, undefined).pipe(Effect.andThen(Deferred.await(release)))
            : Effect.void,
        )
        yield* s.llm.push(s.step("first"), s.step("second"))

        yield* s.select({ sessionID: s.sessionID, mode: "accept-edits", source: "api", scope: "run" })
        yield* s.sessions.prompt({ sessionID: s.sessionID, text: "Edit notes.txt" })
        yield* s.ran
        // The busy period is running, so waiting for idle now waits for its end.
        const idle = yield* s.sessions.wait(s.sessionID).pipe(Effect.forkChild)
        const first = yield* Effect.raceFirst(
          Deferred.await(reverting).pipe(Effect.as("reverted" as const)),
          Fiber.join(idle).pipe(Effect.as("idle" as const)),
        ).pipe(Effect.timeout("30 seconds"))
        // Mutation: publish the revert after the session is idle. Idle is then seen first, or while the revert is held.
        expect(first).toBe("reverted")
        yield* Effect.yieldNow
        expect(idle.pollUnsafe()).toBeUndefined()
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(idle).pipe(Effect.timeout("30 seconds"))
        expect((yield* s.armed())?.mode).toBe("default")

        // The client sends the run's mode again before its next prompt, which runs in the next busy period.
        yield* s.select({ sessionID: s.sessionID, mode: "accept-edits", source: "api", scope: "run" })
        yield* s.sessions.prompt({ sessionID: s.sessionID, text: "Edit notes.txt again" })
        yield* s.ran
        yield* s.sessions.wait(s.sessionID).pipe(Effect.timeout("30 seconds"))

        expect(s.observed).toEqual(["accept-edits", "accept-edits"])
        expect(yield* s.armed()).toEqual({ run: null, mode: "default" })
        expect(yield* s.events()).toEqual([
          {
            sessionID: s.sessionID,
            mode: "accept-edits",
            source: "api",
            scope: "run",
            restore: { mode: "default", allow_bypass: false },
          },
          expect.objectContaining({ mode: "default", source: "revert", allow_bypass: false }),
          {
            sessionID: s.sessionID,
            mode: "accept-edits",
            source: "api",
            scope: "run",
            restore: { mode: "default", allow_bypass: false },
          },
          expect.objectContaining({ mode: "default", source: "revert", allow_bypass: false }),
        ])
      }),
    ROW_LIMIT,
  )

  it.live(
    "two prompts with a re-send between them keep the run's mode for both: queued second prompt",
    () =>
      Effect.gen(function* () {
        const s = yield* start()
        const held = yield* Deferred.make<void>()
        yield* s.llm.push(s.step("first", held), s.step("second"))

        yield* s.select({ sessionID: s.sessionID, mode: "accept-edits", source: "api", scope: "run" })
        yield* s.sessions.prompt({ sessionID: s.sessionID, text: "Edit notes.txt" })
        yield* s.ran
        // The re-send and the second prompt are admitted while the first prompt's step is still running.
        yield* s.select({ sessionID: s.sessionID, mode: "accept-edits", source: "api", scope: "run" })
        yield* s.sessions.prompt({ sessionID: s.sessionID, text: "Edit notes.txt again" })
        yield* Deferred.succeed(held, undefined)
        yield* s.ran
        yield* s.sessions.wait(s.sessionID).pipe(Effect.timeout("30 seconds"))

        expect(s.observed).toEqual(["accept-edits", "accept-edits"])
        expect(yield* s.armed()).toEqual({ run: null, mode: "default" })
        // The re-send is recorded with its scope and keeps the first target; one revert follows the one busy period.
        expect(yield* s.events()).toEqual([
          {
            sessionID: s.sessionID,
            mode: "accept-edits",
            source: "api",
            scope: "run",
            restore: { mode: "default", allow_bypass: false },
          },
          { sessionID: s.sessionID, mode: "accept-edits", source: "api", scope: "run" },
          expect.objectContaining({ mode: "default", source: "revert", allow_bypass: false }),
        ])
      }),
    ROW_LIMIT,
  )

  // §2.11: the busy period ends when the claim is released, and the person's interruption releases it.
  it.live(
    "a busy period that the person interrupts is undone too",
    () =>
      Effect.gen(function* () {
        const s = yield* start()
        const never = yield* Deferred.make<void>()
        yield* s.llm.push(s.step("first", never))
        yield* s.select({ sessionID: s.sessionID, mode: "accept-edits", source: "api", scope: "run" })
        yield* s.sessions.prompt({ sessionID: s.sessionID, text: "Edit notes.txt" })
        yield* s.ran
        yield* s.sessions.interrupt(s.sessionID)
        yield* s.sessions.wait(s.sessionID).pipe(Effect.timeout("30 seconds"))

        expect(s.observed).toEqual(["accept-edits"])
        expect(yield* s.armed()).toEqual({ run: null, mode: "default" })
        expect((yield* s.events()).filter((data) => data.source === "revert")).toHaveLength(1)
      }),
    ROW_LIMIT,
  )
})

const others: ReadonlyArray<{
  readonly name: string
  readonly run: Permission.Mode
  readonly allowBypass?: boolean
  /** What happens during the run's busy period. */
  readonly other: "plan" | "dont-ask" | "policy"
  /** The mode in force once the busy period ends. */
  readonly after: Permission.Mode
}> = [
  // Plan is an agent switch: the selection must still disarm the run's undo, or the revert would overwrite it.
  { name: "plan", run: "accept-edits", other: "plan", after: "plan" },
  { name: "dont-ask", run: "accept-edits", other: "dont-ask", after: "dont-ask" },
  // permissions-5c's revocation, which publishes this selection with source policy.
  { name: "policy", run: "bypass", allowBypass: true, other: "policy", after: "default" },
]

describe("another client's selection during the run wins", () => {
  for (const row of others)
    it.live(
      `another client's selection during the run wins: ${row.name}`,
      () =>
        Effect.gen(function* () {
          const s = yield* start({ allowBypass: row.allowBypass })
          const held = yield* Deferred.make<void>()
          yield* s.llm.push(s.step("first", held))
          yield* s.select({ sessionID: s.sessionID, mode: row.run, source: "api", scope: "run" })
          // The run's selection is armed before anyone else selects.
          expect((yield* s.armed())?.run).toEqual({ mode: "default", allow_bypass: row.allowBypass === true })
          yield* s.sessions.prompt({ sessionID: s.sessionID, text: "Edit notes.txt" })
          yield* s.ran

          if (row.other === "policy")
            yield* s.bus.publish(SessionEvent.PermissionModeSelected, {
              sessionID: s.sessionID,
              mode: "default",
              source: "policy",
            })
          else yield* s.modes.select({ sessionID: s.sessionID, mode: row.other, source: "api" })
          yield* Deferred.succeed(held, undefined)
          yield* s.sessions.wait(s.sessionID).pipe(Effect.timeout("30 seconds"))

          // Mutation: keep the armed undo on a selection without the scope. The revert then runs and overwrites it.
          expect((yield* s.events()).filter((data) => data.source === "revert")).toEqual([])
          expect((yield* s.armed())?.run).toBeNull()
          // What clients-ux-18's `expected` precondition compares a client's exit restore with: the run's mode is gone,
          // so that restore is refused as a conflict there.
          expect((yield* s.modes.state(s.sessionID)).mode).toBe(row.after)
        }),
      ROW_LIMIT,
    )
})

describe("a re-send while armed keeps the first restore target", () => {
  it.live(
    "a re-send while armed keeps the first restore target",
    () =>
      Effect.gen(function* () {
        const s = yield* start({ allowBypass: true })
        const held = yield* Deferred.make<void>()
        yield* s.llm.push(s.step("first", held))
        yield* s.select({ sessionID: s.sessionID, mode: "accept-edits", source: "api", scope: "run" })
        yield* s.sessions.prompt({ sessionID: s.sessionID, text: "Edit notes.txt" })
        yield* s.ran
        yield* s.select({ sessionID: s.sessionID, mode: "bypass", source: "api", scope: "run" })
        yield* Deferred.succeed(held, undefined)
        yield* s.sessions.wait(s.sessionID).pipe(Effect.timeout("30 seconds"))

        expect(s.observed).toEqual(["accept-edits"])
        expect(yield* s.armed()).toEqual({ run: null, mode: "default" })
        const state = yield* s.modes.state(s.sessionID)
        expect([state.mode, state.allow_bypass]).toEqual(["default", true])
        expect(yield* s.events()).toEqual([
          expect.objectContaining({ mode: "default", source: "create", allow_bypass: true }),
          {
            sessionID: s.sessionID,
            mode: "accept-edits",
            source: "api",
            scope: "run",
            restore: { mode: "default", allow_bypass: true },
          },
          { sessionID: s.sessionID, mode: "bypass", source: "api", scope: "run" },
          // Mutation: arm again on a re-send. The revert then returns to accept-edits.
          expect.objectContaining({ mode: "default", source: "revert", allow_bypass: true }),
        ])
      }),
    ROW_LIMIT,
  )

  it.live(
    "a re-send while armed keeps the first restore target: plan",
    () =>
      Effect.gen(function* () {
        const s = yield* start()
        yield* s.llm.push(s.step("first"))
        yield* s.select({ sessionID: s.sessionID, mode: "accept-edits", source: "api" })
        // Entering plan for the run: the plan agent, with the stored mode and the agent to go back to recorded.
        yield* s.select({ sessionID: s.sessionID, mode: "plan", source: "api", scope: "run" })
        expect((yield* s.modes.state(s.sessionID)).mode).toBe("plan")
        yield* s.sessions.prompt({ sessionID: s.sessionID, text: "Plan the edit" })
        yield* s.ran
        yield* s.sessions.wait(s.sessionID).pipe(Effect.timeout("30 seconds"))

        expect(s.observed).toEqual(["plan"])
        const events = yield* s.events()
        // Plan is never a stored mode, on the arming or anywhere else.
        expect(events.map((data) => data.mode)).not.toContain("plan")
        expect(events).toEqual([
          { sessionID: s.sessionID, mode: "accept-edits", source: "api" },
          {
            sessionID: s.sessionID,
            mode: "accept-edits",
            source: "api",
            scope: "run",
            restore: { mode: "accept-edits", allow_bypass: false, agent: "build" },
          },
          expect.objectContaining({ mode: "accept-edits", source: "revert" }),
        ])
        // The revert switches the agent back, and the stored mode stays.
        expect(yield* s.agents()).toEqual(["plan", "build"])
        expect((yield* s.sessions.get(s.sessionID)).agent).toBe(Agent.ID.make("build"))
        expect(yield* s.armed()).toEqual({ run: null, mode: "accept-edits" })
        expect((yield* s.modes.state(s.sessionID)).mode).toBe("accept-edits")
      }),
    ROW_LIMIT,
  )
})
