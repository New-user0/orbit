import { describe, expect } from "bun:test"
import { realpathSync } from "fs"
import fs from "fs/promises"
import path from "path"
import { Effect } from "effect"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Bus } from "@orbit/core/bus"
import { Database } from "@orbit/core/database/database"
import { Project } from "@orbit/core/project"
import { SessionProjector } from "@orbit/core/session/projector"
import { SessionTable } from "@orbit/core/session/sql"
import { SessionID } from "@orbit/schema/session-id"
import { eq } from "drizzle-orm"
import { AbsolutePath } from "@orbit/core/schema"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Global } from "@orbit/util/global"
import { Hash } from "@orbit/util/hash"
import { git, repository } from "./fixture/git"
import { tempGlobalLayer } from "./fixture/global"
import { removeTree } from "./fixture/remove-tree"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

// The sessions made while a folder was untrusted follow it into the trusted project, whichever way the trusted ID is
// chosen: a first commit (see project-trust-id.test.ts), or an ID that the folder ships in `.hg/orbit` or `.git/orbit`.
// A folder that Mercurial or git cannot name keeps its ID across the grant (project-git-trust.test.ts).

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Project.node, Database.node, Bus.node, WorkspaceTrust.node, SessionProjector.node]), [
    WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: false })),
    Global.node.replace(tempGlobalLayer),
  ]),
)
const abs = AbsolutePath.make
const SLOW = 90_000

describe("sessions made before trust, by the way the trusted ID is chosen", () => {
  ;(
    [
      [
        "a Mercurial folder that ships .hg/orbit",
        async (root: string) => {
          await fs.mkdir(path.join(root, ".hg"), { recursive: true })
          await Bun.write(path.join(root, ".hg", "orbit"), "d".repeat(40) + "\n")
        },
      ],
      [
        "a git folder that ships .git/orbit",
        async (root: string) => {
          await Bun.write(path.join(root, ".git", "orbit"), "c".repeat(40) + "\n")
        },
      ],
    ] as const
  ).forEach(([name, plant]) =>
    it.live(
      `moves them for ${name}`,
      () =>
        Effect.gen(function* () {
          const root = path.join((yield* tmpdirScoped()).path, "clone")
          if (name.startsWith("a git")) yield* repository(root)
          else yield* Effect.promise(() => fs.mkdir(root, { recursive: true }))
          yield* Effect.promise(() => plant(root))
          const project = yield* Project.Service
          const trust = yield* WorkspaceTrust.Service
          const database = yield* Database.Service

          const before = yield* project.resolve(abs(root))
          const id = SessionID.make("ses_before_trust_previous")
          yield* database.db
            .insert(SessionTable)
            .values({ id, project_id: before.id, directory: abs(realpathSync.native(root)), slug: "before", version: "test" })
            .run()
          yield* trust.grant(root, { persist: false, via: "test" })
          const after = yield* project.resolve(abs(root))
          const row = yield* database.db.select().from(SessionTable).where(eq(SessionTable.id, id)).get()

          expect(after.id).not.toBe(before.id)
          expect(after.previous).toBe(before.id)
          expect(row?.project_id).toBe(after.id)
        }),
      SLOW,
    ),
  )
})

