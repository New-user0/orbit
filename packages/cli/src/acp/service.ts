import {
  isInvalidRequestError,
  isSessionNotFoundError,
  type ModelRef,
  type OrbitClient,
  type SessionMessageInfo,
} from "@orbit/client/promise"
import { FSUtil } from "@orbit/util/fs-util"
import { Effect, Option, Ref, Result, Stream } from "effect"
import { plain } from "@orbit/util/plain"
import { Permission } from "@orbit/schema/permission"
import { untrustedMessage } from "@orbit/util/trust-advice"
import { withTimestampedFallback } from "@orbit/util/session-title-fallback"
import type {
  AuthenticateRequest,
  AuthenticateResponse,
  AuthMethod,
  CancelNotification,
  CloseSessionRequest,
  CloseSessionResponse,
  DeleteSessionRequest,
  DeleteSessionResponse,
  ForkSessionRequest,
  ForkSessionResponse,
  InitializeRequest,
  InitializeResponse,
  ListSessionsRequest,
  ListSessionsResponse,
  LoadSessionRequest,
  LoadSessionResponse,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  RequestError,
  ResumeSessionRequest,
  ResumeSessionResponse,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  SetSessionModeRequest,
  SetSessionModeResponse,
} from "@agentclientprotocol/sdk"
import { ORBIT_VERSION } from "../version"
import type { ACPCatalog, Catalog } from "./catalog"
import {
  configOptions,
  currentModel,
  DEFAULT_VARIANT_VALUE,
  parseModelSelection,
  type Selection,
} from "./config-option"
import type { ACPConnection } from "./connection"
import { ACPDirectories } from "./directories"
import { ACPError } from "./error"
import { ACPPromise } from "./promise"
import type { ACPSessions, Attached } from "./sessions"
import { ACPTranslate } from "./translate"
import type { ACPTurn } from "./turn"

export const AuthMethodID = "orbit-login"

export type Failure = ACPError.Error | RequestError | ACPCatalog.Error

/** What the client advertised in `initialize`. */
export type Capabilities = { readonly childSessionUpdates: boolean; readonly formElicitation: boolean }

export interface Interface {
  readonly initialize: (input: InitializeRequest) => Effect.Effect<InitializeResponse>
  readonly authenticate: (input: AuthenticateRequest) => Effect.Effect<AuthenticateResponse, Failure>
  readonly newSession: (input: NewSessionRequest) => Effect.Effect<NewSessionResponse, Failure>
  readonly loadSession: (input: LoadSessionRequest) => Effect.Effect<LoadSessionResponse, Failure>
  readonly listSessions: (input: ListSessionsRequest) => Effect.Effect<ListSessionsResponse, Failure>
  readonly deleteSession: (input: DeleteSessionRequest) => Effect.Effect<DeleteSessionResponse, Failure>
  readonly resumeSession: (input: ResumeSessionRequest) => Effect.Effect<ResumeSessionResponse, Failure>
  readonly closeSession: (input: CloseSessionRequest) => Effect.Effect<CloseSessionResponse, Failure>
  readonly forkSession: (input: ForkSessionRequest) => Effect.Effect<ForkSessionResponse, Failure>
  readonly setSessionConfigOption: (
    input: SetSessionConfigOptionRequest,
  ) => Effect.Effect<SetSessionConfigOptionResponse, Failure>
  readonly setSessionMode: (input: SetSessionModeRequest) => Effect.Effect<SetSessionModeResponse, Failure>
  readonly prompt: (input: PromptRequest, signal: AbortSignal) => Effect.Effect<PromptResponse, Failure>
  readonly cancel: (input: CancelNotification) => Effect.Effect<void>
}

