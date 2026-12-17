export * as Session from "./session.js"
export * from "./session/schema.js"

import { DateTime, Effect, Layer, Schema, Context, Stream } from "effect"
import { LLMClient } from "@orbit/ai"
import { ListAnchor } from "@orbit/schema/session"
import { and, desc, eq, gt, gte, sql } from "drizzle-orm"
import { Project } from "./project.js"
import { Model } from "@orbit/schema/model"
import { Location } from "./location.js"
import { SessionMessage } from "./session/message.js"
import { PromptInput } from "@orbit/schema/prompt-input"
import { Bus } from "./bus.js"
import { Instance } from "./instance/service.js"
import { Shell } from "./shell.js"
import { Database } from "./database/database.js"
import { SessionProjector } from "./session/projector.js"
import { SessionMessageTable } from "./session/sql.js"
import { SessionSchema } from "./session/schema.js"
import { RelativePath } from "./schema.js"
import { Agent } from "@orbit/schema/agent"
import { Permission } from "@orbit/schema/permission"
import { App } from "./app.js"
import { Slug } from "./util/slug.js"
import path from "path"
import { SessionRunner } from "./session/runner/index.js"
import { SessionStore } from "./session/store.js"
import { SessionExecution } from "./session/execution.js"
import { SessionTrust } from "./session/trust.js"
import {
  AttachmentError,
  BusyError,
  CompactionConflictError,
  ForkEmptyError,
  ForkBoundaryError,
  InboxConflictError,
  MainSessionOnlyError,
  MessageDecodeError,
  MessageNotFoundError,
  NotFoundError,
  OutputSchemaError,
  PromptConflictError,
  PromptInterruptedError,
  RewindError,
  SkillNotFoundError,
  SyntheticConflictError,
} from "./session/error.js"
import { Node } from "@orbit/util/effect/app-node"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { SessionEvent } from "./session/event.js"
import { SessionInbox } from "./session/inbox.js"
import { SessionTurn } from "./session/turn.js"
import { InstructionState } from "./session/instruction-state.js"
import { SessionGenerate } from "./session/generate.js"
import { SessionInstructionPreview } from "./session/instruction-preview.js"
import { SessionContextUsage } from "./session/context-usage.js"
import { SessionCost } from "./session/cost.js"
import { SessionCommand } from "./session/command.js"
import {
  SessionMove,
  DestinationNotFoundError,
  DestinationNotDirectoryError,
  DestinationUnavailableError,
} from "./session/move.js"
import { SessionModelTransport } from "./session/model-transport.js"
import { llmClient } from "./effect/app-node-platform.js"
import { Snapshot } from "./snapshot.js"
import { WorkspaceTrust } from "./workspace-trust.js"
import { Session } from "./session/session.js"
import { SessionDiff, TurnRangeError } from "./session/diff.js"
import { LocationServiceMap } from "./location-service-map.js"
import { FSUtil } from "@orbit/util/fs-util"
import type { EventLog } from "@orbit/schema/event-log"
import type { FileDiff } from "@orbit/schema/file-diff"
import { Job } from "./job.js"
import type { Command } from "./command.js"
import { SessionEnvironment } from "./session/environment.js"
import { InstructionEntry } from "./session/instruction-entry.js"
import { ModelText } from "./session/model-text.js"
import { ManagedPolicy } from "./managed-policy.js"
import { ManagedSettings } from "./managed-settings.js"
import { PermissionMode } from "./permission/mode.js"
import { PlanMode } from "./plan-mode.js"
import { StoredTitle } from "./session/stored-title.js"
import { WorkingDirectories } from "./working-directories.js"

// get project -> project.locations
//
// get all sessions
//

// - by project
//   - by subpath
// - by workspace (home is special)

export { ListAnchor }

export const ListInput = SessionStore.ListInput
export type ListInput = SessionStore.ListInput

type CreateBaseInput = {
  id?: SessionSchema.ID
  title?: string
  agent?: Agent.ID
  model?: Model.Ref
  metadata?: SessionSchema.Metadata
  permissions?: Permission.Ruleset
}
type CreateInput = CreateBaseInput &
  (
    | {
        location: Location.Ref
        parentID?: never
        /** The mode the session starts in. Without one, the Location's configured `permission_mode`, else default. */
        permissionMode?: Permission.Mode
        /** True gives the session bypass and false withholds it, as `PermissionMode.Inputs.allowBypass` lists. */
        allowBypass?: boolean
        /** The session's own working directories, checked and written as `WorkingDirectories.set` writes them. */
        directories?: readonly string[]
      }
    // A subagent session follows its top-level session's mode and reads its working directories.
    | {
        parentID: SessionSchema.ID
        location?: never
        permissionMode?: never
        allowBypass?: never
        directories?: never
      }
  )

