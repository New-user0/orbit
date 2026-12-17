import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { eq, sql } from "drizzle-orm"
import { Context, Deferred, Effect, Exit, Layer, Logger, Scope, Stream } from "effect"
import { TestLLM } from "@orbit/ai/testing"
import { Permission } from "@orbit/schema/permission"
import { Agent } from "@orbit/core/agent"
import { Bus } from "@orbit/core/bus"
import { Database } from "@orbit/core/database/database"
import { Config } from "@orbit/core/config"
import { EventTable } from "@orbit/core/event/sql"
import { Instance } from "@orbit/core/instance"
import { ManagedPolicy } from "@orbit/core/managed-policy"
import { PermissionMode } from "@orbit/core/permission/mode"
import { Session } from "@orbit/core/session"
import { SessionEvent } from "@orbit/core/session/event"
import { SessionRestart } from "@orbit/core/session/execution/restart"
import { SessionTable } from "@orbit/core/session/sql"
import { modeServer, modeServerFiles } from "../fixture/mode-server"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import {
  AGENT_EVENT,
  MODE_EVENT,
  STARTED_EVENT,
  SYNTHETIC_EVENT,
  armed,
  armedBy,
  eventRows,
  host,
  lift,
  policyCells,
  refusalCells,
} from "../lib/permission-run"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

// permissions-5b T11, forced timing (D8): the mode is a durable fact of the session, so an execution that a restart
// recovers runs in the mode the session was left in. Each row holds the model's step on a Deferred that is never
// released, so the first server always stops in the middle of the step; a second server is then built over the same
// database file and recovers the claimed execution.

const it = testEffect(Layer.empty)

const rows: ReadonlyArray<{
  readonly name: string
  /** The selections made before the prompt, in order. */
  readonly selections: readonly Permission.Mode[]
  /** The person's own rule for edits, in their user config. */
  readonly editRule?: Permission.Effect
  /** The person's default agent; when set, the session has no agent of its own and runs as that default. */
  readonly defaultAgent?: string
  readonly stored: Permission.Mode
  readonly effective: Permission.Mode
  /** How the recovered execution's Write is decided, when the row asserts it. */
  readonly write?: "denied" | "asked"
}> = [
  // Plan is the plan agent, whose rules refuse an edit outside the plan folder.
  { name: "plan", selections: ["plan"], stored: "default", effective: "plan", write: "denied" },
  // Class 8: a session without an agent of its own runs as the configured default. Mutation: decide plan by the
  // session's own agent alone; the mode then resolves as default while the recovered execution still runs as plan.
  {
    name: "plan, as the default agent",
    selections: [],
    defaultAgent: "plan",
    stored: "default",
    effective: "plan",
    write: "denied",
  },
  {
    name: "default, after leaving plan",
    selections: ["plan", "default"],
    editRule: "ask",
    stored: "default",
    effective: "default",
    write: "asked",
  },
  // Mutation: keep the mode only in memory at select; this row reads default after the rebuild.
  { name: "accept-edits", selections: ["accept-edits"], stored: "accept-edits", effective: "accept-edits" },
]

describe("PermissionMode across a restart", () => {
  for (const row of rows)
    it.live(
      `a claimed execution resumes in its mode after a restart: ${row.name}`,
      () =>
        Effect.gen(function* () {
          const root = (yield* tmpdirScoped()).path
          const location = yield* modeServerFiles(root, {
            ...(row.editRule === undefined
              ? {}
              : { permissions: [{ action: "Edit", resource: "*", effect: row.editRule }] }),
            ...(row.defaultAgent === undefined ? {} : { default_agent: row.defaultAgent }),
          })
          const target = path.join(location.directory, "notes.txt")

          // The first server: the mode is selected, then the step is held until the server stops.
          const first = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
          const held = yield* Deferred.make<void>()
          yield* first.push(Stream.fromEffect(Deferred.await(held)).pipe(Stream.flatMap(() => Stream.empty)))
          const before = yield* Scope.make()
          const running = yield* Layer.buildWithScope(modeServer(root, first), before)
          const sessions = Context.get(running, Session.Service)
          const instances = Context.get(running, Instance.Service)
          const created = yield* sessions.create({
            location,
            ...(row.defaultAgent === undefined ? { agent: Agent.ID.make("build") } : {}),
          })
          const selecting = yield* instances.provide(created)(PermissionMode.Service.use(Effect.succeed))
          for (const mode of row.selections) yield* selecting.select({ sessionID: created.id, mode, source: "api" })
          yield* sessions.prompt({ sessionID: created.id, text: "Write notes.txt" })
          yield* first.wait(1)
          // Shutdown interruption keeps the execution claim, as a server that stops mid-step does.
          yield* Scope.close(before, Exit.void)

          // The second server, over the same database: the recovered execution asks the model again and writes.
          const second = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
          yield* second.push(TestLLM.tool("call-write", "Write", { file_path: target, content: "notes\n" }))
          yield* second.always(TestLLM.text("Done.", "text-done"))
          const after = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(after, Exit.void))
          const restarted = yield* Layer.buildWithScope(modeServer(root, second), after)
          const again = Context.get(restarted, Session.Service)
          const bus = Context.get(restarted, Bus.Service)
          const reopened = yield* again.get(created.id)
          expect(reopened.permissionMode).toBe(row.stored)
          const modes = yield* Context.get(restarted, Instance.Service).provide(reopened)(
            PermissionMode.Service.use(Effect.succeed),
          )
          expect((yield* modes.resolve(created.id)).rootMode).toBe(row.effective)
          if (row.write === undefined) return

          const asked: Permission.Request[] = []
          const firstAsk = yield* Deferred.make<Permission.Request>()
          yield* bus.subscribe(Permission.Event.Asked).pipe(
            Stream.runForEach((event) =>
              Effect.sync(() => asked.push(event.data)).pipe(Effect.andThen(Deferred.succeed(firstAsk, event.data))),
            ),
            Effect.forkScoped({ startImmediately: true }),
          )
          yield* Context.get(restarted, SessionRestart.Service).resumeSuspendedSessions
          if (row.write === "asked") {
            const request = yield* Deferred.await(firstAsk).pipe(Effect.timeout("30 seconds"))
            expect(request).toMatchObject({ sessionID: created.id, action: "Edit" })
            expect(
              yield* Effect.promise(() =>
                fs.access(target).then(
                  () => true,
                  () => false,
                ),
              ),
            ).toBe(false)
            return
          }
          // The model is asked again once the denied Write has its result; the session then goes idle.
          yield* second.wait(2).pipe(Effect.timeout("30 seconds"))
          yield* again.wait(created.id).pipe(Effect.timeout("30 seconds"))
          expect(asked).toEqual([])
          const messages = yield* again.messages({ sessionID: created.id, type: "assistant", order: "asc" })
          const write = messages
            .flatMap((message) => (message.type === "assistant" ? message.content : []))
            .find((part) => part.type === "tool" && part.name === "Write")
          expect(write).toMatchObject({ type: "tool", state: { status: "error" } })
          expect(
            yield* Effect.promise(() =>
              fs.access(target).then(
                () => true,
                () => false,
              ),
            ),
          ).toBe(false)
        }),
      CORE_STALL_LIMIT,
    )
})