export function make(input: {
  readonly client: OrbitClient
  readonly connection: ACPConnection.Interface
  readonly catalog: ACPCatalog.Interface
  readonly sessions: ACPSessions.Interface
  readonly capabilities: Ref.Ref<Capabilities>
  readonly turn: ACPTurn.Interface
}): Interface {
  const currentOptions = Effect.fnUntraced(function* (attached: Attached) {
    return configOptions(yield* input.catalog.get(attached.cwd), yield* Ref.get(attached.selection))
  })

  // A selection the catalog has not seen may be new on the server, so reload once before rejecting it.
  const withReload = <A>(attached: Attached, select: Effect.Effect<A, Failure>) => {
    const retry = () => input.catalog.reload(attached.cwd).pipe(Effect.andThen(select))
    return select.pipe(
      Effect.catchTags({ ACPInvalidModelError: retry, ACPInvalidModeError: retry, ACPInvalidEffortError: retry }),
    )
  }

  const selectOption = Effect.fnUntraced(function* (attached: Attached, configId: string, value: string) {
    const catalog = yield* input.catalog.get(attached.cwd)
    const current = currentModel(catalog, yield* Ref.get(attached.selection))
    switch (configId) {
      case "model":
        return yield* selectModel(attached, yield* requireModel(catalog, value, current))
      case "effort":
        return yield* selectModel(attached, yield* requireEffort(catalog, value, current))
      case "mode":
        return yield* selectMode(attached, value)
      case "permission_mode":
        return yield* selectPermissionMode(attached, value)
      default:
        return yield* new ACPError.InvalidConfigOptionError({ configId })
    }
  })

  // Both selectors update the selection before switching on the server, so the echoed event diffs to no change.
  const selectModel = Effect.fnUntraced(function* (attached: Attached, model: ModelRef) {
    yield* Ref.update(attached.selection, (selection) => ({ ...selection, model }))
    yield* ACPPromise.promise(() => input.client.session.switchModel({ sessionID: attached.id, model }))
  })

  const selectMode = Effect.fnUntraced(function* (attached: Attached, modeID: string) {
    const catalog = yield* input.catalog.get(attached.cwd)
    if (!catalog.modes.some((mode) => mode.id === modeID)) return yield* new ACPError.InvalidModeError({ mode: modeID })
    yield* Ref.update(attached.selection, (selection) => ({ ...selection, modeID }))
    yield* ACPPromise.promise(() => input.client.session.switchAgent({ sessionID: attached.id, agent: modeID }))
  })

  // The server decides the selection and answers a refusal with its reason, which goes back to the editor. An editor never
  // makes bypass available (no `allow_bypass`), so choosing bypass works only for a session that already has it. The
  // answer carries the new state and the agent, since plan is the plan agent; the session's own state follows the
  // server's events, which push the same change to the editor.
  const selectPermissionMode = Effect.fnUntraced(function* (attached: Attached, value: string) {
    const mode = Permission.Mode.literals.find((literal) => literal === value)
    if (mode === undefined) return yield* new ACPError.InvalidModeError({ mode: value })
    const state = yield* ACPPromise.promise(() =>
      input.client.session.permissionMode.set({ sessionID: attached.id, mode }),
    )
    const session = yield* ACPPromise.promise(() => input.client.session.get({ sessionID: attached.id }))
    return {
      permission: { mode: state.mode, available: state.available },
      ...(session.agent ? { modeID: session.agent } : {}),
    } satisfies Selection
  })

  const getSession = Effect.fnUntraced(function* (sessionID: string, cwd: string) {
    const session = yield* ACPPromise.promise(() => input.client.session.get({ sessionID }))
    if (FSUtil.resolve(cwd) !== FSUtil.resolve(session.location.directory))
      return yield* new ACPError.SessionDirectoryMismatchError({ sessionId: sessionID, cwd })
    return session
  })

  // No session opens in a folder that is not trusted (trust-first, class 12). The server refuses a new one itself, and
  // `ACPPromise` carries that refusal; a session that exists is opened without a route that would refuse, so it is asked
  // here. The editor picks the folder, so the refusal goes back to it as a typed error that names the folder (class 13),
  // through `plain` (class 9), in the server's own words, whose advice names the folder too, because the editor's folder
  // need not be the one a person's shell is in (class 3). A server that cannot say fails the request as well (class 7).
  const requireTrusted = Effect.fnUntraced(function* (directory: string) {
    const status = yield* ACPPromise.promise((signal) =>
      input.client.location.trust.get({ location: { directory } }, { signal }),
    )
    if (status.trusted) return
    return yield* new ACPError.UntrustedFolderError({
      directory: status.directory,
      persistent: status.persistent,
      message: untrustedMessage(status),
    })
  })

  // An additional directory is one of the session's own working directories, so the editor's choice opens it to the
  // model as the session's own folder is. Each has to be trusted as well, decided by the server for that folder, and the
  // first that is not is refused with the same typed error before anything is created or set (class 3, class 12). The
  // server is asked only about local folders that are there: `ACPDirectories.parse` has refused every other name typed
  // before anything opened it (classes 4 and 13).
  const additional = Effect.fnUntraced(function* (cwd: string, requested: Parameters<typeof ACPDirectories.parse>[1]) {
    const directories = yield* ACPDirectories.parse(cwd, requested)
    yield* Effect.forEach(directories, requireTrusted, { discard: true })
    return directories
  })

  const replay = (attached: Attached) =>
    Stream.paginate(undefined, (cursor: string | undefined) =>
      ACPPromise.promise(() =>
        cursor
          ? input.client.message.list({ sessionID: attached.id, limit: 200, cursor })
          : input.client.message.list({ sessionID: attached.id, limit: 200, order: "asc" }),
      ).pipe(Effect.map((page) => [page.data, Option.fromNullishOr(page.cursor.next)] as const)),
    ).pipe(
      Stream.runCollect,
      Effect.flatMap((history) => {
        // An attempt that stopped at the output limit and was asked again at the model's maximum is named by the notice
        // that replaced it, and the replay leaves it out (FU-M2-024). Live, its text was already streamed. Only that notice
        // replaces anything, and only as the runner recorded it, with no delivery, as the model's history reads it: other
        // metadata, and a client's steered or queued message naming the notice, are their sender's own (FU-M4-201).
        const replaced = new Set(
          history.flatMap((message) =>
            message.type === "synthetic" &&
            message.delivery === undefined &&
            message.metadata?.notice === "output-escalation" &&
            typeof message.metadata.replaces === "string"
              ? [message.metadata.replaces]
              : [],
          ),
        )
        const messages = history.filter((message) => !replaced.has(message.id))
        // A call ran in the folder the session was in when it was made, so a shell call without a workdir is replayed
        // with that folder (FU-M3-039, class 3): before the first move, the folder that move left (or the session's
        // folder, when the move did not record it), and after each move, the folder it went to.
        const moved = messages.find((message) => message.type === "location-switched")
        const start =
          moved?.type === "location-switched" ? (moved.previous?.location.directory ?? attached.cwd) : attached.cwd
        // Each message carries on from what the one before left open of the model's text.
        return Effect.reduce(
          messages,
          () => ({ texts: ACPTranslate.texts, cwd: start }),
          (state, message) => {
            const cwd = message.type === "location-switched" ? message.location.directory : state.cwd
            return replayMessage(attached, message, state.texts, cwd).pipe(Effect.map((texts) => ({ texts, cwd })))
          },
        )
      }),
    )

  // A message that fails to translate keeps the updates before the failure and does not stop the replay; what it left
  // open of the model's text is then unknown, so the next text is written as if everything were.
  const replayMessage = Effect.fnUntraced(function* (
    attached: Attached,
    message: SessionMessageInfo,
    before: ACPTranslate.Texts,
    cwd: string,
  ) {
    const updates = ACPTranslate.replayMessage(message, cwd, before)
    while (true) {
      const next = yield* Effect.result(Effect.try(() => updates.next()))
      if (Result.isFailure(next)) {
        yield* Effect.logWarning("ACP replay skipped the rest of a message", message.id, next.failure.cause)
        return ACPTranslate.unsure
      }
      if (next.success.done) return next.success.value
      yield* input.connection.sessionUpdate({ sessionId: attached.id, update: next.success.value })
    }
  })

  return {
    initialize: Effect.fnUntraced(function* (params) {
      const elicitation = params.clientCapabilities?.elicitation
      yield* Ref.set(input.capabilities, {
        childSessionUpdates: params.clientCapabilities?._meta?.[ACPTranslate.ChildSessionUpdatesCapability] === true,
        formElicitation: elicitation?.form !== undefined && elicitation.form !== null,
      })
      const authMethod: AuthMethod = {
        description: "Run `orb auth login` in the terminal",
        name: "Login with orbit",
        id: AuthMethodID,
      }
      if (params.clientCapabilities?._meta?.["terminal-auth"] === true) {
        authMethod._meta = {
          "terminal-auth": { command: "orb", args: ["auth", "login"], label: "Orbit Login" },
        }
      }
      return {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true, sse: false },
          promptCapabilities: { embeddedContext: true, image: true },
          sessionCapabilities: { additionalDirectories: {}, close: {}, delete: {}, fork: {}, list: {}, resume: {} },
          _meta: { [ACPTranslate.ChildSessionUpdatesCapability]: true },
        },
        authMethods: [authMethod],
        agentInfo: { name: "Orbit", version: ORBIT_VERSION },
      }
    }),
    authenticate: Effect.fnUntraced(function* (params) {
      if (params.methodId !== AuthMethodID)
        return yield* new ACPError.UnknownAuthMethodError({ methodId: params.methodId })
      return {}
    }),
    newSession: Effect.fnUntraced(function* (params) {
      const directories = yield* additional(params.cwd, params.additionalDirectories)
      // Load before creating so a catalog failure leaves no session behind. Agent and model stay unset
      // so the server resolves its defaults after plugins activate.
      yield* input.catalog.get(params.cwd)
      const created = yield* ACPPromise.promise(() =>
        input.client.session.create({
          location: { directory: params.cwd },
          ...(directories.length > 0 ? { directories } : {}),
        }),
      )
      const attached = yield* input.sessions.attach(created, params.cwd, params.mcpServers)
      return { sessionId: attached.id, configOptions: yield* currentOptions(attached) }
    }),
    loadSession: Effect.fnUntraced(function* (params) {
      const directories = yield* additional(params.cwd, params.additionalDirectories)
      const session = yield* getSession(params.sessionId, params.cwd)
      yield* requireTrusted(session.location.directory)
      yield* ACPDirectories.activate(input.client, session, directories)
      const attached = yield* input.sessions.attach(session, session.location.directory, params.mcpServers)
      return yield* replay(attached).pipe(
        Effect.andThen(currentOptions(attached)),
        Effect.map((configOptions) => ({ configOptions })),
        Effect.onError(() => input.sessions.detach(attached.id)),
      )
    }),
    listSessions: Effect.fnUntraced(function* (params) {
      const page = yield* ACPPromise.promise(() =>
        input.client.session.list({
          ...(params.cwd ? { directory: params.cwd } : {}),
          order: "desc",
          limit: 100,
          ...(params.cursor ? { cursor: params.cursor } : {}),
        }),
      )
      return {
        sessions: page.data.map((session) => {
          const additionalDirectories = ACPDirectories.list(session)
          return {
            sessionId: session.id,
            cwd: session.location.directory,
            ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
            title: plain(withTimestampedFallback(session)),
            updatedAt: new Date(session.time.updated).toISOString(),
          }
        }),
        ...(page.cursor.next ? { nextCursor: page.cursor.next } : {}),
      }
    }),
    deleteSession: Effect.fnUntraced(function* (params) {
      // A malformed ID fails the server's path decode, and the session ID is the only path param.
      yield* ACPPromise.promise(() =>
        input.client.session.remove({ sessionID: params.sessionId }).catch((error) => {
          if (isSessionNotFoundError(error) || (isInvalidRequestError(error) && error.kind === "Params")) return
          throw error
        }),
      )
      yield* input.sessions.detach(params.sessionId)
      return {}
    }),
    resumeSession: Effect.fnUntraced(function* (params) {
      const directories = yield* additional(params.cwd, params.additionalDirectories)
      const session = yield* getSession(params.sessionId, params.cwd)
      yield* requireTrusted(session.location.directory)
      yield* ACPDirectories.activate(input.client, session, directories)
      const attached = yield* input.sessions.attach(session, session.location.directory, params.mcpServers ?? [])
      return { configOptions: yield* currentOptions(attached) }
    }),
    closeSession: Effect.fnUntraced(function* (params) {
      yield* input.turn.close(params.sessionId)
      yield* input.sessions.detach(params.sessionId)
      return {}
    }),
    forkSession: Effect.fnUntraced(function* (params) {
      const directories = yield* additional(params.cwd, params.additionalDirectories)
      const forked = yield* ACPPromise.promise(() => input.client.session.fork({ sessionID: params.sessionId }))
      // A fork starts with no working directories of its own; it copies the source's rules, so an older ACP's grants are
      // taken off it before the request list is set. The server's answer to the list is the one that counts (class 3):
      // when it refuses the list, or setting it fails, the fork is removed before the error goes back typed (class 13),
      // so no fork the editor never got an ID for stays behind. A removal that fails costs one log line and leaves the
      // editor the error of the list (class 7).
      yield* ACPDirectories.activate(input.client, forked, directories).pipe(
        Effect.onError(() =>
          ACPPromise.promise(() => input.client.session.remove({ sessionID: forked.id })).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("ACP could not remove a fork whose directories were not set", forked.id, cause),
            ),
          ),
        ),
      )
      const attached = yield* input.sessions.attach(forked, forked.location.directory, params.mcpServers ?? [])
      return yield* currentOptions(attached).pipe(
        Effect.map((configOptions) => ({ sessionId: attached.id, configOptions })),
        Effect.onError(() => input.sessions.detach(attached.id)),
      )
    }),
    setSessionConfigOption: Effect.fnUntraced(function* (params) {
      const attached = yield* input.sessions.require(params.sessionId)
      const value = params.value
      if (typeof value !== "string") return yield* new ACPError.InvalidConfigOptionError({ configId: params.configId })
      const patch = yield* withReload(attached, selectOption(attached, params.configId, value))
      return {
        configOptions: configOptions(yield* input.catalog.get(attached.cwd), {
          ...(yield* Ref.get(attached.selection)),
          ...patch,
        }),
      }
    }),
    setSessionMode: Effect.fnUntraced(function* (params) {
      const attached = yield* input.sessions.require(params.sessionId)
      yield* withReload(attached, selectMode(attached, params.modeId))
      return {}
    }),
    prompt: input.turn.prompt,
    cancel: input.turn.cancel,
  }
}