type CompactInput = Parameters<Session.Handle["compact"]>[0] & { sessionID: SessionSchema.ID }

/** A handle operation that the trust gate stands in front of: it fails as the handle does, or for an untrusted folder. */
type Gated<T extends Effect.Effect<unknown, unknown>> = Effect.Effect<
  Effect.Success<T>,
  Effect.Error<T> | WorkspaceTrust.UntrustedError
>
type SyntheticInput = Parameters<Session.Handle["synthetic"]>[0] & { sessionID: SessionSchema.ID }

type ForkInput = {
  sessionID: SessionSchema.ID
  before?: SessionMessage.ID
  /**
   * "exact" makes the fork's first request repeat the source's latest one; it needs the source's settled tail as the
   * boundary. The cache key and scratchpad folder repeat too only when the source is not itself a fork or a subagent
   * child, because those carry their own affinity.
   */
  prompt?: "default" | "exact"
}

export {
  AttachmentError,
  BusyError,
  CompactionConflictError,
  InboxConflictError,
  MainSessionOnlyError,
  MessageDecodeError,
  MessageNotFoundError,
  NotFoundError,
  OutputSchemaError,
  PromptConflictError,
  PromptInterruptedError,
  RewindError,
  SkillNotFoundError,
  SyntheticConflictError,
}
type InboxItemRef = { readonly sessionID: SessionSchema.ID; readonly inboxID: SessionMessage.ID }

export { DestinationNotFoundError, DestinationNotDirectoryError, DestinationUnavailableError }
export { TurnRangeError }
/** How long, in milliseconds, and how many per Session the server keeps a prompt admission's refusal or interruption. */
export const promptOutcomeMillis = Session.promptOutcomeMillis
export const promptOutcomesPerSession = Session.promptOutcomesPerSession

