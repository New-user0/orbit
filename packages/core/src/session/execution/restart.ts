export * as SessionRestart from "./restart.js"

import { Cause, Context, Effect, Exit, Layer } from "effect"
import { makeGlobalNode } from "@orbit/util/effect/app-node"
import { Bus } from "../../bus.js"
import { Database } from "../../database/database.js"
import { Instance } from "../../instance/service.js"
import { Job } from "../../job.js"
import { LocationServiceMap } from "../../location-service-map.js"
import { ManagedPolicy } from "../../managed-policy.js"
import { PermissionMode } from "../../permission/mode.js"
import { Session } from "../../session.js"
import { SessionEvent } from "../event.js"
import { SessionExecution } from "../execution.js"
import { SessionInbox } from "../inbox.js"
import { SessionSchema } from "../schema.js"
import { SessionStore } from "../store.js"
import { ShellResult } from "../../shell/result.js"
import { ModelText } from "../model-text.js"
import { SubagentCompletion } from "../subagent-completion.js"
import { SubagentJob } from "../subagent-job.js"

const RESUME_EXHAUSTED = {
  type: "aborted",
  message: "Execution was interrupted repeatedly and will not be resumed automatically.",
} as const

export interface Options {
  /**
   * Times a single turn may be resumed before it is terminalized instead.
   * The counter is durable and only a terminal event resets it, so a turn
   * that keeps dying cannot crash-loop across restarts. Turns that complete
   * never accumulate: the budget is per-turn, not per-session.
   */
  readonly maxAttempts?: number
}

const DEFAULT_MAX_ATTEMPTS = 10

export interface Interface {
  /**
   * Resumes Sessions whose execution claim was never released — turns orphaned
   * by a process that died without teardown, or interrupted by a graceful
   * shutdown (which preserves the claim on purpose). The claim is never
   * cleared here: only a terminal event releases it, so a death anywhere in
   * the resume path leaves the same orphaned claim for the next boot.
   */
  readonly resumeSuspendedSessions: Effect.Effect<void>
  /**
   * What a server that recovers awaits before it admits any request; it forks only `resumeSuspendedSessions`. First it
   * holds every claimed top-level Session (`SessionExecution.hold`), so a prompt admitted before recovery reaches one
   * waits for the recovered busy period instead of running ahead of the turn the stopped process left; recovery takes
   * or releases each. Then it undoes every run's selection of the mode that a stopped server left armed
   * (`PermissionMode.revertAll`): the runs that made them ended with it, so no prompt runs in a mode a dead run left
   * behind. It runs once per service: later calls, `resumeSuspendedSessions`'s own among them, wait for that one, hold
   * nothing claimed since and undo nothing armed since by this server's runs.
   */
  readonly revertRuns: Effect.Effect<void>
  /**
   * Undoes every run's selection of the mode that this server process armed and that is still armed. A server that
   * does not recover runs this when it stops, since no start of its own will undo them; another server's are left to
   * that server.
   */
  readonly revertOwnRuns: Effect.Effect<void>
}

/**
 * Recovery for orphaned executions. Claims are written at turn start by
 * SessionExecution, so this sweep needs no cooperation from the previous
 * process: crash, SIGKILL, isolate eviction, and graceful restart all leave
 * the same durable signature.
 *
 * Recovery is at-least-once: local coordination prevents concurrent drains,
 * not repeated external side effects after a crash.
 *
 * The sweep assumes every orphaned claim's owner is dead. The managed-server
 * protocol guarantees this: a successor is only spawned after the previous
 * process is confirmed dead (client service `kill`/`evict` poll the PID), the
 * registration lock admits one managed server at a time, and unregistered
 * servers sharing the database never sweep. The service is inert until called
 * — the managed server invokes it at boot; embedders may call it from their
 * own start-up.
 */
export class Service extends Context.Service<Service, Interface>()("@orbit/SessionRestart") {}

