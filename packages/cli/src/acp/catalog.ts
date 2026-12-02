import type { CommandInfo, ModelInfo, ModelRef, OrbitClient, OrbitEvent } from "@orbit/client/promise"
import { FSUtil } from "@orbit/util/fs-util"
import { Context, Deferred, Effect, Exit, Schema, Semaphore, Stream, SubscriptionRef } from "effect"
import type { ConfigOptionProvider } from "./config-option"

// ACP runs these itself; they take precedence over server commands with the same name.
export const builtinCommands = new Map([
  ["compact", { description: "Compact the session", start: "compaction" as const }],
])

export type Catalog = {
  readonly providers: ConfigOptionProvider[]
  readonly models: ModelInfo[]
  readonly defaultModel: ModelRef
  readonly modes: Array<{ id: string; name: string; description?: string }>
  readonly defaultModeID: string
  /** Server commands, without those shadowed by a built-in. */
  readonly commands: CommandInfo[]
}

/**
 * The folder has no enabled model, or no primary agent, so no session can start there. The model and agent routes answer
 * once the plugins already on the machine are applied, and the Ollama, LM Studio and vLLM plugins count as applied only
 * after their first discovery has answered or reached its 1 second limit per request. So this is the folder's answer at
 * the time of the read and it is not retried. A failed load is not kept, so the next request after a change (a model
 * configured, or a provider package whose install finished) reads again.
 */
export class UnavailableError extends Schema.TaggedError<UnavailableError>()("ACPCatalogUnavailableError", {
  reason: Schema.Literals(["models", "agents"]),
}) {
  override get message() {
    return this.reason === "models" ? "No enabled model is configured for this folder" : "No primary agent is available"
  }
}

export class LoadError extends Schema.TaggedError<LoadError>()("ACPCatalogLoadError", {
  cause: Schema.Defect(),
}) {}

export type Error = UnavailableError | LoadError

export interface Interface {
  /** Loads a directory's catalog once. Concurrent callers share the load, and a failed load is not cached. */
  readonly get: (cwd: string) => Effect.Effect<Catalog, Error>
  /** Resolves after a reload that started after the call. A failed reload keeps the previous catalog. */
  readonly reload: (cwd: string) => Effect.Effect<void, Error>
  /** Emits the current catalog, then each reloaded one. */
  readonly changes: (cwd: string) => Stream.Stream<Catalog, Error>
}

export class Service extends Context.Service<Service, Interface>()("@orbit/cli/acp/Catalog") {}

type Entry = {
  readonly cwd: string
  readonly catalog: SubscriptionRef.SubscriptionRef<Catalog>
  readonly lock: Semaphore.Semaphore
  requested: number
  loaded: number
}

// Provider, integration, and credential changes reach the catalog through model.updated.
const reloadOn = new Set<OrbitEvent["type"]>(["model.updated", "agent.updated", "command.updated"])

