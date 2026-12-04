export * as SessionCall from "./call.js"

import type { LLMRequest } from "@orbit/ai"
import { eq } from "drizzle-orm"
import { Effect, Semaphore } from "effect"
import { Model } from "@orbit/schema/model"
import { Money } from "@orbit/schema/money"
import { Provider } from "@orbit/schema/provider"
import type { Bus } from "../bus.js"
import type { Database } from "../database/database.js"
import { SessionEvent } from "./event.js"
import type { SessionSchema } from "./schema.js"
import { SessionCallTable } from "./sql.js"
import { SessionCompaction } from "./compaction.js"
import { SessionUsage } from "./usage.js"

/**
 * A one-shot call charged to a Session: a title, a side query or a generation. Each is marked as sent before its
 * request leaves (`send`), with the estimate it records if it is cut off with no usage reported, and the call ends the
 * mark in the commit that records what it spent (`end`). A process that stops while a call is in flight leaves the
 * mark, and the next drain of its Session, or of a Session above it, records the estimate (`settle`) before any limit
 * check reads the turn's spend, as an interruption of the call would have recorded it.
 */
export interface Call {
  readonly sessionID: SessionSchema.ID
  readonly kind: "title" | "side_query"
  /** The side query's purpose, or `title`. */
  readonly purpose: string
  readonly model: Model.Ref
}

export interface Sent extends Call {
  readonly callID: string
  readonly estimate: SessionUsage.Recorded
}

// The calls this process sent and has not ended. A mark whose call is not here was left by a process that stopped. The
// lock orders each end against a settle, so a settle never takes a mark that a live call is ending.
const live = new Set<string>()
const lock = Semaphore.makeUnsafe(1)

/**
 * What a call that is cut off with no usage reported is estimated to cost: the whole prompt and, with no reply to
 * measure, the largest reply the request allows (`output` when the request sets no maximum).
 */
export const estimate = (costs: Model.Info["cost"], request: LLMRequest, output: number) =>
  SessionUsage.estimate(costs, {
    input: SessionCompaction.estimateRequest(request),
    output: request.generation?.maxTokens ?? output,
  })

export const send = (bus: Bus.Interface, call: Call, estimate: SessionUsage.Recorded) =>
  Effect.gen(function* () {
    const sent = { ...call, callID: crypto.randomUUID(), estimate }
    // Live before the mark is visible, so no settle can take it as left behind.
    live.add(sent.callID)
    yield* bus.publish(SessionEvent.CallSent, {
      sessionID: call.sessionID,
      callID: sent.callID,
      kind: call.kind,
      purpose: call.purpose,
      model: call.model,
      ...estimate,
    })
    return sent
  }).pipe(Effect.uninterruptible)

/**
 * Runs a call between its mark and the mark's end, with no gap an interruption can fall into. `call` ends the mark with
 * what the call spent (`end`). An interruption ends it with `cutOff` (by default the estimate it was sent with), and any
 * other end of the call (a refusal, a defect) ends it with nothing recorded.
 */
export const run = <A, E, R>(
  bus: Bus.Interface,
  input: Call & { readonly estimate: SessionUsage.Recorded },
  call: (sent: Sent) => Effect.Effect<A, E, R>,
  cutOff: (sent: Sent) => SessionUsage.Recorded | undefined = (sent) => sent.estimate,
) =>
  Effect.uninterruptibleMask((restore) =>
    send(bus, input, input.estimate).pipe(
      Effect.flatMap((sent) =>
        restore(call(sent)).pipe(
          Effect.onInterrupt(() => Effect.suspend(() => end(bus, sent, cutOff(sent)))),
          Effect.ensuring(end(bus, sent, undefined)),
        ),
      ),
    ),
  )

/** Records what the call spent, or nothing when `spent` is undefined, and ends its mark in the same commit. Once. */
export const end = (bus: Bus.Interface, sent: Sent, spent: SessionUsage.Recorded | undefined) =>
  lock.withPermit(
    Effect.suspend(() => (live.delete(sent.callID) ? close(bus, sent, spent) : Effect.void)),
  ).pipe(Effect.uninterruptible)

/**
 * Ends the marks of a Session that no call of this process holds: each call was cut off by a process that stopped, and
 * was probably billed, so it records the estimate it was sent with, as an interruption of the call records it. The
 * record lands where the settle runs, as a call that ends late records where it ends.
 */
export const settle = (db: Database.Interface["db"], bus: Bus.Interface, sessionID: SessionSchema.ID) =>
  lock.withPermit(
    Effect.gen(function* () {
      const rows = yield* db
        .select()
        .from(SessionCallTable)
        .where(eq(SessionCallTable.session_id, sessionID))
        .orderBy(SessionCallTable.seq)
        .all()
        .pipe(Effect.orDie)
      for (const row of rows.filter((row) => !live.has(row.id))) {
        const estimate = {
          cost: Money.USD.make(row.cost),
          tokens: {
            input: row.tokens_input,
            output: row.tokens_output,
            reasoning: row.tokens_reasoning,
            cache: { read: row.tokens_cache_read, write: row.tokens_cache_write },
          },
        }
        yield* close(
          bus,
          {
            sessionID,
            callID: row.id,
            kind: row.kind,
            purpose: row.purpose,
            model: { providerID: Provider.ID.make(row.provider_id), id: Model.ID.make(row.model_id) },
            estimate,
          },
          estimate,
        )
      }
    }),
  ).pipe(Effect.uninterruptible)

const close = (bus: Bus.Interface, sent: Sent, spent: SessionUsage.Recorded | undefined) => {
  const ended = [SessionEvent.CallEnded, { sessionID: sent.sessionID, callID: sent.callID }] as const
  if (!spent) return bus.publish(...ended).pipe(Effect.asVoid)
  return bus
    .publishAll(
      sent.kind === "title"
        ? [[SessionEvent.UsageRecorded, { sessionID: sent.sessionID, source: "title", model: sent.model, ...spent }], ended]
        : [
            [
              SessionEvent.SideQueryRecorded,
              { sessionID: sent.sessionID, purpose: sent.purpose, model: sent.model, ...spent },
            ],
            ended,
          ],
    )
    .pipe(Effect.asVoid)
}
