import { isDeepStrictEqual } from "node:util"
import type { McpServer, RequestError } from "@agentclientprotocol/sdk"
import { isForbiddenError, type OrbitClient, type OrbitEvent, type SessionInfo } from "@orbit/client/promise"
import { Context, Deferred, Effect, Exit, Queue, Ref, Scope, Stream } from "effect"
import type { ACPCatalog, Catalog } from "./catalog"
import { availableCommands, configOptions, type Selection } from "./config-option"
import { ACPConnection } from "./connection"
import { ACPError } from "./error"
import { ACPPromise } from "./promise"

export type Attached = {
  readonly id: string
  readonly cwd: string
  readonly selection: Ref.Ref<Selection>
}

export interface Interface {
  /**
   * Attaches a session in its own scope, closing any previous attachment of the same ID. Once the attaching request
   * has responded, the scope follows the cwd's catalog and pushes config option and command updates while it is
   * open. A failed attach leaves the session detached.
   */
  readonly attach: (
    session: SessionInfo,
    cwd: string,
    mcpServers: readonly McpServer[],
  ) => Effect.Effect<Attached, ACPError.Error | RequestError | ACPCatalog.Error>
  /** Closes the session scope. No-op when the session is not attached. */
  readonly detach: (sessionID: string) => Effect.Effect<void>
  readonly require: (sessionID: string) => Effect.Effect<Attached, ACPError.SessionNotFoundError>
  /** Forks work into this attachment's scope, so it ends on detach or re-attach. Fails once the attachment is gone. */
  readonly fork: (attached: Attached, effect: Effect.Effect<void>) => Effect.Effect<void, ACPError.SessionNotFoundError>
}

export class Service extends Context.Service<Service, Interface>()("@orbit/cli/acp/Sessions") {}

type Entry = {
  readonly attached: Attached
  readonly scope: Scope.Closeable
  /** Selection changes from other clients, applied by the session's fold. */
  readonly selected: Queue.Queue<Selection>
  /** How many reads of the permission mode were started, so that only the latest one's answer is applied. */
  readonly reads: Ref.Ref<number>
}

type SelectedEvent = Extract<
  OrbitEvent,
  {
    type: "session.model.selected" | "session.agent.selected" | "session.permission.mode.selected" | "config.updated"
  }
>