export const layer = (options?: Options) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const store = yield* SessionStore.Service
      const execution = yield* SessionExecution.Service
      const bus = yield* Bus.Service
      const undo = {
        bus,
        db: (yield* Database.Service).db,
        policy: yield* ManagedPolicy.Service,
        host: yield* PermissionMode.Probe,
        locations: yield* LocationServiceMap.Service,
      }
      const boot = (yield* PermissionMode.Boot).id
      const hold = yield* Effect.cached(store.listSuspended().pipe(Effect.tap(execution.hold)))
      const revertRuns = yield* Effect.cached(hold.pipe(Effect.andThen(PermissionMode.revertAll(undo))))
      const jobs = yield* Job.Service
      const sessions = yield* Session.Service
      const instances = yield* Instance.Service
      const scope = yield* Effect.scope
      const maxAttempts = options?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS

      // The recovered busy period, then one wake for the input it leaves pending when it fails: the wake that admitted
      // that input died with the stopped process, so a turn the recovered drain ends at a limit, or as blocked, would
      // otherwise leave a queued prompt unanswered until something else woke the Session. The successor busy period
      // answers it, as the live doorbell would have. A busy period that succeeded left nothing it could deliver, and one
      // that was interrupted leaves its input parked, as an interruption does.
      const recover = (sessionID: SessionSchema.ID) =>
        execution.resume(sessionID, { recover: true }).pipe(
          Effect.exit,
          Effect.flatMap((exit) =>
            Exit.isFailure(exit) && !Cause.hasInterrupts(exit.cause)
              ? SessionInbox.has(undo.db, sessionID, "input").pipe(
                  Effect.flatMap((pending) => (pending ? execution.wake(sessionID) : Effect.void)),
                )
              : Effect.void,
          ),
        )

      const prepareResume = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
        // A Session whose folder is no longer trusted is not resumed, and its claim and its count of attempts stay as
        // they are, so a later start resumes it once the folder is trusted (trust-first, class 3: its own folder).
        const session = yield* store.get(sessionID)
        if (session !== undefined && !(yield* SessionExecution.permitted(session).pipe(instances.provide(session))))
          return false
        // Durable before the resume runs, so a crash inside the resumed turn is
        // counted by the next sweep and the budget cannot be dodged.
        const attempts = yield* store.countResume(sessionID)
        if (attempts === undefined) return false
        if (attempts > maxAttempts) {
          // Terminalize instead: the release hook clears the claim and resets the
          // counter atomically with the terminal event.
          yield* bus.publish(
            SessionEvent.Execution.Failed,
            { sessionID, error: RESUME_EXHAUSTED },
            { commit: () => store.release(sessionID) },
          )
          return false
        }
        // The resumed drain tells the turn it continues at its first step boundary, once its rows are settled, what was
        // pending is delivered and the step's limit check lets it go on.
        return true
      })

      const recoverShell = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Extract<Job.Recovery, { kind: "shell" }>,
      ) {
        const state = background.status === "running" ? "cancelled" : background.status
        const text =
          background.status === "running"
            ? ModelText.orbit`Command cancelled because the server restarted`
            : state === "completed"
              ? background.output === undefined
                ? ModelText.orbit`Command completed`
                : ModelText.block("tool_result", background.output)
              : state === "error"
                ? background.error === undefined
                  ? ModelText.orbit`Command failed`
                  : ModelText.block("tool_result", background.error)
                : ModelText.orbit`Command cancelled`

        yield* sessions
          .notice({
            id: background.notificationID,
            sessionID: recovery.sessionID,
            description: recovery.command,
            ...ShellResult.notification({
              jobID: background.id,
              shellID: recovery.shellID,
              command: recovery.command,
              state,
              text,
            }),
            // Restart notices must not revive idle owners of long-lived shells.
            // Interrupted executions resume separately after their notices are admitted.
            resume: false,
          })
          .pipe(
            Effect.catchTag("Session.NotFoundError", () => Effect.void),
            Effect.orDie,
          )
        yield* jobs.completeBackground(background.notificationID)
      })

      const recoverSubagent = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Extract<Job.Recovery, { kind: "subagent" }>,
        suspended: ReadonlySet<SessionSchema.ID>,
      ) {
        const child = yield* store.get(recovery.childSessionID)
        if (!child || child.parentID !== recovery.parentSessionID || !(yield* store.get(recovery.parentSessionID))) {
          yield* jobs.completeBackground(background.notificationID)
          return
        }

        const notify = Effect.fnUntraced(function* (result: Pick<Job.Background, "status" | "output" | "error">) {
          yield* SubagentCompletion.deliver(sessions, jobs, {
            ...result,
            recovery,
            notificationID: background.notificationID,
            resume: suspended.has(recovery.parentSessionID) ? false : undefined,
          }).pipe(Effect.orDie)
        })

        if (background.status !== "running") {
          yield* notify(background)
          return
        }
        if (yield* execution.isActive(recovery.childSessionID)) return
        // A child whose folder is no longer trusted is not resumed, and nothing failed: its job stays pending and its
        // claim stays (the sweep spares a recoverable child's), so a later start resumes it once the folder is trusted,
        // and its parent hears about it then (trust-first, class 7 and 12).
        if (!(yield* SessionExecution.permitted(child).pipe(instances.provide(child)))) return
        if (!(yield* prepareResume(recovery.childSessionID))) {
          yield* notify({ status: "error", error: RESUME_EXHAUSTED.message })
          return
        }

        yield* jobs.start({
          id: background.id,
          type: "subagent",
          title: recovery.description,
          notificationID: background.notificationID,
          recovery,
          run: execution.resume(recovery.childSessionID, { recover: true }).pipe(
            Effect.andThen(store.context(recovery.childSessionID)),
            Effect.map((messages) => {
              const assistant = messages.findLast(
                (message) =>
                  message.type === "assistant" && message.time.completed !== undefined && message.error === undefined,
              )
              return SubagentCompletion.text(assistant)
            }),
            SubagentJob.endsShells(sessions, recovery.childSessionID),
          ),
        })
        yield* jobs.background(background.id)
        yield* jobs.wait({ id: background.id }).pipe(
          Effect.flatMap((result) => (result.info ? notify(result.info) : Effect.void)),
          Effect.forkIn(scope),
        )
      })

      // `taken` collects the Sessions whose recovered drain it forks.
      const sweep = (taken: Set<SessionSchema.ID>) =>
        Effect.gen(function* () {
          const active = yield* execution.active
          const pending = yield* jobs.pendingBackground
          const children = pending.flatMap((background) =>
            background.status === "running" && background.recovery.kind === "subagent"
              ? [background.recovery.childSessionID]
              : [],
          )
          // Early notices wait for recovery's accounting, including Sessions that exhaust their budget.
          const suspended = new Set(
            [...(yield* store.listSuspended()), ...children].filter((sessionID) => !active.has(sessionID)),
          )
          yield* store.releaseChildClaims(children)
          yield* Effect.forEach(
            // Admit shell outcomes before a recovered child can start its first model request.
            pending.toSorted((a, b) => Number(a.recovery.kind === "subagent") - Number(b.recovery.kind === "subagent")),
            Effect.fnUntraced(function* (background) {
              if ((yield* jobs.get(background.id))?.status === "running") return
              const recovery = background.recovery
              yield* recovery.kind === "shell"
                ? recoverShell(background, recovery)
                : recoverSubagent(background, recovery, suspended)
            }),
            { discard: true },
          )

          // Background completion can wake a parent, so inspect local ownership only after recovery.
          const resumed = yield* execution.active
          yield* Effect.forEach(
            (yield* store.listSuspended()).filter((sessionID) => !resumed.has(sessionID)),
            (sessionID) =>
              Effect.sync(() => taken.add(sessionID)).pipe(
                Effect.andThen(recover(sessionID).pipe(Effect.forkIn(scope))),
                Effect.when(prepareResume(sessionID)),
              ),
            { concurrency: "unbounded", discard: true },
          )
          // Async observers consult this set at delivery; later completions wake parents normally.
          suspended.clear()
        })

      return Service.of({
        revertRuns,
        revertOwnRuns: PermissionMode.revertAll(undo, (owner) => owner === boot),
        resumeSuspendedSessions: Effect.gen(function* () {
          // Before any execution resumes, a subagent's included, so that none runs in a mode its run left behind. A
          // server that awaited it before serving finds it done.
          yield* revertRuns
          const held = yield* hold
          // A held Session whose recovered drain is forked is taken by that drain. Every other one is released once the
          // sweep ends, however it ends, and the wake it kept rings then.
          const taken = new Set<SessionSchema.ID>()
          yield* sweep(taken).pipe(
            Effect.ensuring(
              Effect.suspend(() =>
                Effect.forEach(
                  held.filter((sessionID) => !taken.has(sessionID)),
                  execution.release,
                  { discard: true },
                ),
              ),
            ),
          )
        }),
      })
    }),
  )

export const node = makeGlobalNode({
  service: Service,
  layer: layer(),
  deps: [
    SessionStore.node,
    SessionExecution.node,
    Bus.node,
    Database.node,
    ManagedPolicy.node,
    PermissionMode.probeNode,
    PermissionMode.bootNode,
    LocationServiceMap.node,
    Job.node,
    Session.node,
    Instance.node,
  ],
})
