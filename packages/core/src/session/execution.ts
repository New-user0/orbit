export * as SessionExecution from "./execution.js"

import { Cause, Context, Effect, Exit, Layer } from "effect"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { Job } from "../job.js"
import { Instance } from "../instance/service.js"
import { LocationServiceMap } from "../location-service-map.js"
import { ManagedPolicy } from "../managed-policy.js"
import { PermissionMode } from "../permission/mode.js"
import { ProjectTrust } from "../project-trust.js"
import { makeGlobalNode } from "@orbit/util/effect/app-node"
import { SessionEvent } from "./event.js"
import { SessionRunCoordinator } from "./run-coordinator.js"
import { SessionRunner } from "./runner/index.js"
import { SessionSchema } from "./schema.js"
import { SessionStore } from "./store.js"
import { toSessionError } from "./to-session-error.js"
import { SessionInbox } from "./inbox.js"

export interface Interface {
  /** Snapshots active execution owned by this process. */
  readonly active: Effect.Effect<ReadonlySet<SessionSchema.ID>>
  /** Checks process-local ownership, including interruption cleanup and terminal settlement. */
  readonly isActive: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>
  /**
   * Starts execution while idle or joins the active execution. `recover` is startup recovery's: the drain it starts
   * enters where the stopped drain stood (`SessionRunner` `recover`) instead of forcing a step.
   */
  readonly resume: (
    sessionID: SessionSchema.ID,
    options?: { readonly recover?: boolean },
  ) => Effect.Effect<void, SessionRunner.RunError>
  /** Registers newly recorded work. Repeated wakeups may coalesce. A held Session keeps the wake for its recovery. */
  readonly wake: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  /**
   * Holds idle Sessions for startup recovery (`SessionRestart.revertRuns`): no wake or plain `resume` starts a busy
   * period for one until `resume` with `recover` takes it, so a prompt admitted before recovery reaches a Session never
   * runs ahead of the turn a stopped process left; `release` frees one that recovery does not resume.
   */
  readonly hold: (sessionIDs: ReadonlyArray<SessionSchema.ID>) => Effect.Effect<void>
  /** Frees a held Session and rings the wake it kept. */
  readonly release: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  /**
   * Interrupt active work owned by this process. Idle interruption is a no-op. Resolves once
   * the interruption is accepted; cleanup settles asynchronously in the execution fiber.
   * Returns whether an active execution was interrupted. Compose with `awaitIdle` when
   * settlement matters. `awaitSettlement` waits only for the interrupted execution,
   * rather than fresh work admitted during its cleanup.
   */
  readonly interrupt: (
    sessionID: SessionSchema.ID,
    options?: {
      readonly resume?: boolean
      readonly reason?: "user" | "inactivity"
      readonly awaitSettlement?: boolean
    },
  ) => Effect.Effect<boolean>
  /** Resolves once this process owns no active execution for the Session. Returns immediately when idle and never starts work. */
  readonly awaitIdle: (sessionID: SessionSchema.ID) => Effect.Effect<void>
}

/** Routes execution from a Session ID to its selected instance's runner. */
export class Service extends Context.Service<Service, Interface>()("@orbit/SessionExecution") {}

type InterruptReason = "user" | "shutdown" | "inactivity"

/**
 * How a busy period ended. `reason` is the one its interrupt gave (`interrupt`); a drain that ended itself as an
 * interruption carries its own (`SessionRunner.stop`), such as the person's decline of a call. An interruption with
 * neither is the process stopping, which keeps the execution claim.
 */
export function terminal(exit: Exit.Exit<void, SessionRunner.RunError>, reason?: InterruptReason) {
  if (Exit.isSuccess(exit)) return { type: "succeeded" as const }
  if (Cause.hasInterrupts(exit.cause))
    return {
      type: "interrupted" as const,
      reason: reason ?? Context.getOrUndefined(Cause.annotations(exit.cause), SessionRunner.Stopped) ?? "shutdown",
    }
  return { type: "failed" as const, error: toSessionError(Cause.squash(exit.cause)) }
}

