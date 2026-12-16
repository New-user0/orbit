import { Service, type Endpoint } from "@orbit/client/effect/service"
import { Orbit, type JsonValue, type OrbitClient, type SessionMessageAssistantTool } from "@orbit/client/promise"
import { body, jsonLine, plain, progress } from "@orbit/flow/plain"
import { FSUtil } from "@orbit/util/fs-util"
import { EOL } from "node:os"
import path from "node:path"
import { readStdin } from "../util/io"
import { ServerConnection } from "../services/server-connection"
import { parseSessionTargetModel, resolveSessionTarget, type SessionTarget } from "../session-target"
import { toolInlineInfo, toolOutputText } from "@orbit/tui/mini/tool"
import { envelopeResultLine, markResultWritten } from "./format"
import { runNonInteractivePrompt, wroteResult } from "./noninteractive"
import { runStream } from "./stream"
import { UI } from "./ui"
import { Env } from "../env"
import { errorMessage } from "../util/error"
import { readInputFile } from "../util/input-file"
import { printModeNotice } from "../util/managed-bypass"
import { ORBIT_VERSION } from "../version"
import type { Requested } from "../permission-flags"
import {
  AUTO_NOTICE,
  readMode,
  refuseAsRoot,
  restoreMode,
  selectLaunchMode,
  type Selection,
} from "../permission-launch"
import type { Permission } from "@orbit/schema/permission"

export type RunCommandInput = {
  server: ServerConnection.Resolved
  message: string[]
  continue?: boolean
  session?: string
  /** `session` came from --resume: it must exist already, and a miss never creates it. */
  mustExist?: boolean
  fork?: boolean
  model?: string
  agent?: string
  format: "default" | "json" | "stream-json" | "result"
  /** The schema the final answer must follow, handed to the server as `turn.output`. */
  jsonSchema?: { readonly [key: string]: JsonValue }
  /** How many responses may hand in a non-matching answer; the server's default when absent. */
  attempts?: number
  file: string[]
  title?: string
  thinking?: boolean
  maxSteps?: number
  maxCost?: number
  maxTokens?: number
  fallbackModel?: string
  /** The permission modes the launch's flags ask for (`requested` in permission-flags.ts). */
  mode?: Requested
  /** An earlier run of the same launch printed the `--auto` notice already (`orb loop`). */
  quiet?: boolean
  /** `orb -p`: init and result lines, the enriched result, and the schema text mode. `orb run --format` has none. */
  envelope?: boolean
  /** With the stream-json envelope: text, reasoning and tool input fragments as they stream. */
  partial?: boolean
  /** With the text format: tool output bodies and a usage line per step. */
  verbose?: boolean
  /** With stream input: ask for a label after each finished batch of tool calls (`--tool-labels`). */
  labels?: boolean
  /** With stream input: ask for a suggestion after each result (`--prompt-suggestions`). */
  suggestions?: boolean
  /** `--input-format stream-json`: standard input is a stream of JSON inputs, answered with the envelope of lines. */
  stream?: boolean
}

type FilePart = {
  url: string
  filename: string
  mime: string
}

type Prepared = {
  directory?: string
  message: string
  files: FilePart[]
}

type ExecutionOptions = {
  root?: string
  directory?: string
  useServerDirectory?: boolean
  variant?: string
  attached?: boolean
  compatibility?: "v1"
}

class RunTargetError extends Error {
  constructor(
    message: string,
    readonly sessionID?: string,
  ) {
    super(message)
  }
}

const ATTACH_FILE_MAX_BYTES = 10 * 1024 * 1024
const REPORT_TIMEOUT = 60_000

// The restores of the runs still going. SIGINT and SIGTERM interrupt the command, whose process exits as soon as it
// ends, so a command waits for these before it ends (`settleModes`).
const restores = new Set<() => Promise<void>>()

/** Puts back the mode of every run still going, for a command that is ending before its run did. */
export const settleModes = () => Promise.all(Array.from(restores, (restore) => restore())).then(() => undefined)

export function runNonInteractive(input: RunCommandInput) {
  return runNonInteractiveWithOptions(input, {})
}

