export * as PermissionMode from "./mode.js"

import { eq, isNotNull, sql } from "drizzle-orm"
import { Context, type Duration, Effect, Exit, Layer, Option, Schema, type Scope } from "effect"
import { Agent } from "@orbit/schema/agent"
import type { Document, Entry } from "@orbit/schema/config"
import { Location } from "@orbit/schema/location"
import { Permission } from "@orbit/schema/permission"
import { AbsolutePath } from "@orbit/schema/schema"
import { makeGlobalNode, makeLocationNode } from "@orbit/util/effect/app-node"
import { plain } from "@orbit/util/plain"
import type { Bus } from "../bus.js"
import { Config } from "../config.js"
import type { Database } from "../database/database.js"
import { KeyedMutex } from "../effect/keyed-mutex.js"
import type { LocationServiceMap } from "../location-service-map.js"
import type { ManagedPolicy } from "../managed-policy.js"
import { PlanMode } from "../plan-mode.js"
import type { NotFoundError } from "../session/error.js"
import { SessionEvent } from "../session/event.js"
import { SessionSchema } from "../session/schema.js"
import { SessionTable } from "../session/sql.js"
import { PermissionPolicy } from "./policy.js"

/**
 * The permission mode is a durable fact of a top-level session: `session.permission.mode.selected` keeps it, so a
 * restart or a subagent never runs wider than the session was left. Plan is not kept as a mode. It is the plan agent,
 * and the mode kept beside it is what leaving plan returns to. A subagent session has no mode of its own and follows
 * its top-level session's at each check.
 */

/** A mode that cannot be used now, with why. The class lives in `@orbit/schema` so that clients decode it too. */
export const UnavailableError = Permission.ModeUnavailableError
export type UnavailableError = Permission.ModeUnavailableError

/**
 * Why a mode cannot be used, checked in this order and reported one at a time: the server runs as root outside a
 * sandbox, policy turns the mode off, the session was not given bypass, or nothing can run the mode yet.
 */
export type Reason = "environment" | "managed" | "not_allowed" | "unsupported"

/** The process the root guard reads: its platform, its user ID (none on Windows) and its environment. */
export interface Process {
  readonly platform: NodeJS.Platform
  readonly uid: number | undefined
  readonly env: Readonly<Record<string, string | undefined>>
}

/** The server's own process, read once when the server starts. */
export class Probe extends Context.Service<Probe, Process>()("@orbit/PermissionMode/Probe") {}

export const probeNode = makeGlobalNode({
  service: Probe,
  layer: Layer.sync(Probe, () =>
    Probe.of({
      platform: process.platform,
      uid: process.getuid?.(),
      env: { ORBIT_SANDBOXED: process.env.ORBIT_SANDBOXED },
    }),
  ),
  deps: [],
})

/**
 * This server process, as the run selections it arms record it. A run's selection ends with the process that made it:
 * a busy period, or a run's selection, of another process undoes it first, and a server that does not recover undoes
 * its own when it stops.
 */
export class Boot extends Context.Service<Boot, { readonly id: string }>()("@orbit/PermissionMode/Boot") {}

// One per process: two servers that share a database are two processes.
const processID = crypto.randomUUID()

export const bootNode = makeGlobalNode({
  service: Boot,
  layer: Layer.succeed(Boot, Boot.of({ id: processID })),
  deps: [],
})

