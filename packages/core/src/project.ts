export * as Project from "./project.js"

import { Context, Effect, Layer, Option, Schema } from "effect"
import { ChildProcess } from "effect/unstable/process"
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm"
import path from "path"
import { AbsolutePath, RelativePath } from "./schema.js"
import { Bus } from "./bus.js"
import { Database } from "./database/database.js"
import { Worktree } from "@orbit/schema/worktree"
import { FSUtil } from "@orbit/util/fs-util"
import { LinkShare } from "@orbit/util/link-share"
import { Git } from "./git.js"
import { GitAccess } from "./git/access.js"
import { GitLayout } from "./git/layout.js"
import { AppProcess } from "@orbit/util/process"
import { makeGlobalNode } from "@orbit/util/effect/app-node"
import { Hash } from "@orbit/util/hash"
import { ProjectSchema } from "./project/schema.js"
import { ProjectTable, upsertProject } from "./project/sql.js"
import { SessionTable } from "./session/sql.js"
import { WorkspaceTrust } from "./workspace-trust.js"
import { WorktreeTable } from "./worktree/sql.js"

export const ID = ProjectSchema.ID
export type ID = ProjectSchema.ID

export const Vcs = ProjectSchema.Vcs
export type Vcs = ProjectSchema.Vcs

export const Current = ProjectSchema.Current
export type Current = ProjectSchema.Current

export const Info = ProjectSchema.Info
export interface Info extends Schema.Schema.Type<typeof Info> {}

export const UpdateInput = ProjectSchema.UpdateInput
export type UpdateInput = ProjectSchema.UpdateInput

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("Project.NotFoundError", {
  projectID: ID,
}) {}

export interface Resolved {
  readonly previous?: ID
  // Other IDs the folder had before, whose sessions in it follow it as well as those under `previous`.
  readonly earlier?: ReadonlyArray<ID>
  readonly id: ID
  readonly directory: AbsolutePath
  // This checkout's main directory; the stored project canonical may be another clone.
  readonly canonical: AbsolutePath
  readonly vcs?: Vcs
}

// Keep this filesystem-only; permission checks use it and should not execute VCS commands.
export const root = Effect.fn("Project.root")(function* (
  fs: FSUtil.Interface,
  input: AbsolutePath,
  markers: readonly string[] = [".git", ".hg"],
) {
  return yield* fs.up({ targets: [...markers], start: input, mode: "first" }).pipe(
    Effect.map((matches) => (matches[0] ? AbsolutePath.make(path.dirname(matches[0])) : undefined)),
    Effect.orElseSucceed(() => undefined),
  )
})

/**
 * The canonical folder of the project that `resolve` gives `input`, read from the files alone: the nearest `.git` or
 * `.hg` as `resolve` finds it (`marker`), and for a git folder the layout `GitLayout` reads, whose main checkout counts
 * only for a linked worktree that its repository lists. It writes no row, publishes nothing and starts no process, so a
 * question about a folder nobody opened leaves nothing behind. None when the files do not settle it: a `.git` that git
 * would stop at but that holds no layout Orbit can read, which `resolve` leaves to git once the folder is trusted.
 */
export const canonical = Effect.fn("Project.canonical")(function* (fs: FSUtil.Interface, input: AbsolutePath) {
  const directory = AbsolutePath.make(yield* fs.resolve(input))
  const found = yield* marker(fs, directory)
  if (found === undefined) return directory
  if (found.type === "hg") return AbsolutePath.make(path.dirname(found.native))
  return found.layout?.canonical
})

// The nearest `.git` or `.hg`. Git passes over a `.git` directory that it does not take for a repository and looks in the
// folder above, and stops at a `.git` file that is no good, so a `.git` directory counts when `GitLayout` finds a layout in
// it, and the folder named here is the one git uses. `resolve` and `canonical` both find a folder's repository by it.
const marker = (
  fs: FSUtil.Interface,
  start: string,
): Effect.Effect<
  | { readonly type: "git"; readonly holder: AbsolutePath; readonly layout?: GitLayout.Layout }
  | { readonly type: "hg"; readonly native: AbsolutePath }
  | undefined
> =>
  Effect.gen(function* () {
    const native = yield* fs.up({ targets: [".git", ".hg"], start, mode: "first" }).pipe(
      Effect.map((matches) => matches[0]),
      Effect.orElseSucceed(() => undefined),
    )
    if (!native) return undefined
    if (path.basename(native) === ".hg") return { type: "hg" as const, native: AbsolutePath.make(native) }
    const holder = AbsolutePath.make(path.dirname(native))
    const layout = yield* GitLayout.locate(fs, holder)
    const above = path.dirname(holder)
    if (layout || !(yield* fs.isDir(native)) || above === holder) return { type: "git" as const, holder, layout }
    return yield* marker(fs, above)
  })

