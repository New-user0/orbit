export * as SessionRunner from "./index.js"

import type { AIError } from "@orbit/ai"
import { Cause, Context, Data, Effect } from "effect"
import { SessionSchema } from "../schema.js"
import type { Promotable } from "../inbox.js"
import type { AgentNotFoundError, MessageDecodeError, StepFailedError } from "../error.js"
import { SessionRunnerModel } from "./model.js"
import type { Instructions } from "../../instructions/index.js"

export type RunError =
  | AIError
  | SessionRunnerModel.Error
  | MessageDecodeError
  | AgentNotFoundError
  | StepFailedError
  | Instructions.InitializationBlocked

export type Continuation = { readonly step: number }

export type DrainResult = Data.TaggedEnum<{
  Complete: {}
  Moved: { readonly continuation?: Continuation }
  Reloaded: { readonly force: boolean; readonly continuation?: Continuation }
}>
export const DrainResult = Data.taggedEnum<DrainResult>()

/**
 * Why a drain ended itself as an interruption. `SessionExecution` reads it from the interruption when nobody stopped the
 * busy period through it: "user" ends the busy period as the person's stop, which releases the execution claim, and
 * "shutdown" keeps the claim for restart recovery. An interruption that carries no reason is read as a shutdown.
 */
export class Stopped extends Context.Service<Stopped, "user" | "shutdown">()("@orbit/SessionRunner/Stopped") {}

/** Ends the drain as an interruption that carries why. */
export const stop = (reason: Stopped["Service"]) =>
  Effect.withFiber((fiber) =>
    Effect.failCause(Cause.annotate(Cause.interrupt(fiber.id), Context.make(Stopped, reason))),
  )

/** Runs one local continuation from already-recorded Session history. */
export interface Interface {
  /** Drains eligible durable work, returning transient state when execution must continue at a new Location. */
  readonly drain: (input: {
    readonly sessionID: SessionSchema.ID
    readonly force: boolean
    readonly continuation?: Continuation
    /** "steer" settles the active intent without promoting queued next-turn work. */
    readonly promotable?: Promotable
    /**
     * Startup recovery: once the rows the stopped process cut off are settled, the drain goes on where the stopped
     * drain stood (a turn left mid-work continues, a finished turn runs what follows its last step), never as a new
     * forced step.
     */
    readonly recover?: boolean
  }) => Effect.Effect<DrainResult, RunError>
}

export class Service extends Context.Service<Service, Interface>()("@orbit/SessionRunner") {}