/**
 * Whether work may start for a Session: its folder is trusted now. No work starts in a folder until a person trusts it
 * (trust-first, class 12), and that covers the work no request asked for as well: startup recovery, wake-ups, scheduled
 * prompts and subagents. A refusal is logged. Ask it inside the Session's Location (`Instance.provide`).
 */
export const permitted = Effect.fnUntraced(function* (session: SessionSchema.Info) {
  const trust = yield* ProjectTrust.Service
  const trusted = yield* trust.trusted()
  if (!trusted)
    yield* Effect.logWarning("session work not started", {
      sessionID: session.id,
      directory: session.location.directory,
      reason: "its folder is not trusted",
    })
  return trusted
})

/** Process-local execution: drains run in this process using the selected instance. */
export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const store = yield* SessionStore.Service
    const instances = yield* Instance.Service
    const bus = yield* Bus.Service
    const jobs = yield* Job.Service
    const db = (yield* Database.Service).db
    // What the undo of a run's mode reads, as starting a session reads it.
    const undo = {
      bus,
      db,
      policy: yield* ManagedPolicy.Service,
      host: yield* PermissionMode.Probe,
      locations: yield* LocationServiceMap.Service,
    }
    const boot = (yield* PermissionMode.Boot).id
    // The top-level session that a session runs under, by its parents. A parent that is missing, or a chain that loops,
    // ends the walk where it is, as the mode's own walk reads such a chain as default.
    const root = (
      sessionID: SessionSchema.ID,
      seen: ReadonlySet<SessionSchema.ID> = new Set(),
    ): Effect.Effect<SessionSchema.ID> =>
      store
        .get(sessionID)
        .pipe(
          Effect.flatMap((session) =>
            session?.parentID === undefined || seen.has(session.parentID)
              ? Effect.succeed(sessionID)
              : root(session.parentID, new Set([...seen, sessionID])),
          ),
        )
    const reportLifecycle = <A>(sessionID: SessionSchema.ID, effect: Effect.Effect<A>) =>
      effect.pipe(
        Effect.tapCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logError("Failed to publish Session execution lifecycle", cause).pipe(
                Effect.annotateLogs({ sessionID }),
              ),
        ),
        Effect.asVoid,
      )
    // Write-ahead claim: starting records the durable intent that a turn is in flight, in the same
    // transaction as the started event. Terminals release it — except shutdown interruption, which
    // preserves the claim so the next server start resumes the turn. A claim that survives with no
    // terminal is the signature of a process that died without teardown (crash, SIGKILL, eviction);
    // recovery is a property of the database, never of a shutdown hook that may not run.
    const claimOnCommit = (sessionID: SessionSchema.ID) => ({
      commit: () => store.claim(sessionID),
    })
    const releaseOnCommit = (sessionID: SessionSchema.ID) => ({
      commit: () => store.release(sessionID),
    })
    const drain = Effect.fnUntraced(function* (
      sessionID: SessionSchema.ID,
      force: boolean,
      continuation?: SessionRunner.Continuation,
      promotable: SessionInbox.Promotable = "input",
      recover = false,
    ): Effect.fn.Return<void, SessionRunner.RunError> {
      const session = yield* store.get(sessionID)
      if (!session) return yield* Effect.die(new Error(`Session not found: ${sessionID}`))
      const result = yield* Effect.gen(function* () {
        // A drain in a folder that is not trusted ends as a shutdown: the execution claim stays, so the Session resumes
        // once the folder is trusted. The check runs in the Location the runner uses, so a wake-up waits for nothing
        // more than it did.
        if (!(yield* permitted(session))) return yield* SessionRunner.stop("shutdown")
        const runner = yield* SessionRunner.Service
        return yield* runner.drain({ sessionID, force, continuation, promotable, recover })
      }).pipe(
        instances.provide(session),
        Effect.tapCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logError("Failed to drain Session", cause).pipe(Effect.annotateLogs({ sessionID })),
        ),
      )
      return yield* SessionRunner.DrainResult.$match(result, {
        Complete: () => Effect.void,
        // A move lands in another folder, and the next drain checks that one before the work goes on there.
        Moved: (result) => drain(sessionID, false, result.continuation, promotable),
        Reloaded: (result) => drain(sessionID, result.force, result.continuation, promotable),
      })
    })
    const coordinator = yield* SessionRunCoordinator.make<SessionSchema.ID, SessionRunner.RunError, InterruptReason>({
      // A run's selection that another server process armed ended with that process, so it is undone before this busy
      // period claims the session and runs any of its work. A subagent session runs in its root's mode, so the arming
      // undone is the root's.
      started: (sessionID) =>
        reportLifecycle(
          sessionID,
          root(sessionID).pipe(Effect.flatMap((id) => PermissionMode.revert(undo, id, (owner) => owner !== boot))),
        ).pipe(
          Effect.andThen(
            reportLifecycle(
              sessionID,
              bus.publish(SessionEvent.Execution.Started, { sessionID }, claimOnCommit(sessionID)),
            ),
          ),
        ),
      drain: (sessionID, force, promotable, recover) => drain(sessionID, force, undefined, promotable, recover),
      // One terminal observation per busy period, covering every coalesced drain.
      settled: (sessionID, exit, reason) =>
        reportLifecycle(
          sessionID,
          Effect.gen(function* () {
            const outcome = terminal(exit, reason)
            // A run's selection of the mode lasts for the busy period that releases the claim, and is undone before its
            // end is published, so a client that waits for idle and then selects again arms the next busy period. A
            // shutdown keeps the claim and the selection, which the next start undoes before it resumes the work (a server
            // that does not recover undoes it as it stops).
            if (outcome.type !== "interrupted" || outcome.reason !== "shutdown")
              yield* PermissionMode.revert(undo, sessionID)
            if (outcome.type === "succeeded") {
              yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID }, releaseOnCommit(sessionID))
              return
            }
            if (outcome.type === "interrupted") {
              // Deliberate stops release the claim; shutdown keeps it for restart continuity.
              if (outcome.reason !== "shutdown") yield* jobs.cancel(sessionID)
              yield* bus.publish(
                SessionEvent.Execution.Interrupted,
                { sessionID, reason: outcome.reason },
                outcome.reason === "shutdown" ? undefined : releaseOnCommit(sessionID),
              )
              return
            }
            yield* bus.publish(
              SessionEvent.Execution.Failed,
              {
                sessionID,
                error: outcome.error,
              },
              releaseOnCommit(sessionID),
            )
          }),
        ),
    })

    return Service.of({
      active: coordinator.active,
      isActive: coordinator.isActive,
      interrupt: (sessionID, options) =>
        Effect.gen(function* () {
          const interrupted = yield* coordinator.interrupt(sessionID, options?.reason ?? "user", options)
          if (!options?.resume) return interrupted
          // Resume steering input and between-turn control work from the interrupted
          // intent. Queued next-turn prompts stay parked: a steer-scoped drain never
          // promotes them, and a control item behind a queued prompt waits its turn.
          // Interruption acknowledges before cleanup settles, so this wake usually lands
          // on the stopping execution's doorbell and starts the successor at settle.
          // Reading the inbox concurrently with the dying drain is safe: delivery consumes
          // rows inside uninterruptible publications, so a steer row is either still
          // promotable here or was fully delivered and needs no resumption.
          const next = yield* SessionInbox.nextPromotable(db, sessionID, "input")
          if (next === undefined) return interrupted
          if (next.delivery === "steer" || next.type === "compaction" || next.type === "move")
            yield* coordinator.wake(sessionID, "steer")
          return interrupted
        }),
      resume: coordinator.run,
      wake: coordinator.wake,
      hold: coordinator.hold,
      release: coordinator.release,
      awaitIdle: coordinator.awaitIdle,
    })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [
    SessionStore.node,
    Instance.node,
    Bus.node,
    Database.node,
    Job.node,
    ManagedPolicy.node,
    PermissionMode.probeNode,
    PermissionMode.bootNode,
    LocationServiceMap.node,
  ],
})

/** Low-level compatibility layer for callers that only need durable Session recording. */
export const noopLayer = Layer.succeed(
  Service,
  Service.of({
    active: Effect.succeed(new Set()),
    isActive: () => Effect.succeed(false),
    resume: () => Effect.void,
    wake: () => Effect.void,
    hold: () => Effect.void,
    release: () => Effect.void,
    interrupt: () => Effect.succeed(false),
    awaitIdle: () => Effect.void,
  }),
)
