import { statSync } from "node:fs"
import path from "node:path"
import { which } from "./which.js"

/**
 * The ripgrep that Orbit's search tools run: the first one on PATH (absolute entries only, as `which` looks), then the
 * copy in Orbit's `bin` folder, else undefined. Orbit never downloads ripgrep. `orb doctor` reports the same answer, so
 * it never names a program the search tools would not start (class 3, class 10).
 */
export function findRipgrep(bin: string) {
  const executable = process.platform === "win32" ? "rg.exe" : "rg"
  // `which` answers only with a file it could start, and the copy in the bin folder is taken whenever it is a file, so the
  // bin folder needs no place on the PATH that `which` searches.
  const system = which(executable)
  if (system) return system
  const target = path.join(bin, executable)
  return statSync(target, { throwIfNoEntry: false })?.isFile() ? target : undefined
}
