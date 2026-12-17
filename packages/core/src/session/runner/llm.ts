export * as SessionRunnerLLM from "./llm.js"

import { Message } from "@orbit/ai"
import { Model } from "@orbit/schema/model"
import { TokenUsage } from "@orbit/schema/token-usage"
import { DEFAULT_OUTPUT_ATTEMPTS } from "@orbit/schema/session-turn"
import { plain } from "@orbit/util/plain"
import { and, desc, eq, gt, gte, inArray, lt, lte, or, sql } from "drizzle-orm"
import { Cause, Effect, Exit, FiberMap, Layer } from "effect"
import { Database } from "../../database/database.js"
import { Bus } from "../../bus.js"
import { Config } from "../../config.js"
import { LocationLifecycle } from "../../location-lifecycle.js"
import { InstructionState } from "../instruction-state.js"
import { SessionCall } from "../call.js"
import { SessionCompaction } from "../compaction.js"
import { SessionContext } from "../context.js"
import { SessionContextWindow } from "../context-window.js"
import { SessionEvent } from "../event.js"
import { ModelEvents } from "../model-events.js"
import { SessionInbox } from "../inbox.js"
import { SessionHistory } from "../history.js"
import { SessionProviderContext } from "../provider-context.js"
import { SessionReminders } from "../reminders.js"
import { SessionModelRequest } from "../model-request.js"
import { SessionModelTransport } from "../model-transport.js"
import { SessionOutput } from "../output.js"
import { SessionMessage } from "../message.js"
import { SessionSchema } from "../schema.js"
import { SessionScratchpad } from "../scratchpad.js"
import { SessionStore } from "../store.js"
import { SessionMessageTable, SessionTable } from "../sql.js"
import { SessionTitle } from "../title.js"
import { SessionTurn } from "../turn.js"
import { SessionTurnEnd } from "../turn-end.js"
import { SessionUsage } from "../usage.js"
import { toSessionError } from "../to-session-error.js"
import { DrainResult, Service, type Interface } from "./index.js"
import { Snapshot } from "../../snapshot.js"
import { makeLocationNode } from "@orbit/util/effect/app-node"
import { llmClient } from "../../effect/app-node-platform.js"
import { StepFailedError } from "../error.js"
import type { SessionRunnerModel } from "./model.js"
import { SessionRunnerRetry } from "./retry.js"
import { SessionStep } from "./step.js"
import { SessionMessageBudget } from "./message-budget.js"
import { SessionMicrocompaction } from "../microcompaction.js"
import { ToolOutput } from "../../tool-output.js"
import { FileLedger } from "../../file-ledger.js"
import { Plugin } from "../../plugin.js"
import { ToolNames } from "../../tool/names.js"
import { ModelText } from "../model-text.js"
import { MAX_STEPS_PROMPT } from "./max-steps.js"
import { toLLMMessages } from "./to-llm-message.js"

const CONTINUE_AFTER_SERVER_RESTART = ModelText.orbit`The server restarted while you were working. Continue from where you left off without repeating completed work.`

const CONTINUE_AFTER_INCOMPLETE_STREAM = ModelText.orbit`The previous response was interrupted. Continue from where you left off without repeating completed content.`

const RESUME_AFTER_OUTPUT_LIMIT = ModelText.orbit`Your last response stopped because it reached the output limit. Resume exactly where it stopped, without repeating what you already wrote. If you were writing a tool call, issue it again in full.`
const MAX_OUTPUT_RECOVERIES = 3
// Never sent to the model: the notice and the attempt it replaces are left out of every request.
const ESCALATE_OUTPUT_LIMIT = ModelText.orbit`The previous response reached the output cap, so the request is repeated with a larger one.`

/**
 * The resume and escalation notices since the last response that ended normally (a user message, an idle marker or a
 * response that finished with `stop` or `tool-calls`). A failed or interrupted response does not end the stretch, so
 * one logical step cannot resume or escalate without bound. Read from the durable rows rather than the runner's
 * history, which starts at the latest compaction: a compaction between resumes would otherwise reset both counts.
 * `before` reads the counts as they stood when the row at that sequence ended.
 */
const outputRecovery = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
  before?: number,
) {
  const notice = sql`json_extract(${SessionMessageTable.data}, '$.metadata.notice')`
  const visible = before === undefined ? undefined : lt(SessionMessageTable.seq, before)
  const normalEnd = db
    .select({ seq: sql<number>`coalesce(max(${SessionMessageTable.seq}), -1)` })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        visible,
        or(
          inArray(SessionMessageTable.type, ["user", "idle"]),
          and(
            eq(SessionMessageTable.type, "assistant"),
            sql`json_extract(${SessionMessageTable.data}, '$.finish') in ('stop', 'tool-calls')`,
          ),
        ),
      ),
    )
  const row = yield* db
    .select({
      streak: sql<number>`coalesce(sum(${notice} = 'output-limit'), 0)`,
      escalations: sql<number>`coalesce(sum(${notice} = 'output-escalation'), 0)`,
    })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "synthetic"),
        gt(SessionMessageTable.seq, sql`(${normalEnd})`),
        visible,
        // Only the runner's own notices count; a client's synthetic message carries a delivery.
        sql`json_extract(${SessionMessageTable.data}, '$.delivery') IS NULL`,
      ),
    )
    .get()
    .pipe(Effect.orDie)
  // The maximum lasts until a response ends normally.
  return { streak: row?.streak ?? 0, escalated: (row?.escalations ?? 0) > 0 }
})

