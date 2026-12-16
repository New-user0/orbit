import { readFileSync, readdirSync } from "node:fs"
import { fileURLToPath, pathToFileURL } from "node:url"
import path from "node:path"
import { Hash } from "@orbit/util/hash"
import { register, unregister } from "#fresh-resolve"
import type { Warn } from "./fresh-resolve.bun.js"
import type { PackageGraph } from "./source.bun.js"

// Keep source fingerprints and import attempts together. Filesystem events
// should reload changed local graphs, not repeat unchanged evaluations.
export function createPluginSources(watch: (file: string) => Promise<void>, warn: Warn, changed: () => void) {
  const sources = new Map<string, Source>()
  const cleanups: Array<() => void> = []
  const watching = new Set<Promise<void>>()
  // The plugin folders registered with the fresh resolver, by the folder as given, and those read since the last prune.
  const folders = new Map<string, string>()
  const read = new Set<string>()
  return {
    // A loader reads a plugin only once it passed the plugin's gates, so its folder is registered here. The folder is the
    // plugin's own (where its node_modules is), or the entry's folder when the caller does not give it.
    read: async (entrypoint: string, folder = path.dirname(fileURLToPath(entrypoint))) => {
      read.add(folder)
      if (!folders.has(folder)) {
        const real = register(folder)
        if (real !== undefined) folders.set(folder, real)
      }
      await Promise.all(watching)
      const previous = sources.get(entrypoint)
      if (previous && current(previous.files)) return previous.loaded

      const files: Source["files"] = new Map()
      const watches: Promise<void>[] = []
      const track = (file: string, directory = false, seen?: string) => {
        const tracked = files.get(file)
        if (tracked) {
          // Two misses can snapshot one folder before and after a child ran. Keep a digest no folder has, so the next
          // read looks again for the miss whose snapshot is older.
          if (seen !== undefined && seen !== tracked.digest) tracked.digest = "changed during the read"
          return
        }
        files.set(file, { digest: seen ?? digest(file, directory), directory })
        const pending = watch(file).finally(() => watching.delete(pending))
        watches.push(pending)
        watching.add(pending)
        // Watch setup can be interrupted while module evaluation is still pending.
        void pending.catch(() => {})
      }
      track(fileURLToPath(entrypoint))
      // Only the Bun loader uses the graph and warning callback.
      const {
        prepareSource,
      }: {
        prepareSource: (
          entrypoint: string,
          trackFile: typeof track,
          graph: PackageGraph,
          warn: Warn,
        ) => Promise<{ version: string; load: () => Promise<unknown>; dispose?: () => void }>
      } = await import("#plugin-source")
      const graph = previous?.graph ?? { files: new Map(), misses: new Map() }
      const prepared = await prepareSource(entrypoint, track, graph, warn)
      if (prepared.dispose) cleanups.push(prepared.dispose)
      // Cache the attempt before evaluating it: unchanged failing modules must
      // not repeat import-time effects on every filesystem notification.
      const loaded = prepared.load().then((module) => ({ version: prepared.version, module }))
      sources.set(entrypoint, { loaded, files, graph })
      // Neither watcher reports writes made before it was armed. Compare the snapshots once this read's watches settle.
      const checked = Promise.allSettled(watches).then(() => {
        if (!current(files)) changed()
      })
      return loaded.finally(() => Promise.all(watching)).finally(() => checked)
    },
    // Unregisters the folders no read asked for since the last prune: the plugins the config no longer names.
    prune: () => {
      for (const [folder, real] of folders) {
        if (read.has(folder)) continue
        folders.delete(folder)
        unregister(real)
      }
      read.clear()
    },
    dispose: () => {
      for (const cleanup of cleanups.splice(0)) cleanup()
      for (const real of folders.values()) unregister(real)
      folders.clear()
      sources.clear()
    },
  }
}

type Source = {
  graph: PackageGraph
  loaded: Promise<{ version: string; module: unknown }>
  files: Map<string, { digest: string; directory: boolean }>
}

function current(files: Source["files"]) {
  return [...files].every(([file, item]) => item.digest === digest(file, item.directory))
}

export function digest(file: string, directory: boolean) {
  try {
    return Hash.sha256(directory ? JSON.stringify(readdirSync(file).sort()) : readFileSync(file))
  } catch {
    return "missing"
  }
}

export function localSource(spec: string, directory: string) {
  if (spec.startsWith("file://")) return new URL(spec)
  if (spec.startsWith("./") || spec.startsWith("../") || path.isAbsolute(spec))
    return pathToFileURL(path.resolve(directory, spec))
  return undefined
}
