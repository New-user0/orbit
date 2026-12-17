import { describe, expect } from "bun:test"
import { Cause, Effect, Exit, Fiber, Layer, LayerMap, Scheduler } from "effect"
import { TestClock } from "effect/testing"
import { eq } from "drizzle-orm"
import { Database } from "@orbit/core/database/database"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { makeGlobalNode } from "@orbit/util/effect/app-node"
import { Bus } from "@orbit/core/bus"
import { FileAccess } from "@orbit/core/file-access"
import { Location } from "@orbit/core/location"
import { Permission } from "@orbit/core/permission"
import { Project } from "@orbit/core/project"
import { ProjectTable } from "@orbit/core/project/sql"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { SessionMessage } from "@orbit/core/session/message"
import { SessionProjector } from "@orbit/core/session/projector"
import { SessionExecution } from "@orbit/core/session/execution"
import { SessionInbox } from "@orbit/core/session/inbox"
import { SessionInboxTable, SessionTable } from "@orbit/core/session/sql"
import { SessionStore } from "@orbit/core/session/store"
import { LocationServiceMap } from "@orbit/core/location-service-map"
import type { LocationServices } from "@orbit/core/location-services"
import { Image } from "@orbit/core/image"
import { Plugin } from "@orbit/core/plugin"
import { PluginHooks } from "@orbit/core/plugin/hooks"
import { Snapshot } from "@orbit/core/snapshot"
import { Skill } from "@orbit/core/skill"
import { testEffect } from "./lib/effect"
import { Watcher } from "@orbit/core/filesystem/watcher"
import { trustedProject } from "./fixture/project-trust"
import { processNativeLayer } from "./fixture/native-watcher"
import { permissionLayer } from "./lib/permission"

// Every preparation of a prompt passes `activation` once, so its count is how many times a prompt's hooks ran. A row
// holds preparation there until it releases it, to act while a prompt is being admitted. Preparation runs in the
// admission's own fiber, so the gate also hands the row that fiber, whose end is the end of the admission. A gate that
// `dies` holds without being interruptible and then fails preparation with a defect: preparation's own end, which an
// interrupt that came meanwhile cannot replace.
let activations = 0
let held:
  | {
      entered: PromiseWithResolvers<void>
      release: PromiseWithResolvers<void>
      admission: PromiseWithResolvers<Fiber.Fiber<unknown, unknown>>
      dies: boolean
    }
  | undefined
