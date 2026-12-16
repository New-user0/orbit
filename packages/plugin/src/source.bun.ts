import { createRequire } from "node:module"
import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { packageFolders, recheck, refresh, type Request, rescues, type Warn } from "./fresh-resolve.bun.js"
import { Host } from "./host.js"
import { digest, localSource } from "./source.js"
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

type Miss = Request & {
  parent?: PackageFile
  watched: Map<string, string>
}

// Bun 1.4.5 has no hook for a failed ESM import, including a failure caught by another package.
// Keep the first scan of each package file so entry edits need only revisit unresolved names.
export type PackageGraph = {
  files: Map<string, PackageFile>
  misses: Map<string, Miss>
}

export async function prepareSource(
  entrypoint: string,
  track: (file: string, directory?: boolean, seen?: string) => void,
  graph: PackageGraph,
  warn: Warn,
) {
  const root = fileURLToPath(entrypoint)
  const own = new Set<string>()
  const pending = new Map<string, Miss>()
  const checked = new Map<string, Miss>()
  const unseen = new Set<string>()
  for (const [key, miss] of graph.misses) {
    if (!rescues(miss.importer)) {
      graph.misses.delete(key)
      continue
    }
    if (!miss.parent) unseen.add(key)
    if ([...miss.watched].some(([file, before]) => digest(file, true) !== before)) pending.set(key, miss)
  }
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
      for (const [key, miss] of graph.misses) {
        if (miss.parent !== known) continue
        graph.misses.delete(key)
        pending.delete(key)
      }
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
        const resolved = native(item.path, file, item.kind)
        if (resolved) {
          // Whatever a bare name reaches is a package, also from an own file and also a workspace package whose real
          // path is outside node_modules. A builtin resolves to its name, which no registered folder holds.
          link(graph.files.get(resolved) ?? readPackage(resolved), parent)
          continue
        }
        if (packageName(item.path) === undefined || !rescues(file)) continue
        const key = JSON.stringify([file, item.path, item.kind])
        unseen.delete(key)
        if (!graph.misses.has(key)) {
          const prior = checked.get(key)
          const miss = prior ?? { specifier: item.path, importer: file, kind: item.kind, parent, watched: new Map() }
          graph.misses.set(key, miss)
          if (!prior) pending.set(key, miss)
        }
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

  visit(root)
  for (const key of unseen) {
    graph.misses.delete(key)
    pending.delete(key)
  }

  // Reading a newly installed package can discover another batch of missing dependencies.
  while (pending.size) {
    const batch = [...pending]
    pending.clear()
    // Both caches must notice an install that finishes after the child looked but before it exits.
    for (const [, miss] of batch) miss.watched = watchFolders(miss, root)
    const answers = await recheck(
      batch.map(([, miss]) => miss),
      { warn },
    )
    const changed = new Set<PackageFile>()
    for (const [index, [key, miss]] of batch.entries()) {
      const entry = answers[index]
      const resolved = entry && refresh(miss, entry) && native(miss.specifier, miss.importer, miss.kind)
      if (!resolved) {
        checked.set(key, miss)
        continue
      }
      graph.misses.delete(key)
      if (miss.parent) changed.add(miss.parent)
      link(graph.files.get(resolved) ?? readPackage(resolved), miss.parent)
    }
    for (const node of evict(changed)) readPackage(node.file)
  }
  for (const miss of graph.misses.values()) {
    for (const [file, seen] of miss.watched) track(file, true, seen)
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

function watchFolders(miss: Miss, root: string) {
  const folders = new Set(packageFolders(miss.specifier, miss.importer))
  const target = missingPackageTarget(miss.specifier, miss.parent ? root : miss.importer)
  if (target) folders.add(target)
  const watched = new Map<string, string>()
  for (const folder of folders) {
    watched.set(folder, digest(folder, true))
    try {
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name !== "node_modules" && entry.name !== ".git")
          folders.add(path.join(folder, entry.name))
      }
    } catch {
      // Missing directories stay watched for the next install.
    }
  }
  return watched
}

function native(requested: string, file: string, kind: Bun.ImportKind) {
  try {
    return kind === "require-call" || kind === "require-resolve"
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