/** @internal Used only by the V1 command boundary. */
export function runNonInteractiveWithOptions(input: RunCommandInput, options: ExecutionOptions) {
  return run(input, options).catch((error) => reportRunError(input, errorMessage(error)))
}

async function run(input: RunCommandInput, options: ExecutionOptions) {
  if (input.fork && !input.continue && !input.session) fail("--fork requires --continue, --session or --resume")
  // The process's own folder, never the one PWD names (class 3).
  const root = options.root ?? process.cwd()
  const local = localDirectory(root)
  const directory = options.useServerDirectory ? undefined : (options.directory ?? local)
  // Stream input leaves standard input to the protocol, and needs no message: the first one may come down the stream.
  const message = input.stream
    ? (formatMessage(input.message) ?? "")
    : mergeInput(formatMessage(input.message), process.stdin.isTTY ? undefined : await readStdin())
  if (!input.stream && !message?.trim()) fail("You must provide a message")
  if (!input.stream && contextCommand(message) && input.file.length > 0)
    fail("/context takes no --file: it reports the session's context and sends nothing")
  if (!input.stream && costCommand(message) && input.file.length > 0)
    fail("/cost takes no --file: it reports the session's cost and sends nothing")
  const files = await Promise.all(input.file.map((file) => prepareFile(file, root)))
  const prepared = { directory, message: message ?? "", files }
  return execute(input, prepared, input.server.endpoint, options, root)
}

