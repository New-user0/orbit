export * as SessionOutput from "./output.js"

import { and, asc, eq, gt, sql } from "drizzle-orm"
import { Context, Effect, Layer, Schema } from "effect"
import { OUTPUT_TOOL } from "@orbit/schema/session-turn"
import { Tool } from "@orbit/schema/tool"
import { makeGlobalNode } from "@orbit/util/effect/app-node"
import { WorkerDeadline } from "@orbit/util/worker-deadline"
import { Database } from "../database/database.js"
import type { ToolTraits } from "../tool/traits.js"
import { SessionHistory } from "./history.js"
import { type Failure, isObject, MAX_FAILURES, type Validator, where } from "./output-validator.js"
import { SessionSchema } from "./schema.js"
import { SessionMessageTable } from "./sql.js"

export {
  type Compiled,
  compile,
  type Failure,
  MAX_SCHEMA_BYTES,
  MAX_SCHEMA_DEPTH,
  type Validator,
} from "./output-validator.js"

/** The name the model uses for the tool that hands in the turn's answer. */
export const NAME = OUTPUT_TOOL

/** The `type` of the error a rejected hand-in fails with; the turn's attempt count reads it back from history. */
export const REJECTED = "output.rejected"

export const DESCRIPTION =
  "Delivers your final answer for this task. The answer must be a JSON object that follows the schema of this tool's parameters. Call it once, after the work is finished, with the complete answer. A reply written as prose does not count as the answer. If the call is rejected, the result lists what is wrong, so correct those fields and call it again."

const ACCEPTED_TEXT = "The answer was accepted. Nothing more is needed; end your turn."

const MAX_MESSAGE_CHARS = 8_000

/** How long the check of a costly schema may take in its Worker before the hand-in is rejected. */
export const CHECK_DEADLINE_MS = 10_000
const LATE = "The structured output check did not finish in time, so the answer was rejected"

/**
 * How a costly schema is checked: in a Worker started by `run`, given `deadline` milliseconds. `available` says whether
 * the host can start a Worker at all; where it cannot, a turn whose schema is costly fails before its first step.
 */
export interface Check {
  readonly deadline: number
  readonly run: typeof WorkerDeadline.run
  readonly available: () => boolean
}

export const Service = Context.Reference<Check>("@orbit/SessionOutput", {
  defaultValue: () => ({
    deadline: CHECK_DEADLINE_MS,
    run: WorkerDeadline.run,
    available: () => WorkerDeadline.host() !== undefined,
  }),
})

export const node = makeGlobalNode({
  service: Service,
  layer: Layer.succeed(Service, Service.defaultValue()),
  deps: [],
})

/**
 * The check of a profile whose host has no Worker of any kind (workerd): a turn whose schema is costly is refused, and
 * its check never runs on the host's own thread, where a pattern that backtracks would hold it.
 */
export const workerlessLayer = Layer.succeed(Service, { ...Service.defaultValue(), available: () => false })

/** The error type, and the text, of a turn refused because its schema is costly and the host has no Worker. */
export const UNSUPPORTED_HOST = "output.unsupported-host"
export const UNSUPPORTED_HOST_TEXT =
  'The structured answer cannot be checked: this host cannot run the schema check in a worker, and the schema has "$ref", "pattern" or "patternProperties", which are only checked in one.'

// The Worker's file, relative to this module's own URL (see `execute`). Read through globalThis, so a host without Bun
// (Node, workerd) reads no global it lacks.
const WORKER = globalThis.Bun?.isStandaloneExecutable ? "./output-worker.js" : "../session/output-worker.js"

const Reply = Schema.Struct({
  failures: Schema.Array(Schema.Struct({ pointer: Schema.String, reason: Schema.String })),
})
const decodeReply = Schema.decodeUnknownOption(Reply)

// ---------------------------------------------------------------------------------------------------------------------
// The hand-in