export const make = Effect.fnUntraced(function* (client: OrbitClient) {
  const scope = yield* Effect.scope
  const entries = new Map<string, Deferred.Deferred<Entry, Error>>()
  const connected = yield* Deferred.make<void>()

  // A reload covers every request made before it starts, so requests queued behind a running reload share
  // one more load. Typed load failures keep the previous catalog and still settle the requests they covered.
  const reload = (entry: Entry) =>
    Effect.suspend(() => {
      const target = ++entry.requested
      return entry.lock.withPermit(
        Effect.suspend(() => {
          if (entry.loaded >= target) return Effect.void
          const generation = entry.requested
          return load(client, entry.cwd).pipe(
            Effect.flatMap((next) => SubscriptionRef.set(entry.catalog, next)),
            Effect.ignore,
            Effect.andThen(
              Effect.sync(() => {
                entry.loaded = generation
              }),
            ),
          )
        }),
      )
    })

  // Subscribe before the first read so an update between the read and the subscription is not lost.
  yield* Stream.fromAsyncIterable(client.event.subscribe(), (cause) => cause).pipe(
    Stream.runForEach((event) => {
      if (event.type === "server.connected") return Deferred.succeed(connected, undefined)
      if (!reloadOn.has(event.type)) return Effect.void
      const directory = event.location?.directory
      const targets = directory === undefined ? [...entries.values()] : [entries.get(FSUtil.resolve(directory))]
      return Effect.forEach(
        targets.filter((entry) => entry !== undefined),
        (entry) => Deferred.await(entry).pipe(Effect.flatMap(reload), Effect.ignore, Effect.forkIn(scope)),
        { discard: true },
      )
    }),
    Effect.ignore,
    Effect.ensuring(Deferred.succeed(connected, undefined)),
    Effect.forkScoped,
  )

  const create = Effect.fnUntraced(function* (cwd: string) {
    yield* Deferred.await(connected)
    return {
      cwd,
      catalog: yield* SubscriptionRef.make<Catalog>(yield* load(client, cwd)),
      lock: Semaphore.makeUnsafe(1),
      requested: 0,
      loaded: 0,
    } satisfies Entry
  })

  const entry = (cwd: string) =>
    Effect.suspend(() => {
      const key = FSUtil.resolve(cwd)
      const cached = entries.get(key)
      if (cached) return Deferred.await(cached)
      const loading = Deferred.makeUnsafe<Entry, Error>()
      entries.set(key, loading)
      return create(cwd).pipe(
        Effect.onExit((exit) => {
          if (Exit.isFailure(exit)) entries.delete(key)
          return Deferred.done(loading, exit)
        }),
        Effect.forkIn(scope),
        Effect.andThen(Deferred.await(loading)),
      )
    })

  return Service.of({
    get: Effect.fn("cli.acp.catalog.get")(function* (cwd) {
      const loaded = yield* entry(cwd)
      return yield* SubscriptionRef.get(loaded.catalog)
    }),
    reload: Effect.fn("cli.acp.catalog.reload")(function* (cwd) {
      yield* reload(yield* entry(cwd))
    }),
    changes: (cwd) => Stream.unwrap(entry(cwd).pipe(Effect.map((loaded) => SubscriptionRef.changes(loaded.catalog)))),
  })
})

// One read decides: the server holds the model and agent routes until the Location's plugins are applied, including the
// first discovery of the local Ollama, LM Studio and vLLM servers, however long that takes, so there is no timer here
// and no cap on the wait (FU-M5-021).
const load = (client: OrbitClient, cwd: string) => read(client, cwd).pipe(Effect.withSpan("cli.acp.catalog.load"))

const read = Effect.fnUntraced(function* (client: OrbitClient, cwd: string) {
  const location = { directory: cwd }
  const [modelResult, defaultResult, agentResult, commandResult] = yield* Effect.tryPromise({
    try: (signal) =>
      Promise.all([
        client.model.list({ location }, { signal }),
        client.model.default({ location }, { signal }),
        client.agent.list({ location }, { signal }),
        client.command.list({ location }, { signal }),
      ]),
    catch: (cause) => new LoadError({ cause }),
  })
  const models = modelResult.data.filter((model) => model.enabled)
  const preferred = defaultResult.data
  // Parallel reads can straddle initialization; select only from this model list.
  const defaultModel = preferred
    ? models.find((model) => model.providerID === preferred.providerID && model.id === preferred.id)
    : models[0]
  if (!defaultModel) return yield* new UnavailableError({ reason: "models" })
  const agents = agentResult.data.filter((agent) => agent.mode !== "subagent" && !agent.hidden)
  // Core lists its resolved default agent first, the same one a new session runs.
  const defaultAgent = agents[0]
  if (!defaultAgent) return yield* new UnavailableError({ reason: "agents" })
  return {
    providers: providers(models),
    models,
    defaultModel: {
      providerID: defaultModel.providerID,
      id: defaultModel.id,
      variant: defaultModel.variants.find((variant) => variant.id === "default")?.id,
    },
    modes: agents.map((agent) => ({ id: agent.id, name: agent.name, description: agent.description })),
    defaultModeID: defaultAgent.id,
    commands: commandResult.data.filter((command) => !builtinCommands.has(command.name)),
  } satisfies Catalog
})

function providers(models: readonly ModelInfo[]): ConfigOptionProvider[] {
  return Array.from(new Set(models.map((model) => model.providerID)))
    .toSorted()
    .map((providerID) => ({
      id: providerID,
      name: providerID,
      models: models
        .filter((model) => model.providerID === providerID)
        .map((model) => ({ id: model.id, name: model.name, variants: model.variants.map((variant) => variant.id) })),
    }))
}

export * as ACPCatalog from "./catalog"