async function execute(
  input: RunCommandInput,
  prepared: Prepared,
  endpoint: Endpoint,
  options: ExecutionOptions,
  root: string,
) {
  const client = Orbit.make({
    baseUrl: endpoint.url,
    headers: Service.headers(endpoint),
    // Bun's default five-minute deadline terminates the event stream used by long-running sessions.
    fetch: ((request: RequestInfo | URL, init?: RequestInit) =>
      fetch(request, { ...init, timeout: false } as BunFetchRequestInit)) as typeof fetch,
  })
  const explicit = parseRunModel(input.model)
  const fallback =
    input.fallbackModel === "default"
      ? await defaultFallback(client, prepared.directory)
      : parseSessionTargetModel(input.fallbackModel)
  // Switching to the model that is overloaded helps nothing, so the run is refused before anything is sent.
  if (fallback && explicit && fallback.providerID === explicit.model.providerID && fallback.id === explicit.model.modelID)
    fail(
      `--fallback-model names the same model as --model (${plain(`${fallback.providerID}/${fallback.id}`)}); choose a different fallback model`,
    )
  const turn =
    input.maxSteps === undefined &&
    input.maxCost === undefined &&
    input.maxTokens === undefined &&
    !fallback &&
    input.jsonSchema === undefined
      ? undefined
      : {
          ...(input.maxSteps === undefined ? {} : { maxSteps: input.maxSteps }),
          ...(input.maxCost === undefined ? {} : { maxCost: input.maxCost }),
          ...(input.maxTokens === undefined ? {} : { maxTokens: input.maxTokens }),
          ...(fallback ? { fallbackModel: fallback } : {}),
          ...(input.jsonSchema === undefined
            ? {}
            : {
                output: {
                  schema: input.jsonSchema,
                  ...(input.attempts === undefined ? {} : { attempts: input.attempts }),
                },
              }),
        }
  const notice = (text: string) => printModeNotice(text, input.format, input.envelope)
  const target = await resolveSessionTarget({
    client,
    location: prepared.directory ? { directory: prepared.directory } : undefined,
    continue: input.continue,
    session: input.session,
    mustExist: input.mustExist,
    fork: input.fork,
    model: explicit
      ? { providerID: explicit.model.providerID, id: explicit.model.modelID, variant: explicit.variant }
      : undefined,
    agent: input.agent,
    environment: input.server.service ? Env.session() : undefined,
    mode: input.mode ? { requested: input.mode, notice } : undefined,
    prepare: async (next) => {
      const selected =
        next.model ??
        (options.variant
          ? await client.model
              .default({ location: { directory: next.location.directory } })
              .then((result) => result.data)
          : undefined)
      const model = selected
        ? {
            providerID: selected.providerID,
            id: selected.id,
            variant: options.variant ?? ("variant" in selected ? selected.variant : undefined),
          }
        : undefined
      if ((options.variant ?? explicit?.variant) && !model)
        throw new RunTargetError("Cannot select a variant before selecting a model", next.session?.id)
      return { model, agent: next.agent }
    },
  }).catch((error) => {
    if (!(error instanceof RunTargetError)) throw error
    reportRunError(input, error.message, error.sessionID)
    return undefined
  })
  if (!target) return
  // `/context` reports the session the run resolved and sends nothing to the model. Stream input reads its own lines.
  if (!input.stream && contextCommand(prepared.message)) return printContext(input, client, target.session.id)
  if (!input.stream && costCommand(prepared.message))
    return printCost(input, client, { id: target.session.id, location: target.location })
  // The restore is registered before anything is selected, so a failure or a signal that comes once the selection was
  // sent puts the session back too.
  const launch = launchMode(input, client, target, notice)
  restores.add(launch.restore)
  try {
    const mode = await launch.apply()
    const model = target.model ? { providerID: target.model.providerID, modelID: target.model.id } : undefined
    const variant = target.model?.variant
    if (!target.resume && input.title !== undefined) {
      await client.session.update({
        sessionID: target.session.id,
        title: input.title || prepared.message.slice(0, 50) + (prepared.message.length > 50 ? "..." : ""),
      })
    }

    // The model of the init line is the one the run asks for, or the default of the folder when it asks for none.
    const initModel =
      input.envelope && input.format === "stream-json"
        ? (model ??
          (await client.model
            .default({ location: { directory: target.location.directory } })
            .then((result) =>
              result.data ? { providerID: result.data.providerID, modelID: result.data.id } : undefined,
            )
            .catch(() => undefined)))
        : undefined
    if (input.stream && input.envelope) {
      process.exitCode = await runStream({
        client,
        sessionID: target.session.id,
        location: target.location,
        agent: target.agent,
        model,
        variant,
        thinking: input.thinking ?? false,
        partial: input.partial,
        labels: input.labels,
        suggestions: input.suggestions,
        jsonSchema: input.jsonSchema,
        turn,
        // Each prompt the stream admits selects the run's mode again: the server undoes it when a busy period ends.
        reselect: mode.reselect,
        attached: options.attached ?? true,
        envelope: {
          cwd: target.location.directory,
          agent: target.agent,
          model: initModel ? `${initModel.providerID}/${initModel.modelID}` : undefined,
          version: ORBIT_VERSION,
          permissionMode: mode.state?.mode,
        },
        first: prepared.message.trim() ? { message: prepared.message, files: prepared.files } : undefined,
        // A terminal is not a stream of inputs: the message on the command line is then the only input.
        stdin: process.stdin.isTTY ? undefined : process.stdin,
        resolveFile: (value) => (value.startsWith("data:") ? dataFile(value) : prepareFile(value, root)),
      }).catch((error) => {
        reportRunError(input, errorMessage(error), target.session.id)
        return 1
      })
      return
    }
    await runNonInteractivePrompt({
      client,
      sessionID: target.session.id,
      location: target.location,
      message: prepared.message,
      files: prepared.files,
      agent: target.agent,
      model,
      variant,
      thinking: input.thinking ?? false,
      format: input.format,
      envelope: input.envelope
        ? {
            cwd: target.location.directory,
            agent: target.agent,
            model: initModel ? `${initModel.providerID}/${initModel.modelID}` : undefined,
            version: ORBIT_VERSION,
            permissionMode: mode.state?.mode,
          }
        : undefined,
      partial: input.partial,
      verbose: input.verbose,
      jsonSchema: input.jsonSchema,
      turn,
      attached: options.attached ?? true,
      compatibility: options.compatibility,
      renderTool: (part) => renderTool(part, target.location.directory, input.verbose),
      renderToolError: (part) => renderToolError(part, target.location.directory),
    }).catch((error) => reportRunError(input, errorMessage(error), target.session.id))
  } finally {
    // A signal during this restore waits for it too, so the entry goes only once it has ended.
    await launch.restore()
    restores.delete(launch.restore)
  }
}