// Class 3 and 5 (register FU-M4-066), and class 15 (re-plan round 3 of foundations-14 part 1): a git folder that is not
// trusted and names no remote reuses the project row Orbit already holds for its path (`preferred`), which trust made for
// a repository that has since lost its remote or been replaced at that path. A trusted resolve moves the folder's sessions
// from that name, the one the untrusted resolve gives it now, whenever git names the folder otherwise, and from the
// path-hash row from before trust. The rule looks at the names, not at how the folder got there, so the rows run each
// case both ways: granted again after a revoke, and a folder that stays trusted while its remote goes or its repository
// is replaced. A path-hash row from before trust is there in the default flow (the trust prompt resolves a folder before
// its first grant), and the "after a resolve before the first grant" rows hold one. Controls: a path-hash row moves at the
// grant; a remote that changed names the folder while untrusted and once trusted, so the old remote's row keeps its
// sessions; a folder whose names did not change moves nothing (the oracle); another clone of the same remote keeps its
// sessions when one clone loses the remote, because each move takes only the sessions inside the resolved folder.
// Mutations: leaving `preferred` out of `untrusted` fails the eight "remote was removed" and "another repository" rows and
// the two-clone row; putting the row from before trust ahead of `untrusted`'s ID fails the four "after a resolve before
// the first grant" rows; putting `preferred` ahead of the remote the files name fails both "the remote was changed" rows;
// naming the untrusted folder by its path hash instead of `untrusted` fails the four "granted again" rows of a reused row.
describe("sessions under a reused stored row follow the grant", () => {
  // Resolves `root` once while it is trusted, so Orbit holds a git project row for its path, and takes the grant back.
  const trustedOnce = (root: string) =>
    Effect.gen(function* () {
      const project = yield* Project.Service
      const trust = yield* WorkspaceTrust.Service
      yield* trust.grant(root, { persist: false, via: "test" })
      const resolved = yield* project.resolve(abs(root))
      yield* trust.revoke(root)
      expect((yield* trust.status(root)).trusted).toBe(false)
      return resolved.id
    })

  // Resolves `root` while it is untrusted and has no remote, as the trust prompt does before the first grant, so Orbit
  // holds a path-hash row from before trust for its path.
  const resolvedBeforeTrust = (root: string) =>
    Effect.gen(function* () {
      const project = yield* Project.Service
      const resolved = yield* project.resolve(abs(root))
      expect(resolved.id).toBe(Project.ID.make(Hash.fast(`directory:${abs(realpathSync.native(root))}`)))
    })

  // Replaces the repository at `root` by another one, with another first commit.
  const recloned = (root: string) =>
    Effect.promise(async () => {
      await removeTree(path.join(root, ".git"))
      await git(root, "init", "-b", "main")
      await git(root, "config", "commit.gpgsign", "false")
      await git(root, "config", "user.email", "test@orbit.test")
      await git(root, "config", "user.name", "Test")
      await git(root, "commit", "--allow-empty", "-m", "another repository")
    })

  type Services = Project.Service | Database.Service | WorkspaceTrust.Service

  const granted = (root: string) =>
    Effect.gen(function* () {
      const trust = yield* WorkspaceTrust.Service
      yield* trust.grant(root, { persist: false, via: "test" })
    })

  const removeRemote = (root: string) => Effect.promise(() => git(root, "remote", "remove", "origin"))

  // Each row makes the folder, says what the first resolve names it by (the row trust made, which `make` returns, its
  // path hash, another ID than that row, or whatever trust gives it) and what happens before the second resolve. A row
  // that makes a second clone returns the project its session must keep.
  const rows: ReadonlyArray<{
    name: string
    make: (
      root: string,
      sibling: string,
    ) => Effect.Effect<{ stored?: Project.ID; bystander?: Project.ID }, unknown, Services>
    before: "stored" | "path" | "not stored" | "trusted"
    change: (root: string) => Effect.Effect<void, unknown, Services>
    moves: boolean
  }> = [
    {
      name: "granted again: the remote was removed",
      make: (root) =>
        Effect.gen(function* () {
          yield* repository(root, "https://example.test/owner/gone.git")
          const stored = yield* trustedOnce(root)
          yield* removeRemote(root)
          return { stored }
        }),
      before: "stored",
      change: granted,
      moves: true,
    },
    {
      name: "granted again: the remote was removed, after a resolve before the first grant",
      make: (root) =>
        Effect.gen(function* () {
          yield* repository(root)
          yield* resolvedBeforeTrust(root)
          yield* Effect.promise(() => git(root, "remote", "add", "origin", "https://example.test/owner/gone.git"))
          const stored = yield* trustedOnce(root)
          yield* removeRemote(root)
          return { stored }
        }),
      before: "stored",
      change: granted,
      moves: true,
    },
    {
      name: "granted again: another repository was cloned at the same path",
      make: (root) =>
        Effect.gen(function* () {
          yield* repository(root)
          const stored = yield* trustedOnce(root)
          yield* recloned(root)
          return { stored }
        }),
      before: "stored",
      change: granted,
      moves: true,
    },
    {
      name: "granted again: another repository was cloned at the same path, after a resolve before the first grant",
      make: (root) =>
        Effect.gen(function* () {
          yield* repository(root)
          yield* resolvedBeforeTrust(root)
          const stored = yield* trustedOnce(root)
          yield* recloned(root)
          return { stored }
        }),
      before: "stored",
      change: granted,
      moves: true,
    },
    {
      name: "granted: a path-hash row from before trust (control)",
      make: (root) => repository(root).pipe(Effect.as({})),
      before: "path",
      change: granted,
      moves: true,
    },
    {
      name: "granted again: the remote was changed, so the old remote's row keeps its sessions (control)",
      make: (root) =>
        Effect.gen(function* () {
          yield* repository(root, "https://example.test/owner/old.git")
          const stored = yield* trustedOnce(root)
          yield* Effect.promise(() => git(root, "remote", "set-url", "origin", "https://example.test/owner/new.git"))
          return { stored }
        }),
      before: "not stored",
      change: granted,
      moves: false,
    },
    {
      name: "stays trusted: the remote was removed",
      make: (root) =>
        Effect.gen(function* () {
          yield* repository(root, "https://example.test/owner/gone.git")
          yield* granted(root)
          return {}
        }),
      before: "trusted",
      change: removeRemote,
      moves: true,
    },
    {
      name: "stays trusted: the remote was removed, after a resolve before the first grant",
      make: (root) =>
        Effect.gen(function* () {
          yield* repository(root)
          yield* resolvedBeforeTrust(root)
          yield* Effect.promise(() => git(root, "remote", "add", "origin", "https://example.test/owner/gone.git"))
          yield* granted(root)
          return {}
        }),
      before: "trusted",
      change: removeRemote,
      moves: true,
    },
    {
      name: "stays trusted: another repository was cloned at the same path",
      make: (root) =>
        Effect.gen(function* () {
          yield* repository(root)
          yield* granted(root)
          return {}
        }),
      before: "trusted",
      change: recloned,
      moves: true,
    },
    {
      name: "stays trusted: another repository was cloned at the same path, after a resolve before the first grant",
      make: (root) =>
        Effect.gen(function* () {
          yield* repository(root)
          yield* resolvedBeforeTrust(root)
          yield* granted(root)
          return {}
        }),
      before: "trusted",
      change: recloned,
      moves: true,
    },
    {
      name: "stays trusted: one of two clones of one remote loses it, and the other clone keeps its sessions",
      make: (root, sibling) =>
        Effect.gen(function* () {
          const project = yield* Project.Service
          const database = yield* Database.Service
          yield* repository(root, "https://example.test/owner/shared.git")
          yield* repository(sibling, "https://example.test/owner/shared.git")
          yield* granted(root)
          yield* granted(sibling)
          const shared = (yield* project.resolve(abs(root))).id
          expect((yield* project.resolve(abs(sibling))).id).toBe(shared)
          yield* database.db
            .insert(SessionTable)
            .values({
              id: SessionID.make("ses_sibling_clone"),
              project_id: shared,
              directory: abs(realpathSync.native(sibling)),
              slug: "sibling",
              version: "test",
            })
            .run()
          return { bystander: shared }
        }),
      before: "trusted",
      change: removeRemote,
      moves: true,
    },
    {
      name: "stays trusted: the remote was changed, so the old remote's row keeps its sessions (control)",
      make: (root) =>
        Effect.gen(function* () {
          yield* repository(root, "https://example.test/owner/old.git")
          yield* granted(root)
          return {}
        }),
      before: "trusted",
      change: (root) =>
        Effect.promise(() => git(root, "remote", "set-url", "origin", "https://example.test/owner/new.git")),
      moves: false,
    },
    {
      name: "stays trusted: nothing changed (oracle)",
      make: (root) =>
        Effect.gen(function* () {
          yield* repository(root, "https://example.test/owner/same.git")
          yield* granted(root)
          return {}
        }),
      before: "trusted",
      change: () => Effect.void,
      moves: false,
    },
  ]

  for (const row of rows)
    it.live(
      `${row.name}: the sessions under the earlier name ${row.moves ? "move to the new ID" : "stay"}`,
      () =>
        Effect.gen(function* () {
          const root = (yield* tmpdirScoped()).path
          const folder = path.join(root, "clone")
          const made = yield* row.make(folder, path.join(root, "sibling"))
          const project = yield* Project.Service
          const database = yield* Database.Service
          const directory = abs(realpathSync.native(folder))

          const before = yield* project.resolve(abs(folder))
          if (row.before === "stored") expect<Project.ID | undefined>(before.id).toBe(made.stored)
          if (row.before === "not stored") expect<Project.ID | undefined>(before.id).not.toBe(made.stored)
          if (row.before === "path") expect(before.id).toBe(Project.ID.make(Hash.fast(`directory:${directory}`)))
          const id = SessionID.make("ses_before_change")
          yield* database.db
            .insert(SessionTable)
            .values({ id, project_id: before.id, directory, slug: "before", version: "test" })
            .run()
          yield* row.change(folder)
          const after = yield* project.resolve(abs(folder))
          const session = yield* database.db.select().from(SessionTable).where(eq(SessionTable.id, id)).get()
          const bystander = yield* database.db
            .select()
            .from(SessionTable)
            .where(eq(SessionTable.id, SessionID.make("ses_sibling_clone")))
            .get()

          if (row.moves) expect(after.id).not.toBe(before.id)
          if (row.moves) expect([after.previous, ...(after.earlier ?? [])]).toContain(before.id)
          if (!row.moves) expect(after.previous).toBeUndefined()
          // `previous` takes the folder's memory notes along as well, so it is the earlier name only when that name was the
          // folder's own path; a stored row trust made can be the project of another clone, and only sessions leave it.
          if (row.before === "path") expect(after.previous).toBe(before.id)
          if (row.before !== "path") expect(after.previous).not.toBe(before.id)
          expect(session?.project_id).toBe(row.moves ? after.id : before.id)
          expect(bystander?.project_id).toBe(made.bystander)
        }),
      SLOW,
    )

  // An untrusted folder is named by the remote URL its `.git/config` holds, as written; trusted git applies
  // `url.<base>.insteadOf` and names it by the rewritten URL. The sessions made under the written remote's ID follow the
  // folder to the ID git gives it, with no row from before trust to lead there. Mutation: dropping the remote that the
  // files name from the earlier ID (taking the row from before trust or the path hash) fails this row.
  it.live(
    "a remote that git rewrites: the sessions made under the remote the files name move to the ID git gives",
    () =>
      Effect.gen(function* () {
        const root = path.join((yield* tmpdirScoped()).path, "clone")
        yield* repository(root, "https://alias.test/owner/rewritten.git")
        yield* Effect.promise(() => git(root, "config", "url.https://example.test/.insteadOf", "https://alias.test/"))
        const project = yield* Project.Service
        const trust = yield* WorkspaceTrust.Service
        const database = yield* Database.Service
        const directory = abs(realpathSync.native(root))

        const before = yield* project.resolve(abs(root))
        expect(before.id).not.toBe(Project.ID.make(Hash.fast(`directory:${directory}`)))
        const id = SessionID.make("ses_before_trust_rewritten")
        yield* database.db
          .insert(SessionTable)
          .values({ id, project_id: before.id, directory, slug: "before", version: "test" })
          .run()
        yield* trust.grant(root, { persist: false, via: "test" })
        const after = yield* project.resolve(abs(root))
        const session = yield* database.db.select().from(SessionTable).where(eq(SessionTable.id, id)).get()

        expect(after.id).not.toBe(before.id)
        expect(after.previous).toBe(before.id)
        expect(session?.project_id).toBe(after.id)
      }),
    SLOW,
  )

  // A path-hash row from before trust does not name an untrusted folder once trust has made a row at its path: the row
  // trust made wins (`stored`). A repository with no remote and no commit, which git cannot name, keeps that name across
  // the grant, and the sessions made under it stay with it. Mutation: taking the row from before trust as the ID the
  // folder had while untrusted names the trusted folder by the path hash and leaves the session behind.
  it.live(
    "a row from before trust is there: a folder git cannot name keeps the row trust made across the grant",
    () =>
      Effect.gen(function* () {
        const root = path.join((yield* tmpdirScoped()).path, "clone")
        yield* Effect.promise(async () => {
          await fs.mkdir(root, { recursive: true })
          await git(root, "init", "-b", "main")
        })
        const project = yield* Project.Service
        const trust = yield* WorkspaceTrust.Service
        const database = yield* Database.Service
        const directory = abs(realpathSync.native(root))

        yield* resolvedBeforeTrust(root)
        yield* Effect.promise(() => git(root, "remote", "add", "origin", "https://example.test/owner/empty.git"))
        const made = yield* trustedOnce(root)
        yield* Effect.promise(() => git(root, "remote", "remove", "origin"))
        const before = yield* project.resolve(abs(root))
        expect(before.id).toBe(made)
        const id = SessionID.make("ses_before_trust_kept")
        yield* database.db
          .insert(SessionTable)
          .values({ id, project_id: before.id, directory, slug: "before", version: "test" })
          .run()
        yield* trust.grant(root, { persist: false, via: "test" })
        const after = yield* project.resolve(abs(root))
        const session = yield* database.db.select().from(SessionTable).where(eq(SessionTable.id, id)).get()

        expect(after.id).toBe(before.id)
        expect(session?.project_id).toBe(after.id)
      }),
    SLOW,
  )
})