// permissions-5b-p3 T15, forced timing (§2.11): a run's selection that a stopped server could not undo is undone when
// the next server starts, before it resumes any claimed execution, so the recovered step runs in the restored mode. The
// recovered step records the mode in force when it runs, which is what its permission checks read (permissions-7-p1
// turns that mode into decisions).
const runRows: ReadonlyArray<{
  readonly name: string
  readonly scope?: "run"
  /** Whether the first server stops in the middle of a step, rather than idle after the selection. */
  readonly midTurn: boolean
  readonly stored: Permission.Mode
  readonly reverts: number
}> = [
  // Mutation: undo the run's selection after recovery resumes executions. The restart notice that preparing the resume
  // writes then comes before the undo.
  { name: "killed mid-turn", scope: "run", midTurn: true, stored: "default", reverts: 1 },
  // Armed, and no busy period ever started.
  { name: "killed while idle", scope: "run", midTurn: false, stored: "default", reverts: 1 },
  // Control: a selection without the run scope stays across the restart.
  { name: "a selection without the run scope", midTurn: true, stored: "bypass", reverts: 0 },
]

describe("a run's selection across a restart", () => {
  for (const row of runRows)
    it.live(
      `a run killed mid-turn is reverted at startup recovery, before the execution resumes: ${row.name}`,
      () =>
        Effect.gen(function* () {
          const root = (yield* tmpdirScoped()).path
          const location = yield* modeServerFiles(root, {
            permissions: [{ action: "Edit", resource: "*", effect: "ask" }],
          })
          const target = path.join(location.directory, "notes.txt")

          // The first server: bypass is selected, then the step is held until the server stops.
          const first = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
          const held = yield* Deferred.make<void>()
          yield* first.push(Stream.fromEffect(Deferred.await(held)).pipe(Stream.flatMap(() => Stream.empty)))
          const before = yield* Scope.make()
          const running = yield* Layer.buildWithScope(modeServer(root, first), before)
          const sessions = Context.get(running, Session.Service)
          const created = yield* sessions.create({
            location,
            title: "run scope",
            agent: Agent.ID.make("build"),
            allowBypass: true,
          })
          const selecting = yield* Context.get(running, Instance.Service).provide(created)(
            PermissionMode.Service.use(Effect.succeed),
          )
          yield* selecting.select({ sessionID: created.id, mode: "bypass", source: "api", scope: row.scope })
          if (row.midTurn) {
            yield* sessions.prompt({ sessionID: created.id, text: "Write notes.txt" })
            yield* first.wait(1)
          }
          // Shutdown interruption keeps the execution claim, as a server that stops mid-step does.
          yield* Scope.close(before, Exit.void)

          // The second server, over the same database. Its first step records the mode it runs under, then writes.
          const second = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
          const after = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(after, Exit.void))
          const restarted = yield* Layer.buildWithScope(modeServer(root, second), after)
          const again = Context.get(restarted, Session.Service)
          const bus = Context.get(restarted, Bus.Service)
          const db = Context.get(restarted, Database.Service).db
          const modes = yield* Context.get(restarted, Instance.Service).provide(yield* again.get(created.id))(
            PermissionMode.Service.use(Effect.succeed),
          )
          const observed: Permission.Mode[] = []
          const write = row.scope === "run"
          yield* second.push(
            Stream.fromEffect(
              modes.resolve(created.id).pipe(
                Effect.orDie,
                Effect.flatMap((resolved) => Effect.sync(() => observed.push(resolved.rootMode))),
              ),
            ).pipe(
              Stream.flatMap(() =>
                Stream.fromIterable(
                  write
                    ? TestLLM.tool("call-write", "Write", { file_path: target, content: "notes\n" })
                    : TestLLM.text("Done.", "text-done"),
                ),
              ),
            ),
          )
          yield* second.always(TestLLM.text("Done.", "text-done"))
          const firstAsk = yield* Deferred.make<Permission.Request>()
          yield* bus.subscribe(Permission.Event.Asked).pipe(
            Stream.runForEach((event) => Deferred.succeed(firstAsk, event.data)),
            Effect.forkScoped({ startImmediately: true }),
          )
          const startedBefore = (yield* eventRows(db, created.id)).filter((event) => event.type === STARTED_EVENT)
          // A shutdown keeps the claim and the run's selection with it; only recovery undoes it. Mutation: undo it when
          // a shutdown interrupts the busy period too.
          expect((yield* armed(db, created.id))?.run).toEqual(
            row.scope === "run" ? { mode: "default", allow_bypass: true, moved: false } : null,
          )

          yield* Context.get(restarted, SessionRestart.Service).resumeSuspendedSessions
          if (row.midTurn && write) {
            const request = yield* Deferred.await(firstAsk).pipe(Effect.timeout("30 seconds"))
            expect(request).toMatchObject({ sessionID: created.id, action: "Edit" })
          }
          if (row.midTurn && !write) {
            yield* second.wait(1).pipe(Effect.timeout("30 seconds"))
            yield* again.wait(created.id).pipe(Effect.timeout("30 seconds"))
          }

          const events = yield* eventRows(db, created.id)
          const reverts = events.filter((event) => event.type === MODE_EVENT && event.data.source === "revert")
          expect(reverts).toHaveLength(row.reverts)
          expect(yield* armed(db, created.id)).toEqual({ run: null, mode: row.stored })
          if (!row.midTurn) {
            // Nothing was claimed, so nothing is resumed.
            expect(events.filter((event) => event.type === STARTED_EVENT)).toEqual(startedBefore)
            expect(yield* second.requests()).toEqual([])
            return
          }
          expect(observed).toEqual([row.stored])
          if (!write) return
          // The undo is written before the recovered execution starts.
          const resumed = events.filter((event) => event.type === STARTED_EVENT).at(-1)
          expect(resumed?.seq).toBeGreaterThan(startedBefore.at(-1)?.seq ?? Number.MAX_SAFE_INTEGER)
          expect(reverts[0]?.seq).toBeLessThan(resumed?.seq ?? -1)
          // Recovery undoes it before it prepares any resume, and preparing one writes the restart notice in recovery's
          // own fiber, so the notice orders the two even though the resumed execution starts in a fiber of its own.
          const notice = events.find(
            (event) =>
              event.type === SYNTHETIC_EVENT && event.seq > (startedBefore.at(-1)?.seq ?? Number.MAX_SAFE_INTEGER),
          )
          expect(notice).toBeDefined()
          expect(reverts[0]?.seq).toBeLessThan(notice?.seq ?? -1)
          expect(
            yield* Effect.promise(() =>
              fs.access(target).then(
                () => true,
                () => false,
              ),
            ),
          ).toBe(false)
        }),
      CORE_STALL_LIMIT,
    )
})

