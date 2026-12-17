import { Service, type Endpoint } from "@orbit/client/effect/service"
import { ClientError, Orbit, type OrbitClient } from "@orbit/client/promise"
import type { MiniFrontendInput } from "@orbit/tui/mini"
import { setTimeout } from "node:timers/promises"
import { readStdin } from "./util/io"
import { createMiniHost, INTERACTIVE_INPUT_ERROR, usingInteractiveStdin } from "./mini-host"
import {
  findSession,
  latestSessionOf,
  parseSessionTargetModel,
  resolveSessionTarget,
  type SessionTargetPreparation,
} from "./session-target"
import { Env } from "./env"
import type { Requested } from "./permission-flags"
import { readMode, refuseAsRoot, selectLaunchMode } from "./permission-launch"
import { printModeNotice } from "./util/managed-bypass"
import { errorMessage } from "./util/error"
import { plain } from "@orbit/flow/plain"

export type MiniCommandInput = {
  server: {
    endpoint: Endpoint
    reconnect?: (signal: AbortSignal) => Promise<Endpoint>
  }
  continue?: boolean
  session?: string
  fork?: boolean
  model?: string
  agent?: string
  prompt?: string
  replay?: boolean
  replayLimit?: number
  demo?: boolean
  /** The permission modes the launch's flags ask for (`requested` in permission-flags.ts). */
  mode?: Requested
  tuiConfig?: MiniFrontendInput["tuiConfig"]
  config?: MiniFrontendInput["config"]
  paths: { home: string; state: string; log: string }
}

type Model = MiniFrontendInput["model"]

class MiniInputError extends Error {}

export async function runMini(input: MiniCommandInput) {
  try {
    validate(input)
    const result = await usingInteractiveStdin(async (terminal) => {
      const initialInput = mergeInput(process.stdin.isTTY ? undefined : await readStdin(), input.prompt)
      const frontendTask = import("@orbit/tui/mini")
      // The process's own folder, never the one PWD names (class 3).
      const directory = process.cwd()
      const connection = createMiniConnection(input.server)
      const sdk = connection.sdk
      const environment = input.server.reconnect ? Env.session() : undefined
      const requested = parseModel(input.model)
      const model = requested ? { providerID: requested.providerID, modelID: requested.id } : undefined
      const prepare = prepareTarget(input.agent)
      // The launch's mode flags apply to the first session Mini creates or opens, and to no later one. With a mode, that
      // session is opened before the terminal is handed over (`settle`), so whatever stops the launch (a refusal, a mode
      // that cannot be confirmed, a session that is not there) is one line and exit 1 with nothing drawn, and the
      // frontend never meets it (class 9, class 13).
      const mode = input.mode && (input.mode.candidates.length > 0 || input.mode.allowBypass) ? input.mode : undefined
      const open = async (initial: OrbitClient, signal: AbortSignal, launch: Requested | undefined) => {
        const resolved = await resolveMiniTarget({
          sdk: initial,
          reconnect: connection.reconnect,
          signal,
          resolve: (client) =>
            resolveSessionTarget({
              client,
              location: { directory },
              continue: input.continue,
              session: input.session,
              fork: input.fork,
              model: requested,
              agent: input.agent,
              environment,
              prepare,
              signal,
              mode: launch ? { requested: launch, notice: (text) => printModeNotice(text) } : undefined,
            })
              .then(async (target) => {
                if (launch && target.resume)
                  await selectLaunchMode({
                    requested: launch,
                    current: () => client.session.permissionMode.get({ sessionID: target.session.id }),
                    select: (body) => client.session.permissionMode.set({ sessionID: target.session.id, ...body }),
                    notice: (text) => printModeNotice(text),
                  })
                // A session Mini made was created before the server could say it refuses bypass as root.
                if (launch?.allowBypass && !target.resume)
                  refuseAsRoot(launch, await readMode(client, target.session.id))
                return target
              })
              .catch((error) => {
                if (error instanceof Error && error.message === "Session not found")
                  throw new MiniInputError(error.message)
                throw error
              }),
        })
        const target = resolved.value
        return {
          sdk: resolved.sdk,
          sessionID: target.session.id,
          sessionTitle: target.session.title,
          location: target.location,
          model: target.model ? { providerID: target.model.providerID, modelID: target.model.id } : undefined,
          variant: target.model?.variant,
          agent: target.agent,
          resume: target.resume,
        }
      }
      const opened = { first: undefined as Awaited<ReturnType<typeof open>> | undefined }
      const settle = mode
        ? async () => {
            opened.first = await open(sdk, new AbortController().signal, mode).catch((error: unknown) => {
              throw new MiniInputError(errorMessage(error))
            })
          }
        : undefined
      const resolveTarget = (initial: OrbitClient, signal: AbortSignal) => {
        const first = opened.first
        opened.first = undefined
        return first ? Promise.resolve(first) : open(initial, signal, undefined)
      }
      const create = (
        client: OrbitClient,
        next: {
          location: { directory: string }
          agent: string | undefined
          model: Model
          variant: string | undefined
        },
        signal?: AbortSignal,
      ) =>
        resolveSessionTarget({
          client,
          location: { directory: next.location.directory },
          agent: next.agent,
          environment,
          model: next.model
            ? { providerID: next.model.providerID, id: next.model.modelID, variant: next.variant }
            : undefined,
          prepare,
          signal,
        }).then((target) => ({
          sessionID: target.session.id,
          sessionTitle: target.session.title,
          location: target.location,
          model: target.model ? { providerID: target.model.providerID, modelID: target.model.id } : undefined,
          variant: target.model?.variant,
          agent: target.agent,
          resume: false,
        }))
      const frontend = await frontendTask
      return frontend.runMiniFrontend({
        host: createMiniHost({ terminal, directory, paths: input.paths }),
        sdk,
        settle,
        // Every flag that asks for bypass also makes it available (`requested`), so this one says whether the launch asks.
        bypass: mode?.allowBypass === true,
        requests: (mode?.candidates.length ?? 0) > 0,
        // Found as the target finds it, without selecting, forking or creating anything, so that its folder and its mode
        // are asked about first.
        existing: async (client) => {
          if (!input.session && !input.continue) return
          const found = await (input.session ? findSession(client, input.session) : latestSessionOf(client, directory))
          return found && { sessionID: found.id, directory: found.location.directory, fork: input.fork === true }
        },
        directory,
        target: resolveTarget,
        reconnect: connection.reconnect,
        createSession: create,
        agent: input.agent,
        model,
        variant: requested?.variant,
        files: [],
        initialInput,
        replay: input.replay ?? true,
        replayLimit: input.replayLimit,
        demo: input.demo,
        tuiConfig: input.tuiConfig,
        config: input.config,
      })
    })
    if (result.exitCode !== 0) process.exit(result.exitCode)
  } catch (error) {
    if (error instanceof MiniInputError || (error instanceof Error && error.message === INTERACTIVE_INPUT_ERROR))
      fail(error.message)
    throw error
  }
}

