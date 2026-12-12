export * as GitPointer from "./git-pointer.js"

import path from "path"

// The one reading of the text of a `gitdir:` line or a `commondir` file, which core's `GitLayout` and flow's `Git.pointer`
// both use, so that the place Orbit judges before git starts and the place flow judges are one place (class 3).
//
// It does not copy how git resolves a path. It accepts a closed list of shapes, which git writes and which name one place
// however git is started, and answers "cannot tell" for anything else, which the precheck refuses without starting git
// (class 3, class 4). Copying git spelling by spelling missed a new one each time (a Git Bash path, a drive with no
// separator, a rooted path read on a junction's drive).

/**
 * The place that `text`, the path a `gitdir:` line or a `commondir` file holds, names against `base`, or none where Orbit
 * cannot tell which place git reads. `base` is the real path of the folder that holds the `.git` file, or of the git
 * directory that holds the `commondir`: git resolves a relative pointer against the real path of the folder it works in,
 * even when it is started through a junction or on a `subst` drive. `crossed` says that the folder git starts in, as it
 * is spelled, is on another drive than its real path (see `crossed` below): a relative pointer is then none, the
 * stricter answer.
 *
 * Accepted:
 * - on Windows, a drive letter, a colon and a separator, then the parts (`C:\x\.git`, `C:/x/.git`);
 * - on other platforms, a `/` and the parts (`/x/.git`);
 * - a relative path: any number of `..` parts, then the parts (`inner/.git`, `../.git/modules/s`, `../..`).
 *
 * A part is a name that the platform allows in a path, so that a folder git works in, under any name it can have, is read.
 * Outside Windows that is any name but `.` and `..` with no `/`, NUL or line break: `a:b`, `*`, `\`, ` x`, `x ` and `x.`
 * are names there, which git writes as they are. On Windows a part has no separator, `:`, `*`, `?`, `"`, `<`, `>`, `|` or
 * control character, and does not end with a space or a dot, which Windows drops from a name, so the text would name
 * another place than the one git opens; it may start with a space. So `.` and `..` after a name, an empty part, a trailing
 * separator, empty text and a share with slashes (`//host/share`) are none everywhere, and on Windows so are a rooted
 * path with no drive (`\x`, `/c/x`, `/cygdrive/c/x`, `/mnt/c/x`), a drive with no separator (`C:x`, `C:..\x`), a share or
 * a device (`\\host\share`, `\\?\`, `\\.\`), which is never opened (class 6), and text that is only white space.
 */
export function place(base: string, text: string | undefined, crossed: boolean) {
  if (text === undefined) return undefined
  const root = ROOT.exec(text)?.[0]
  if (root === undefined && crossed) return undefined
  const parts = text.slice(root?.length ?? 0).split(SEPARATOR)
  // A relative path may climb first, as the `../..` that `git worktree add` writes into `commondir` does. The base is a
  // real path, so climbing from it names the place the file system reaches.
  const start = root === undefined ? parts.findIndex((part) => part !== "..") : 0
  if (start !== -1 && !parts.slice(start).every((part) => PART.test(part))) return undefined
  return path.resolve(base, text)
}

/**
 * Whether `spelled`, the folder git starts in as it is spelled, is on another drive than `real`, its real path: a `subst`
 * drive, or a junction to another drive. Only Windows has drives; elsewhere it is never so.
 */
export const crossed = (spelled: string, real: string) =>
  path.parse(path.resolve(spelled)).root.toLowerCase() !== path.parse(real).root.toLowerCase()

const ROOT = process.platform === "win32" ? /^[A-Za-z]:[\\/]/ : /^\//
const SEPARATOR = process.platform === "win32" ? /[\\/]/ : /\//
// A name the platform allows. On Windows: no separator, colon, wildcard, quote, angle bracket, bar or control character,
// and not ending with a space or a dot, which Windows drops from a name; NTFS allows a leading space. Elsewhere: any name
// but `.` and `..`, with no `/`, NUL or line break.
const PART =
  process.platform === "win32"
    ? /^[^\\/:*?"<>|\u0000-\u001f]*[^\\/:*?"<>|\u0000-\u001f .]$/
    : /^(?!\.\.?$)[^/\u0000\r\n]+$/
