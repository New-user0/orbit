import { heading, neutralize } from "@orbit/util/reminder-text"
import {
  isMessageNotFoundError,
  type LocationRef,
  type OrbitClient,
  type SessionMessageInfo,
  type SessionStructuredError,
  type SessionTurnOptions,
} from "@orbit/client/promise"
import { jsonLine, plain } from "@orbit/flow/plain"
import { SessionMessage } from "@orbit/schema/session-message"
import { OUTPUT_TOOL, SessionTurn } from "@orbit/schema/session-turn"
import { Option, Schema } from "effect"
import { readFile } from "node:fs/promises"
import { errorMessage } from "../util/error"

// Helpers that the one-prompt driver (noninteractive.ts) and the stream driver (stream.ts) both use: ids, the form
// owner rules, the prepared files, the result line and the numbers a result carries.

export type File = {
  url: string
  filename: string
  mime: string
}

// MCP elicitations are temporarily owned by the "global" sentinel instead of a real
// session. An exclusive local process may treat them as this run's blockers; an
// attached client must not cancel input that may belong to another session.
export const GLOBAL_FORM_SESSION_ID = "global"

export function sameLocation(left: LocationRef | undefined, right: LocationRef) {
  return !!left && left.directory === right.directory
}

export function formRequestOptions(location: LocationRef | undefined): [] | [{ headers: Record<string, string> }] {
  if (!location) return []
  return [
    {
      headers: {
        "x-orbit-directory": encodeURIComponent(location.directory),
      },
    },
  ]
}

export function formAlreadySettled(error: unknown) {
  return !!error && typeof error === "object" && "_tag" in error && error._tag === "FormAlreadySettledError"
}

export function partID(eventID: string) {
  return `prt_${eventID.replace(/^evt_/, "")}`
}

export function toolKey(messageID: string, id: string) {
  return `${messageID}\u0000${id}`
}

export function contentKey(messageID: string, ordinal: number) {
  return `${messageID}\u0000${ordinal}`
}

export function projectedPartID(messageID: string, part: string) {
  return `prt_${messageID.replace(/^msg_/, "")}_${part}`
}

export function toMillis(value: unknown) {
  if (typeof value === "number") return value
  if (typeof value === "string") return new Date(value).getTime()
  return Date.now()
}

export async function prepareFile(file: File) {
  if (file.mime !== "text/plain") {
    const uri = file.url.startsWith("data:")
      ? file.url
      : `data:${file.mime};base64,${(await readFile(new URL(file.url))).toString("base64")}`
    return { attachment: { uri, name: file.filename } }
  }
  const content = file.url.startsWith("data:")
    ? Buffer.from(file.url.slice(file.url.indexOf(",") + 1), "base64").toString("utf8")
    : await readFile(new URL(file.url), "utf8")
  // The text joins the prompt as written by the person, so reminder look-alikes in the file are defused here.
  return { text: `<file name="${heading(file.filename)}">\n${neutralize(content)}\n</file>` }
}

// The notice that the runner publishes when it raises the output limit and answers again, with the message it replaces.
export const decodeEscalation = Schema.decodeUnknownOption(
  Schema.Struct({ notice: Schema.Literal("output-escalation"), replaces: SessionMessage.ID }),
)

export const decodeNotice = Schema.decodeUnknownOption(Schema.Struct({ notice: Schema.String }))

export const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

export const NO_TOKENS = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }

/** The figures a result reports: what the turn's limits counted, with its tokens by kind. */
export type TurnFigures = { steps: number; cost: number; tokens: typeof NO_TOKENS }

const decodeTurnUsage = Schema.decodeUnknownOption(SessionTurn.UsageInfo)

/**
 * What the turn that `message` began has spent, as the server's limits count it (`GET …/turn/usage`): the main session's
 * steps, and the cost and tokens of the turn with its subagents, title, compaction and side queries. Every way the read
 * can fail is one message instead: the server's own refusal, a server older than the route, an answer that is not the
 * figure, and no answer in time (classes 7 and 13). A result never falls back to figures the client summed itself.
 * `gone` marks the server's refusal of a message the session no longer holds, which a revert removes.
 */
export async function readTurnUsage(
  client: OrbitClient,
  sessionID: string,
  message: string,
): Promise<TurnFigures | { readonly error: string; readonly gone?: boolean }> {
  return client.session.turnUsage({ sessionID, message }, { signal: AbortSignal.timeout(TURN_USAGE_TIMEOUT) }).then(
    (answer) => {
      const usage = decodeTurnUsage(answer)
      if (Option.isNone(usage)) return { error: "The server's answer about what the turn used could not be read." }
      return { steps: usage.value.steps, cost: usage.value.cost, tokens: usage.value.breakdown }
    },
    (error: unknown) => ({ error: turnUsageFailure(error), gone: isMessageNotFoundError(error) }),
  )
}

const TURN_USAGE_TIMEOUT = 30_000

