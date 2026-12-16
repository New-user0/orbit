import { createRequire } from "node:module"
import { readFileSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { packageFolders, rescues, resolve } from "./fresh-resolve.bun.js"
import { Host } from "./host.js"
import { localSource } from "./source.js"
import { missingPackageTarget, packageName } from "./source.package.js"

let generation = Date.now()

const inNodeModules = (file: string) => file.split(path.sep).includes("node_modules")

type PackageFile = {
  file: string
  stamp: string
  imports: Set<PackageFile>
  parents: Set<PackageFile>
  keys: Set<string>
}

// Bun 1.4.5 has no hook for a failed ESM import, including a failure caught by another package.
// Keep the first scan of each package file so entry edits need only revisit unresolved names.
export type PackageGraph = {
  files: Map<string, PackageFile>
  misses: Map<PackageFile, Set<Bun.Import>>
}

export async function prepareSource(
  entrypoint: string,
  track: (file: string, directory?: boolean) => void,
  graph: PackageGraph,
) {
  const root = fileURLToPath(entrypoint)
  const own = new Set<string>()
  const visit = (file: string, search = "") => {
    delete require.cache[file]
    if (search) delete require.cache[file + search]
    if (own.has(file)) return
    own.add(file)
    track(file)
    scan(file)
  }
  const readPackage = (file: string) => {
    if (!rescues(file)) return
    const stat = statSync(file, { throwIfNoEntry: false })
    if (!stat) return
    const stamp = `${stat.mtimeMs}:${stat.size}`
    const known = graph.files.get(file)
    if (known?.stamp === stamp) return known
    const node: PackageFile = known ?? { file, stamp, imports: new Set(), parents: new Set(), keys: new Set([file]) }
    if (known) {
      for (const child of known.imports) child.parents.delete(known)
      graph.misses.delete(known)
      known.imports = new Set()
      known.stamp = stamp
    }
    graph.files.set(file, node)
    scan(file, node)
    return node
  }
  const link = (node: PackageFile | undefined, parent?: PackageFile, search = "") => {
    if (!node) return
    if (search) node.keys.add(node.file + search)
    if (parent) {
      parent.imports.add(node)
      node.parents.add(parent)
    }
  }
  const scan = (file: string, parent?: PackageFile) => {
    for (const item of imports(file)) {
      const local =
        item.path.startsWith("./") || item.path.startsWith("../")
          ? new URL(item.path, pathToFileURL(file))
          : localSource(item.path, path.dirname(file))
      if (!local) {
        const resolved = lookup(item, file)
        if (resolved) {
          // Whatever a bare name reaches is a package, also from an own file and also a workspace package whose real
          // path is outside node_modules. A builtin resolves to its name, which no registered folder holds.
          link(graph.files.get(resolved) ?? readPackage(resolved), parent)
          continue
        }
        if (!parent) {
          for (const folder of packageFolders(item.path, file)) track(folder, true)
          const target = missingPackageTarget(item.path, file)
          if (target) track(target, true)
          continue
        }
        if (!packageName(item.path)) continue
        const misses = graph.misses.get(parent) ?? new Set<Bun.Import>()
        misses.add(item)
        graph.misses.set(parent, misses)
        continue
      }
      const requested = fileURLToPath(local)
      const external = parent || inNodeModules(requested)
      const resolved = native(requested, file, item.kind)
      if (!resolved) {
        if (!external) track(path.dirname(requested), true)
        continue
      }
      if (external || inNodeModules(resolved)) {
        link(graph.files.get(resolved) ?? readPackage(resolved), parent, local.search)
        continue
      }
      visit(resolved, local.search)
    }
  }

  // A newly discovered package can add misses of its own. Leave those for the next generation.
  const changed = new Set<PackageFile>()
  for (const [node, misses] of [...graph.misses]) {
    if (!rescues(node.file)) {
      graph.misses.delete(node)
      continue
    }
    for (const item of misses) {
      const resolved = lookup(item, node.file)
      if (!resolved) continue
      misses.delete(item)
      changed.add(node)
      link(readPackage(resolved), node)
    }
    if (!misses.size) graph.misses.delete(node)
  }
  for (const node of evict(changed)) readPackage(node.file)
  visit(root)
  for (const [node, misses] of graph.misses) {
    for (const item of misses) {
      for (const folder of packageFolders(item.path, node.file)) track(folder, true)
      const target = missingPackageTarget(item.path, root)
      if (target) track(target, true)
    }
  }
  return {
    version: String(++generation),
    load: () => Host.load(entrypoint),
  }
}

function evict(nodes: Set<PackageFile>) {
  // Set iteration visits newly added parents once, even in a cycle. Failed ESM links have
  // non-enumerable cache keys, so delete the spellings recorded when following each import.
  for (const node of nodes) {
    for (const key of node.keys) delete require.cache[key]
    for (const parent of node.parents) nodes.add(parent)
  }
  return nodes
}

function lookup(item: Bun.Import, file: string) {
  return (
    native(item.path, file, item.kind) ?? (resolve(item.path, file, item.kind) && native(item.path, file, item.kind))
  )
}

function native(requested: string, file: string, kind: Bun.ImportKind) {
  try {
    return kind === "require-call"
      ? createRequire(file).resolve(requested)
      : Bun.resolveSync(requested, path.dirname(file))
  } catch {
    return undefined
  }
}

function imports(file: string) {
  if (!/\.[cm]?[jt]sx?$/.test(file)) return []
  try {
    const transpiler = new Bun.Transpiler({
      loader: file.endsWith("tsx") ? "tsx" : file.endsWith("jsx") ? "jsx" : /\.[cm]?ts$/.test(file) ? "ts" : "js",
      target: "bun",
    })
    const source = readFileSync(file, "utf8")
    const found = transpiler.scan(source).imports
    // scan folds imports but omits require calls. Only scanImports reports them,
    // so skip the second scan when the source contains no "require".
    if (!source.includes("require")) return found
    return [...found, ...transpiler.scanImports(source).filter((item) => item.kind === "require-call")]
  } catch {
    return []
  }
}
