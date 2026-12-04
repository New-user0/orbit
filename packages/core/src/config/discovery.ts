export * as ConfigDiscovery from "./discovery.js"

import path from "path"
import { Effect } from "effect"
import { CompatNames } from "@orbit/compat/names"
import { CompatRoots } from "@orbit/compat/roots"
import { CompatSettings } from "@orbit/compat/settings"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { LinkShare } from "@orbit/util/link-share"
import { Location } from "../location.js"
import { AbsolutePath } from "../schema.js"
import type { Options } from "../config.js"

export const names = ["orbit.json", "orbit.jsonc"]
/** Per-machine overrides that outrank every shared file, kept out of version control. */
export const localNames = ["orbit.local.json", "orbit.local.jsonc"]

/** Config files and `.orbit` roots found together, each list ordered from outermost to innermost. */
export interface Level {
  readonly direct: readonly AbsolutePath[]
  readonly local: readonly AbsolutePath[]
  readonly project: readonly { readonly path: AbsolutePath; readonly present: boolean }[]
}

/** Eligible sources in priority order, including paths that may appear later. */
export interface Sources extends Level {
  readonly global?: AbsolutePath
  /**
   * Orbit files kept in the home directory itself. They are the user's own config, even when a project walk passes
   * through home on the way up.
   */
  readonly home?: Level
  readonly explicit?: AbsolutePath
  /** Candidate roots of other agent products, whether or not the compatibility switch is on or the roots exist yet. */
  readonly compat: readonly CompatRoots.Root[]
  /**
   * The settings files in the compat roots that exist now, whether or not the files do. A root that is missing has no
   * directory to watch for them, and the watch on its parent sees it appear.
   */
  readonly compatSettings: readonly AbsolutePath[]
  /** The MCP file of other agent products in the project directory, unset when project discovery is off. */
  readonly compatMcp?: AbsolutePath
}

export const discover = Effect.fn("ConfigDiscovery.discover")(function* (options?: Options) {
  const fs = yield* FSUtil.Service
  const global = yield* Global.Service
  const location = yield* Location.Service
  const globalDirectory = AbsolutePath.make(global.config)
  // The global folder and home are compared by their native real paths, so the walk recognises them when it spells them
  // through a link, in another case or by an 8.3 short name on Windows (class 4): the runtime's own link resolution
  // keeps a short name as typed, and only the native real path expands it. A folder that does not resolve (a link to a
  // share, which resolving would connect to) keeps its lexical spelling, read from no disk: nothing in a project can
  // resolve to it.
  const linkedRoot = yield* LinkShare.resolve(fs, globalDirectory)
  const globalRoot = linkedRoot === undefined ? path.resolve(globalDirectory) : FSUtil.normalizePath(linkedRoot)
  const homeDirectory = FSUtil.normalizePath(yield* fs.resolve(global.home))
  const start = yield* fs.resolve(location.directory)
  // As the reference reads a project's settings only from the project it starts in, the walk ends at the project's root
  // (D7): a folder above it supplies nothing, even one whose grant covers the project. Both ends are real paths, so a
  // start folder reached through a link walks where it really is, and the case Windows ignores does not count (class 4).
  const directories =
    same(FSUtil.normalizePath(start), globalRoot) || options?.project === false
      ? []
      : projectWalk(start, yield* fs.resolve(location.project.directory))

  const probe = (directory: string, targets: readonly string[]) =>
    Effect.gen(function* () {
      // Resolve the parent too: missing children must honor symlinked global roots.
      const parent = yield* LinkShare.resolve(fs, directory)
      if (parent === undefined) return []
      // A name that a link leads to a share is not resolved, or listed: resolving it connects, before any trust check.
      const found = yield* Effect.forEach(targets, (name) =>
        LinkShare.resolve(fs, path.join(parent, name)).pipe(
          Effect.map((resolved) =>
            resolved === undefined
              ? undefined
              : { item: AbsolutePath.make(path.join(directory, name)), resolved, parent },
          ),
        ),
      )
      return found.filter((candidate) => candidate !== undefined)
    })
  const discovered = yield* Effect.forEach(directories, (directory) =>
    probe(directory, [".orbit", ...names.toReversed(), ...localNames.toReversed()]),
  ).pipe(
    Effect.map((items) => items.flat()),
    Effect.orDie,
  )

  const globalEnabled = options?.global !== false
  const globalFiles = (yield* Effect.forEach([...names, ...localNames], (name) =>
    LinkShare.resolve(fs, path.join(globalDirectory, name)),
  ))
    .filter((file) => file !== undefined)
    .map(FSUtil.normalizePath)
  // Enabled, only the folder and its own files are the user's: a project kept inside the global folder is still a
  // project. Disabled, nothing at or below the folder is read. A candidate's path is one LinkShare.resolve found no share
  // on, so asking for its native real path connects nowhere new.
  const reentersGlobal = (candidate: { readonly resolved: string }) => {
    const resolved = FSUtil.normalizePath(candidate.resolved)
    return globalEnabled
      ? same(resolved, globalRoot) || globalFiles.some((file) => same(resolved, file))
      : FSUtil.contains(globalRoot, resolved)
  }
  // Global sources must not re-enter through the project walk. The home directory is the user's own config, not a
  // project's, so the walk leaves its Orbit files to the home source below. realpath keeps the spelling it is given
  // while Windows ignores case, and a lowercase cwd then names home differently from Global.home: path.relative
  // compares case-insensitively there, where === would send home's files through the walk as project config.
  const visible = discovered
    .filter(
      (candidate) =>
        path.relative(FSUtil.normalizePath(candidate.parent), homeDirectory) !== "" && !reentersGlobal(candidate),
    )
    .map(({ item }) => item)

  // Home-level files are probed directly so they apply wherever the project sits, and under --bare.
  const homeVisible = globalEnabled
    ? (yield* probe(global.home, [".orbit", ...names.toReversed(), ...localNames.toReversed()]))
        .filter((candidate) => !reentersGlobal(candidate))
        .map(({ item }) => item)
    : undefined

  // The probes list each directory innermost first, so reverse to run outer to inner.
  const level = Effect.fnUntraced(function* (items: readonly AbsolutePath[]) {
    const select = (targets: readonly string[]) =>
      items.filter((item) => targets.includes(path.basename(item))).toReversed()
    return {
      direct: select(names),
      local: select(localNames),
      project: yield* Effect.forEach(select([".orbit"]), (directory) =>
        fs.isDir(directory).pipe(Effect.map((present) => ({ path: directory, present }))),
      ),
    } satisfies Level
  })

  const compat = yield* CompatRoots.discover({ directories, global: globalEnabled })
  // The project's MCP file is project discovery like the orbit files are: wherever the walk is skipped, it is too, and
  // it stays out of reach of a disabled global config directory the same way.
  const mcp = directories.length === 0 ? [] : yield* probe(location.project.directory, [CompatNames.mcp])
  return {
    global: globalEnabled ? globalDirectory : undefined,
    home: homeVisible ? yield* level(homeVisible) : undefined,
    explicit: yield* explicit(fs, options?.file),
    ...(yield* level(visible)),
    compat,
    compatSettings: CompatSettings.files(yield* Effect.filter(compat, (root) => fs.isDir(root.path))).map(
      (file) => file.path,
    ),
    compatMcp: mcp.find((candidate) => !reentersGlobal(candidate))?.item,
  } satisfies Sources
})