/** What decides whether a mode is available, read at the moment of the check. */
export interface Inputs {
  readonly process: Process
  readonly policy: ManagedPolicy.Current
  /** The config entries of the session's Location, for their `permission.mode` statements. */
  readonly entries: ReadonlyArray<Entry>
  /**
   * Whether bypass has been made available to the session, or, at its creation, whether the create leaves it available.
   * This is the one list of how a top-level session gets bypass and loses it; other comments point here. Only while the
   * server's environment and policy allow bypass, a create gives it when it says `allow_bypass: true` or when the
   * session starts in bypass: the mode the create requests, or, when it requests none, the configured starting
   * `permission_mode` (the person's own config or a trusted project's; an untrusted folder's is withheld). A configured
   * bypass gives nothing to a create that requests another mode, and a create with `allow_bypass: false` gets nothing:
   * its configured bypass starts the session in default, and its requested bypass is refused. A selection gives it with
   * `allow_bypass: true` and takes it away with `allow_bypass: false`. The undo of a run's selection puts it back as it
   * was before the run, again only while the environment and policy allow bypass: it takes away bypass the run's
   * selection gave and gives back bypass the run's selection took away. An import starts as a create that requests no
   * mode, so a configured starting bypass gives it, and the file's own `allowBypass` is never read. A fork starts without
   * it. Nothing else gives it: no config key names it. Every create (no mode and each mode, with `allow_bypass` absent,
   * true and false) and both selections are cells of "bypass availability comes from these ways and no other" in
   * `packages/server/test/session-create-mode.test.ts`; the run's undo is T13 in
   * `packages/server/test/session-permission-mode.test.ts`, the import "SessionTransfer.import: the mode it starts in"
   * in `packages/core/test/session-transfer.test.ts`, and the fork "a fork starts in default" in
   * `packages/core/test/permission/mode.test.ts`.
   */
  readonly allowBypass: boolean
}

/**
 * Why `mode` cannot be used, or undefined when it can. Only bypass and auto can be unavailable. The server decides this
 * for every door that sets a mode, since it is the server that runs the tools.
 */
export function availability(mode: Permission.Mode, inputs: Inputs): UnavailableError | undefined {
  if (mode !== "bypass" && mode !== "auto") return undefined
  const refuse = (reason: Reason, message: string) => new UnavailableError({ mode, reason, message })
  const host = inputs.process
  // The root guard: a sandbox says so explicitly, as `1` or `true` in any case. Nothing is guessed from the machine.
  const sandboxed = host.env.ORBIT_SANDBOXED === "1" || host.env.ORBIT_SANDBOXED?.toLowerCase() === "true"
  if (mode === "bypass" && host.platform !== "win32" && host.uid === 0 && !sandboxed)
    return refuse(
      "environment",
      "The bypass permission mode cannot be used while the server runs as root; set ORBIT_SANDBOXED=1 in the server's environment when it runs in a sandbox",
    )
  const organization = inputs.policy.organization
  const by = organization ? `${plain(organization)}'s policy` : "organization policy"
  const flag =
    mode === "bypass"
      ? inputs.policy.restrictions.disable_bypass_permissions
      : inputs.policy.restrictions.disable_auto_mode
  if (flag === true) return refuse("managed", `The ${mode} permission mode is turned off by ${by}`)
  // A managed file that could not be read may have turned the mode off, so it stays off until the file can be read.
  if (inputs.policy.unreadable)
    return refuse(
      "managed",
      `The ${mode} permission mode is turned off because the organization's managed settings could not be read`,
    )
  const statement = PermissionPolicy.modeRefusal(PermissionPolicy.statements(inputs.entries, inputs.policy), mode)
  if (statement !== undefined) return refuse("managed", statement)
  if (mode === "bypass" && !inputs.allowBypass)
    return refuse("not_allowed", "The bypass permission mode has not been made available to this session")
  if (mode === "auto")
    return refuse("unsupported", "The auto permission mode cannot be used yet: nothing here can decide its requests")
  return undefined
}

export class ChildError extends Schema.TaggedError<ChildError>()("PermissionMode.ChildError", {
  sessionID: SessionSchema.ID,
}) {
  override get message() {
    return `Session ${this.sessionID} is a subagent session, which follows the mode of its top-level session`
  }
}

/** A selection that named the mode it expected to replace, made while the session was in another one. */
export class ConflictError extends Schema.TaggedError<ConflictError>()("PermissionMode.ConflictError", {
  sessionID: SessionSchema.ID,
  expected: Permission.Mode,
  mode: Permission.Mode,
}) {
  override get message() {
    return `Session ${this.sessionID} is in the ${this.mode} permission mode, not ${this.expected}`
  }
}

/** A selection, or a create, that would leave the session in bypass while taking bypass away from it. */
export class BypassInUseError extends Schema.TaggedError<BypassInUseError>()("PermissionMode.BypassInUseError", {
  sessionID: SessionSchema.ID,
}) {
  override get message() {
    return `Session ${this.sessionID} cannot be in the bypass permission mode with allow_bypass false`
  }
}