// Class 3 (fix round 2 of foundations-14 part 1): a git folder can hold sessions under two earlier rows at once, the row
// its files or Orbit's stored row name it by while untrusted and the path-hash row from before trust, and after the grant
// the sessions under both follow it, in the folder that is resolved and in its main checkout. A linked worktree opened
// before the first grant keeps its sessions under the row from before trust while its main checkout moved on to a row
// trust made; a remote that git rewrites names the folder by the written URL while untrusted, which leaves the sessions
// made before the remote came under the path hash. Mutation: publishing the sessions' move from the first earlier row
// only (dropping `earlier` from the resolve or the events it publishes) fails every row.
describe("sessions under every earlier row follow the grant", () => {
  // Resolves `folder` and makes a session there under the ID it gets, as opening it does.
  const opened = (folder: string, name: string) =>
    Effect.gen(function* () {
      const project = yield* Project.Service
      const database = yield* Database.Service
      const resolved = yield* project.resolve(abs(folder))
      yield* database.db
        .insert(SessionTable)
        .values({
          id: SessionID.make(`ses_${name}`),
          project_id: resolved.id,
          directory: abs(realpathSync.native(folder)),
          slug: name,
          version: "test",
        })
        .run()
    })

  const rewritten = (main: string) =>
    Effect.promise(async () => {
      await git(main, "remote", "add", "origin", "https://alias.test/owner/rewritten.git")
      await git(main, "config", "url.https://example.test/.insteadOf", "https://alias.test/")
    })

  // Each row makes the folders and their sessions, grants the main checkout and returns the folder resolved after it.
  const rows = [
    {
      name: "a linked worktree opened before the first grant, after a remote came and went",
      make: (main: string, linked: string) =>
        Effect.gen(function* () {
          const trust = yield* WorkspaceTrust.Service
          yield* repository(main)
          yield* Effect.promise(() => git(main, "worktree", "add", "--detach", linked))
          yield* opened(linked, "pretrust_linked")
          yield* Effect.promise(() => git(main, "remote", "add", "origin", "https://example.test/owner/came.git"))
          yield* trust.grant(main, { persist: false, via: "test" })
          yield* opened(main, "remote_main")
          yield* Effect.promise(() => git(main, "remote", "remove", "origin"))
          return linked
        }),
    },
    {
      name: "a linked worktree opened before a remote that git rewrites",
      make: (main: string, linked: string) =>
        Effect.gen(function* () {
          const trust = yield* WorkspaceTrust.Service
          yield* repository(main)
          yield* Effect.promise(() => git(main, "worktree", "add", "--detach", linked))
          yield* opened(linked, "pretrust_linked")
          yield* rewritten(main)
          yield* opened(main, "written_main")
          yield* trust.grant(main, { persist: false, via: "test" })
          return linked
        }),
    },
    {
      name: "a main checkout opened before a remote that git rewrites",
      make: (main: string) =>
        Effect.gen(function* () {
          const trust = yield* WorkspaceTrust.Service
          yield* repository(main)
          yield* opened(main, "pretrust_main")
          yield* rewritten(main)
          yield* opened(main, "written_main")
          yield* trust.grant(main, { persist: false, via: "test" })
          return main
        }),
    },
  ]

  for (const row of rows)
    it.live(
      `${row.name}: the sessions under both earlier rows move to the trusted ID`,
      () =>
        Effect.gen(function* () {
          const root = (yield* tmpdirScoped()).path
          const target = yield* row.make(path.join(root, "main"), path.join(root, "linked"))
          const project = yield* Project.Service
          const database = yield* Database.Service
          const before = yield* database.db.select().from(SessionTable).all()

          const after = yield* project.resolve(abs(target))
          yield* project.resolve(abs(path.join(root, "main")))
          const sessions = yield* database.db.select().from(SessionTable).all()

          expect(new Set(before.map((session) => session.project_id)).size).toBe(2)
          expect(before.map((session) => session.project_id)).not.toContain(after.id)
          expect(sessions.map((session) => [session.id, session.project_id])).toEqual(
            before.map((session) => [session.id, after.id]),
          )
        }),
      SLOW,
    )
})