// Class 8, round 3, the restart column of the crossing table in mode-run-scope.test.ts: a run whose re-send entered plan
// mid-turn is undone at startup recovery, agent first, before the claimed execution resumes, so the recovered step runs
// as the session's own agent in its own mode. Mutations: take no agent to go back to from the first switch after the
// arming, or keep the switch mark on a re-send; the session then resumes in plan.
describe("a run's re-send that entered plan, across a restart", () => {
  it.live(
    "is undone at startup recovery, agent first, before the execution resumes",
    () =>
      Effect.gen(function* () {
        const root = (yield* tmpdirScoped()).path
        const location = yield* modeServerFiles(root, {})

        const first = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
        const held = yield* Deferred.make<void>()
        yield* first.push(Stream.fromEffect(Deferred.await(held)).pipe(Stream.flatMap(() => Stream.empty)))
        const before = yield* Scope.make()
        const running = yield* Layer.buildWithScope(modeServer(root, first), before)
        const sessions = Context.get(running, Session.Service)
        const created = yield* sessions.create({ location, title: "run scope", agent: Agent.ID.make("build") })
        const selecting = yield* Context.get(running, Instance.Service).provide(created)(
          PermissionMode.Service.use(Effect.succeed),
        )
        yield* selecting.select({ sessionID: created.id, mode: "accept-edits", source: "api", scope: "run" })
        yield* sessions.prompt({ sessionID: created.id, text: "Edit notes.txt" })
        yield* first.wait(1)
        yield* selecting.select({ sessionID: created.id, mode: "plan", source: "api", scope: "run" })
        yield* Scope.close(before, Exit.void)

        const second = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
        const after = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(after, Exit.void))
        const restarted = yield* Layer.buildWithScope(modeServer(root, second), after)
        const again = Context.get(restarted, Session.Service)
        const db = Context.get(restarted, Database.Service).db
        const modes = yield* Context.get(restarted, Instance.Service).provide(yield* again.get(created.id))(
          PermissionMode.Service.use(Effect.succeed),
        )
        const observed: Permission.Mode[] = []
        yield* second.push(
          Stream.fromEffect(
            modes.resolve(created.id).pipe(
              Effect.orDie,
              Effect.flatMap((resolved) => Effect.sync(() => observed.push(resolved.rootMode))),
            ),
          ).pipe(Stream.flatMap(() => Stream.fromIterable(TestLLM.text("Done.", "text-done")))),
        )
        yield* second.always(TestLLM.text("Done.", "text-done"))
        const startedBefore = (yield* eventRows(db, created.id)).filter((event) => event.type === STARTED_EVENT)
        expect((yield* again.get(created.id)).agent).toBe(Agent.ID.make("plan"))

        yield* Context.get(restarted, SessionRestart.Service).resumeSuspendedSessions
        yield* second.wait(1).pipe(Effect.timeout("30 seconds"))
        yield* again.wait(created.id).pipe(Effect.timeout("30 seconds"))

        expect(observed).toEqual(["default"])
        expect((yield* again.get(created.id)).agent).toBe(Agent.ID.make("build"))
        const events = yield* eventRows(db, created.id)
        const resumed = events.filter((event) => event.type === STARTED_EVENT).at(-1)
        expect(resumed?.seq).toBeGreaterThan(startedBefore.at(-1)?.seq ?? Number.MAX_SAFE_INTEGER)
        const back = events.filter((event) => event.type === AGENT_EVENT).at(-1)
        const revert = events.find((event) => event.type === MODE_EVENT && event.data.source === "revert")
        expect(back?.data).toEqual({ sessionID: created.id, agent: "build", previous: "plan" })
        expect(back?.seq).toBeLessThan(revert?.seq ?? -1)
        expect(revert?.seq).toBeLessThan(resumed?.seq ?? -1)
        expect(yield* armed(db, created.id)).toEqual({ run: null, mode: "default" })
      }),
    CORE_STALL_LIMIT,
  )
})

// Class 8, another client's change without a selection on this session: the organization's managed settings turn
// bypass off while the server is stopped. Startup recovery decides the restore target's availability when it undoes the
// run, before it resumes the claimed execution, so the resumed step never runs in bypass that policy turned off.
// The rows are every cell of `policyCells`, the same table the end of a busy period runs (mode-run-scope.test.ts), with
// the managed settings written while the server is stopped. Every other reason the server refuses bypass for runs in
// "every reason the server refuses the restore target, at startup recovery" below. Mutations, each failing the rows
// named (from, availability, policy): write the restore target's mode whatever `availability` says, and bypass/allowed/off
// resumes in bypass; write its bypass availability as recorded, and every allowed/off row keeps it.
describe("a run's undo across a restart, after policy turned bypass off", () => {
  for (const row of policyCells)
    it.live(
      `startup recovery puts back no bypass that policy turned off: ${row.name}`,
      () =>
        Effect.gen(function* () {
          const root = (yield* tmpdirScoped()).path
          const location = yield* modeServerFiles(root, {})

          // The first server: the run's selection is armed from `from`, then the step is held until the server stops.
          const first = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
          const held = yield* Deferred.make<void>()
          yield* first.push(Stream.fromEffect(Deferred.await(held)).pipe(Stream.flatMap(() => Stream.empty)))
          const before = yield* Scope.make()
          const running = yield* Layer.buildWithScope(modeServer(root, first), before)
          const sessions = Context.get(running, Session.Service)
          const created = yield* sessions.create({
            location,
            title: "run scope",
            agent: Agent.ID.make("build"),
            allowBypass: row.allowBypass,
          })
          const selecting = yield* Context.get(running, Instance.Service).provide(created)(
            PermissionMode.Service.use(Effect.succeed),
          )
          if (row.from !== "default") yield* selecting.select({ sessionID: created.id, mode: row.from, source: "api" })
          yield* selecting.select({
            sessionID: created.id,
            mode: row.from === "accept-edits" ? "dont-ask" : "accept-edits",
            source: "api",
            scope: "run",
          })
          yield* sessions.prompt({ sessionID: created.id, text: "Edit notes.txt" })
          yield* first.wait(1)
          yield* Scope.close(before, Exit.void)
          if (row.policy)
            yield* Effect.promise(() =>
              fs.writeFile(
                path.join(root, "managed", "managed-settings.json"),
                JSON.stringify({ managed: { disable_bypass_permissions: true } }),
              ),
            )

          // The second server reads the managed settings as it starts. Its first step records the mode it runs under.
          const second = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
          const after = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(after, Exit.void))
          const restarted = yield* Layer.buildWithScope(modeServer(root, second), after)
          const again = Context.get(restarted, Session.Service)
          const db = Context.get(restarted, Database.Service).db
          // Nothing builds the session's Location before recovery, so recovery reads the policy on its own, as it does
          // on the real server at boot.
          const inLocation = Context.get(restarted, Instance.Service).provide(yield* again.get(created.id))
          const observed: Permission.Mode[] = []
          yield* second.push(
            Stream.fromEffect(
              PermissionMode.Service.use((modes) => modes.resolve(created.id)).pipe(
                inLocation,
                Effect.orDie,
                Effect.flatMap((resolved) => Effect.sync(() => observed.push(resolved.rootMode))),
              ),
            ).pipe(Stream.flatMap(() => Stream.fromIterable(TestLLM.text("Done.", "text-done")))),
          )
          yield* second.always(TestLLM.text("Done.", "text-done"))
          expect((yield* armed(db, created.id))?.run).toEqual({
            mode: row.from,
            allow_bypass: row.allowBypass,
            moved: false,
          })

          yield* Context.get(restarted, SessionRestart.Service).resumeSuspendedSessions
          yield* second.wait(1).pipe(Effect.timeout("30 seconds"))
          yield* again.wait(created.id).pipe(Effect.timeout("30 seconds"))

          expect(observed).toEqual([row.revert.mode])
          expect(
            (yield* eventRows(db, created.id))
              .filter((event) => event.type === MODE_EVENT && event.data.source === "revert")
              .map((event) => event.data),
          ).toEqual([{ sessionID: created.id, source: "revert", ...row.revert }])
          expect(yield* armed(db, created.id)).toEqual({ run: null, mode: row.revert.mode })
          const modes = yield* PermissionMode.Service.use(Effect.succeed).pipe(inLocation)
          const state = yield* modes.state(created.id)
          expect([state.mode, state.allow_bypass]).toEqual([row.revert.mode, row.revert.allow_bypass])
          if (!row.policy) return
          // The second server read the policy: a selection of bypass is refused there too.
          const refused = yield* modes
            .select({ sessionID: created.id, mode: "bypass", source: "api" })
            .pipe(Effect.flip)
          expect(refused).toBeInstanceOf(PermissionMode.UnavailableError)
        }),
      CORE_STALL_LIMIT,
    )
})

