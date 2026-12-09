export * as GitAccess from "./access.js"

import path from "path"
import { Effect } from "effect"
import { FSUtil } from "@orbit/util/fs-util"
import type { Git } from "../git.js"
import type { WorkspaceTrust } from "../workspace-trust.js"
import { GitLayout } from "./layout.js"

// Whether Orbit's own git may start in a folder that a person trusted.
//
// Git does not stay in the folder it starts in. It follows what the folder's `.git` names (a `gitdir:` pointer, a link,
// a `commondir`, the directory of a submodule inside the repository around it), and it passes over a `.git` directory
// that it does not take for a repository and looks in the folder above. Wherever it lands, it reads the config of that
// directory as soon as it starts, the files that config includes as well, and applies its hooks, which can name programs
// for it to run or shares for it to open (class 1, class 6). A trust decision covers one folder, so Orbit first reads
// where the folder's `.git` leads from the files themselves (`precheck`) and starts no git unless each place is covered
// by a decision that is trusted (class 3). Only then does it ask git which directories it will use, and it judges that
// answer the same way: `rev-parse` reads the config of the repository it finds but starts no program that a config names
// (no file system monitor, filter, text conversion, hook or signing program). Both answers must pass.

/** Why git is not started; logged once by the caller. */
export interface Refusal {
  readonly reason: string
  /** The folder to trust for git to start, when one would do. */
  readonly folder?: string
}

/** The repository git uses, when every folder of it is trusted; otherwise why not, or neither while the decision is not trusted. */
export interface Answer {
  readonly repository?: Git.Repository
  readonly refused?: Refusal
}

interface Services {
  readonly fs: FSUtil.Interface
  readonly trust: WorkspaceTrust.Interface
}

/**
 * Whether git may work in the repository that `used` finds when it starts in `directory` and looks no further up than
 * `top`. `decision` is the folder whose trust covers `folders`, the folders a caller names its project by. Nothing runs
 * while that decision is not trusted. Then `precheck` must pass before `used` starts git, and the work tree, the git
 * directory and the common directory that git reports must each lie in one of `folders`, or else in a folder that is
 * trusted in its own right: the nearest folder at or above it that holds `.git` or `.hg`, as `ProjectTrust.trustedAt`
 * finds an owner, or the directory itself. So the git directory of a linked worktree that its repository lists is
 * covered by the decision for the main checkout, and a submodule's git directory, which lives in the repository around
 * it, by that repository's own decision. Git that finds no repository there, or that could not be started, counts as a
 * refusal too.
 */
export const check = Effect.fn("GitAccess.check")(function* (
  services: Services,
  input: {
    readonly decision: string
    readonly folders: readonly string[]
    readonly directory: string
    readonly top: string
    /** The folder as it was opened, when `used` starts git in its real path (`GitLayout.nearest`). */
    readonly spelled?: string
    readonly used: Effect.Effect<Git.Used>
  },
): Effect.fn.Return<Answer> {
  if (!(yield* services.trust.status(input.decision)).trusted) return {}
  const before = yield* precheck(services, input)
  if (before !== undefined) return { refused: before }
  const found = yield* input.used
  if (found.type === "failed") return { refused: { reason: "git could not be started" } }
  if (found.type === "none") return { refused: { reason: "git names no repository in the trusted folder" } }
  const repository = found.repository
  const refused = yield* outside(services, input.folders, [
    repository.worktree,
    repository.gitDirectory,
    repository.commonDirectory,
  ])
  if (refused === undefined) return { repository }
  return {
    refused: { reason: `the repository git uses keeps ${refused.place} in a folder that is not trusted`, folder: refused.owner },
  }
})

/**
 * Why git must not start in `directory`, judged from files before any git runs, or nothing when it may. The first git
 * directory that git may take from `directory` up to `top`, a `.git` in any form or a bare folder, which is never passed
 * over for the one above (`GitLayout.nearest`), and every place it leads (`GitLayout.leads`) must lie in one of
 * `folders` or in a folder trusted in its own right, by the rule `check` applies to git's own answer. A pointer that names
 * a share, a device or a place that is not there is refused without being opened, and no `.git` at all is no repository.
 * Ask it only once the decision that covers `folders` is trusted.
 */
export const precheck = Effect.fn("GitAccess.precheck")(function* (
  services: Services,
  input: {
    readonly folders: readonly string[]
    readonly directory: string
    readonly top: string
    readonly spelled?: string
  },
): Effect.fn.Return<Refusal | undefined> {
  const spelled = input.spelled ?? input.directory
  const layout = yield* GitLayout.nearest(services.fs, input.directory, input.top, spelled)
  if (layout === undefined) return { reason: "the trusted folder holds no repository" }
  const places = yield* GitLayout.leads(services.fs, layout, spelled)
  if (places === undefined)
    return { reason: `the .git in ${layout.worktree} leads to a share, a device path or a place that is not there` }
  const refused = yield* outside(services, input.folders, places)
  if (refused === undefined) return undefined
  return {
    reason: `the .git in ${layout.worktree} leads to ${refused.place}, in a folder that is not trusted`,
    folder: refused.owner,
  }
})

/** The one log line for a refusal. */
export const log = (directory: string, refusal: Refusal) =>
  Effect.logWarning("git not used for this folder", { directory, reason: refusal.reason, folder: refusal.folder })

// The first of `places` that lies neither in one of `folders` nor in a folder trusted in its own right, and that folder.
const outside = Effect.fnUntraced(function* (services: Services, folders: readonly string[], places: readonly string[]) {
  const covered = yield* Effect.forEach(folders, (folder) =>
    services.fs.resolve(folder).pipe(Effect.map(FSUtil.normalizePath)),
  )
  for (const place of places) {
    if (covered.some((folder) => FSUtil.contains(folder, place))) continue
    const owner = yield* services.fs.up({ targets: [".git", ".hg"], start: place, mode: "first" }).pipe(
      Effect.map((matches) => (matches[0] === undefined ? place : path.dirname(matches[0]))),
      Effect.orElseSucceed(() => place),
    )
    if (!(yield* services.trust.status(owner)).trusted) return { place, owner }
  }
  return undefined
})