export const make = Effect.fnUntraced(function* (input: {
  readonly client: OrbitClient
  readonly connection: ACPConnection.Interface
  readonly catalog: ACPCatalog.Interface
}) {
  const scope = yield* Effect.scope
  const sessions = new Map<string, Entry>()
  // Kept across re-attachment so resuming with the same servers does not add them again.
  const registeredMcp = new Map<string, Set<string>>()
  const connected = yield* Deferred.make<void>()

  // The session's permission mode as the server reads it now. A server that cannot say (an older one, a failed read)
  // gives nothing, and the editor gets no permission option until it can.
  const readPermission = (sessionID: string) =>
    Effect.promise(() =>
      input.client.session.permissionMode.get({ sessionID }).then(
        (state) => ({ mode: state.mode, available: state.available }),
        () => undefined,
      ),
    )
  // Reads run at once, so two quick changes can answer out of order. Each read is numbered as its event arrives and only
  // the answer to the latest one is applied, which was read after every change so far: an earlier answer that lands last
  // would put the editor back on a mode the session has left.
  const refreshPermission = Effect.fnUntraced(function* (entry: Entry) {
    const read = yield* Ref.updateAndGet(entry.reads, (count) => count + 1)
    yield* Effect.gen(function* () {
      const permission = yield* readPermission(entry.attached.id)
      if (!permission || (yield* Ref.get(entry.reads)) !== read) return
      yield* Queue.offer(entry.selected, { permission })
    }).pipe(Effect.forkIn(entry.scope))
  })

  // Subscribe before any attach so a switch right after `sessions.set` reaches the session.
  yield* Stream.fromAsyncIterable(input.client.event.subscribe(), (cause) => cause).pipe(
    Stream.tap((event) => (event.type === "server.connected" ? Deferred.succeed(connected, undefined) : Effect.void)),
    Stream.filter(
      (event): event is SelectedEvent =>
        event.type === "session.model.selected" ||
        event.type === "session.agent.selected" ||
        event.type === "session.permission.mode.selected" ||
        event.type === "config.updated",
    ),
    Stream.runForEach((event) => {
      // The permission mode is read again whenever it may have changed: a selection, plan (which is an agent) and a
      // config change, which can change what a selection would take.
      if (event.type === "config.updated")
        return Effect.forEach(sessions.values(), refreshPermission, { discard: true })
      const entry = sessions.get(event.data.sessionID)
      if (!entry) return Effect.void
      if (event.type === "session.permission.mode.selected") return refreshPermission(entry)
      return Queue.offer(
        entry.selected,
        event.type === "session.model.selected" ? { model: event.data.model } : { modeID: event.data.agent },
      ).pipe(Effect.andThen(event.type === "session.agent.selected" ? refreshPermission(entry) : Effect.void))
    }),
    Effect.ignore,
    Effect.ensuring(Deferred.succeed(connected, undefined)),
    Effect.forkScoped,
  )

  const sendCommands = (sessionID: string, catalog: Catalog) =>
    input.connection.sessionUpdate({
      sessionId: sessionID,
      update: { sessionUpdate: "available_commands_update", availableCommands: availableCommands(catalog) },
    })

  const changed = Effect.fnUntraced(function* (attached: Attached, previous: Catalog, next: Catalog, patch: Selection) {
    const selection = yield* Ref.getAndUpdate(attached.selection, (current) => ({ ...current, ...patch }))
    const options = configOptions(next, { ...selection, ...patch })
    if (!isDeepStrictEqual(options, configOptions(previous, selection))) {
      yield* input.connection.sessionUpdate({
        sessionId: attached.id,
        update: { sessionUpdate: "config_option_update", configOptions: options },
      })
    }
    if (!isDeepStrictEqual(next.commands, previous.commands)) yield* sendCommands(attached.id, next)
  })

  const registerMcp = (attached: Attached, servers: readonly McpServer[]) =>
    Effect.suspend(() => {
      const registered = registeredMcp.get(attached.id) ?? new Set<string>()
      registeredMcp.set(attached.id, registered)
      return Effect.forEach(
        servers,
        (server) =>
          Effect.suspend(() => {
            const config = mcpConfig(server)
            const key = `${server.name}:${stableStringify(config)}`
            if (registered.has(key)) return Effect.void
            registered.add(key)
            return ACPPromise.promise(() =>
              input.client.mcp
                .add({ server: server.name, location: { directory: attached.cwd }, config })
                .then(() => undefined)
                // Managed settings do not allow this server: their lists block it, or they run only the servers they define. It costs only itself; the session goes on without it.
                .catch((error: unknown) => {
                  if (isForbiddenError(error)) return error.message
                  throw error
                }),
            ).pipe(
              Effect.flatMap((refusal) =>
                refusal === undefined
                  ? Effect.void
                  : // Forgotten, so a later attach after the restriction lifts adds the server.
                    Effect.sync(() => registered.delete(key)).pipe(
                      Effect.andThen(
                        Effect.logWarning("skipped an MCP server that managed settings do not allow", {
                          server: server.name,
                        }),
                      ),
                    ),
              ),
              Effect.onError(() => Effect.sync(() => registered.delete(key))),
              Effect.uninterruptible,
            )
          }),
        { concurrency: "unbounded", discard: true },
      )
    })

  const remove = (sessionID: string, entry: Entry) =>
    Effect.suspend(() => {
      if (sessions.get(sessionID) === entry) {
        sessions.delete(sessionID)
        registeredMcp.delete(sessionID)
      }
      return Scope.close(entry.scope, Exit.void)
    })

  return Service.of({
    attach: Effect.fn("cli.acp.sessions.attach")(function* (session, cwd, mcpServers) {
      yield* Deferred.await(connected)
      const current = yield* input.catalog.get(cwd)
      const entry: Entry = {
        attached: {
          id: session.id,
          cwd,
          selection: yield* Ref.make<Selection>({ model: session.model, modeID: session.agent }),
        },
        scope: Scope.forkUnsafe(scope),
        selected: yield* Queue.unbounded<Selection>(),
        reads: yield* Ref.make(0),
      }
      // Swap synchronously so concurrent attaches of one ID cannot both keep a scope.
      const replaced = sessions.get(session.id)
      sessions.set(session.id, entry)
      if (replaced) yield* Scope.close(replaced.scope, Exit.void)
      yield* Effect.gen(function* () {
        // Read once the entry is in `sessions`, so a selection made while this read is out starts a read of its own. That
        // later read answers through the fold, and this answer is dropped as `refreshPermission` drops an overtaken one, so
        // the attach's answer never carries a mode the session has left.
        const permission = yield* readPermission(session.id)
        if ((yield* Ref.get(entry.reads)) === 0)
          yield* Ref.update(entry.attached.selection, (selection) => ({ ...selection, permission }))
        yield* registerMcp(entry.attached, mcpServers)
      }).pipe(Effect.onError(() => remove(session.id, entry)))
      const responded = yield* ACPConnection.Responded
      // Updates wait for the response that hands the client this session. `changes` emits the latest catalog
      // first, so a reload since `current` is still pushed. One fold applies catalog and selection changes so
      // pushes leave the client on the latest pair.
      yield* Effect.gen(function* () {
        yield* responded
        yield* sendCommands(session.id, current)
        yield* Stream.merge(
          input.catalog.changes(cwd).pipe(Stream.map((catalog) => ({ catalog, patch: {} }))),
          Stream.fromQueue(entry.selected).pipe(Stream.map((patch) => ({ catalog: undefined, patch }))),
        ).pipe(
          Stream.runFoldEffect(
            () => current,
            (previous, step) => {
              const next = step.catalog ?? previous
              return changed(entry.attached, previous, next, step.patch).pipe(Effect.ignore, Effect.as(next))
            },
          ),
        )
      }).pipe(Effect.ignore, Effect.forkIn(entry.scope))
      return entry.attached
    }),
    detach: Effect.fn("cli.acp.sessions.detach")(function* (sessionID) {
      const entry = sessions.get(sessionID)
      if (entry) yield* remove(sessionID, entry)
    }),
    require: Effect.fn("cli.acp.sessions.require")(function* (sessionID) {
      const entry = sessions.get(sessionID)
      if (!entry) return yield* new ACPError.SessionNotFoundError({ sessionId: sessionID })
      return entry.attached
    }),
    fork: Effect.fn("cli.acp.sessions.fork")(function* (attached, effect) {
      const entry = sessions.get(attached.id)
      if (entry?.attached !== attached) return yield* new ACPError.SessionNotFoundError({ sessionId: attached.id })
      yield* Effect.forkIn(effect, entry.scope, { startImmediately: true })
    }),
  })
})

function mcpConfig(server: McpServer) {
  if ("type" in server) {
    if (server.type === "acp") throw new Error("MCP-over-ACP is not supported")
    return {
      type: "remote" as const,
      url: server.url,
      headers: Object.fromEntries(server.headers.map((header) => [header.name, header.value])),
      oauth: false as const,
    }
  }
  return {
    type: "local" as const,
    command: [server.command, ...server.args],
    environment: Object.fromEntries(server.env.map((entry) => [entry.name, entry.value])),
  }
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`
  if (!value || typeof value !== "object") return JSON.stringify(value)
  return `{${Object.entries(value)
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
    .join(",")}}`
}

export * as ACPSessions from "./sessions"