// Class 8, every reason the server refuses the restore target (the coordinator decision of 3 Dec), at the second door:
// the reason turns on while the server is stopped (the root guard and the folder's statement as the next server's process
// and files, the managed reasons as the policy it holds before recovery), and startup recovery decides the target with
// `PermissionMode.availability` before it resumes the claimed execution. The rows are `refusalCells`, the table the end of
// a busy period runs (mode-run-scope.test.ts), so the folder's statement is in the project config of the session's own
// folder and its control puts it in another folder's. Lifting the reason once the work has ended puts back nothing.
// Mutations, each failing the rows named: decide the target from disable_bypass_permissions alone (every other refused
// bypass row resumes in bypass, and every other refused dont-ask row keeps bypass available); read no folder entries
// (the folder rows); read the config of the folder above the session's, `path.dirname(row.directory)` (the folder
// rows); read the config of the control's folder, `other` beside it (the folder rows and their controls); pass recovery
// a Probe the undo does not read (the root rows); write the target's mode whatever `availability` says (every refused
// bypass row); write bypass availability as recorded (every refused row keeps it).
describe("every reason the server refuses the restore target, at startup recovery", () => {
  for (const row of refusalCells)
    it.live(
      `startup recovery puts back only what the server allows: ${row.name}`,
      () =>
        Effect.gen(function* () {
          const root = (yield* tmpdirScoped()).path
          const location = yield* modeServerFiles(root, {})
          const process = host()

          // The first server: the run's selection is armed from `from`, then the step is held until the server stops.
          const first = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
          const held = yield* Deferred.make<void>()
          yield* first.push(Stream.fromEffect(Deferred.await(held)).pipe(Stream.flatMap(() => Stream.empty)))
          const before = yield* Scope.make()
          const running = yield* Layer.buildWithScope(modeServer(root, first, { host: process }), before)
          const sessions = Context.get(running, Session.Service)
          const created = yield* sessions.create({
            location,
            title: "run scope",
            agent: Agent.ID.make("build"),
            allowBypass: true,
          })
          const selecting = yield* Context.get(running, Instance.Service).provide(created)(
            PermissionMode.Service.use(Effect.succeed),
          )
          yield* selecting.select({ sessionID: created.id, mode: row.from, source: "api" })
          yield* selecting.select({ sessionID: created.id, mode: "accept-edits", source: "api", scope: "run" })
          yield* sessions.prompt({ sessionID: created.id, text: "Edit notes.txt" })
          yield* first.wait(1)
          yield* Scope.close(before, Exit.void)

          // The second server turns the reason on before recovery. Its Location has not started, so its config is read
          // from the files when recovery asks.
          const second = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
          const after = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(after, Exit.void))
          const restarted = yield* Layer.buildWithScope(modeServer(root, second, { host: process }), after)
          const again = Context.get(restarted, Session.Service)
          const db = Context.get(restarted, Database.Service).db
          const policy = Context.get(restarted, ManagedPolicy.Service)
          yield* row.off({ policy, host: process, root, reload: Effect.void })
          const inLocation = Context.get(restarted, Instance.Service).provide(yield* again.get(created.id))
          const observed: Permission.Mode[] = []
          yield* second.push(
            Stream.fromEffect(
              PermissionMode.Service.use((modes) => modes.resolve(created.id)).pipe(
                inLocation,
                Effect.orDie,
                Effect.flatMap((resolved) => Effect.sync(() => observed.push(resolved.rootMode))),
              ),
            ).pipe(Stream.flatMap(() => Stream.fromIterable(TestLLM.text("Done.", "text-done")))),
          )
          yield* second.always(TestLLM.text("Done.", "text-done"))
          expect((yield* armed(db, created.id))?.run).toEqual({ mode: row.from, allow_bypass: true, moved: false })

          yield* Context.get(restarted, SessionRestart.Service).resumeSuspendedSessions
          yield* second.wait(1).pipe(Effect.timeout("30 seconds"))
          yield* again.wait(created.id).pipe(Effect.timeout("30 seconds"))

          expect(observed).toEqual([row.revert.mode])
          const reverts = () =>
            eventRows(db, created.id).pipe(
              Effect.map((events) =>
                events
                  .filter((event) => event.type === MODE_EVENT && event.data.source === "revert")
                  .map((event) => event.data),
              ),
            )
          expect(yield* reverts()).toEqual([{ sessionID: created.id, source: "revert", ...row.revert }])
          expect(yield* armed(db, created.id)).toEqual({ run: null, mode: row.revert.mode })
          const modes = yield* PermissionMode.Service.use(Effect.succeed).pipe(inLocation)
          const ended = yield* modes.state(created.id)
          expect([ended.mode, ended.allow_bypass]).toEqual([row.revert.mode, row.revert.allow_bypass])
          if (!row.revert.allow_bypass) {
            // The second server refuses a selection of bypass for the same reason.
            const refused = yield* modes
              .select({ sessionID: created.id, mode: "bypass", source: "api" })
              .pipe(Effect.flip)
            expect(refused).toBeInstanceOf(PermissionMode.UnavailableError)
          }

          // The Location runs now, so lifting the folder's statement has it read its config again.
          const config = yield* Config.Service.use(Effect.succeed).pipe(inLocation)
          yield* lift({
            policy,
            host: process,
            root,
            reload: Effect.suspend(() =>
              config.reload === undefined
                ? Effect.die(new Error("the Location's config cannot reload"))
                : config.reload(),
            ),
          })
          const lifted = yield* modes.state(created.id)
          expect([lifted.mode, lifted.allow_bypass]).toEqual([row.revert.mode, row.revert.allow_bypass])
          expect(yield* reverts()).toHaveLength(1)
        }),
      CORE_STALL_LIMIT,
    )
})

