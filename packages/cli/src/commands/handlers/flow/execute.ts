import { Orbit, type OrbitClient } from "@orbit/client"
import { Service } from "@orbit/client/effect/service"
import { json, jsonLine, plain, progress } from "@orbit/flow/plain"
import { Cause, Effect, Option, Schema } from "effect"
import { errorReported } from "effect/Runtime"
import { EOL } from "node:os"
import path from "node:path"
import { ServerConnection } from "../../../services/server-connection"
import { directory, requireTrust, trustedProject } from "../../../util/trust"

export { directory }

/** The server a flow command asks about trust and runs its agents on, as `--server`, `--standalone` and `--trust` pick it. */
export const connect = Effect.fn("cli.flow.connect")(function* (input: {
  readonly server: Option.Option<string>
  readonly standalone: boolean
  readonly trust: boolean
}) {
  const server = yield* ServerConnection.resolve({
    server: Option.getOrUndefined(input.server),
    standalone: input.standalone,
    trust: input.trust,
  })
  return Orbit.make({ baseUrl: server.endpoint.url, headers: Service.headers(server.endpoint) })
})

/**
 * The run store of the folder the command runs in, opened once `requireTrust` let the folder through. It is found from
 * the files no higher than the project's folder as the server resolved it, which is the folder the trust decision covers,
 * so a store in a folder above that one is never opened (`Git.holder`, class 3).
 */
export const runStore = Effect.fn("cli.flow.store")(function* (client: OrbitClient) {
  const project = yield* trustedProject(client, directory())
  const { openStore } = yield* Effect.promise(() => import("@orbit/flow"))
  return yield* Effect.tryPromise({
    try: () => openStore(directory(), project?.directory ?? directory()),
    catch: (cause) => cause,
  })
})

/**
 * Every `orb flow` command and `orb eval` hands its whole handler to this, as `Effect.fn` passes it the handler's effect
 * and input, so a workflow, suite or run store that leads to a network share (`Store.ShareError`, class 6) stops the
 * command the same way at every door, wherever in it the refusal came from, as a failure or as a defect. The refusal
 * itself comes before anything opens the share; this only says why. It says it once on stderr, as one line through
 * `plain` with no stack and no colour, whatever the format, so a program that reads stderr when a command fails, such as
 * the VS Code Runs view, gets the reason too. Under `--format json` the typed JSON error goes to stdout as well (classes
 * 9 and 13). The command exits with status 1. A run with `--auto` that the server's root guard stops before its first
 * node (`EnvironmentStop`) is reported the same way, as the JSON error of type `environment`. Any other failure goes on
 * as it was.
 */
export function refuseShares<A, E, R>(effect: Effect.Effect<A, E, R>, input: Readonly<Record<string, unknown>>) {
  return effect.pipe(
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        const error = Cause.squash(cause)
        const { EnvironmentStop, Store } = yield* Effect.promise(() => import("@orbit/flow"))
        const typed =
          error instanceof Store.ShareError
            ? { type: "share", path: error.path, message: error.message }
            : error instanceof EnvironmentStop
              ? { type: error.type, message: error.message }
              : undefined
        if (typed === undefined) return yield* Effect.failCause(cause)
        process.stderr.write(`${plain(typed.message)}${EOL}`)
        if (input.format === "json") process.stdout.write(`${jsonLine({ type: "error", error: typed })}${EOL}`)
        return yield* Effect.fail(new Reported())
      }),
    ),
  )
}

// A failure that the command has already reported, so the CLI prints nothing more for it.
class Reported extends Error {
  override readonly [errorReported] = false
}

