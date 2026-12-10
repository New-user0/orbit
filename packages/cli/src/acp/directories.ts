import { stat } from "node:fs/promises"
import { isAbsolute, join, resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { OrbitClient, PermissionRule, SessionInfo, SessionMetadata } from "@orbit/client/promise"
import { FSUtil } from "@orbit/util/fs-util"
import { LinkShare } from "@orbit/util/link-share"
import { Effect, Option, Result, Schema } from "effect"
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

/**
 * Refuses a directory that is not there as the server's create and `PUT …/directories` refuse such an entry: invalid
 * params, `field: "directories"`, the folder named (class 13). The server opens no Location for a folder that is not
 * there, so its trust answer for one is a failure that names nothing; a caller asks this after that failure, and any
 * other failure stays what it was.
 */
export const requireThere = Effect.fnUntraced(function* (directory: string) {
  const there = yield* Effect.promise(() => stat(directory).then(Boolean, () => false))
  if (there) return
  return yield* new ACPError.InvalidRequestError({
    field: "directories",
    message: `${directory} cannot be a working directory: it is not there`,
  })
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

// The rules an older ACP granted for a root: one for the written spelling and one for where it really leads. The names
// come from session metadata, which an imported session file chooses (classes 4, 5 and 7).
function rules(directories: readonly string[]): PermissionRule[] {
  return [...new Set(directories.flatMap((directory) => [directory, ...leads(directory)]))].map((directory) => ({
    action: "external_directory",
    resource: join(directory, "*"),
    effect: "allow",
  }))
}

// Where a name really leads. Its links are read first, part by part, from the spelling `FSUtil.resolve` reads: a name
// that is, or whose links lead to, a share or a device is answered with the share or device as the links name it, and is
// never resolved: resolving a share connects to the host it names (sending the person's NTLM hash), and a device is no
// folder. Any other name is resolved; one that cannot be (a null byte) has no second rule and costs nothing else.
function leads(directory: string) {
  const share = LinkShare.ofSync(resolve(FSUtil.windowsPath(directory)))
  if (share !== undefined) return [share]
  return Result.getOrElse(
    Result.try(() => [FSUtil.resolve(directory)]),
    () => [],
  )
}

export * as ACPDirectories from "./directories"
