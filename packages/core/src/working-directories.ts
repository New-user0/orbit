export * as WorkingDirectories from "./working-directories.js"

import path from "path"
import { Context, Data, Effect, Layer, Schema, Semaphore } from "effect"
import type { Entry } from "@orbit/schema/config"
import { makeLocationNode } from "@orbit/util/effect/app-node"
import { FolderName } from "@orbit/util/folder-name"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { LinkShare } from "@orbit/util/link-share"
import { Bus } from "./bus.js"
import { Config } from "./config.js"
import { Instructions } from "./instructions/index.js"
import { Location } from "./location.js"
import { ProjectTrust } from "./project-trust.js"
import { AbsolutePath } from "./schema.js"
import { NotFoundError } from "./session/error.js"
import { SessionEvent } from "./session/event.js"
import { ModelText } from "./session/model-text.js"
import { SessionRoot } from "./session/root.js"
import type { SessionSchema } from "./session/schema.js"
import { SessionStore } from "./session/store.js"

/**
 * The working directories of a session: folders outside the project that the file tools and the shell reach without
 * the folder question, as the reference's added directories are. They come from `additional_directories` in the config
 * of every scope, which an untrusted folder does not supply (trust-first, and `ConfigTrust` withholds the key, class 8),
 * and from the top-level session's own list (`set`), which every session of its family reads. `Permission` places an
 * allow for each (`Agent.placeWorkingDirectories`), which decides a place only when every place it really leads to is
 * in the real folder (class 4).
 */

/** One working directory: the folder as its entry names it, where it really is, and where it came from. */
export interface Directory {
  readonly folder: AbsolutePath
  readonly real: AbsolutePath
  readonly source: "config" | "session"
}

export const Reason = Schema.Literals(["missing", "not-directory", "share", "wildcard", "relative"])
export type Reason = typeof Reason.Type

/** `set` refused an entry, and with it the whole list: nothing was written and the session keeps the list it had. */
export class InvalidError extends Schema.TaggedError<InvalidError>()("WorkingDirectories.InvalidError", {
  directory: Schema.String,
  reason: Reason,
}) {
  override get message() {
    return `${this.directory} cannot be a working directory: ${explain[this.reason]}`
  }
}

export interface Interface {
  /**
   * The working directories of `sessionID`: every scope's entries, in the config's order, then its top-level session's
   * own list, each real folder once with the first spelling that names it. Each part is made once for each reading of
   * what it comes from, and again after that changes, so one bad entry is logged once, not at every check. An entry is
   * skipped, with one log line, when it is a share or device spelling or its name holds `*` or `?` (outside Windows also
   * `\`), as written or as it resolves from the session folder (both before anything reads the disk), when its links do
   * not end or lead to a share or to a folder whose name holds one of those, when it is not there (a debug line), or
   * when it is not a folder; one inside the session folder or the project's worktree is left out with no line, since it
   * adds nothing (class 7).
   */
  readonly current: (sessionID: SessionSchema.ID) => Effect.Effect<readonly Directory[]>
  /**
   * Whether `place` is in a working directory of `sessionID`, by the folder's name or where it really is, and every
   * place in `leads` (where `place` really leads, as `ProjectTrust.leads` gives it) is in a real working directory.
   */
  readonly contains: (sessionID: SessionSchema.ID, place: string, leads: readonly string[]) => Effect.Effect<boolean>
  /**
   * Replaces the own list of the top-level session of `sessionID` (itself, or the root of its subagent chain) with
   * `directories`, each read from the session folder. One entry that is not a folder that is there, or that names a
   * share, a device or a wildcard, refuses the whole call before anything is written. Entries inside the session folder
   * or the project's worktree, and repeats of a real folder, are left out; a list equal to the one the session has
   * writes nothing.
   */
  readonly set: (
    sessionID: SessionSchema.ID,
    directories: readonly string[],
  ) => Effect.Effect<void, InvalidError | NotFoundError>
  /**
   * The list `set` would write for `directories`, checked as `set` checks it, for a session that does not exist yet:
   * `Session.create` writes it with the session, so no moment passes in which the session runs without it.
   */
  readonly check: (directories: readonly string[]) => Effect.Effect<readonly AbsolutePath[], InvalidError>
  /**
   * The instruction that names the working directories to the model. A change reaches the model as an update in its
   * history, so the start of the prompt stays as it was.
   */
  readonly source: (session: SessionSchema.Info) => Instructions.List
}