// Class 7: an arming this build cannot read costs only its own session. Startup recovery undoes it to default with one
// log line and still resumes every claimed execution. Mutations: read the arming without decoding it, and recovery dies
// before it resumes anything; skip an unreadable arming, and it stays armed. The claimed session holds a run's arming
// of its own, so recovery has two armed sessions to undo. Mutation: undo only one of the armed sessions it lists, and
// the other stays armed.
describe("an arming this build cannot read, across a restart", () => {
  it.live(
    "is undone to default at startup recovery, and a claimed sibling still resumes, its own run undone too",
    () =>
      Effect.gen(function* () {
        const root = (yield* tmpdirScoped()).path
        const location = yield* modeServerFiles(root, {})

        // The first server: one session is claimed mid-step, and an idle sibling holds an arming no build writes.
        const first = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
        const held = yield* Deferred.make<void>()
        yield* first.push(Stream.fromEffect(Deferred.await(held)).pipe(Stream.flatMap(() => Stream.empty)))
        const before = yield* Scope.make()
        const running = yield* Layer.buildWithScope(modeServer(root, first), before)
        const sessions = Context.get(running, Session.Service)
        const claimed = yield* sessions.create({ location, title: "claimed", agent: Agent.ID.make("build") })
        const sibling = yield* sessions.create({ location, title: "sibling", agent: Agent.ID.make("build") })
        yield* Context.get(running, Database.Service)
          .db.update(SessionTable)
          .set({ permission_run: sql`'{"allow_bypass":false}'` })
          .where(eq(SessionTable.id, sibling.id))
          .run()
          .pipe(Effect.orDie)
        const selecting = yield* Context.get(running, Instance.Service).provide(claimed)(
          PermissionMode.Service.use(Effect.succeed),
        )
        yield* selecting.select({ sessionID: claimed.id, mode: "accept-edits", source: "api", scope: "run" })
        yield* sessions.prompt({ sessionID: claimed.id, text: "Write notes.txt" })
        yield* first.wait(1)
        yield* Scope.close(before, Exit.void)

        const second = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
        yield* second.always(TestLLM.text("Done.", "text-done"))
        const after = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(after, Exit.void))
        const restarted = yield* Layer.buildWithScope(modeServer(root, second), after)
        const db = Context.get(restarted, Database.Service).db
        yield* Context.get(restarted, SessionRestart.Service).resumeSuspendedSessions
        yield* second.wait(1).pipe(Effect.timeout("30 seconds"))
        yield* Context.get(restarted, Session.Service).wait(claimed.id).pipe(Effect.timeout("30 seconds"))

        expect(yield* armed(db, sibling.id)).toEqual({ run: null, mode: "default" })
        expect(
          (yield* eventRows(db, sibling.id)).filter((event) => event.type === MODE_EVENT).map((event) => event.data),
        ).toEqual([{ sessionID: sibling.id, mode: "default", source: "revert" }])
        expect(yield* armed(db, claimed.id)).toEqual({ run: null, mode: "default" })
        expect(
          (yield* eventRows(db, claimed.id))
            .filter((event) => event.type === MODE_EVENT)
            .map((event) => event.data)
            .at(-1),
        ).toEqual({ sessionID: claimed.id, mode: "default", allow_bypass: false, source: "revert" })
      }),
    CORE_STALL_LIMIT,
  )
})

// Class 7 timeout, side fix 2 after review round 11: a recovering server awaits its undos before it serves, and each
// reads the armed session's folder config. Here that folder's config never answers, as an unresponsive network share's
// would not: the Location's config build waits on a Deferred that is never completed. The undo reads it as a folder that
// cannot be read once its limit (`PermissionMode.UndoReadLimit`) passes, with one log line, so recovery's undo ends and
// the server starts. Mutation: read the folder's config without the limit, and recovery's undo never ends, so the row's
// own deadline fails it.
describe("a folder whose config never answers, at startup recovery", () => {
  it.live(
    "the undo reads it as a folder that cannot be read once its limit passes, and the server starts",
    () =>
      Effect.gen(function* () {
        const root = (yield* tmpdirScoped()).path
        const location = yield* modeServerFiles(root, {})

        // The first server: a run selects bypass and the server stops while it is armed.
        const first = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
        const before = yield* Scope.make()
        const running = yield* Layer.buildWithScope(modeServer(root, first), before)
        const created = yield* Context.get(running, Session.Service).create({
          location,
          title: "run scope",
          agent: Agent.ID.make("build"),
          allowBypass: true,
        })
        const selecting = yield* Context.get(running, Instance.Service).provide(created)(
          PermissionMode.Service.use(Effect.succeed),
        )
        yield* selecting.select({ sessionID: created.id, mode: "bypass", source: "api", scope: "run" })
        yield* Scope.close(before, Exit.void)

        // The second server: every Location's config build waits for `never`.
        const never = yield* Deferred.make<void>()
        const second = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
        const after = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(after, Exit.void))
        const restarted = yield* Layer.buildWithScope(
          modeServer(root, second, {
            replace: [
              Config.node.replace(Config.node.mapLayer((layer) => layer.pipe(Layer.tap(() => Deferred.await(never))))),
            ],
          }),
          after,
        )
        const lines: unknown[] = []
        yield* Context.get(restarted, SessionRestart.Service).revertRuns.pipe(
          Effect.provideService(PermissionMode.UndoReadLimit, "100 millis"),
          Effect.provide(Logger.layer([Logger.make((entry) => lines.push([entry.logLevel, entry.message]))])),
          Effect.timeout("30 seconds"),
        )

        expect(lines).toContainEqual([
          "Warn",
          [
            "location config could not be read, so no permission.mode statement of it applies to a run's undo",
            { sessionID: created.id, directory: location.directory },
          ],
        ])
        expect(yield* armed(Context.get(restarted, Database.Service).db, created.id)).toEqual({
          run: null,
          mode: "default",
        })
      }),
    CORE_STALL_LIMIT,
  )
})

