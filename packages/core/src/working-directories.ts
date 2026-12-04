export * as WorkingDirectories from "./working-directories.js"

import path from "path"
import { Context, Effect, Layer, Semaphore } from "effect"
import type { Entry } from "@orbit/schema/config"
import { makeLocationNode } from "@orbit/util/effect/app-node"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { LinkShare } from "@orbit/util/link-share"
import { Config } from "./config.js"
import { Location } from "./location.js"
import { ProjectTrust } from "./project-trust.js"
import { AbsolutePath } from "./schema.js"
import type { SessionSchema } from "./session/schema.js"

/**
 * The working directories of a session: folders outside the project that the file tools and the shell reach without
 * the folder question, as the reference's added directories are. They come from `additional_directories` in the config
 * of every scope, which an untrusted folder does not supply (trust-first, and `ConfigTrust` withholds the key, class 8).
 * `Permission` places an allow for each (`Agent.placeWorkingDirectories`), which decides a place only when every place
 * it really leads to is in the real folder (class 4).
 */

/** One working directory: the folder as its entry names it, where it really is, and where it came from. */
export interface Directory {
  readonly folder: AbsolutePath
  readonly real: AbsolutePath
  readonly source: "config" | "session"
}

export interface Interface {
  /**
   * The working directories of `sessionID`: every scope's entries, in the config's order, each real folder once with
   * the first spelling that names it. The set is made once for each reading of the config, and again after it changes,
   * so one bad entry is logged once, not at every check. An entry is skipped, with one log line, when it is a share or
   * device spelling or its name holds `*` or `?` (outside Windows also `\`), as written or as it resolves from the
   * session folder (both before anything reads the disk), when its links do not end or lead to a share or to a folder
   * whose name holds one of those, when it is not there (a debug line), or when it is not a folder; one inside the
   * session folder or the project's worktree is left out with no line, since it adds nothing (class 7).
   */
  readonly current: (sessionID: SessionSchema.ID) => Effect.Effect<readonly Directory[]>
  /**
   * Whether `place` is in a working directory of `sessionID`, by the folder's name or where it really is, and every
   * place in `leads` (where `place` really leads, as `ProjectTrust.leads` gives it) is in a real working directory.
   */
  readonly contains: (sessionID: SessionSchema.ID, place: string, leads: readonly string[]) => Effect.Effect<boolean>
}

export class Service extends Context.Service<Service, Interface>()("@orbit/WorkingDirectories") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const location = yield* Location.Service
    const fs = yield* FSUtil.Service
    const trust = yield* ProjectTrust.Service
    const worktree = path.resolve(location.project.directory)
    // The project's folders as the disk has them, as FileAccess reads them: a place in one is never asked about, so an
    // entry there adds nothing.
    const own = yield* Effect.forEach(
      [location.directory, ...(worktree === path.parse(worktree).root ? [] : [worktree])],
      (folder) => fs.resolve(folder).pipe(Effect.map(FSUtil.normalizePath)),
    )
    // The entries the set was last made from, and that set. One maker at a time, so two checks that meet a change of the
    // config make the set once.
    const lock = Semaphore.makeUnsafe(1)
    const made: { last?: { readonly entries: readonly Entry[]; readonly set: readonly Directory[] } } = {}

    // One entry as a working directory, or none. Its spelling, as written and as it resolves from the session folder or
    // the home folder, is checked before anything reads the disk (`unplaceable`), and where it really is after.
    const directory = Effect.fnUntraced(function* (entry: string) {
      const folder = FSUtil.resolveNamed(location.directory, entry, Global.Path.home)
      if (folder === undefined)
        return yield* skip("warning", "its name holds a null byte or is relative to another drive", { entry })
      const named = unplaceable(entry) ?? unplaceable(folder)
      if (named !== undefined) return yield* skip("warning", `it is ${named}`, { entry, folder })
      const leads = yield* trust.leads(folder)
      if (LinkShare.isUnresolved(leads)) return yield* skip("warning", "its links do not end", { entry, folder })
      if (process.platform === "win32" && LinkShare.isShare(leads))
        return yield* skip("warning", "it leads to a network share", { entry, folder })
      const real = FSUtil.normalizePath(leads)
      const led = unplaceable(real)
      if (led !== undefined) return yield* skip("warning", `it leads to ${led}`, { entry, folder, real })
      const info = yield* fs.stat(real).pipe(Effect.orElseSucceed(() => undefined))
      if (info === undefined) return yield* skip("debug", "it is not there", { entry, folder })
      if (info.type !== "Directory") return yield* skip("warning", "it is not a folder", { entry, folder })
      if (own.some((item) => FSUtil.contains(item, real))) return []
      return [{ folder: AbsolutePath.make(folder), real: AbsolutePath.make(real), source: "config" as const }]
    })

    const make = Effect.fnUntraced(function* (entries: readonly Entry[]) {
      const named = entries.flatMap((entry) =>
        entry.type === "document" ? (entry.info.additional_directories ?? []) : [],
      )
      const found = (yield* Effect.forEach(named, directory)).flat()
      return found.filter((item, index) => found.findIndex((other) => same(other.real, item.real)) === index)
    })

    // The config part, made again only when the config's entries are not the ones it was made from.
    const configured = lock.withPermit(
      Effect.gen(function* () {
        const entries = yield* config.entries()
        if (made.last?.entries === entries) return made.last.set
        const set = yield* make(entries)
        made.last = { entries, set }
        return set
      }),
    )

    // The session part (`session.directories`) joins after the config part with permissions-6 part 2.
    const current = Effect.fn("WorkingDirectories.current")(function* (_sessionID: SessionSchema.ID) {
      return yield* configured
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

    return Service.of({ current, contains })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Config.node, Location.node, FSUtil.node, ProjectTrust.node],
})

// An entry that is not a working directory, with one log line saying why (class 7).
const skip = (level: "debug" | "warning", reason: string, detail: Record<string, string>) =>
  (level === "debug" ? Effect.logDebug : Effect.logWarning)(`working directory skipped: ${reason}`, detail).pipe(
    Effect.as([]),
  )

// Why a spelling of a working directory cannot be placed, or undefined. A share or a device path connects when it is
// read (class 4). The placed allow is a wildcard rule (`Wildcard.match`), which reads `*` and `?` as wildcards and,
// outside Windows, a `\` as a separator, so a folder named with one would allow folders beside it.
const unplaceable = (name: string) => {
  if (process.platform === "win32" && LinkShare.isShare(name)) return "a network share or device path"
  if (/[*?]/.test(name) || (process.platform !== "win32" && name.includes("\\")))
    return 'a name holding "*", "?" or, outside Windows, "\\"'
  return undefined
}

// Two real paths name the same place, as the platform compares them (case on Windows).
const same = (a: string, b: string) => FSUtil.contains(a, b) && FSUtil.contains(b, a)
