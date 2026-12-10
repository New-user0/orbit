import { describe, expect, setDefaultTimeout } from "bun:test"
import path from "path"
import { Deferred, Effect, Exit, Fiber, Layer, Option } from "effect"
import { Agent } from "@orbit/core/agent"
import { Bus } from "@orbit/core/bus"
import { Event } from "@orbit/schema/config"
import { Location } from "@orbit/core/location"
import { ManagedPolicy } from "@orbit/core/managed-policy"
import { Permission } from "@orbit/core/permission"
import { PermissionMode } from "@orbit/core/permission/mode"
import { PluginHooks } from "@orbit/core/plugin/hooks"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { SessionEvent } from "@orbit/core/session/event"
import { testEffect } from "../lib/effect"
import {
  agentRules,
  editTraits,
  inSession,
  postureRule,
  project,
  select,
  type TraitInput,
  until,
} from "../lib/permission-mode-transform"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

// permissions-7 T8 (forced timing, clients-ux-18 C3): after the mode of a root changes (a selection, leaving plan, a
// revocation by policy), Permission decides each pending question of that root's family again with the inputs it kept.
// One that now allows is settled as allowed, once, under the claim a person's reply takes; one that now denies or still
// asks stays pending (§1.6). The re-check decides as a fresh check does, plugin hooks included, so a hook that asks keeps
// its question; a row that must see nothing settle waits on a hook's count of evaluations, never on time. Each test runs
// the real Session, the real Location services and the real managed policy over a real repository.

const it = testEffect(Layer.empty)

setDefaultTimeout(CORE_STALL_LIMIT)

const posture = Agent.ID.make("t-posture")

/** A posture-marked edit inside the project: the default asks, accept-edits and bypass lift it. */
const editOf = (sessionID: Session.ID, resource: string): TraitInput => ({
  id: Permission.ID.create(),
  sessionID,
  action: "Edit",
  resources: [resource],
  agent: posture,
  traits: editTraits,
})

/**
 * Waits for `check`, polling, and fails with `what` when it has not held after 20 s. The bound only turns a re-check that
 * never comes (the base) into a readable failure; a passing row returns as soon as `check` holds.
 */
const eventually = <E, R>(check: Effect.Effect<boolean, E, R>, what: string) =>
  until(check).pipe(
    Effect.timeoutOption("20 seconds"),
    Effect.flatMap((done) => (Option.isSome(done) ? Effect.void : Effect.die(new Error(`${what} never happened`)))),
  )

/** The replies Permission published for one question, in order. */
const repliesTo = (events: ReadonlyArray<{ type: string; data: unknown }>, id: Permission.ID) =>
  events
    .filter((event) => event.type === Permission.Event.Replied.type)
    .map((event) => event.data as { requestID: Permission.ID; reply: string })
    .filter((data) => data.requestID === id)
    .map((data) => data.reply)

/**
 * The Location's bus as clients see Permission on it, and a plugin hook that counts each evaluation of a resource and can
 * hold the next one of a resource on a gate.
 */
const observe = Effect.fn("observe")(function* (sessionID: Session.ID) {
  const events: Array<{ type: string; data: unknown; directory?: string }> = []
  const evaluations = new Map<string, number>()
  const holds = new Map<
    string,
    { readonly at: number; readonly entered: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }
  >()
  yield* inSession(
    sessionID,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const unsubscribe = yield* bus.listen((event) =>
        event.type === Permission.Event.Replied.type || event.type === Permission.Event.Asked.type
          ? Effect.sync(
              () => void events.push({ type: event.type, data: event.data, directory: event.location?.directory }),
            )
          : Effect.void,
      )
      yield* Effect.addFinalizer(() => unsubscribe)
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("permission", "evaluate", (event) =>
        Effect.gen(function* () {
          for (const resource of event.resources) {
            const count = (evaluations.get(resource) ?? 0) + 1
            evaluations.set(resource, count)
            const hold = holds.get(resource)
            if (hold?.at === count) {
              yield* Deferred.succeed(hold.entered, undefined)
              yield* Deferred.await(hold.release)
            }
          }
          if (event.resources.includes("hooked.txt")) event.effect = "ask"
        }),
      )
    }),
  )
  return {
    events,
    evaluated: (resource: string) => evaluations.get(resource) ?? 0,
    /** Holds the `at`-th evaluation of `resource` until released. */
    hold: Effect.fn("hold")(function* (resource: string, at: number) {
      const gate = { at, entered: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      holds.set(resource, gate)
      return gate
    }),
  }
})