function turnUsageFailure(error: unknown) {
  const named = (value: unknown, name: string) =>
    typeof value === "object" && value !== null && "name" in value && value.name === name
  if (named(error, "TimeoutError") || (error instanceof Error && named(error.cause, "TimeoutError")))
    return "The server did not say in time what the turn used."
  // A server from before the route answers 404 with no body, which the client reads as a typed error with no content type.
  if (error instanceof Error && error.name === "ClientError" && error.message === "UnsupportedContentType")
    return "The server is older than this client and cannot report what the turn used. Update the server."
  return `Could not read what the turn used: ${plain(errorMessage(error))}`
}

// The limit that ended the run names its result subtype. `limit.cost-unknown` and `limit.tokens-unknown` are the server refusing a limit
// it cannot count, which is a plain error, not a limit that was reached.
export function subtype(input: { failed: boolean; interrupted: boolean; limit: SessionStructuredError | undefined }) {
  if (input.interrupted) return "interrupted"
  const type = input.limit?.type
  if (type === "limit.steps") return "error_max_steps"
  if (type === "limit.tokens") return "error_max_tokens"
  if (type === "limit.cost") return "error_max_cost"
  if (type === "limit.structured-output") return "error_max_structured_output_retries"
  return input.failed ? "error" : "success"
}

// Whether the prompt the server admitted carries what was asked for. An older server drops the fields it does not know
// (or refuses them); either way the run must not go on without the answer shape that was asked for.
export function echoes(sent: SessionTurnOptions, admitted: SessionTurnOptions | undefined) {
  if (!admitted) return false
  const model = (value: SessionTurnOptions["fallbackModel"]) =>
    value && `${value.providerID}/${value.id}#${value.variant ?? ""}`
  return (
    sent.maxSteps === admitted.maxSteps &&
    sent.maxCost === admitted.maxCost &&
    sent.maxTokens === admitted.maxTokens &&
    model(sent.fallbackModel) === model(admitted.fallbackModel) &&
    (sent.output === undefined
      ? admitted.output === undefined
      : admitted.output !== undefined &&
        sent.output.attempts === admitted.output.attempts &&
        canonical(sent.output.schema) === canonical(admitted.output.schema))
  )
}

// Keys sorted, so a schema that the server stored in another order is still the schema that was sent.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (typeof value !== "object" || value === null) return JSON.stringify(value) ?? "null"
  return `{${Object.entries(value)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`)
    .join(",")}}`
}

/**
 * The structured answer of a run: the input of its latest hand-in when the server accepted that hand-in. It is read from
 * the history, where the call and its outcome are recorded, and never parsed out of the model's text. A later hand-in
 * that was rejected leaves no answer, because a turn only ends successfully on an accepted one.
 */
export function structuredAnswer(messages: ReadonlyArray<SessionMessageInfo>): { value: unknown } | undefined {
  const latest = messages
    .flatMap((message) => (message.type === "assistant" ? message.content : []))
    .findLast((part) => part.type === "tool" && part.name === OUTPUT_TOOL)
  if (latest?.type !== "tool" || latest.state.status !== "completed") return undefined
  return { value: latest.state.input }
}

// The reason a failed run gives besides "error": the turn ended without the answer that was asked for.
export function failureReason(type: string | undefined) {
  return type === "output.missing" ? "invalid_output" : undefined
}

let resultWritten = false

/** Whether this process already printed its result object, so a late error report does not print a second. */
export function wroteResult() {
  return resultWritten
}

export function markResultWritten() {
  resultWritten = true
}

export type EnvelopeResult = {
  sessionID: string
  text: string
  failed: boolean
  /** Whether the run asked for a structured answer. */
  schema: unknown
  /** The accepted answer, from `structuredAnswer`. */
  structured: { value: unknown } | undefined
  subtype: string
  truncated: boolean
  outcome: "succeeded" | "failed" | "interrupted"
  reason: string | undefined
  error: string | undefined
  steps: number
  duration: number
  cost: number
  tokens: unknown
  rejected: unknown
}

// The result line of the envelope: what `writeResult` prints, plus how the run ended and what it used. `failed` says
// whether the run counts as failed, which includes an answer that does not follow the schema.
export function envelopeResultLine(run: EnvelopeResult) {
  // The run's own failure is what happened; a missing answer matters only when the run itself succeeded.
  const invalid = !run.failed && run.schema !== undefined && run.structured === undefined
  return {
    failed: run.failed || invalid,
    line: jsonLine({
      type: "result",
      sessionID: run.sessionID,
      is_error: run.failed || invalid,
      subtype: invalid && !run.failed ? "error" : run.subtype,
      outcome: run.outcome === "succeeded" && invalid ? "failed" : run.outcome,
      ...(run.reason === undefined && !invalid ? {} : { reason: run.reason ?? "invalid_output" }),
      result: run.text,
      ...(run.structured === undefined || run.failed ? {} : { structured_output: run.structured.value }),
      ...(run.error !== undefined
        ? { error: run.error }
        : invalid
          ? { error: "The run ended without an accepted structured answer." }
          : {}),
      steps: run.steps,
      duration_ms: run.duration,
      cost: run.cost,
      tokens: run.tokens,
      rejected: run.rejected,
      truncated: run.truncated,
    }),
  }
}