/** Every mode, in the order a client cycles through them, as `state` lists them. */
export const ring: ReadonlyArray<Permission.Mode> = ["default", "accept-edits", "plan", "bypass", "auto", "dont-ask"]

/** The mode a new top-level session starts in, and who chose it. */
export interface Start {
  readonly mode: Permission.Mode
  readonly allowBypass: boolean
  readonly source: "create" | "config"
}

export interface Resolved {
  /** The top-level session whose mode applies. */
  readonly root: SessionSchema.ID
  /** Its mode in force: plan while it runs as the plan agent. */
  readonly rootMode: Permission.Mode
  /** The sessions walked, from the one asked about to the root. */
  readonly chain: ReadonlyArray<SessionSchema.ID>
}

export interface Interface {
  /**
   * Selects the mode of a top-level session. Plan switches to the plan agent, and any other mode leaves it. With scope
   * "run" the selection lasts until the end of the session's busy period that follows it, when the server undoes it.
   * `allowBypass` gives bypass to the session or takes it away with the selection, as `Inputs.allowBypass` lists.
   * `expected` is the mode the selection replaces: when the session is in another one, nothing changes. Every check is
   * made under the session's lock, before anything is written.
   */
  readonly select: (input: {
    readonly sessionID: SessionSchema.ID
    readonly mode: Permission.Mode
    readonly source: Permission.ModeSource
    readonly scope?: "run"
    readonly allowBypass?: boolean
    readonly expected?: Permission.Mode
  }) => Effect.Effect<void, NotFoundError | ChildError | ConflictError | BypassInUseError | UnavailableError>
  /** The mode in force for any session, read now: its top-level session's. */
  readonly resolve: (sessionID: SessionSchema.ID) => Effect.Effect<Resolved, NotFoundError>
  readonly state: (sessionID: SessionSchema.ID) => Effect.Effect<Permission.ModeState, NotFoundError>
}

export class Service extends Context.Service<Service, Interface>()("@orbit/PermissionMode") {}

/**
 * Where Permission reads the mode in force for a session, at each check. The service that keeps the modes waits on the
 * plugins, whose host needs Permission, so Permission cannot depend on it: that service installs its `resolve` here
 * when it is built, for as long as its scope is open. In a stack without it, a check reads no mode (`undefined`), which
 * lifts nothing, refuses nothing for a mode and puts no mode on a question.
 */
export interface Reading {
  readonly install: (resolve: Interface["resolve"]) => Effect.Effect<void, never, Scope.Scope>
  readonly resolve: (sessionID: SessionSchema.ID) => Effect.Effect<Resolved | undefined, NotFoundError>
}

export class Reader extends Context.Service<Reader, Reading>()("@orbit/PermissionMode/Reader") {}

export const readerNode = makeLocationNode({
  service: Reader,
  layer: Layer.sync(Reader, () => {
    const state: { installed?: Interface["resolve"] } = {}
    return Reader.of({
      install: (resolve) =>
        Effect.acquireRelease(
          Effect.sync(() => void (state.installed = resolve)),
          () => Effect.sync(() => void (state.installed === resolve && delete state.installed)),
        ),
      resolve: (sessionID) => state.installed?.(sessionID) ?? Effect.succeed(undefined),
    })
  }),
  deps: [],
})

const isMode = Schema.is(Permission.Mode)
// One line per bad value for the life of the process, so that a long history read again does not flood the log.
const reported = new Set<string>()
// The configured mode a session could not start in, for its client to show once. Kept for the life of the process, and
// outside the Location's services, since a session's start is decided before they run.
const notices = new Map<SessionSchema.ID, string>()

/**
 * One lock per session for every change of its mode: a selection from any Location, the undo of a run's selection, and
 * policy's revocation. It belongs to the process, because the undo runs outside every Location.
 */
export const locks = KeyedMutex.makeUnsafe<SessionSchema.ID>()

