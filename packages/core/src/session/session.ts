export * as Session from "./session.js"

import { Cause, Clock, DateTime, Effect, Exit, Fiber, Scope } from "effect"
import type { Agent } from "@orbit/schema/agent"
import type { Model } from "@orbit/schema/model"
import { Permission } from "@orbit/schema/permission"
import { Event } from "@orbit/schema/event"
import { FSUtil } from "@orbit/util/fs-util"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { Instance } from "../instance/service.js"
import { ShellResult } from "../shell/result.js"
import type { Skill } from "../skill.js"
import {
  BusyError,
  CompactionConflictError,
  InboxConflictError,
  MessageNotFoundError,
  NotFoundError,
  PromptConflictError,
  PromptInterruptedError,
  SyntheticConflictError,
} from "./error.js"
import { SessionEvent } from "./event.js"
import { SessionExecution } from "./execution.js"
import { SessionInbox } from "./inbox.js"
import { SessionMessage } from "./message.js"
import { ModelText } from "./model-text.js"
import { SessionPrompt } from "./prompt.js"
import { SessionRevert } from "./revert.js"
import { SessionShell } from "./shell.js"
import { SessionSkill } from "./skill.js"
import { SessionSchema } from "./schema.js"
import { SessionStore } from "./store.js"
import { StoredTitle } from "./stored-title.js"

type PromptRequest = SessionPrompt.Input & {
  id?: SessionMessage.ID
  resume?: boolean
}

// Set by a Session interrupt before it interrupts the admission it marks.
type Stop = { interrupted: boolean }

/**
 * How long the server keeps a prompt admission's refusal or interruption, in milliseconds, for a request that names the
 * same item again. Five minutes is far past the VS Code chat's 10 s prompt wait, after which it sends the item again.
 */
export const promptOutcomeMillis = 5 * 60_000
/** How many of those outcomes the server keeps for one Session; past it the oldest is dropped. */
export const promptOutcomesPerSession = 1_000

/**
 * Build once in the host Scope: `const sessions = yield* Session.make()`.
 * Use `sessions.forSession(id)` for handles that share host services and reload current state.
 */
