import { describe, expect } from "bun:test"
import { eq, sql } from "drizzle-orm"
import { Context, Deferred, Effect, Exit, Fiber, Layer, LayerMap, Logger, Queue, Schedule, Scope, Stream } from "effect"
import { AIError, InvalidRequestError } from "@orbit/ai"
import { TestLLM } from "@orbit/ai/testing"
import { Event } from "@orbit/schema/config"
import type { Permission } from "@orbit/schema/permission"
import { Agent } from "@orbit/core/agent"
import { Bus } from "@orbit/core/bus"
import { Config } from "@orbit/core/config"
import { Database } from "@orbit/core/database/database"
import { Instance } from "@orbit/core/instance"
import type { Location } from "@orbit/core/location"
import { LocationServiceMap } from "@orbit/core/location-service-map"
import type { LocationServices } from "@orbit/core/location-services"
import { ManagedPolicy } from "@orbit/core/managed-policy"
import { PermissionMode } from "@orbit/core/permission/mode"
import { Session } from "@orbit/core/session"
import { SessionEvent } from "@orbit/core/session/event"
import { SessionExecution } from "@orbit/core/session/execution"
import { SessionTable } from "@orbit/core/session/sql"
import { Workspace } from "@orbit/core/workspace"
import { modeServer, modeServerFiles } from "../fixture/mode-server"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import {
  AGENT_EVENT,
  FAILED_EVENT,
  INTERRUPTED_EVENT,
  MODE_EVENT,
  SUCCEEDED_EVENT,
  type Host,
  armed,
  eventRows,
  host,
  isRevert,
  lift,
  modeEvents,
  policyCells,
  refusalCells,
} from "../lib/permission-run"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

// permissions-5b-p3 (§2.11, owner answer of 29 Nov, clients-ux-18 C9): a selection made with `scope: "run"` is undone
// by the server when the busy period that follows it ends, inside the step that releases the execution claim, so the
// revert commits before the session can be seen idle. Any selection without the scope, and policy's revocation, disarm
// it. Each scripted model step records the mode in force for the session when the step runs, which is what a permission
// check in that step reads (permissions-7-p1 turns that mode into decisions; until it lands an Edit asks in every mode,
// so the rows assert the mode the step ran under rather than the Edit's outcome). Every hold is a Deferred, so each row
// reaches its risky moment every time.

const it = testEffect(Layer.empty)

const ROW_LIMIT = CORE_STALL_LIMIT

/**
 * A server with one top-level session that runs as `agent` (`build` when not given), its own agent unless
 * `withoutAgent` leaves it the default.
 */