/**
 * The sessions whose mode a select or the undo of a run is deciding under their lock. Policy's revocation pass lists the
 * roots kept in bypass or auto, and one of these may have read policy before a change without having written its mode
 * yet, so the pass takes these too. It belongs to the process, as `locks` does, because the undo runs outside every
 * Location.
 */
export const selecting = new Set<SessionSchema.ID>()

/** What the undo of a run reads, as starting a session reads it: the server's process, policy and the session's config. */
export interface Undo {
  readonly bus: Bus.Interface
  readonly db: Database.Interface["db"]
  readonly policy: Context.Service.Shape<typeof ManagedPolicy.Service>
  readonly host: Process
  readonly locations: Context.Service.Shape<typeof LocationServiceMap.Service>
}

/**
 * How long an undo waits for the config of the session's folder. A recovering server awaits its undos before it serves,
 * and each holds the session's lock, so a folder that never answers (an unresponsive network share) is read as one that
 * cannot be read once this passes.
 */
export const UndoReadLimit = Context.Reference<Duration.Input>("@orbit/PermissionMode/UndoReadLimit", {
  defaultValue: () => "10 seconds",
})

/**
 * Undoes the run's selection armed on a session, when there is one: first back to the agent it ran as when the run
 * armed, then to the mode and bypass availability it had before. A run's selections change the agent only by entering or
 * leaving plan, so the agent goes back only when the session is now on the other side of plan from it, whichever of the
 * run's selections crossed. It goes back only while no agent switch came after the run's latest selection, so that
 * another client's or a plan tool's switch outlives the run; the mode is undone either way. The mode and bypass
 * availability are put back only while `availability` allows them, decided as starting a session decides them: a
 * target the server would refuse at that moment, for any reason, is undone to default, and bypass availability to off.
 */
export const revert = Effect.fn("PermissionMode.revert")(function* (
  undo: Undo,
  sessionID: SessionSchema.ID,
  whose?: Whose,
) {
  yield* locks.withLock(sessionID)(
    Effect.suspend(() => {
      selecting.add(sessionID)
      return undoHeld(undo, sessionID, whose)
    }).pipe(Effect.ensuring(Effect.sync(() => selecting.delete(sessionID)))),
  )
})

/**
 * Which armings an undo applies to, by the server process that armed them (`Boot`): undefined for an arming that
 * records none or cannot be read.
 */
export type Whose = (owner: string | undefined) => boolean

/**
 * `revert` for a caller that holds the session's lock (`locks`) and has put it in `selecting`: a select that undoes
 * another process's arming before it arms its own.
 */
export const undoHeld = Effect.fn("PermissionMode.undoHeld")(function* (
  undo: Undo,
  sessionID: SessionSchema.ID,
  whose: Whose = () => true,
) {
  // Read as written and decoded here, so that an arming this build cannot read costs only its own session.
  const row = yield* undo.db
    .select({
      agent: SessionTable.agent,
      directory: SessionTable.directory,
      workspace_id: SessionTable.workspace_id,
      run: sql<string | null>`${SessionTable.permission_run}`,
    })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(Effect.orDie)
  if (row?.run === undefined || row.run === null) return
  const restore = decodeRestore(row.run)
  if (!whose(Option.isSome(restore) ? restore.value.owner : undefined)) return
  if (Option.isNone(restore)) {
    yield* Effect.logWarning("unreadable run-scoped permission mode, undone to default", { sessionID })
    return yield* undo.bus.publish(SessionEvent.PermissionModeSelected, {
      sessionID,
      mode: "default",
      source: "revert",
    })
  }
  // Decided when the undo runs, since policy, the folder's config or the server's process can turn a mode off after
  // the run's selection recorded its target. Policy is read after the folder's config, which can take a while to
  // load, so only the decision comes between that read and the write; a change that still lands in between is the
  // revocation pass's, which takes this session from `selecting`.
  const entries = yield* read(
    undo.locations,
    Location.Ref.make({
      directory: AbsolutePath.make(row.directory),
      workspaceID: row.workspace_id ?? undefined,
    }),
    sessionID,
    "location config could not be read, so no permission.mode statement of it applies to a run's undo",
    yield* UndoReadLimit,
  )
  const inputs = { process: undo.host, policy: undo.policy.current(), entries, allowBypass: true }
  const target = yield* parse(restore.value.mode, `the run-scoped permission mode of session ${sessionID}`)
  const refused = availability(target, inputs)
  if (refused !== undefined)
    yield* Effect.logWarning("a run's undo target is unavailable, undone to default", {
      sessionID,
      mode: target,
      reason: refused.reason,
    })
  const reverted = [
    SessionEvent.PermissionModeSelected,
    {
      sessionID,
      mode: refused === undefined ? target : "default",
      allow_bypass: restore.value.allow_bypass && availability("bypass", inputs) === undefined,
      source: "revert",
    },
  ] as const
  // No agent to go back to when nothing crossed plan, or when the first switch after the arming named none. A session
  // with one has switched since, so it has an agent of its own; that check only narrows the type.
  const back = restore.value.back
  if (
    restore.value.moved ||
    back === undefined ||
    back === null ||
    row.agent === null ||
    (row.agent === PlanMode.agent) === (back === PlanMode.agent)
  )
    return yield* undo.bus.publishAll([reverted])
  yield* undo.bus.publishAll([
    [SessionEvent.AgentSelected, { sessionID, agent: Agent.ID.make(back), previous: Agent.ID.make(row.agent) }],
    reverted,
  ])
})