// Whether two real paths name one file: path.relative folds case where the platform does (Windows), and === would not.
function same(a: string, b: string) {
  return path.relative(a, b) === ""
}

/**
 * The explicit config file (`--settings <file>` or ORBIT_CONFIG), or undefined when it is not read. Each refusal is one
 * log line, and the rest of the config loads without it (class 7).
 * - A share or device spelling cannot be matched to the local file it may name without connecting, so it is refused
 *   before any disk access, as permissions-23 refuses such spellings (class 4). It is judged as typed first: on POSIX
 *   `//host/x` starts with `/` like an absolute path.
 * - A relative name would be read from this process's working folder, which for a server or a host is not the folder
 *   the person meant, so it is not used (class 3). The CLI makes a person's value absolute against the folder they
 *   started `orb` in before any server reads it, so one typed in a folder on a share reaches the next check as a share.
 * - An absolute name then has the links on its way only read (`blocked`): a local link to a share, or a chain of links
 *   not followed to its end, is refused too. Only then is its native real path asked for, the one the identity in
 *   config.ts takes, which names the share behind a mapped network drive (the runtime's own link resolution keeps the
 *   drive letter): that is the person's own drive, so asking connects only where they chose, and the file is refused as
 *   the --settings door refuses it. Leaving it unset also keeps the watch off it.
 */
const explicit = Effect.fnUntraced(function* (fs: FSUtil.Interface, file: string | undefined) {
  if (!file) return undefined
  const share = Effect.logWarning("explicit config file not read", { file, reason: "a network or device path" })
  if (LinkShare.isShare(file)) return yield* share.pipe(Effect.as(undefined))
  if (!FSUtil.fullyAbsolute(file))
    return yield* Effect.logWarning("ignoring ORBIT_CONFIG: not an absolute path", { file }).pipe(Effect.as(undefined))
  const resolved = path.resolve(file)
  if ((yield* LinkShare.blocked(fs, resolved)) || LinkShare.isShare(FSUtil.normalizePath(resolved)))
    return yield* share.pipe(Effect.as(undefined))
  return AbsolutePath.make(resolved)
})

/**
 * The folders from `start` up to and including `top`, innermost first, when `top` is `start` or a folder above it, and
 * otherwise `start` alone. Both are real paths.
 */
function projectWalk(start: string, top: string): string[] {
  if (!FSUtil.contains(top, start)) return [start]
  const parent = path.dirname(start)
  if (path.relative(top, start) === "" || parent === start) return [start]
  return [start, ...projectWalk(parent, top)]
}