/** @internal Exported for CLI boundary tests. */
export function createMiniConnection(input: MiniCommandInput["server"]) {
  const make = (endpoint: Endpoint) =>
    Orbit.make({
      baseUrl: endpoint.url,
      headers: Service.headers(endpoint),
    })
  const reconnect = input.reconnect
  return {
    sdk: make(input.endpoint),
    reconnect: reconnect
      ? async (signal: AbortSignal) => {
          const endpoint = await reconnect(signal)
          return make(endpoint)
        }
      : undefined,
  }
}

/** @internal Exported for reconnect lifecycle tests. */
export async function resolveMiniTarget<A>(input: {
  sdk: OrbitClient
  reconnect?: (signal: AbortSignal) => Promise<OrbitClient>
  signal: AbortSignal
  resolve: (sdk: OrbitClient) => Promise<A>
}) {
  let sdk = input.sdk
  while (true) {
    try {
      return { sdk, value: await input.resolve(sdk) }
    } catch (error) {
      if (!input.reconnect || !(error instanceof ClientError) || error.reason !== "Transport") throw error
      while (true) {
        try {
          sdk = await input.reconnect(input.signal)
          break
        } catch (resolveError) {
          if (input.signal.aborted) throw resolveError
          await setTimeout(250, undefined, { signal: input.signal })
        }
      }
    }
  }
}

export function validateMiniTerminal() {
  if (!process.stdout.isTTY) fail("orb mini requires a TTY stdout")
}

/** @internal Exported for testing. */
export function mergeInput(piped: string | undefined, prompt: string | undefined) {
  if (!prompt) return piped || undefined
  if (!piped) return prompt
  return piped + "\n" + prompt
}

function validate(input: MiniCommandInput) {
  validateMiniTerminal()
  if (input.replayLimit !== undefined && (!Number.isInteger(input.replayLimit) || input.replayLimit <= 0)) {
    fail("--replay-limit must be a positive integer")
  }
  if (input.fork && !input.continue && !input.session) fail("--fork requires --continue or --session")
}

function parseModel(value?: string) {
  try {
    return parseSessionTargetModel(value)
  } catch {
    throw new MiniInputError("--model must use the format provider/model[#variant]")
  }
}

function prepareTarget(requestedAgent?: string): SessionTargetPreparation {
  return async (input) => ({ model: input.model, agent: requestedAgent ?? input.agent })
}

// Mini's one line for whatever stops it before it starts. A server's reason can be in it, so it goes through `plain`: one
// line, with nothing that acts on the terminal (class 9).
function fail(message: string): never {
  process.stderr.write(`\x1b[91m\x1b[1mError: \x1b[0m${plain(message)}\n`)
  process.exit(1)
}
