import { LayerNode } from "@orbit/util/effect/layer-node"
import { Global } from "@orbit/util/global"
import { run } from "@orbit/tui"
import { Commands, PrintParamFlags, PrintParamKeys } from "../commands"
import { Runtime } from "../../framework/runtime"
import { Config } from "../../config"
import { Context, Effect, FileSystem, Option, Queue } from "effect"
import { ServerConnection } from "../../services/server-connection"
import { Npm } from "@orbit/util/npm"
import { ORBIT_ARTIFACT, ORBIT_CHANNEL, ORBIT_VERSION } from "../../version"
import { Env } from "../../env"
import { ConfigOverlay } from "../../config-overlay"
import { Service } from "@orbit/client/effect/service"
import { Orbit } from "@orbit/client/promise"
import { plain } from "@orbit/flow/plain"
import { findSession } from "../../session-target"
import { errorMessage } from "../../util/error"
import { requested } from "../../permission-flags"
import { mcpConfigRefusal } from "../../util/managed-mcp"

export default Runtime.handler(Commands, (input) =>
  Effect.gen(function* () {
    // The flags of a printed run mean nothing to the interface, so say so instead of dropping them.
    // Derived from the printed run's own flags (the ones the interface also takes are not among them), so a flag added
    // there cannot slip past this check.
    const printOnly = PrintParamKeys.flatMap((key, index) => {
      const value: unknown = input[key]
      const given = Option.isOption(value)
        ? Option.isSome(value)
        : Array.isArray(value)
          ? value.length > 0
          : value === true
      return given ? [PrintParamFlags[index]] : []
    })
    if (printOnly.length > 0)
      return yield* Effect.fail(new Error(`${printOnly.join(", ")} can only be used with -p, as in: orb -p <message>`))
    const resume = Option.getOrUndefined(input.resume)
    if (resume !== undefined && (input.continue || Option.isSome(input.session)))
      return yield* Effect.fail(new Error("--resume cannot be combined with --continue or --session"))
    if (input.fork && !input.continue && Option.isNone(input.session) && resume === undefined)
      return yield* Effect.fail(new Error("--fork requires --continue, --session or --resume"))
    const requestedDirectory = Option.getOrUndefined(input.directory)
    const requestedServer = Option.getOrUndefined(input.server)
    // A private server holds this run's --settings, --mcp-config, --agents, --add-dir and appended text; the file that
    // carries them is removed on exit. They are read before the change of directory below: a relative name means the
    // folder the person typed it in, and the folder they start Orbit in may be a clone that ships a file of the same name.
    const applied = yield* ConfigOverlay.applyNamed({
      settings: input.settings,
      mcpConfig: input.mcpConfig,
      agents: Option.getOrUndefined(input.agents),
      addDir: input.addDir,
      appendSystemPrompt: Option.getOrUndefined(input.appendSystemPrompt),
      appendSystemPromptFile: Option.getOrUndefined(input.appendSystemPromptFile),
      server: requestedServer,
    })
    if (requestedDirectory !== undefined) process.chdir(requestedDirectory)
    const serviceStarts = yield* Queue.unbounded<{
      readonly reason: "missing" | "version-mismatch"
      readonly previousVersion?: string
    }>()
    yield* Queue.take(serviceStarts).pipe(
      Effect.flatMap((event) => Effect.logInfo("background service starting", event)),
      Effect.forever,
      Effect.forkScoped,
    )
    const server = yield* ServerConnection.resolve({
      server: requestedServer,
      standalone: input.standalone || applied.overlay,
      mismatch: "replace",
      onStart: (reason, previousVersion) => {
        Queue.offerUnsafe(serviceStarts, { reason, previousVersion })
        process.stderr.write(
          reason === "version-mismatch"
            ? "Restarting background server (version mismatch)...\n"
            : "Starting background server...\n",
        )
      },
    })
    // The private server has read its file by now; nothing the interface starts should inherit the variable.
    yield* Effect.promise(() => ConfigOverlay.release())
    // A --resume value that is the ID of a session opens it, as --session does; anything else, including nothing, opens
    // the session list with the value typed into its search.
    const resumeID = resume !== undefined && /^ses\S*$/.test(resume) ? resume : undefined
    const named = Option.getOrUndefined(input.session) ?? resumeID
    // The session that --continue would open is asked about in the folder the interface opens (process.cwd(), after
    // the change of directory above, which also settles a link or a trailing separator).
    const checked = applied.overlay
      ? yield* ConfigOverlay.refuseActive({
          client: Orbit.make({ baseUrl: server.endpoint.url, headers: Service.headers(server.endpoint) }),
          session: named,
          continue: input.continue,
          fork: input.fork,
          directory: process.cwd(),
        })
      : named
    const session = checked ?? named
    const continues = input.continue && session === undefined
    // A missing --session ID becomes the ID of the session the first prompt creates.
    const sessionExists =
      session !== undefined &&
      (yield* Effect.tryPromise({
        try: () =>
          findSession(Orbit.make({ baseUrl: server.endpoint.url, headers: Service.headers(server.endpoint) }), session),
        catch: (cause) => new Error(errorMessage(cause)),
      })) !== undefined
    const resumePicks = resume !== undefined && !(resumeID !== undefined && sessionExists)
    if (resumePicks && input.fork)
      return yield* Effect.fail(new Error("--fork with --resume needs the ID of an existing session"))
    // Home sends --prompt to a new session as soon as it shows, which is not the session that the person picks.
    if (resumePicks && Option.isSome(input.prompt))
      return yield* Effect.fail(new Error("--prompt cannot be combined with a --resume that opens the session list"))
    const client = Orbit.make({ baseUrl: server.endpoint.url, headers: Service.headers(server.endpoint) })
    const mcpOnly = yield* mcpConfigRefusal(client, process.cwd(), applied.named)
    if (mcpOnly !== undefined) return yield* Effect.fail(new Error(mcpOnly))
    const mode = requested(input)
    if (mode.allowBypass) {
      const effective = yield* Effect.tryPromise({
        try: () =>
          client.config.effective({ location: { directory: process.cwd() } }, { signal: AbortSignal.timeout(10_000) }),
        catch: (cause) => launchRefusal(`Could not check the server's permission settings. ${plain(errorMessage(cause))}`),
      })
      if (effective.permissions?.bypass_reason === "environment")
        return yield* Effect.fail(
          launchRefusal(
            "This server runs as root and cannot skip permission prompts. Set ORBIT_SANDBOXED=1 on the server only when it runs in a sandbox.",
          ),
        )
    }
    const config = yield* Config.Service
    const npm = yield* Npm.Service
    const fileSystem = yield* FileSystem.FileSystem
    const runServicePromise = Effect.runPromiseWith(Context.make(FileSystem.FileSystem, fileSystem))
    const context = yield* Effect.context<FileSystem.FileSystem>()
    const runFork = Effect.runForkWith(context)
    const runPromise = Effect.runPromiseWith(context)
    const service = server.service
    yield* run({
      app: {
        name: process.env.ORBIT_CLIENT ?? ORBIT_ARTIFACT,
        version: ORBIT_VERSION,
        channel: process.env.ORBIT_TUI_CHANNEL ?? ORBIT_CHANNEL,
      },
      server: {
        endpoint: server.endpoint,
        service: service
          ? {
              reconnect: (signal) => runServicePromise(service.reconnect(), { signal }),
              restart: () => runServicePromise(service.restart()),
            }
          : undefined,
      },
      args: {
        continue: continues,
        sessionID: sessionExists ? session : undefined,
        newSessionID: sessionExists ? undefined : Option.getOrUndefined(input.session),
        model: Option.getOrUndefined(input.model),
        agent: Option.getOrUndefined(input.agent),
        fork: input.fork,
        resume: resumePicks ? resume : undefined,
        prompt: Option.getOrUndefined(input.prompt),
        mode,
      },
      config: {
        path: config.path,
        get: () => runPromise(config.get()),
        update: (update) => runPromise(config.update(update)),
      },
      packages: {
        prepare: (spec, install = true) => runPromise(install ? npm.add(spec) : npm.resolve(spec)),
      },
      environment: requestedServer === undefined ? Env.session() : undefined,
      log: (level, message, tags) => {
        const effect =
          level === "debug"
            ? Effect.logDebug(message, tags)
            : level === "warn"
              ? Effect.logWarning(message, tags)
              : level === "error"
                ? Effect.logError(message, tags)
                : Effect.logInfo(message, tags)
        runFork(effect)
      },
    }).pipe(Effect.provide(LayerNode.compile(Global.node)))
  }),
)

// The CLI prints Cause.pretty, including the stack, for a failed handler. A launch refusal is one line.
function launchRefusal(message: string) {
  return Object.assign(new Error(message), { stack: undefined })
}
