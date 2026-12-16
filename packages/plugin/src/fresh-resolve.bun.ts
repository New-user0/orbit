import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { FSUtil } from "@orbit/util/fs-util"
import { resolveModule } from "@orbit/util/runtime-import"
import { packageName } from "./source.package.js"

// Bun keeps node_modules listings and missed names for the life of the process. The loaders register each local
// plugin's folder once the plugin passes its trust and restriction gates. When native lookup fails, the plugin's own
// imports and recorded package misses go through `resolve`. Importers outside every registered folder are left to
// Bun, so Orbit's own imports are never touched (classes 4 and 10).
//
// If Bun sees package.json before the entry lands, the name keeps failing even after the install finishes until
// Bun is asked for the entry by absolute path. The fallback reads the package fresh, treats it as missing while
// the entry is absent and shows Bun the entry once it exists.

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
 * Return Bun's answer when it finds the package, otherwise the absolute entry found by a fresh read.
 * For a require call, `kind` selects the `require` condition instead of `import`.
 * Return `undefined` to leave Bun's error in place when the importer is outside every registered folder,
 * the specifier is not a package name, no node_modules between the importer and the top of its registered
 * folder holds the package, or the entry is missing or resolves outside the package.
 */
export function resolve(specifier: string, importer: string, kind?: Bun.ImportKind) {
  if (!rescues(importer)) return undefined
  const from = path.dirname(importer)
  const native = attempt(specifier, from)
  if (native !== undefined) return native
  const candidates = packageFolders(specifier, importer)
  const index = candidates.findIndex((folder) => existsSync(path.join(folder, "package.json")))
  if (index < 0) return undefined
  const folder = candidates[index]!
  const subpath = specifier.slice(packageName(specifier)!.length + 1)
  const entry = freshEntry(folder, subpath, kind)
  if (!entry) return undefined
  attempt(entry, from)
  attempt(path.join(folder, "package.json"), from)
  // Bun can also cache the absence of node_modules itself. Refresh the listings from the
  // install down to the importer so deeper imports see the new directory.
  for (const candidate of candidates.slice(0, index + 1).reverse()) {
    attempt(path.dirname(specifier.startsWith("@") ? path.dirname(candidate) : candidate), from)
  }
  return entry
}

const extensions = [".tsx", ".ts", ".jsx", ".js", ".mjs", ".cjs", ".mts", ".cts", ".json"]

function freshEntry(folder: string, subpath: string, kind?: Bun.ImportKind) {
  try {
    // Bun reads a package.json that is not an object as one without fields.
    const parsed: unknown = JSON.parse(readFileSync(path.join(folder, "package.json"), "utf8"))
    const files = entryFiles(
      folder,
      record(parsed) ? parsed : {},
      subpath,
      kind === "require-call" ? "require" : "import",
    )
    const entry = files.find((file) => statSync(file, { throwIfNoEntry: false })?.isFile())
    if (!entry) return undefined
    if (!FSUtil.contains(realpathSync.native(folder), realpathSync.native(entry))) return undefined
    return entry
  } catch {
    return undefined
  }
}

function entryFiles(folder: string, manifest: Record<string, unknown>, subpath: string, condition: string) {
  if ("exports" in manifest) {
    const file = exported(manifest.exports, subpath ? `./${subpath}` : ".", condition)
    return file ? [path.join(folder, file)] : []
  }
  // Bun passes over a main that is an absolute path, for the index. A subpath is never one: `packageName` refuses an
  // empty part.
  const named = typeof manifest.main === "string" && !path.isAbsolute(manifest.main) ? manifest.main : ""
  const main = subpath || named
  const base = path.join(folder, main)
  const files = main ? [base, ...extensions.map((ext) => base + ext)] : []
  return [...files, ...extensions.map((ext) => path.join(base, "index" + ext))]
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function exported(value: unknown, key: string, condition: string) {
  const subpaths = record(value) ? Object.keys(value).filter((name) => name.startsWith(".")) : []
  if (!record(value) || !subpaths.length) return key === "." ? target(value, condition) : undefined
  // Bun finds nothing in exports that mix subpaths and conditions.
  if (subpaths.length !== Object.keys(value).length) return undefined
  if (Object.hasOwn(value, key)) return target(value[key], condition)
  // As Bun does, a pattern splits at its first star, and the rest of the pattern, stars included, is its suffix.
  const patterns = subpaths
    .filter((pattern) => pattern.includes("*"))
    .sort((a, b) => b.indexOf("*") - a.indexOf("*") || b.length - a.length)
  for (const pattern of patterns) {
    const prefix = pattern.indexOf("*")
    const suffix = pattern.slice(prefix + 1)
    if (key.length <= prefix + suffix.length) continue
    if (!key.startsWith(pattern.slice(0, prefix)) || !key.endsWith(suffix)) continue
    return target(value[pattern], condition, key.slice(prefix, key.length - suffix.length))
  }
}

function target(value: unknown, condition: string, match?: string): string | undefined {
  if (typeof value === "string") {
    const file = match === undefined ? value : value.replaceAll("*", () => match)
    if (!file.startsWith("./")) return undefined
    const parts = file.slice(2).split(/[\\/]/)
    if (parts.some((part) => part === "." || part === "..")) return undefined
    return file
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const file = target(item, condition, match)
      if (file) return file
    }
    return undefined
  }
  if (!record(value)) return undefined
  for (const key of Object.keys(value)) {
    if (key !== "bun" && key !== condition && key !== "default") continue
    const file = target(value[key], condition, match)
    if (file) return file
  }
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