const ACTIVATE_INTERVAL = 60_000

export interface Interface {
  readonly list: () => Effect.Effect<ReadonlyArray<Info>>
  readonly update: (input: UpdateInput) => Effect.Effect<Info, NotFoundError>
  /** Records Project activity for recency ordering, at most once per minute per Project. */
  readonly activate: (projectID: ID) => Effect.Effect<void>
  /** Resolves and persists the owning Project. */
  readonly resolve: (input: AbsolutePath) => Effect.Effect<Resolved>
}

export class Service extends Context.Service<Service, Interface>()("@orbit/Project") {}

function fromRow(row: typeof ProjectTable.$inferSelect): Info {
  const icon =
    row.icon_url || row.icon_url_override || row.icon_color
      ? {
          url: row.icon_url ?? undefined,
          override: row.icon_url_override ?? undefined,
          color: row.icon_color ?? undefined,
        }
      : undefined
  return {
    id: row.id,
    canonical: row.worktree,
    vcs: row.vcs ?? undefined,
    name: row.name ?? undefined,
    icon,
    commands: row.commands ?? undefined,
    time: {
      created: row.time_created,
      updated: row.time_updated,
      active: row.time_active,
    },
    sandboxes: row.sandboxes,
  }
}

interface Home {
  readonly real: string
  readonly common?: string
}

// Two real paths name the same place. `path.relative` ignores case on Windows, as the file system does.
const same = (left: string, right: string) => path.relative(left, right) === ""

// The parts of a path as it is spelled, to compare two spellings without asking the disk.
const spelled = (file: string) => file.split(/[\\/]+/).filter((part) => part !== "")

// Whether a stored folder spelled `parts` could be the folder `tree` (`exact`) or lie inside it. Case is ignored, and
// only a stored part that may be an 8.3 short name (`RUNNER~1`) matches any part: every tree is also compared by its
// real path, which uses long names. The real paths settle every yes afterwards.
const near = (tree: readonly string[], parts: readonly string[], exact = false) =>
  (exact ? parts.length === tree.length : parts.length >= tree.length) &&
  tree.every((part, index) => {
    const other = parts[index]!
    return part.toLowerCase() === other.toLowerCase() || SHORT.test(other)
  })