/**
 * Puts the session in the mode the launch asks for (`apply`) and prints what a person should know about it. A session the
 * run made was created in that mode already. A session that exists gets a selection with `scope: "run"`, which the server
 * undoes when the busy period after it ends, and `restore` ends the launch and puts the session back as it was before the
 * run unless another client changed it in between. A fork is a new session, so it is not put back.
 */
function launchMode(
  input: RunCommandInput,
  client: OrbitClient,
  target: SessionTarget,
  notice: (text: string) => void,
) {
  const sessionID = target.session.id
  const requested = input.mode && (input.mode.candidates.length > 0 || input.mode.allowBypass) ? input.mode : undefined
  const scope = target.resume && !input.fork ? "run" : undefined
  const run = {
    ended: false,
    before: undefined as Awaited<ReturnType<typeof readMode>> | undefined,
    selections: [] as Selection[],
    restored: undefined as Promise<void> | undefined,
  }
  // Every selection of the run goes out here. Once the run has ended (`restore` ends it first) nothing more is sent, and
  // the selection never answers, since the command is ending; before that, each one is kept with the state to put back.
  // So the restore sees every selection that can still change the session, whatever the run was waiting for when it
  // ended: the read before it, the root guard's read, an answer, or the next prompt of a stream (class 8).
  const select = (body: { readonly mode: Permission.Mode; readonly allow_bypass?: true }) => {
    if (run.ended) return new Promise<never>(() => {})
    const answer = client.session.permissionMode.set({ sessionID, ...body, ...(scope ? { scope } : {}) })
    if (run.before) run.selections.push({ mode: body.mode, before: run.before, answer })
    return answer
  }
  return {
    apply: async () => {
      run.before = requested && scope ? await readMode(client, sessionID) : undefined
      const selected =
        requested && target.resume
          ? await selectLaunchMode({
              requested,
              current: () => client.session.permissionMode.get({ sessionID }),
              select,
              notice,
            })
          : undefined
      // Read once the mode is applied, for the init line and the notice of a configured mode that could not start. A
      // launch that asked for a mode stops when the server cannot say which one is in force.
      const state = requested
        ? await readMode(client, sessionID)
        : await client.session.permissionMode.get({ sessionID }).catch(() => undefined)
      // A session this run made was created before the server could say it refuses bypass as root.
      if (requested && state) refuseAsRoot(requested, state)
      // Only when `--auto` took effect: a refused bypass has said already that the flag is ignored.
      if (input.mode?.auto && state?.mode === "bypass" && !input.quiet) notice(AUTO_NOTICE)
      if (!target.resume && state?.notice) notice(state.notice)
      return {
        state,
        reselect:
          run.before && selected
            ? () =>
                select({ mode: selected, ...(requested?.allowBypass ? { allow_bypass: true as const } : {}) }).then(
                  () => undefined,
                )
            : undefined,
      }
    },
    restore: () => {
      run.ended = true
      run.restored ??= restoreMode({ client, sessionID, selections: run.selections, limit: REPORT_TIMEOUT })
      return run.restored
    },
  }
}

/** Whether the message is `/context`; anything after the command is ignored, as the reference ignores it. */
function contextCommand(message: string | undefined) {
  return message?.trim().split(/\s+/)[0] === "/context"
}

/**
 * Prints the context usage report in the format the run asked for: the Markdown text, the text as the result of one
 * result line, or the payload as one `context_usage` line. A refusal goes out as any run error does, and exits 1.
 */
async function printContext(input: RunCommandInput, client: OrbitClient, sessionID: string) {
  const { contextMarkdown, contextUsageLine, readContextUsage } = await import("./context-report")
  const answer = await readContextUsage(client, sessionID, REPORT_TIMEOUT)
  if ("error" in answer) return reportRunError(input, answer.error, sessionID)
  if (answer.dropped.length > 0)
    UI.println(`Left out context usage entries this client could not read: ${plain(answer.dropped.join(", "))}`)
  printLocalCommand(input, sessionID, contextMarkdown(answer.info), contextUsageLine(sessionID, answer.info))
}