/** Consecutive overloads on one model before the step moves to the turn's fallback model. */
const FALLBACK_AFTER_OVERLOADS = 3

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const config = yield* Config.Service
    const lifecycle = yield* LocationLifecycle.Service
    const store = yield* SessionStore.Service
    const context = yield* SessionContext.Service
    const modelTransport = yield* SessionModelTransport.Service
    const db = (yield* Database.Service).db
    const compaction = yield* SessionCompaction.Service
    const plugins = yield* Plugin.Service
    const scratchpad = yield* SessionScratchpad.Service
    const title = yield* SessionTitle.Service
    const turnEnd = yield* SessionTurnEnd.Service
    const reminders = yield* SessionReminders.Service
    const toolOutput = yield* ToolOutput.Service
    const outputCheck = yield* SessionOutput.Service
    // Every context check measures what the request carries: a result the message budget replaced counts as its wrapper.
    const estimate = (loaded: SessionContext.Loaded) =>
      SessionCompaction.estimateContext(loaded, reminders.minimal, toolOutput.root)
    const steps = yield* SessionStep.make
    // Title generation starts once promoted input passes the first limit check, and must not delay model execution.
    const titles = yield* FiberMap.make<SessionSchema.ID, void, never>()

    const drain = Effect.fn("SessionRunner.drain")(function* (input: Parameters<Interface["drain"]>[0]) {
      const sessionID = input.sessionID
      let force = input.force
      let continuing = input.continuation !== undefined
      let step = input.continuation?.step ?? 1
      let entering = true
      // The model a manual compaction delivered now runs on. One that joins the turn runs on the model the turn is on,
      // its fallback included: one at a boundary of a turn that goes on, and a steered one delivered after the turn's
      // last response, before the idle marker, where a steer behind it joins that turn too. A queued one delivered after
      // the turn's last response begins the next turn, so it runs on the Session's model, as that turn will; after an
      // idle marker the turn holds no fallback. It is resolved before the Started event, which records it, so a restart
      // that cuts the compaction off prices it at this model whatever the turn or the Session names by then.
      const compactionModel = (item: { readonly delivery: "steer" | "queue" }) =>
        Effect.gen(function* () {
          const session = yield* store.get(sessionID)
          if (!session) return yield* Effect.die(new Error(`Session not found: ${sessionID}`))
          return yield* onTurnModel(
            session,
            continuing || item.delivery === "steer" ? yield* SessionTurn.current(db, sessionID) : undefined,
            context.resolveModel,
          )
        })
      // Failed automatic compactions in the running turn. In memory only: a restart tries again, which fails safe.
      const breaker = { failures: 0 }
      const promotable = input.promotable ?? "input"
      if (!force && !continuing) {
        const pending = yield* SessionInbox.nextPromotable(db, sessionID, "input")
        if (!pending) return DrainResult.Complete()
        const control = pending.type === "compaction" || pending.type === "move"
        if (promotable === "steer" && pending.delivery === "queue" && !control) return DrainResult.Complete()
      }
      yield* plugins.awaitActivation
      yield* settleStaleCompactions(sessionID)
      yield* settleStaleToolCalls(sessionID)
      yield* SessionCall.settle(db, bus, sessionID)
      const cut = yield* settleStaleSteps(sessionID, true)
      const below = yield* settleStaleDescendants(sessionID)
      // Every row a restart settles, at every depth, records its estimate before any limit check reads the turn's
      // spend, as a live drain's subagents record theirs before its step ends. A subagent's limit only withholds its
      // notice; the limit the Session's own cut-off reached ends the turn before any step, as its drain would end it.
      for (const child of below)
        yield* resumeCutOffs(child.id, child.cut).pipe(isolated(sessionID, child.id, "could not resume a subagent"))
      const limit = yield* resumeCutOffs(sessionID, cut)
      if (limit) return yield* new StepFailedError({ error: limit })
      // Once, before the first step, so the folder that the baseline names is there when the model first writes to it.
      const session = yield* store.get(sessionID)
      if (session) yield* scratchpad.ensure(session)
      // Startup recovery enters where the stopped drain stood, at a step boundary: a turn that goes on continues (its
      // boundary takes steers and steered controls, and queued input waits for the turn to end), and a finished turn
      // or one not started reaches the idle boundary, so nothing pending sends nothing. It carries no continuation, so
      // the agent's step allowance starts again at one, as a new prompt's would; the turn's limits keep counting from
      // its prompt.
      if (input.recover) {
        continuing = yield* recoveredEntry(sessionID)
        force = false
        entering = false
      }

      const advanceToStep = Effect.fn("SessionRunner.advanceToStep")(() =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            while (true) {
              if (lifecycle.isClosed()) {
                yield* restore(modelTransport.close(sessionID))
                return DrainResult.Reloaded({ force, continuation: continuing ? { step } : undefined })
              }
              // Location entry and idle boundaries allow queued controls, not necessarily queued prompts.
              const takes = entering || !continuing ? "input" : "steer"
              const next = yield* SessionInbox.serialized(
                sessionID,
                Effect.gen(function* () {
                  const item = yield* SessionInbox.nextPromotable(db, sessionID, takes)
                  if (item?.type !== "move") return item
                  // A compaction or move is a person's request, so it settles a staged revert before it is delivered.
                  yield* SessionInbox.settleRevert(db, bus, sessionID)
                  yield* restore(
                    Effect.gen(function* () {
                      yield* modelTransport.close(sessionID)
                      yield* bus.publishAll([
                        [SessionEvent.InboxDelivered, { sessionID, inboxID: item.id }],
                        [SessionEvent.Moved, { sessionID, ...item.payload }],
                      ])
                    }),
                  )
                  return item
                }),
              )
              // A compaction's model is resolved before its Started event, which records it. Resolving can wait on a
              // credential refresh, a provider package install or the model catalog, so it runs interruptibly and
              // outside the inbox lock. The boundary then takes the item again: the model depends only on its delivery,
              // so a compaction that replaced it with other instructions takes that model, while a cancel or a move
              // between steer and queue meanwhile leaves the boundary to decide again. An interrupt while it resolves
              // cancels the compaction, as it would once the compaction runs.
              const pending =
                next?.type === "compaction"
                  ? yield* Effect.gen(function* () {
                      const model = yield* restore(compactionModel(next)).pipe(Effect.exit)
                      const cancelled = Exit.isFailure(model) && Cause.hasInterruptsOnly(model.cause)
                      const delivered = yield* SessionInbox.serialized(
                        sessionID,
                        Effect.gen(function* () {
                          const item = yield* SessionInbox.nextPromotable(db, sessionID, takes)
                          if (item?.type !== "compaction" || item.delivery !== next.delivery) return undefined
                          yield* SessionInbox.settleRevert(db, bus, sessionID)
                          // A model that does not resolve records none, and the compaction fails with its error as it runs.
                          yield* bus.publishAll([
                            [SessionEvent.InboxDelivered, { sessionID, inboxID: item.id }],
                            cancelled
                              ? [
                                  SessionEvent.Compaction.Failed,
                                  {
                                    sessionID,
                                    reason: "manual",
                                    inputID: item.id,
                                    error: { type: "aborted", message: "Compaction cancelled" },
                                  },
                                ]
                              : [
                                  SessionEvent.Compaction.Started,
                                  {
                                    sessionID,
                                    reason: "manual",
                                    recent: "",
                                    inputID: item.id,
                                    model: Exit.isSuccess(model) ? model.value.ref : undefined,
                                  },
                                ],
                          ])
                          return { ...item, model }
                        }),
                      )
                      if (cancelled) return yield* Effect.failCause(model.cause)
                      return delivered
                    })
                  : next
              if (next && !pending) continue
              if (!continuing && pending?.delivery !== "steer") {
                entering = true
                step = 1
                // A new turn tries automatic compaction again; input steered into a running turn does not.
                breaker.failures = 0
              }
              if (pending?.type === "move")
                return DrainResult.Moved({ continuation: continuing ? { step } : undefined })
              if (pending?.type === "compaction") {
                const compacted = yield* restore(
                  Effect.gen(function* () {
                    const selected = yield* context.select(sessionID)
                    const model = yield* pending.model
                    // Preview updates without admitting them after the already-delivered compaction marker.
                    const history = yield* SessionHistory.preview(
                      db,
                      sessionID,
                      selected.instructions,
                      SessionProviderContext.provenance(model) ?? "local",
                    )
                    return yield* compaction.compact({
                      reason: "manual",
                      inputID: pending.id,
                      instructions: pending.payload.instructions,
                      context: {
                        session: selected.session,
                        agent: selected.agent,
                        tools: selected.tools,
                        model,
                        unreasoned: context.unreasoned(selected.session, model),
                        initial: history.initial,
                        messages: history.messages,
                      },
                    })
                  }).pipe(
                    Effect.catch((error) =>
                      bus
                        .publish(SessionEvent.Compaction.Failed, {
                          sessionID,
                          reason: "manual",
                          inputID: pending.id,
                          error: toSessionError(error),
                        })
                        .pipe(Effect.as(undefined)),
                    ),
                  ),
                ).pipe(Effect.exit)
                if (Exit.isFailure(compacted)) {
                  yield* bus.publish(SessionEvent.Compaction.Failed, {
                    sessionID,
                    reason: "manual",
                    error: Cause.hasInterruptsOnly(compacted.cause)
                      ? { type: "aborted", message: "Compaction cancelled" }
                      : { type: "compaction.failed", message: Cause.pretty(compacted.cause) },
                    inputID: pending.id,
                  })
                  return yield* Effect.failCause(compacted.cause)
                }
                if (compacted.value?.status === "completed") yield* restore(reportAfterCompaction(sessionID, breaker))
                force = false
                continue
              }
              if (!force && !continuing && (!pending || (pending.delivery === "queue" && promotable === "steer")))
                return DrainResult.Complete()
              const ready = yield* restore(
                Effect.gen(function* () {
                  const selected = yield* prepareContext(sessionID)
                  const promoted = yield* SessionInbox.promote(
                    db,
                    bus,
                    sessionID,
                    entering && !continuing ? promotable : "steer",
                  )
                  // A control admitted during context preparation owns this boundary.
                  if (promoted === undefined) return undefined
                  // Only the person's new input refills the allowance. A notice steered into the turn (a finished
                  // subagent or background job, a client's synthetic message) keeps the running count, so background
                  // work cannot give an agent more steps than it was configured with. A notice that waited while the
                  // turn ended, on its own or at the limit, starts the next turn, so that turn begins at step one.
                  if (promoted.user || !continuing) step = 1
                  return {
                    _tag: "Ready" as const,
                    selection: selected,
                    context: yield* loadSelected(selected, yield* SessionTurn.current(db, sessionID)),
                    title:
                      promoted.delivered > 0 && !selected.session.parentID && SessionTitle.isUntitled(selected.session),
                  }
                }),
              )
              if (ready) return ready
            }
          }),
        ),
      )

      while (true) {
        const next = yield* advanceToStep()
        if (next._tag !== "Ready") return next
        const stopped = yield* runStep(next.context, next.selection, step, breaker, next.title)
        // A turn that stops at the agent's step allowance never reaches the turn-end checks, so it is checked here,
        // unless steered input waits: it is promoted at the next boundary and owes the answer from there.
        if (stopped === "limited" && !(yield* steerWaits(sessionID)))
          yield* requireOutput(sessionID, yield* SessionTurn.current(db, sessionID))
        continuing = stopped === "continue" || (stopped === "ended" && (yield* endTurn(sessionID)))
        step++
        force = false
        entering = false
      }
    })

    // The checks run only for a turn that ended on its own: not at a limit, and not while steered input waits, since
    // that would continue the turn itself. A queued prompt starts the next turn, so it does not skip them. A
    // continuation adds its notice and the drain takes another step, so the busy period still ends in one terminal.
    const endTurn = Effect.fn("SessionRunner.endTurn")(function* (sessionID: SessionSchema.ID) {
      if (yield* steerWaits(sessionID)) return false
      const current = yield* SessionTurn.current(db, sessionID)
      // No step can follow a spent turn limit, and a notice left behind would reach the next prompt's request. A turn
      // that still owes its structured answer fails with the limit instead of ending as if it had finished.
      const limit = yield* turnLimit(sessionID, current.options)
      if (limit) {
        yield* requireOutput(sessionID, current, limit)
        return false
      }
      const continuation = yield* turnEnd.run({ sessionID, turn: current })
      if (!continuation) {
        yield* requireOutput(sessionID, current)
        return false
      }
      yield* bus.publish(
        ...ModelEvents.synthetic({
          sessionID,
          text: continuation.text,
          description: continuation.description === undefined ? undefined : plain(continuation.description),
          metadata: { notice: SessionTurnEnd.NOTICE, check: continuation.check },
        }),
      )
      return true
    })

    // Whether input waits to be steered into the turn. A compaction or a move is a control, which the turn does not
    // continue into.
    const steerWaits = (sessionID: SessionSchema.ID) =>
      SessionInbox.list(db, sessionID).pipe(
        Effect.map((items) =>
          items.some((item) => item.delivery === "steer" && item.type !== "compaction" && item.type !== "move"),
        ),
      )

    /**
     * Fails a turn that asked for a structured answer and ends without an accepted one: with the limit that ended it, or
     * `output.missing` when it ended on its own. The failure is recorded, so every client reads the same terminal.
     */
    const requireOutput = Effect.fnUntraced(function* (
      sessionID: SessionSchema.ID,
      current: SessionTurn.Current,
      limit?: { readonly type: string; readonly message: string },
    ) {
      if (!current.options?.output) return
      if ((yield* SessionOutput.progress(db, sessionID, current.options.seq)).latest === "accepted") return
      return yield* new StepFailedError({
        error: limit ?? {
          type: "output.missing",
          message: `The turn ended without handing in an answer that follows the schema through ${SessionOutput.NAME}.`,
        },
      })
    })

    /**
     * The validator for the turn's structured answer, or undefined when it asked for none. The schema was checked at
     * admission, but a stored row may be older or edited, so it is compiled again and never run unchecked.
     */
    const outputFor = Effect.fnUntraced(function* (loaded: SessionContext.Loaded, current: SessionTurn.Current) {
      const output = current.options?.output
      if (!output) return undefined
      const failed = (type: string, message: string) => new StepFailedError({ error: { type, message } })
      if (!loaded.model.capabilities.tools)
        return yield* failed(
          "output.unsupported-model",
          "The model cannot call tools, so it cannot hand in a structured answer.",
        )
      const compiled = SessionOutput.compile(output.schema)
      if (!compiled.ok) {
        yield* Effect.logWarning("The stored output schema no longer compiles, so the turn is stopped").pipe(
          Effect.annotateLogs({ sessionID: loaded.session.id, problem: compiled.message }),
        )
        return yield* failed(
          "output.schema-invalid",
          `The turn's output schema cannot be enforced: ${compiled.message}`,
        )
      }
      // A costly schema is checked only in a Worker, so a host without one (workerd) ends the turn here, before the model
      // is asked for an answer that could never be checked.
      if (compiled.validator.isolated && !outputCheck.available()) {
        yield* Effect.logWarning("This host has no Worker for the structured output check, so the turn is stopped").pipe(
          Effect.annotateLogs({ sessionID: loaded.session.id }),
        )
        return yield* failed(SessionOutput.UNSUPPORTED_HOST, SessionOutput.UNSUPPORTED_HOST_TEXT)
      }
      const attempts = output.attempts ?? DEFAULT_OUTPUT_ATTEMPTS
      const progress = yield* SessionOutput.progress(db, loaded.session.id, current.options.seq)
      if (progress.latest === "rejected" && progress.rejected >= attempts)
        return yield* failed(
          "limit.structured-output",
          `The model did not hand in an answer that follows the schema within ${attempts} ${attempts === 1 ? "attempt" : "attempts"}.`,
        )
      return { validator: compiled.validator, schema: output.schema, accepted: progress.latest === "accepted" }
    })

    const prepareContext = Effect.fn("SessionRunner.prepareContext")(function* (sessionID: SessionSchema.ID) {
      const selected = yield* context.select(sessionID)
      // A blocked initial instruction baseline must leave admitted input pending.
      yield* InstructionState.prepare(db, bus, selected.instructions, sessionID)
      return selected
    })

    const turnLimit = Effect.fnUntraced(function* (
      sessionID: SessionSchema.ID,
      turn: SessionTurn.Current["options"],
      continuing?: SessionMessage.ID,
    ) {
      const own =
        !turn || (turn.maxSteps === undefined && turn.maxCost === undefined && turn.maxTokens === undefined)
          ? undefined
          : SessionTurn.exceeded(turn, yield* SessionTurn.usage(db, sessionID, turn, continuing))
      // A subagent carries no turn options of its own, so the turn it works for limits it too.
      return own ?? (yield* SessionTurn.ancestorLimit(db, sessionID))
    })

    /**
     * What follows a response that stopped at the output limit, once its row has ended: the drain's step runs it, and so
     * does a restart's settle of a response whose stream ended there, so the two count the response alike. The turn's
     * limit is checked first, also at the cap, since a notice left behind would reach the next prompt's request. A
     * text-only cut-off that the escalation or a resume continues is one logical step with what follows, so it is not a
     * step yet; one that holds a tool part (the step rule counts it whatever is passed, so also one whose tools ran) and
     * one at the cap are. Below the cap and before any resume, the escalation repeats the request at the model's maximum
     * when `escalate` allows it (a request already at the maximum has no escalation), and otherwise the resume notice
     * continues the reply.
     */
    const afterOutputLimit = Effect.fnUntraced(function* (
      sessionID: SessionSchema.ID,
      turn: SessionTurn.Current["options"],
      assistantMessageID: SessionMessage.ID,
      escalate: boolean,
    ) {
      const recovery = yield* outputRecovery(db, sessionID)
      const capped = recovery.streak >= MAX_OUTPUT_RECOVERIES
      const limit = yield* turnLimit(sessionID, turn, capped ? undefined : assistantMessageID)
      if (limit) return { _tag: "Limit" as const, limit }
      if (capped) return { _tag: "Capped" as const }
      if (escalate && recovery.streak === 0) {
        yield* bus.publish(
          ...ModelEvents.synthetic({
            sessionID,
            text: ESCALATE_OUTPUT_LIMIT,
            metadata: { notice: "output-escalation", replaces: assistantMessageID },
          }),
        )
        return { _tag: "Escalated" as const }
      }
      yield* bus.publish(
        ...ModelEvents.synthetic({
          sessionID,
          text: RESUME_AFTER_OUTPUT_LIMIT,
          metadata: { notice: "output-limit" },
        }),
      )
      return { _tag: "Resumed" as const }
    })

    const loadSelected = (selected: SessionContext.Selection, current: SessionTurn.Current) =>
      onTurnModel(selected.session, current, (session) => context.load({ ...selected, session }))

    // Fallback notices whose model stopped resolving, so each is logged once and not at every load of its turn.
    const lostFallbacks = new Set<SessionMessage.ID>()
    /**
     * Runs `use` on the Session as its turn sees it: the turn's fallback model, once a notice has named one, replaces the
     * Session's model. A fallback that no longer resolves (its provider or model went away after the switch) returns the
     * turn to the Session's model, as a new prompt would, so the step goes on instead of failing. The warning names the
     * Session and the notice and no model, since a model ID comes from config.
     */
    const onTurnModel = <A>(
      session: SessionSchema.Info,
      current: SessionTurn.Current | undefined,
      use: (session: SessionSchema.Info) => Effect.Effect<A, SessionRunnerModel.Error>,
    ) => {
      const fallback = current?.fallback
      if (!fallback) return use(session)
      return use({ ...session, model: fallback }).pipe(
        Effect.catch(() =>
          Effect.gen(function* () {
            const notice = current.fallbackNotice
            if (notice && !lostFallbacks.has(notice)) {
              lostFallbacks.add(notice)
              yield* Effect.logWarning("the turn's fallback model no longer resolves, so it goes on with the session's").pipe(
                Effect.annotateLogs({ sessionID: session.id, messageID: notice }),
              )
            }
            return yield* use(session)
          }),
        ),
      )
    }

    /** Owns logical Step policy; each attempt owns its streaming, tools, and durable settlement. */
    const runStep = Effect.fn("SessionRunner.runStep")(function* (
      first: SessionContext.Loaded,
      firstSelection: SessionContext.Selection,
      step: number,
      breaker: { failures: number },
      titleDue: boolean,
    ) {
      const sessionID = first.session.id
      // Whether input this step's boundary promoted still waits for the Session's title.
      let untitled = titleDue
      let assistantMessageID = SessionMessage.ID.create()
      let retry = yield* SessionRunnerRetry.make(bus, sessionID)
      let overloads = 0
      let initial: SessionContext.Loaded | undefined = first
      let recoverOverflow = true
      let recoverContinuation = true
      // One automatic compaction attempt per model request: once one has run (or the turn is paused), retries, a
      // fallback switch and a continuation resend the same request without another. An output-limit resume is a new
      // request carrying the cut-off reply, so it clears the flag and is checked again.
      let autoChecked = false
      // Set by a completed compaction, reported once the context is reloaded from it.
      let compacted = false
      let selection = firstSelection
      // Durable reminders are collected once per logical step. Retries, a fallback switch, an incomplete-stream
      // continuation, an output-limit escalation and a resume all resend the step's request, so they keep the flag; a
      // compaction moves the epoch the reminders were collected into, so it clears it.
      let collected = false
      // The notice is the durable record that the turn moved, so a drain that reloads or restarts keeps the fallback.
      const switchToFallback = Effect.fnUntraced(function* (
        outcome: { readonly overloaded: boolean },
        loaded: SessionContext.Loaded,
        current: SessionTurn.Current,
      ) {
        overloads = outcome.overloaded ? overloads + 1 : 0
        // A subagent has no fallback of its own: it keeps retrying the model it runs on, which its parent's turn chose.
        if (overloads < FALLBACK_AFTER_OVERLOADS || current.fallback || loaded.session.parentID) return false
        const fallback = yield* context.resolveFallback(loaded.session, current.options?.fallbackModel)
        if (!fallback) return false
        yield* bus.publish(
          ...ModelEvents.synthetic({
            sessionID,
            text: ModelText.orbit`The previous model was overloaded, so this turn continues on a different model.`,
            description: `Switched from ${plain(modelName(loaded.model.ref))} to ${plain(modelName(fallback.ref))} after repeated overloads`,
            metadata: { notice: "fallback", model: fallback.ref, previous: loaded.model.ref },
          }),
        )
        yield* modelTransport.close(sessionID)
        retry = yield* SessionRunnerRetry.make(bus, sessionID)
        overloads = 0
        return true
      })
      while (true) {
        const current = yield* SessionTurn.current(db, sessionID)
        // Reuse boundary preparation once; retries refresh context without delivering more input.
        let before =
          initial ??
          (yield* Effect.gen(function* () {
            selection = yield* prepareContext(sessionID)
            return yield* loadSelected(selection, current)
          }))
        initial = undefined
        // Before automatic compaction, so its estimate measures the wrappers the request will carry. A result that carries
        // an override is skipped, so a later pass of the step (a retry, a fallback switch, a compaction) keeps the choice.
        if (
          yield* SessionMessageBudget.apply({
            bus,
            toolOutput,
            loaded: before,
            limit:
              Config.latest(yield* config.entries(), "tool_output")?.max_message_chars ?? ToolOutput.MAX_MESSAGE_CHARS,
          })
        )
          before = yield* loadSelected(selection, current)
        if (compacted) {
          compacted = false
          yield* report(before, estimate(before), true, breaker)
        }
        // Before compaction, so no compaction or request starts once the turn is over a limit it set.
        const limit = yield* turnLimit(sessionID, current.options)
        if (limit) return yield* new StepFailedError({ error: limit })
        // Only once the check lets the turn's first request go, so nothing at all is sent for a turn it refuses.
        if (untitled) {
          untitled = false
          yield* FiberMap.run(titles, sessionID, title.generate(sessionID), { onlyIfMissing: true })
        }
        // A restart's notice, once the check lets the recovered turn go on, so that this request carries it.
        if (yield* continueAfterRestart(sessionID, current.boundary))
          before = yield* loadSelected(selection, current)
        const output = yield* outputFor(before, current)
        // Old tool results go before the automatic check, so the check measures what the request will carry and a
        // clearing that frees enough spares the compaction. Only a main session clears (a subagent's work is short and
        // read once), and an overflow recovery or a manual compaction never does: they do not pass through here.
        const clearing = compaction.thresholds(before)
        if (
          clearing.clear &&
          before.session.parentID === undefined &&
          (yield* SessionMicrocompaction.apply({
            bus,
            sessionID,
            messages: before.messages,
            model: before.model.ref,
            toolOutput: toolOutput.root,
            // Where an automatic compaction would start: on, not paused, and due.
            pressure: breaker.failures < SessionContextWindow.BREAKER_LIMIT && compaction.due(before),
          }))
        ) {
          before = yield* loadSelected(selection, current)
          yield* report(before, estimate(before), true, breaker)
        }
        if (!autoChecked) {
          // A request that is not due leaves the check open: a later pass of the step may find it due.
          if (breaker.failures >= SessionContextWindow.BREAKER_LIMIT) autoChecked = true
          else {
            const outcome = yield* compaction.compact({ reason: "auto", context: before })
            if (outcome.status !== "skipped") autoChecked = true
            if (outcome.status === "completed") {
              breaker.failures = 0
              compacted = true
              assistantMessageID = SessionMessage.ID.create()
              collected = false
              continue
            }
            // A failed attempt does not fail the step: the request goes ahead, and its failure counts toward the pause.
            if (outcome.status === "failed") {
              breaker.failures++
              assistantMessageID = SessionMessage.ID.create()
              if (breaker.failures === SessionContextWindow.BREAKER_LIMIT)
                yield* Effect.logWarning("automatic compaction failed repeatedly; pausing it for this turn").pipe(
                  Effect.annotateLogs({ sessionID, failures: breaker.failures }),
                )
              // The failed attempt's own spend may have put the turn over a limit it set: the top of the loop checks again.
              continue
            }
          }
        }
        // After compaction has settled, so the reminders land in the epoch the request is made in. The reload applies
        // the turn's fallback, or a turn that moved to its fallback model would snap back to the session's.
        let loaded = before
        if (!collected) {
          collected = true
          if (yield* reminders.collect({ loaded: before, step }))
            loaded = yield* loadSelected(selection, current)
        }
        // With automatic compaction off, only the person compacts, so a request that cannot fit is refused here.
        const window = compaction.thresholds(loaded)
        if (
          !window.auto &&
          window.thresholds &&
          estimate(loaded) >= window.thresholds.blocking
        )
          return yield* new StepFailedError({
            error: {
              type: "context.limit",
              message:
                "The conversation no longer fits the model's context window. Run /compact to summarize it, or start a new session.",
            },
          })
        const recovery = yield* outputRecovery(db, sessionID)
        const stepLimitReached = loaded.agent.info.steps !== undefined && step >= loaded.agent.info.steps
        // The allowance turns tools off for the last step, which would make an answer impossible: until one is accepted,
        // that step offers the hand-in alone and asks for it by name.
        const handInOnly = stepLimitReached && output !== undefined && !output.accepted
        const transcript = SessionModelRequest.baseTranscript({
          agent: loaded.agent.info,
          model: loaded.model,
          tools: loaded.tools,
          initial: loaded.initial,
          messages: loaded.messages,
          insertions: yield* reminders.derive(loaded, step),
          minimal: reminders.minimal,
          toolOutput: toolOutput.root,
        })
        const prepared = yield* context.request.primary({
          session: loaded.session,
          agent: loaded.agent.id,
          model: loaded.model,
          tools: loaded.tools,
          system: transcript.system,
          messages:
            stepLimitReached && !handInOnly
              ? [...transcript.messages, Message.assistant(MAX_STEPS_PROMPT)]
              : transcript.messages,
          // Keep tool definitions on the final Step to preserve the provider's cached prefix.
          toolChoice: handInOnly ? { type: "tool", name: SessionOutput.NAME } : stepLimitReached ? "none" : undefined,
          output: output && { validator: output.validator, schema: output.schema, only: handInOnly },
          webSocket: "session",
          inputTokens: SessionCompaction.estimatePrompt(loaded, reminders.minimal, toolOutput.root),
          outputTokenCap: loaded.outputTokenCap,
          outputEscalated: recovery.escalated,
        })
        const outcome = yield* steps.attempt({
          isLocationClosed: lifecycle.isClosed,
          sessionID,
          assistantMessageID,
          agent: loaded.agent.id,
          model: loaded.model,
          prepared,
          retry: (cause, error, proposed) =>
            retry.decide({
              cause,
              error,
              agent: loaded.agent.id,
              model: loaded.model.ref,
              hook: prepared.retry,
              retry: proposed,
            }),
          recoverContinuation,
          // A paused turn also skips the rebuild, so the provider's rejection ends the step.
          recoverOverflow: Effect.suspend(() =>
            recoverOverflow && breaker.failures < SessionContextWindow.BREAKER_LIMIT
              ? compaction.compact({ reason: "overflow", context: loaded }).pipe(
                  Effect.map((result) => {
                    if (result.status !== "completed") return false
                    breaker.failures = 0
                    compacted = true
                    return true
                  }),
                )
              : Effect.succeed(false),
          ),
        })
        if (outcome._tag === "Completed" || outcome._tag === "OutputLimited") {
          const message = (yield* store.message(assistantMessageID))?.message
          if (message?.type === "assistant" && message.tokens)
            yield* report(loaded, TokenUsage.total(message.tokens), false, breaker)
        }
        const completed = yield* SessionStep.Outcome.$match(outcome, {
          Completed: (outcome) =>
            Effect.succeed(
              outcome.needsContinuation
                ? ("continue" as const)
                : stepLimitReached
                  ? ("limited" as const)
                  : ("ended" as const),
            ),
          OutputLimited: Effect.fnUntraced(function* (outcome) {
            // A finished response is not an overload, so it restarts the count of overloads in a row.
            overloads = 0
            // The first cut-off of a reply that ran no tool, under the runner's own lowered cap, retries the same
            // request at the model's maximum before any resume. A hosted tool call counts: repeating it reruns and
            // rebills it. The notice replaces the cut-off attempt, which later requests leave out.
            const next = yield* afterOutputLimit(
              sessionID,
              current.options,
              assistantMessageID,
              !outcome.toolCalled && prepared.escalation,
            )
            if (next._tag === "Limit") return yield* new StepFailedError({ error: next.limit })
            // At the cap no path starts another request (a tool that ran, a swept input or a text-only stop).
            if (next._tag === "Capped") return "limited" as const
            if (next._tag === "Escalated") {
              assistantMessageID = SessionMessage.ID.create()
              return undefined
            }
            autoChecked = false
            if (outcome.needsContinuation) return "continue" as const
            assistantMessageID = SessionMessage.ID.create()
          }),
          Retry: Effect.fnUntraced(function* (outcome) {
            // Spend recorded for the failed attempt can pass a limit; fail now, before a fallback or continuation notice.
            const limit = yield* turnLimit(sessionID, current.options)
            if (limit) return yield* new StepFailedError({ error: limit })
            if (yield* switchToFallback(outcome, loaded, current)) {
              // The draft from the failed attempt sits before the notice; a new one keeps the notice ahead of the fallback's answer.
              assistantMessageID = SessionMessage.ID.create()
              return undefined
            }
            yield* retry.wait({ decision: outcome.decision, error: outcome.error, assistantMessageID })
          }),
          Continue: Effect.fnUntraced(function* (outcome) {
            // Spend recorded for the failed attempt can pass a limit; fail now, before a fallback or continuation notice.
            const limit = yield* turnLimit(sessionID, current.options)
            if (limit) return yield* new StepFailedError({ error: limit })
            if (!(yield* switchToFallback(outcome, loaded, current)))
              yield* retry.wait({ decision: outcome.decision, error: outcome.error, assistantMessageID })
            yield* bus.publish(...ModelEvents.synthetic({ sessionID, text: CONTINUE_AFTER_INCOMPLETE_STREAM }))
            assistantMessageID = SessionMessage.ID.create()
          }),
          Compacted: Effect.fnUntraced(function* () {
            recoverOverflow = false
            collected = false
            assistantMessageID = SessionMessage.ID.create()
          }),
          RecoverFull: Effect.fnUntraced(function* () {
            recoverContinuation = false
          }),
        })
        if (completed !== undefined) return completed
      }
    })

    const report = Effect.fnUntraced(function* (
      loaded: SessionContext.Loaded,
      used: number,
      stale: boolean,
      breaker: { readonly failures: number },
    ) {
      const window = compaction.thresholds(loaded)
      if (!window.thresholds) return
      yield* bus.publish(SessionEvent.ContextUpdated, {
        sessionID: loaded.session.id,
        used,
        window: window.thresholds.effective,
        threshold: window.thresholds.threshold,
        auto: window.auto,
        ...SessionContextWindow.state(used, window.thresholds, window.auto),
        ...(window.auto ? {} : { blocking: window.thresholds.blocking }),
        paused: breaker.failures >= SessionContextWindow.BREAKER_LIMIT,
        stale,
      })
    })

    // A manual compaction ends the boundary without reloading, so the report loads what the checkpoint left. The
    // report is ephemeral: a failure to load it is logged and never fails a drain whose compaction is already durable.
    const reportAfterCompaction = Effect.fnUntraced(function* (
      sessionID: SessionSchema.ID,
      breaker: { readonly failures: number },
    ) {
      const selected = yield* context.select(sessionID)
      const loaded = yield* loadSelected(selected, yield* SessionTurn.current(db, sessionID))
      yield* report(loaded, estimate(loaded), true, breaker)
    }, (effect, sessionID) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logWarning("could not report context use after compaction").pipe(
                Effect.annotateLogs({ sessionID, cause: Cause.pretty(cause) }),
              ),
        ),
      ))

    const settleStaleCompactions = Effect.fn("SessionRunner.settleStaleCompactions")(function* (
      sessionID: SessionSchema.ID,
    ) {
      // A process death skips compaction finalizers. Include orphans behind a
      // completed checkpoint, and settle newest first to match event projection.
      // A compaction's spend is recorded when its call reports usage, so a call the death cut off recorded nothing,
      // though it was probably billed, and it carried the whole context. A running row after the latest idle marker
      // records the estimate of its request: the size of the stored history it covered, priced at the model its Started
      // event recorded it ran on. That is a fact history cannot give back later, since a person's model switch after the
      // row changes what the turn and the Session name. A row recorded before that field is priced, with a log line, at
      // the model found as its drain found it (onTurnModel): the turn's fallback when a fallback notice switched the
      // turn and the fallback still resolves, otherwise the Session's model as it stood when the row started (a
      // person's switch after the row names that one as its previous model). A model that no longer resolves is priced
      // at the fixed tier. The row is sized on its model, or on the latest response's when the Session names none; with
      // no model at all nothing can be sized or sent, so it fails with no spend and a log line. A row before the marker
      // or behind a completed checkpoint belongs to an ended busy period, so it fails with no spend.
      const rows = yield* db
        .select()
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, sessionID),
            eq(SessionMessageTable.type, "compaction"),
            sql`json_extract(${SessionMessageTable.data}, '$.status') = 'running'`,
          ),
        )
        .orderBy(desc(SessionMessageTable.seq))
        .all()
        .pipe(Effect.orDie)
      if (rows.length === 0) return
      // A message row belongs to its Session (the delete cascades), so a Session with rows to settle is there.
      const session = yield* store.get(sessionID)
      if (!session) return
      const messages = yield* store.context(sessionID)
      const busy = messages.findLastIndex((message) => message.type === "idle") + 1
      // Only a row after the latest idle marker records spend, and only the turn since that marker can hold a fallback.
      const current = yield* SessionTurn.current(db, sessionID)
      const responded = messages.findLast(
        (message): message is SessionMessage.Assistant => message.type === "assistant",
      )?.model
      for (const row of rows) {
        const message = yield* SessionHistory.decodeMessageRow(row)
        if (message.type !== "compaction") continue
        const index = messages.findIndex((item) => item.id === message.id)
        const recorded = message.status === "running" ? message.model : undefined
        const switched = messages
          .slice(index + 1)
          .find((item): item is SessionMessage.ModelSelected => item.type === "model-switched")
        const owner = recorded
          ? { ...session, model: recorded }
          : switched
            ? { ...session, model: switched.previous }
            : session
        if (index >= busy && !recorded)
          yield* Effect.logWarning(
            "a compaction cut off by a restart recorded no model, so it is priced at the model its history names",
          ).pipe(Effect.annotateLogs({ sessionID, compactionID: message.id }))
        const resolved =
          index >= busy
            ? yield* onTurnModel(owner, recorded ? undefined : current, context.resolveModel).pipe(
                Effect.orElseSucceed(() => undefined),
              )
            : undefined
        const model = resolved?.ref ?? owner.model ?? responded
        const spent =
          index >= busy && model
            ? SessionUsage.estimate(resolved?.cost ?? SessionUsage.FIXED_TIER, {
                input: storedSize(messages.slice(0, index), model, toolOutput.root),
                output: 0,
              })
            : undefined
        if (spent) yield* bus.publish(SessionEvent.UsageRecorded, { sessionID, source: "compaction", model, ...spent })
        if (index >= busy && !model)
          yield* Effect.logWarning("could not estimate a compaction cut off by a restart: no model").pipe(
            Effect.annotateLogs({ sessionID, compactionID: message.id }),
          )
        yield* bus.publish(SessionEvent.Compaction.Failed, {
          sessionID,
          reason: message.reason,
          inputID: message.id,
          error: { type: "compaction.interrupted", message: "Compaction was interrupted" },
          ...spent,
        })
      }
    })

    const settleStaleToolCalls = Effect.fn("SessionRunner.settleStaleToolCalls")(function* (
      sessionID: SessionSchema.ID,
    ) {
      for (const message of yield* store.context(sessionID)) {
        if (message.type !== "assistant") continue
        for (const tool of message.content) {
          if (tool.type !== "tool" || (tool.state.status !== "streaming" && tool.state.status !== "running")) continue
          const metadata = tool.state.status === "running" ? tool.state.metadata : undefined
          const childID =
            ToolNames.canonical(tool.name) === "Agent" && typeof metadata?.sessionID === "string"
              ? metadata.sessionID
              : undefined
          yield* bus.publish(SessionEvent.Tool.Failed, {
            sessionID,
            assistantMessageID: message.id,
            id: tool.id,
            error: {
              type: "aborted",
              message: `Tool execution interrupted: ${tool.name}${childID ? ` (sessionID: ${childID})` : ""}`,
            },
            ...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
            executed: tool.executed === true,
          })
        }
      }
    })

    // A foreground subagent dies with the process that ran its parent, and the next start resumes only top-level
    // Sessions and background subagents, so nothing else settles what the child left. The parent's drain settles each
    // subagent below it that a process death cut off, so its recovered turn counts what they sent. A subagent that holds
    // an execution claim (one that is running, or a background subagent the start resumes) settles itself and what is
    // below it when its own drain starts, so the walk stops there and no row is settled twice. The query finds the
    // Sessions with a row the settle takes, so a drain reads no other subagent's history. A subagent is settled from its
    // stored history and never loaded: its context belongs to its own folder, which it can leave for another
    // (EnterWorktree, a session move), and a load in the parent's folder would interrupt the parent's drain on every
    // start. A subagent whose history cannot be read keeps its rows, with one log line, and costs only itself; only an
    // interruption of the drain itself ends the drain.
    const settleStaleDescendants = Effect.fn("SessionRunner.settleStaleDescendants")(function* (
      sessionID: SessionSchema.ID,
    ) {
      const stale = yield* db
        .all<{ id: SessionSchema.ID }>(
          sql`WITH RECURSIVE unclaimed(id) AS (
            SELECT id FROM session_v2 WHERE parent_id = ${sessionID} AND time_suspended IS NULL
            UNION
            SELECT child.id FROM session_v2 AS child JOIN unclaimed ON child.parent_id = unclaimed.id
            WHERE child.time_suspended IS NULL
          )
          SELECT DISTINCT m.session_id AS id FROM session_message AS m
          WHERE m.session_id IN (SELECT id FROM unclaimed)
            AND ((m.type = 'assistant'
                AND json_extract(m.data, '$.time.completed') IS NULL
                AND json_extract(m.data, '$.retry') IS NULL)
              OR (m.type = 'compaction' AND json_extract(m.data, '$.status') = 'running'))
            AND NOT EXISTS (
              SELECT 1 FROM session_message AS i WHERE i.session_id = m.session_id AND i.type = 'idle' AND i.seq > m.seq
            )
          UNION
          SELECT c.session_id AS id FROM session_call AS c WHERE c.session_id IN (SELECT id FROM unclaimed)`,
        )
        .pipe(Effect.orDie)
      const settled = yield* Effect.forEach(stale, (child) =>
        Effect.gen(function* () {
          yield* settleStaleCompactions(child.id)
          yield* settleStaleToolCalls(child.id)
          yield* SessionCall.settle(db, bus, child.id)
          return { id: child.id, cut: yield* settleStaleSteps(child.id, false) }
        }).pipe(isolated(sessionID, child.id, "could not settle a subagent")),
      )
      return settled.filter((child) => child !== undefined)
    })

    // What a restart does to one subagent costs only that subagent: a failure is one log line, and only an
    // interruption of the drain itself ends the drain.
    const isolated =
      (sessionID: SessionSchema.ID, childID: SessionSchema.ID, message: string) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.logWarning(`${message} cut off by a restart`).pipe(
                  Effect.annotateLogs({ sessionID, childID, cause: Cause.pretty(cause) }),
                  Effect.as(undefined),
                ),
          ),
        )

    // A restart counts each resume of a busy period (SessionRestart.prepareResume) and leaves the telling to the drain's
    // first step: once every row is settled, the cut-offs are decided and the step boundary has delivered what was
    // pending (a steer with limits of its own, a compaction, a move), the step's own limit check runs, and only a turn
    // it lets go on gets the notice, so the recovered drain takes the steps a drain without the restart takes. A turn
    // the check ends fails with that limit and no notice, so none reaches the next prompt's request. Only a turn the
    // restart interrupted mid-work is told (turnState). One notice per counted resume: a later step, or a
    // later drain of the same busy period (after a move or a reload), finds the one it left. Returns whether it
    // published one, so the step reloads its context to carry it.
    const continueAfterRestart = Effect.fnUntraced(function* (
      sessionID: SessionSchema.ID,
      boundary: number | undefined,
    ) {
      const resume = yield* resumeOf(sessionID)
      if (!resume || resume.attempts === 0) return false
      if ((yield* turnState(sessionID, boundary, resume.seq))._tag !== "MidWork") return false
      const attempts = resume.attempts
      const told = yield* db
        .select({ attempt: sql<number | null>`json_extract(${SessionMessageTable.data}, '$.metadata.attempt')` })
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, sessionID),
            eq(SessionMessageTable.type, "synthetic"),
            sql`json_extract(${SessionMessageTable.data}, '$.metadata.notice') = 'restart'`,
            gt(
              SessionMessageTable.seq,
              sql`(SELECT coalesce(max(i.seq), -1) FROM session_message AS i WHERE i.session_id = ${sessionID} AND i.type = 'idle')`,
            ),
          ),
        )
        .orderBy(desc(SessionMessageTable.seq))
        .limit(1)
        .get()
        .pipe(Effect.orDie)
      if (told?.attempt === attempts) return false
      yield* bus.publish(
        ...ModelEvents.synthetic({
          sessionID,
          text: CONTINUE_AFTER_SERVER_RESTART,
          description: "Continuing after restart",
          metadata: { notice: "restart", attempt: attempts },
        }),
      )
      return true
    })

    // What the start counted for the Session's busy period: how many resumes (0 when no restart resumed it), and the
    // sequence of its newest message when it counted the latest one, the restart point.
    const resumeOf = (sessionID: SessionSchema.ID) =>
      db
        .select({ attempts: SessionTable.resume_attempts, seq: SessionTable.resume_seq })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)

    // The state of the turn (the rows from `boundary`, from SessionTurn.current) at the restart point (`until`,
    // session_v2.resume_seq), read from its newest row at or before that point that the model or a person wrote: a
    // response, a prompt, or a client's synthetic message. The runner's own notices and context (a resume, continuation
    // or turn-end notice, a reminder, loaded instructions, files restored after a compaction) and the rows of a
    // compaction, a move or a switch only follow one of those, so they decide nothing. Input that is the newest such row
    // is not answered yet (Answering), and a turn with no such row has not started (NotStarted). A response is decided
    // by the rule its drain goes on by: a cut-off at the output limit is decided by the cap alone (outputRecovery, read
    // as it stood when that response ended), as afterOutputLimit decides it: below the cap the reply is resumed, and at
    // the cap the turn ends, whatever tools it called. Any other response continues only after it called a tool of
    // Orbit's (a provider-hosted tool runs at the provider, so it does not count), whatever its finish. So a response
    // finished the turn when it ended with no error and called no tool of Orbit's (with `stop`, `error` with no
    // failure, or `tool-calls` for a provider's tools alone), when the provider blocked it, or when it was cut off at the
    // output limit at the cap, with or without a tool part, however long before the stop it ended. Every other response
    // is mid-work: one with no end (cut off, or waiting for a retry), one that failed (its drain retries or continues
    // it), one whose finish is `unknown` (an incomplete stream, which its step continues), one that called a tool of
    // Orbit's, and one cut off at the output limit below the cap (`cut`, with or without a tool part).
    // The settle has ended every response the stop cut off by then, as its drain would have. Rows after `until` are the
    // recovered drain's own and are not read.
    const turnState = Effect.fnUntraced(function* (
      sessionID: SessionSchema.ID,
      boundary: number | undefined,
      until: number,
    ) {
      const newest = yield* db
        .select({ id: SessionMessageTable.id, seq: SessionMessageTable.seq })
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, sessionID),
            // A queued input that began the turn is its boundary row, so it is read too; an idle marker is no such row.
            gte(SessionMessageTable.seq, boundary ?? -1),
            lte(SessionMessageTable.seq, until),
            or(
              inArray(SessionMessageTable.type, ["user", "assistant"]),
              and(
                eq(SessionMessageTable.type, "synthetic"),
                sql`json_extract(${SessionMessageTable.data}, '$.delivery') IS NOT NULL`,
              ),
            ),
          ),
        )
        .orderBy(desc(SessionMessageTable.seq))
        .limit(1)
        .get()
        .pipe(Effect.orDie)
      if (!newest) return { _tag: "NotStarted" as const }
      const message = (yield* store.message(newest.id))?.message
      if (message?.type !== "assistant") return { _tag: "Answering" as const }
      const finished = { _tag: "Finished" as const, message, seq: newest.seq }
      if (message.finish === "content-filter") return finished
      // An `unknown` finish is an incomplete stream to the step, which continues it.
      if (
        message.time.completed === undefined ||
        message.retry !== undefined ||
        message.error !== undefined ||
        message.finish === "unknown"
      )
        return { _tag: "MidWork" as const }
      // The cap is read before the tool rule: at the cap the drain ends the turn whatever the response called
      // (afterOutputLimit), and below it the drain resumes the reply whether or not it called a tool.
      if (message.finish === "length")
        return (yield* outputRecovery(db, sessionID, newest.seq)).streak < MAX_OUTPUT_RECOVERIES
          ? { _tag: "MidWork" as const, cut: { id: message.id, seq: newest.seq } }
          : finished
      if (message.content.some((part) => part.type === "tool" && part.executed !== true))
        return { _tag: "MidWork" as const }
      return finished
    })

    // Where a drain that startup recovery starts enters (true: as a continuing drain), from the turn's state at the
    // restart point. A turn left mid-work, or input not answered yet, goes on as its drain would have: the first
    // boundary delivers steers and steered controls in the inbox's order, a compaction or a move there does not end the
    // turn, and queued input waits until the turn ends. A turn not started enters as a wake. A finished turn runs what
    // its drain runs after that step: a blocked one fails as its step failed; one cut off at the cap runs what follows
    // a cut-off (its limit, or no resume at the cap) and then fails only a turn that owes an answer; any other ends
    // (endTurn: a pending steer skips the checks, and a check may continue the turn), unless a turn-end notice already
    // follows it, which says the stopped drain had decided to continue. A turn that does not continue reaches the idle
    // boundary, where nothing pending ends the busy period with no request.
    const recoveredEntry = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
      const current = yield* SessionTurn.current(db, sessionID)
      const state = yield* turnState(sessionID, current.boundary, (yield* resumeOf(sessionID))?.seq ?? -1)
      if (state._tag === "NotStarted") return false
      if (state._tag === "Answering") return true
      if (state._tag === "MidWork") {
        // A cut-off at the output limit below the cap whose drain stopped before it ran what follows one (no resume
        // or escalation notice after it) runs that now, as the settle runs it for a row it ends.
        if (
          state.cut !== undefined &&
          !(yield* noticeAfter(sessionID, state.cut.seq, ["output-limit", "output-escalation"]))
        ) {
          const next = yield* afterOutputLimit(sessionID, current.options, state.cut.id, false)
          if (next._tag === "Limit") return yield* new StepFailedError({ error: next.limit })
        }
        return true
      }
      const message = state.message
      if (message.finish === "content-filter")
        return yield* new StepFailedError({
          error: message.error ?? { type: "provider.content-filter", message: "Provider blocked the response" },
        })
      if (message.finish === "length") {
        const next = yield* afterOutputLimit(sessionID, current.options, message.id, false)
        if (next._tag === "Limit") return yield* new StepFailedError({ error: next.limit })
        yield* requireOutput(sessionID, current)
        return false
      }
      if (yield* noticeAfter(sessionID, state.seq, [SessionTurnEnd.NOTICE])) return true
      return yield* endTurn(sessionID)
    })

    // Whether the runner wrote a notice of one of these kinds after the row at `seq`.
    const noticeAfter = (sessionID: SessionSchema.ID, seq: number, kinds: ReadonlyArray<string>) =>
      db
        .select({ seq: SessionMessageTable.seq })
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, sessionID),
            eq(SessionMessageTable.type, "synthetic"),
            gt(SessionMessageTable.seq, seq),
            inArray(sql<string>`json_extract(${SessionMessageTable.data}, '$.metadata.notice')`, kinds),
            sql`json_extract(${SessionMessageTable.data}, '$.delivery') IS NULL`,
          ),
        )
        .limit(1)
        .get()
        .pipe(
          Effect.orDie,
          Effect.map((row) => row !== undefined),
        )

    // What follows the cut-offs at the output limit that a restart ended, run once every row is settled: what their
    // drain runs after such a cut-off (afterOutputLimit), so each counts as its drain counts it. A text-only one below
    // the cap gets the resume notice and is one step with its resume, and a limit one reached is returned. Whether the
    // request ran under the runner's lowered cap is not stored, so the reply is resumed, never escalated: both continue
    // it in the same logical step.
    const resumeCutOffs = Effect.fnUntraced(function* (
      sessionID: SessionSchema.ID,
      cut: ReadonlyArray<SessionMessage.ID>,
    ) {
      const next = yield* Effect.forEach(cut, (id) =>
        SessionTurn.current(db, sessionID).pipe(
          Effect.flatMap((turn) => afterOutputLimit(sessionID, turn.options, id, false)),
        ),
      )
      return next.flatMap((item) => (item._tag === "Limit" ? [item.limit] : [])).at(-1)
    })

    // A process death between a response's start and its end leaves a row with no completion time (an end or a failure
    // always sets one, with its finish). Its request was sent, so it was probably billed: the row is settled with an
    // estimate, and the recovered turn counts it before its next request. The estimate is the context the next step
    // would send, prepared once as that step prepares it, which holds the cut-off request and what streamed of its
    // reply. A subagent's context is not loaded (see settleStaleDescendants), and a drain's own context may no longer
    // load: those take the size of their stored history alone. Each row is priced at its own model (the turn's fallback
    // when a switch moved the response there), at the Session's when that no longer resolves, and at the fixed tier
    // when neither does. A response whose stream ended cleanly (the death came while its tools ran) recorded the finish
    // it ended with (`streamFinish`), so it is complete: its row ends with that finish and no error, which keeps its
    // provider state for the next request, and it is a step. A response cut off at the output limit ends the same way
    // and is returned, so that what its drain runs after such a cut-off runs once every row is settled (resumeCutOffs).
    // One the provider blocked recorded `content-filter`: its row fails as blocked with that finish, as its drain fails
    // it, and it is a step too. Every other row fails as cut off and is
    // not a step: one cut off mid-stream, and one whose stream had ended but failed, was interrupted, reported a
    // provider error or gave no finish the runner goes on from, which its drain would have failed or continued after
    // its tools. A row stored before the finish was recorded fails too. One drain runs a Session at a time, so no row
    // of this Session is streaming as its drain starts. Three unfinished rows are left as they are, since nothing of
    // theirs is in flight: one in front of an idle marker (an interruption ends its busy period with one), one that a
    // later response closed (the draft a fallback switch leaves), and one that waits for a retry, whose failed attempt
    // recorded its own spend.
    const settleStaleSteps = Effect.fn("SessionRunner.settleStaleSteps")(function* (
      sessionID: SessionSchema.ID,
      own: boolean,
    ) {
      const messages = yield* store.context(sessionID)
      const stale = messages
        .slice(messages.findLastIndex((row) => row.type === "idle") + 1)
        .filter(
          (row): row is SessionMessage.Assistant =>
            row.type === "assistant" && row.time.completed === undefined && row.retry === undefined,
        )
      if (stale.length === 0) return []
      const session = yield* store.get(sessionID)
      if (!session) return []
      const stored = () => storedSize(messages, stale.at(-1)!.model, toolOutput.root)
      const size = {
        input: own
          ? yield* prepareContext(sessionID).pipe(
              Effect.flatMap(context.load),
              Effect.map(estimate),
              Effect.orElseSucceed(stored),
            )
          : stored(),
        output: 0,
      }
      const sessionCost = yield* context.resolveModel(session).pipe(
        Effect.map((resolved) => resolved.cost),
        Effect.orElseSucceed(() => SessionUsage.FIXED_TIER),
      )
      for (const message of stale) {
        const spent = SessionUsage.estimate(
          yield* context.resolveModel({ ...session, model: message.model }).pipe(
            Effect.map((resolved) => resolved.cost),
            Effect.orElseSucceed(() => sessionCost),
          ),
          size,
        )
        if (message.streamFinish === "content-filter") {
          yield* bus.publish(SessionEvent.Step.Failed, {
            sessionID,
            assistantMessageID: message.id,
            error: { type: "provider.content-filter", message: "Provider blocked the response" },
            finish: message.streamFinish,
            ...spent,
          })
          continue
        }
        if (message.streamFinish) {
          yield* bus.publish(SessionEvent.Step.Ended, {
            sessionID,
            assistantMessageID: message.id,
            finish: message.streamFinish,
            ...spent,
          })
          continue
        }
        yield* bus.publish(SessionEvent.Step.Failed, {
          sessionID,
          assistantMessageID: message.id,
          error: { type: "aborted", message: "The response was cut off when the process stopped" },
          ...spent,
        })
      }
      return stale.filter((message) => message.streamFinish === "length").map((message) => message.id)
    })

    return Service.of({ drain })
  }),
)