export interface Interface {
  readonly list: (input?: ListInput) => Effect.Effect<{
    readonly data: SessionSchema.Info[]
  }>
  readonly create: (
    input: CreateInput,
  ) => Effect.Effect<
    SessionSchema.Info,
    | NotFoundError
    | PermissionMode.UnavailableError
    | PermissionMode.BypassInUseError
    | WorkingDirectories.InvalidError
    | WorkspaceTrust.UntrustedError
  >
  readonly fork: (
    input: ForkInput,
  ) => Effect.Effect<
    SessionSchema.Info,
    NotFoundError | MessageNotFoundError | ForkEmptyError | ForkBoundaryError | WorkspaceTrust.UntrustedError
  >
  readonly get: (sessionID: SessionSchema.ID) => Effect.Effect<SessionSchema.Info, NotFoundError>
  /**
   * The session, once its folder is trusted now: the gate that each operation which starts work, reads the folder or
   * asks a model asks first. A caller asks it before it asks a person or reports anything about a session it will hand
   * work to, as the Agent tool does for a child it continues (trust-first, class 12). A switch of agent or model that goes
   * with the work goes through `prompt`'s `switchTo`, which the prompt's own read decides.
   */
  readonly trusted: (
    sessionID: SessionSchema.ID,
  ) => Effect.Effect<SessionSchema.Info, NotFoundError | WorkspaceTrust.UntrustedError>
  /** The fallback model this Session's running turn moved to after repeated overloads, if it has moved. */
  readonly turnFallback: (
    sessionID: SessionSchema.ID,
  ) => Effect.Effect<Model.Ref | undefined, NotFoundError | MessageDecodeError>
  readonly environment: (input: {
    readonly sessionID: SessionSchema.ID
    readonly variables?: SessionEnvironment.Variables
  }) => Effect.Effect<SessionEnvironment.Variables | undefined, NotFoundError>
  readonly view: (input: { sessionID: SessionSchema.ID; idle: number }) => Effect.Effect<void, NotFoundError>
  readonly remove: (sessionID: SessionSchema.ID) => Effect.Effect<void, NotFoundError>
  readonly messages: (
    input: SessionStore.MessagesInput,
  ) => Effect.Effect<SessionMessage.Info[], NotFoundError | MessageDecodeError>
  readonly message: (input: {
    sessionID: SessionSchema.ID
    messageID: SessionMessage.ID
  }) => Effect.Effect<SessionMessage.Info | undefined>
  readonly context: (
    sessionID: SessionSchema.ID,
  ) => Effect.Effect<SessionMessage.Info[], NotFoundError | MessageDecodeError>
  /** Structured diffs of the files changed by a turn or range of turns; see `SessionDiff.turn`. */
  readonly diff: (input: {
    readonly sessionID: SessionSchema.ID
    readonly from?: SessionMessage.ID
    readonly to?: SessionMessage.ID
    readonly context?: number
    readonly scope?: "turn" | "prompt"
  }) => Effect.Effect<readonly FileDiff.Info[], NotFoundError | MessageNotFoundError | TurnRangeError | Snapshot.Error>
  /**
   * Durable admitted session work not yet visible in projected history,
   * ordered by admission. Includes unpromoted user and synthetic inputs and
   * unhandled compaction barriers.
   */
  readonly inbox: (sessionID: SessionSchema.ID) => Effect.Effect<SessionInbox.Info[], NotFoundError>
  readonly cancelInbox: (input: InboxItemRef) => Effect.Effect<void, NotFoundError | InboxConflictError>
  readonly steerInbox: (input: InboxItemRef) => Effect.Effect<void, NotFoundError | InboxConflictError>
  readonly queueInbox: (input: InboxItemRef) => Effect.Effect<void, NotFoundError | InboxConflictError>
  /**
   * Durable, ordered session log read. Replays durable session bus after
   * the exclusive `after` cursor, emits a `Synced` marker at the captured
   * replay watermark, then continues live when `follow` is set.
   * The marker's seq may exceed the last emitted event because other durable
   * bus share the aggregate's sequence space.
   */
  readonly log: (input: {
    sessionID: SessionSchema.ID
    after?: number
    follow?: boolean
  }) => Stream.Stream<SessionEvent.DurableEvent | EventLog.Synced, NotFoundError>
  readonly switchAgent: (input: { sessionID: SessionSchema.ID; agent: Agent.ID }) => Effect.Effect<void, NotFoundError>
  readonly switchModel: (input: { sessionID: SessionSchema.ID; model: Model.Ref }) => Effect.Effect<void, NotFoundError>
  readonly rename: (input: { sessionID: SessionSchema.ID; title: string }) => Effect.Effect<void, NotFoundError>
  readonly setMetadata: (input: {
    sessionID: SessionSchema.ID
    metadata: SessionSchema.Metadata
  }) => Effect.Effect<void, NotFoundError>
  readonly setPermissions: (input: {
    sessionID: SessionSchema.ID
    permissions: Permission.Ruleset
  }) => Effect.Effect<void, NotFoundError>
  readonly move: SessionMove.Interface["move"]
  readonly destination: SessionMove.Interface["destination"]
  readonly prompt: (
    input: Parameters<Session.Handle["prompt"]>[0] & {
      sessionID: SessionSchema.ID
      /**
       * The agent and model the session moves to with this prompt, for a caller that changes them before it hands the
       * session work (a command that names them, the Agent tool continuing a child as another agent). The one trust read
       * that admits the prompt decides them too, so a folder whose trust ended gets neither (trust-first, class 12).
       */
      switchTo?: { readonly agent?: Agent.ID; readonly model?: Model.Ref }
    },
  ) => Gated<ReturnType<Session.Handle["prompt"]>>
  /** Generates text from current Session context without admitting input or mutating history. */
  readonly generate: (input: {
    sessionID: SessionSchema.ID
    prompt: string
  }) => Effect.Effect<string, NotFoundError | SessionGenerate.Error | WorkspaceTrust.UntrustedError>
  /** The loaded instruction files and the baseline and pending update the next step would send, without mutating the Session. */
  readonly instructions: (
    sessionID: SessionSchema.ID,
  ) => Effect.Effect<
    SessionInstructionPreview.Result,
    NotFoundError | SessionInstructionPreview.Error | WorkspaceTrust.UntrustedError
  >
  /** What the next request would carry, by category, without recording or sending anything; main sessions only. */
  readonly contextUsage: (
    sessionID: SessionSchema.ID,
  ) => Effect.Effect<
    SessionContextUsage.Info,
    Effect.Error<ReturnType<typeof SessionContextUsage.analyze>> | WorkspaceTrust.UntrustedError
  >
  /**
   * What the turn a user prompt of the Session began has spent, as its limits count it: counted from the prompt that set
   * the turn's limits, or from the prompt itself when the turn has none (`SessionTurn.usage`), up to the prompt that
   * began the person's next turn (`SessionTurn.next`). A wake-up after the turn continues it, so its spend is the turn's.
   */
  readonly turnUsage: (input: {
    sessionID: SessionSchema.ID
    messageID: SessionMessage.ID
  }) => Effect.Effect<SessionTurn.Spent, NotFoundError | MessageNotFoundError | MessageDecodeError>
  /** What the session and its subagents have cost, by model, from the stored rows alone. */
  readonly cost: (
    sessionID: SessionSchema.ID,
  ) => Effect.Effect<Effect.Success<ReturnType<typeof SessionCost.summary>>, NotFoundError>
  readonly command: (input: {
    sessionID: SessionSchema.ID
    command: string
    text: string
    files?: PromptInput.Prompt["files"]
    agents?: PromptInput.Prompt["agents"]
    skills?: PromptInput.Prompt["skills"]
    delivery?: SessionInbox.Delivery
  }) => Effect.Effect<
    void,
    NotFoundError | Command.NotFoundError | Command.ExecutionError | WorkspaceTrust.UntrustedError
  >
  readonly shell: (
    input: Parameters<Session.Handle["shell"]>[0] & { sessionID: SessionSchema.ID },
  ) => Gated<ReturnType<Session.Handle["shell"]>>
  readonly skill: (
    input: Parameters<Session.Handle["skill"]>[0] & { sessionID: SessionSchema.ID },
  ) => Gated<ReturnType<Session.Handle["skill"]>>
  readonly compact: (
    input: CompactInput,
  ) => Effect.Effect<SessionInbox.Compaction, NotFoundError | CompactionConflictError | WorkspaceTrust.UntrustedError>
  readonly wait: (id: SessionSchema.ID) => Effect.Effect<void, NotFoundError>
  readonly active: Effect.Effect<ReadonlySet<SessionSchema.ID>>
  readonly background: (sessionID: SessionSchema.ID) => Effect.Effect<void, NotFoundError>
  readonly resume: (
    sessionID: SessionSchema.ID,
  ) => Effect.Effect<void, NotFoundError | SessionRunner.RunError | WorkspaceTrust.UntrustedError>
  readonly interrupt: (sessionID: SessionSchema.ID, options?: { readonly resume?: boolean }) => Effect.Effect<boolean>
  /**
   * Kills every shell command the Session still has running in its Location, for the end of the run that started them:
   * none of them reports back, and every shell notice still waiting in the inbox is cancelled (the person's own `!`
   * commands excepted).
   */
  readonly abandonShells: (sessionID: SessionSchema.ID) => Effect.Effect<void, NotFoundError>
  readonly synthetic: (input: SyntheticInput) => Gated<ReturnType<Session.Handle["synthetic"]>>
  /**
   * Admits the outcome of work that already ran, such as a finished shell command or subagent, as `synthetic` does but
   * without the trust gate: it records what happened, and a drain still starts only in a trusted folder, so a notice for
   * a folder whose trust ended waits in the inbox until it is trusted again. Not for new work: that goes through
   * `synthetic`.
   */
  readonly notice: (input: SyntheticInput & { text: ModelText.Text }) => ReturnType<Session.Handle["synthetic"]>
  readonly revert: {
    readonly stage: (input: {
      sessionID: SessionSchema.ID
      messageID: SessionMessage.ID
      files?: boolean
    }) => Effect.Effect<SessionSchema.Revert, NotFoundError | MessageNotFoundError | BusyError | Snapshot.Error>
    readonly clear: (sessionID: SessionSchema.ID) => Effect.Effect<void, NotFoundError | BusyError | Snapshot.Error>
    readonly commit: (sessionID: SessionSchema.ID) => Effect.Effect<void, NotFoundError | BusyError>
    /** Code-only rewind to a prompt's checkpoint; see `SessionRevert.files`. */
    readonly files: (input: {
      sessionID: SessionSchema.ID
      messageID: SessionMessage.ID
      dryRun?: boolean
    }) => Effect.Effect<
      SessionSchema.RewindFiles,
      NotFoundError | MessageNotFoundError | BusyError | RewindError | WorkspaceTrust.UntrustedError
    >
  }
}