export const make = Effect.fn("Session.make")(function* () {
  const bus = yield* Bus.Service
  const database = yield* Database.Service
  const store = yield* SessionStore.Service
  const instances = yield* Instance.Service
  const execution = yield* SessionExecution.Service
  const admission = yield* SessionInbox.Service
  const fs = yield* FSUtil.Service
  const scope = yield* Scope.Scope

  const get = Effect.fn("Session.get")(function* (sessionID: SessionSchema.ID) {
    const session = yield* store.get(sessionID)
    if (!session) return yield* new NotFoundError({ sessionID })
    return session
  })
  const message = Effect.fn("Session.message")(function* (sessionID: SessionSchema.ID, messageID: SessionMessage.ID) {
    const stored = yield* store.message(messageID)
    return stored?.sessionID === sessionID ? stored.message : undefined
  })
  const view = Effect.fn("Session.view")(function* (sessionID: SessionSchema.ID, input: { idle: number }) {
    const session = yield* get(sessionID)
    if (
      session.time.idle === undefined ||
      input.idle > DateTime.toEpochMillis(session.time.idle) ||
      (session.time.viewed !== undefined && DateTime.toEpochMillis(session.time.viewed) >= input.idle)
    )
      return
    yield* bus.publish(SessionEvent.Viewed, { sessionID, idle: input.idle })
  })
  const rename = Effect.fn("Session.rename")(function* (sessionID: SessionSchema.ID, input: { title: string }) {
    yield* get(sessionID)
    yield* bus.publish(SessionEvent.Renamed, { sessionID, title: StoredTitle.of(input.title) })
  })
  const setMetadata = Effect.fn("Session.setMetadata")(function* (
    sessionID: SessionSchema.ID,
    input: { metadata: SessionSchema.Metadata },
  ) {
    yield* get(sessionID)
    yield* bus.publish(SessionEvent.MetadataUpdated, { sessionID, metadata: input.metadata })
  })
  const setPermissions = Effect.fn("Session.setPermissions")(function* (
    sessionID: SessionSchema.ID,
    input: { permissions: Permission.Ruleset },
  ) {
    yield* get(sessionID)
    yield* bus.publish(SessionEvent.Permissions, { sessionID, permissions: Permission.written(input.permissions) })
  })
  const switchAgent = Effect.fn("Session.switchAgent")(function* (
    sessionID: SessionSchema.ID,
    input: { agent: Agent.ID },
  ) {
    const session = yield* get(sessionID)
    yield* bus.publish(SessionEvent.AgentSelected, { sessionID, agent: input.agent, previous: session.agent })
  })
  const switchModel = Effect.fn("Session.switchModel")(function* (
    sessionID: SessionSchema.ID,
    input: { model: Model.Ref },
  ) {
    const session = yield* get(sessionID)
    if (
      session.model?.providerID === input.model.providerID &&
      session.model.id === input.model.id &&
      (session.model.variant ?? "default") === (input.model.variant ?? "default")
    )
      return
    yield* bus.publish(SessionEvent.ModelSelected, { sessionID, model: input.model, previous: session.model })
  })
  const mutatePending = (
    sessionID: SessionSchema.ID,
    inboxID: SessionMessage.ID,
    mutation: (input: {
      readonly id: SessionMessage.ID
      readonly sessionID: SessionSchema.ID
    }) => Effect.Effect<void, SessionInbox.LifecycleConflict>,
  ) =>
    mutation({ sessionID, id: inboxID }).pipe(
      Effect.catchTag("SessionInbox.LifecycleConflict", () =>
        Effect.gen(function* () {
          yield* get(sessionID)
          return yield* new InboxConflictError({ sessionID, inboxID })
        }),
      ),
    )

  const inbox = Effect.fn("Session.inbox")(function* (sessionID: SessionSchema.ID) {
    yield* get(sessionID)
    return yield* admission.list(sessionID)
  })
  const cancelInbox = Effect.fn("Session.cancelInbox")(
    (sessionID: SessionSchema.ID, inboxID: SessionMessage.ID) => mutatePending(sessionID, inboxID, admission.cancel),
    Effect.uninterruptible,
  )
  const steerInbox = Effect.fn("Session.steerInbox")(function* (
    sessionID: SessionSchema.ID,
    inboxID: SessionMessage.ID,
  ) {
    yield* mutatePending(sessionID, inboxID, admission.steer)
    yield* execution.wake(sessionID)
  }, Effect.uninterruptible)
  const queueInbox = Effect.fn("Session.queueInbox")(
    (sessionID: SessionSchema.ID, inboxID: SessionMessage.ID) => mutatePending(sessionID, inboxID, admission.queue),
    Effect.uninterruptible,
  )
  // Prompt admissions still running, by item ID. Once a request that names its item reaches the server, the admission is
  // the server's: a client that gives up on the answer, or a request that drops, never cancels it, and the same ID sent
  // again waits for the one in flight, so its hooks run once per item. Interrupting the Session and closing the host
  // Scope still end it. `stop` says that a Session interrupt, not the host Scope or the caller's own interruption, is what
  // ends it.
  const admitting = new Map<
    SessionMessage.ID,
    {
      readonly sessionID: SessionSchema.ID
      readonly stop: Stop
      readonly fiber: Fiber.Fiber<
        Effect.Success<ReturnType<typeof admitPrompt>>,
        Effect.Error<ReturnType<typeof admitPrompt>>
      >
    }
  >()
  // How each admission that was refused or interrupted ended, by Session and item ID, oldest first. An admitted item is
  // durable and found by `admission.reconcile`; these are not, so a request that names the item after its admission
  // ended, with no request connected to see the end, gets that end instead of preparing it again and running its hooks
  // a second time. Kept `promptOutcomeMillis`, at most `promptOutcomesPerSession` for a Session, and only in memory.
  const ended = new Map<
    SessionSchema.ID,
    Map<
      SessionMessage.ID,
      {
        readonly exit: Exit.Failure<
          Effect.Success<ReturnType<typeof admitPrompt>>,
          Effect.Error<ReturnType<typeof admitPrompt>>
        >
        readonly at: number
      }
    >
  >()
  // Drops every Session's outcomes that have expired by `now`, oldest first, so `ended` holds only what a request may
  // still ask for. Every request runs it before it reads `ended`, and a request starts every admission that writes it.
  const expire = (now: number) =>
    ended.forEach((items, sessionID) => {
      for (const [messageID, item] of items) {
        if (now - item.at < promptOutcomeMillis) break
        items.delete(messageID)
      }
      if (items.size === 0) ended.delete(sessionID)
    })
  const admitPrompt = (session: SessionSchema.Info, messageID: SessionMessage.ID, input: PromptRequest, stop: Stop) =>
    Effect.gen(function* () {
      const admitted = yield* Effect.gen(function* () {
        const existing = yield* admission.reconcile({
          id: messageID,
          sessionID: session.id,
          type: "user",
          delivery: input.delivery ?? "steer",
        })
        if (existing) return existing
        // Only preparation can be interrupted: the admission runs uninterruptible, so a write that began finishes. One a
        // Session interrupt ended is a typed end that every client can show and that is kept for the ID (class 13); any
        // other interruption stays one.
        const prepared = yield* Effect.interruptible(
          SessionPrompt.prepare({ session, messageID, input }).pipe(
            Effect.provideService(Instance.Service, instances),
            Effect.provideService(FSUtil.Service, fs),
          ),
        ).pipe(Effect.exit)
        if (Exit.isFailure(prepared) && stop.interrupted && Cause.hasInterruptsOnly(prepared.cause))
          return yield* new PromptInterruptedError({ sessionID: session.id, messageID })
        const item = yield* prepared
        // Commit a staged revert only after preparation succeeds, before admitting new work.
        if (session.revert) yield* SessionRevert.commit(bus, session)
        return yield* admission.admit({
          id: messageID,
          sessionID: session.id,
          item,
        })
      }).pipe(
        Effect.catchTag(
          "SessionInbox.LifecycleConflict",
          () => new PromptConflictError({ sessionID: session.id, messageID }),
        ),
      )
      if (input.resume !== false) yield* execution.wake(session.id)
      return admitted
    })
  const prompt = Effect.fn("Session.prompt")(function* (sessionID: SessionSchema.ID, input: PromptRequest) {
    const session = yield* get(sessionID)
    const messageID = input.id ?? SessionMessage.ID.create()
    const now = yield* Clock.currentTimeMillis
    const running = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const found = admitting.get(messageID)
        if (found) return found
        expire(now)
        const outcome = ended.get(sessionID)?.get(messageID)
        if (outcome) return { sessionID, exit: outcome.exit }
        const stop = { interrupted: false }
        const fiber = yield* admitPrompt(session, messageID, input, stop).pipe(
          // The end is kept in the same step that leaves `admitting`, so a request that names the item finds one or the
          // other.
          Effect.onExit((exit) =>
            Clock.currentTimeMillis.pipe(
              Effect.map((at) => {
                admitting.delete(messageID)
                if (Exit.isSuccess(exit)) return
                const items = ended.get(sessionID) ?? new Map()
                items.set(messageID, { exit, at })
                if (items.size > promptOutcomesPerSession) items.delete(items.keys().next().value)
                ended.set(sessionID, items)
              }),
            ),
          ),
          Effect.forkIn(scope, { uninterruptible: true }),
        )
        const started = { sessionID, stop, fiber }
        // The runtime may yield between the fork and this line, and the fiber may run and end meanwhile; its `onExit`
        // has then run already, so an ended fiber is not kept, and its end is in `ended`.
        if (fiber.pollUnsafe() === undefined) admitting.set(messageID, started)
        return started
      }),
    )
    // The same ID in flight for another Session is a conflict, as it is once admitted.
    if (running.sessionID !== sessionID) return yield* new PromptConflictError({ sessionID, messageID })
    // A refusal or interruption kept from an admission that ended is this request's answer.
    if ("exit" in running) return yield* running.exit
    // A caller that names no item cannot ask for it again, so its admission stays its own: interrupting the caller ends
    // the preparation, as it always did (a subagent's prompt when its parent stops).
    if (input.id === undefined)
      return yield* Fiber.join(running.fiber).pipe(Effect.onInterrupt(() => Fiber.interrupt(running.fiber)))
    return yield* Fiber.join(running.fiber)
  })
  const shell = Effect.fn("Session.shell")(function* (
    sessionID: SessionSchema.ID,
    input: { id?: SessionMessage.ID; command: string },
  ) {
    const session = yield* get(sessionID)
    // A person's command is new work, so it settles a staged revert as a prompt does;
    // otherwise its message and output land after the boundary and the next prompt drops them.
    if (session.revert) yield* SessionRevert.commit(bus, session)
    const notice = (message: { text: ModelText.Text; description?: string; metadata: Record<string, unknown> }) =>
      synthetic(sessionID, { ...message, resume: false })
    // The server owns completion recording even if the submitting client disconnects.
    const running = yield* Effect.gen(function* () {
      const started = yield* SessionShell.start({ session, command: input.command }).pipe(
        Effect.provideService(Instance.Service, instances),
        Effect.tapError((error) =>
          notice({
            text: ModelText.orbit`User shell command failed to start:\n${ModelText.block("command", input.command)}\n\n${ModelText.block("tool_result", error.message)}`,
            description: input.command,
            metadata: { source: "shell", state: "error" },
          }),
        ),
        Effect.orDie,
      )
      yield* bus.publish(
        SessionEvent.Shell.Started,
        {
          sessionID,
          shell: started.info,
        },
        { id: input.id ? Event.ID.make(input.id.replace(/^msg_/, "evt_")) : undefined },
      )
      const terminal = yield* started.result
      const preview = yield* started.output
      yield* bus.publish(SessionEvent.Shell.Ended, {
        sessionID,
        shell: terminal.info,
        output: preview,
      })
      yield* notice(ShellResult.userNotification(terminal)).pipe(
        Effect.catchTag("Session.NotFoundError", () => Effect.void),
        Effect.orDie,
      )
    }).pipe(Effect.forkIn(scope, { startImmediately: true }))
    yield* Fiber.join(running)
  })
  const skill = Effect.fn("Session.skill")(function* (
    sessionID: SessionSchema.ID,
    input: { messageID?: SessionMessage.ID; skill: Skill.ID; resume?: boolean },
  ) {
    const session = yield* get(sessionID)
    const skill = yield* SessionSkill.get({ session, skill: input.skill }).pipe(
      Effect.provideService(Instance.Service, instances),
    )
    // An activated skill is new work too: commit a staged revert once the skill is known, as a prompt does.
    if (session.revert) yield* SessionRevert.commit(bus, session)
    yield* bus.publish(
      SessionEvent.Skill.Activated,
      {
        sessionID,
        id: skill.id,
        name: skill.name,
        text: skill.content,
      },
      { id: input.messageID ? Event.ID.make(input.messageID.replace(/^msg_/, "evt_")) : undefined },
    )
    if (input.resume !== false)
      yield* execution
        .resume(sessionID)
        .pipe(Effect.ignore, Effect.forkIn(scope, { startImmediately: true }), Effect.asVoid)
  })
  const compact = Effect.fn("Session.compact")(function* (
    sessionID: SessionSchema.ID,
    input: { id?: SessionMessage.ID; delivery?: SessionInbox.Delivery; instructions?: string },
  ) {
    const session = yield* get(sessionID)
    if (session.revert) yield* SessionRevert.commit(bus, session)
    const inputID = input.id ?? SessionMessage.ID.create()
    const admitted = yield* admission
      .admitCompaction({
        id: inputID,
        sessionID,
        delivery: input.delivery ?? "steer",
        instructions: input.instructions?.trim() || undefined,
      })
      .pipe(
        Effect.catchTag("SessionInbox.LifecycleConflict", () => new CompactionConflictError({ sessionID, inputID })),
      )
    yield* execution.wake(sessionID)
    return admitted
  })
  const wait = Effect.fn("Session.wait")(function* (sessionID: SessionSchema.ID) {
    yield* get(sessionID)
    yield* execution.awaitIdle(sessionID)
  })
  const resume = Effect.fn("Session.resume")(function* (sessionID: SessionSchema.ID) {
    yield* get(sessionID)
    yield* execution.resume(sessionID)
  })
  const synthetic = Effect.fn("Session.synthetic")(
    (
      sessionID: SessionSchema.ID,
      input: {
        id?: SessionMessage.ID
        text: string
        description?: string
        metadata?: Record<string, unknown>
        delivery?: SessionInbox.Delivery
        resume?: boolean
      },
    ) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          yield* get(sessionID)
          const inputID = input.id ?? SessionMessage.ID.create()
          const admittedInput = {
            type: "synthetic",
            payload: SessionInbox.SyntheticPayload.make({
              text: input.text,
              description: input.description,
              metadata: input.metadata,
            }),
            delivery: SessionInbox.Delivery.make(input.delivery ?? "steer"),
          } satisfies SessionInbox.Item
          const admitted = yield* admission
            .admit({
              id: inputID,
              sessionID,
              item: admittedInput,
            })
            .pipe(
              Effect.catchTag(
                "SessionInbox.LifecycleConflict",
                () => new SyntheticConflictError({ sessionID, inputID }),
              ),
            )
          if (input.resume !== false && !(yield* get(sessionID)).revert) yield* execution.wake(sessionID)
          return admitted
        }),
      ),
  )
  const interrupt = Effect.fn("Session.interrupt")(
    (sessionID: SessionSchema.ID, options?: { readonly resume?: boolean }) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          // A prompt still being admitted is this Session's work too: interrupting ends its preparation, so it admits
          // nothing, and its admission ends with `PromptInterruptedError`. One that already began writing finishes, and
          // the execution it woke is interrupted below.
          const stopped = [...admitting.values()].filter((running) => running.sessionID === sessionID)
          stopped.forEach((running) => (running.stop.interrupted = true))
          yield* Fiber.interruptAll(stopped.map((running) => running.fiber))
          return yield* execution.interrupt(sessionID, options)
        }),
      ),
  )
  const stage = Effect.fn("Session.revert.stage")(function* (
    sessionID: SessionSchema.ID,
    input: { messageID: SessionMessage.ID; files?: boolean },
  ) {
    const session = yield* get(sessionID)
    if (yield* execution.isActive(sessionID)) return yield* new BusyError({ sessionID })
    return yield* SessionRevert.stage({ session, messageID: input.messageID, files: input.files }).pipe(
      Effect.provideService(Instance.Service, instances),
      Effect.provideService(Database.Service, database),
      Effect.provideService(Bus.Service, bus),
    )
  })
  const clear = Effect.fn("Session.revert.clear")(function* (sessionID: SessionSchema.ID) {
    const session = yield* get(sessionID)
    if (yield* execution.isActive(sessionID)) return yield* new BusyError({ sessionID })
    yield* SessionRevert.clear(session).pipe(
      Effect.provideService(Instance.Service, instances),
      Effect.provideService(Bus.Service, bus),
    )
    return yield* execution.wake(sessionID)
  })
  const commit = Effect.fn("Session.revert.commit")(function* (sessionID: SessionSchema.ID) {
    const session = yield* get(sessionID)
    if (yield* execution.isActive(sessionID)) return yield* new BusyError({ sessionID })
    return yield* SessionRevert.commit(bus, session)
  })
  const files = Effect.fn("Session.revert.files")(function* (
    sessionID: SessionSchema.ID,
    input: { messageID: SessionMessage.ID; dryRun?: boolean },
  ) {
    const session = yield* get(sessionID)
    // A rewind writes files that a running step may be writing too, so the session must be idle.
    if (yield* execution.isActive(sessionID)) return yield* new BusyError({ sessionID })
    return yield* SessionRevert.files({ session, messageID: input.messageID, dryRun: input.dryRun }).pipe(
      Effect.provideService(Instance.Service, instances),
      Effect.provideService(Database.Service, database),
    )
  })
  const revert = { stage, clear, commit, files }
  const operations = {
    get,
    message,
    view,
    rename,
    setMetadata,
    setPermissions,
    switchAgent,
    switchModel,
    inbox,
    prompt,
    synthetic,
    shell,
    skill,
    compact,
    wait,
    resume,
    interrupt,
    cancelInbox,
    steerInbox,
    queueInbox,
    revert,
  }

  const forSession = (sessionID: SessionSchema.ID) => {
    const get = operations.get.bind(undefined, sessionID)
    const message = operations.message.bind(undefined, sessionID)
    const view = operations.view.bind(undefined, sessionID)
    const rename = operations.rename.bind(undefined, sessionID)
    const setMetadata = operations.setMetadata.bind(undefined, sessionID)
    const setPermissions = operations.setPermissions.bind(undefined, sessionID)
    const switchAgent = operations.switchAgent.bind(undefined, sessionID)
    const switchModel = operations.switchModel.bind(undefined, sessionID)
    const inbox = operations.inbox.bind(undefined, sessionID)
    const prompt = operations.prompt.bind(undefined, sessionID)
    const synthetic = operations.synthetic.bind(undefined, sessionID)
    const shell = operations.shell.bind(undefined, sessionID)
    const skill = operations.skill.bind(undefined, sessionID)
    const compact = operations.compact.bind(undefined, sessionID)
    const wait = operations.wait.bind(undefined, sessionID)
    const resume = operations.resume.bind(undefined, sessionID)
    const interrupt = operations.interrupt.bind(undefined, sessionID)
    const cancelInbox = operations.cancelInbox.bind(undefined, sessionID)
    const steerInbox = operations.steerInbox.bind(undefined, sessionID)
    const queueInbox = operations.queueInbox.bind(undefined, sessionID)
    const stage = operations.revert.stage.bind(undefined, sessionID)
    const clear = operations.revert.clear.bind(undefined, sessionID)
    const commit = operations.revert.commit.bind(undefined, sessionID)
    const files = operations.revert.files.bind(undefined, sessionID)
    const revert = { stage, clear, commit, files }

    return {
      id: sessionID,
      get,
      message,
      view,
      rename,
      setMetadata,
      setPermissions,
      switchAgent,
      switchModel,
      inbox,
      prompt,
      synthetic,
      shell,
      skill,
      compact,
      wait,
      resume,
      interrupt,
      cancelInbox,
      steerInbox,
      queueInbox,
      revert,
    }
  }
  return { forSession }
})

export type Handle = ReturnType<Effect.Success<ReturnType<typeof make>>["forSession"]>

// Mirrors the shell tool's in-memory preview safety limit.
