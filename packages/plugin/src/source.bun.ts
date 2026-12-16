import { createRequire } from "node:module"
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { resolve } from "./fresh-resolve.bun.js"
import { Host } from "./host.js"
import { localSource } from "./source.js"
import { missingPackageTarget } from "./source.package.js"

let generation = Date.now()

export async function prepareSource(entrypoint: string, track: (file: string, directory?: boolean) => void) {
  const root = fileURLToPath(entrypoint)
  const files = new Set<string>()
  const visit = (file: string, search = "") => {
    if (file !== root && file.split(path.sep).includes("node_modules")) return
    if (search) delete require.cache[file + search]
    if (files.has(file)) return
    files.add(file)
    // Bun exposes ESM here too. Delete known keys even when absent: rejected
    // evaluations are not enumerable, but deletion still invalidates them.
    delete require.cache[file]
    track(file)
    for (const item of imports(file)) {
      const local =
        item.path.startsWith("./") || item.path.startsWith("../")
          ? new URL(item.path, pathToFileURL(file))
          : localSource(item.path, path.dirname(file))
      if (!local) {
        try {
          Bun.resolveSync(item.path, path.dirname(file))
        } catch {
          // Bun may have listed the node_modules folder before the package was added to it. A package found again inside
          // the plugin's folder is present; one that is missing is watched for.
          const found = resolve(item.path, file)
          if (found) {
            rescue(found)
            continue
          }
          const target = missingPackageTarget(item.path, file)
          if (target) track(target, true)
        }
        continue
      }
      const requested = fileURLToPath(local)
      // Resolving a workspace symlink can erase its node_modules boundary.
      if (requested.split(path.sep).includes("node_modules")) continue
      try {
        visit(
          item.kind === "require-call"
            ? createRequire(file).resolve(requested)
            : Bun.resolveSync(requested, path.dirname(file)),
          local.search,
        )
      } catch {
        // A missing local dependency may appear on the next save. Leave its
        // actual failure (or optional fallback) to the native loader.
        track(path.dirname(requested), true)
      }
    }
  }
  // A package the fallback found is new to Bun, and so may be what it imports: its own files are followed, and each bare
  // name they import that Bun cannot find is looked for the same way, before the load imports any of them.
  const rescued = new Set<string>()
  const rescue = (file: string) => {
    if (rescued.has(file)) return
    rescued.add(file)
    for (const item of imports(file)) {
      // A package Bun finds was there before, so what it imports is left to Bun.
      const next = (() => {
        try {
          const found = Bun.resolveSync(item.path, path.dirname(file))
          return item.path.startsWith("./") || item.path.startsWith("../") ? found : undefined
        } catch {
          return resolve(item.path, file)
        }
      })()
      if (next) rescue(next)
    }
  }
  visit(root)
  return { version: String(++generation), load: () => Host.load(entrypoint) }
}

// Scan dependencies only; the normal runtime loader still owns compilation,
// package resolution, import attributes, and error reporting.
function imports(file: string) {
  if (!/\.[cm]?[jt]sx?$/.test(file)) return []
  try {
    const transpiler = new Bun.Transpiler({
      loader: file.endsWith("tsx") ? "tsx" : file.endsWith("jsx") ? "jsx" : /\.[cm]?ts$/.test(file) ? "ts" : "js",
      target: "bun",
    })
    const source = readFileSync(file, "utf8")
    // `scan` leaves require calls out, and `scanImports` reports them.
    return [
      ...transpiler.scan(source).imports,
      ...transpiler.scanImports(source).filter((item) => item.kind === "require-call"),
    ]
  } catch {
    return []
  }
}