/** Asks `input` and waits until its question is pending; the fiber ends when the question is settled. */
const waiting = Effect.fn("waiting")(function* (input: TraitInput) {
  const fiber = yield* inSession(
    input.sessionID,
    Permission.Service.use((permission) => permission.assert(input)),
  ).pipe(Effect.exit, Effect.forkChild)
  yield* until(pendingIn(input.sessionID, input.id!))
  return fiber
})

const pendingIn = (sessionID: Session.ID, id: Permission.ID) =>
  inSession(
    sessionID,
    Permission.Service.use((permission) => permission.get(id)).pipe(Effect.map((request) => request !== undefined)),
  )

const reply = (sessionID: Session.ID, requestID: Permission.ID, answer: "once" | "reject") =>
  inSession(
    sessionID,
    Permission.Service.use((permission) => permission.reply({ requestID, reply: answer })),
  )

describe("permissions-7 T8: a mode change settles a pending question once", () => {
  it.live("selecting bypass settles a question asked in default, and nothing settles it twice", () =>
    Effect.gen(function* () {
      const setup = yield* project()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const root = yield* sessions.create({ location: setup.location, allowBypass: true })
        yield* agentRules(root.id, { "t-posture": [postureRule({ action: "Edit", resource: "*", effect: "ask" })] })
        const seen = yield* observe(root.id)

        const first = editOf(root.id, "a.txt")
        const asked = yield* waiting(first)
        yield* select(root.id, "bypass")
        yield* eventually(
          Effect.sync(() => asked.pollUnsafe() !== undefined),
          "the question settling on bypass",
        )
        expect(Exit.isSuccess(yield* Fiber.join(asked))).toBe(true)
        expect(repliesTo(seen.events, first.id!)).toEqual(["once"])
        // A person's answer that comes after finds nothing to settle.
        const late = yield* reply(root.id, first.id!, "reject").pipe(Effect.flip)
        expect(late).toBeInstanceOf(Permission.NotFoundError)

        // A repeated select changes nothing; the later passes (into default, then accept-edits, which settles a new
        // question) are the barrier that every earlier pass is over.
        yield* select(root.id, "bypass")
        yield* select(root.id, "default")
        const second = editOf(root.id, "b.txt")
        const again = yield* waiting(second)
        yield* select(root.id, "accept-edits")
        yield* eventually(
          Effect.sync(() => again.pollUnsafe() !== undefined),
          "the second question settling",
        )
        expect(repliesTo(seen.events, first.id!)).toEqual(["once"])
        expect(repliesTo(seen.events, second.id!)).toEqual(["once"])
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  it.live("a question that would now be refused, or that a hook asks about, stays pending", () =>
    Effect.gen(function* () {
      const setup = yield* project()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const root = yield* sessions.create({ location: setup.location, allowBypass: true })
        yield* agentRules(root.id, { "t-posture": [postureRule({ action: "Edit", resource: "*", effect: "ask" })] })
        const seen = yield* observe(root.id)

        const refused = editOf(root.id, "c.txt")
        const held = yield* waiting(refused)
        yield* select(root.id, "dont-ask")
        yield* eventually(
          Effect.sync(() => seen.evaluated("c.txt") >= 2),
          "the re-check of the question",
        )
        expect(yield* pendingIn(root.id, refused.id!)).toBe(true)
        expect(held.pollUnsafe()).toBeUndefined()
        expect(repliesTo(seen.events, refused.id!)).toEqual([])
        yield* reply(root.id, refused.id!, "reject")

        // A hook's ask is never lifted, by the re-check either.
        yield* select(root.id, "default")
        const hooked = editOf(root.id, "hooked.txt")
        yield* waiting(hooked)
        yield* select(root.id, "bypass")
        yield* eventually(
          Effect.sync(() => seen.evaluated("hooked.txt") >= 2),
          "the re-check of the hooked question",
        )
        expect(yield* pendingIn(root.id, hooked.id!)).toBe(true)
        expect(repliesTo(seen.events, hooked.id!)).toEqual([])
        yield* reply(root.id, hooked.id!, "reject")
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  it.live("leaving plan settles a child's question that the new mode allows", () =>
    Effect.gen(function* () {
      const setup = yield* project()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const root = yield* sessions.create({ location: setup.location })
        yield* agentRules(root.id, { "t-posture": [postureRule({ action: "Edit", resource: "*", effect: "ask" })] })
        yield* select(root.id, "plan")
        const child = yield* sessions.create({ parentID: root.id })
        const modes = yield* inSession(child.id, PermissionMode.Service.use(Effect.succeed))
        expect((yield* modes.resolve(child.id)).rootMode).toBe("plan")
        const seen = yield* observe(root.id)

        // Until permissions-7-p2 plan lifts nothing, so the child's posture ask is pending.
        const question = editOf(child.id, "d.txt")
        const asked = yield* waiting(question)
        yield* select(root.id, "accept-edits")
        yield* eventually(
          Effect.sync(() => asked.pollUnsafe() !== undefined),
          "the child's question settling",
        )
        expect(Exit.isSuccess(yield* Fiber.join(asked))).toBe(true)
        expect(repliesTo(seen.events, question.id!)).toEqual(["once"])
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  it.live("a revocation that moves the root to default settles nothing", () =>
    Effect.gen(function* () {
      const setup = yield* project()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const root = yield* sessions.create({ location: setup.location, permissionMode: "bypass" })
        // An ask someone wrote, which bypass keeps.
        yield* agentRules(root.id, { "t-explicit": [{ action: "Bash", resource: "*", effect: "ask" }] })
        const seen = yield* observe(root.id)
        const question: TraitInput = {
          id: Permission.ID.create(),
          sessionID: root.id,
          action: "Bash",
          resources: ["curl https://example.invalid"],
          agent: Agent.ID.make("t-explicit"),
          traits: editTraits,
        }
        yield* waiting(question)

        const policy = yield* ManagedPolicy.Service
        yield* policy.set("file", { statements: [], restrictions: { disable_bypass_permissions: true } })
        yield* inSession(
          root.id,
          Bus.Service.use((bus) => bus.publish(Event.Updated, {})),
        )
        const modes = yield* inSession(root.id, PermissionMode.Service.use(Effect.succeed))
        yield* eventually(
          modes.resolve(root.id).pipe(Effect.map((resolved) => resolved.rootMode === "default")),
          "the revocation",
        )
        yield* eventually(
          Effect.sync(() => seen.evaluated("curl https://example.invalid") >= 2),
          "the re-check after the revocation",
        )
        expect(yield* pendingIn(root.id, question.id!)).toBe(true)
        expect(repliesTo(seen.events, question.id!)).toEqual([])
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // Forced timing: the re-check of a question is held in a hook after it has decided to allow, the person rejects the
  // question meanwhile, and then the re-check goes on. The question is settled once, by the person; a question of the
  // child that the same pass allows is settled as allowed. Mutation: settle without the claim a reply takes (the first
  // question gets a second reply).
  it.live("a person's reply that lands while the re-check decides settles the question once", () =>
    Effect.gen(function* () {
      const setup = yield* project()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const root = yield* sessions.create({ location: setup.location })
        const child = yield* sessions.create({ parentID: root.id })
        yield* agentRules(root.id, { "t-posture": [postureRule({ action: "Edit", resource: "*", effect: "ask" })] })
        const seen = yield* observe(root.id)

        const raced = editOf(root.id, "e.txt")
        const racing = yield* waiting(raced)
        const other = editOf(child.id, "f.txt")
        const allowed = yield* waiting(other)
        const gate = yield* seen.hold("e.txt", 2)
        // The select may wait for the pass it starts, so it runs beside the test.
        const selecting = yield* select(root.id, "accept-edits").pipe(Effect.forkChild)
        yield* Deferred.await(gate.entered).pipe(
          Effect.timeoutOption("20 seconds"),
          Effect.flatMap((entered) =>
            Option.isSome(entered) ? Effect.void : Effect.die(new Error("the re-check never evaluated the question")),
          ),
        )
        yield* reply(root.id, raced.id!, "reject")
        yield* Deferred.succeed(gate.release, undefined)
        yield* Fiber.join(selecting)
        yield* eventually(
          Effect.sync(() => allowed.pollUnsafe() !== undefined),
          "the child's question settling",
        )

        // One more pass, after the held one is over.
        yield* select(root.id, "default")
        const barrier = editOf(child.id, "g.txt")
        const last = yield* waiting(barrier)
        yield* select(root.id, "accept-edits")
        yield* eventually(
          Effect.sync(() => last.pollUnsafe() !== undefined),
          "the barrier question settling",
        )

        expect(repliesTo(seen.events, raced.id!)).toEqual(["reject"])
        expect(Exit.isFailure(yield* Fiber.join(racing))).toBe(true)
        expect(Exit.isSuccess(yield* Fiber.join(allowed))).toBe(true)
        expect(repliesTo(seen.events, other.id!)).toEqual(["once"])
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // Forced timing: an always reply decides the session's other questions again, and its decision of one is held in a hook
  // after the saved rule allows it; the person answers that question meanwhile, and then the always reply goes on. The
  // question is settled once, by the person. Mutation: let the always reply settle a question it allows without the claim
  // (the question gets a second reply, "always").
  it.live("a person's reply that lands while an always reply decides a question settles it once", () =>
    Effect.gen(function* () {
      const setup = yield* project()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const root = yield* sessions.create({ location: setup.location })
        yield* agentRules(root.id, { "t-posture": [postureRule({ action: "Edit", resource: "*", effect: "ask" })] })
        const seen = yield* observe(root.id)

        const other = editOf(root.id, "o.txt")
        const answered = yield* waiting(other)
        const saving: TraitInput = { ...editOf(root.id, "s.txt"), save: ["*"] }
        const saved = yield* waiting(saving)
        const gate = yield* seen.hold("o.txt", seen.evaluated("o.txt") + 1)
        const always = yield* inSession(
          root.id,
          Permission.Service.use((permission) => permission.reply({ requestID: saving.id!, reply: "always" })),
        ).pipe(Effect.forkChild)
        yield* Deferred.await(gate.entered).pipe(
          Effect.timeoutOption("20 seconds"),
          Effect.flatMap((entered) =>
            Option.isSome(entered)
              ? Effect.void
              : Effect.die(new Error("the always reply never evaluated the question")),
          ),
        )
        yield* reply(root.id, other.id!, "once")
        yield* Deferred.succeed(gate.release, undefined)
        yield* Fiber.join(always)

        expect(repliesTo(seen.events, other.id!)).toEqual(["once"])
        expect(repliesTo(seen.events, saving.id!)).toEqual(["always"])
        expect(Exit.isSuccess(yield* Fiber.join(answered))).toBe(true)
        expect(Exit.isSuccess(yield* Fiber.join(saved))).toBe(true)
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // The re-check takes only the questions of the root whose mode changed. The rules allow every edit once both questions
  // are pending, so a re-check of either settles it. Mutation: decide every pending question again (the other root's
  // question is settled too).
  it.live("a mode change of one root settles no question of another", () =>
    Effect.gen(function* () {
      const setup = yield* project()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const other = yield* sessions.create({ location: setup.location })
        const root = yield* sessions.create({ location: setup.location, allowBypass: true })
        yield* agentRules(root.id, { "t-posture": [postureRule({ action: "Edit", resource: "*", effect: "ask" })] })
        const seen = yield* observe(root.id)

        // The other root's question is asked first, so the pass meets it before the one that settles.
        const kept = editOf(other.id, "k.txt")
        yield* waiting(kept)
        const settles = editOf(root.id, "s.txt")
        const asked = yield* waiting(settles)
        yield* agentRules(root.id, { "t-posture": [{ action: "Edit", resource: "*", effect: "allow" }] })
        yield* select(root.id, "bypass")
        yield* eventually(
          Effect.sync(() => asked.pollUnsafe() !== undefined),
          "the root's question settling",
        )
        expect(repliesTo(seen.events, settles.id!)).toEqual(["once"])
        expect(yield* pendingIn(other.id, kept.id!)).toBe(true)
        expect(repliesTo(seen.events, kept.id!)).toEqual([])
        yield* reply(other.id, kept.id!, "reject")
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // Leaving plan for the mode the root kept changes only its agent, so `session.agent.selected` is the one event, and it
  // decides the pending questions again as a mode selection does. Mutation: re-check on a mode selection only (the
  // question stays pending).
  it.live("leaving plan for the mode the root kept settles a question on the agent change alone", () =>
    Effect.gen(function* () {
      const setup = yield* project()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const root = yield* sessions.create({ location: setup.location, permissionMode: "accept-edits" })
        yield* agentRules(root.id, { "t-posture": [postureRule({ action: "Edit", resource: "*", effect: "ask" })] })
        yield* select(root.id, "plan")
        const modes = yield* inSession(root.id, PermissionMode.Service.use(Effect.succeed))
        expect((yield* modes.resolve(root.id)).rootMode).toBe("plan")
        const seen = yield* observe(root.id)

        const question = editOf(root.id, "h.txt")
        const asked = yield* waiting(question)
        yield* select(root.id, "accept-edits")
        yield* eventually(
          Effect.sync(() => asked.pollUnsafe() !== undefined),
          "the question settling",
        )
        expect(Exit.isSuccess(yield* Fiber.join(asked))).toBe(true)
        expect(repliesTo(seen.events, question.id!)).toEqual(["once"])
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // Forced timing: the re-check of a question is held in a hook after it has decided to allow, the person rejects the
  // question meanwhile, and a new question is asked under the same ID before the re-check goes on. The re-check claims
  // the question it decided, not the ID, so the new question stays pending for the person. Mutation: claim by ID alone
  // (the new question is taken out of pending and never settled).
  it.live("a question asked again under the same ID while the re-check decides the old one stays pending", () =>
    Effect.gen(function* () {
      const setup = yield* project()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const root = yield* sessions.create({ location: setup.location })
        yield* agentRules(root.id, { "t-posture": [postureRule({ action: "Edit", resource: "*", effect: "ask" })] })
        const seen = yield* observe(root.id)

        const old = editOf(root.id, "r.txt")
        const racing = yield* waiting(old)
        const gate = yield* seen.hold("r.txt", 2)
        const selecting = yield* select(root.id, "accept-edits").pipe(Effect.forkChild)
        yield* Deferred.await(gate.entered).pipe(
          Effect.timeoutOption("20 seconds"),
          Effect.flatMap((entered) =>
            Option.isSome(entered) ? Effect.void : Effect.die(new Error("the re-check never evaluated the question")),
          ),
        )
        yield* reply(root.id, old.id!, "reject")
        // An edit outside the working directories, which accept-edits still asks about.
        const again = { ...editOf(root.id, "../elsewhere.txt"), id: old.id }
        yield* waiting(again)
        yield* Deferred.succeed(gate.release, undefined)
        yield* Fiber.join(selecting)

        // One more pass, after the held one is over.
        const barrier = editOf(root.id, "q.txt")
        yield* select(root.id, "default")
        const last = yield* waiting(barrier)
        yield* select(root.id, "accept-edits")
        yield* eventually(
          Effect.sync(() => last.pollUnsafe() !== undefined),
          "the barrier question settling",
        )

        expect(Exit.isFailure(yield* Fiber.join(racing))).toBe(true)
        expect(repliesTo(seen.events, old.id!)).toEqual(["reject"])
        expect(yield* pendingIn(root.id, old.id!)).toBe(true)
        yield* reply(root.id, old.id!, "reject")
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // A family can span Locations: a child that entered a worktree has its own Location, where its questions are pending,
  // while its root's mode event reaches the root's Location only. The re-check still reaches the child's question. The
  // move is the event `SessionMove` publishes. Mutation: subscribe to this Location's events only (the child's question
  // stays pending).
  it.live("a child that moved to another Location has its question decided again", () =>
    Effect.gen(function* () {
      const setup = yield* project({ beside: ["worktree"] })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const root = yield* sessions.create({ location: setup.location, allowBypass: true })
        const child = yield* sessions.create({ parentID: root.id })
        const bus = yield* Bus.Service
        yield* bus.publish(SessionEvent.Moved, {
          sessionID: child.id,
          location: Location.Ref.make({ directory: AbsolutePath.make(path.join(setup.root, "worktree")) }),
          projectID: child.projectID,
        })
        expect((yield* sessions.get(child.id)).location.directory).toBe(
          AbsolutePath.make(path.join(setup.root, "worktree")),
        )
        yield* agentRules(child.id, { "t-posture": [postureRule({ action: "Edit", resource: "*", effect: "ask" })] })
        const seen = yield* observe(child.id)

        const question = editOf(child.id, "w.txt")
        const asked = yield* waiting(question)
        yield* select(root.id, "bypass")
        yield* eventually(
          Effect.sync(() => asked.pollUnsafe() !== undefined),
          "the moved child's question settling",
        )
        expect(Exit.isSuccess(yield* Fiber.join(asked))).toBe(true)
        expect(repliesTo(seen.events, question.id!)).toEqual(["once"])
        // The reply goes to the clients of the Location where the question was asked, as the question did. Mutation: run
        // the re-check without that Location (the reply goes to every Location).
        expect(
          seen.events
            .filter((event) => (event.data as { requestID?: Permission.ID }).requestID === question.id)
            .map((event) => event.directory),
        ).toEqual([path.join(setup.root, "worktree")])
      }).pipe(Effect.provide(setup.stack))
    }),
  )
})
