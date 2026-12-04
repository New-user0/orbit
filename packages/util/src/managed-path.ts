export * as ManagedPath from "./managed-path.js"

import path from "path"

/**
 * The override that an environment names for the managed folder. This is the one place that reads it: the property
 * access on `process.env` is written out in full so that the build of a released CLI can replace it with `undefined`
 * (see `packages/cli/script/managed-define.ts`), and then no environment can move an organization's policy folder.
 * Source runs and tests keep the override, and so does an environment object that a caller built on purpose.
 */
export function override(env: Readonly<Record<string, string | undefined>> = process.env) {
  return env === process.env ? process.env.ORBIT_MANAGED_DIR : env.ORBIT_MANAGED_DIR
}

/**
 * Whether a managed folder override names one folder wherever the process starts. On Windows only a drive path (`X:\`
 * or `X:/`) does: a root-relative (`\x`) or drive-relative (`C:x`) spelling is read against the working folder's drive
 * or the working folder, which a repository supplies, and a share or device spelling (`\\host`, `\\?\`, `\\.\`)
 * connects before anything is decided. Elsewhere the path must be rooted, and not by two slashes, which POSIX leaves
 * the system free to read as a network name.
 */
export function absolute(platform: NodeJS.Platform, value: string) {
  if (platform === "win32") return /^[a-z]:[\\/]/i.test(value)
  return path.posix.isAbsolute(value) && !value.startsWith("//")
}

/**
 * The folder an organization puts managed settings in. It is a pure computation: nothing here reads the disk, and
 * nothing in Orbit ever creates the folder.
 */
export function directory(platform: NodeJS.Platform, env: Readonly<Record<string, string | undefined>>) {
  const requested = override(env)
  if (requested && absolute(platform, requested)) return requested
  // Program Files, not ProgramData: a standard user can create and write under ProgramData, so a file planted there
  // would run as every other user. Only an administrator can create the folder or add a file under Program Files. The
  // folder is named literally, as the reference names it: ProgramFiles is not read, so no environment moves it.
  if (platform === "win32") return "C:\\Program Files\\Orbit"
  if (platform === "darwin") return "/Library/Application Support/Orbit"
  return "/etc/orbit"
}