const start = Effect.fn("start")(function* (
  options: {
    readonly allowBypass?: boolean
    readonly agent?: string
    readonly withoutAgent?: boolean
    readonly config?: Record<string, unknown>
    readonly host?: Host
  } = {},
) {
  const root = (yield* tmpdirScoped()).path
  const location = yield* modeServerFiles(root, options.config ?? {})
  const llm = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
  const scope = yield* Scope.make()
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
  const context = yield* Layer.buildWithScope(modeServer(root, llm, { host: options.host }), scope)
  const sessions = Context.get(context, Session.Service)
  const bus = Context.get(context, Bus.Service)
  const db = Context.get(context, Database.Service).db
  // A title, so that no title request reaches the scripted model.
  const created = yield* sessions.create({
    location,
    title: "run scope",
    ...(options.withoutAgent ? {} : { agent: Agent.ID.make(options.agent ?? "build") }),
    allowBypass: options.allowBypass,
  })
  const inLocation = Context.get(context, Instance.Service).provide(created)
  const modes = yield* inLocation(PermissionMode.Service.use(Effect.succeed))
  const sessionID = created.id
  const observed: Permission.Mode[] = []
  const ran = yield* Queue.unbounded<void>()
  const policy = Context.get(context, ManagedPolicy.Service)
  return {
    llm,
    sessions,
    execution: Context.get(context, SessionExecution.Service),
    bus,
    policy,
    /** What the undo of a run reads, as the server passes it. */
    undo: {
      bus,
      db,
      policy,
      host: Context.get(context, PermissionMode.Probe),
      locations: Context.get(context, LocationServiceMap.Service),
    },
    root,
    location,
    inLocation,
    /** Has the session's Location read its config again. */
    reload: Effect.gen(function* () {
      const config = yield* inLocation(Config.Service.use(Effect.succeed))
      if (config.reload === undefined) return yield* Effect.die(new Error("the Location's config cannot reload"))
      yield* config.reload()
    }),
    sessionID,
    directory: location.directory,
    modes,
    observed,
    /** Waits until the next scripted step has recorded its mode, which a request's arrival alone does not mean. */
    ran: Queue.take(ran).pipe(Effect.timeout("30 seconds")),
    select: modes.select,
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
    db,
    events: () => modeEvents(db, sessionID),
    /** The types of the session's durable events, in order. */
    log: () => eventRows(db, sessionID).pipe(Effect.map((rows) => rows.map((row) => row.type))),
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
        // The busy period's end, which the session's idle status is projected from, is not written yet either.
        // Mutation: undo the run's selection after the end is published.
        expect(yield* s.log()).not.toContain(SUCCEEDED_EVENT)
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

  // §2.11: the busy period ends when the claim is released, and every interruption but shutdown releases it: the
  // person's, and LocationActivity's for each active session of a Location that has been quiet for its time to live (a
  // run holding an approval for an hour, say). Mutations: undo only when the busy period succeeds or fails, and undo
  // after the interruption that ends the busy period is written, which both rows catch; undo only after the person's
  // interruption (`reason !== "shutdown"` -> `reason === "user"` in execution.ts), which the inactivity row catches. The
  // rows are keyed by every reason `SessionExecution.interrupt` takes, so a new reason fails the type check until its row
  // is written; shutdown, which keeps the claim, is mode-restart.test.ts's.
  const interruptions = Object.values({
    user: { name: "the person interrupts", interrupt: (s) => s.sessions.interrupt(s.sessionID) },
    inactivity: {
      name: "inactivity interrupts",
      // The call LocationActivity makes for each active session of a quiet Location.
      interrupt: (s) => s.execution.interrupt(s.sessionID, { reason: "inactivity", awaitSettlement: true }),
    },
  } satisfies Record<
    NonNullable<NonNullable<Parameters<SessionExecution.Interface["interrupt"]>[1]>["reason"]>,
    {
      readonly name: string
      readonly interrupt: (s: Effect.Success<ReturnType<typeof start>>) => Effect.Effect<boolean>
    }
  >)
  for (const row of interruptions)
    it.live(
      `a busy period that ${row.name} is undone too`,
      () =>
        Effect.gen(function* () {
          const s = yield* start()
          const never = yield* Deferred.make<void>()
          yield* s.llm.push(s.step("first", never))
          yield* s.select({ sessionID: s.sessionID, mode: "accept-edits", source: "api", scope: "run" })
          yield* s.sessions.prompt({ sessionID: s.sessionID, text: "Edit notes.txt" })
          yield* s.ran
          expect(yield* row.interrupt(s)).toBe(true)
          yield* s.sessions.wait(s.sessionID).pipe(Effect.timeout("30 seconds"))

          expect(s.observed).toEqual(["accept-edits"])
          expect(yield* s.armed()).toEqual({ run: null, mode: "default" })
          expect((yield* s.events()).filter((data) => data.source === "revert")).toHaveLength(1)
          // Written before the interruption that ends the busy period, read once both are written.
          const log = yield* s.log()
          expect(log).toContain(INTERRUPTED_EVENT)
          expect(log.lastIndexOf(MODE_EVENT)).toBeLessThan(log.indexOf(INTERRUPTED_EVENT))
        }),
      ROW_LIMIT,
    )

  // A failure releases the claim too. Mutation: undo only when the busy period succeeds or the person stops it.
  it.live(
    "a busy period that fails is undone too",
    () =>
      Effect.gen(function* () {
        const s = yield* start()
        yield* s.llm.push(
          TestLLM.failAfter(new AIError({ reason: new InvalidRequestError({ message: "Invalid request" }) })),
        )
        yield* s.select({ sessionID: s.sessionID, mode: "accept-edits", source: "api", scope: "run" })
        yield* s.sessions.prompt({ sessionID: s.sessionID, text: "Edit notes.txt" })
        yield* s.llm.wait(1).pipe(Effect.timeout("30 seconds"))
        yield* s.sessions.wait(s.sessionID).pipe(Effect.timeout("30 seconds"))

        const log = yield* s.log()
        expect(log).toContain(FAILED_EVENT)
        expect(yield* s.armed()).toEqual({ run: null, mode: "default" })
        expect((yield* s.events()).filter((data) => data.source === "revert")).toHaveLength(1)
        // Written before the failure that ends the busy period.
        expect(log.lastIndexOf(MODE_EVENT)).toBeLessThan(log.indexOf(FAILED_EVENT))
      }),
    ROW_LIMIT,
  )

  // A selection from any Location's service, the undo, and policy's revocation (permissions-5c takes the same lock) take
  // one lock per session, so none of them lands between another's read of the session and its write. The test holds
  // that lock as a revocation in progress would. Mutations: give the service a lock of its own again, and the selection
  // ends during the hold; undo without the lock, and the undo is written during the hold.
  it.live(
    "a selection and the undo both wait for the session's lock, in the order they asked",
    () =>
      Effect.gen(function* () {
        const s = yield* start()
        const held = yield* Deferred.make<void>()
        yield* s.llm.push(s.step("first", held))
        yield* s.select({ sessionID: s.sessionID, mode: "accept-edits", source: "api", scope: "run" })
        yield* s.sessions.prompt({ sessionID: s.sessionID, text: "Edit notes.txt" })
        yield* s.ran

        const locked = yield* Deferred.make<void>()
        const unlock = yield* Deferred.make<void>()
        yield* PermissionMode.locks
          .withLock(s.sessionID)(Deferred.succeed(locked, undefined).pipe(Effect.andThen(Deferred.await(unlock))))
          .pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(locked)
        const selecting = yield* s.modes
          .select({ sessionID: s.sessionID, mode: "dont-ask", source: "api" })
          .pipe(Effect.forkChild({ startImmediately: true }))
        // The busy period ends while the lock is held, so its undo waits too, and so does idle.
        yield* Deferred.succeed(held, undefined)
        const idle = yield* s.sessions.wait(s.sessionID).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Effect.sleep("500 millis")
        expect(selecting.pollUnsafe()).toBeUndefined()
        expect(idle.pollUnsafe()).toBeUndefined()
        expect(yield* s.events()).toHaveLength(1)

        yield* Deferred.succeed(unlock, undefined)
        yield* Fiber.join(selecting).pipe(Effect.timeout("30 seconds"))
        yield* Fiber.join(idle).pipe(Effect.timeout("30 seconds"))
        // The selection asked first, so it disarmed the undo before the undo read the session.
        expect(yield* s.armed()).toEqual({ run: null, mode: "dont-ask" })
        expect((yield* s.events()).filter((data) => data.source === "revert")).toEqual([])
      }),
    ROW_LIMIT,
  )
})

const others: ReadonlyArray<{
  readonly name: string
  readonly run: Permission.Mode
  readonly allowBypass?: boolean
  /** What happens during the run's busy period. */
  readonly other: "plan" | "dont-ask" | "accept-edits" | "policy"
  /** The mode in force once the busy period ends. */
  readonly after: Permission.Mode
}> = [
  // Plan is an agent switch: the selection must still disarm the run's undo, or the revert would overwrite it.
  { name: "plan", run: "accept-edits", other: "plan", after: "plan" },
  { name: "dont-ask", run: "accept-edits", other: "dont-ask", after: "dont-ask" },
  // The mode the run already set: nothing changes, and the person's choice still outlives the run.
  { name: "the run's own mode", run: "accept-edits", other: "accept-edits", after: "accept-edits" },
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
          expect((yield* s.armed())?.run).toEqual({
            mode: "default",
            allow_bypass: row.allowBypass === true,
            moved: false,
          })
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

// An undo disarms the run whatever else its event carries. The server's own undo names no scope, but the event's schema
// lets a `revert` carry `scope: "run"` and a restore target, and a row that records one must not arm a second undo, which
// would put the run's restore target back at the end of a later busy period. Mutation: let only the scope decide
// whether a selection keeps the arming (drop the `source === "revert"` check in the projector). The row then stays armed.
it.live(
  "an undo that names the run's scope and a restore target still disarms the run",
  () =>
    Effect.gen(function* () {
      const s = yield* start()
      yield* s.select({ sessionID: s.sessionID, mode: "accept-edits", source: "api", scope: "run" })
      expect((yield* s.armed())?.run).toEqual({ mode: "default", allow_bypass: false, moved: false })

      yield* s.bus.publish(SessionEvent.PermissionModeSelected, {
        sessionID: s.sessionID,
        mode: "default",
        source: "revert",
        scope: "run",
        restore: { mode: "accept-edits", allow_bypass: false },
      })

      expect(yield* s.armed()).toEqual({ run: null, mode: "default" })
    }),
  ROW_LIMIT,
)

// Class 8, another client's change without a selection on this session: organization policy turns bypass off while the
// run's step is held. The undo decides the restore target's availability when it runs, as starting a session does, so it
// never writes bypass that a selection at the same moment is refused. The rows are every cell of `policyCells` (every
// kept mode as the restore target, with and without bypass availability, with policy on and off), and one busy period
// the person interrupts. Every other reason the server refuses bypass for runs in "every reason the server refuses the
// restore target" below. Mutations, each failing the rows named (from, availability, policy): write the restore
// target's mode whatever `availability` says, and both bypass/allowed/off rows end in bypass; write its bypass
// availability as recorded, and every allowed/off row keeps it.
const revoked = [
  ...policyCells.map((cell) => ({ ...cell, end: "succeeded" as const })),
  ...policyCells
    .filter((cell) => cell.from === "bypass" && cell.policy)
    .map((cell) => ({
      ...cell,
      name: `${cell.name}, in a busy period the person interrupts`,
      end: "interrupted" as const,
    })),
]

describe("policy that turns bypass off during the run", () => {
  for (const row of revoked)
    it.live(
      `the undo puts back no bypass that policy turned off during the run: ${row.name}`,
      () =>
        Effect.gen(function* () {
          const s = yield* start({ allowBypass: row.allowBypass })
          const held = yield* Deferred.make<void>()
          yield* s.llm.push(s.step("first", held))
          if (row.from !== "default") yield* s.select({ sessionID: s.sessionID, mode: row.from, source: "api" })
          // The run selects a mode other than its restore target, so the step shows the run's selection in force.
          const run = row.from === "accept-edits" ? "dont-ask" : "accept-edits"
          yield* s.select({ sessionID: s.sessionID, mode: run, source: "api", scope: "run" })
          const arming = { mode: row.from, allow_bypass: row.allowBypass, moved: false }
          expect((yield* s.armed())?.run).toEqual(arming)
          yield* s.sessions.prompt({ sessionID: s.sessionID, text: "Edit notes.txt" })
          yield* s.ran

          if (row.policy) {
            yield* s.policy.set("file", { statements: [], restrictions: { disable_bypass_permissions: true } })
            // A selection of bypass at this moment is refused, and leaves the run's undo armed.
            const refused = yield* s.select({ sessionID: s.sessionID, mode: "bypass", source: "api" }).pipe(Effect.flip)
            expect(refused).toBeInstanceOf(PermissionMode.UnavailableError)
            expect((yield* s.armed())?.run).toEqual(arming)
          }
          if (row.end === "interrupted") yield* s.sessions.interrupt(s.sessionID)
          else yield* Deferred.succeed(held, undefined)
          yield* s.sessions.wait(s.sessionID).pipe(Effect.timeout("30 seconds"))

          expect(s.observed).toEqual([run])
          expect((yield* s.events()).filter((data) => data.source === "revert")).toEqual([
            { sessionID: s.sessionID, source: "revert", ...row.revert },
          ])
          expect(yield* s.armed()).toEqual({ run: null, mode: row.revert.mode })
          const state = yield* s.modes.state(s.sessionID)
          expect([state.mode, state.allow_bypass]).toEqual([row.revert.mode, row.revert.allow_bypass])
          expect((yield* s.modes.resolve(s.sessionID)).rootMode).toBe(row.revert.mode)
        }),
      ROW_LIMIT,
    )
})

// Class 8, every reason the server refuses the restore target (the coordinator decision of 3 Dec): the undo decides the
// target with `PermissionMode.availability`, the one decision every door that sets a mode makes, so each reason it knows
// (the root guard, disable_bypass_permissions, a managed or a folder's permission.mode statement, managed settings that
// cannot be read) refuses the undo as it refuses a selection at that moment. The reason turns on while the run's step is
// held, and is lifted once the busy period has ended; lifting it puts back nothing, as 5c's revocation does not. The
// folder's statement is in the project config of the session's own folder, and its control puts it in another folder's.
// Mutations, each failing the rows named: decide the target from disable_bypass_permissions alone (every other refused
// bypass row ends in bypass, and every other refused dont-ask row keeps bypass available); read no folder entries (the
// folder rows); read the config of the folder above the session's, `path.dirname(row.directory)` (the folder rows);
// read the config of the control's folder, `other` beside it (the folder rows and their controls); pass a Probe the
// undo does not read (the root rows); write the target's mode whatever `availability` says (every refused bypass row);
// write bypass availability as recorded (every refused row keeps it).
describe("every reason the server refuses the restore target, at the end of the busy period", () => {
  for (const row of refusalCells)
    it.live(
      `the undo puts back only what the server allows: ${row.name}`,
      () =>
        Effect.gen(function* () {
          const process = host()
          const s = yield* start({ allowBypass: true, host: process })
          const levers = { policy: s.policy, host: process, root: s.root, reload: s.reload }
          const held = yield* Deferred.make<void>()
          yield* s.llm.push(s.step("first", held))
          yield* s.select({ sessionID: s.sessionID, mode: row.from, source: "api" })
          yield* s.select({ sessionID: s.sessionID, mode: "accept-edits", source: "api", scope: "run" })
          const arming = { mode: row.from, allow_bypass: true, moved: false }
          expect((yield* s.armed())?.run).toEqual(arming)
          yield* s.sessions.prompt({ sessionID: s.sessionID, text: "Edit notes.txt" })
          yield* s.ran

          yield* row.off(levers)
          if (!row.revert.allow_bypass) {
            // A selection of bypass at this moment is refused for the same reason, and leaves the run's undo armed.
            const refused = yield* s.select({ sessionID: s.sessionID, mode: "bypass", source: "api" }).pipe(Effect.flip)
            expect(refused).toBeInstanceOf(PermissionMode.UnavailableError)
            expect((yield* s.armed())?.run).toEqual(arming)
          }
          yield* Deferred.succeed(held, undefined)
          yield* s.sessions.wait(s.sessionID).pipe(Effect.timeout("30 seconds"))

          expect(s.observed).toEqual(["accept-edits"])
          expect((yield* s.events()).filter((data) => data.source === "revert")).toEqual([
            { sessionID: s.sessionID, source: "revert", ...row.revert },
          ])
          expect(yield* s.armed()).toEqual({ run: null, mode: row.revert.mode })
          const ended = yield* s.modes.state(s.sessionID)
          expect([ended.mode, ended.allow_bypass]).toEqual([row.revert.mode, row.revert.allow_bypass])

          yield* lift(levers)
          const lifted = yield* s.modes.state(s.sessionID)
          expect([lifted.mode, lifted.allow_bypass]).toEqual([row.revert.mode, row.revert.allow_bypass])
          expect((yield* s.events()).filter((data) => data.source === "revert")).toHaveLength(1)
        }),
      ROW_LIMIT,
    )
})

// §2.4: an agent switch is how ACP's mode selection, the session's agent route and the plan tools change plan, so it is
// another client's change too. It leaves the run's undo armed, which still puts back the mode, but the undo switches the
// agent back only while the session runs as the agent the run's selection left it in.
const switches: ReadonlyArray<{
  readonly name: string
  /** Whether the session is in plan, planned from `build`, before the run selects. */
  readonly planned: boolean
  readonly run: Permission.Mode
  /** The agent another client switches the session to during the run's busy period. */
  readonly to: string
  /** Every agent switch of the session, in order. */
  readonly agents: readonly string[]
  /** The mode in force once the busy period ends. */
  readonly after: Permission.Mode
}> = [
  // Mutation: switch back whenever the run entered plan. The undo then returns the session to build.
  {
    name: "out of the plan the run entered",
    planned: false,
    run: "plan",
    to: "reviewer",
    agents: ["plan", "reviewer"],
    after: "default",
  },
  // Mutations: switch back whenever the run left plan, or whenever the session is out of plan. The undo then returns
  // the session to plan over the person's explicit choice, even of the agent it already ran as.
  {
    name: "to the agent the run left plan for",
    planned: true,
    run: "accept-edits",
    to: "build",
    agents: ["plan", "build", "build"],
    after: "default",
  },
  {
    name: "to another agent than the run left plan for",
    planned: true,
    run: "accept-edits",
    to: "reviewer",
    agents: ["plan", "build", "reviewer"],
    after: "default",
  },
  // The session is already where the undo would put it, so the undo switches nothing.
  {
    name: "back into the plan the run left",
    planned: true,
    run: "accept-edits",
    to: "plan",
    agents: ["plan", "build", "plan"],
    after: "plan",
  },
  // The run made no agent switch, so its undo makes none: the person's plan stays, and the run's mode is undone.
  {
    name: "into plan, when the run made no agent switch",
    planned: false,
    run: "accept-edits",
    to: "plan",
    agents: ["plan"],
    after: "plan",
  },
]

describe("another client's agent switch during the run wins", () => {
  for (const row of switches)
    it.live(
      `another client's agent switch during the run wins: ${row.name}`,
      () =>
        Effect.gen(function* () {
          const s = yield* start({ config: { agents: { reviewer: { mode: "primary", description: "Reviews" } } } })
          const held = yield* Deferred.make<void>()
          yield* s.llm.push(s.step("first", held))
          if (row.planned) yield* s.select({ sessionID: s.sessionID, mode: "plan", source: "api" })
          yield* s.select({ sessionID: s.sessionID, mode: row.run, source: "api", scope: "run" })
          yield* s.sessions.prompt({ sessionID: s.sessionID, text: "Edit notes.txt" })
          yield* s.ran
          yield* s.sessions.switchAgent({ sessionID: s.sessionID, agent: Agent.ID.make(row.to) })
          yield* Deferred.succeed(held, undefined)
          yield* s.sessions.wait(s.sessionID).pipe(Effect.timeout("30 seconds"))

          expect(yield* s.agents()).toEqual([...row.agents])
          expect((yield* s.sessions.get(s.sessionID)).agent).toBe(Agent.ID.make(row.to))
          // The run's mode is undone all the same, and the arming with it.
          expect((yield* s.events()).filter((data) => data.source === "revert")).toEqual([
            expect.objectContaining({ mode: "default", source: "revert" }),
          ])
          expect(yield* s.armed()).toEqual({ run: null, mode: "default" })
          expect((yield* s.modes.state(s.sessionID)).mode).toBe(row.after)
        }),
      ROW_LIMIT,
    )
})

// Class 8, round 3: whichever of the run's selections enters or leaves plan, the arming or a re-send in the same busy
// period, the undo returns the session to the side of plan it was on when the run armed, as the agent it ran as then.
// The rows cross the session's agent spellings (its own agent, plan as its own agent, none of its own with a default
// that is or is not plan) with what the run's selections do, and pin that a switch after the run's latest selection
// still wins. Every run selection after the first is a re-send made while the busy period's step is held.
// Mutations, each failing the rows named:
// - take no agent to go back to from an arming that entered or left plan: "an arming that enters plan and a re-send that
//   leaves it", "an arming that leaves plan and a re-send that enters it";
// - take no agent to go back to from the first switch after an arming that named none: the four rows "a re-send that
//   enters plan" and "a re-send that leaves plan", with or without an agent of its own;
// - name no agent on a selection's switch from a session without one: both "without an agent of its own" rows;
// - do not clear the switch mark on a re-send: the same four rows;
// - do not set the switch mark on a switch, or ignore it in the undo: "a re-send that leaves plan, then another client's
//   switch";
// - compare agents instead of sides of plan: "another client's switch before a re-send that does not cross";
// - undo with no agent to go back to: "an arming in plan that does not cross it" (none recorded) and "another client's
//   switch into plan first, without an agent of its own" (one recorded as unknown).
const crossings: ReadonlyArray<{
  readonly name: string
  readonly start: { readonly agent?: string; readonly withoutAgent?: boolean; readonly defaultAgent?: string }
  /** A selection without the scope made before the run, which the undo must not touch. */
  readonly before?: Permission.Mode
  /** The run's first selection, made before its prompt. */
  readonly arm: Permission.Mode
  /** What happens while the busy period's step is held, in order: a re-send of the run, or another client's switch. */
  readonly during: ReadonlyArray<{ readonly resend: Permission.Mode } | { readonly switchTo: string }>
  /** Every agent switch of the session from the run's first selection on, the undo's included. */
  readonly agents: readonly string[]
  /** The session's agent once the busy period ends. */
  readonly agent: string
  /** The mode in force once the busy period ends. */
  readonly after: Permission.Mode
}> = [
  {
    name: "a re-send that enters plan",
    start: {},
    arm: "accept-edits",
    during: [{ resend: "plan" }],
    agents: ["plan", "build"],
    agent: "build",
    after: "default",
  },
  {
    name: "a re-send that leaves plan",
    start: { agent: "plan" },
    arm: "plan",
    during: [{ resend: "accept-edits" }],
    agents: ["build", "plan"],
    agent: "plan",
    after: "plan",
  },
  {
    name: "a re-send that enters plan, without an agent of its own",
    start: { withoutAgent: true },
    arm: "accept-edits",
    during: [{ resend: "plan" }],
    agents: ["plan", "build"],
    agent: "build",
    after: "default",
  },
  {
    name: "a re-send that leaves plan, without an agent of its own and plan the configured default",
    start: { withoutAgent: true, defaultAgent: "plan" },
    arm: "plan",
    during: [{ resend: "accept-edits" }],
    agents: ["build", "plan"],
    agent: "plan",
    after: "plan",
  },
  // The run's own selections already brought the session back to its side of plan, so the undo switches nothing.
  {
    name: "an arming that enters plan and a re-send that leaves it",
    start: {},
    arm: "plan",
    during: [{ resend: "accept-edits" }],
    agents: ["plan", "build"],
    agent: "build",
    after: "default",
  },
  {
    name: "an arming that leaves plan and a re-send that enters it",
    start: {},
    before: "plan",
    arm: "accept-edits",
    during: [{ resend: "plan" }],
    agents: ["build", "plan"],
    agent: "plan",
    after: "plan",
  },
  // Nothing crossed plan, so the undo has no agent to go back to and switches nothing.
  {
    name: "an arming in plan that does not cross it",
    start: { agent: "plan" },
    arm: "plan",
    during: [],
    agents: [],
    agent: "plan",
    after: "plan",
  },
  // A switch that names no agent it came from leaves the undo without one, so it switches nothing; the session stays in
  // the plan another client chose, which is never wider than where it was.
  {
    name: "another client's switch into plan first, without an agent of its own",
    start: { withoutAgent: true },
    arm: "accept-edits",
    during: [{ switchTo: "plan" }, { resend: "plan" }],
    agents: ["plan"],
    agent: "plan",
    after: "plan",
  },
  // A switch after the run's latest selection outlives the run, though it leaves the session out of the plan it was in.
  {
    name: "a re-send that leaves plan, then another client's switch",
    start: { agent: "plan" },
    arm: "plan",
    during: [{ resend: "accept-edits" }, { switchTo: "reviewer" }],
    agents: ["build", "reviewer"],
    agent: "reviewer",
    after: "default",
  },
  // A switch that stays on the session's side of plan is not the run's to undo, even when a re-send follows it.
  {
    name: "another client's switch before a re-send that does not cross",
    start: {},
    arm: "accept-edits",
    during: [{ switchTo: "reviewer" }, { resend: "accept-edits" }],
    agents: ["reviewer"],
    agent: "reviewer",
    after: "default",
  },
]

describe("the undo of a run whose selections cross plan", () => {
  for (const row of crossings)
    it.live(
      `the undo of a run whose selections cross plan: ${row.name}`,
      () =>
        Effect.gen(function* () {
          const s = yield* start({
            agent: row.start.agent,
            withoutAgent: row.start.withoutAgent,
            config: {
              agents: { reviewer: { mode: "primary", description: "Reviews" } },
              ...(row.start.defaultAgent === undefined ? {} : { default_agent: row.start.defaultAgent }),
            },
          })
          const held = yield* Deferred.make<void>()
          yield* s.llm.push(s.step("first", held))
          if (row.before !== undefined) yield* s.select({ sessionID: s.sessionID, mode: row.before, source: "api" })
          const switchesBefore = (yield* s.agents()).length
          yield* s.select({ sessionID: s.sessionID, mode: row.arm, source: "api", scope: "run" })
          yield* s.sessions.prompt({ sessionID: s.sessionID, text: "Edit notes.txt" })
          yield* s.ran
          for (const step of row.during)
            yield* "resend" in step
              ? s.select({ sessionID: s.sessionID, mode: step.resend, source: "api", scope: "run" })
              : s.sessions.switchAgent({ sessionID: s.sessionID, agent: Agent.ID.make(step.switchTo) })
          yield* Deferred.succeed(held, undefined)
          yield* s.sessions.wait(s.sessionID).pipe(Effect.timeout("30 seconds"))

          expect(s.observed).toEqual([row.arm])
          expect((yield* s.agents()).slice(switchesBefore)).toEqual([...row.agents])
          expect((yield* s.sessions.get(s.sessionID)).agent).toBe(Agent.ID.make(row.agent))
          expect((yield* s.events()).filter((data) => data.source === "revert")).toHaveLength(1)
          expect((yield* s.armed())?.run).toBeNull()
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

  // A session with no agent of its own runs as the configured default, so that is the agent the undo returns to.
  // Mutation: record only the session's own agent. The undo then leaves the session in plan.
  it.live(
    "a re-send while armed keeps the first restore target: plan, from a session without an agent of its own",
    () =>
      Effect.gen(function* () {
        const s = yield* start({ withoutAgent: true })
        yield* s.llm.push(s.step("first"))
        yield* s.select({ sessionID: s.sessionID, mode: "plan", source: "api", scope: "run" })
        // A re-send of plan while in plan neither enters nor leaves it. Mutation: decide entering or leaving plan by
        // the selected mode alone; the re-send then switches the agent again.
        yield* s.select({ sessionID: s.sessionID, mode: "plan", source: "api", scope: "run" })
        yield* s.sessions.prompt({ sessionID: s.sessionID, text: "Plan the edit" })
        yield* s.ran
        yield* s.sessions.wait(s.sessionID).pipe(Effect.timeout("30 seconds"))

        expect(s.observed).toEqual(["plan"])
        expect(yield* s.events()).toEqual([
          {
            sessionID: s.sessionID,
            mode: "default",
            source: "api",
            scope: "run",
            restore: { mode: "default", allow_bypass: false, agent: "build" },
          },
          { sessionID: s.sessionID, mode: "default", source: "api", scope: "run" },
          expect.objectContaining({ mode: "default", source: "revert" }),
        ])
        expect(yield* s.agents()).toEqual(["plan", "build"])
        expect((yield* s.modes.state(s.sessionID)).mode).toBe("default")
      }),
    ROW_LIMIT,
  )

  // Mutation: record no agent when the run's selection leaves plan. The undo then leaves the session out of plan.
  it.live(
    "a re-send while armed keeps the first restore target: a run that leaves plan returns to it",
    () =>
      Effect.gen(function* () {
        const s = yield* start()
        yield* s.llm.push(s.step("first"))
        yield* s.select({ sessionID: s.sessionID, mode: "plan", source: "api" })
        yield* s.select({ sessionID: s.sessionID, mode: "accept-edits", source: "api", scope: "run" })
        yield* s.sessions.prompt({ sessionID: s.sessionID, text: "Edit notes.txt" })
        yield* s.ran
        yield* s.sessions.wait(s.sessionID).pipe(Effect.timeout("30 seconds"))

        expect(s.observed).toEqual(["accept-edits"])
        expect(yield* s.events()).toEqual([
          {
            sessionID: s.sessionID,
            mode: "accept-edits",
            source: "api",
            scope: "run",
            restore: { mode: "default", allow_bypass: false, agent: "plan" },
          },
          expect.objectContaining({ mode: "default", source: "revert" }),
        ])
        expect(yield* s.agents()).toEqual(["plan", "build", "plan"])
        expect(yield* s.armed()).toEqual({ run: null, mode: "default" })
        expect((yield* s.modes.state(s.sessionID)).mode).toBe("plan")
      }),
    ROW_LIMIT,
  )
})

describe("the undo of a run that left plan", () => {
  // The session planned from an agent that is not the configured default, so where leaving plan afterwards goes is read
  // from the agent that the undo's switch into plan names as its previous one.
  it.live(
    "names the agent it switches from, which leaving plan afterwards returns to",
    () =>
      Effect.gen(function* () {
        const s = yield* start({
          agent: "reviewer",
          config: { agents: { reviewer: { mode: "primary", description: "Reviews" } } },
        })
        yield* s.llm.push(s.step("first"))
        yield* s.select({ sessionID: s.sessionID, mode: "plan", source: "api" })
        yield* s.select({ sessionID: s.sessionID, mode: "accept-edits", source: "api", scope: "run" })
        yield* s.sessions.prompt({ sessionID: s.sessionID, text: "Edit notes.txt" })
        yield* s.ran
        yield* s.sessions.wait(s.sessionID).pipe(Effect.timeout("30 seconds"))

        expect(s.observed).toEqual(["accept-edits"])
        expect((yield* s.modes.state(s.sessionID)).mode).toBe("plan")
        // Mutation: name no previous agent on the undo's switch. Clients read the agent it switches from here.
        expect((yield* eventRows(s.db, s.sessionID)).filter((row) => row.type === AGENT_EVENT).at(-1)?.data).toEqual({
          sessionID: s.sessionID,
          agent: "plan",
          previous: "reviewer",
        })
        // Leaving plan afterwards goes back to the agent the session planned from, not to the configured default.
        yield* s.select({ sessionID: s.sessionID, mode: "default", source: "api" })
        expect(yield* s.agents()).toEqual(["plan", "reviewer", "plan", "reviewer"])
        expect((yield* s.sessions.get(s.sessionID)).agent).toBe(Agent.ID.make("reviewer"))
      }),
    ROW_LIMIT,
  )

  // With plan as the configured default the session has no agent of its own, so the run's switch out of plan comes from
  // none. Mutation: switch back only when the latest switch came from plan. The undo then leaves the session out of plan.
  it.live(
    "returns to plan when plan is the configured default",
    () =>
      Effect.gen(function* () {
        const s = yield* start({ withoutAgent: true, config: { default_agent: "plan" } })
        yield* s.llm.push(s.step("first"))
        expect((yield* s.modes.state(s.sessionID)).mode).toBe("plan")
        yield* s.select({ sessionID: s.sessionID, mode: "accept-edits", source: "api", scope: "run" })
        yield* s.sessions.prompt({ sessionID: s.sessionID, text: "Edit notes.txt" })
        yield* s.ran
        yield* s.sessions.wait(s.sessionID).pipe(Effect.timeout("30 seconds"))

        expect(s.observed).toEqual(["accept-edits"])
        expect(yield* s.agents()).toEqual(["build", "plan"])
        expect(yield* s.armed()).toEqual({ run: null, mode: "default" })
        expect((yield* s.modes.state(s.sessionID)).mode).toBe("plan")
      }),
    ROW_LIMIT,
  )
})

describe("the undo of a run that entered plan", () => {
  // The configured default is another agent than the session's own, so the two answers differ.
  it.live(
    "goes back to the session's own agent, from plan, before it puts back the mode",
    () =>
      Effect.gen(function* () {
        const s = yield* start({
          config: { agents: { reviewer: { mode: "primary", description: "Reviews" } }, default_agent: "reviewer" },
        })
        yield* s.llm.push(s.step("first"))
        yield* s.select({ sessionID: s.sessionID, mode: "plan", source: "api", scope: "run" })
        yield* s.sessions.prompt({ sessionID: s.sessionID, text: "Plan the edit" })
        yield* s.ran
        yield* s.sessions.wait(s.sessionID).pipe(Effect.timeout("30 seconds"))

        expect(s.observed).toEqual(["plan"])
        // Mutation: record the configured default even when the session has an agent of its own. The undo then
        // returns to the reviewer.
        expect((yield* s.events())[0]).toMatchObject({ restore: { agent: "build" } })
        expect((yield* s.sessions.get(s.sessionID)).agent).toBe(Agent.ID.make("build"))
        const rows = yield* eventRows(s.db, s.sessionID)
        const agent = rows.filter((row) => row.type === AGENT_EVENT).at(-1)
        const revert = rows.find((row) => row.type === MODE_EVENT && row.data.source === "revert")
        // Mutation: name no agent as the one the undo leaves. Clients read the agent it switches from here.
        expect(agent?.data).toEqual({ sessionID: s.sessionID, agent: "build", previous: "plan" })
        // Mutation: put back the mode before the agent. The agent switches first, then the mode follows.
        expect(agent?.seq).toBeLessThan(revert?.seq ?? -1)
      }),
    ROW_LIMIT,
  )
})

// Class 7: an arming this build cannot read is undone to default with one log line, and the busy period still ends.
// Each row leaves out or mistypes one field of an arming the control shows is readable, so each field's check is pinned
// alone. The restore target, dont-ask, is neither the run's mode nor default, so a row the undo reads as its target fails.
// Mutations: read the arming without decoding it, and the undo dies inside the step that releases the claim, before the
// busy period's success is written; skip an unreadable arming, and it stays armed; make any one field optional, or let
// `back` be any value, and that field's row is undone to dont-ask.
const unreadable: ReadonlyArray<{ readonly name: string; readonly arming: string; readonly after: Permission.Mode }> = [
  {
    name: "control: a readable arming",
    arming: `{"mode":"dont-ask","allow_bypass":false,"moved":false}`,
    after: "dont-ask",
  },
  { name: "without its mode", arming: `{"allow_bypass":false,"moved":false}`, after: "default" },
  { name: "without bypass availability", arming: `{"mode":"dont-ask","moved":false}`, after: "default" },
  // As the build before the agent half of the undo wrote it.
  { name: "without moved", arming: `{"mode":"dont-ask","allow_bypass":false}`, after: "default" },
  {
    name: "with an agent to go back to that is not a name",
    arming: `{"mode":"dont-ask","allow_bypass":false,"moved":false,"back":5}`,
    after: "default",
  },
]

describe("an arming this build cannot read", () => {
  for (const row of unreadable)
    it.live(
      `is undone to default, and the busy period still ends: ${row.name}`,
      () =>
        Effect.gen(function* () {
          const s = yield* start()
          const held = yield* Deferred.make<void>()
          yield* s.llm.push(s.step("first", held))
          yield* s.select({ sessionID: s.sessionID, mode: "accept-edits", source: "api", scope: "run" })
          yield* s.sessions.prompt({ sessionID: s.sessionID, text: "Edit notes.txt" })
          yield* s.ran
          yield* s.db
            .update(SessionTable)
            .set({ permission_run: sql`${row.arming}` })
            .where(eq(SessionTable.id, s.sessionID))
            .run()
            .pipe(Effect.orDie)
          yield* Deferred.succeed(held, undefined)
          yield* s.sessions.wait(s.sessionID).pipe(Effect.timeout("30 seconds"))

          expect(yield* s.log()).toContain(SUCCEEDED_EVENT)
          expect(yield* s.armed()).toEqual({ run: null, mode: row.after })
          expect((yield* s.events()).at(-1)).toEqual({
            sessionID: s.sessionID,
            mode: row.after,
            ...(row.after === "default" ? {} : { allow_bypass: false }),
            source: "revert",
          })
          expect(yield* s.agents()).toEqual([])
        }),
      ROW_LIMIT,
    )

  // Class 7: each undo that cannot put back what its run recorded says so in one warning that names the session, and an
  // undo that can logs nothing. The undo runs in the test's fiber here, so its log lines reach the test's logger. Auto is
  // a target no run arms with (no session is kept in it), so its rows write the arming: `availability` refuses it for
  // disable_auto_mode, and for nothing that can decide its requests without it. Mutations: drop the warning for an arming
  // this build cannot read, or for a target the server refuses, and those rows log nothing; decide the target from
  // disable_bypass_permissions alone, and both auto rows are undone to auto; write a mode this build does not know as
  // recorded, and that row stores it and logs nothing; let a folder whose config cannot be read fail the undo, and that
  // row dies.
  const undoLogs: ReadonlyArray<{
    readonly name: string
    readonly arming: string
    readonly restrictions?: { readonly disable_bypass_permissions?: true; readonly disable_auto_mode?: true }
    readonly brokenFolder?: true
    readonly lines: (session: { readonly sessionID: Session.ID; readonly directory: string }) => unknown[]
    readonly after: Permission.Mode
  }> = [
    {
      name: "an arming this build cannot read",
      arming: `{"allow_bypass":false,"moved":false}`,
      lines: (session) => [
        ["Warn", ["unreadable run-scoped permission mode, undone to default", { sessionID: session.sessionID }]],
      ],
      after: "default",
    },
    {
      name: "a target of bypass that policy turned off",
      arming: `{"mode":"bypass","allow_bypass":true,"moved":false}`,
      restrictions: { disable_bypass_permissions: true },
      lines: (session) => [
        [
          "Warn",
          [
            "a run's undo target is unavailable, undone to default",
            { sessionID: session.sessionID, mode: "bypass", reason: "managed" },
          ],
        ],
      ],
      after: "default",
    },
    {
      name: "a target of auto that policy turned off",
      arming: `{"mode":"auto","allow_bypass":false,"moved":false}`,
      restrictions: { disable_auto_mode: true },
      lines: (session) => [
        [
          "Warn",
          [
            "a run's undo target is unavailable, undone to default",
            { sessionID: session.sessionID, mode: "auto", reason: "managed" },
          ],
        ],
      ],
      after: "default",
    },
    {
      name: "a target of auto, which nothing here can decide",
      arming: `{"mode":"auto","allow_bypass":false,"moved":false}`,
      lines: (session) => [
        [
          "Warn",
          [
            "a run's undo target is unavailable, undone to default",
            { sessionID: session.sessionID, mode: "auto", reason: "unsupported" },
          ],
        ],
      ],
      after: "default",
    },
    {
      name: "a target this build does not know",
      arming: `{"mode":"run-scope-unknown","allow_bypass":false,"moved":false}`,
      lines: (session) => [
        [
          "Warn",
          [
            "unknown permission mode, read as default",
            {
              value: "run-scope-unknown",
              from: `the run-scoped permission mode of session ${session.sessionID}`,
            },
          ],
        ],
      ],
      after: "default",
    },
    {
      name: "a folder whose config cannot be read, where no statement of it applies",
      arming: `{"mode":"bypass","allow_bypass":true,"moved":false}`,
      brokenFolder: true,
      lines: (session) => [
        [
          "Warn",
          [
            "location config could not be read, so no permission.mode statement of it applies to a run's undo",
            { sessionID: session.sessionID, directory: session.directory },
          ],
        ],
      ],
      after: "bypass",
    },
    {
      name: "control: a target other than bypass under the same policy",
      arming: `{"mode":"dont-ask","allow_bypass":true,"moved":false}`,
      restrictions: { disable_bypass_permissions: true },
      lines: () => [],
      after: "dont-ask",
    },
    {
      name: "control: a target of bypass that policy allows",
      arming: `{"mode":"bypass","allow_bypass":true,"moved":false}`,
      lines: () => [],
      after: "bypass",
    },
  ]
  for (const row of undoLogs)
    it.live(
      `an undo that cannot put back its target logs one warning: ${row.name}`,
      () =>
        Effect.gen(function* () {
          const s = yield* start({ allowBypass: true })
          yield* s.select({ sessionID: s.sessionID, mode: "accept-edits", source: "api", scope: "run" })
          yield* s.db
            .update(SessionTable)
            .set({ permission_run: sql`${row.arming}` })
            .where(eq(SessionTable.id, s.sessionID))
            .run()
            .pipe(Effect.orDie)
          if (row.restrictions !== undefined)
            yield* s.policy.set("file", { statements: [], restrictions: row.restrictions })
          const broken = yield* LayerMap.make(
            (_: Location.Ref) =>
              // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
              Layer.effectDiscard(Effect.die(new Error("broken location"))) as unknown as Layer.Layer<LocationServices>,
          )
          const lines: unknown[] = []
          yield* PermissionMode.revert(row.brokenFolder ? { ...s.undo, locations: broken } : s.undo, s.sessionID).pipe(
            Effect.provide(Logger.layer([Logger.make((entry) => lines.push([entry.logLevel, entry.message]))])),
          )
          expect(lines).toEqual(row.lines({ sessionID: s.sessionID, directory: s.directory }))
          expect(yield* s.armed()).toEqual({ run: null, mode: row.after })
        }),
      ROW_LIMIT,
    )

  // `revert` is exported for every caller that ends a run (permissions-5c's revocation among them), and a session can be
  // gone by the time one asks. No row reads as nothing armed. Mutation: test only for an arming of null
  // (`row?.run === null`), and the undo writes default for a session that does not exist.
  it.live(
    "an undo for a session that has no row writes nothing",
    () =>
      Effect.gen(function* () {
        const s = yield* start()
        const gone = Session.ID.make("ses_permission_run_gone")
        yield* PermissionMode.revert(s.undo, gone)
        expect(yield* eventRows(s.db, gone)).toEqual([])
        expect(yield* s.events()).toEqual([])
      }),
    ROW_LIMIT,
  )
})

describe("the folder config the undo reads", () => {
  // `revert` reads the config of the session's own Location, its folder and its workspace, as `starting` reads the
  // Location it is given. The folder rows above cover the folder, and none of their sessions has a workspace. A map whose
  // every Location fails records which one was asked for. Mutations: read the config of another folder, or of the
  // session's folder without its workspace, and the recorded Location differs.
  it.live(
    "the undo of a run reads the config of the session's own folder and workspace",
    () =>
      Effect.gen(function* () {
        const s = yield* start({ allowBypass: true })
        yield* s.select({ sessionID: s.sessionID, mode: "accept-edits", source: "api", scope: "run" })
        const workspaceID = Workspace.ID.make("wrk_permission_run")
        yield* s.db
          .update(SessionTable)
          .set({ workspace_id: workspaceID })
          .where(eq(SessionTable.id, s.sessionID))
          .run()
          .pipe(Effect.orDie)
        const asked: Location.Ref[] = []
        const recording = yield* LayerMap.make((ref: Location.Ref) => {
          const record = Effect.sync(() => asked.push(ref)).pipe(Effect.andThen(Effect.die(new Error("recorded"))))
          // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
          return Layer.effectDiscard(record) as unknown as Layer.Layer<LocationServices>
        })
        yield* PermissionMode.revert({ ...s.undo, locations: recording }, s.sessionID).pipe(
          Effect.provide(Logger.layer([Logger.make(() => undefined)])),
        )
        expect(asked.map((ref) => ({ directory: ref.directory, workspaceID: ref.workspaceID }))).toEqual([
          { directory: s.directory, workspaceID },
        ])
        expect(yield* s.armed()).toEqual({ run: null, mode: "default" })
      }),
    ROW_LIMIT,
  )
})

// Class 7 timing, review round 9: a policy change that lands while a run's undo is being decided. Both doors that undo a
// run run the same `revert`: the end of a busy period calls it for its session, and startup recovery calls `revertAll`
// (what `SessionRestart.revertRuns` runs). Each row holds the undo inside its read of the folder's config, through the
// Location map it is given, so the change lands at that moment every time.
//
// "while the undo reads the folder's config": policy turns bypass off during that read. The undo reads policy after it,
// so it puts back default with bypass availability off, and lifting the policy later puts back neither. Mutation: read
// policy before the folder's config, and the undo writes bypass with availability on, which state reads once policy is
// lifted.
//
// "after the undo read policy, as the revocation pass runs": the undo is given the policy as it was before the change,
// as one that read it just before the change would be, so it writes bypass. The change reaches the Location as its
// `config.updated`, and its revocation pass runs while the undo still holds the session's lock. An older root kept in
// bypass is moved first, which shows that the pass has listed its roots before the undo is released. The pass takes the
// session from `PermissionMode.selecting` and moves it to default once the undo has written. Mutation: leave the session
// out of `selecting` in `revert`, and the pass lists no such root, so the session stays in bypass and the wait for its
// move ends at its limit.
const doors = [
  { name: "the end of a busy period", undo: PermissionMode.revert },
  { name: "startup recovery", undo: (undo: PermissionMode.Undo) => PermissionMode.revertAll(undo) },
] as const

/** The undo's view of the server, with its read of the folder's config held until `release`. */
const holding = (
  undo: PermissionMode.Undo,
  entered: Deferred.Deferred<void>,
  release: Deferred.Deferred<void>,
): PermissionMode.Undo => ({
  ...undo,
  locations: {
    ...undo.locations,
    config: (ref) =>
      Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.andThen(
          Effect.suspend(() => undo.locations.config?.(ref) ?? Effect.die(new Error("the map reads no config"))),
        ),
      ),
  },
})

describe("a policy change while a run's undo is being decided", () => {
  for (const door of doors) {
    it.live(
      `${door.name}: policy turns bypass off while the undo reads the folder's config`,
      () =>
        Effect.gen(function* () {
          const s = yield* start({ allowBypass: true })
          yield* s.select({ sessionID: s.sessionID, mode: "bypass", source: "api" })
          yield* s.select({ sessionID: s.sessionID, mode: "accept-edits", source: "api", scope: "run" })
          const entered = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const undoing = yield* door
            .undo(holding(s.undo, entered, release), s.sessionID)
            .pipe(Effect.forkChild({ startImmediately: true }))
          yield* Deferred.await(entered).pipe(Effect.timeout("30 seconds"))
          yield* s.policy.set("file", { statements: [], restrictions: { disable_bypass_permissions: true } })
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(undoing).pipe(Effect.timeout("30 seconds"))

          expect(yield* s.armed()).toEqual({ run: null, mode: "default" })
          expect((yield* s.events()).at(-1)).toEqual({
            sessionID: s.sessionID,
            mode: "default",
            allow_bypass: false,
            source: "revert",
          })
          yield* s.policy.set("file", { statements: [], restrictions: {} })
          const lifted = yield* s.modes.state(s.sessionID)
          expect([lifted.mode, lifted.allow_bypass]).toEqual(["default", false])
        }),
      ROW_LIMIT,
    )

    it.live(
      `${door.name}: policy turns bypass off after the undo read it, as the revocation pass runs`,
      () =>
        Effect.gen(function* () {
          // The session `start` creates is the older root, kept in bypass.
          const s = yield* start({ allowBypass: true })
          yield* s.select({ sessionID: s.sessionID, mode: "bypass", source: "api" })
          const created = yield* s.sessions.create({
            location: s.location,
            title: "run scope",
            agent: Agent.ID.make("build"),
            allowBypass: true,
          })
          yield* s.select({ sessionID: created.id, mode: "bypass", source: "api" })
          yield* s.select({ sessionID: created.id, mode: "accept-edits", source: "api", scope: "run" })
          const before = s.policy.current()
          const entered = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const undoing = yield* door
            .undo(
              holding({ ...s.undo, policy: { ...s.undo.policy, current: () => before } }, entered, release),
              created.id,
            )
            .pipe(Effect.forkChild({ startImmediately: true }))
          yield* Deferred.await(entered).pipe(Effect.timeout("30 seconds"))
          yield* s.policy.set("file", { statements: [], restrictions: { disable_bypass_permissions: true } })
          yield* s.inLocation(s.bus.publish(Event.Updated, {}))
          const moved = (sessionID: Session.ID) =>
            modeEvents(s.db, sessionID).pipe(
              Effect.map((events) => events.some((data) => data.source === "policy")),
              Effect.repeat({ until: (done) => done, schedule: Schedule.spaced("20 millis") }),
            )
          yield* moved(s.sessionID).pipe(Effect.timeout("30 seconds"))
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(undoing).pipe(Effect.timeout("30 seconds"))
          yield* moved(created.id).pipe(Effect.timeout("10 seconds"))

          expect(yield* armed(s.db, created.id)).toEqual({ run: null, mode: "default" })
          expect((yield* modeEvents(s.db, created.id)).slice(-2)).toEqual([
            { sessionID: created.id, mode: "bypass", allow_bypass: true, source: "revert" },
            { sessionID: created.id, mode: "default", source: "policy" },
          ])
          // The undo leaves the set once it has written, as select does.
          expect(PermissionMode.selecting.has(created.id)).toBe(false)
          yield* s.policy.set("file", { statements: [], restrictions: {} })
          expect((yield* s.modes.state(created.id)).mode).toBe("default")
        }),
      ROW_LIMIT,
    )
  }
})
