import { isAbsolute, join, resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { OrbitClient, PermissionRule, SessionInfo, SessionMetadata } from "@orbit/client/promise"
import { FSUtil } from "@orbit/util/fs-util"
import { Effect, Option, Schema } from "effect"
import { ACPError } from "./error"
import { ACPPromise } from "./promise"

// An older ACP granted additional directories as allow rules and named them under this metadata key.
const key = "orbit.acp.additionalDirectories"
const decodeStored = Schema.decodeUnknownOption(Schema.Array(Schema.String))

/**
 * Normalizes additional workspace roots without following symlinks, keeping the spelling tools will see, and
 * drops duplicates and roots that resolve to cwd. A name holding `*` or `?`, or outside Windows a backslash, is
 * rejected: the server places an allow for each folder, which reads those as wildcards or as a separator, so such a
 * name would open folders beside it (the server refuses them too). The ACP SDK has already dropped entries that are
 * not strings and replaced a value that is not an array with `[]`.
 */
export const parse = Effect.fnUntraced(function* (cwd: string, directories: readonly string[] = []) {
  const invalid = directories.find(
    (directory) =>
      !isAbsolute(directory) || /[*?]/.test(directory) || (process.platform !== "win32" && directory.includes("\\")),
  )
  if (invalid !== undefined) return yield* new ACPError.InvalidAdditionalDirectoryError({ directory: invalid })
  const root = FSUtil.resolve(cwd)
  return [...new Set(directories.map((directory) => resolve(FSUtil.windowsPath(directory))))].filter(
    (directory) => FSUtil.resolve(directory) !== root,
  )
})

/** The session's own working directories, which are all `session/list` reports. */
export function list(session: Pick<SessionInfo, "directories">) {
  return [...(session.directories ?? [])]
}

/**
 * Makes `directories` the session's working directories, replacing the list it had. A session that an older ACP granted
 * folders to first loses the rules its metadata key names, and the key, in one update; this only takes rules away, so
 * a key that a session file carried grants nothing.
 */
export const activate = Effect.fnUntraced(function* (
  client: OrbitClient,
  session: SessionInfo,
  directories: readonly string[],
) {
  if (session.metadata !== undefined && key in session.metadata) {
    const owned = rules(Option.getOrElse(decodeStored(session.metadata[key]), () => []))
    const metadata: SessionMetadata = Object.fromEntries(
      Object.entries(session.metadata).filter(([name]) => name !== key),
    )
    const permissions = (session.permissions ?? []).filter(
      (rule) => !owned.some((item) => isDeepStrictEqual(item, rule)),
    )
    yield* ACPPromise.promise(() => client.session.update({ sessionID: session.id, permissions, metadata }))
  }
  yield* ACPPromise.promise(() =>
    client.session.directories.set({ sessionID: session.id, directories: [...directories] }),
  )
})

// The rules an older ACP granted for a root: one for the written spelling and one for where it really leads.
function rules(directories: readonly string[]): PermissionRule[] {
  return [...new Set(directories.flatMap((directory) => [directory, FSUtil.resolve(directory)]))].map((directory) => ({
    action: "external_directory",
    resource: join(directory, "*"),
    effect: "allow",
  }))
}

export * as ACPDirectories from "./directories"