// Class 7 timing, review round 9: work admitted before recovery finishes. A server that recovers awaits
// `SessionRestart.revertRuns` before it admits any request and forks only `resumeSuspendedSessions` (process.ts,
// fetch.ts and the SDK host; their rows are in packages/server/test/session-restart-policy.test.ts), so a prompt sent
// at boot, before the forked resume has run at all, starts its busy period in the restored mode. The run that armed
// was killed while idle, so the prompt is new work rather than a resumed claim. Each row stops recovery where the
// server stops waiting for it: after `revertRuns`, with the resume not called.
//
// "a prompt sent at boot": the step runs in default, the mode before the killed run's bypass, and the undo is written
// before the prompt's busy period starts. Mutation: undo armed runs only in `resumeSuspendedSessions` (`revertRuns`
// undoes nothing), and the session is still armed, in bypass, when the server would serve.
// "a run armed after the boot's undo": a run of this server arms after `revertRuns`, and the forked resume that follows
// leaves its arming alone, since the undo runs once per server. Mutation: have `resumeSuspendedSessions` call
// `PermissionMode.revertAll` again rather than the cached `revertRuns`, and the live run's arming is undone.
describe("work admitted at boot, before startup recovery resumes anything", () => {
  const bootRows = [
    { name: "a prompt sent at boot runs in the mode the killed run's undo restores", rearm: false },
    { name: "a run armed after the boot's undo keeps its arming through the resume", rearm: true },
  ] as const
  for (const row of bootRows)
    it.live(
      row.name,
      () =>
        Effect.gen(function* () {
          const root = (yield* tmpdirScoped()).path
          const location = yield* modeServerFiles(root, {})

          // The first server: a run selects bypass and is killed before it sends any prompt.
          const first = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
          const before = yield* Scope.make()
          const running = yield* Layer.buildWithScope(modeServer(root, first), before)
          const created = yield* Context.get(running, Session.Service).create({
            location,
            title: "run scope",
            agent: Agent.ID.make("build"),
            allowBypass: true,
          })
          const selecting = yield* Context.get(running, Instance.Service).provide(created)(
            PermissionMode.Service.use(Effect.succeed),
          )
          yield* selecting.select({ sessionID: created.id, mode: "bypass", source: "api", scope: "run" })
          yield* Scope.close(before, Exit.void)

          const second = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
          const after = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(after, Exit.void))
          const restarted = yield* Layer.buildWithScope(modeServer(root, second), after)
          const again = Context.get(restarted, Session.Service)
          const db = Context.get(restarted, Database.Service).db
          const restart = Context.get(restarted, SessionRestart.Service)
          const modes = yield* Context.get(restarted, Instance.Service).provide(yield* again.get(created.id))(
            PermissionMode.Service.use(Effect.succeed),
          )
          expect((yield* armed(db, created.id))?.run).toEqual({ mode: "default", allow_bypass: true, moved: false })

          // What each entry point waits for before it serves.
          yield* restart.revertRuns
          expect(yield* armed(db, created.id)).toEqual({ run: null, mode: "default" })

          if (row.rearm) {
            yield* modes.select({ sessionID: created.id, mode: "bypass", source: "api", scope: "run" })
            yield* restart.resumeSuspendedSessions
            expect(yield* armed(db, created.id)).toEqual({
              run: { mode: "default", allow_bypass: true, moved: false },
              mode: "bypass",
            })
            expect((yield* modes.state(created.id)).mode).toBe("bypass")
            return
          }

          const observed: Permission.Mode[] = []
          yield* second.push(
            Stream.fromEffect(
              modes.resolve(created.id).pipe(
                Effect.orDie,
                Effect.flatMap((resolved) => Effect.sync(() => observed.push(resolved.rootMode))),
              ),
            ).pipe(Stream.flatMap(() => Stream.fromIterable(TestLLM.text("Done.", "text-done")))),
          )
          yield* again.prompt({ sessionID: created.id, text: "Edit notes.txt" })
          yield* second.wait(1).pipe(Effect.timeout("30 seconds"))
          yield* again.wait(created.id).pipe(Effect.timeout("30 seconds"))

          expect(observed).toEqual(["default"])
          const events = yield* eventRows(db, created.id)
          const revert = events.find((event) => event.type === MODE_EVENT && event.data.source === "revert")
          const started = events.find((event) => event.type === STARTED_EVENT)
          expect(revert?.seq).toBeLessThan(started?.seq ?? -1)
        }),
      CORE_STALL_LIMIT,
    )
})