export class Service extends Context.Service<Service, Interface>()("@orbit/Session") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const app = yield* App.Metadata
    const database = yield* Database.Service
    const db = database.db
    const bus = yield* Bus.Service
    const projects = yield* Project.Service
    const execution = yield* SessionExecution.Service
    const llm = yield* LLMClient.Service
    const transport = yield* SessionModelTransport.Service
    const store = yield* SessionStore.Service
    const instances = yield* Instance.Service
    const moves = yield* SessionMove.Service
    const jobs = yield* Job.Service
    const environments = yield* SessionEnvironment.Service
    const locations = yield* LocationServiceMap.Service
    const policy = yield* ManagedPolicy.Service
    const host = yield* PermissionMode.Probe
    const trust = yield* WorkspaceTrust.Service
    const fs = yield* FSUtil.Service
    const sessions = yield* Session.make()
    const isDurableSessionEvent = Schema.is(SessionEvent.Durable)
    // The session, once its folder is known to be trusted now. Every operation that admits work, reads the folder or asks
    // a model starts with it; history reads do not (trust-first, class 12).
    const trusted = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
      const session = yield* result.get(sessionID)
      yield* SessionTrust.requireFor(session).pipe(Effect.provideService(Instance.Service, instances))
      return session
    })

    const result = Service.of({
      create: Effect.fn("Session.create")(function* (input) {
        const sessionID = input.id ?? SessionSchema.ID.create()
        const parent = input.parentID ? yield* store.get(input.parentID) : undefined
        if (input.parentID && parent === undefined) return yield* new NotFoundError({ sessionID: input.parentID })
        const location = parent?.location ?? input.location
        if (location === undefined)
          return yield* Effect.die(new Error("Session.create requires either location or an existing parentID"))
        // The folder the session will work in, its own or its parent's, is trusted before its config is read for the mode
        // and before a session of a reused ID is adopted, for every door (trust-first, class 12).
        yield* parent === undefined
          ? SessionTrust.requireAt(location.directory).pipe(
              Effect.provideService(FSUtil.Service, fs),
              Effect.provideService(WorkspaceTrust.Service, trust),
            )
          : SessionTrust.requireFor(parent).pipe(Effect.provideService(Instance.Service, instances))
        const recorded = yield* store.get(sessionID)
        // Decided before anything is written, so a requested mode that policy turns off leaves no session behind. Bypass
        // with bypass taken away is refused as a selection refuses it, before availability, for every door (class 12).
        if (input.permissionMode === "bypass" && input.allowBypass === false)
          return yield* new PermissionMode.BypassInUseError({ sessionID })
        // A taken ID still has a requested mode checked, but not the configured one: that decides only how a new session
        // starts, and its fallback notice would land on the session being adopted.
        const start =
          input.parentID === undefined && (recorded === undefined || input.permissionMode !== undefined)
            ? yield* PermissionMode.starting(locations, policy, host, location, {
                sessionID,
                requested: input.permissionMode,
                allowBypass: input.allowBypass,
              })
            : undefined
        const selected = start === undefined ? undefined : PermissionMode.startSelection(sessionID, start)
        const selection: Bus.PublishInput[] =
          selected === undefined ? [] : [[SessionEvent.PermissionModeSelected, selected, { location }]]
        // Checked by the Location's own rules after the mode, and written with the session in one publish, so a bad
        // entry leaves no session behind and the first prompt already works in them.
        const requested = input.directories ?? []
        const directories =
          requested.length === 0
            ? []
            : yield* Effect.scoped(
                locations.contextEffect(location).pipe(
                  Effect.orDie,
                  Effect.flatMap((context) => Context.get(context, WorkingDirectories.Service).check(requested)),
                ),
              )
        const listed: Bus.PublishInput[] =
          directories.length === 0
            ? []
            : [[SessionEvent.DirectoriesUpdated, { sessionID, directories: [...directories] }, { location }]]
        // A reused ID is adopted last, once the request's mode and directories pass, so a taken ID never answers a
        // request those checks refuse (spec §2a step 5).
        if (recorded) return recorded
        const project = yield* projects.resolve(location.directory)
        const projected = yield* bus
          .publishAll([
            [
              SessionEvent.Created,
              {
                sessionID,
                slug: Slug.create(),
                version: app.version,
                projectID: project.id,
                parentID: input.parentID,
                location,
                subpath: RelativePath.make(path.relative(project.directory, location.directory).replaceAll("\\", "/")),
                title: StoredTitle.of(input.title),
                agent: start?.mode === "plan" ? PlanMode.agent : input.agent,
                // Children inherit metadata and permissions the way they inherit
                // location, so host policies that read them treat the family uniformly.
                metadata: input.metadata ?? parent?.metadata,
                // A rule the creator gives keeps no origin: the session's rules are its own whatever they claim (class 8).
                permissions:
                  input.permissions === undefined ? parent?.permissions : Permission.written(input.permissions),
                model: input.model
                  ? {
                      id: Model.ID.make(input.model.id),
                      providerID: input.model.providerID,
                      variant: input.model.variant,
                    }
                  : undefined,
              },
              { location },
            ],
            ...listed,
            ...selection,
          ])
          .pipe(
            Effect.as({ type: "created" } as const),
            Effect.catchDefect((defect) => {
              if (!(defect instanceof SessionProjector.SessionAlreadyProjected)) {
                return Effect.die(defect)
              }
              // Concurrent creation lost the projection race. The existing Session identity wins.
              return store
                .get(sessionID)
                .pipe(
                  Effect.flatMap((session) =>
                    session ? Effect.succeed({ type: "existing", session } as const) : Effect.die(defect),
                  ),
                )
            }),
          )
        if (projected.type === "existing") return projected.session
        // TODO: Restore recorded sessions onto replacement synchronized workspaces in a future API slice.
        return yield* result.get(sessionID).pipe(Effect.orDie)
      }),
      fork: Effect.fn("Session.fork")(function* (input) {
        const parent = yield* trusted(input.sessionID)
        const sessionID = SessionSchema.ID.create()
        const inherited = yield* db
          .transaction(() =>
            Effect.gen(function* () {
              // The boundary and the tail check read one snapshot, so a row that settles in between cannot split them.
              const boundary = yield* db
                .select({ id: SessionMessageTable.id, seq: SessionMessageTable.seq })
                .from(SessionMessageTable)
                .where(
                  and(
                    eq(SessionMessageTable.session_id, input.sessionID),
                    input.before ? eq(SessionMessageTable.id, input.before) : undefined,
                  ),
                )
                .orderBy(desc(SessionMessageTable.seq))
                .limit(1)
                .get()
                .pipe(Effect.orDie)
              if (!boundary) return undefined
              const state = yield* InstructionState.values(db, parent.id)
              const exact = input.prompt === "exact"
              // Settled means what the fork copies: unfinished assistants, shells and compactions stay behind.
              const settledAfter = exact
                ? yield* db
                    .select({ id: SessionMessageTable.id })
                    .from(SessionMessageTable)
                    .where(
                      and(
                        eq(SessionMessageTable.session_id, parent.id),
                        input.before
                          ? gte(SessionMessageTable.seq, boundary.seq)
                          : gt(SessionMessageTable.seq, boundary.seq),
                        ...SessionProjector.settledRows,
                      ),
                    )
                    .limit(1)
                    .get()
                    .pipe(Effect.orDie)
                : undefined
              return {
                boundary,
                notTail: settledAfter !== undefined,
                instructions: state?.current,
                baseline: exact ? state?.initial : undefined,
                instructionEntries: yield* InstructionEntry.snapshot(db, parent.id),
              }
            }),
          )
          .pipe(Effect.orDie)
        if (!inherited) {
          if (input.before)
            return yield* new MessageNotFoundError({ sessionID: input.sessionID, messageID: input.before })
          return yield* new ForkEmptyError({ sessionID: input.sessionID })
        }
        if (inherited.notTail)
          return yield* new ForkBoundaryError({ sessionID: input.sessionID, messageID: inherited.boundary.id })
        // The fork adopts the parent's newest instruction values rather than the
        // values in effect at the boundary; copied history may contain frozen
        // instruction-update text the initial baseline already reflects.
        yield* bus.publish(SessionEvent.Forked, {
          sessionID,
          parentID: parent.id,
          boundary: { type: input.before ? "before" : "through", messageID: inherited.boundary.id },
          instructions: inherited.instructions,
          baseline: inherited.baseline,
          instructionEntries: inherited.instructionEntries,
        })
        return yield* result.get(sessionID).pipe(Effect.orDie)
      }),
      get: (sessionID) => sessions.forSession(sessionID).get(),
      trusted,
      turnFallback: Effect.fn("Session.turnFallback")(function* (sessionID) {
        yield* result.get(sessionID)
        return (yield* SessionTurn.current(db, sessionID)).fallback
      }),
      environment: Effect.fn("Session.environment")(function* (input) {
        yield* result.get(input.sessionID)
        if (input.variables !== undefined) yield* environments.set(input.sessionID, input.variables)
        return yield* environments.get(input.sessionID)
      }),
      view: (input) => sessions.forSession(input.sessionID).view(input),
      remove: Effect.fn("Session.remove")(function* (sessionID) {
        yield* result.get(sessionID)
        yield* execution.interrupt(sessionID)
        yield* execution.awaitIdle(sessionID)
        yield* transport.close(sessionID)
        const children = yield* result.list({ parentID: sessionID })
        yield* Effect.forEach(children.data, (child) => result.remove(child.id), { concurrency: 1, discard: true })
        yield* environments.clear(sessionID)
        yield* bus.publish(SessionEvent.Deleted, { sessionID })
        yield* bus.remove(sessionID)
      }),
      list: Effect.fn("Session.list")(function* (input) {
        return { data: yield* store.list(input) }
      }),
      messages: Effect.fn("Session.messages")(function* (input) {
        yield* result.get(input.sessionID)
        return yield* store.messages(input)
      }),
      message: (input) => sessions.forSession(input.sessionID).message(input.messageID),
      context: Effect.fn("Session.context")(function* (sessionID) {
        yield* result.get(sessionID)
        return yield* store.context(sessionID)
      }),
      diff: Effect.fn("Session.diff")(function* (input) {
        const session = yield* result.get(input.sessionID)
        const active = yield* execution.isActive(input.sessionID)
        return yield* SessionDiff.turn(db, locations, {
          session,
          active,
          from: input.from,
          to: input.to,
          context: input.context,
          scope: input.scope,
        })
      }),
      inbox: (sessionID) => sessions.forSession(sessionID).inbox(),
      cancelInbox: (input) => sessions.forSession(input.sessionID).cancelInbox(input.inboxID),
      steerInbox: (input) => sessions.forSession(input.sessionID).steerInbox(input.inboxID),
      queueInbox: (input) => sessions.forSession(input.sessionID).queueInbox(input.inboxID),
      log: (input) =>
        Stream.unwrap(
          result
            .get(input.sessionID)
            .pipe(Effect.as(bus.log({ aggregateID: input.sessionID, after: input.after, follow: input.follow }))),
        ).pipe(
          Stream.filter(
            (item): item is SessionEvent.DurableEvent | EventLog.Synced =>
              Bus.isSynced(item) || isDurableSessionEvent(item),
          ),
        ),
      prompt: Effect.fn("Session.prompt")(function* ({ switchTo, ...input }) {
        const session = yield* trusted(input.sessionID)
        const handle = sessions.forSession(input.sessionID)
        if (switchTo?.agent !== undefined && switchTo.agent !== session.agent)
          yield* handle.switchAgent({ agent: switchTo.agent })
        if (switchTo?.model !== undefined) yield* handle.switchModel({ model: switchTo.model })
        return yield* handle.prompt(input)
      }),
      generate: Effect.fn("Session.generate")(function* (input) {
        const session = yield* trusted(input.sessionID)
        return yield* SessionGenerate.generate({ session, prompt: input.prompt }).pipe(
          Effect.provideService(Bus.Service, bus),
          Effect.provideService(Instance.Service, instances),
          Effect.provideService(Database.Service, database),
          Effect.provideService(LLMClient.Service, llm),
        )
      }),
      instructions: Effect.fn("Session.instructions")(function* (sessionID) {
        const session = yield* trusted(sessionID)
        return yield* SessionInstructionPreview.preview(session).pipe(
          Effect.provideService(Instance.Service, instances),
          Effect.provideService(Database.Service, database),
        )
      }),
      contextUsage: (sessionID) =>
        trusted(sessionID).pipe(
          Effect.andThen(
            SessionContextUsage.analyze(sessionID).pipe(
              Effect.provideService(SessionStore.Service, store),
              Effect.provideService(Instance.Service, instances),
              Effect.provideService(Database.Service, database),
            ),
          ),
        ),
      turnUsage: Effect.fn("Session.turnUsage")(function* (input) {
        yield* result.get(input.sessionID)
        const prompt = yield* db
          .select({ seq: SessionMessageTable.seq, time: SessionMessageTable.time_created })
          .from(SessionMessageTable)
          .where(
            and(
              eq(SessionMessageTable.session_id, input.sessionID),
              eq(SessionMessageTable.id, input.messageID),
              eq(SessionMessageTable.type, "user"),
            ),
          )
          .get()
          .pipe(Effect.orDie)
        if (!prompt) return yield* new MessageNotFoundError({ sessionID: input.sessionID, messageID: input.messageID })
        // The turn as it stood just after the prompt: a limit counts from the prompt that set it.
        const turn = yield* SessionTurn.current(db, input.sessionID, { seq: prompt.seq + 1 })
        // A later turn's spend is not this one's, however late the figure is read.
        const until = yield* SessionTurn.next(db, input.sessionID, prompt.seq)
        const spent = yield* SessionTurn.usage(db, input.sessionID, {
          ...(turn.options ?? { seq: prompt.seq, time: DateTime.makeUnsafe(prompt.time) }),
          until,
        })
        return { steps: spent.steps, cost: spent.cost, counted: spent.tokens, breakdown: spent.breakdown }
      }),
      cost: (sessionID) => SessionCost.summary(sessionID).pipe(Effect.provideService(Database.Service, database)),
      command: Effect.fn("Session.command")(function* (input) {
        const session = yield* trusted(input.sessionID)
        return yield* SessionCommand.execute({ ...input, session }).pipe(
          Effect.provideService(Instance.Service, instances),
        )
      }),
      shell: (input) =>
        trusted(input.sessionID).pipe(Effect.andThen(sessions.forSession(input.sessionID).shell(input))),
      skill: (input) =>
        trusted(input.sessionID).pipe(Effect.andThen(sessions.forSession(input.sessionID).skill(input))),
      switchAgent: (input) => sessions.forSession(input.sessionID).switchAgent(input),
      switchModel: (input) => sessions.forSession(input.sessionID).switchModel(input),
      rename: (input) => sessions.forSession(input.sessionID).rename(input),
      setMetadata: (input) => sessions.forSession(input.sessionID).setMetadata(input),
      setPermissions: (input) => sessions.forSession(input.sessionID).setPermissions(input),
      move: moves.move,
      destination: moves.destination,
      compact: (input) =>
        trusted(input.sessionID).pipe(Effect.andThen(sessions.forSession(input.sessionID).compact(input))),
      wait: (sessionID) => sessions.forSession(sessionID).wait(),
      active: execution.active,
      background: Effect.fn("Session.background")(function* (sessionID) {
        yield* result.get(sessionID)
        const backgrounded = yield* jobs.backgroundAll({ sessionID })
        if (backgrounded.length === 0) return
        // A notice about work already running, which waits in the inbox like any other while the folder is not trusted.
        yield* result
          .notice({
            sessionID,
            text: ModelText.join(
              [
                ModelText.orbit`User requested that active blocking work be moved to the background.`,
                ModelText.orbit``,
                ModelText.orbit`Backgrounded work:`,
                ...backgrounded.map(
                  (job) =>
                    ModelText.orbit`- ${ModelText.block("session", job.type, "line")}: ${ModelText.block("session", job.title || job.id, "line")}`,
                ),
                ModelText.orbit``,
                ModelText.orbit`The backgrounded work is still unfinished. Move on to other work if you can. If there is nothing else useful to do, finish your response. Do not wait, sleep, poll, or report the backgrounded work as complete until a later completion notification is added to the conversation.`,
              ],
              ModelText.orbit`\n`,
            ),
          })
          .pipe(Effect.catchTag("Session.SyntheticConflictError", Effect.die))
      }),
      resume: (sessionID) => trusted(sessionID).pipe(Effect.andThen(sessions.forSession(sessionID).resume())),
      synthetic: (input) =>
        trusted(input.sessionID).pipe(Effect.andThen(sessions.forSession(input.sessionID).synthetic(input))),
      notice: (input) => sessions.forSession(input.sessionID).synthetic(input),
      interrupt: (sessionID, options) => sessions.forSession(sessionID).interrupt(options),
      abandonShells: Effect.fn("Session.abandonShells")(function* (sessionID) {
        const session = yield* result.get(sessionID)
        const shell = yield* Shell.Service.pipe(instances.provide(session))
        yield* shell.abandon(sessionID)
        // Every shell notice still waiting goes, not only those of the commands just killed: one that finished as the run
        // ended would otherwise wake the Session outside any run. The person's own `!` command is their input and stays.
        const pending = (yield* result.inbox(sessionID)).filter(
          (item) =>
            item.type === "synthetic" &&
            item.payload.metadata?.source === "shell" &&
            item.payload.metadata.origin !== "user",
        )
        yield* Effect.forEach(
          pending,
          (item) => result.cancelInbox({ sessionID, inboxID: item.id }).pipe(Effect.ignore),
          { discard: true },
        )
      }),
      revert: {
        stage: (input) => sessions.forSession(input.sessionID).revert.stage(input),
        clear: (sessionID) => sessions.forSession(sessionID).revert.clear(),
        commit: (sessionID) => sessions.forSession(sessionID).revert.commit(),
        files: (input) => sessions.forSession(input.sessionID).revert.files(input),
      },
    })

    return result
  }),
)

export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.global> = Node.makeGlobalNode({
  service: Service,
  layer,
  deps: [
    Job.node,
    SessionEnvironment.node,
    Database.node,
    Bus.node,
    Project.node,
    SessionExecution.node,
    SessionModelTransport.node,
    llmClient,
    SessionStore.node,
    Instance.node,
    SessionInbox.node,
    SessionMove.node,
    SessionProjector.node,
    LocationServiceMap.node,
    ManagedPolicy.node,
    // Built with this service, so the first session's starting mode already sees the managed settings. Otherwise only a
    // Location's config reads them, and a Location starts later or, when it is broken, not at all.
    ManagedSettings.node,
    PermissionMode.probeNode,
    FSUtil.node,
    App.node,
    WorkspaceTrust.node,
  ],
})