const activation = Effect.withFiber((fiber) => {
  activations += 1
  const gate = held
  if (!gate) return Effect.void
  gate.admission.resolve(fiber)
  gate.entered.resolve()
  const wait = Effect.promise(() => gate.release.promise)
  if (gate.dies) return Effect.uninterruptible(wait.pipe(Effect.andThen(Effect.die(new Error("activation failed")))))
  return wait
})
const hold = (options?: { dies: true }) => {
  const gate = {
    entered: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
    admission: Promise.withResolvers<Fiber.Fiber<unknown, unknown>>(),
    dies: options?.dies === true,
  }
  held = gate
  activations = 0
  return {
    entered: Effect.promise(() => gate.entered.promise),
    release: Effect.sync(() => {
      held = undefined
      gate.release.resolve()
    }),
    // Waits until the held admission has ended, with no request connected to it.
    ended: Effect.promise(() => gate.admission.promise).pipe(Effect.flatMap(Fiber.await)),
  }
}
// Lets a request just forked go as far as it can while preparation is held: to its wait for the admission in flight, or,
// when it prepares again, into `activation`. All it does before that is in-process, so a few turns of the event loop
// are enough, and a request that prepares again ends the wait at once.
const reached = Effect.promise(async () => {
  for (let turn = 0; turn < 100 && activations < 2; turn++) await Bun.sleep(1)
})
// Every preparation that is held has reached the gate: both of two prompts held at once.
const bothHeld = Effect.promise(async () => {
  while (activations < 2) await Bun.sleep(1)
})
const holdWake = () => {
  const gate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }
  wakeHeld = gate
  return {
    entered: Effect.promise(() => gate.entered.promise),
    release: Effect.sync(() => {
      wakeHeld = undefined
      gate.release.resolve()
    }),
  }
}
// Yields the fiber it is given after each of its steps, and no other: a prompt's caller then gives way right after it
// forks the admission, which runs to its end before the caller takes its next step. A fiber that resumes spends one
// step on the resumption itself, so it yields after its third, or it would never take another.
class CallerYields extends Scheduler.MixedScheduler {
  constructor(readonly caller: () => unknown) {
    super()
  }
  override shouldYield(fiber: Parameters<Scheduler.MixedScheduler["shouldYield"]>[0]) {
    return fiber === this.caller() ? fiber.currentOpCount >= 3 : super.shouldYield(fiber)
  }
}
const executionCalls: Session.ID[] = []
const interruptCalls: Session.ID[] = []
const interruptContinuations: Array<boolean | undefined> = []
const wakeCalls: Session.ID[] = []
// While set, the wake that follows an admission waits here, as the admission's last step.
let wakeHeld: { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined
const activeSessions = new Set<Session.ID>()
const execution = Layer.succeed(
  SessionExecution.Service,
  SessionExecution.Service.of({
    active: Effect.sync(() => new Set(activeSessions)),
    isActive: (sessionID) => Effect.sync(() => activeSessions.has(sessionID)),
    resume: (sessionID) =>
      Effect.sync(() => {
        executionCalls.push(sessionID)
      }),
    interrupt: (sessionID, options) =>
      Effect.sync(() => {
        interruptCalls.push(sessionID)
        interruptContinuations.push(options?.resume)
        return activeSessions.delete(sessionID)
      }),
    wake: (sessionID) =>
      Effect.suspend(() => {
        wakeCalls.push(sessionID)
        const gate = wakeHeld
        if (!gate) return Effect.void
        gate.entered.resolve()
        return Effect.promise(() => gate.release.promise)
      }),
    hold: () => Effect.void,
    release: () => Effect.void,
    awaitIdle: () => Effect.void,
  }),
)
const locations = makeGlobalNode({
  service: LocationServiceMap.Service,
  layer: Layer.effect(
    LocationServiceMap.Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      return yield* LayerMap.make(
        (ref: Location.Ref) =>
          // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
          Layer.mergeAll(
            // A mentioned file is resolved with the read tool's resolver and checked against the read rules at
            // admission; no rule denies one here (session-prompt-editor.test.ts holds the rules' rows).
            LayerNode.compile(LayerNode.group([PluginHooks.node, Skill.node, FileAccess.node, Permission.node]), {
              replacements: [
                Bus.node.replace(Layer.succeed(Bus.Service, bus)),
                Location.node.replace(Location.boundNode(ref)),
                Permission.node.replace(permissionLayer()),
                // Layer.fresh builds apart from the row's memo map, so the node names the process's watches itself.
                Watcher.nativeNode.replace(processNativeLayer),
              ],
            }),
            Layer.mock(Image.Service, {
              normalize: (_resource, content) =>
                Effect.succeed({
                  content: content.content.length > 5 * 1024 * 1024 ? { ...content, content: "AA==" } : content,
                  // A prompt attachment gets no resize note yet; the mock reports one so a note would show.
                  ...(content.content.length > 5 * 1024 * 1024
                    ? { resized: { from: { width: 4_000, height: 3_000 }, to: { width: 2_000, height: 1_500 } } }
                    : {}),
                }),
            }),
            Layer.mock(Snapshot.Service, {
              capture: () => Effect.undefined,
              restore: () => Effect.void,
            }),
            // Preparation waits here while a row holds it, as it waits for a plugin still being installed.
            Layer.mock(Plugin.Service, { awaitActivation: activation }),
            // A drain starts only in a trusted folder (trust-first).
            trustedProject,
          ).pipe(Layer.fresh) as unknown as Layer.Layer<LocationServices>,
      )
    }),
  ),
  deps: [Bus.node],
})
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, Bus.node, SessionProjector.node, SessionStore.node, Session.node]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      SessionExecution.node.replace(execution),
      LocationServiceMap.node.replace(locations),
    ],
  ),
)
const sessionID = Session.ID.make("ses_admission_test")
const otherID = Session.ID.make("ses_admission_other")