export class Service extends Context.Service<Service, Interface>()("@orbit/WorkingDirectories") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const config = yield* Config.Service
    const location = yield* Location.Service
    const fs = yield* FSUtil.Service
    const trust = yield* ProjectTrust.Service
    const store = yield* SessionStore.Service
    const global = yield* Global.Service
    const worktree = path.resolve(location.project.directory)
    // The project's folders as the disk has them, as FileAccess reads them: a place in one is never asked about, so an
    // entry there adds nothing.
    const own = yield* Effect.forEach(
      [location.directory, ...(worktree === path.parse(worktree).root ? [] : [worktree])],
      (folder) => fs.resolve(folder).pipe(Effect.map(FSUtil.normalizePath)),
    )
    // The entries each part was last made from, and that part. One maker at a time, so two checks that meet a change
    // make the part once.
    const lock = Semaphore.makeUnsafe(1)
    const made: { last?: { readonly entries: readonly Entry[]; readonly set: readonly Directory[] } } = {}
    const listed = new Map<SessionSchema.ID, { readonly key: string; readonly set: readonly Directory[] }>()

    // An entry as a working directory, or why it is not one. Its spelling, as written and as it resolves from the
    // session folder or the home folder, is checked before anything reads the disk (`FolderName.refusal`, which every
    // door that names a working folder asks), and where it really is after. Undefined when it is in the session folder
    // or the project's worktree.
    const inspect = Effect.fnUntraced(function* (entry: string, source: Directory["source"]) {
      const folder = FSUtil.resolveNamed(location.directory, entry, global.home)
      if (folder === undefined)
        return yield* refuse(entry, "relative", "its name holds a null byte or is relative to another drive", { entry })
      const named = FolderName.refusal(entry) ?? FolderName.refusal(folder)
      if (named !== undefined) return yield* refuse(entry, named, `it is ${explain[named]}`, { entry, folder })
      const leads = yield* trust.leads(folder)
      if (LinkShare.isUnresolved(leads))
        return yield* refuse(entry, "missing", "its links do not end", { entry, folder })
      if (process.platform === "win32" && LinkShare.isShare(leads))
        return yield* refuse(entry, "share", "it leads to a network share", { entry, folder })
      const real = FSUtil.normalizePath(leads)
      const led = FolderName.refusal(real)
      if (led !== undefined) return yield* refuse(entry, led, `it leads to ${explain[led]}`, { entry, folder, real })
      const info = yield* fs.stat(real).pipe(Effect.orElseSucceed(() => undefined))
      if (info === undefined) return yield* refuse(entry, "missing", "it is not there", { entry, folder }, "debug")
      if (info.type !== "Directory")
        return yield* refuse(entry, "not-directory", "it is not a folder", { entry, folder })
      if (own.some((item) => FSUtil.contains(item, real))) return undefined
      return { folder: AbsolutePath.make(folder), real: AbsolutePath.make(real), source }
    })

    // A part of the set: each entry that is a working directory, one bad entry costing only itself (class 7).
    const make = (entries: readonly string[], source: Directory["source"]) =>
      Effect.forEach(entries, (entry) =>
        inspect(entry, source).pipe(
          Effect.catchTag("WorkingDirectories.Refusal", (refusal) =>
            (refusal.level === "debug" ? Effect.logDebug : Effect.logWarning)(
              `working directory skipped: ${refusal.why}`,
              refusal.detail,
            ).pipe(Effect.as(undefined)),
          ),
        ),
      ).pipe(Effect.map((found) => found.filter((item) => item !== undefined)))

    // The config part, made again only when the config's entries are not the ones it was made from.
    const configured = lock.withPermit(
      Effect.gen(function* () {
        const entries = yield* config.entries()
        if (made.last?.entries === entries) return made.last.set
        const set = yield* make(
          entries.flatMap((entry) => (entry.type === "document" ? (entry.info.additional_directories ?? []) : [])),
          "config",
        )
        made.last = { entries, set }
        return set
      }),
    )

    // The top-level session of `sessionID`'s subagent chain, walked as `PermissionMode` walks it, or undefined when the
    // session is not there or its chain does not end (`SessionRoot.of` logs that once).
    const rootOf = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
      const session = yield* store.get(sessionID)
      if (session === undefined) return undefined
      const walked = yield* SessionRoot.of(
        link(session),
        (id) => store.get(id).pipe(Effect.map((found) => (found === undefined ? undefined : link(found)))),
        Config.experimental(yield* config.entries(), "subagent_depth") ?? 1,
      )
      return walked.ended ? walked.last.info : undefined
    })

    // The session part: the top-level session's own list, read at every check, made again only when the list changed.
    const sessioned = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
      const root = yield* rootOf(sessionID)
      const directories = root?.directories ?? []
      if (root === undefined || directories.length === 0) return []
      const key = JSON.stringify(directories)
      const known = listed.get(root.id)
      if (known?.key === key) return known.set
      const set = yield* make(directories, "session")
      listed.set(root.id, { key, set })
      return set
    })

    const current = Effect.fn("WorkingDirectories.current")(function* (sessionID: SessionSchema.ID) {
      const found = [...(yield* configured), ...(yield* lock.withPermit(sessioned(sessionID)))]
      return found.filter((item, index) => found.findIndex((other) => same(other.real, item.real)) === index)
    })

    const contains = Effect.fn("WorkingDirectories.contains")(function* (
      sessionID: SessionSchema.ID,
      place: string,
      leads: readonly string[],
    ) {
      const set = yield* current(sessionID)
      return (
        set.some((item) => FSUtil.contains(item.folder, place) || FSUtil.contains(item.real, place)) &&
        leads.every((lead) => set.some((item) => FSUtil.contains(item.real, lead)))
      )
    })

    // The entries `set` writes: each entry's spelling is checked before that entry reads the disk, and the first
    // refusal ends the call. Entries that add nothing, and repeats of a real folder, are left out.
    const checked = Effect.fnUntraced(function* (directories: readonly string[]) {
      const found = (yield* Effect.forEach(directories, (entry) =>
        inspect(entry, "session").pipe(
          Effect.catchTag("WorkingDirectories.Refusal", (refusal) => Effect.fail(refusal.error)),
        ),
      )).filter((item) => item !== undefined)
      return found.filter((item, index) => found.findIndex((other) => same(other.real, item.real)) === index)
    })

    const set = Effect.fn("WorkingDirectories.set")(function* (
      sessionID: SessionSchema.ID,
      directories: readonly string[],
    ) {
      // A session whose chain does not end (`SessionRoot.of`) has no top-level session to write to.
      const root = yield* rootOf(sessionID)
      if (root === undefined) return yield* new NotFoundError({ sessionID })
      const next = yield* checked(directories)
      // The list the session has, compared by where each folder really is, so another spelling of it writes nothing. A
      // stored entry can be anything an older build or another tool wrote: one that is, or leads to, a share or a device
      // is compared as it reads, since `normalizePath` opens what it is given (class 4).
      const before = yield* Effect.forEach(root.directories ?? [], (folder) =>
        trust
          .leads(folder)
          .pipe(Effect.map((leads) => (FolderName.refusal(leads) === "share" ? leads : FSUtil.normalizePath(leads)))),
      )
      if (before.length === next.length && before.every((real, index) => same(real, next[index]!.real))) return
      yield* bus.publish(
        SessionEvent.DirectoriesUpdated,
        { sessionID: root.id, directories: next.map((item) => item.folder) },
        { location: root.location },
      )
    })

    const source = (session: SessionSchema.Info) =>
      Instructions.make({
        key: Instructions.Key.make("core/working-directories"),
        codec: Schema.toCodecJson(Schema.Array(Schema.String)),
        read: current(session.id).pipe(
          Effect.map((found) => (found.length === 0 ? Instructions.removed : found.map((item) => item.folder))),
        ),
        // An empty list from the start renders nothing. One that becomes empty says so, or the last update that named
        // folders would stay the model's latest word on them.
        render: {
          initial: section,
          changed: (_previous, folders) => section(folders),
          removed: () =>
            ModelText.orbit`# Other working folders\n\nThis session no longer works in any folder besides its own.`,
        },
      })

    const check = Effect.fn("WorkingDirectories.check")(function* (directories: readonly string[]) {
      return (yield* checked(directories)).map((item) => item.folder)
    })

    return Service.of({ current, contains, set, check, source })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Bus.node, Config.node, Location.node, FSUtil.node, Global.node, ProjectTrust.node, SessionStore.node],
})