const modelName = (ref: Model.Ref) => `${ref.providerID}/${ref.id}`

/**
 * The size of a cut-off request from the stored history alone, reading nothing of its Session's folder: what the
 * latest response on the request's provider measured, plus what was sent after it, its own tool results among them.
 * It leaves out the system prompt and the tools, which belong to the folder.
 */
const storedSize = (messages: ReadonlyArray<SessionMessage.Info>, model: Model.Ref, toolOutput: string) => {
  const anchorIndex = SessionCompaction.measuredAnchor(messages, model)
  const anchor = messages[anchorIndex]
  const tokens = anchor?.type === "assistant" ? anchor.tokens : undefined
  return toLLMMessages(messages.slice(Math.max(0, anchorIndex)), model, undefined, [], { toolOutput })
    .filter((message) => message.role !== "assistant" || message.id !== anchor?.id)
    .reduce(
      (sum, message) => sum + SessionCompaction.estimateMessage(message),
      tokens ? tokens.input + tokens.cache.read + tokens.cache.write + tokens.output + tokens.reasoning : 0,
    )
}

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Bus.node,
    Config.node,
    LocationLifecycle.node,
    llmClient,
    SessionContext.node,
    SessionModelTransport.node,
    SessionStore.node,
    SessionCompaction.node,
    Plugin.node,
    SessionScratchpad.node,
    SessionTitle.node,
    SessionTurnEnd.node,
    SessionReminders.node,
    Snapshot.node,
    ToolOutput.node,
    Database.node,
    FileLedger.node,
    SessionOutput.node,
  ],
})