// What the projector keeps in `permission_run` while a run is armed (`SessionTable.permission_run`).
const decodeRestore = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      mode: Schema.String,
      allow_bypass: Schema.Boolean,
      back: Schema.optional(Schema.NullOr(Schema.String)),
      moved: Schema.Boolean,
      owner: Schema.optional(Schema.String),
    }),
  ),
)

/**
 * Undoes every run's selection still armed, or those `whose` names. A server that recovers undoes them all when it
 * starts (`SessionRestart.revertRuns`), before it admits any request or resumes any execution: the runs that made them
 * ended with the server that stopped. A server that does not recover undoes its own when it stops
 * (`SessionRestart.revertOwnRuns`).
 */
export const revertAll = Effect.fn("PermissionMode.revertAll")(function* (undo: Undo, whose?: Whose) {
  const armed = yield* undo.db
    .select({ id: SessionTable.id })
    .from(SessionTable)
    .where(isNotNull(SessionTable.permission_run))
    .all()
    .pipe(Effect.orDie)
  yield* Effect.forEach(armed, (row) => revert(undo, row.id, whose), { discard: true })
})

/** Why a top-level session started in default instead of its configured mode, when it did. */
export const notice = (sessionID: SessionSchema.ID) => notices.get(sessionID)

/** A known mode gives itself, and anything else default, with one log line naming the value and where it was found. */
export const parse = (value: string, origin: string): Effect.Effect<Permission.Mode> => {
  if (isMode(value)) return Effect.succeed(value)
  if (reported.has(value)) return Effect.succeed("default")
  reported.add(value)
  return Effect.logWarning("unknown permission mode, read as default", { value: plain(value), from: origin }).pipe(
    Effect.as("default" as const),
  )
}

/**
 * The starting mode of a new top-level session in `location`: the requested one, else the configured `permission_mode`,
 * else default. A requested mode that is unavailable fails; a configured one starts the session in default instead,
 * with one log line and a notice in `state`. Bypass is available to the session when it starts as `Inputs.allowBypass`
 * lists: starting in bypass (that mode, requested or configured) or `allowBypass` gives it unless the server's
 * environment or policy refuses it, and `allowBypass` false withholds it. The configured mode is read only when no mode
 * is requested, so a configured bypass gives nothing to a create that requests another mode. The Location's config is
 * read for its `permission.mode` statements only when a mode that they can turn off is asked for; a requested mode is
 * kept when that config cannot be read, with one log line, since the Location then runs nothing until it can be read.
 */