// Class 8, review round 10: a run's selection made on a server that does not recover (the CLI's private `orb serve
// --stdio`) outlives that server, and another server on the same database file (the managed server, whose startup
// undo already ran) runs the session's next prompt. The arming records the server process that made it, and a busy
// period of any other process undoes it before it claims the session, as a run's selection of another process does
// before it arms; a server's own arming is kept for its own busy period. Server A is built first and its startup undo
// awaited; server B arms bypass from default and then stops, or is abandoned as a process that died; A then prompts.
// Each row's step on A records the mode in force when it runs. Mutations: drop the undo before a busy period starts
// (execution.ts `started`), and every B row but "A's run selects after B's" runs in bypass; drop the undo before a
// run's selection arms, and "A's run selects after B's" runs in default; drop the arming's record of its process, or
// undo every arming at a busy period's start, and "control: A's own arming" runs in default. A subagent session runs in
// its root's mode and has no arming of its own, so a busy period of one undoes its root's (side fix 2 after review
// round 11). Mutations: undo the arming of the session whose busy period starts rather than its root's, and "B died, A
// prompts a subagent session" runs in bypass; stop the walk to the root after one parent, and "B died, A prompts a
// subagent session of a subagent session" runs in bypass.
describe("two servers over one database file", () => {
  const twoServerRows: ReadonlyArray<{
    readonly name: string
    /** Who arms the run: B, or A itself. */
    readonly arms: "A" | "B"
    /** How B ends before A prompts: stopped, or abandoned without its scope closing, as a process that died. */
    readonly ends?: "stopped" | "died"
    /** Whether B prompts and holds its step before it ends. */
    readonly midTurn?: boolean
    /** A run's selection that A makes before it prompts. */
    readonly select?: Permission.Mode
    /** The mode A's step runs in. */
    readonly observed: Permission.Mode
    /** Whether A's busy period undoes another process's arming before it starts, rather than its own when it ends. */
    readonly foreign: boolean
    /**
     * Whether A prompts a subagent session of the armed session, or a subagent session of one of those, rather than the
     * root. Each runs in the root's mode while the configured depth reaches it.
     */
    readonly prompts?: "child" | "grandchild"
  }> = [
    { name: "B stopped mid-turn", arms: "B", ends: "stopped", midTurn: true, observed: "default", foreign: true },
    { name: "B stopped while idle", arms: "B", ends: "stopped", observed: "default", foreign: true },
    { name: "B died mid-turn", arms: "B", ends: "died", midTurn: true, observed: "default", foreign: true },
    { name: "B died while idle", arms: "B", ends: "died", observed: "default", foreign: true },
    {
      name: "A's run selects after B's",
      arms: "B",
      ends: "stopped",
      select: "accept-edits",
      observed: "accept-edits",
      foreign: false,
    },
    { name: "control: A's own arming", arms: "A", observed: "bypass", foreign: false },
    // Side fix 2 after review round 11: a subagent session never has an arming of its own.
    {
      name: "B died, A prompts a subagent session",
      arms: "B",
      ends: "died",
      observed: "default",
      foreign: true,
      prompts: "child",
    },
    // Two levels below the root, with a configured depth that reaches it, so the walk to the root goes past the parent.
    {
      name: "B died, A prompts a subagent session of a subagent session",
      arms: "B",
      ends: "died",
      observed: "default",
      foreign: true,
      prompts: "grandchild",
    },
    // A's own run lasts for its root's busy period, so a subagent session's busy period leaves it armed.
    {
      name: "control: A's own arming, A prompts a subagent session",
      arms: "A",
      observed: "bypass",
      foreign: false,
      prompts: "child",
    },
  ]
  for (const row of twoServerRows)
    it.live(
      `the other server's next prompt runs in the restore target: ${row.name}`,
      () =>
        Effect.gen(function* () {
          const root = (yield* tmpdirScoped()).path
          const location = yield* modeServerFiles(
            root,
            row.prompts === "grandchild" ? { experimental: { subagent_depth: 2 } } : {},
          )

          // Server A, the managed server: it recovered when it started, before B existed.
          const llmA = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
          const scopeA = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(scopeA, Exit.void))
          const a = yield* Layer.buildWithScope(modeServer(root, llmA), scopeA)
          yield* Context.get(a, SessionRestart.Service).revertRuns
          const sessionsA = Context.get(a, Session.Service)
          const db = Context.get(a, Database.Service).db
          const created = yield* sessionsA.create({
            location,
            title: "run scope",
            agent: Agent.ID.make("build"),
            allowBypass: true,
          })
          const modesA = yield* Context.get(a, Instance.Service).provide(created)(
            PermissionMode.Service.use(Effect.succeed),
          )

          // Server B, a private server on the same database file.
          const llmB = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
          const held = yield* Deferred.make<void>()
          yield* llmB.push(Stream.fromEffect(Deferred.await(held)).pipe(Stream.flatMap(() => Stream.empty)))
          const scopeB = yield* Scope.make()
          // A process that died never ran its finalizers; the test closes its scope only once the row is over.
          yield* Effect.addFinalizer(() => Scope.close(scopeB, Exit.void))
          const b = yield* Layer.buildWithScope(modeServer(root, llmB), scopeB)
          const modesB = yield* Context.get(b, Instance.Service).provide(created)(
            PermissionMode.Service.use(Effect.succeed),
          )
          yield* (row.arms === "A" ? modesA : modesB).select({
            sessionID: created.id,
            mode: "bypass",
            source: "api",
            scope: "run",
          })
          expect(yield* armedBy(db, created.id)).toBe(Context.get(row.arms === "A" ? a : b, PermissionMode.Boot).id)
          if (row.midTurn) {
            yield* Context.get(b, Session.Service).prompt({ sessionID: created.id, text: "Write notes.txt" })
            yield* llmB.wait(1)
          }
          if (row.ends === "stopped") yield* Scope.close(scopeB, Exit.void)
          expect(yield* armed(db, created.id)).toEqual({
            run: { mode: "default", allow_bypass: true, moved: false },
            mode: "bypass",
          })

          if (row.select !== undefined) {
            yield* modesA.select({ sessionID: created.id, mode: row.select, source: "api", scope: "run" })
            expect(yield* armedBy(db, created.id)).toBe(Context.get(a, PermissionMode.Boot).id)
          }
          // Titled subagent sessions, so that no title request reaches the scripted model.
          const child =
            row.prompts === undefined ? undefined : yield* sessionsA.create({ parentID: created.id, title: "subagent" })
          const target =
            child === undefined
              ? created.id
              : row.prompts === "grandchild"
                ? (yield* sessionsA.create({ parentID: child.id, title: "nested subagent" })).id
                : child.id
          // Every session's events in the order they were written, since the undo is the root's and the busy period
          // may be a subagent session's.
          const written = db
            .select({
              order: sql<number>`rowid`,
              aggregate: EventTable.aggregate_id,
              type: EventTable.type,
              data: EventTable.data,
            })
            .from(EventTable)
            .orderBy(sql`rowid`)
            .all()
            .pipe(Effect.orDie)
          const before = (yield* written).at(-1)?.order ?? -1
          const observed: Permission.Mode[] = []
          yield* llmA.push(
            Stream.fromEffect(
              modesA.resolve(target).pipe(
                Effect.orDie,
                Effect.flatMap((resolved) => Effect.sync(() => observed.push(resolved.rootMode))),
              ),
            ).pipe(Stream.flatMap(() => Stream.fromIterable(TestLLM.text("Done.", "text-done")))),
          )
          yield* llmA.always(TestLLM.text("Done.", "text-done"))
          yield* sessionsA.prompt({ sessionID: target, text: "Edit notes.txt" })
          yield* llmA.wait(1).pipe(Effect.timeout("30 seconds"))
          yield* sessionsA.wait(target).pipe(Effect.timeout("30 seconds"))

          expect(observed).toEqual([row.observed])
          const events = (yield* written).filter((event) => event.order > before)
          const reverts = events.filter(
            (event) => event.aggregate === created.id && event.type === MODE_EVENT && event.data.source === "revert",
          )
          const started = events.find((event) => event.aggregate === target && event.type === STARTED_EVENT)
          // Another process's arming is undone before A's busy period starts; A's own is undone when the root's ends,
          // and a subagent session's busy period leaves it armed.
          if (row.prompts !== undefined && !row.foreign) {
            expect(reverts).toEqual([])
            expect(yield* armed(db, created.id)).toEqual({
              run: { mode: "default", allow_bypass: true, moved: false },
              mode: "bypass",
            })
            return
          }
          expect(reverts).toHaveLength(1)
          if (row.foreign) expect(reverts[0]?.order).toBeLessThan(started?.order ?? -1)
          if (!row.foreign) expect(reverts[0]?.order).toBeGreaterThan(started?.order ?? Number.MAX_SAFE_INTEGER)
          expect(yield* armed(db, created.id)).toEqual({ run: null, mode: "default" })
        }),
      CORE_STALL_LIMIT,
    )
})

