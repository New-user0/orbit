export * as GitPointer from "./git-pointer.js"

import path from "path"
import { LinkShare } from "./link-share.js"

// The one reading of the text of a `gitdir:` line or a `commondir` file, which core's `GitLayout` and flow's `Git.pointer`
// both use, so that the place Orbit judges before git starts and the place flow judges are one place (class 3).

/**
 * The place that `text`, the path a `gitdir:` line or a `commondir` file holds, names, resolved against `base` as git
 * resolves it: `base` is the folder of the `.git` file, or the git directory that holds the `commondir`. `drive` is the
 * root of the folder git starts in, as it is spelled there. None where Orbit cannot tell which place git reads, which is
 * refused before anything is opened:
 * - a share or a device spelling (`\\host\share`, `//host/share`, `\\?\`, `\\.\`), which is never opened (class 6);
 * - a drive with no separator after it (`C:..\x`, `C:x`): git for Windows takes it for an absolute path and adds no
 *   base, so Windows reads it against git's own working folder on that drive, the folder git starts in and then the
 *   folder that holds `.git`, never against `base` (class 3, class 4). Git never writes one, so it is refused on every
 *   platform, the stricter answer;
 * - a rooted path with no drive (`/c/x`, `/mnt/c/x`, `/cygdrive/c/x`, `\x`) that names another place on `drive` than
 *   against `base`: git for Windows reads it on the drive it works on, never as `C:/x`, and git starts both in the folder
 *   as it is spelled and in its real path, which a `subst` drive puts on another drive (class 3).
 */
export function place(base: string, text: string | undefined, drive: string) {
  if (text === undefined || LinkShare.isShare(text) || DRIVE_RELATIVE.test(text)) return undefined
  const target = path.resolve(base, text)
  if (path.isAbsolute(text) && path.relative(target, path.resolve(drive, text)) !== "") return undefined
  return target
}

// A drive letter and a colon with no separator after them, which Windows reads against a working folder of that drive.
const DRIVE_RELATIVE = /^[A-Za-z]:(?![\\/])/