// Shared by `orb flow run` and `orb flow resume`: load the workflow file and drive the run on the server `connect` gave.
export const execute = Effect.fn("cli.flow.execute")(function* (
  client: OrbitClient,
  input: {
    readonly trust: boolean
    readonly auto: boolean
    readonly model: Option.Option<string>
    readonly maxCost: Option.Option<number>
    readonly maxTokens: Option.Option<number>
    readonly file: string
    readonly input?: Readonly<Record<string, unknown>>
    readonly resume?: string
  },
) {
  const { run, workflowBypass } = yield* Effect.promise(() => import("@orbit/flow"))
  const file = path.resolve(directory(), input.file)
  // Before the workflow is loaded, so that a refusal that says no work was done comes before any code of the file runs.
  // It holds the folder that holds the file to the trust the file needs as well, which can be another project's than the
  // folder of the run. For a resumed run the file is the one the repository's run store names.
  const trust = yield* trustOptions(file, "workflow")
  yield* requireTrust(client, directory(), { grant: input.trust, ...trust })
  const project = yield* trustedProject(client, directory())
  const workflow = yield* Effect.tryPromise({ try: () => load(file), catch: (cause) => cause })
  // Whether a node can start in bypass, so that a run on a root server stops before its first node only then.
  const bypass = yield* Effect.tryPromise({ try: () => workflowBypass(file), catch: (cause) => cause })
  const result = yield* Effect.tryPromise({
    try: () =>
      run({
        client,
        workflow,
        file,
        directory: directory(),
        trusted: project !== undefined,
        project,
        input: input.input,
        resume: input.resume,
        permissions: input.auto ? "auto" : "reject",
        bypass,
        model: Option.getOrUndefined(input.model),
        budget:
          Option.isSome(input.maxCost) || Option.isSome(input.maxTokens)
            ? { maxCost: Option.getOrUndefined(input.maxCost), maxTokens: Option.getOrUndefined(input.maxTokens) }
            : undefined,
        log: (line) => process.stderr.write(`${progress(line)}\n`),
      }),
    catch: (cause) => cause,
  })
  if (result.status === "failed") process.exitCode = 1
  // 2 means the run needs a person: it paused at a gate rather than failing. The person decides on what the workflow
  // says at the gate, so the text goes through `plain`, and cannot hide itself with a carriage return or an escape.
  if (result.status === "waiting") {
    process.exitCode = 2
    process.stderr.write(
      [
        "",
        `${result.id} is waiting for a decision:`,
        ...(result.waiting ?? []).map((item) => `  ${plain(item.gate)}: ${plain(item.message)}`),
        "",
        `Approve with \`orb flow approve ${result.id} <gate>\` (or add --reject), then run \`orb flow resume ${result.id}\`.`,
        "",
      ].join("\n"),
    )
  }
  // The result is keyed by node ID, and the IDs are text from the workflow file. JSON for programs, escaped by `json`.
  if (result.output !== undefined) process.stdout.write(`${json(result.output)}\n`)
})

/**
 * What a workflow or suite file asks of its folder's trust before the command loads it, as `requireTrust` takes it. A
 * module is imported, which runs the code in it, so it needs a trusted folder whatever the folder holds back. A YAML or
 * JSON file is only read, which runs nothing, but a run of it carries out three things on the file's own account. It
 * executes the shell commands that its check nodes, verify nodes and suite tasks define, which no permission rule is
 * asked about. It runs the agents of its nodes in the bypass permission mode where they set `permissions` to `auto` and the
 * person passed `--auto`. And it
 * runs nodes as the agents it names, in the `agent` of a node, of a team member or of a `judge`, whose own rules are added
 * after the user's global rules and win. The last two settle the user's own rules in the file's favour. And it runs the
 * models it picks, in the `model` of a node, of a team member or of a `judge`, in its fallback models and in a suite's
 * `models`, and the attempts it asks for, which replace the `--model` the person passed and spend on what the person did
 * not choose. A file that defines any of the four needs a trusted folder as well. One that defines none keeps the check
 * that `orb run` has.
 */
export const trustOptions = Effect.fn("cli.flow.trustOptions")(function* (file: string, kind: "workflow" | "suite") {
  const {
    importsModule,
    requireLocal,
    suiteAgents,
    suiteCommands,
    suiteModels,
    workflowAgents,
    workflowApprovals,
    workflowCommands,
    workflowModels,
  } = yield* Effect.promise(() => import("@orbit/flow"))
  // A module is read by none of the listers, so a file on a share is refused here for every kind of file, before the trust
  // question asks about the folder that holds it.
  yield* Effect.try({
    try: () => requireLocal(file, kind === "workflow" ? "Workflow file" : "Eval suite"),
    catch: (cause) => cause,
  })
  const defines = yield* Effect.tryPromise({
    try: async () => ({
      file,
      commands: await (kind === "workflow" ? workflowCommands(file) : suiteCommands(file)),
      // A suite has no `permissions` to set: each of its tasks runs as a verify node that passes none on.
      approvals: kind === "workflow" ? await workflowApprovals(file) : [],
      // A suite names an agent only as the `judge` of a task.
      agents: await (kind === "workflow" ? workflowAgents(file) : suiteAgents(file)),
      // The models a file picks replace the person's `--model`, so they are held back like the config's `model`.
      models: await (kind === "workflow" ? workflowModels(file) : suiteModels(file)),
    }),
    catch: (cause) => cause,
  })
  return { imports: importsModule(file) ? file : undefined, defines }
})

/** `key=value` pairs, or a JSON object, merged in order. */
export function parseInput(values: ReadonlyArray<string>) {
  return Object.fromEntries(
    values.flatMap((value) => {
      const json = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))(
        value,
      )
      if (Option.isSome(json)) return Object.entries(json.value)
      const separator = value.indexOf("=")
      if (separator <= 0) throw new Error(`--input must be key=value or a JSON object, got ${value}`)
      return [[value.slice(0, separator), value.slice(separator + 1)]]
    }),
  )
}

export async function load(file: string) {
  const { loadWorkflow } = await import("@orbit/flow")
  return loadWorkflow(file)
}