/** Whether the message is `/cost` or its alias `/usage`; anything after the command is ignored. */
function costCommand(message: string | undefined) {
  const word = message?.trim().split(/\s+/)[0]
  return word === "/cost" || word === "/usage"
}

/** Prints the whole session's cost: the text block, the text as the result of one result line, or one `cost` line. */
async function printCost(
  input: RunCommandInput,
  client: OrbitClient,
  session: { readonly id: string; readonly location: { readonly directory: string } },
) {
  const { costLine, costText, readCatalog, readSessionCost } = await import("./cost-report")
  const sessionID = session.id
  const answer = await readSessionCost(client, sessionID, REPORT_TIMEOUT)
  if ("error" in answer) return reportRunError(input, answer.error, sessionID)
  if (answer.dropped.length > 0)
    UI.println(`Left out cost rows this client could not read: ${plain(answer.dropped.join(", "))}`)
  const models = await readCatalog(client, session.location, REPORT_TIMEOUT, input)
  printLocalCommand(input, sessionID, costText(answer.info, models), costLine(sessionID, answer.info))
}

/**
 * Writes what a command answered locally, with nothing sent to the model: the text, the text as the result of one result
 * line (the stream-json envelope's too), or the structured line that `--format json` prints.
 */
function printLocalCommand(input: RunCommandInput, sessionID: string, text: string, structured: string) {
  if (input.format === "json" || (input.format === "stream-json" && !input.envelope)) {
    process.stdout.write(structured + EOL)
    return
  }
  if (input.format !== "result" && !(input.envelope && input.format === "stream-json")) {
    process.stdout.write(text + EOL)
    return
  }
  const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
  markResultWritten()
  process.stdout.write(
    (input.envelope
      ? envelopeResultLine({
          sessionID,
          text,
          failed: false,
          schema: undefined,
          structured: undefined,
          subtype: "success",
          truncated: false,
          outcome: "succeeded",
          reason: undefined,
          error: undefined,
          steps: 0,
          duration: 0,
          cost: 0,
          tokens,
          rejected: [],
        }).line
      : jsonLine({
          type: "result",
          sessionID,
          is_error: false,
          subtype: "success",
          result: text,
          usage: { steps: 0, cost: 0, tokens },
          truncated: false,
        })) + EOL,
  )
}

export function mergeInput(message: string | undefined, piped: string | undefined) {
  if (!message) return piped || undefined
  if (!piped) return message
  return message + "\n" + piped
}

export function formatMessage(message: string[]) {
  // Quotes keep word boundaries between several arguments; a single argument is the prompt as typed.
  if (message.length === 1) return message[0] || undefined
  const value = message.map((part) => (part.includes(" ") ? `"${part.replace(/"/g, '\\"')}"` : part)).join(" ")
  return value || undefined
}

function localDirectory(root: string) {
  try {
    process.chdir(root)
    return process.cwd()
  } catch {
    fail(`Failed to change directory to ${root}`)
  }
}

/** `--fallback-model default`: the configured default model of the run's folder, which must exist. */
async function defaultFallback(client: OrbitClient, directory: string | undefined) {
  const model = await client.model
    .default(directory === undefined ? {} : { location: { directory } })
    .then((result) => result.data)
  if (!model) fail("--fallback-model default names the configured default model, and none is configured")
  return { providerID: model.providerID, id: model.id }
}

export function parseRunModel(value?: string) {
  const ref = parseSessionTargetModel(value)
  if (!ref) return
  return {
    model: { providerID: ref.providerID, modelID: ref.id },
    variant: ref.variant,
  }
}