const requireModel = Effect.fnUntraced(function* (catalog: Catalog, modelID: string, current: ModelRef) {
  const selected = parseModelSelection(modelID, catalog.providers)
  const model = catalog.models.find(
    (item) => item.providerID === selected.model.providerID && item.id === selected.model.modelID,
  )
  if (!model) return yield* new ACPError.InvalidModelError({ providerId: selected.model.providerID, modelId: modelID })
  if (selected.variant && !model.variants.some((variant) => variant.id === selected.variant))
    return yield* new ACPError.InvalidEffortError({ effort: selected.variant })
  const variant =
    selected.variant ??
    (current.providerID === model.providerID &&
    current.id === model.id &&
    (current.variant === DEFAULT_VARIANT_VALUE || model.variants.some((variant) => variant.id === current.variant))
      ? current.variant
      : undefined)
  return { providerID: model.providerID, id: model.id, variant } satisfies ModelRef
})

const requireEffort = Effect.fnUntraced(function* (catalog: Catalog, effort: string, current: ModelRef) {
  const model = catalog.models.find((item) => item.providerID === current.providerID && item.id === current.id)
  if (!model || (effort !== DEFAULT_VARIANT_VALUE && !model.variants.some((variant) => variant.id === effort)))
    return yield* new ACPError.InvalidEffortError({ effort })
  return { ...current, variant: effort } satisfies ModelRef
})

export * as ACPService from "./service"
