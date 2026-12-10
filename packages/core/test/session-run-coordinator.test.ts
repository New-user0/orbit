import { describe, expect, setDefaultTimeout } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { SessionInbox } from "@orbit/core/session/inbox"
import { SessionRunCoordinator } from "@orbit/core/session/run-coordinator"
import { testEffect } from "./lib/effect"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)

const it = testEffect(Layer.empty)

describe("SessionRunCoordinator", () => {
  it.effect("joins concurrent resumes for one key", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>()
      let runs = 0
      const coordinator = yield* SessionRunCoordinator.make({
        drain: () => Effect.sync(() => runs++).pipe(Effect.andThen(Deferred.await(gate))),
      })

      const first = yield* coordinator.run("session").pipe(Effect.forkChild)
      yield* Effect.yieldNow
      const second = yield* coordinator.run("session").pipe(Effect.forkChild)
      yield* Effect.yieldNow

      expect(runs).toBe(1)
      yield* Deferred.succeed(gate, undefined)
      yield* Effect.all([Fiber.join(first), Fiber.join(second)])
      expect(runs).toBe(1)
    }),
  )

  it.effect("joins a wake-started execution without forcing a successor", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const forces: boolean[] = []
      const coordinator = yield* SessionRunCoordinator.make<string, never>({
        drain: (_key, force) =>
          Effect.sync(() => forces.push(force)).pipe(
            Effect.andThen(Deferred.succeed(started, undefined)),
            Effect.andThen(Deferred.await(gate)),
          ),
      })

      yield* coordinator.wake("session")
      yield* Deferred.await(started)
      const resumed = yield* coordinator.run("session").pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* Deferred.succeed(gate, undefined)
      yield* Fiber.join(resumed)

      expect(forces).toEqual([false])
    }),
  )

  it.effect("starts execution when woken while idle", () =>
    Effect.gen(function* () {
      const drained = yield* Deferred.make<void>()
      const coordinator = yield* SessionRunCoordinator.make({ drain: () => Deferred.succeed(drained, undefined) })

      yield* coordinator.wake("session")
      yield* Deferred.await(drained)
    }),
  )

  it.effect("snapshots only active executions", () =>
    Effect.gen(function* () {
      const firstStarted = yield* Deferred.make<void>()
      const secondStarted = yield* Deferred.make<void>()
      const firstGate = yield* Deferred.make<void>()
      const secondGate = yield* Deferred.make<void>()
      const coordinator = yield* SessionRunCoordinator.make({
        drain: (key: string) =>
          Deferred.succeed(key === "first" ? firstStarted : secondStarted, undefined).pipe(
            Effect.andThen(Deferred.await(key === "first" ? firstGate : secondGate)),
          ),
      })
      const firstActive = coordinator.isActive("first")

      expect(Array.from(yield* coordinator.active)).toEqual([])
      expect(yield* firstActive).toBe(false)
      const first = yield* coordinator.run("first").pipe(Effect.forkChild)
      yield* Deferred.await(firstStarted)
      expect(Array.from(yield* coordinator.active)).toEqual(["first"])
      expect(yield* firstActive).toBe(true)
      expect(yield* coordinator.isActive("second")).toBe(false)

      const second = yield* coordinator.run("second").pipe(Effect.forkChild)
      yield* Deferred.await(secondStarted)
      expect(Array.from(yield* coordinator.active)).toEqual(["first", "second"])
      expect(yield* coordinator.isActive("second")).toBe(true)

      yield* Deferred.succeed(firstGate, undefined)
      yield* Fiber.join(first)
      expect(Array.from(yield* coordinator.active)).toEqual(["second"])
      expect(yield* firstActive).toBe(false)
      expect(yield* coordinator.isActive("second")).toBe(true)
      yield* Deferred.succeed(secondGate, undefined)
      yield* Fiber.join(second)
      expect(Array.from(yield* coordinator.active)).toEqual([])
      expect(yield* coordinator.isActive("second")).toBe(false)
    }),
  )

  it.effect("cleans active executions after failure and defect", () =>
    Effect.gen(function* () {
      const failure = new Error("failed")
      const defect = new Error("defect")
      const settled: Exit.Exit<void, Error>[] = []
      const coordinator = yield* SessionRunCoordinator.make({
        drain: (key: string) => (key === "failure" ? Effect.fail(failure) : Effect.die(defect)),
        settled: (_key, exit) => Effect.sync(() => void settled.push(exit)),
      })

      const failed = yield* coordinator.run("failure").pipe(Effect.exit)
      expect(Exit.isFailure(failed) && Cause.hasFails(failed.cause)).toBeTrue()
      expect(Array.from(yield* coordinator.active)).toEqual([])
      expect(yield* coordinator.isActive("failure")).toBe(false)

      const died = yield* coordinator.run("defect").pipe(Effect.exit)
      expect(Exit.isFailure(died) && Cause.hasDies(died.cause)).toBeTrue()
      expect(Array.from(yield* coordinator.active)).toEqual([])
      expect(yield* coordinator.isActive("defect")).toBe(false)
      expect(settled).toHaveLength(2)
    }),
  )

  it.effect("preserves settlement hook defects while releasing ownership", () =>
    Effect.gen(function* () {
      const defect = new Error("terminal publication failed")
      const coordinator = yield* SessionRunCoordinator.make({
        drain: () => Effect.void,
        settled: () => Effect.die(defect),
      })

      const exit = yield* coordinator.run("session").pipe(Effect.exit)

      expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true)
      if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBe(defect)
      expect(yield* coordinator.active).toEqual(new Set())
    }),
  )

  it.effect("cleans active executions when its scope closes", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const coordinator = yield* Effect.scoped(
        Effect.gen(function* () {
          const coordinator = yield* SessionRunCoordinator.make({
            drain: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
          })
          yield* coordinator.wake("session")
          yield* Deferred.await(started)
          expect(Array.from(yield* coordinator.active)).toEqual(["session"])
          return coordinator
        }),
      )

      expect(Array.from(yield* coordinator.active)).toEqual([])
    }),
  )

  it.effect("coalesces wakes received during active execution", () =>
    Effect.gen(function* () {
      const firstStarted = yield* Deferred.make<void>()
      const firstGate = yield* Deferred.make<void>()
      const secondStarted = yield* Deferred.make<void>()
      let runs = 0
      const coordinator = yield* SessionRunCoordinator.make({
        drain: () =>
          Effect.sync(() => ++runs).pipe(
            Effect.flatMap((run) =>
              run === 1
                ? Deferred.succeed(firstStarted, undefined).pipe(Effect.andThen(Deferred.await(firstGate)))
                : Deferred.succeed(secondStarted, undefined),
            ),
          ),
      })

      const resumed = yield* coordinator.run("session").pipe(Effect.forkChild)
      yield* Deferred.await(firstStarted)
      yield* Effect.all([coordinator.wake("session"), coordinator.wake("session"), coordinator.wake("session")], {
        concurrency: "unbounded",
      })
      yield* Deferred.succeed(firstGate, undefined)
      yield* Deferred.await(secondStarted)
      yield* Fiber.join(resumed)

      expect(runs).toBe(2)
    }),
  )

  it.effect("runs again when woken during the follow-up", () =>
    Effect.gen(function* () {
      const firstGate = yield* Deferred.make<void>()
      const secondStarted = yield* Deferred.make<void>()
      const secondGate = yield* Deferred.make<void>()
      const thirdStarted = yield* Deferred.make<void>()
      let runs = 0
      const coordinator = yield* SessionRunCoordinator.make({
        drain: () =>
          Effect.sync(() => ++runs).pipe(
            Effect.flatMap((run) =>
              run === 1
                ? Deferred.await(firstGate)
                : run === 2
                  ? Deferred.succeed(secondStarted, undefined).pipe(Effect.andThen(Deferred.await(secondGate)))
                  : Deferred.succeed(thirdStarted, undefined),
            ),
          ),
      })

      const resumed = yield* coordinator.run("session").pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* coordinator.wake("session")
      yield* Deferred.succeed(firstGate, undefined)
      yield* Deferred.await(secondStarted)
      yield* coordinator.wake("session")
      yield* Deferred.succeed(secondGate, undefined)
      yield* Deferred.await(thirdStarted)
      yield* Fiber.join(resumed)

      expect(runs).toBe(3)
    }),
  )

  it.effect("does nothing when interrupted while idle", () =>
    Effect.gen(function* () {
      const reasons: Array<string | undefined> = []
      const coordinator = yield* SessionRunCoordinator.make<string, never, string>({
        drain: () => Effect.void,
        settled: (_key, _exit, reason) => Effect.sync(() => void reasons.push(reason)),
      })
      expect(yield* coordinator.interrupt("session", "user")).toBeFalse()
      yield* coordinator.run("session")
      expect(reasons).toEqual([undefined])
    }),
  )

  it.effect("does not attach a late interrupt reason after terminal settlement starts", () =>
    Effect.gen(function* () {
      const settling = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const reasons: Array<string | undefined> = []
      const coordinator = yield* SessionRunCoordinator.make<string, never, string>({
        drain: () => Effect.void,
        settled: (_key, _exit, reason) =>
          Deferred.succeed(settling, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(Effect.sync(() => void reasons.push(reason))),
          ),
      })

      const run = yield* coordinator.run("session").pipe(Effect.forkChild)
      yield* Deferred.await(settling)
      expect(yield* coordinator.interrupt("session", "user")).toBeFalse()
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(run)
      yield* coordinator.run("session")

      expect(reasons).toEqual([undefined, undefined])
    }),
  )

  it.effect("a settlement-window wake starts a fresh execution with its own scope", () =>
    Effect.gen(function* () {
      const settling = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const scopes: SessionInbox.Promotable[] = []
      const coordinator = yield* SessionRunCoordinator.make({
        drain: (_key, _force, scope) => Effect.sync(() => scopes.push(scope)),
        settled: () => Deferred.succeed(settling, undefined).pipe(Effect.andThen(Deferred.await(release))),
      })

      yield* coordinator.wake("session", "steer")
      yield* Deferred.await(settling)
      yield* coordinator.wake("session", "input")
      yield* Deferred.succeed(release, undefined)
      yield* coordinator.awaitIdle("session")

      expect(scopes).toEqual(["steer", "input"])
    }),
  )

  it.effect("interrupts active execution and clears its pending wake", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const interrupted = yield* Deferred.make<void>()
      let runs = 0
      const reasons: Array<string | undefined> = []
      const coordinator = yield* SessionRunCoordinator.make<string, never, string>({
        drain: () =>
          Effect.sync(() => ++runs).pipe(
            Effect.andThen(Deferred.succeed(started, undefined)),
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          ),
        settled: (_key, _exit, reason) => Effect.sync(() => void reasons.push(reason)),
      })

      const first = yield* coordinator.run("session").pipe(Effect.forkChild)
      yield* Deferred.await(started)
      const second = yield* coordinator.run("session").pipe(Effect.forkChild)
      const idle = yield* coordinator.awaitIdle("session").pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* coordinator.wake("session")
      expect(yield* coordinator.interrupt("session", "user")).toBeTrue()
      yield* Deferred.await(interrupted)

      const exits = yield* Fiber.awaitAll([first, second, idle])
      expect(exits.slice(0, 2).every((exit) => Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))).toBeTrue()
      expect(exits.slice(2).every(Exit.isSuccess)).toBeTrue()
      expect(Array.from(yield* coordinator.active)).toEqual([])
      expect(runs).toBe(1)
      expect(reasons).toEqual(["user"])
    }),
  )

  it.effect("runs a wake registered during interruption cleanup", () =>
    Effect.gen(function* () {
      const firstStarted = yield* Deferred.make<void>()
      const cleanupStarted = yield* Deferred.make<void>()
      const cleanupGate = yield* Deferred.make<void>()
      const secondStarted = yield* Deferred.make<void>()
      let runs = 0
      let starts = 0
      const coordinator = yield* SessionRunCoordinator.make({
        drain: () =>
          Effect.sync(() => ++runs).pipe(
            Effect.flatMap((run) =>
              run === 1
                ? Deferred.succeed(firstStarted, undefined).pipe(
                    Effect.andThen(Effect.never),
                    Effect.onInterrupt(() =>
                      Deferred.succeed(cleanupStarted, undefined).pipe(Effect.andThen(Deferred.await(cleanupGate))),
                    ),
                  )
                : Deferred.succeed(secondStarted, undefined),
            ),
          ),
        started: () => Effect.sync(() => starts++).pipe(Effect.asVoid),
      })

      yield* coordinator.wake("session")
      yield* Deferred.await(firstStarted)
      const interrupt = yield* coordinator.interrupt("session").pipe(Effect.forkChild)
      yield* Deferred.await(cleanupStarted)
      yield* coordinator.wake("session")
      yield* Deferred.succeed(cleanupGate, undefined)
      yield* Fiber.join(interrupt)
      yield* Deferred.await(secondStarted)

      expect(runs).toBe(2)
      expect(starts).toBe(2)
    }),
  )

  it.effect("coalesces drain scopes with input taking precedence", () =>
    Effect.gen(function* () {
      const firstStarted = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const scopes: SessionInbox.Promotable[] = []
      const coordinator = yield* SessionRunCoordinator.make({
        drain: (_key, _force, scope) =>
          Effect.gen(function* () {
            scopes.push(scope)
            if (scopes.length !== 1) return
            yield* Deferred.succeed(firstStarted, undefined)
            yield* Deferred.await(release)
          }),
      })

      yield* coordinator.wake("session", "steer")
      yield* Deferred.await(firstStarted)
      yield* coordinator.wake("session", "steer")
      yield* coordinator.wake("session", "input")
      yield* Deferred.succeed(release, undefined)
      yield* coordinator.awaitIdle("session")

      expect(scopes).toEqual(["steer", "input"])
    }),
  )

  it.effect("does not carry a completed input scope into a steer drain", () =>
    Effect.gen(function* () {
      const firstStarted = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const scopes: SessionInbox.Promotable[] = []
      const coordinator = yield* SessionRunCoordinator.make({
        drain: (_key, _force, scope) =>
          Effect.gen(function* () {
            scopes.push(scope)
            if (scopes.length !== 1) return
            yield* Deferred.succeed(firstStarted, undefined)
            yield* Deferred.await(release)
          }),
      })

      yield* coordinator.wake("session", "input")
      yield* Deferred.await(firstStarted)
      yield* coordinator.wake("session", "steer")
      yield* Deferred.succeed(release, undefined)
      yield* coordinator.awaitIdle("session")

      expect(scopes).toEqual(["input", "steer"])
    }),
  )

  it.effect("a cleanup-era wake starts a successor with its own scope", () =>
    Effect.gen(function* () {
      const firstStarted = yield* Deferred.make<void>()
      const cleanupStarted = yield* Deferred.make<void>()
      const cleanupGate = yield* Deferred.make<void>()
      const scopes: SessionInbox.Promotable[] = []
      const coordinator = yield* SessionRunCoordinator.make({
        drain: (_key, _force, scope) =>
          Effect.gen(function* () {
            scopes.push(scope)
            if (scopes.length !== 1) return
            yield* Deferred.succeed(firstStarted, undefined)
            yield* Effect.never.pipe(
              Effect.onInterrupt(() =>
                Deferred.succeed(cleanupStarted, undefined).pipe(Effect.andThen(Deferred.await(cleanupGate))),
              ),
            )
          }),
      })

      yield* coordinator.wake("session", "input")
      yield* Deferred.await(firstStarted)
      const interrupt = yield* coordinator.interrupt("session").pipe(Effect.forkChild)
      yield* Deferred.await(cleanupStarted)
      // A new admission during cancellation restarts normally: interruption only
      // claims the wakes recorded before it.
      yield* coordinator.wake("session", "input")
      yield* Deferred.succeed(cleanupGate, undefined)
      yield* Fiber.join(interrupt)
      yield* coordinator.awaitIdle("session")

      expect(scopes).toEqual(["input", "input"])
    }),
  )

  it.effect("starts a resume registered during interruption cleanup", () =>
    Effect.gen(function* () {
      const firstStarted = yield* Deferred.make<void>()
      const cleanupStarted = yield* Deferred.make<void>()
      const cleanupGate = yield* Deferred.make<void>()
      const secondStarted = yield* Deferred.make<void>()
      const forces: boolean[] = []
      const coordinator = yield* SessionRunCoordinator.make<string, never>({
        drain: (_key, force) => {
          forces.push(force)
          return forces.length === 1
            ? Deferred.succeed(firstStarted, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() =>
                  Deferred.succeed(cleanupStarted, undefined).pipe(Effect.andThen(Deferred.await(cleanupGate))),
                ),
              )
            : Deferred.succeed(secondStarted, undefined)
        },
      })

      yield* coordinator.wake("session")
      yield* Deferred.await(firstStarted)
      const interrupt = yield* coordinator.interrupt("session").pipe(Effect.forkChild)
      yield* Deferred.await(cleanupStarted)
      const resumed = yield* coordinator.run("session").pipe(Effect.forkChild)
      yield* Deferred.succeed(cleanupGate, undefined)
      yield* Effect.all([Fiber.join(interrupt), Fiber.join(resumed)])
      yield* Deferred.await(secondStarted)

      expect(forces).toEqual([false, true])
    }),
  )

  // clients-ux-26 §2a step 5: a recovery that meets a stopping execution waits out its cleanup and starts the fresh
  // execution as a recovery, while a recovery that joins a running execution tells none of its drains. Forced: the
  // recovery is asked while the first execution's interruption cleanup is held open. Mutation: retry the stopping
  // execution's run without its options (the fresh drain reads `recover: false`).
  it.effect("a recovery asked during interruption cleanup starts its execution as a recovery", () =>
    Effect.gen(function* () {
      const firstStarted = yield* Deferred.make<void>()
      const cleanupStarted = yield* Deferred.make<void>()
      const cleanupGate = yield* Deferred.make<void>()
      const drains: Array<{ readonly force: boolean; readonly recover: boolean }> = []
      const coordinator = yield* SessionRunCoordinator.make<string, never>({
        drain: (_key, force, _scope, recover) => {
          drains.push({ force, recover })
          return drains.length === 1
            ? Deferred.succeed(firstStarted, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() =>
                  Deferred.succeed(cleanupStarted, undefined).pipe(Effect.andThen(Deferred.await(cleanupGate))),
                ),
              )
            : Effect.void
        },
      })

      yield* coordinator.wake("session")
      yield* Deferred.await(firstStarted)
      // The control: joining the running execution tells it nothing.
      const joined = yield* coordinator.run("session", { recover: true }).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      const interrupt = yield* coordinator.interrupt("session").pipe(Effect.forkChild)
      yield* Deferred.await(cleanupStarted)
      const recovered = yield* coordinator.run("session", { recover: true }).pipe(Effect.forkChild)
      // The recovery meets the stopping execution before its cleanup ends.
      yield* Effect.yieldNow
      expect(yield* coordinator.isActive("session")).toBeTrue()
      yield* Deferred.succeed(cleanupGate, undefined)
      yield* Effect.all([Fiber.join(interrupt), Fiber.join(recovered), Fiber.await(joined)])

      expect(drains).toEqual([
        { force: false, recover: false },
        { force: true, recover: true },
      ])
    }),
  )

  // clients-ux-26 §2a step 1, review round 2: startup recovery holds each claimed key before the server admits any request,
  // so a wake or a plain run that comes before recovery reaches the key starts nothing. Recovery's run takes the hold
  // and starts the recovered execution, whose doorbell rings with the widest wake the hold kept, and a plain run waiting
  // on the hold joins it. Mutations: let a held key's wake start an execution (a drain with `recover: false` comes
  // first), drop the kept wake from the recovered execution (one drain), let a plain run start while held (a forced
  // drain without `recover` comes first).
  it.effect("a held key starts nothing until recovery takes it, and recovery runs the wake it kept", () =>
    Effect.gen(function* () {
      const drains: Array<{ readonly force: boolean; readonly scope: string; readonly recover: boolean }> = []
      const coordinator = yield* SessionRunCoordinator.make<string, never>({
        drain: (_key, force, scope, recover) => Effect.sync(() => void drains.push({ force, scope, recover })),
      })

      yield* coordinator.hold(["session"])
      yield* coordinator.wake("session", "steer")
      yield* coordinator.wake("session")
      yield* coordinator.wake("session", "steer")
      const plain = yield* coordinator.run("session").pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* Effect.yieldNow
      expect(drains).toEqual([])
      expect(yield* coordinator.isActive("session")).toBeFalse()

      yield* coordinator.run("session", { recover: true })
      yield* Fiber.join(plain)
      yield* coordinator.awaitIdle("session")

      expect(drains).toEqual([
        { force: true, scope: "input", recover: true },
        { force: false, scope: "input", recover: false },
      ])
    }),
  )

  // A key recovery does not resume is released: the wake it kept rings then, with its scope, a plain run waiting on the
  // hold starts as it would have, and a key that kept no wake starts nothing. Releasing a key that is not held does
  // nothing. Mutation: release without ringing the kept wake (the steer drain is missing).
  it.effect("a released key rings the wake it kept", () =>
    Effect.gen(function* () {
      const drains: Array<{ readonly key: string; readonly force: boolean; readonly scope: string }> = []
      const coordinator = yield* SessionRunCoordinator.make<string, never>({
        drain: (key, force, scope) => Effect.sync(() => void drains.push({ key, force, scope })),
      })

      yield* coordinator.hold(["woken", "run", "quiet"])
      yield* coordinator.wake("woken", "steer")
      const plain = yield* coordinator.run("run").pipe(Effect.forkChild)
      yield* Effect.yieldNow
      expect(drains).toEqual([])

      yield* coordinator.release("woken")
      yield* coordinator.release("run")
      yield* coordinator.release("quiet")
      yield* coordinator.release("never held")
      yield* Fiber.join(plain)
      yield* Effect.all(["woken", "run", "quiet"].map(coordinator.awaitIdle))
      yield* Effect.yieldNow

      expect(drains.toSorted((a, b) => a.key.localeCompare(b.key))).toEqual([
        { key: "run", force: true, scope: "input" },
        { key: "woken", force: false, scope: "steer" },
      ])
      expect(yield* coordinator.isActive("quiet")).toBeFalse()
    }),
  )

  // A key that already has an execution is not held: a wake during it rings its doorbell as usual. Mutation: hold an
  // active key (the wake is kept by a hold nothing takes, so the execution drains once).
  it.effect("an active key is not held", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const drains: boolean[] = []
      const coordinator = yield* SessionRunCoordinator.make<string, never>({
        drain: (_key, force) =>
          Effect.sync(() => drains.push(force)).pipe(
            Effect.andThen(Deferred.succeed(started, undefined)),
            Effect.andThen(Deferred.await(gate)),
          ),
      })

      yield* coordinator.wake("session")
      yield* Deferred.await(started)
      yield* coordinator.hold(["session"])
      yield* coordinator.wake("session")
      yield* Deferred.succeed(gate, undefined)
      yield* coordinator.awaitIdle("session")

      expect(drains).toEqual([false, false])
    }),
  )

  // Holding a key that is already held keeps the first hold: the wake it kept and the plain run waiting on it both
  // survive, and one release frees them. Mutation: let a second hold replace the first (the kept steer is lost, and the
  // waiting run never returns, so the row times out).
  it.effect("a key held twice keeps its first hold", () =>
    Effect.gen(function* () {
      const drains: Array<{ readonly force: boolean; readonly scope: string }> = []
      const coordinator = yield* SessionRunCoordinator.make<string, never>({
        drain: (_key, force, scope) => Effect.sync(() => void drains.push({ force, scope })),
      })

      yield* coordinator.hold(["session"])
      yield* coordinator.wake("session", "steer")
      const plain = yield* coordinator.run("session").pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* coordinator.hold(["session"])
      yield* coordinator.release("session")
      yield* Fiber.join(plain)
      yield* coordinator.awaitIdle("session")

      expect(drains).toContainEqual({ force: false, scope: "steer" })
    }),
  )

  it.effect("starts one follow-up when a wake races with failure", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>()
      const secondStarted = yield* Deferred.make<void>()
      const failure = new Error("failed")
      let runs = 0
      const coordinator = yield* SessionRunCoordinator.make({
        drain: () =>
          Effect.sync(() => ++runs).pipe(
            Effect.flatMap((run) =>
              run === 1
                ? Deferred.await(gate).pipe(Effect.andThen(Effect.fail(failure)))
                : Deferred.succeed(secondStarted, undefined),
            ),
          ),
      })

      const resumed = yield* coordinator.run("session").pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* coordinator.wake("session")
      yield* Deferred.succeed(gate, undefined)

      expect(yield* Fiber.join(resumed).pipe(Effect.flip)).toBe(failure)
      yield* Deferred.await(secondStarted)
      expect(runs).toBe(2)
    }),
  )

  it.effect("does not cancel execution when a joined waiter is interrupted", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>()
      let runs = 0
      const coordinator = yield* SessionRunCoordinator.make({
        drain: () => Effect.sync(() => runs++).pipe(Effect.andThen(Deferred.await(gate))),
      })

      const first = yield* coordinator.run("session").pipe(Effect.forkChild)
      yield* Effect.yieldNow
      const second = yield* coordinator.run("session").pipe(Effect.forkChild)
      yield* Fiber.interrupt(second)
      yield* Deferred.succeed(gate, undefined)
      yield* Fiber.join(first)

      expect(runs).toBe(1)
    }),
  )

  it.effect("runs different keys concurrently", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>()
      const bothStarted = yield* Deferred.make<void>()
      let active = 0
      const coordinator = yield* SessionRunCoordinator.make({
        drain: () =>
          Effect.sync(() => ++active).pipe(
            Effect.tap(() => (active === 2 ? Deferred.succeed(bothStarted, undefined) : Effect.void)),
            Effect.andThen(Deferred.await(gate)),
          ),
      })

      const first = yield* coordinator.run("first").pipe(Effect.forkChild)
      const second = yield* coordinator.run("second").pipe(Effect.forkChild)
      yield* Deferred.await(bothStarted)
      yield* Deferred.succeed(gate, undefined)
      yield* Effect.all([Fiber.join(first), Fiber.join(second)])
    }),
  )

  it.effect("settles once per execution across coalesced drains", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const idle = yield* Deferred.make<void>()
      let drains = 0
      let starts = 0
      const settled: Exit.Exit<void, never>[] = []
      const coordinator = yield* SessionRunCoordinator.make<string, never>({
        drain: () =>
          Effect.sync(() => ++drains).pipe(
            Effect.flatMap((run) =>
              run === 1 ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(gate))) : Effect.void,
            ),
            Effect.asVoid,
          ),
        started: () => Effect.sync(() => starts++).pipe(Effect.asVoid),
        settled: (_key, exit) =>
          Effect.sync(() => void settled.push(exit)).pipe(
            Effect.andThen(Deferred.succeed(idle, undefined)),
            Effect.asVoid,
          ),
      })

      yield* coordinator.wake("session")
      yield* Deferred.await(started)
      yield* coordinator.wake("session")
      yield* Deferred.succeed(gate, undefined)
      yield* Deferred.await(idle)

      expect(drains).toBe(2)
      expect(starts).toBe(1)
      expect(settled).toHaveLength(1)
      expect(Exit.isSuccess(settled[0]!)).toBe(true)
    }),
  )

  it.effect("settles interrupted executions before waiters resolve", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const settled: Exit.Exit<void, never>[] = []
      const coordinator = yield* SessionRunCoordinator.make<string, never>({
        drain: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(gate))),
        settled: (_key, exit) => Effect.sync(() => void settled.push(exit)),
      })

      yield* coordinator.wake("session")
      yield* Deferred.await(started)
      yield* coordinator.interrupt("session")
      yield* coordinator.awaitIdle("session")

      expect(settled).toHaveLength(1)
      expect(settled[0] !== undefined && Exit.isFailure(settled[0]) && Cause.hasInterrupts(settled[0].cause)).toBe(true)
      expect(yield* coordinator.active).toEqual(new Set())
    }),
  )

  it.effect("acknowledges interruption before cleanup settles", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const cleanupStarted = yield* Deferred.make<void>()
      const cleanupGate = yield* Deferred.make<void>()
      const settled: Array<string | undefined> = []
      const coordinator = yield* SessionRunCoordinator.make<string, never, string>({
        drain: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Deferred.succeed(cleanupStarted, undefined).pipe(Effect.andThen(Deferred.await(cleanupGate))),
            ),
          ),
        settled: (_key, _exit, reason) => Effect.sync(() => void settled.push(reason)),
      })

      yield* coordinator.wake("session")
      yield* Deferred.await(started)
      // Interrupt resolves while the cleanup gate is still closed: acceptance, not settlement.
      yield* coordinator.interrupt("session", "user")
      expect(settled).toHaveLength(0)
      expect(Array.from(yield* coordinator.active)).toEqual(["session"])
      expect(yield* coordinator.isActive("session")).toBe(true)
      // Repeating the interrupt during cleanup stays an immediate no-op.
      yield* coordinator.interrupt("session", "user")

      yield* Deferred.await(cleanupStarted)
      yield* Deferred.succeed(cleanupGate, undefined)
      yield* coordinator.awaitIdle("session")

      expect(settled).toEqual(["user"])
      expect(yield* coordinator.active).toEqual(new Set())
      expect(yield* coordinator.isActive("session")).toBe(false)
    }),
  )

  it.effect("an interrupt during terminal settlement claims the recorded wake", () =>
    Effect.gen(function* () {
      const settling = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let drains = 0
      const coordinator = yield* SessionRunCoordinator.make({
        drain: () => Effect.sync(() => void drains++),
        settled: () => Deferred.succeed(settling, undefined).pipe(Effect.andThen(Deferred.await(release))),
      })

      yield* coordinator.wake("session")
      yield* Deferred.await(settling)
      expect(yield* coordinator.isActive("session")).toBe(true)
      // The owner has exited; this wake lands on the settling execution's doorbell.
      yield* coordinator.wake("session")
      // The interrupt claims it: settle must not start a successor for the dead intent.
      yield* coordinator.interrupt("session")
      yield* Deferred.succeed(release, undefined)
      yield* coordinator.awaitIdle("session")

      expect(drains).toBe(1)
      expect(yield* coordinator.active).toEqual(new Set())
      expect(yield* coordinator.isActive("session")).toBe(false)
    }),
  )

  it.effect("trampolines synchronous self-waking execution", () =>
    Effect.gen(function* () {
      const limit = 20_000
      const completed = yield* Deferred.make<void>()
      let runs = 0
      let wake: (key: string) => Effect.Effect<void> = () => Effect.void
      const coordinator = yield* SessionRunCoordinator.make<string, never>({
        drain: (key) =>
          Effect.sync(() => ++runs).pipe(
            Effect.tap((run) => (run < limit ? wake(key) : Deferred.succeed(completed, undefined))),
            Effect.asVoid,
          ),
      })
      wake = coordinator.wake

      yield* coordinator.wake("session")
      yield* Deferred.await(completed)

      expect(runs).toBe(limit)
    }),
  )
})
