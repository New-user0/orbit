import whichPkg from "which"
import fs from "fs"
import path from "path"

export function which(cmd: string, env?: NodeJS.ProcessEnv, bin?: string) {
  const base = env?.PATH ?? env?.Path ?? process.env.PATH ?? process.env.Path ?? ""
  const full = base && bin ? base + path.delimiter + bin : base || bin
  const pathExt = env?.PATHEXT ?? env?.PathExt ?? process.env.PATHEXT ?? process.env.PathExt
  // A command that names a directory is a path, not a search, and the package checks it as given.
  if (path.basename(cmd) !== cmd) return whichPkg.sync(cmd, { nothrow: true, pathExt })
  // On Windows the package searches process.cwd() before PATH and has no option to skip it, so the repository Orbit was
  // started in could put its own git.exe or rg.exe ahead of the installed ones. It takes a name with a directory as
  // given, so look in each PATH entry by full name instead.
  for (const entry of full?.split(path.delimiter) ?? []) {
    // Windows allows quotes around a PATH entry. An empty entry means the working folder, which is never searched.
    const directory = entry.replace(/^"(.*)"$/, "$1")
    if (!directory) continue
    // A relative entry (`.`, `bin`, `node_modules/.bin`) resolves against the working folder, which may be a repository
    // that is not trusted, so it is skipped like an empty one. On Windows `C:x` and `\x` are not absolute either.
    if (!absolute(directory)) continue
    const file = path.resolve(directory, cmd)
    const found = whichPkg.sync(file, { nothrow: true, pathExt }) ?? alias(file, pathExt)
    if (found) return found
  }
  return null
}

// An app execution alias (`winget`, `wt`, the Store's `python` in %LOCALAPPDATA%\Microsoft\WindowsApps) is a reparse
// point that stat cannot follow, so the package passes over it, yet CreateProcess starts it by its full path. It counts as
// found in a PATH entry when lstat sees a link and stat fails with EACCES or EINVAL, as an alias's does. The extensions
// tried are the package's: the name as given when PATHEXT lists its own extension, then each PATHEXT extension.
function alias(file: string, pathExt: string | undefined) {
  if (process.platform !== "win32") return null
  const extensions = (pathExt ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
  const own = extensions.some((ext) => ext.toLowerCase() === path.extname(file).toLowerCase())
  return [...(own ? [file] : []), ...extensions.map((ext) => file + ext)].find(unfollowable) ?? null
}

function unfollowable(file: string) {
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) return false
  try {
    fs.statSync(file)
    return false
  } catch (err) {
    return ["EACCES", "EINVAL"].includes(String((err as NodeJS.ErrnoException).code))
  }
}

function absolute(directory: string) {
  if (process.platform === "win32") return /^([a-zA-Z]:[\\/]|\\\\|\/\/)/.test(directory)
  return path.isAbsolute(directory)
}