async function prepareFile(input: string, directory: string): Promise<FilePart> {
  const read = await readInputFile(input, directory, ATTACH_FILE_MAX_BYTES).catch((error: Error) =>
    fail(`Cannot attach a file: ${error.message}`),
  )
  const detected = FSUtil.mimeType(read.file)
  const text = read.bytes.toString("utf8")
  const mime =
    detected.startsWith("image/") || detected === "application/pdf"
      ? detected
      : !isBinaryContent(read.bytes) && Buffer.from(text, "utf8").equals(read.bytes)
        ? "text/plain"
        : detected
  return {
    url: `data:${mime};base64,${read.bytes.toString("base64")}`,
    filename: path.basename(read.file),
    mime,
  }
}

function isBinaryContent(bytes: Uint8Array) {
  if (bytes.length === 0) return false
  if (bytes.includes(0)) return true
  return bytes.reduce((count, byte) => count + Number(byte < 9 || (byte > 13 && byte < 32)), 0) / bytes.length > 0.3
}

async function renderTool(part: SessionMessageAssistantTool, directory: string, verbose?: boolean) {
  const info = toolInlineInfo(part, directory)
  // --verbose also prints what the tool returned, which a block already shows as its body.
  const output =
    verbose && info.mode !== "block" && part.state.status === "completed"
      ? toolOutputText(part.name, part.state.content).trim()
      : ""
  if (info.mode === "block") {
    UI.empty()
    UI.println(UI.Style.TEXT_NORMAL + info.icon, UI.Style.TEXT_NORMAL + progress(info.title))
    if (info.body?.trim()) UI.println(body(info.body))
    UI.empty()
    return
  }
  UI.println(
    UI.Style.TEXT_NORMAL + info.icon,
    UI.Style.TEXT_NORMAL + progress(info.title),
    info.description ? UI.Style.TEXT_DIM + progress(info.description) + UI.Style.TEXT_NORMAL : "",
  )
  // A lone carriage return would overwrite the line before it on a terminal, so it breaks the line instead.
  if (output)
    UI.println(
      body(output.replace(/\r\n?/g, "\n"))
        .split("\n")
        .map((line) => `  ${line}`)
        .join(EOL),
    )
}

async function renderToolError(part: SessionMessageAssistantTool, directory: string) {
  const info = toolInlineInfo(part, directory)
  UI.println(UI.Style.TEXT_NORMAL + "✗", UI.Style.TEXT_NORMAL + `${progress(info.title)} failed`)
}

/** @internal Used by the V1 command boundary before a Session exists. */
export function reportRunError(
  input: Pick<RunCommandInput, "format" | "envelope">,
  message: string,
  sessionID?: string,
) {
  process.exitCode = 1
  if (input.format === "result" || (input.envelope && input.format === "stream-json")) {
    if (wroteResult()) return
    process.stdout.write(
      jsonLine({
        type: "result",
        sessionID: sessionID ?? "",
        is_error: true,
        subtype: "error",
        ...(input.envelope ? { outcome: "failed", reason: "error" } : {}),
        result: "",
        error: message,
        ...(input.envelope
          ? {
              steps: 0,
              duration_ms: 0,
              cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              rejected: [],
            }
          : {
              usage: { steps: 0, cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } },
            }),
        truncated: false,
      }) + "\n",
    )
    return
  }
  if (input.format === "json" || input.format === "stream-json") {
    process.stdout.write(
      jsonLine({
        type: "error",
        timestamp: Date.now(),
        sessionID: sessionID ?? "",
        subtype: "error",
        error: { type: "unknown", message },
      }) + "\n",
    )
    return
  }
  UI.error(message)
}

// A `data:` URL from a `user` line, which carries its own bytes. Only the base64 form is read, and the same size limit
// as a file applies.
async function dataFile(value: string): Promise<FilePart> {
  const comma = value.indexOf(",")
  const header = comma === -1 ? "" : value.slice(5, comma)
  if (!header.endsWith(";base64")) fail("A data URL file must be base64 encoded: data:<type>;base64,<data>")
  if (value.length > Math.ceil((ATTACH_FILE_MAX_BYTES * 4) / 3) + comma + 4)
    fail("Cannot attach a file larger than 10 MiB")
  return { url: value, filename: "attachment", mime: header.split(";")[0] || "text/plain" }
}

function fail(message: string): never {
  throw new Error(message)
}
