import { existsSync, realpathSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { FSUtil } from "@orbit/util/fs-util"
import { resolveModule } from "@orbit/util/runtime-import"
import { packageName } from "./source.package.js"

// Bun keeps what it read of a node_modules folder, and each name it looked for there and missed, for the life of the
// process, so a package added to one it has already looked in is not found by a later import. The plugin loaders register
// the folder of each local plugin once it passed its trust and restriction gates. The plugin's own imports and
// recorded package misses go through `resolve` when the native lookup fails.
// Showing Bun the package inside a registered folder lets the following import find it. Importers outside every
// registered folder are left to Bun, so Orbit's own imports are never touched (classes 4 and 10).

// The real path of each registered folder, with how many registrations hold it: two loaders can read the same plugin.
const registered = new Map<string, number>()

/** Registers a plugin folder by its real path, which it returns; `undefined` when the folder cannot be resolved. */
export function register(folder: string) {
  const real = realPath(folder)
  if (real !== undefined) registered.set(real, (registered.get(real) ?? 0) + 1)
  return real
}

/** Drops one registration of a folder, given as the real path `register` returned. */
export function unregister(folder: string) {
  const count = registered.get(folder) ?? 0
  if (count > 1) return void registered.set(folder, count - 1)
  registered.delete(folder)
}

export function folders() {
  return [...registered.keys()]
}

/**
 * The file a bare specifier imported from `importer` resolves to, when Bun finds it now or once the listing of the
 * `node_modules` folder that holds it is read again. `undefined` leaves Bun's own error as it was: an importer outside
 * every registered folder, a specifier that is not a package name, or a package in no `node_modules` folder between the
 * importer and the top of its registered folder.
 */
export function resolve(specifier: string, importer: string) {
  if (!rescues(importer)) return undefined
  const from = path.dirname(importer)
  const native = attempt(specifier, from)
  if (native !== undefined) return native
  const candidates = packageFolders(specifier, importer)
  const index = candidates.findIndex((folder) => existsSync(path.join(folder, "package.json")))
  if (index < 0) return undefined
  // Asked for the package's package.json by its absolute path, Bun adds the package to the listing it kept.
  attempt(path.join(candidates[index]!, "package.json"), from)
  // Bun can also cache the absence of node_modules itself. Refresh the listings from the
  // install down to the importer so deeper imports see the new directory.
  for (const folder of candidates.slice(0, index + 1).reverse()) {
    attempt(path.dirname(specifier.startsWith("@") ? path.dirname(folder) : folder), from)
  }
  return attempt(specifier, from)
}

/** Both resolution and install watches follow these candidates, nearest first, even across package.json files. */
export function packageFolders(specifier: string, importer: string) {
  const name = packageName(specifier)
  if (name === undefined || !rescues(importer)) return []
  return walk(path.dirname(importer)).map((directory) => path.join(directory, "node_modules", name))
}

/** Whether the importer's real path is inside a registered plugin folder. */
export function rescues(file: string) {
  const real = realPath(file)
  return real !== undefined && folders().some((folder) => FSUtil.contains(folder, real))
}

// A folder and those above it, for as long as each is inside a registered folder by its real path. Bun keeps a listing
// by the folder as it spells it, so the folders keep the importer's spelling. A registered folder can be the root of
// the file system, where the walk ends at the root.
function walk(directory: string): string[] {
  if (!rescues(directory)) return []
  const parent = path.dirname(directory)
  return [directory, ...(parent === directory ? [] : walk(parent))]
}

// Bun's resolver, through the lookup the build holds for the plugins Orbit loads on purpose. A builtin module, which no
// loader asks about, has no file and gives `undefined`.
function attempt(specifier: string, from: string) {
  try {
    return fileURLToPath(resolveModule(specifier, from))
  } catch {
    return undefined
  }
}

function realPath(file: string) {
  try {
    return realpathSync.native(file)
  } catch {
    return undefined
  }
}