const SHORT = /~\d/

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const git = yield* Git.Service
    const proc = yield* AppProcess.Service
    const trust = yield* WorkspaceTrust.Service
    const bus = yield* Bus.Service
    const db = (yield* Database.Service).db

    const announcing = new Set<string>()
    const persist = Effect.fnUntraced(function* (project: Resolved) {
      const previous = yield* db
        .select({ canonical: ProjectTable.worktree })
        .from(ProjectTable)
        .where(eq(ProjectTable.id, project.id))
        .get()
        .pipe(Effect.orDie)
      yield* upsertProject(db, project).pipe(Effect.orDie)
      // Clones share a project ID; only replace a canonical directory that is gone.
      if (
        previous &&
        previous.canonical !== project.canonical &&
        !(yield* fs.exists(previous.canonical).pipe(Effect.orElseSucceed(() => true)))
      ) {
        const row = yield* db
          .update(ProjectTable)
          .set({ worktree: project.canonical })
          .where(eq(ProjectTable.id, project.id))
          .returning()
          .get()
          .pipe(Effect.orDie)
        if (row) yield* bus.publish(ProjectSchema.Event.Updated, fromRow(row))
      }
      if (!project.vcs) return project
      // §2a: a session belongs to the repository it was made in, the same common directory by real path (a main checkout
      // and its linked worktrees; a Mercurial folder is its own). When the folder's ID changes, every session of this
      // repository under another ID moves to it, and no other. Which repository a folder belongs to is asked of its real
      // path by `home`, the rule `resolve` names a folder's repository by, never of how its path is spelled (class 4).
      // `home` reads the disk at every level of a folder, so it is asked only about folders inside a working tree of the
      // repository, which a real path answers with one call. Every answer from the disk is kept for this resolve, the
      // parts above a folder that is not there included, so folders that share a parent ask about it once.
      const reads: LinkShare.Reads = new Map()
      const reals = new Map<string, string | undefined>()
      const settled = new Map<string, { real: string; there: string }>()
      // For a real path that names a part that is not there, the deepest part of it that is.
      const anchors = new Map<string, string>()
      // The real path of `file`, spelled as the disk names it (case, 8.3 short names), as `GitLayout` spells a working
      // tree. For a part that is not there, or a name the disk refuses (one line in the log), it is the real path of the
      // deepest part that is, a link that leads nowhere followed to where it leads, with the rest of the path after it.
      const settle = (file: string, depth: number): Effect.Effect<{ real: string; there: string }> => {
        const key = depth + "\u0000" + file
        const kept = settled.get(key)
        if (kept) return Effect.succeed(kept)
        return fs.real(file).pipe(
          Effect.flatMap((real) => (real === undefined ? beyond(file, depth) : Effect.succeed({ real, there: real }))),
          Effect.catch((cause) =>
            Effect.logWarning("placing a recorded folder by the nearest folder that is there", {
              folder: path.dirname(file),
              cause: String(cause),
            }).pipe(Effect.andThen(beyond(file, depth))),
          ),
          Effect.tap((answer) => Effect.sync(() => settled.set(key, answer))),
        )
      }
      const beyond = (file: string, depth: number): Effect.Effect<{ real: string; there: string }> =>
        Effect.gen(function* () {
          const target = depth < LinkShare.LIMIT ? yield* fs.readLink(file).pipe(Effect.option) : Option.none()
          if (Option.isSome(target)) return yield* settle(path.resolve(path.dirname(file), target.value), depth + 1)
          const parent = path.dirname(file)
          if (parent === file) return { real: file, there: file }
          const above = yield* settle(parent, depth)
          return { real: path.join(above.real, path.basename(file)), there: above.there }
        })
      const realOf = Effect.fnUntraced(function* (directory: string) {
        if (reals.has(directory)) return reals.get(directory)
        // A stored folder can be on a share (one imported from elsewhere), which is never read, so its sessions stay where
        // they are.
        const resolved = path.resolve(directory)
        const settled = (yield* LinkShare.blocked(fs, resolved, reads)) ? undefined : yield* settle(resolved, 0)
        reals.set(directory, settled?.real)
        if (settled && settled.there !== settled.real) anchors.set(settled.real, settled.there)
        return settled?.real
      })
      const homes = new Map<string, Home | undefined>()
      const homeOf = Effect.fnUntraced(function* (real: string) {
        if (homes.has(real)) return homes.get(real)
        const found = yield* home(real)
        homes.set(real, found)
        return found
      })
      // The working tree of a stored folder: the one `home` finds from its real path, else, for a folder that is gone or
      // whose name the disk refuses, the one found from the deepest part of it that is there, as for a missing folder.
      const placed = Effect.fnUntraced(function* (real: string) {
        const found = yield* homeOf(real)
        const there = anchors.get(real)
        return found ?? (there === undefined ? undefined : yield* homeOf(there))
      })
      const repository = (found: Home | undefined) => found?.common ?? found?.real
      const own = repository(yield* homeOf((yield* realOf(project.directory)) ?? project.directory))
      const ours = (found: Home | undefined) => {
        const key = repository(found)
        return own !== undefined && key !== undefined && same(key, own)
      }
      // Every folder Orbit holds a row for, as stored. A row is asked of the disk only when it could belong to this
      // repository: under an ID that has a row at the canonical or resolved folder, under `previous` or `earlier`, or
      // spelled at or inside one of the repository's working trees. Of the rows of other repositories, however many
      // there are, the disk is asked only for the real path of the root of each drive they are on. A stored folder is
      // spelled as the resolve that recorded it was given it, with its links followed part by part: that keeps the
      // drive it was opened on (a `subst` drive, whose folders are all on another drive), the case it was typed in and
      // 8.3 short names. So the root of every spelling is replaced by the real path of that root, asked once per root
      // behind the share guard (`realOf`), and the parts are then compared with case ignored and a stored part that may
      // be a short name matching any part (`near`). What this misses is a folder whose stored spelling leads into the
      // repository only through a link made after it was recorded; its row is passed over.
      const recorded = [
        ...(yield* db
          .select({ projectID: ProjectTable.id, directory: ProjectTable.worktree, time: ProjectTable.time_created })
          .from(ProjectTable)
          .all()
          .pipe(Effect.orDie)),
        ...(yield* db
          .select({
            projectID: WorktreeTable.project_id,
            directory: WorktreeTable.directory,
            time: WorktreeTable.time_created,
          })
          .from(WorktreeTable)
          .all()
          .pipe(Effect.orDie)),
      ]
      const drives = new Map(
        yield* Effect.forEach(
          [
            ...new Set(
              [...recorded.map((row) => row.directory), project.canonical, project.directory].map(
                (folder) => path.parse(path.resolve(folder)).root,
              ),
            ),
          ],
          (root) => realOf(root).pipe(Effect.map((real) => [root, spelled(real ?? root)] as const)),
        ),
      )
      const spell = (folder: string) => {
        const resolved = path.resolve(folder)
        const root = path.parse(resolved).root
        return [...(drives.get(root) ?? spelled(root)), ...spelled(resolved.slice(root.length))]
      }
      const stored = recorded.map((row) => ({ ...row, parts: spell(row.directory) }))
      const located = (row: (typeof stored)[number]) =>
        realOf(row.directory).pipe(Effect.map((real) => ({ ...row, real })))
      // The working trees of the repository that Orbit knows of: the canonical folder, the resolved one, and every folder
      // with a row under an ID that names one of those two. Every resolve of a working tree writes a row for its canonical
      // folder as well as for itself, so a linked worktree's row shares an ID with a row of its main checkout.
      const known = yield* Effect.forEach([project.canonical, project.directory], (folder) =>
        realOf(folder).pipe(Effect.map((real) => real ?? folder)),
      )
      const at = [project.canonical, project.directory, ...known].map(spell)
      const named = new Set(
        (yield* Effect.forEach(
          stored.filter((row) => at.some((tree) => near(tree, row.parts, true))),
          located,
        )).flatMap((row) => {
          const real = row.real
          return real !== undefined && known.some((folder) => same(folder, real)) ? [row.projectID] : []
        }),
      )
      const held = yield* Effect.forEach(
        stored.filter((row) => named.has(row.projectID)),
        located,
      )
      const roots = yield* Effect.filter(
        [...new Set([...known, ...held.flatMap((row) => (row.real !== undefined ? [row.real] : []))])],
        (root) => homeOf(root).pipe(Effect.map(ours)),
      )
      const within = [...roots, project.canonical, project.directory, ...held.map((row) => row.directory)].map(spell)
      const ids = new Set<ID | undefined>([...named, project.previous, ...(project.earlier ?? [])])
      const rows = yield* Effect.forEach(
        stored.filter((row) => ids.has(row.projectID) || within.some((tree) => near(tree, row.parts))),
        located,
      )
      // Whether a folder lies in a working tree of this repository, by the rule `resolve` names a folder's repository by.
      const inside = Effect.fnUntraced(function* (real: string | undefined) {
        if (real === undefined || !roots.some((root) => FSUtil.contains(root, real))) return undefined
        const found = yield* placed(real)
        return found !== undefined && ours(found) ? found : undefined
      })
      const earlier = [
        ...new Set([
          project.previous,
          ...(project.earlier ?? []),
          ID.global,
          ...(yield* Effect.filter(rows, (row) =>
            inside(row.real).pipe(Effect.map((found) => found !== undefined)),
          )).map((row) => row.projectID),
        ]),
      ].filter((id): id is ID => id !== undefined && id !== project.id)
      const sessions = yield* Effect.forEach(
        yield* db
          .select({ id: SessionTable.id, projectID: SessionTable.project_id, directory: SessionTable.directory })
          .from(SessionTable)
          .where(and(inArray(SessionTable.project_id, earlier), isNull(SessionTable.workspace_id)))
          .all()
          .pipe(Effect.orDie),
        (session) =>
          Effect.gen(function* () {
            const real = yield* realOf(session.directory)
            return { ...session, real, found: yield* inside(real) }
          }),
      )
      // Memory notes come along from the folder's own earlier name (§2a step 5): the name `resolve` gives, else the ID of
      // the folder's latest stored row under another name (a first commit, an old remote, a row trust made), and only
      // while no other repository uses it: a stored row or a session of it in a folder of another repository keeps the
      // notes where that repository reads them. Notes under the folder's path come along by that path anyway
      // (`MemoryInstructions`), so another name comes first.
      const latest = (id: ID) => Math.max(...rows.flatMap((row) => (row.projectID === id ? [row.time] : [])))
      const candidates = [
        ...new Set([
          project.previous,
          ...[...named].toSorted((a, b) => latest(b) - latest(a)),
          ...(project.earlier ?? []),
        ]),
      ].filter((id): id is ID => id !== undefined && id !== project.id && id !== ID.global)
      const lone = yield* Effect.filter(candidates, (id) =>
        Effect.filter(
          [...rows, ...sessions].flatMap((entry) =>
            entry.projectID === id && entry.real !== undefined ? [entry.real] : [],
          ),
          (real) => placed(real).pipe(Effect.map((found) => found !== undefined && !ours(found))),
        ).pipe(Effect.map((elsewhere) => elsewhere.length === 0)),
      )
      const paths = [project.directory, project.canonical].map((folder) => ID.make(Hash.fast(`directory:${folder}`)))
      const carried = lone.find((id) => !paths.includes(id)) ?? lone[0]
      const moving = sessions.flatMap((session) =>
        session.found && session.real !== undefined
          ? [{ id: session.id, real: session.real, tree: session.found.real }]
          : [],
      )
      // The working trees this resolve announces: the canonical folder and the resolved one, each with its row, and every
      // other working tree of the repository that holds a session that moves, without a row. Each tree's event names the
      // sessions it moves, with their folder relative to the tree's real path.
      const trees = yield* Effect.forEach([...new Set([project.canonical, project.directory])], (directory) =>
        Effect.gen(function* () {
          const real = (yield* realOf(directory)) ?? directory
          return {
            directory,
            real: (yield* homeOf(real))?.real ?? real,
            row: true,
            strategy: directory !== project.canonical && project.vcs?.type === "git" ? "git" : undefined,
          }
        }),
      )
      for (const session of moving)
        if (!trees.some((tree) => same(tree.real, session.tree)))
          trees.push({
            directory: AbsolutePath.make(session.tree),
            real: session.tree,
            row: false,
            strategy: undefined,
          })
      // A missing directory row means this directory's resolution is a new durable fact. The row insert commits
      // atomically with the event, so a crash between checks retries on the next resolve instead of stranding the
      // announcement. The in-flight set keeps concurrent resolves from publishing the same fact twice.
      for (const tree of trees) {
        const key = project.id + "\u0000" + tree.directory
        if (announcing.has(key)) continue
        announcing.add(key)
        yield* Effect.gen(function* () {
          const fresh =
            tree.row &&
            !(yield* db
              .select({ directory: WorktreeTable.directory })
              .from(WorktreeTable)
              .where(and(eq(WorktreeTable.project_id, project.id), eq(WorktreeTable.directory, tree.directory)))
              .get()
              .pipe(Effect.orDie))
          const moved = moving
            .filter((session) => trees.find((candidate) => same(candidate.real, session.tree)) === tree)
            .map((session) => ({
              id: session.id,
              path: RelativePath.make(path.relative(tree.real, session.real).replaceAll("\\", "/")),
            }))
          if (!fresh && moved.length === 0) return
          yield* bus.publish(
            Worktree.Event.Resolved,
            { projectID: project.id, directory: tree.directory, previous: carried ?? ID.global, sessions: moved },
            fresh
              ? {
                  commit: () =>
                    db
                      .insert(WorktreeTable)
                      .values({ project_id: project.id, directory: tree.directory, strategy: tree.strategy })
                      .onConflictDoNothing()
                      .run()
                      .pipe(Effect.orDie, Effect.asVoid),
                }
              : undefined,
          )
        }).pipe(Effect.ensuring(Effect.sync(() => announcing.delete(key))))
      }
      return {
        ...project,
        previous: carried,
        earlier: earlier.filter((id) => id !== carried && id !== ID.global),
      }
    })

    const list = Effect.fn("Project.list")(function* () {
      const rows = yield* db
        .select()
        .from(ProjectTable)
        .orderBy(desc(ProjectTable.time_active), asc(ProjectTable.id))
        .all()
        .pipe(Effect.orDie)
      return rows.map(fromRow)
    })

    const update = Effect.fn("Project.update")(function* (input: UpdateInput) {
      const row = yield* db
        .update(ProjectTable)
        .set({
          worktree: input.canonical,
          name: input.name === undefined ? undefined : input.name || null,
          icon_url_override: input.icon?.override === undefined ? undefined : input.icon.override || null,
          icon_color: input.icon?.color === undefined ? undefined : input.icon.color || null,
          commands:
            input.commands?.start === undefined
              ? undefined
              : input.commands.start
                ? { start: input.commands.start }
                : null,
          time_updated: Date.now(),
        })
        .where(eq(ProjectTable.id, input.projectID))
        .returning()
        .get()
        .pipe(Effect.orDie)
      if (!row) return yield* new NotFoundError({ projectID: input.projectID })
      const project = fromRow(row)
      yield* bus.publish(ProjectSchema.Event.Updated, project)
      return project
    })

    const activated = new Map<ID, number>()
    const activate = Effect.fn("Project.activate")(function* (projectID: ID) {
      const now = Date.now()
      if (now - (activated.get(projectID) ?? 0) < ACTIVATE_INTERVAL) return
      activated.set(projectID, now)
      const row = yield* db
        .update(ProjectTable)
        // Activity is not a metadata edit, so keep time_updated out of the implicit bump.
        .set({ time_active: now, time_updated: sql`${ProjectTable.time_updated}` })
        .where(eq(ProjectTable.id, projectID))
        .returning()
        .get()
        .pipe(Effect.orDie)
      if (row) yield* bus.publish(ProjectSchema.Event.Updated, fromRow(row))
    })

    const cached = Effect.fnUntraced(function* (dir: string) {
      return yield* fs.readFileString(path.join(dir, "orbit")).pipe(
        Effect.map((value) => value.trim()),
        Effect.map((value) => (value ? ID.make(value) : undefined)),
        Effect.orElseSucceed(() => undefined),
        // The file is the folder's to write: Orbit never creates it. An ID is a commit hash or the hash of a name, and
        // anything else (`global`, a path) is dropped, because the ID is later joined into data-folder paths (class 5).
        Effect.flatMap((id) => {
          if (!id || /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id)) return Effect.succeed(id)
          return Effect.logWarning("ignored a project ID of an unknown shape in " + dir).pipe(Effect.as(undefined))
        }),
      )
    })

    const remoteID = (origin: string | undefined) => {
      const normalized = origin ? url(origin) : undefined
      return normalized ? ID.make(Hash.fast(`git-remote:${normalized}`)) : undefined
    }

    const remote = Effect.fnUntraced(function* (repo: Git.Repository) {
      return remoteID(yield* git.remote.get(repo))
    })

    function url(input: string) {
      const value = input.trim()
      if (!value) return undefined

      const parsed = URL.parse(value)
      if (parsed) {
        if (parsed.protocol === "file:") return undefined
        return parts(parsed.hostname, parsed.pathname)
      }
      const scp = value.match(/^([^@/:]+@)?([^/:]+):(.+)$/)
      if (scp) return parts(scp[2], scp[3])
      return undefined
    }

    function parts(host: string, name: string) {
      const pathname = name
        .replace(/^\/+/, "")
        .replace(/\.git\/?$/, "")
        .replace(/\/+$/, "")
      if (!host || !pathname) return undefined
      return `${host.toLowerCase()}/${pathname}`
    }

    const rootCommit = Effect.fnUntraced(function* (repo: Git.Repository) {
      const root = (yield* git.history.rootCommits(repo))[0]
      return root ? ID.make(root) : undefined
    })

    // A linked worktree shares the project, and the trust decision, of the main checkout it was added from. A `.git` file
    // can name any git directory, and that directory's `commondir` can name another repository's, which git then reports
    // as the main checkout of a folder that was never added to it. So the main checkout counts only when its repository
    // lists this folder as a worktree, which `git worktree add` does and a file in the folder cannot.
    const mainCheckout = Effect.fnUntraced(function* (repo: Git.Repository) {
      const items = yield* git.worktree.list(repo).pipe(Effect.orElseSucceed(() => []))
      const main = items.find((item) => item.kind === "main")
      const here = yield* fs.resolve(repo.worktree)
      const linked = yield* Effect.forEach(
        items.filter((item) => item.kind === "linked"),
        (item) => fs.resolve(item.directory),
      )
      return main && linked.some((directory) => path.relative(directory, here) === "") ? main.directory : repo.worktree
    })

    // One ID per repository across the trust decision: a folder that is not trusted and names no remote reuses the git
    // project that Orbit already holds for its main checkout, so what it did before and after trust stays together.
    const stored = Effect.fnUntraced(function* (canonical: AbsolutePath) {
      const rows = yield* db
        .select({ id: ProjectTable.id, vcs: ProjectTable.vcs })
        .from(ProjectTable)
        .where(eq(ProjectTable.worktree, canonical))
        .orderBy(asc(ProjectTable.time_created), asc(ProjectTable.id))
        .all()
        .pipe(Effect.orDie)
      // A row whose ID is the path hash of one of its own checkouts is what Orbit made before trust; a row that is not is
      // the git project that trust made, and it wins over the older path-hash row, so revoking trust again does not move
      // a checkout back to the empty project it had before. Which checkout was resolved first decides which path hash the
      // old row holds, so every directory listed under the row counts, not only this folder's.
      const git = rows.filter((row) => row.vcs === "git" && row.id !== ID.global)
      const listed = yield* Effect.forEach(git, (row) =>
        db
          .select({ directory: WorktreeTable.directory })
          .from(WorktreeTable)
          .where(eq(WorktreeTable.project_id, row.id))
          .all()
          .pipe(
            Effect.orDie,
            Effect.map((items) => [canonical, ...items.map((item) => item.directory)]),
          ),
      )
      const made = git.filter(
        (row, index) => !listed[index].some((directory) => Hash.fast(`directory:${directory}`) === row.id),
      )
      // `pretrust` is the oldest row Orbit made before trust: the sessions from before trust sit under it, whichever row wins.
      const pretrust = git.find((row) => !made.includes(row))
      return { preferred: (made[0] ?? git[0])?.id, pretrust: pretrust?.id }
    })

    // The ID Orbit names a git folder by while it is not trusted, from its files and Orbit's own rows: the remote its config
    // names, else the row Orbit holds for its canonical path (`preferred`), else its path. The trusted branch reads the
    // same parts to find the IDs whose sessions follow the folder, with `pretrust`, the row from before trust at that path.
    const untrusted = Effect.fnUntraced(function* (layout: GitLayout.Layout) {
      const rows = yield* stored(layout.canonical)
      const remote = remoteID(yield* GitLayout.remote(fs, layout))
      const own = ID.make(Hash.fast(`directory:${layout.worktree}`))
      return { id: remote ?? rows.preferred ?? own, remote, own, pretrust: rows.pretrust }
    })

    const known = Effect.fnUntraced(function* (id: ID) {
      const row = yield* db
        .select({ id: ProjectTable.id })
        .from(ProjectTable)
        .where(eq(ProjectTable.id, id))
        .get()
        .pipe(Effect.orDie)
      return row !== undefined
    })

    // Mercurial identity uses the cached ID or the first root changeset; remote-derived
    // identity (the git `remote()` path) is a follow-up.
    const hgRoot = Effect.fnUntraced(function* (worktree: AbsolutePath) {
      // Mercurial loads the `[extensions]` (Python) and `[hooks]` of the folder's own `.hg/hgrc` into any command it runs
      // there, and this runs before anyone has been asked about the folder (class 1). It is the same folder that the
      // trust decision is asked for, and no `hg` is started in one that is not trusted: the project is then identified
      // without a first changeset, as it is when `hg` is not installed.
      const result = yield* proc
        .run(
          ChildProcess.make("hg", ["log", "-r", "roots(all())", "-T", "{node}\n"], {
            cwd: worktree,
            env: { HGPLAIN: "1" },
            extendEnv: true,
            stdin: "ignore",
          }),
        )
        .pipe(Effect.orElseSucceed(() => undefined))
      if (!result || result.exitCode !== 0) return undefined
      const node = result.stdout
        .toString("utf8")
        .split("\n")
        .map((item) => item.trim())
        .filter(Boolean)
        .toSorted()[0]
      return node ? ID.make(node) : undefined
    })

    const hgDiscover = Effect.fnUntraced(function* (dotHg: AbsolutePath) {
      const worktree = AbsolutePath.make(path.dirname(dotHg))
      const store = AbsolutePath.make(dotHg)
      const trusted = (yield* trust.status(worktree)).trusted
      // A folder that is not trusted does not choose its own ID by shipping `.hg/orbit` (class 5, class 3).
      const cachedID = trusted ? yield* cached(store) : undefined
      const id = cachedID ?? (trusted ? yield* hgRoot(worktree) : undefined)
      // The ID the folder had while it was untrusted, so the sessions made then follow it into the trusted project.
      const earlier = ID.make(Hash.fast(`directory:${worktree}`))
      const resolved = id ?? earlier
      return {
        previous: trusted && earlier !== resolved && (yield* known(earlier)) ? earlier : cachedID,
        // A folder with no changeset to name it by (untrusted, or hg missing or failing) is its own project, as a folder
        // without version control is, before and after the grant, and not `ID.global`: saved "always allow" answers are
        // keyed by project ID, so every such folder that shared `global` would share them.
        id: resolved,
        directory: worktree,
        vcs: { type: "hg" as const, store },
      }
    })

    // The working tree that holds `directory`, a real path, by the rule `resolve` names a folder's repository by
    // (`marker`): the real path of the folder around its `.git` or `.hg`, and for a git layout the common directory that a
    // main checkout shares with its linked worktrees. A folder with no tree, or one the disk will not search, has none.
    const home = (directory: string): Effect.Effect<Home | undefined> =>
      Effect.gen(function* () {
        const found = yield* marker(fs, directory)
        if (!found) return undefined
        const holder = found.type === "git" ? found.holder : path.dirname(found.native)
        const layout = found.type === "git" ? found.layout : undefined
        return { real: layout?.worktree ?? (yield* fs.resolve(holder)), common: layout?.commonDirectory }
      })

    const resolve = Effect.fn("Project.resolve")(function* (input: AbsolutePath) {
      const directory = AbsolutePath.make(yield* fs.resolve(input))
      const found = yield* marker(fs, directory)
      const holder = found?.type === "git" ? found.holder : undefined
      const layout = found?.type === "git" ? found.layout : undefined
      // Git applies the config of the folder it runs in, and a clone chooses that file: it can name a program for git to
      // run, and a project is resolved when a client opens the folder, before anyone is asked about it (class 1). So git
      // starts only for a folder that is trusted. The decision is the main checkout's for a linked worktree, as
      // `ProjectTrust` takes it, and the layout says which that is without asking git. Any other folder is read from its
      // files, and is its own project when they name no remote, as an untrusted Mercurial folder is. Git follows what the
      // folder's `.git` names, so once the folder is trusted Orbit reads where that `.git` leads from the files, then asks
      // git which repository it uses, and uses git no further unless that repository's folders are trusted too
      // (`GitAccess`).
      const decision = layout?.canonical ?? holder
      const access: GitAccess.Answer =
        holder && decision
          ? yield* GitAccess.check(
              { fs, trust },
              {
                decision,
                folders: [holder, decision],
                directory: holder,
                top: holder,
                // Git starts in the real path, but the Location was opened as `input`: a relative pointer is refused
                // when `input` is on another drive than its real path, as the Location's own doors refuse it (class 3).
                spelled: input,
                used: git.repo.used(holder, holder),
              },
            )
          : {}
      if (holder && access.refused) yield* GitAccess.log(holder, access.refused)
      const repo = access.repository
      // A trusted folder that git gives no answer for (git on no PATH, a config or an owner that git refuses), or whose
      // repository is in a folder that is not trusted, is read from its files as well, as it was before the grant, so that
      // its project, its folders and the decision that covers them stay what they were (class 3).
      if (layout && !repo) {
        return yield* persist({
          id: (yield* untrusted(layout)).id,
          directory: layout.worktree,
          canonical: layout.canonical,
          vcs: { type: "git" as const, store: layout.commonDirectory },
        })
      }
      if (repo) {
        const canonical = repo.gitDirectory === repo.commonDirectory ? repo.worktree : yield* mainCheckout(repo)
        // `.git/orbit` lives in the common directory that a main checkout shares with its linked worktrees, so it is read by
        // the decision that covers them all, the canonical folder's, as `ProjectTrust` takes it: a linked worktree is never
        // granted itself, and asking about it would give it another ID than its main checkout's.
        const cachedID = (yield* trust.status(canonical)).trusted ? yield* cached(repo.commonDirectory) : undefined
        const id = (yield* remote(repo)) ?? cachedID ?? (yield* rootCommit(repo))
        // The name the untrusted branch above gives this folder now, from the same function, so the two never disagree on it.
        const before = layout ? yield* untrusted(layout) : undefined
        // A repository that git cannot name, with no remote and no commit yet, keeps the name it has while untrusted and is
        // never put in `global`, the project that every such folder would share with its sessions and memory.
        const named = id ?? before?.id ?? ID.global
        // The folder's sessions follow it from that name and from the row from before trust whenever git names it otherwise,
        // and `persist` adds every other ID with a stored row in a working tree of this repository (a first commit, an old
        // remote), so a remote added, added back or replaced moves them too. Each move takes only the sessions of this
        // folder's own repository, so another clone that shares a remote's ID keeps its own, beside this folder or inside
        // it. A shipped `.git/orbit` names the ID but does not drop the sessions made before trust.
        // `previous` also takes the folder's memory notes along (`Location.previousProjectID`); `persist` chooses it from these
        // names and the folder's stored rows, and takes one only while no other repository uses it.
        const [moved, ...also] = yield* Effect.filter(
          [...new Set([before?.remote ?? before?.pretrust ?? before?.own, before?.pretrust, before?.id])].filter(
            (candidate): candidate is ID => candidate !== undefined && candidate !== named,
          ),
          known,
        )
        return yield* persist({
          previous: moved ?? cachedID,
          earlier: also,
          id: named,
          directory: repo.worktree,
          canonical,
          vcs: { type: "git" as const, store: repo.commonDirectory },
        })
      }

      const hg = found?.type === "hg" ? yield* hgDiscover(found.native) : undefined
      if (hg) {
        return yield* persist({
          ...hg,
          canonical: hg.directory,
        })
      }

      return yield* persist({
        id: ID.make(Hash.fast(`directory:${directory}`)),
        directory,
        canonical: directory,
        vcs: undefined,
      })
    })

    return Service.of({ list, update, activate, resolve })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer: layer,
  deps: [Bus.node, Database.node, FSUtil.node, Git.node, AppProcess.node, WorkspaceTrust.node],
})
