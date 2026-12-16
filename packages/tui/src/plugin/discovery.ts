import { readdir, realpath, stat } from "node:fs/promises"
import path from "node:path"
import { localSource } from "@orbit/plugin/source"
import { LinkShare } from "@orbit/util/link-share"
import {
  isMissingPath,
  localProjectDirectory,
  present,
  projectConfigDirectories,
  realStart,
  within,
} from "../util/config-directories"

export { localSource }

/** Where the terminal UI looks for plugin directories, split by whose they are. */
export type PluginDirectories = {
  /** The user's own: the global config directory, and `.orbit` in the home directory. */
  readonly global: readonly string[]
  /** `.orbit` in the home directory, which is the user's own even where a project's walk passes through it. */
  readonly own: string
  /** The project's root by the terminal UI's own walk, used when the server names no folder that holds the start. */
  readonly root: string
  /** The folder the terminal UI started in, by its real path, as the server takes it (class 4). */
  readonly start: string
}

/**
 * The plugin directories known before anyone has said the folder is trusted. Of the folders a project's walk passes,
 * only the user's own `.orbit` in the home directory is looked at here; the project's wait for the grant (class 1).
 */
export async function localPluginDirectories(
  cwd: string,
  directories: { readonly config: string; readonly home: string },
): Promise<PluginDirectories> {
  const start = await realStart(cwd)
  const root = await localProjectDirectory(start)
  // Orbit files in the home directory are the user's own config even when a walk from the project passes through it,
  // which is how the server reads them too. path.relative compares case-insensitively where Windows does.
  const own = path.join(directories.home, ".orbit")
  const walked = projectConfigDirectories(root, start).some((directory) => path.relative(own, directory) === "")
  // A folder that is a link to a share is not read.
  const mine = walked && (await present(own)) === "directory"
  return {
    global: [path.join(directories.config, "plugins"), ...(mine ? [path.join(own, "plugins")] : [])],
    own,
    root,
    start,
  }
}

/**
 * The plugin directories to read now: the user's own, then the project's. A plugin runs in this process, so the ones a
 * project keeps wait for its folder to be trusted, as the server's do; the user's own never wait. Once it is trusted
 * they load as they are, a plugin added after the grant included (D8).
 *
 * The project's are worked out only here, after the grant, from `pluginRoot`: the `.orbit` folders from that root down
 * to the start folder. The root's own is always kept, so a plugins directory made there later is seen; one further down
 * only when it is a folder. Nothing above the root is looked at (D7). Where that walk passes the home directory, its
 * `.orbit` is the user's own, as before the grant: the walk can start above the terminal UI's own root, so the answer
 * `localPluginDirectories` gave from that root is completed here (class 3, one folder for ask, grant and act).
 */
export async function trustedPluginDirectories(directories: PluginDirectories, trusted: boolean, decided?: string) {
  if (!trusted) return { own: [...directories.global], project: [] }
  const root = pluginRoot(directories, decided)
  const config = path.join(root, ".orbit")
  const walk = projectConfigDirectories(root, directories.start)
  const home = path.join(directories.own, "plugins")
  const candidates = walk.filter((directory) => path.relative(directories.own, directory) !== "")
  const [mine, exists] = await Promise.all([
    // A folder that is a link to a share is not read.
    walk.length !== candidates.length && !directories.global.includes(home)
      ? present(directories.own).then((kind) => kind === "directory")
      : false,
    Promise.all(
      candidates.map(async (directory) => directory === config || (await present(directory)) === "directory"),
    ),
  ])
  return {
    own: [...directories.global, ...(mine ? [home] : [])],
    project: candidates.filter((_, index) => exists[index]).map((directory) => path.join(directory, "plugins")),
  }
}

/**
 * The folder a project's plugins are worked out from, which each of them must stay inside once every link in it is
 * followed. `decided` is the folder the server decided trust for: it is the root whenever it holds the start folder,
 * whether it lies above or below the marker the terminal UI's own walk stops at, since the server accepts some markers
 * the walk does not and passes over others the walk stops at (class 3, one folder for ask, grant and act; D1). Otherwise,
 * as with an older server that names no folder, the root is the walk's own.
 */
export function pluginRoot(directories: Pick<PluginDirectories, "root" | "start">, decided?: string) {
  return decided !== undefined && within(decided, directories.start) ? path.resolve(decided) : directories.root
}

/**
 * `targets` lists the plugins in these directories. With `within`, a plugin or directory whose real path leads out
 * of that folder is left out. Before any `readdir` or `stat`, discovery asks `LinkShare.ofSync` about shares.
 * A plugins folder or link entry that leads to a share, loops, dangles or cannot be read costs only itself and is
 * named in `skipped` with its reason (class 7). On Windows a loop reaches `LinkShare`'s limit first and is reported
 * as `ELOOP`. A missing plugins folder is silent.
 */
export async function discoverPluginTargets(directories: string[], within?: string) {
  const bound = within === undefined ? undefined : await realpath(within).catch(() => within)
  const stays = async (target: string) => {
    if (bound === undefined) return true
    const real = await realpath(target).catch(() => undefined)
    if (real === undefined) return false
    const relative = path.relative(bound, real)
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
  }
  const found = (await Promise.all(directories.map(discoverAll))).flat()
  const targets = found.filter((item) => typeof item === "string")
  const skipped = found.filter((item) => typeof item === "object")
  const kept = await Promise.all(targets.map(stays))
  return { targets: targets.filter((_, index) => kept[index]), skipped }
}

async function discoverAll(directory: string) {
  const blocked = blockedLink(directory)
  if (blocked) return [blocked]
  const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) =>
    isMissingPath(error) ? [] : { path: directory, reason: error.code ?? "unreadable" },
  )
  if (!Array.isArray(entries)) return [entries]
  return Promise.all(
    entries
      .filter((entry) => entry.name !== "node_modules" && (entry.isDirectory() || entry.isSymbolicLink()))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(async (entry) => {
        const plugin = path.join(directory, entry.name)
        if (entry.isDirectory()) return plugin
        const blocked = blockedLink(plugin)
        if (blocked) return blocked
        return stat(plugin).then(
          (info) => (info.isDirectory() ? plugin : undefined),
          (error: NodeJS.ErrnoException) => ({ path: plugin, reason: error.code ?? "unreadable" }),
        )
      }),
  )
}

function blockedLink(file: string) {
  const share = LinkShare.ofSync(file)
  if (share === undefined) return
  // On Windows a loop reaches the link limit before stat can report ELOOP.
  return { path: file, reason: LinkShare.isUnresolved(share) ? "ELOOP" : "share" }
}

export function mergePluginTargets<const Target extends { readonly entry: string | { readonly package: string } }>(
  targets: readonly Target[],
  directory: string,
) {
  return [
    ...targets
      .reduce((result, target) => {
        const value = typeof target.entry === "string" ? target.entry : target.entry.package
        return result.set(localSource(value, directory)?.href ?? value, target)
      }, new Map<string, Target>())
      .values(),
  ]
}