// Class 3 (test gate of foundations-14 part 1): a folder's path hash is among the names it had before only while no row
// from before trust names its canonical path. A trusted folder without version control is the project of its path hash;
// once `git init` gives it a first commit, git names it otherwise, that path's project is `previous` and its sessions
// follow. A folder that becomes a linked worktree of a checkout opened before trust is named by
// that checkout's row from before trust, which leads `previous`; the project its path had as a plain folder is not an
// earlier name, and its sessions come along only as a project without version control inside the folder (`adopted`).
// Mutations: leaving the path hash out of the `previous` candidates fails the first row; taking the path hash ahead of the
// row from before trust fails the second.
describe("a folder's own path project, before git named it", () => {
  it.live(
    "stays trusted: a folder without version control gets a first commit, and its path's project leads previous",
    () =>
      Effect.gen(function* () {
        const root = path.join((yield* tmpdirScoped()).path, "plain")
        yield* Effect.promise(() => fs.mkdir(root, { recursive: true }))
        const project = yield* Project.Service
        const trust = yield* WorkspaceTrust.Service
        const database = yield* Database.Service
        const directory = abs(realpathSync.native(root))
        yield* trust.grant(root, { persist: false, via: "test" })

        const before = yield* project.resolve(abs(root))
        expect(before.id).toBe(Project.ID.make(Hash.fast(`directory:${directory}`)))
        const id = SessionID.make("ses_plain_folder")
        yield* database.db
          .insert(SessionTable)
          .values({ id, project_id: before.id, directory, slug: "plain", version: "test" })
          .run()
        yield* repository(root)
        const after = yield* project.resolve(abs(root))
        const session = yield* database.db.select().from(SessionTable).where(eq(SessionTable.id, id)).get()

        expect(after.id).not.toBe(before.id)
        expect(after.previous).toBe(before.id)
        expect(session?.project_id).toBe(after.id)
      }),
    SLOW,
  )

  it.live(
    "granted: a plain folder that became a linked worktree takes previous from the main checkout's row from before trust, not its path's project",
    () =>
      Effect.gen(function* () {
        const root = (yield* tmpdirScoped()).path
        const main = path.join(root, "main")
        const linked = path.join(root, "linked")
        yield* Effect.promise(() => fs.mkdir(linked, { recursive: true }))
        yield* repository(main)
        const project = yield* Project.Service
        const trust = yield* WorkspaceTrust.Service
        const database = yield* Database.Service
        const directory = abs(realpathSync.native(linked))

        const plain = yield* project.resolve(abs(linked))
        expect(plain.id).toBe(Project.ID.make(Hash.fast(`directory:${directory}`)))
        const pretrust = yield* project.resolve(abs(main))
        expect(pretrust.id).toBe(Project.ID.make(Hash.fast(`directory:${abs(realpathSync.native(main))}`)))
        const id = SessionID.make("ses_plain_linked")
        yield* database.db
          .insert(SessionTable)
          .values({ id, project_id: plain.id, directory, slug: "plain", version: "test" })
          .run()
        yield* Effect.promise(() => git(main, "worktree", "add", "--detach", linked))
        yield* trust.grant(main, { persist: false, via: "test" })
        const after = yield* project.resolve(abs(linked))
        const session = yield* database.db.select().from(SessionTable).where(eq(SessionTable.id, id)).get()

        expect(after.id).not.toBe(pretrust.id)
        expect(after.previous).toBe(pretrust.id)
        expect(after.earlier ?? []).not.toContain(plain.id)
        expect(session?.project_id).toBe(after.id)
      }),
    SLOW,
  )
})