/** The model-visible text of a rejected hand-in: every failure, each with where it is and why. */
export function rejection(failures: ReadonlyArray<Failure>) {
  const lines = failures.map((failure) => `- ${where(failure.pointer)}: ${failure.reason}`)
  const text = `The answer does not follow the schema, so it was not accepted. Fix these and call ${NAME} again:\n${lines.join("\n")}${failures.length >= MAX_FAILURES ? "\n- (more problems may follow once these are fixed)" : ""}`
  return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}\n- (list cut short)` : text
}

/**
 * Runs one hand-in. It fails with `REJECTED` when the input does not follow the schema, and also when the check itself
 * fails or passes its deadline: an answer that could not be checked is never accepted. A schema that can be costly
 * (`Validator.isolated`) is checked in a Worker, which is terminated however the check ends, so a slow check holds only
 * this hand-in and never the server's event loop. Any other schema is checked here. On a host without a Worker the
 * runner refuses the turn before its first step (`UNSUPPORTED_HOST`), so a costly check never runs here.
 *
 * The Worker is found from this module's own URL, never from a path that the folder the process runs in could supply.
 * In source this module is session/output.ts, and Bun resolves session/output-worker.js to the .ts beside it. The
 * published dist (packages/core/script/build.ts) builds session/output-worker.js, and this module is session/output.js
 * or, as code shared by several entries, a chunk in chunks/, so session/output-worker.js is one folder up from either.
 * The compiled binary embeds output-worker.js as a second entry of its build (packages/cli/script/build.ts), beside
 * the main entry and its chunks at the root of its files.
 */
export const execute = (check: Check, validator: Validator, input: unknown, sessionID: SessionSchema.ID) =>
  Effect.gen(function* () {
    const failures = isObject(input)
      ? yield* (
          !validator.isolated
            ? Effect.try({ try: () => validator.validate(input), catch: (cause): unknown => cause })
            : check
                .run(
                  new URL(WORKER, import.meta.url),
                  { schema: validator.schema, input },
                  { deadline: check.deadline, decode: decodeReply },
                )
                .pipe(Effect.map((reply): ReadonlyArray<Failure> => reply.failures))
        ).pipe(
          Effect.catch((cause) =>
            cause instanceof WorkerDeadline.Timeout
              ? Effect.logWarning(LATE).pipe(
                  Effect.as([
                    { pointer: "", reason: "could not be checked against the schema within 10 seconds" },
                  ] as ReadonlyArray<Failure>),
                )
              : Effect.logWarning("The structured output validator failed, so the answer was rejected").pipe(
                  Effect.annotateLogs({ cause: cause instanceof Error ? cause.message : String(cause) }),
                  Effect.as([
                    { pointer: "", reason: "could not be checked against the schema" },
                  ] as ReadonlyArray<Failure>),
                ),
          ),
          Effect.annotateLogs({ sessionID }),
        )
      : [{ pointer: "", reason: "must be a JSON object" }]
    if (failures.length > 0) return yield* new Tool.Error({ message: rejection(failures), code: REJECTED })
    return { content: [{ type: "text" as const, text: ACCEPTED_TEXT }], metadata: { structuredOutput: true } }
  })

/** What the hand-in tool is to a call: read-only, safe beside other calls, never asks. */
export const TRAITS = {
  readOnly: true,
  concurrencySafe: true,
  destructive: false,
  openWorld: false,
  requiresUserInteraction: false,
  cancelSiblingsOnFailure: false,
  interruptBehavior: "block",
} as const

/** The traits of the tool that do not depend on the call. */
export const STATIC_TRAITS: ToolTraits.Static = {
  openWorld: false,
  requiresUserInteraction: false,
  cancelSiblingsOnFailure: false,
  interruptBehavior: "block",
}

export interface Progress {
  /** How the latest hand-in of the turn ended; undefined when the turn made none. */
  readonly latest: "accepted" | "rejected" | "failed" | undefined
  /** Responses that handed in an answer that was rejected, and no accepted one beside it. */
  readonly rejected: number
}

/**
 * The stored responses since `since` that hold a hand-in, oldest first. Only these can change the turn's progress, so
 * the others are never decoded. The filter reads the parts of `content`, not the raw JSON, so a reply that names the
 * tool in its text or in another tool's input is not one of them. json_extract raises on a part that is not an object
 * (it reads a string part as JSON text) and json_each raises on data that is not JSON, so both are skipped first: a
 * malformed row is left out instead of failing the turn.
 */
export const handInRows = (db: Database.Interface["db"], sessionID: SessionSchema.ID, since: number) =>
  db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "assistant"),
        gt(SessionMessageTable.seq, since),
        sql`EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(${SessionMessageTable.data}) THEN ${SessionMessageTable.data} ELSE '{}' END, '$.content') WHERE type = 'object' AND json_extract(value, '$.type') = 'tool' AND json_extract(value, '$.name') = ${NAME})`,
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)

/**
 * The turn's hand-ins since `since`, read from the stored rows rather than the model-visible history so that a
 * compaction cannot hide an accepted one. A call cut off by the output limit, interrupted or otherwise unsettled never
 * ran, so it is "failed": it is not an accepted answer and it is not an attempt either. A row that cannot be read
 * counts as nothing, so the turn does not pass on it.
 */
export const progress = Effect.fn("SessionOutput.progress")(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
  since: number,
) {
  const rows = yield* handInRows(db, sessionID, since)
  let latest: Progress["latest"]
  let rejected = 0
  for (const row of rows) {
    const message = yield* SessionHistory.decodeMessageRow(row).pipe(Effect.orElseSucceed(() => undefined))
    if (message?.type !== "assistant") continue
    const calls = message.content.flatMap((part) => (part.type === "tool" && part.name === NAME ? [part] : []))
    if (calls.length === 0) continue
    const outcomes = calls.map((call) =>
      call.state.status === "completed"
        ? ("accepted" as const)
        : call.state.status === "error" && call.state.error.type === REJECTED
          ? ("rejected" as const)
          : ("failed" as const),
    )
    if (outcomes.includes("rejected") && !outcomes.includes("accepted")) rejected++
    latest = outcomes.at(-1)
  }
  return { latest, rejected } satisfies Progress
})
