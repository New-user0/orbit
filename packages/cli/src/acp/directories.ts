import { realpath, stat } from "node:fs/promises"
import { isAbsolute, join, resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { OrbitClient, PermissionRule, SessionInfo, SessionMetadata } from "@orbit/client/promise"
import { FolderName } from "@orbit/util/folder-name"
import { FSUtil } from "@orbit/util/fs-util"
import { LinkShare } from "@orbit/util/link-share"
import { Effect, Option, Result, Schema } from "effect"
import { ACPError } from "./error"
import { ACPPromise } from "./promise"

// An older ACP granted additional directories as allow rules and named them under this metadata key.
const key = "orbit.acp.additionalDirectories"
const decodeStored = Schema.decodeUnknownOption(Schema.Array(Schema.String))

/**
 * The request's additional workspace roots, checked in an order that opens nothing a name chose before it is refused
 * (classes 4, 5 and 13), each step for every name before the next step reads anything:
 *
 * 1. The spelling alone (`FolderName.refusal`, which `--add-dir` and the server ask too), as written and as the absolute
 *    path it is read as: a name that is a share or device spelling, holds `*` or `?` (outside Windows also `\`), or is
 *    not absolute is invalid params naming it and why.
 * 2. On Windows, its links, read one part at a time and never followed (`LinkShare.ofSync`): a name whose links lead to
 *    a share or a device, or do not end, is refused as a share.
 * 3. Where it really leads and whether it is there, by a real path and a stat that can now follow only local links. A
 *    real path that `FolderName.refusal` refuses (on Windows a folder on a mapped network drive, whose real path is the
 *    share; elsewhere a link to a folder whose name holds a wildcard) is refused with that reason, as the server's
 *    `WorkingDirectories` refuses where a folder leads (class 3). One that is not there (a dangling link too) or is not
 *    a folder is invalid params with `field: "directories"`, as the server's create and `PUT …/directories` refuse it.
 *    Either way the server is not asked about it. The server's answer to the list still decides: a create carries the
 *    list, and `ACPService.forkSession` removes a fork whose list the server refuses or fails to set.
 *
 * Then repeats and roots that resolve to `cwd` are dropped, keeping the spelling tools will see. The ACP SDK has already
 * dropped entries that are not strings and replaced a value that is not an array with `[]`.
 */
export const parse = Effect.fnUntraced(function* (cwd: string, directories: readonly string[] = []) {
  const named = [...new Set(directories)].map((directory) => ({
    directory,
    folder: resolve(FSUtil.windowsPath(directory)),
  }))
  const spelled = named
    .map((item) => ({
      directory: item.directory,
      reason:
        FolderName.refusal(item.directory) ??
        FolderName.refusal(item.folder) ??
        (isAbsolute(item.directory) ? undefined : ("relative" as const)),
    }))
    .find((item) => item.reason !== undefined)
  if (spelled?.reason !== undefined)
    return yield* new ACPError.InvalidAdditionalDirectoryError({ directory: spelled.directory, reason: spelled.reason })
  const linked = named.find((item) => LinkShare.ofSync(item.folder) !== undefined)
  if (linked !== undefined)
    return yield* new ACPError.InvalidAdditionalDirectoryError({ directory: linked.directory, reason: "share" })
  const found = yield* Effect.forEach(named, (item) =>
    Effect.promise(() =>
      realpath(item.folder)
        .then(async (real) => ({ ...item, real, info: await stat(real) }))
        .catch(() => ({ ...item, real: undefined, info: undefined })),
    ),
  )
  const led = found
    .map((item) => ({
      directory: item.directory,
      reason: item.real === undefined ? undefined : FolderName.refusal(item.real),
    }))
    .find((item) => item.reason !== undefined)
  if (led?.reason !== undefined)
    return yield* new ACPError.InvalidAdditionalDirectoryError({ directory: led.directory, reason: led.reason })
  const absent = found.find((item) => item.info?.isDirectory() !== true)
  if (absent !== undefined)
    return yield* new ACPError.InvalidRequestError({
      field: "directories",
      message: `${absent.directory} cannot be a working directory: ${absent.info === undefined ? "it is not there" : "it is not a folder"}`,
    })
  const root = FSUtil.resolve(cwd)
  return [...new Set(named.map((item) => item.folder))].filter((folder) => FSUtil.resolve(folder) !== root)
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
