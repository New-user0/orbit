import { createRequire } from "node:module"
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { rescues, resolve } from "./fresh-resolve.bun.js"
import { Host } from "./host.js"
import { localSource } from "./source.js"
import { missingPackageTarget } from "./source.package.js"

let generation = Date.now()

const inNodeModules = (file: string) => file.split(path.sep).includes("node_modules")

export async function prepareSource(entrypoint: string, track: (file: string, directory?: boolean) => void) {
  const root = fileURLToPath(entrypoint)
  const files = new Map<string, boolean>()
  const retry = new Set<string>()
  // Scan the whole graph, but keep a package's identity unless Bun missed a name along its import chain.
  // Bun exposes ESM in require.cache too, even for failed links whose keys are not enumerable.
  const visit = (file: string, dependency: boolean, search = ""): boolean => {
    if (dependency && !rescues(file)) return false
    const missed = files.get(file) ?? scan(file, dependency)
    if (dependency && !missed) return false
    for (const key of search ? [file, file + search] : [file]) {
      delete require.cache[key]
      if (dependency) retry.add(key)
    }
    return missed
  }
  const scan = (file: string, dependency: boolean) => {
    // A cycle contributes no miss while its first visit is still in progress.
    files.set(file, false)
    if (!dependency) track(file)
    let missed = false
    for (const item of imports(file)) {
      const local =
        item.path.startsWith("./") || item.path.startsWith("../")
          ? new URL(item.path, pathToFileURL(file))
          : localSource(item.path, path.dirname(file))
      if (!local) {
        let resolved
        try {
          resolved = Bun.resolveSync(item.path, path.dirname(file))
        } catch {
          missed = true
          resolved = resolve(item.path, file)
        }
        if (!resolved) {
          // An install can put the missing package beside its importer or hoist it to the plugin.
          for (const importer of dependency ? [file, root] : [file]) {
            const target = missingPackageTarget(item.path, importer)
            if (target) track(target, true)
          }
          continue
        }
        // A builtin (`node:fs`, `bun`) resolves to its name, which is no script, so its visit scans nothing.
        if (!dependency && !inNodeModules(resolved)) continue
        if (visit(resolved, true)) missed = true
        continue
      }
      const requested = fileURLToPath(local)
      // Resolving a workspace link can erase the node_modules part of the path.
      const external = dependency || inNodeModules(requested)
      try {
        const resolved =
          item.kind === "require-call"
            ? createRequire(file).resolve(requested)
            : Bun.resolveSync(requested, path.dirname(file))
        if (visit(resolved, external || inNodeModules(resolved), local.search)) missed = true
      } catch {
        // A missing local dependency may appear on the next save. Leave its
        // actual failure (or optional fallback) to the native loader.
        if (!external) track(path.dirname(requested), true)
      }
    }
    files.set(file, missed)
    return missed
  }
  visit(root, false)
  return {
    version: String(++generation),
    load: () =>
      Host.load(entrypoint).catch((error) => {
        // A new nested node_modules can resolve natively on the next scan. Drop the failed links while we know them.
        for (const key of retry) delete require.cache[key]
        throw error
      }),
  }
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