// An entry that is not a working directory: the typed error `set` fails with, and the log line a config entry is
// skipped with (class 7).
class Refusal extends Data.TaggedError("WorkingDirectories.Refusal")<{
  readonly error: InvalidError
  readonly why: string
  readonly detail: Record<string, string>
  readonly level: "debug" | "warning"
}> {}

const refuse = (
  directory: string,
  reason: Reason,
  why: string,
  detail: Record<string, string>,
  level: "debug" | "warning" = "warning",
) => Effect.fail(new Refusal({ error: new InvalidError({ directory, reason }), why, detail, level }))

const link = (info: SessionSchema.Info) => ({ id: info.id, parent_id: info.parentID ?? null, info })

const explain: Record<Reason, string> = {
  missing: "it is not there",
  "not-directory": "it is not a folder",
  share: "a network share or device path",
  wildcard: 'a name holding "*", "?" or, outside Windows, "\\"',
  relative: "its name holds a null byte or is relative to another drive",
}

// Written for the model: the folders besides its own that it may work in.
const section = (folders: readonly string[]) =>
  ModelText.join(
    [
      ModelText.orbit`# Other working folders`,
      ModelText.orbit``,
      ModelText.orbit`Besides its own folder, this session works in these folders:`,
      ModelText.orbit``,
      ...folders.map((folder) => ModelText.orbit`- \`${ModelText.block("environment", folder, "line")}\``),
    ],
    ModelText.orbit`\n`,
  )

// Two real paths name the same place, as the platform compares them (case on Windows).
const same = (a: string, b: string) => FSUtil.contains(a, b) && FSUtil.contains(b, a)