export const starting = Effect.fn("PermissionMode.starting")(function* (
  locations: Context.Service.Shape<typeof LocationServiceMap.Service>,
  policy: Context.Service.Shape<typeof ManagedPolicy.Service>,
  host: Process,
  location: Location.Ref,
  input: {
    readonly sessionID: SessionSchema.ID
    readonly requested?: Permission.Mode
    readonly allowBypass?: boolean
  },
) {
  const asks =
    input.requested === undefined || input.allowBypass === true || PermissionPolicy.switchable.includes(input.requested)
  const entries = asks
    ? yield* read(
        locations,
        location,
        input.sessionID,
        input.requested === undefined
          ? "location config was not read, so the session starts in the default permission mode"
          : "location config could not be read, so no permission.mode statement of it applies to the requested mode",
      )
    : []
  const found = input.requested === undefined ? yield* configured(entries) : undefined
  const mode = input.requested ?? found?.mode ?? "default"
  // Bypass is available at creation unless the request takes it away, as a set with `allow_bypass: false` does: bypass
  // then fails as `not_allowed`, and a configured bypass starts the session in default. `mode` is the mode the session
  // starts in, so a configured bypass counts only when no mode was requested.
  const inputs = { process: host, policy: policy.current(), entries, allowBypass: input.allowBypass !== false }
  const bypass = availability("bypass", inputs) === undefined
  const allowBypass = (mode === "bypass" || input.allowBypass === true) && bypass
  const source = found === undefined ? "create" : "config"
  const refused = availability(mode, inputs)
  if (refused === undefined) return { mode, allowBypass, source } satisfies Start
  if (found === undefined) return yield* refused
  notices.set(input.sessionID, `${refused.message}, so the session started in default.`)
  yield* Effect.logWarning("configured permission mode is unavailable, so the session starts in default", {
    sessionID: input.sessionID,
    mode,
    reason: refused.reason,
    from: found.origin,
  })
  return { mode: "default", allowBypass, source } satisfies Start
})

/**
 * The mode a create that requests none and does not withhold bypass starts in, as `starting` decides it: the configured
 * `permission_mode` while `availability` allows it, else default. `config.effective` reports it, so a client can show the
 * mode its first session starts in before it creates one.
 */
export const configuredStart = Effect.fnUntraced(function* (inputs: Omit<Inputs, "allowBypass">) {
  const found = yield* configured(inputs.entries)
  if (found === undefined || availability(found.mode, { ...inputs, allowBypass: true }) !== undefined) return "default"
  return found.mode
})

/**
 * The selection a new top-level session writes for its start, if any. Plan is written as the plan agent instead, so its
 * selection keeps default, and a session in default with bypass unavailable needs none.
 */
export const startSelection = (sessionID: SessionSchema.ID, start: Start) =>
  (start.mode !== "default" && start.mode !== "plan") || start.allowBypass
    ? {
        sessionID,
        mode: start.mode === "plan" ? "default" : start.mode,
        source: start.source,
        ...(start.allowBypass ? { allow_bypass: true } : {}),
      }
    : undefined

/**
 * The Location's config entries. They are read without starting the Location's services, so creating a session runs
 * none of them. A Location whose config cannot be read gives no entries, with one log line; its first prompt reports why
 * the Location failed.
 */
const read = Effect.fn("PermissionMode.read")(function* (
  locations: Context.Service.Shape<typeof LocationServiceMap.Service>,
  location: Location.Ref,
  sessionID: SessionSchema.ID,
  warning: string,
  limit?: Duration.Input,
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const entries = (
        locations.config?.(location) ?? locations.contextEffect(location).pipe(Effect.map(Context.get(Config.Service)))
      ).pipe(Effect.flatMap((config) => config.entries()))
      // A read past its limit is one that cannot be read.
      const read = yield* Effect.exit(limit === undefined ? entries : entries.pipe(Effect.timeout(limit)))
      if (Exit.isSuccess(read)) return read.value
      yield* Effect.logWarning(warning, { sessionID, directory: location.directory })
      return []
    }),
  )
})

/** The configured mode, from the last document that sets one, and the file that set it. */
const configured = Effect.fnUntraced(function* (entries: ReadonlyArray<Entry>) {
  const document = entries.findLast(
    (entry): entry is Document => entry.type === "document" && entry.info.permission_mode !== undefined,
  )
  if (document?.info.permission_mode === undefined) return undefined
  const origin = document.path ?? `${document.scope ?? "user"} config`
  return { mode: yield* parse(document.info.permission_mode, origin), origin }
})