// Class 7, side fix 3 after review round 11: before a busy period starts, the walk to the root reads the parent chain
// from the database, where a forged row can break it. A chain that loops ends the walk at the session it would come
// back to, and a parent that is missing ends it there, so the busy period still starts. Its step runs in default, as
// the mode's own walk reads such a chain. A walk that never ends reads the database without pause and starves the fiber
// that would time the wait out, so each row's deadline is its test limit (30 s), which the runner keeps: a walk that
// never ends fails the row there and the run goes on. Mutations: drop the guard against a chain that loops, and "a
// chain that loops" fails on that limit; read a missing parent as a session (`session!.parentID`), and "a parent that
// is missing" never starts its busy period.
describe("a subagent session whose parent chain is broken", () => {
  const brokenRows = [
    { name: "a chain that loops", parent: "loop" },
    { name: "a parent that is missing", parent: "missing" },
  ] as const
  for (const row of brokenRows)
    it.live(
      `its busy period still starts, and its step runs in default: ${row.name}`,
      () =>
        Effect.gen(function* () {
          const root = (yield* tmpdirScoped()).path
          const location = yield* modeServerFiles(root, {})
          const llm = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
          const server = yield* Layer.build(modeServer(root, llm))
          const sessions = Context.get(server, Session.Service)
          const db = Context.get(server, Database.Service).db
          const top = yield* sessions.create({ location, title: "run scope", agent: Agent.ID.make("build") })
          const child = yield* sessions.create({ parentID: top.id, title: "subagent" })
          // The loop runs from the subagent session to its parent and back; the missing parent was never written.
          yield* db
            .update(SessionTable)
            .set({ parent_id: row.parent === "loop" ? child.id : Session.ID.make("ses_permission_run_missing_parent") })
            .where(eq(SessionTable.id, row.parent === "loop" ? top.id : child.id))
            .run()
            .pipe(Effect.orDie)
          const started = yield* Deferred.make<void>()
          yield* Context.get(server, Bus.Service)
            .subscribe(SessionEvent.Execution.Started)
            .pipe(
              Stream.runForEach((event) =>
                event.data.sessionID === child.id ? Deferred.succeed(started, undefined) : Effect.void,
              ),
              Effect.forkScoped({ startImmediately: true }),
            )
          const modes = yield* Context.get(server, Instance.Service).provide(child)(
            PermissionMode.Service.use(Effect.succeed),
          )
          const observed: Permission.Mode[] = []
          yield* llm.push(
            Stream.fromEffect(
              modes.resolve(child.id).pipe(
                Effect.orDie,
                Effect.flatMap((resolved) => Effect.sync(() => observed.push(resolved.rootMode))),
              ),
            ).pipe(Stream.flatMap(() => Stream.fromIterable(TestLLM.text("Done.", "text-done")))),
          )
          yield* llm.always(TestLLM.text("Done.", "text-done"))
          yield* sessions.prompt({ sessionID: child.id, text: "Edit notes.txt" })
          yield* Deferred.await(started).pipe(Effect.timeout("20 seconds"))
          yield* sessions.wait(child.id).pipe(Effect.timeout("20 seconds"))

          expect(observed).toEqual(["default"])
        }),
      CORE_STALL_LIMIT,
    )
})

// Class 8, review round 11: the rows above give each server a process id of its own, so none of them holds the
// `PermissionMode.Boot` that a shipped server builds. Here server B, the private server, is a real child process that
// builds the default Boot, arms bypass for a run, and is killed, as a process that died; server A, the managed server,
// is built in this process with the default Boot as well, and prompts. Mutation: give every process the same Boot id
// (mode.ts `processID`), and A takes B's arming for its own, so its step runs in bypass and the undo comes after its busy
// period starts.
describe("a private server in a process of its own", () => {
  it.live(
    "the managed server's next prompt runs in the restore target of a run that a dead process armed",
    () =>
      Effect.gen(function* () {
        const root = (yield* tmpdirScoped()).path
        const location = yield* modeServerFiles(root, {})

        // Server A, the managed server: it recovered when it started, before B existed.
        const llm = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
        const a = yield* Layer.build(modeServer(root, llm, { boot: "process" }))
        yield* Context.get(a, SessionRestart.Service).revertRuns
        const sessions = Context.get(a, Session.Service)
        const db = Context.get(a, Database.Service).db
        const created = yield* sessions.create({
          location,
          title: "run scope",
          agent: Agent.ID.make("build"),
          allowBypass: true,
        })
        const modes = yield* Context.get(a, Instance.Service).provide(created)(
          PermissionMode.Service.use(Effect.succeed),
        )

        // Server B: the child inherits this run's environment, and with it the run's shared transpiler cache. It is
        // killed in a finalizer too, so a row that fails or times out never leaves it running.
        const child = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.spawn(
              [
                process.execPath,
                "run",
                path.join(import.meta.dir, "..", "fixture", "mode-arm-child.ts"),
                root,
                created.id,
              ],
              { cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
            ),
          ),
          (spawned) =>
            Effect.promise(async () => {
              spawned.kill("SIGKILL")
              await spawned.exited
            }),
        )
        // The child's report once it has armed, among its log lines, or what it wrote when it ended without one.
        const report = yield* Effect.promise(async () => {
          const reader = child.stdout.getReader()
          const decoder = new TextDecoder()
          const read = async (text: string): Promise<string> => {
            const line = text
              .split(/\r?\n/)
              .find((item, index, all) => index < all.length - 1 && item.startsWith('{"boot":'))
            if (line !== undefined) return line
            const chunk = await reader.read()
            if (chunk.done) return text + (await new Response(child.stderr).text())
            return read(text + decoder.decode(chunk.value, { stream: true }))
          }
          return read("")
        }).pipe(Effect.timeout("30 seconds"))
        expect(report).toStartWith('{"boot":')
        const boot = (JSON.parse(report) as { readonly boot: string }).boot
        yield* Effect.promise(async () => {
          child.kill("SIGKILL")
          await child.exited
        })

        expect(yield* armedBy(db, created.id)).toBe(boot)
        expect(boot).not.toBe(Context.get(a, PermissionMode.Boot).id)
        expect(yield* armed(db, created.id)).toEqual({
          run: { mode: "default", allow_bypass: true, moved: false },
          mode: "bypass",
        })

        const before = (yield* eventRows(db, created.id)).at(-1)?.seq ?? -1
        const observed: Permission.Mode[] = []
        yield* llm.push(
          Stream.fromEffect(
            modes.resolve(created.id).pipe(
              Effect.orDie,
              Effect.flatMap((resolved) => Effect.sync(() => observed.push(resolved.rootMode))),
            ),
          ).pipe(Stream.flatMap(() => Stream.fromIterable(TestLLM.text("Done.", "text-done")))),
        )
        yield* llm.always(TestLLM.text("Done.", "text-done"))
        yield* sessions.prompt({ sessionID: created.id, text: "Edit notes.txt" })
        yield* llm.wait(1).pipe(Effect.timeout("30 seconds"))
        yield* sessions.wait(created.id).pipe(Effect.timeout("30 seconds"))

        expect(observed).toEqual(["default"])
        const events = (yield* eventRows(db, created.id)).filter((event) => event.seq > before)
        const reverts = events.filter((event) => event.type === MODE_EVENT && event.data.source === "revert")
        expect(reverts).toHaveLength(1)
        expect(reverts[0]?.seq).toBeLessThan(events.find((event) => event.type === STARTED_EVENT)?.seq ?? -1)
        expect(yield* armed(db, created.id)).toEqual({ run: null, mode: "default" })
      }),
    CORE_STALL_LIMIT,
  )
})
