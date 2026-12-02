export * as CompatRoots from "./roots.js"

import path from "path"
import { Effect } from "effect"
import { AbsolutePath } from "@orbit/schema/schema"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { LinkShare } from "@orbit/util/link-share"
import { CompatNames } from "./names.js"

/** The convention a root follows: the reference vendor's dot-directory, or the vendor-neutral `.agents` directory. */
export type Kind = "vendor" | "agents"

export interface Root {
  readonly path: AbsolutePath
  readonly kind: Kind
  /** Roots in the user's home directory are user scope; roots found walking up from the location are project scope. */
  readonly scope: "user" | "project"
}

// In this order, so every vendor root ranks below every `.agents` root when both define the same skill.
const conventions = [
  { kind: "vendor", name: CompatNames.vendor.directory },
  { kind: "agents", name: CompatNames.agents },
] as const

/**
 * Finds the roots that other agent products keep skills, output styles and settings in, lowest priority first: for
 * each kind, the user's own root in the home directory, then the roots found in the walked directories, outermost
 * first.
 *
 * Roots are listed whether or not they exist yet, so a watcher can see one appear. A root that resolves to the global
 * config directory or to one of the user's own roots is not listed again as project config, and neither is anything in
 * the home directory itself, which belongs to the user. With `global: false` the user's own roots, and anything that
 * resolves inside them, are left out entirely.
 */
export const discover = Effect.fn("CompatRoots.discover")(function* (input: {
  /** The directories to search, innermost first. Empty skips the project walk. */
  readonly directories: readonly string[]
  readonly global: boolean
}) {
  const fs = yield* FSUtil.Service
  const global = yield* Global.Service
  const home = FSUtil.normalizePath(yield* fs.resolve(global.home))
  // A run that isolates its home (ORBIT_TEST_HOME) is still on a machine that has a real one, with foreign settings in
  // it. The walk of such a run stops one folder above the isolated home it named, where the test folders live, so it
  // never reads files the person keeps for their own work.
  const ceiling =
    process.env.ORBIT_TEST_HOME === undefined
      ? undefined
      : path.dirname(FSUtil.normalizePath(yield* fs.resolve(process.env.ORBIT_TEST_HOME)))
  // Native real paths, so a walk that spells home or a reserved root through a link, in another case or by an 8.3 short
  // name on Windows still meets it (class 4): the runtime's own link resolution keeps a short name as typed. A root that
  // a link leads to a share is not resolved, which would connect: it keeps its lexical spelling, which no candidate can
  // resolve to.
  const reserved = yield* Effect.forEach(
    [global.config, ...conventions.map((convention) => path.join(global.home, convention.name))],
    (item) =>
      LinkShare.resolve(fs, item).pipe(
        Effect.map((resolved) => (resolved === undefined ? path.resolve(item) : FSUtil.normalizePath(resolved))),
      ),
  )

  const candidates = (yield* Effect.forEach(input.directories, (directory) =>
    Effect.gen(function* () {
      // Resolve the parent too: missing children must honor symlinked global roots.
      const parent = yield* LinkShare.resolve(fs, directory)
      if (parent === undefined) return []
      // A root that a link leads to a share is not a root: resolving it connects, and this runs before trust is asked.
      const found = yield* Effect.forEach(conventions, (convention) =>
        LinkShare.resolve(fs, path.join(parent, convention.name)).pipe(
          Effect.map((resolved) =>
            resolved === undefined
              ? undefined
              : {
                  kind: convention.kind,
                  path: path.join(directory, convention.name),
                  // LinkShare.resolve found no share on either, so their native real paths connect nowhere new.
                  resolved: FSUtil.normalizePath(resolved),
                  parent: FSUtil.normalizePath(parent),
                },
          ),
        ),
      )
      return found.filter((candidate) => candidate !== undefined)
    }),
  )).flat()

  // realpath keeps the spelling it is given while Windows ignores case, so a location spelled differently from
  // Global.home still walks through home. path.relative compares case-insensitively there, where === would not.
  const reenters = (resolved: string) =>
    input.global
      ? reserved.some((root) => path.relative(root, resolved) === "")
      : reserved.some((root) => FSUtil.contains(root, resolved))
  const visible = candidates.filter(
    (candidate) =>
      path.relative(candidate.parent, home) !== "" &&
      (ceiling === undefined || FSUtil.contains(ceiling, candidate.parent)) &&
      !reenters(candidate.resolved),
  )

  const root = (location: string, kind: Kind, scope: Root["scope"]): Root => ({
    path: AbsolutePath.make(location),
    kind,
    scope,
  })
  return conventions.flatMap((convention) => [
    ...(input.global ? [root(path.join(global.home, convention.name), convention.kind, "user")] : []),
    ...visible
      .filter((candidate) => candidate.kind === convention.kind)
      .toReversed()
      .map((candidate) => root(candidate.path, convention.kind, "project")),
  ])
})