const setup = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  yield* Effect.forEach(
    [sessionID, otherID],
    (id) =>
      db
        .insert(SessionTable)
        .values({
          id,
          project_id: Project.ID.global,
          slug: id,
          directory: "/project",
          title: "test",
          version: "test",
        })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie),
    { discard: true },
  )
})

const admitted = (id: SessionMessage.ID) => Database.Service.use(({ db }) => SessionInbox.find(db, id))
const users = (session: Session.ID) =>
  Database.Service.use(({ db }) =>
    db.select().from(SessionInboxTable).where(eq(SessionInboxTable.session_id, session)).all().pipe(Effect.orDie),
  )

// clients-ux-21-p3, coordinator decision of 17 Dec (classes 7 and 14): once a prompt that names its item reaches the
// server, the server finishes admitting it, whether or not the caller still waits. A UserPromptSubmit hook or a plugin
// install can outlast a client's time limit, and an HTTP client that gives up aborts its request, which interrupts the
// request's fiber. Each row holds preparation where a plugin install holds it and acts at that moment.
describe("Session.prompt admission", () => {
  // Mutation: prepare in the caller's fiber again (as before the decision): the item is never admitted.
  it.effect("a caller that gives up on a prompt with an ID leaves its admission running to the end", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* Session.Service
      const gate = hold()
      wakeCalls.length = 0
      const id = SessionMessage.ID.create()
      const caller = yield* session.prompt({ sessionID, id, text: "slow hooks" }).pipe(Effect.forkChild)
      yield* gate.entered

      yield* Fiber.interrupt(caller)
      expect(yield* admitted(id)).toBeUndefined()
      yield* gate.release

      // The client's same-ID request finds the admission, in flight or done, and its hooks do not run again.
      const again = yield* session.prompt({ sessionID, id, text: "slow hooks" })
      expect(again.id).toBe(id)
      expect(yield* admitted(id)).toMatchObject({ id, payload: { text: "slow hooks" } })
      expect(activations).toBe(1)
      expect(wakeCalls).toContain(sessionID)
    }),
  )

  // Mutation: a second request with the ID prepares again (the hook runs twice and the second admission conflicts).
  it.effect("the same ID sent while its admission is in flight waits for that admission", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* Session.Service
      const gate = hold()
      const id = SessionMessage.ID.create()
      const first = yield* session.prompt({ sessionID, id, text: "once" }).pipe(Effect.forkChild)
      yield* gate.entered
      const second = yield* session.prompt({ sessionID, id, text: "once" }).pipe(Effect.forkChild)
      yield* reached
      expect(activations).toBe(1)
      yield* gate.release

      expect((yield* Fiber.join(first)).id).toBe(id)
      expect((yield* Fiber.join(second)).id).toBe(id)
      expect(activations).toBe(1)
      expect((yield* users(sessionID)).filter((row) => row.id === id)).toHaveLength(1)
    }),
  )

  // Mutation: a request for another Session joins the admission in flight (it answers with the first Session's item).
  it.effect("the same ID in flight for another Session is a conflict", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* Session.Service
      const gate = hold()
      const id = SessionMessage.ID.create()
      const first = yield* session.prompt({ sessionID, id, text: "mine" }).pipe(Effect.forkChild)
      yield* gate.entered

      const other = yield* session.prompt({ sessionID: otherID, id, text: "mine" }).pipe(Effect.flip, Effect.forkChild)
      yield* reached
      yield* gate.release
      expect((yield* Fiber.join(first)).id).toBe(id)
      expect((yield* Fiber.join(other))._tag).toBe("Session.PromptConflictError")
      expect(yield* users(otherID)).toEqual([])
    }),
  )

  // Review round 3 (class 13): the caller gets the typed interruption, which every route and client can show, not a bare
  // interrupt, which the HTTP server answers with an empty 503. Mutations: `interrupt` leaves the admissions in flight
  // alone (the held prompt is admitted once released); `interrupt` does not mark them (the caller is interrupted).
  it.effect(
    "interrupting the Session while a prompt is admitted admits nothing and answers with the interruption",
    () =>
      Effect.gen(function* () {
        yield* setup
        const session = yield* Session.Service
        const gate = hold()
        const id = SessionMessage.ID.create()
        const caller = yield* session.prompt({ sessionID, id, text: "stopped" }).pipe(Effect.forkChild)
        yield* gate.entered

        yield* session.interrupt(sessionID)
        // The interrupt has ended the admission by now; a release that came first would let a missed one finish.
        yield* gate.release
        const exit = yield* Fiber.await(caller)

        expect(Exit.hasInterrupts(exit)).toBeFalse()
        expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({
          _tag: "Session.PromptInterruptedError",
          sessionID,
          messageID: id,
          message: "The session was interrupted before the message was admitted, so it was not sent.",
        })
        expect(yield* admitted(id)).toBeUndefined()
        expect(activations).toBe(1)
      }),
  )

  // A caller that names no item cannot ask for it again, so interrupting it still ends its preparation, as interrupting a
  // subagent's parent always did, and its admission ends interrupted: only a Session interrupt ends one with
  // `PromptInterruptedError`. Mutations: drop the `onInterrupt` (the prompt is admitted after its caller stopped); type
  // every interruption of preparation, not only a Session interrupt's (the admission ends with the typed error).
  it.effect("interrupting a caller whose prompt names no item admits nothing and stays an interruption", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* Session.Service
      const gate = hold()
      const before = (yield* users(sessionID)).length
      const caller = yield* session.prompt({ sessionID, text: "no ID" }).pipe(Effect.forkChild)
      yield* gate.entered

      yield* Fiber.interrupt(caller)
      yield* gate.release
      const ended = yield* gate.ended
      expect(Exit.isFailure(ended) && Cause.hasInterruptsOnly(ended.cause)).toBeTrue()
      // A prompt released after the interrupt would be admitted by the time a later one is.
      yield* session.prompt({ sessionID, text: "after", resume: false })

      expect((yield* users(sessionID)).map((row) => row.payload)).not.toContainEqual(
        expect.objectContaining({ text: "no ID" }),
      )
      expect((yield* users(sessionID)).length).toBe(before + 1)
    }),
  )

  // Mutation: interrupt every Session's admissions (the other Session's prompt is not admitted).
  it.effect("interrupting a Session leaves another Session's admission in flight alone", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* Session.Service
      const gate = hold()
      const mine = SessionMessage.ID.create()
      const theirs = SessionMessage.ID.create()
      const stopped = yield* session.prompt({ sessionID, id: mine, text: "stopped" }).pipe(Effect.forkChild)
      const kept = yield* session.prompt({ sessionID: otherID, id: theirs, text: "kept" }).pipe(Effect.forkChild)
      yield* bothHeld

      yield* session.interrupt(sessionID)
      yield* gate.release

      expect(yield* Fiber.join(stopped).pipe(Effect.flip)).toMatchObject({
        _tag: "Session.PromptInterruptedError",
        messageID: mine,
      })
      expect((yield* Fiber.join(kept)).id).toBe(theirs)
      expect(yield* admitted(mine)).toBeUndefined()
      expect(yield* admitted(theirs)).toMatchObject({ id: theirs, payload: { text: "kept" } })
    }),
  )

  // Once preparation is done, the rest of the admission (the write and the wake) cannot be interrupted: an interrupt that
  // lands then waits for it, and the caller gets its item. Mutation: fork the admission interruptible (the interrupt
  // ends it during the wake, and the caller is interrupted although its prompt was written).
  it.effect("interrupting the Session after a prompt's preparation lets its admission finish", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* Session.Service
      const wake = holdWake()
      wakeCalls.length = 0
      interruptCalls.length = 0
      const id = SessionMessage.ID.create()
      const caller = yield* session.prompt({ sessionID, id, text: "written" }).pipe(Effect.forkChild)
      yield* wake.entered

      // The interrupt starts at once and runs until it waits, so it has reached the admission before the wake goes on.
      const stopping = yield* session.interrupt(sessionID).pipe(Effect.forkChild({ startImmediately: true }))
      yield* wake.release
      yield* Fiber.join(stopping)

      const exit = yield* Fiber.await(caller)
      expect(Exit.isSuccess(exit) && exit.value.id).toBe(id)
      expect(yield* admitted(id)).toMatchObject({ id, payload: { text: "written" } })
      // The interrupt reached the execution after the admission woke it.
      expect(wakeCalls).toEqual([sessionID])
      expect(interruptCalls).toContain(sessionID)
    }),
  )

  // A Session interrupt types only an interruption: a preparation that ends in its own failure while the interrupt waits
  // for it (here a defect at the end of a part that cannot be interrupted) keeps that failure as its answer. Mutation:
  // type any end of a preparation a Session interrupt marked (the defect is answered as the interruption).
  it.effect("a preparation that fails on its own while a Session interrupt waits keeps its own failure", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* Session.Service
      const gate = hold({ dies: true })
      const id = SessionMessage.ID.create()
      const caller = yield* session.prompt({ sessionID, id, text: "fails", resume: false }).pipe(Effect.forkChild)
      yield* gate.entered

      // The interrupt starts at once and runs until it waits, so it has marked the admission before the release.
      const stopping = yield* session.interrupt(sessionID).pipe(Effect.forkChild({ startImmediately: true }))
      yield* gate.release
      yield* Fiber.join(stopping)

      const exit = yield* Fiber.await(caller)
      expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBeTrue()
      expect(Exit.isFailure(exit) && Cause.hasFails(exit.cause)).toBeFalse()
      expect(yield* admitted(id)).toBeUndefined()
    }),
  )

  // An admission that ends before its caller takes its next step still keeps its end. Forced: the caller yields right
  // after the fork, and an output schema that cannot be compiled is refused before preparation waits on anything, so the
  // admission has ended before the caller could record it in flight. Once the kept end expires, the ID prepares anew.
  // Mutations: keep no end (the second request is admitted); keep the end past `promptOutcomeMillis` (the third request
  // is refused); count an end as expired at `promptOutcomeMillis - 1` (the second request is admitted).
  it.effect("a prompt refused at once answers its ID with the refusal until the refusal expires", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* Session.Service
      const id = SessionMessage.ID.create()
      const refused = {
        sessionID,
        id,
        text: "again",
        turn: { output: { schema: { type: "object", frobnicate: true } } },
      }
      let caller: unknown
      const first = yield* Effect.withFiber((fiber) => {
        caller = fiber
        return session.prompt({ ...refused, resume: false })
      }).pipe(Effect.provideService(Scheduler.Scheduler, new CallerYields(() => caller)), Effect.flip)
      expect(first).toMatchObject({ _tag: "Session.OutputSchemaError" })

      yield* TestClock.adjust(Session.promptOutcomeMillis - 1)
      const again = yield* session.prompt({ sessionID, id, text: "again", resume: false }).pipe(Effect.flip)
      expect(again).toMatchObject({ _tag: "Session.OutputSchemaError" })
      expect(yield* admitted(id)).toBeUndefined()

      yield* TestClock.adjust(1)
      expect((yield* session.prompt({ sessionID, id, text: "again", resume: false })).id).toBe(id)
      expect(yield* admitted(id)).toMatchObject({ id, payload: { text: "again" } })
    }),
  )

  // Coordinator decision of 17 Dec, after review round 2: an item's outcome outlives its request. The client gave up
  // (its request was interrupted) while a hook ran, the admission was then refused with no request connected, and the
  // client's same-ID request comes after. Mutation: keep no end (preparation runs again: two activations).
  it.effect("an item refused after its caller gave up answers the same ID with the refusal, with one hook run", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* Session.Service
      const gate = hold()
      const id = SessionMessage.ID.create()
      const request = { sessionID, id, text: "refused", files: [{ uri: "data:not-a-data-url" }], resume: false }
      const caller = yield* session.prompt(request).pipe(Effect.forkChild)
      yield* gate.entered

      yield* Fiber.interrupt(caller)
      yield* gate.release
      yield* gate.ended

      const again = yield* session.prompt(request).pipe(Effect.flip)
      expect(again).toMatchObject({ _tag: "Session.AttachmentError" })
      expect(activations).toBe(1)
      expect(yield* admitted(id)).toBeUndefined()
    }),
  )

  // The same decision: a Session interrupt ended the admission after its caller gave up, and the same-ID request that
  // comes after gets the interruption, not a new admission, as the typed error (review round 3, class 13). Mutations:
  // keep no end (the item is prepared again and admitted, with two activations); `interrupt` does not mark the
  // admission (the kept end is a bare interrupt).
  it.effect(
    "an item interrupted after its caller gave up answers the same ID with the interruption, with one hook run",
    () =>
      Effect.gen(function* () {
        yield* setup
        const session = yield* Session.Service
        const gate = hold()
        const id = SessionMessage.ID.create()
        const request = { sessionID, id, text: "interrupted", resume: false }
        const caller = yield* session.prompt(request).pipe(Effect.forkChild)
        yield* gate.entered

        yield* Fiber.interrupt(caller)
        // `interrupt` waits for the admissions it ends.
        yield* session.interrupt(sessionID)
        yield* gate.release

        const again = yield* session.prompt(request).pipe(Effect.flip)
        expect(again).toMatchObject({ _tag: "Session.PromptInterruptedError", sessionID, messageID: id })
        expect(activations).toBe(1)
        expect(yield* admitted(id)).toBeUndefined()
      }),
  )

  // The kept ends of one Session are bounded: past `promptOutcomesPerSession` the oldest is dropped, so its ID prepares
  // anew, while the next oldest is still answered with its refusal. Mutations: no bound (the oldest is still refused);
  // drop the newest instead (the oldest is still refused).
  it.effect("a Session keeps the newest refusals up to its bound", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* Session.Service
      const ids = Array.from({ length: Session.promptOutcomesPerSession + 1 }, () => SessionMessage.ID.create())
      const refuse = (id: SessionMessage.ID) =>
        session
          .prompt({
            sessionID,
            id,
            text: "bounded",
            turn: { output: { schema: { type: "object", frobnicate: true } } },
            resume: false,
          })
          .pipe(Effect.flip)
      // The two oldest end first, in order; the rest end in any order after them.
      yield* refuse(ids[0])
      yield* refuse(ids[1])
      yield* Effect.forEach(ids.slice(2), refuse, { discard: true, concurrency: "unbounded" })

      const oldest = ids[0]
      const next = ids[1]
      expect((yield* session.prompt({ sessionID, id: oldest, text: "bounded", resume: false })).id).toBe(oldest)
      expect(
        yield* session.prompt({ sessionID, id: next, text: "bounded", resume: false }).pipe(Effect.flip),
      ).toMatchObject({
        _tag: "Session.OutputSchemaError",
      })
      expect(yield* admitted(next)).toBeUndefined()
    }),
  )

  // The kept ends are keyed by Session and item ID (the decision of 17 Dec): a refusal kept for one Session is not the
  // answer to the same ID sent to another, which prepares and admits its own item. Mutation (test gate 3): look the end
  // up in any Session (the other Session gets the first one's refusal).
  it.effect("a refusal kept for one Session does not answer the same ID in another Session", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* Session.Service
      const id = SessionMessage.ID.create()
      expect(
        yield* session
          .prompt({
            sessionID,
            id,
            text: "refused here",
            turn: { output: { schema: { type: "object", frobnicate: true } } },
            resume: false,
          })
          .pipe(Effect.flip),
      ).toMatchObject({ _tag: "Session.OutputSchemaError" })

      expect((yield* session.prompt({ sessionID: otherID, id, text: "admitted there", resume: false })).id).toBe(id)
      expect((yield* users(otherID)).map((row) => row.id)).toEqual([id])
      expect((yield* users(sessionID)).filter((row) => row.id === id)).toEqual([])
    }),
  )

  // docs/upgrading.md and the PR say the server keeps an end five minutes, the newest 1,000 per Session; the rows above
  // read the limits by name, so this row pins their values. Mutation (test gate 3): any other value.
  it.effect("the server keeps an end five minutes, the newest 1,000 per Session", () =>
    Effect.sync(() => {
      expect(Session.promptOutcomeMillis).toBe(5 * 60_000)
      expect(Session.promptOutcomesPerSession).toBe(1_000)
    }),
  )
})
