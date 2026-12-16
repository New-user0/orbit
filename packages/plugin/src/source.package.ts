import { existsSync } from "node:fs"
import path from "node:path"

export function missingPackageTarget(specifier: string, importer: string) {
  const name = packageName(specifier)
  if (name === undefined) return undefined
  const start = path.dirname(importer)
  for (let directory = start; ; directory = path.dirname(directory)) {
    if (existsSync(path.join(directory, "package.json"))) return path.join(directory, "node_modules", name)
    if (path.dirname(directory) === directory) return path.join(start, "node_modules", name)
  }
}

// The package a bare specifier names: its first part, or its first two when it is scoped. A specifier that is not a
// package name (a path, `#` import, URL, `node:` or `bun:` module) names none, and neither does one holding a part that a
// path join would read as a step (`.`, `..`, a backslash or an empty part), because callers join the name into a
// `node_modules` folder (class 5).
export function packageName(specifier: string) {
  const parts = specifier.split("/")
  const scoped = specifier.startsWith("@")
  if (/[\\:]/.test(specifier) || /^[.#]/.test(specifier)) return undefined
  if (parts.some((part) => part === "" || part === "." || part === "..")) return undefined
  if (scoped && (parts.length < 2 || parts[0] === "@")) return undefined
  return parts.slice(0, scoped ? 2 : 1).join("/")
}
