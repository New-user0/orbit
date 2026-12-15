import { describe, expect } from "bun:test"
import { existsSync, realpathSync } from "fs"
import fs from "fs/promises"
import path from "path"
import { Effect, Logger, Scope } from "effect"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Bus } from "@orbit/core/bus"
import { Database } from "@orbit/core/database/database"
import { Project } from "@orbit/core/project"
import { SessionProjector } from "@orbit/core/session/projector"
import { SessionTable } from "@orbit/core/session/sql"
import { EventTable } from "@orbit/core/event/sql"
import { ProjectTable } from "@orbit/core/project/sql"
import { WorktreeTable } from "@orbit/core/worktree/sql"
import { SessionID } from "@orbit/schema/session-id"
import { WorkspaceID } from "@orbit/schema/workspace-id"
import { eq } from "drizzle-orm"
import { AbsolutePath } from "@orbit/core/schema"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Global } from "@orbit/util/global"
import { Hash } from "@orbit/util/hash"
import { git, repository } from "./fixture/git"
import { tempGlobalLayer } from "./fixture/global"
import { removeTree } from "./fixture/remove-tree"
import { shortName } from "./fixture/short-name"
import { recordedFileSystem, sharesTouched } from "./fixture/recorded-fs"
import { FSUtil } from "@orbit/util/fs-util"
import { runProgram } from "./fixture/run-program"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

// The sessions made while a folder was untrusted follow it into the trusted project, whichever way the trusted ID is
// chosen: a first commit (see project-trust-id.test.ts), or an ID that the folder ships in `.hg/orbit` or `.git/orbit`.
// A folder that Mercurial or git cannot name keeps its ID across the grant (project-git-trust.test.ts).

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Project.node, Database.node, Bus.node, WorkspaceTrust.node, SessionProjector.node]),
    [WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: false })), Global.node.replace(tempGlobalLayer)],
  ),
)
const abs = AbsolutePath.make
const SLOW = CORE_STALL_LIMIT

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
            .values({
              id,
              project_id: before.id,
              directory: abs(realpathSync.native(root)),
              slug: "before",
              version: "test",
            })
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
      // The untrusted resolve already names the folder by the new remote, so the grant changes no ID (control).
      name: "granted again: the remote was changed while untrusted, so the grant moves nothing (control)",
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
      // §2a: a remote replaced is a change of the folder's ID like any other, so the sessions of this repository under the
      // old remote's ID move. That ID can be the project of other clones of the old remote, so its notes stay.
      name: "stays trusted: the remote was replaced",
      make: (root) =>
        Effect.gen(function* () {
          yield* repository(root, "https://example.test/owner/old.git")
          yield* granted(root)
          return {}
        }),
      before: "trusted",
      change: (root) =>
        Effect.promise(() => git(root, "remote", "set-url", "origin", "https://example.test/owner/new.git")),
      moves: true,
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
          // `previous` takes the folder's memory notes along as well (§2a step 5): it is the name the folder had, a path, a
          // first commit, an old remote or a row trust made, unless another clone still uses it, whose notes stay. A folder
          // that kept its name has the row it had before its last change, if any, as `previous`.
          if (row.moves) expect(after.previous).toBe(made.bystander ? undefined : before.id)
          if (!row.moves) expect(after.previous).toBe(made.stored)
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

  // §2a step 5 (side fix after review round 10): memory notes come along only from a name that no other repository uses.
  // Another clone of the same written remote, still untrusted, is named by that remote too, so the grant of one clone
  // moves its own session and leaves the notes under the written remote for the other. Control: the row above, with one
  // clone, carries them. Mutation: carrying the notes from `resolve`'s `previous` without asking whether another
  // repository uses it fails this row.
  it.live(
    "a remote that git rewrites, with another clone of it: the session moves and the notes stay for the other clone",
    () =>
      Effect.gen(function* () {
        const root = (yield* tmpdirScoped()).path
        const folder = path.join(root, "clone")
        const other = path.join(root, "other")
        for (const clone of [folder, other]) {
          yield* repository(clone, "https://alias.test/owner/rewritten.git")
          yield* Effect.promise(() =>
            git(clone, "config", "url.https://example.test/.insteadOf", "https://alias.test/"),
          )
        }
        const project = yield* Project.Service
        const trust = yield* WorkspaceTrust.Service
        const database = yield* Database.Service

        const before = yield* project.resolve(abs(folder))
        expect((yield* project.resolve(abs(other))).id).toBe(before.id)
        for (const [name, clone] of [
          ["ses_rewritten_here", folder],
          ["ses_rewritten_other", other],
        ] as const)
          yield* database.db
            .insert(SessionTable)
            .values({
              id: SessionID.make(name),
              project_id: before.id,
              directory: abs(realpathSync.native(clone)),
              slug: "before",
              version: "test",
            })
            .run()
        yield* trust.grant(folder, { persist: false, via: "test" })
        const after = yield* project.resolve(abs(folder))
        const sessions = yield* database.db.select().from(SessionTable).all()

        expect(after.id).not.toBe(before.id)
        expect(after.previous).toBeUndefined()
        expect(after.earlier).toContain(before.id)
        expect(Object.fromEntries(sessions.map((session) => [session.id, session.project_id]))).toEqual({
          ses_rewritten_here: after.id,
          ses_rewritten_other: before.id,
        })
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

// Class 3 (fix round 2 of foundations-14 part 1): after the grant the sessions under every earlier name of the folder
// follow it, in the folder that is resolved and in its main checkout. Since the side fix after round 10 every resolve
// moves them (§2a), so a folder holds sessions under two earlier names at once only as an earlier version left them: the
// path hash from before a remote that git rewrites, and the remote as written. A linked worktree nested inside its main
// checkout is the main checkout's own repository (fix round 8 of part 1): its sessions follow when only the main checkout
// is opened after the grant, with or without a remote. Mutations: taking only the names `resolve` gives (dropping the
// stored rows of the repository from the IDs looked at) fails both rows of a remote that git rewrites, whose untrusted
// resolve then leaves the session from before the remote behind; projecting an event by the folder rule of older events
// fails the row with two earlier names; taking every nested `.git` for another repository, as fix round 6 did, fails
// both nested rows.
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

  // A linked worktree inside its main checkout, opened before the first grant: its sessions sit under the same row from
  // before trust as the main checkout's, and they follow the main checkout when only the main checkout is opened again.
  const nested = (remote?: string) => (main: string) =>
    Effect.gen(function* () {
      const trust = yield* WorkspaceTrust.Service
      const linked = path.join(main, "trees", "linked")
      yield* repository(main)
      yield* Effect.promise(() => git(main, "worktree", "add", "--detach", linked))
      yield* opened(main, "pretrust_main")
      yield* opened(linked, "pretrust_linked")
      if (remote) yield* Effect.promise(() => git(main, "remote", "add", "origin", remote))
      yield* trust.grant(main, { persist: false, via: "test" })
      return main
    })

  // Each row makes the folders and their sessions, grants the main checkout and returns the folder resolved after it, with
  // how many projects hold the sessions before it (two unless `ids` says otherwise).
  const rows: ReadonlyArray<{
    name: string
    make: (
      main: string,
      linked: string,
    ) => Effect.Effect<string, unknown, Project.Service | Database.Service | WorkspaceTrust.Service>
    ids?: number
  }> = [
    {
      name: "a linked worktree nested inside its main checkout, opened before the first grant, and only the main checkout opened after it",
      make: nested(),
      ids: 1,
    },
    {
      name: "a linked worktree nested inside its main checkout, opened before a remote and the first grant, and only the main checkout opened after it",
      make: nested("https://example.test/owner/nested.git"),
      ids: 1,
    },
    {
      // The main checkout's first resolve after the grant already takes the linked worktree's session along (round 9),
      // so both sessions sit under the remote's project when the remote goes.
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
      ids: 1,
    },
    {
      // The untrusted resolve that names the folder by the remote as written changes its ID, so the session from before
      // the remote has moved to that ID by the grant, beside the one made under it (§2a: every change moves).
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
      ids: 1,
    },
    {
      name: "a main checkout with sessions an earlier version left under the path hash and under the remote as written",
      make: (main: string) =>
        Effect.gen(function* () {
          const project = yield* Project.Service
          const trust = yield* WorkspaceTrust.Service
          const database = yield* Database.Service
          yield* repository(main)
          const pretrust = (yield* project.resolve(abs(main))).id
          yield* rewritten(main)
          const written = (yield* project.resolve(abs(main))).id
          for (const [name, id] of [
            ["pretrust_main", pretrust],
            ["written_main", written],
          ] as const)
            yield* database.db
              .insert(SessionTable)
              .values({
                id: SessionID.make(`ses_${name}`),
                project_id: id,
                directory: abs(realpathSync.native(main)),
                slug: name,
                version: "test",
              })
              .run()
          yield* trust.grant(main, { persist: false, via: "test" })
          return main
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
      ids: 1,
    },
  ]

  for (const row of rows)
    it.live(
      `${row.name}: the sessions under ${row.ids === 1 ? "the earlier row" : "both earlier rows"} move to the trusted ID`,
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

          expect(new Set(before.map((session) => session.project_id)).size).toBe(row.ids ?? 2)
          expect(before.map((session) => session.project_id)).not.toContain(after.id)
          expect(sessions.map((session) => [session.id, session.project_id])).toEqual(
            before.map((session) => [session.id, after.id]),
          )
        }),
      SLOW,
    )
})

// Class 3 (re-plan round 5 of foundations-14 part 1): a folder's sessions follow it from every ID it had before on every
// resolve, not only on the one that first names the folder by its current ID. The worktree row that announces "this
// folder is this project" is written once, and the moves used to be published only with it, so any route that brings a
// folder back to a name it already had a row under left behind the sessions made under another name in between: the
// stored row trust made (`earlier`), a remote that git rewrites and a Mercurial path hash (`previous`), the folder's own
// path project from before it had a repository (`adopted`), `global`, and the same in a linked worktree. Each moving row
// writes exactly one move. A move takes only the sessions of the folder's own repository (fix round 6): a clone nested
// inside the folder that shares its remote keeps its session under the remote's ID, both when the folder's own session
// moves beside it and when nothing of the folder's own moves, and a git repository nested inside a Mercurial folder keeps
// its own; a linked worktree nested inside its main checkout is the folder's own repository (fix round 8), and moves.
// The controls pin that a resolve that moves no session writes no event, also when a sibling
// folder whose path starts with this one's, or a clone nested inside it, holds sessions under an earlier ID. Mutations:
// publishing the moves only when the worktree row is new fails every moving row; publishing every move on every resolve
// fails the controls and the three stored-row rows; dropping `earlier` from the moves fails the three stored-row rows;
// computing `adopted` only for a new row fails the repository row; taking every session in the folder's path range
// without the containment check fails the sibling control; never writing the worktree row fails every moving row; never
// finding a nested repository, or the projector ignoring `nested`, fails both nested-clone rows; looking only for a nested
// `.git` fails the nested Mercurial row; publishing a move that names a nested repository without asking again whether
// it still moves a session fails the nested-clone control; taking the folder's own repository for a nested one fails
// every moving row and the nested-clone control; taking every nested `.git` that git can read for the folder's own fails
// the three nested-clone rows; taking every repository inside a folder without a git common directory for the folder's
// own fails the row of the repository inside a Mercurial folder.
describe("sessions follow a folder from its earlier names on every resolve", () => {
  const url = "https://example.test/owner/cycled.git"
  const addRemote = (root: string, remote = url) => Effect.promise(() => git(root, "remote", "add", "origin", remote))
  const removeRemote = (root: string) => Effect.promise(() => git(root, "remote", "remove", "origin"))
  const resolved = (root: string) =>
    Effect.gen(function* () {
      const project = yield* Project.Service
      return (yield* project.resolve(abs(root))).id
    })
  const granted = (root: string) =>
    Effect.gen(function* () {
      const trust = yield* WorkspaceTrust.Service
      yield* trust.grant(root, { persist: false, via: "test" })
    })
  const revoked = (root: string) =>
    Effect.gen(function* () {
      const trust = yield* WorkspaceTrust.Service
      yield* trust.revoke(root)
    })
  const rewritten = (root: string) =>
    Effect.promise(async () => {
      await git(root, "remote", "add", "origin", "https://alias.test/owner/cycled.git")
      await git(root, "config", "url.https://example.test/.insteadOf", "https://alias.test/")
    })

  type Services = Project.Service | Database.Service | WorkspaceTrust.Service

  // The session of another clone that shares the folder's remote, which no move of the folder may take.
  const bystanderIn = (folder: string, project: Project.ID) =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      yield* database.db
        .insert(SessionTable)
        .values({
          id: SessionID.make("ses_cycle_sibling"),
          project_id: project,
          directory: abs(realpathSync.native(folder)),
          slug: "sibling",
          version: "test",
        })
        .run()
    })

  // Each row brings the folder to the moment before a session is made in it, under the ID a resolve names it by then (or
  // `global`), and returns the folder that is resolved, with the project a sibling's session must keep, and the folder
  // the session is opened in when it is not the target's real path. `change` then brings the folder back to a name it
  // already had a worktree row under. `moves` says whether the session follows.
  const rows: ReadonlyArray<{
    name: string
    make: (
      folder: string,
      sibling: string,
    ) => Effect.Effect<{ target: string; bystander?: Project.ID; opened?: string }, unknown, Services>
    global?: boolean
    change: (folder: string) => Effect.Effect<void, unknown, Services>
    moves: boolean
    // How many `worktree.resolved` events the last resolve writes, when that is not one for a session that follows and
    // none for one that stays.
    events?: number
    // The session's folder relative to the working tree's real path, once it has moved.
    path?: string
    // How many lines the last resolve logs about a recorded folder it places by the nearest folder that is there.
    logged?: number
  }> = [
    {
      name: "stays trusted, second cycle: the remote was removed, added back and removed again",
      make: (folder) =>
        Effect.gen(function* () {
          yield* repository(folder, url)
          yield* granted(folder)
          yield* resolved(folder)
          yield* removeRemote(folder)
          yield* resolved(folder)
          yield* addRemote(folder)
          return { target: folder }
        }),
      change: removeRemote,
      moves: true,
    },
    {
      // The marker found from the session's folder is the folder's own `.git` reached through the link, so it is the
      // folder's own repository by its real path, not another one nested inside it (a junction on Windows, which needs no
      // privilege).
      name: "stays trusted, second cycle: a session opened through a link inside the folder that names the folder itself",
      make: (folder) =>
        Effect.gen(function* () {
          yield* repository(folder, url)
          yield* granted(folder)
          yield* resolved(folder)
          yield* removeRemote(folder)
          yield* resolved(folder)
          yield* addRemote(folder)
          const opened = path.join(realpathSync.native(folder), "alias")
          yield* Effect.promise(() => fs.symlink(realpathSync.native(folder), opened, "junction"))
          return { target: folder, opened }
        }),
      change: removeRemote,
      moves: true,
    },
    {
      // A session row can name a folder the disk refuses (one imported from elsewhere): looking for a repository from it
      // fails with a name too long on every platform, so it is placed as a missing folder is, by the deepest part of it that
      // is there, with one log line, and the resolve does not fail.
      name: "stays trusted, second cycle: a session in a folder whose name the disk refuses",
      make: (folder) =>
        Effect.gen(function* () {
          yield* repository(folder, url)
          yield* granted(folder)
          yield* resolved(folder)
          yield* removeRemote(folder)
          yield* resolved(folder)
          yield* addRemote(folder)
          return { target: folder, opened: path.join(realpathSync.native(folder), "a".repeat(40_000)) }
        }),
      change: removeRemote,
      moves: true,
      logged: 1,
    },
    {
      name: "granted again, second cycle: the remote was removed after a grant, and trust taken back",
      make: (folder) =>
        Effect.gen(function* () {
          yield* repository(folder, url)
          yield* granted(folder)
          yield* resolved(folder)
          yield* removeRemote(folder)
          yield* resolved(folder)
          yield* revoked(folder)
          return { target: folder }
        }),
      change: granted,
      moves: true,
    },
    {
      name: "granted again, second cycle: a remote that git rewrites",
      make: (folder) =>
        Effect.gen(function* () {
          yield* repository(folder)
          yield* rewritten(folder)
          yield* granted(folder)
          yield* resolved(folder)
          yield* revoked(folder)
          return { target: folder }
        }),
      change: granted,
      moves: true,
    },
    {
      name: "granted again, second cycle: a Mercurial folder that ships .hg/orbit",
      make: (folder) =>
        Effect.gen(function* () {
          yield* Effect.promise(async () => {
            await fs.mkdir(path.join(folder, ".hg"), { recursive: true })
            await Bun.write(path.join(folder, ".hg", "orbit"), "e".repeat(40) + "\n")
          })
          yield* granted(folder)
          yield* resolved(folder)
          yield* revoked(folder)
          return { target: folder }
        }),
      change: granted,
      moves: true,
    },
    {
      // A Mercurial folder has no git common directory, so any git repository inside it is another one.
      name: "granted again, second cycle: a git repository nested inside a Mercurial folder keeps its session under the folder's earlier name",
      make: (folder) =>
        Effect.gen(function* () {
          const inner = path.join(folder, "copies", "inner")
          yield* Effect.promise(async () => {
            await fs.mkdir(path.join(folder, ".hg"), { recursive: true })
            await Bun.write(path.join(folder, ".hg", "orbit"), "f".repeat(40) + "\n")
          })
          yield* granted(folder)
          yield* resolved(folder)
          yield* revoked(folder)
          const earlier = yield* resolved(folder)
          yield* repository(inner)
          yield* bystanderIn(inner, earlier)
          return { target: folder, bystander: earlier }
        }),
      change: granted,
      moves: true,
    },
    {
      name: "stays trusted, second cycle: the repository was removed and made again with the same remote",
      make: (folder) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => fs.mkdir(folder, { recursive: true }))
          yield* granted(folder)
          yield* resolved(folder)
          yield* repository(folder, url)
          yield* resolved(folder)
          yield* Effect.promise(() => removeTree(path.join(folder, ".git")))
          return { target: folder }
        }),
      change: (folder) => repository(folder, url),
      moves: true,
    },
    {
      // The grant moves from two earlier names, and the session under global is in the range of both moves: the move that
      // takes it is the only one written.
      name: "granted again, second cycle: the remote was removed after a grant and trust taken back, with a session under global",
      make: (folder) =>
        Effect.gen(function* () {
          const database = yield* Database.Service
          yield* repository(folder, url)
          yield* granted(folder)
          yield* resolved(folder)
          yield* removeRemote(folder)
          yield* resolved(folder)
          yield* revoked(folder)
          yield* database.db
            .insert(ProjectTable)
            .values({ id: Project.ID.global, worktree: abs(path.parse(folder).root), sandboxes: [] })
            .onConflictDoNothing()
            .run()
          return { target: folder }
        }),
      global: true,
      change: granted,
      moves: true,
    },
    {
      name: "a folder already announced: a session under global inside it",
      make: (folder) =>
        Effect.gen(function* () {
          const database = yield* Database.Service
          yield* repository(folder, url)
          yield* granted(folder)
          yield* resolved(folder)
          yield* database.db
            .insert(ProjectTable)
            .values({ id: Project.ID.global, worktree: abs(path.parse(folder).root), sandboxes: [] })
            .onConflictDoNothing()
            .run()
          return { target: folder }
        }),
      global: true,
      change: () => Effect.void,
      moves: true,
    },
    {
      // The resolve writes the folder's first row under the name git gives it once the remote is gone, so its first move
      // is written with that row although it moves nothing; its move from the remote's row finds no session inside the
      // folder (the only one is in a folder beside it) and is not written.
      name: "stays trusted, first cycle: the remote was removed with no session inside the folder",
      make: (folder, sibling) =>
        Effect.gen(function* () {
          yield* repository(folder, url)
          yield* granted(folder)
          yield* resolved(folder)
          yield* Effect.promise(() => fs.mkdir(sibling))
          return { target: folder, opened: realpathSync.native(sibling) }
        }),
      change: removeRemote,
      moves: false,
      events: 1,
    },
    {
      name: "a linked worktree stays trusted, second cycle: the remote was removed, added back and removed again",
      make: (folder, sibling) =>
        Effect.gen(function* () {
          yield* repository(folder, url)
          yield* Effect.promise(() => git(folder, "worktree", "add", "--detach", sibling))
          yield* granted(folder)
          yield* resolved(sibling)
          yield* removeRemote(folder)
          yield* resolved(sibling)
          yield* addRemote(folder)
          return { target: sibling }
        }),
      change: removeRemote,
      moves: true,
    },
    {
      name: "stays trusted, second cycle: a clone nested inside the folder keeps its session under the shared remote",
      make: (folder) =>
        Effect.gen(function* () {
          const inner = path.join(folder, "copies", "inner")
          yield* repository(folder, url)
          yield* repository(inner, url)
          yield* granted(folder)
          yield* granted(inner)
          const shared = yield* resolved(folder)
          expect(yield* resolved(inner)).toBe(shared)
          yield* removeRemote(folder)
          yield* resolved(folder)
          yield* addRemote(folder)
          yield* bystanderIn(inner, shared)
          return { target: folder, bystander: shared }
        }),
      change: removeRemote,
      moves: true,
    },
    {
      name: "stays trusted, second cycle: a clone nested inside the folder keeps the session in its subfolder under the shared remote",
      make: (folder) =>
        Effect.gen(function* () {
          const inner = path.join(folder, "copies", "inner")
          yield* repository(folder, url)
          yield* repository(inner, url)
          yield* granted(folder)
          yield* granted(inner)
          const shared = yield* resolved(folder)
          expect(yield* resolved(inner)).toBe(shared)
          yield* removeRemote(folder)
          yield* resolved(folder)
          yield* addRemote(folder)
          yield* Effect.promise(() => fs.mkdir(path.join(inner, "src")))
          yield* bystanderIn(path.join(inner, "src"), shared)
          return { target: folder, bystander: shared }
        }),
      change: removeRemote,
      moves: true,
    },
    {
      // A subfolder made into a Mercurial repository after a session was opened in it is that repository's now, not the
      // folder's: its `.hg` ends the search for the session's repository as a nested `.git` does.
      name: "stays trusted, second cycle: a Mercurial repository nested inside the folder keeps its session under the folder's earlier name",
      make: (folder) =>
        Effect.gen(function* () {
          const inner = path.join(folder, "copies", "inner")
          yield* repository(folder, url)
          yield* granted(folder)
          yield* resolved(folder)
          yield* removeRemote(folder)
          yield* resolved(folder)
          yield* addRemote(folder)
          const shared = yield* resolved(folder)
          yield* Effect.promise(() => fs.mkdir(path.join(inner, ".hg"), { recursive: true }))
          yield* bystanderIn(inner, shared)
          return { target: folder, bystander: shared }
        }),
      change: removeRemote,
      moves: true,
    },
    {
      name: "a linked worktree nested inside its main checkout stays trusted, second cycle: the remote was removed, added back and removed again",
      make: (folder) =>
        Effect.gen(function* () {
          const linked = path.join(folder, "trees", "linked")
          yield* repository(folder, url)
          yield* Effect.promise(() => git(folder, "worktree", "add", "--detach", linked))
          yield* granted(folder)
          yield* resolved(linked)
          yield* removeRemote(folder)
          yield* resolved(linked)
          yield* addRemote(folder)
          return { target: linked }
        }),
      change: removeRemote,
      moves: true,
    },
    // Side fix after review round 10 (§2a, class 3): a trusted folder whose remote is added, added back after a removal or
    // replaced changes its ID like any other change, and the sessions of its repository under the ID it had (a first
    // commit, or the old remote's row) move. Another clone of the old remote, whose folder name begins with this one's,
    // keeps its session. Mutation: looking only at the names `resolve` gives (dropping the stored rows of the repository
    // from the IDs whose sessions are looked at) fails these three rows, as head and m6-integration do.
    {
      name: "stays trusted: a remote was added",
      make: (folder) =>
        Effect.gen(function* () {
          yield* repository(folder)
          yield* granted(folder)
          return { target: folder }
        }),
      change: (folder) => addRemote(folder),
      moves: true,
    },
    {
      name: "stays trusted: the remote was added back after it was removed",
      make: (folder) =>
        Effect.gen(function* () {
          yield* repository(folder, url)
          yield* granted(folder)
          yield* resolved(folder)
          yield* removeRemote(folder)
          return { target: folder }
        }),
      change: (folder) => addRemote(folder),
      moves: true,
    },
    {
      name: "stays trusted: the remote was replaced, and another clone of the old remote keeps its session",
      make: (folder, sibling) =>
        Effect.gen(function* () {
          yield* repository(folder, url)
          yield* repository(sibling, url)
          yield* granted(folder)
          yield* granted(sibling)
          const shared = yield* resolved(sibling)
          yield* bystanderIn(sibling, shared)
          return { target: folder, bystander: shared }
        }),
      change: (folder) =>
        Effect.promise(() => git(folder, "remote", "set-url", "origin", "https://example.test/owner/replaced.git")),
      moves: true,
    },
    // Side fix after review round 10 (class 4): the session is found by its ID and placed by its real path, however its
    // folder is spelled. Mutations: selecting the sessions by the range of the spelled folder in SQL (as head did) fails
    // the lower-case drive and upper-case rows (the junction here sits in a sibling folder whose name begins with the
    // folder's, inside that range); placing a session by its folder as spelled, not its real path, fails the junction
    // and 8.3 rows; taking the folder relative to the spelled path fails the junction and 8.3 rows' `path`.
    {
      name: "stays trusted: the remote was removed, with the session opened through a junction from outside the folder",
      make: (folder, sibling) =>
        Effect.gen(function* () {
          yield* repository(folder, url)
          yield* granted(folder)
          const inside = path.join(realpathSync.native(folder), "packages", "app")
          yield* Effect.promise(async () => {
            await fs.mkdir(inside, { recursive: true })
            await fs.mkdir(sibling)
            await fs.symlink(inside, path.join(sibling, "shortcut"), "junction")
          })
          return { target: folder, opened: path.join(realpathSync.native(sibling), "shortcut") }
        }),
      change: removeRemote,
      moves: true,
      path: "packages/app",
    },
    {
      // The folder the junction leads to was removed after the session was opened, so the junction leads nowhere: the
      // session is placed by where the junction leads, the deepest part of that which is there and the rest after it.
      // Mutation: placing a folder that is not there by its spelling, not by the deepest part that is, fails this row.
      name: "stays trusted: the remote was removed, with the session opened through a junction from outside into a folder removed since",
      make: (folder, sibling) =>
        Effect.gen(function* () {
          yield* repository(folder, url)
          yield* granted(folder)
          const inside = path.join(realpathSync.native(folder), "packages", "app")
          yield* Effect.promise(async () => {
            await fs.mkdir(inside, { recursive: true })
            await fs.mkdir(sibling)
            await fs.symlink(inside, path.join(sibling, "shortcut"), "junction")
            await removeTree(inside)
          })
          return { target: folder, opened: path.join(realpathSync.native(sibling), "shortcut") }
        }),
      change: removeRemote,
      moves: true,
      path: "packages/app",
    },
    {
      // The junction leads to a folder that is there, and the session's own folder below it was removed since: the part
      // that is there is placed by where the junction leads, and the rest of the path follows it. Mutation: keeping the
      // spelled path above a part that is not there fails this row.
      name: "stays trusted: the remote was removed, with the session opened through a junction from outside into a subfolder removed since",
      make: (folder, sibling) =>
        Effect.gen(function* () {
          yield* repository(folder, url)
          yield* granted(folder)
          const packages = path.join(realpathSync.native(folder), "packages")
          yield* Effect.promise(async () => {
            await fs.mkdir(path.join(packages, "app"), { recursive: true })
            await fs.mkdir(sibling)
            await fs.symlink(packages, path.join(sibling, "shortcut"), "junction")
            await removeTree(path.join(packages, "app"))
          })
          return { target: folder, opened: path.join(realpathSync.native(sibling), "shortcut", "app") }
        }),
      change: removeRemote,
      moves: true,
      path: "packages/app",
    },
    {
      name: "stays trusted: the remote was removed, with the session's folder spelled with a trailing separator",
      make: (folder) =>
        Effect.gen(function* () {
          yield* repository(folder, url)
          yield* granted(folder)
          return { target: folder, opened: realpathSync.native(folder) + path.sep }
        }),
      change: removeRemote,
      moves: true,
      path: "",
    },
    ...(process.platform === "win32"
      ? [
          {
            name: "stays trusted: the remote was removed, with the session's folder spelled with a lower-case drive",
            make: (folder: string) =>
              Effect.gen(function* () {
                yield* repository(folder, url)
                yield* granted(folder)
                const real = realpathSync.native(folder)
                return { target: folder, opened: real[0].toLowerCase() + real.slice(1) }
              }),
            change: removeRemote,
            moves: true,
            path: "",
          },
          {
            name: "stays trusted: the remote was removed, with the session's folder spelled in upper case",
            make: (folder: string) =>
              Effect.gen(function* () {
                yield* repository(folder, url)
                yield* granted(folder)
                return { target: folder, opened: realpathSync.native(folder).toUpperCase() }
              }),
            change: removeRemote,
            moves: true,
            path: "",
          },
          {
            // A volume that makes no 8.3 short names fails the row visibly, as a short name equal to the long one would
            // decide nothing.
            name: "stays trusted: the remote was removed, with the session's folder spelled by its 8.3 short name",
            make: (folder: string) =>
              Effect.gen(function* () {
                yield* repository(folder, url)
                yield* granted(folder)
                const real = realpathSync.native(folder)
                yield* Effect.promise(() => fs.mkdir(path.join(real, "long session folder")))
                const short = shortName(real, "long session folder")
                if (short === undefined) throw new Error("this volume makes no 8.3 short names")
                return { target: folder, opened: path.join(real, short) }
              }),
            change: removeRemote,
            moves: true,
            path: "long session folder",
          },
        ]
      : []),
    {
      // The oracle for the spellings: nothing changed, so a session opened through a junction from outside stays under the
      // folder's ID and no event is written.
      name: "control: resolved again with nothing changed, with the session opened through a junction from outside",
      make: (folder, sibling) =>
        Effect.gen(function* () {
          yield* repository(folder, url)
          yield* granted(folder)
          yield* resolved(folder)
          yield* Effect.promise(async () => {
            await fs.mkdir(sibling)
            await fs.symlink(realpathSync.native(folder), path.join(sibling, "shortcut"), "junction")
          })
          return { target: folder, opened: path.join(realpathSync.native(sibling), "shortcut") }
        }),
      change: () => Effect.void,
      moves: false,
    },
    {
      name: "control: resolved again with nothing changed",
      make: (folder) =>
        Effect.gen(function* () {
          yield* repository(folder, url)
          yield* granted(folder)
          yield* resolved(folder)
          return { target: folder }
        }),
      change: () => Effect.void,
      moves: false,
    },
    {
      name: "control: a sibling folder whose path starts with the folder's keeps its session under the shared remote",
      make: (folder, sibling) =>
        Effect.gen(function* () {
          yield* repository(folder, url)
          yield* repository(sibling, url)
          yield* granted(folder)
          yield* granted(sibling)
          const shared = yield* resolved(folder)
          expect(yield* resolved(sibling)).toBe(shared)
          yield* bystanderIn(sibling, shared)
          yield* removeRemote(folder)
          yield* resolved(folder)
          return { target: folder, bystander: shared }
        }),
      change: () => Effect.void,
      moves: false,
    },
    {
      name: "control: a clone nested inside the folder keeps its session under the shared remote when the folder loses it",
      make: (folder) =>
        Effect.gen(function* () {
          const inner = path.join(folder, "copies", "inner")
          yield* repository(folder, url)
          yield* repository(inner, url)
          yield* granted(folder)
          yield* granted(inner)
          const shared = yield* resolved(folder)
          expect(yield* resolved(inner)).toBe(shared)
          yield* bystanderIn(inner, shared)
          yield* removeRemote(folder)
          yield* resolved(folder)
          return { target: folder, bystander: shared }
        }),
      change: () => Effect.void,
      moves: false,
    },
  ]

  // The events are kept, so a row can count the moves a resolve publishes.
  const kept = testEffect(
    AppNodeBuilder.build(
      LayerNode.group([Project.node, Database.node, Bus.node, WorkspaceTrust.node, SessionProjector.node]),
      [
        WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: false })),
        Global.node.replace(tempGlobalLayer),
        Bus.node.replace(Bus.configured({ persist: true })),
      ],
    ),
  )
  const moves = Effect.gen(function* () {
    const database = yield* Database.Service
    return (yield* database.db.select().from(EventTable).where(eq(EventTable.type, "worktree.resolved.1")).all()).length
  })

  for (const row of rows)
    kept.live(
      `${row.name}: the session ${row.moves ? "follows the folder" : row.events ? `stays, and ${row.events} event is written` : "stays, and no event is written"}`,
      () =>
        Effect.gen(function* () {
          const root = (yield* tmpdirScoped()).path
          const folder = path.join(root, "clone")
          const made = yield* row.make(folder, folder + "-b")
          const target = made.target
          const database = yield* Database.Service

          const before = yield* resolved(target)
          const id = SessionID.make("ses_cycle")
          yield* database.db
            .insert(SessionTable)
            .values({
              id,
              project_id: row.global ? Project.ID.global : before,
              directory: abs(made.opened ?? realpathSync.native(target)),
              slug: "cycle",
              version: "test",
            })
            .run()
          yield* row.change(folder)
          const published = yield* moves
          const lines: string[] = []
          const logger = Logger.make((entry) => {
            const message = Array.isArray(entry.message) ? entry.message.join(" ") : String(entry.message)
            if (message.includes("placing a recorded folder")) lines.push(message)
          })
          const after = yield* resolved(target).pipe(Effect.provide(Logger.layer([logger])))
          const written = (yield* moves) - published
          const session = yield* database.db.select().from(SessionTable).where(eq(SessionTable.id, id)).get()
          const bystander = yield* database.db
            .select()
            .from(SessionTable)
            .where(eq(SessionTable.id, SessionID.make("ses_cycle_sibling")))
            .get()

          if (row.moves && !row.global) expect(after).not.toBe(before)
          expect(session?.project_id).toBe(row.moves ? after : before)
          expect(bystander?.project_id).toBe(made.bystander)
          expect(written).toBe(row.events ?? (row.moves ? 1 : 0))
          if (row.path !== undefined) expect(session?.path).toBe(row.path)
          expect(lines.length).toBe(row.logged ?? 0)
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
        expect(after.earlier).toContain(plain.id)
        expect(session?.project_id).toBe(after.id)
      }),
    SLOW,
  )
})

// Class 3 (re-plan round 9 of foundations-14 part 1): every decision about which working tree a session's folder belongs
// to asks the rule `Project.resolve` names a folder's repository by (`marker`: a `.git` directory that git passes over
// does not count; a `.git` file, a `.git` link and a `.hg` end the search), and a resolve moves the sessions of every
// working tree of its repository that it learns of, not only those inside the resolved folder's path. The first table
// opens a session in a subfolder of the main checkout before trust, then puts each spelling of a marker in that
// subfolder; the session moves with the main checkout exactly when resolve names the subfolder by the main checkout
// (checked in the same row), or when the subfolder is a linked worktree of the same repository. The second pins the
// folder without version control that a resolve adopts, by the same rule. The third pins the working trees that a
// resolve of one folder covers, with the controls of another clone of the remote and of a worktree removed before any
// resolve after the grant.
describe("a session follows the working tree that resolve names its folder by", () => {
  const sessionIn = (name: string, project: Project.ID, folder: string) =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      yield* database.db
        .insert(SessionTable)
        .values({
          id: SessionID.make(`ses_${name}`),
          project_id: project,
          directory: abs(realpathSync.native(folder)),
          slug: name,
          version: "test",
        })
        .run()
    })
  const projectOf = (name: string) =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const row = yield* database.db
        .select()
        .from(SessionTable)
        .where(eq(SessionTable.id, SessionID.make(`ses_${name}`)))
        .get()
      return row?.project_id
    })
  const resolved = (folder: string) =>
    Effect.gen(function* () {
      const project = yield* Project.Service
      return yield* project.resolve(abs(folder))
    })
  const granted = (folder: string) =>
    Effect.gen(function* () {
      const trust = yield* WorkspaceTrust.Service
      yield* trust.grant(folder, { persist: false, via: "test" })
    })
  const head = "ref: refs/heads/main\n"

  // `names` is the folder that resolve names the subfolder by once the main checkout is trusted.
  const spellings: ReadonlyArray<{
    name: string
    plant: (sub: string, main: string) => Promise<unknown>
    moves: boolean
    names: "main" | "sub"
  }> = [
    { name: "a plain subfolder", plant: async () => {}, moves: true, names: "main" },
    {
      name: "an empty .git directory, which git passes over",
      plant: (sub) => fs.mkdir(path.join(sub, ".git")),
      moves: true,
      names: "main",
    },
    {
      name: "a .git directory with a HEAD and no objects or refs, which git passes over",
      plant: async (sub) => {
        await fs.mkdir(path.join(sub, ".git"))
        await Bun.write(path.join(sub, ".git", "HEAD"), head)
      },
      moves: true,
      names: "main",
    },
    {
      name: "a .git directory whose HEAD names no ref, which git passes over",
      plant: async (sub) => {
        await fs.mkdir(path.join(sub, ".git", "objects"), { recursive: true })
        await fs.mkdir(path.join(sub, ".git", "refs"))
        await Bun.write(path.join(sub, ".git", "HEAD"), "not a ref\n")
      },
      moves: true,
      names: "main",
    },
    {
      name: "a .git directory whose commondir names nothing, which git passes over",
      plant: async (sub) => {
        await fs.mkdir(path.join(sub, ".git"))
        await Bun.write(path.join(sub, ".git", "HEAD"), head)
        await Bun.write(path.join(sub, ".git", "commondir"), "missing\n")
      },
      moves: true,
      names: "main",
    },
    {
      name: "a .git directory whose commondir names the main checkout's, which ends the search",
      plant: async (sub, main) => {
        await fs.mkdir(path.join(sub, ".git"))
        await Bun.write(path.join(sub, ".git", "HEAD"), head)
        await Bun.write(path.join(sub, ".git", "commondir"), path.join(realpathSync.native(main), ".git") + "\n")
      },
      moves: false,
      names: "sub",
    },
    {
      name: "a .git file whose gitdir is gone, which ends the search",
      plant: (sub, main) => Bun.write(path.join(sub, ".git"), `gitdir: ${path.join(path.dirname(main), "gone")}\n`),
      moves: false,
      names: "sub",
    },
    {
      name: "a .git file that is not a pointer, which ends the search",
      plant: (sub) => Bun.write(path.join(sub, ".git"), "not a pointer\n"),
      moves: false,
      names: "sub",
    },
    {
      // A junction on Windows, which needs no privilege.
      name: "a .git link to the main checkout's, which ends the search",
      plant: (sub, main) =>
        fs.symlink(path.join(realpathSync.native(main), ".git"), path.join(sub, ".git"), "junction"),
      moves: false,
      names: "sub",
    },
    {
      name: "a .hg directory, which ends the search",
      plant: (sub) => fs.mkdir(path.join(sub, ".hg")),
      moves: false,
      names: "sub",
    },
    {
      name: "a clone of its own",
      plant: (sub) => Effect.runPromise(repository(sub)),
      moves: false,
      names: "sub",
    },
    {
      name: "a linked worktree of the main checkout",
      plant: (sub, main) => git(main, "worktree", "add", "--detach", sub),
      moves: true,
      names: "sub",
    },
    {
      name: "a subfolder removed since",
      plant: (sub) => removeTree(sub),
      moves: true,
      names: "main",
    },
  ]

  for (const row of spellings)
    it.live(
      `${row.name}: the session in it ${row.moves ? "moves with" : "stays behind"} the main checkout at the first grant`,
      () =>
        Effect.gen(function* () {
          const root = (yield* tmpdirScoped()).path
          const main = path.join(root, "main")
          const sub = path.join(main, "fixtures", "sub")
          yield* repository(main)
          yield* Effect.promise(() => fs.mkdir(sub, { recursive: true }))
          const pretrust = (yield* resolved(main)).id
          yield* sessionIn("r9_main", pretrust, main)
          yield* sessionIn("r9_sub", pretrust, sub)
          yield* Effect.promise(() => row.plant(sub, main))
          yield* granted(main)

          const after = yield* resolved(main)

          expect(after.id).not.toBe(pretrust)
          expect(yield* projectOf("r9_main")).toBe(after.id)
          expect(yield* projectOf("r9_sub")).toBe(row.moves ? after.id : pretrust)
          const named = (yield* resolved(sub)).directory
          const expected =
            row.names === "main" ? after.directory : path.join(realpathSync.native(main), "fixtures", "sub")
          expect([named, path.relative(named, expected)]).toEqual([named, ""])
        }),
      SLOW,
    )

  // A folder opened while it had no repository is a project without version control; a resolve of the repository that
  // now holds it moves that project's sessions when resolve names the folder by the repository. The events are kept,
  // because a client moves exactly the sessions an event names, with the folder it names for each.
  const persisted = testEffect(
    AppNodeBuilder.build(
      LayerNode.group([Project.node, Database.node, Bus.node, WorkspaceTrust.node, SessionProjector.node]),
      [
        WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: false })),
        Global.node.replace(tempGlobalLayer),
        Bus.node.replace(Bus.configured({ persist: true })),
      ],
    ),
  )
  for (const row of [
    {
      name: "behind an empty .git directory",
      plant: (sub: string): Promise<unknown> => fs.mkdir(path.join(sub, ".git")),
      moves: true,
    },
    {
      name: "behind a .git file that is not a pointer",
      plant: (sub: string) => Bun.write(path.join(sub, ".git"), "not a pointer\n"),
      moves: false,
    },
  ])
    persisted.live(
      `a folder without version control ${row.name}: its session ${row.moves ? "is adopted by" : "stays out of"} the repository around it`,
      () =>
        Effect.gen(function* () {
          const root = (yield* tmpdirScoped()).path
          const main = path.join(root, "main")
          const sub = path.join(main, "fixtures", "sub")
          yield* Effect.promise(() => fs.mkdir(sub, { recursive: true }))
          const plain = (yield* resolved(sub)).id
          yield* sessionIn("r9_plain", plain, sub)
          yield* repository(main)
          yield* Effect.promise(() => row.plant(sub))
          yield* granted(main)

          const after = yield* resolved(main)

          const database = yield* Database.Service
          const named = (yield* database.db
            .select()
            .from(EventTable)
            .where(eq(EventTable.type, "worktree.resolved.1"))
            .all()).flatMap(
            (event) => (event.data.sessions as ReadonlyArray<{ id: string; path: string }> | undefined) ?? [],
          )

          expect(after.id).not.toBe(plain)
          expect(yield* projectOf("r9_plain")).toBe(row.moves ? after.id : plain)
          expect(named).toEqual(row.moves ? [{ id: "ses_r9_plain", path: "fixtures/sub" }] : [])
        }),
      SLOW,
    )

  const url = "https://example.test/owner/trees.git"
  const globalProject = (folder: string) =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      yield* database.db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: abs(path.parse(folder).root), sandboxes: [] })
        .onConflictDoNothing()
        .run()
    })
  type Services = Project.Service | Database.Service | WorkspaceTrust.Service
  // Each row makes the folders and their sessions and returns the folder resolved at the end, the sessions that move to
  // the ID it gets and those that keep the ID they had, and, where given, every folder with a worktree row under that ID:
  // a tree the resolve learns of is moved without a row of its own.
  const trees: ReadonlyArray<{
    name: string
    make: (
      root: string,
    ) => Effect.Effect<{ target: string; moves: string[]; stays: string[]; rows?: string[] }, unknown, Services>
  }> = [
    {
      name: "a sibling linked worktree opened before the first grant, and only the main checkout opened after it",
      make: (root) =>
        Effect.gen(function* () {
          const main = path.join(root, "main")
          const linked = path.join(root, "linked")
          yield* repository(main)
          yield* Effect.promise(() => git(main, "worktree", "add", "--detach", linked))
          const pretrust = (yield* resolved(main)).id
          yield* sessionIn("r9_main", pretrust, main)
          yield* sessionIn("r9_linked", (yield* resolved(linked)).id, linked)
          yield* granted(main)
          return { target: main, moves: ["r9_main", "r9_linked"], stays: [], rows: [main] }
        }),
    },
    {
      name: "a sibling linked worktree opened before the first grant, only the main checkout opened after it, and the worktree removed then",
      make: (root) =>
        Effect.gen(function* () {
          const main = path.join(root, "main")
          const linked = path.join(root, "linked")
          yield* repository(main)
          yield* Effect.promise(() => git(main, "worktree", "add", "--detach", linked))
          yield* sessionIn("r9_linked", (yield* resolved(linked)).id, linked)
          yield* granted(main)
          yield* resolved(main)
          yield* Effect.promise(() => git(main, "worktree", "remove", linked))
          return { target: main, moves: ["r9_linked"], stays: [] }
        }),
    },
    {
      name: "two sibling linked worktrees opened before the first grant, and only the first opened after it",
      make: (root) =>
        Effect.gen(function* () {
          const main = path.join(root, "main")
          const first = path.join(root, "first")
          const second = path.join(root, "second")
          yield* repository(main)
          yield* Effect.promise(() => git(main, "worktree", "add", "--detach", first))
          yield* Effect.promise(() => git(main, "worktree", "add", "--detach", second))
          yield* sessionIn("r9_first", (yield* resolved(first)).id, first)
          yield* sessionIn("r9_second", (yield* resolved(second)).id, second)
          yield* granted(main)
          return { target: first, moves: ["r9_first", "r9_second"], stays: [], rows: [main, first] }
        }),
    },
    {
      name: "a sibling linked worktree stays trusted, second cycle: the remote was removed again, and only the main checkout opened",
      make: (root) =>
        Effect.gen(function* () {
          const main = path.join(root, "main")
          const linked = path.join(root, "linked")
          yield* repository(main, url)
          yield* Effect.promise(() => git(main, "worktree", "add", "--detach", linked))
          yield* granted(main)
          yield* resolved(linked)
          yield* Effect.promise(() => git(main, "remote", "remove", "origin"))
          yield* resolved(linked)
          yield* Effect.promise(() => git(main, "remote", "add", "origin", url))
          yield* sessionIn("r9_linked", (yield* resolved(linked)).id, linked)
          yield* Effect.promise(() => git(main, "remote", "remove", "origin"))
          return { target: main, moves: ["r9_linked"], stays: [] }
        }),
    },
    {
      // The session under no project is found by the main checkout's move, which leaves the linked worktree out of its
      // own tree, so the resolve learns of that tree there and moves it with an event of its own.
      name: "a linked worktree nested in the main checkout with a session under no project, and only the main checkout opened after the first grant",
      make: (root) =>
        Effect.gen(function* () {
          const main = path.join(root, "main")
          const linked = path.join(main, "trees", "linked")
          yield* repository(main)
          yield* Effect.promise(() => git(main, "worktree", "add", "--detach", linked))
          yield* globalProject(main)
          yield* sessionIn("r9_global", Project.ID.global, linked)
          yield* granted(main)
          return { target: main, moves: ["r9_global"], stays: [] }
        }),
    },
    {
      // `.git/orbit` names the repository and nothing else named it before, so the ID the folder had before is its own.
      // A resolve learns of a working tree only from a session under one of the folder's earlier names, so the session
      // under no project in the linked worktree waits for a resolve of that tree.
      name: "control: a sibling linked worktree with a session under the ID .git/orbit names and one under no project, and only the main checkout opened",
      make: (root) =>
        Effect.gen(function* () {
          const main = path.join(root, "main")
          const linked = path.join(root, "linked")
          const named = Project.ID.make("c".repeat(40))
          yield* repository(main)
          yield* Effect.promise(() => Bun.write(path.join(main, ".git", "orbit"), named + "\n"))
          yield* Effect.promise(() => git(main, "worktree", "add", "--detach", linked))
          yield* granted(main)
          expect(yield* resolved(main)).toMatchObject({ id: named })
          yield* globalProject(main)
          yield* sessionIn("r9_named", named, linked)
          yield* sessionIn("r9_global", Project.ID.global, linked)
          return { target: main, moves: [], stays: ["r9_named", "r9_global"] }
        }),
    },
    {
      // A session in a workspace never moves with a resolve, so it does not make a resolve learn of the tree it is in.
      name: "control: a sibling linked worktree with a session in a workspace under the name from before trust and one under no project, and only the main checkout opened after the first grant",
      make: (root) =>
        Effect.gen(function* () {
          const database = yield* Database.Service
          const main = path.join(root, "main")
          const linked = path.join(root, "linked")
          yield* repository(main)
          yield* Effect.promise(() => git(main, "worktree", "add", "--detach", linked))
          const pretrust = (yield* resolved(main)).id
          yield* globalProject(main)
          yield* database.db
            .insert(SessionTable)
            .values({
              id: SessionID.make("ses_r9_workspace"),
              project_id: pretrust,
              workspace_id: WorkspaceID.make("wrk_r9"),
              directory: abs(realpathSync.native(linked)),
              slug: "workspace",
              version: "test",
            })
            .run()
          yield* sessionIn("r9_global", Project.ID.global, linked)
          yield* granted(main)
          return { target: main, moves: [], stays: ["r9_workspace", "r9_global"] }
        }),
    },
    {
      name: "control: another clone of the same remote beside the main checkout, which loses the remote",
      make: (root) =>
        Effect.gen(function* () {
          const main = path.join(root, "main")
          const other = path.join(root, "other")
          yield* repository(main, url)
          yield* repository(other, url)
          yield* granted(main)
          yield* granted(other)
          const shared = (yield* resolved(main)).id
          expect((yield* resolved(other)).id).toBe(shared)
          yield* sessionIn("r9_main", shared, main)
          yield* sessionIn("r9_other", shared, other)
          yield* Effect.promise(() => git(main, "remote", "remove", "origin"))
          return { target: main, moves: ["r9_main"], stays: ["r9_other"] }
        }),
    },
    {
      // A session row can name a folder on a share (one imported from elsewhere). Looking for its tree reads no part of
      // it, because every name on the way is asked about a share first (class 6), so it has none and stays.
      name: "control: a session under the main checkout's name from before trust in a folder on a share",
      make: (root) =>
        Effect.gen(function* () {
          const database = yield* Database.Service
          const main = path.join(root, "main")
          yield* repository(main)
          yield* database.db
            .insert(SessionTable)
            .values({
              id: SessionID.make("ses_r9_share"),
              project_id: (yield* resolved(main)).id,
              directory: abs(
                process.platform === "win32" ? "\\\\orbit.invalid\\share\\main" : "//orbit.invalid/share/main",
              ),
              slug: "share",
              version: "test",
            })
            .run()
          yield* granted(main)
          return { target: main, moves: [], stays: ["r9_share"] }
        }),
    },
    {
      // The rule moves the sessions of the repository's working trees, and a folder the repository no longer lists is none.
      name: "control: a sibling linked worktree opened before the first grant and removed before the main checkout is opened after it",
      make: (root) =>
        Effect.gen(function* () {
          const main = path.join(root, "main")
          const linked = path.join(root, "linked")
          yield* repository(main)
          yield* Effect.promise(() => git(main, "worktree", "add", "--detach", linked))
          yield* sessionIn("r9_linked", (yield* resolved(linked)).id, linked)
          yield* Effect.promise(() => git(main, "worktree", "remove", linked))
          yield* granted(main)
          return { target: main, moves: [], stays: ["r9_linked"] }
        }),
    },
  ]

  for (const row of trees)
    it.live(
      `${row.name}: the sessions of the repository's working trees follow, and no other`,
      () =>
        Effect.gen(function* () {
          const root = (yield* tmpdirScoped()).path
          const made = yield* row.make(root)
          const before = new Map<string, Project.ID | undefined>()
          for (const name of made.stays) before.set(name, yield* projectOf(name))

          const after = yield* resolved(made.target)

          for (const name of made.moves) expect([name, yield* projectOf(name)]).toEqual([name, after.id])
          for (const name of made.stays) expect([name, yield* projectOf(name)]).toEqual([name, before.get(name)])
          if (!made.rows) return
          const database = yield* Database.Service
          const listed = yield* database.db
            .select({ directory: WorktreeTable.directory })
            .from(WorktreeTable)
            .where(eq(WorktreeTable.project_id, after.id))
            .all()
          expect(listed.map((row) => realpathSync.native(row.directory)).toSorted()).toEqual(
            made.rows.map((folder) => realpathSync.native(folder)).toSorted(),
          )
        }),
      SLOW,
    )
})

// A drive letter that names `target` (`subst`) for the rest of the test, taken away when it ends. subst.exe is started
// by its full path (class 10) and awaited under a deadline (test-sync-spawn.test.ts).
const subst = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "subst.exe")
const substed = (target: string) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const letter = [..."QRSTUVWXYZ"].find((candidate) => !existsSync(`${candidate}:\\`))
      if (letter === undefined) throw new Error("no drive letter is free")
      const made = await runProgram([subst, `${letter}:`, target], { deadline: CORE_STALL_LIMIT - 10_000 })
      if (!made.success) throw new Error("subst failed: " + made.stderr.toString())
      return `${letter}:\\`
    }),
    (drive) => Effect.promise(() => runProgram([subst, drive.slice(0, 2), "/d"], { deadline: CORE_STALL_LIMIT - 10_000 })),
  )

// Class 4 and 6 (side fix round 2 after review round 10 of foundations-14 part 1): a project without version control is
// adopted by the repository around its folder whatever case its folder was recorded in, because the two are compared as
// real paths; and a session recorded on a share is never read when a resolve decides which working tree it belongs to,
// and it stays. The file system records every path it is asked about. Mutations: replacing `LinkShare.blocked` by `false`
// asks the file system for the share's real path and fails the share row; selecting the projects without version control
// by the range of the spelled tree fails the drive and case rows on Windows. Side fix round 4: a folder recorded through
// a `subst` drive or under a folder spelled by its 8.3 short name is adopted too. Mutations: comparing a stored spelling
// without replacing its root by the root's real path fails the two subst rows; comparing parts without letting a short
// name match any part fails the 8.3 row.
describe("a folder recorded under another spelling, and one on a share", () => {
  const recorded = recordedFileSystem()
  const watched = testEffect(
    AppNodeBuilder.build(
      LayerNode.group([Project.node, Database.node, Bus.node, WorkspaceTrust.node, SessionProjector.node]),
      [
        WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: false })),
        Global.node.replace(tempGlobalLayer),
        FSUtil.node.replace(recorded.layer),
      ],
    ),
  )
  const resolved = (folder: string) =>
    Effect.gen(function* () {
      const project = yield* Project.Service
      return yield* project.resolve(abs(folder))
    })
  const granted = (folder: string) =>
    Effect.gen(function* () {
      const trust = yield* WorkspaceTrust.Service
      yield* trust.grant(folder, { persist: false, via: "test" })
    })
  const projectOf = (id: string) =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      return (yield* database.db
        .select()
        .from(SessionTable)
        .where(eq(SessionTable.id, SessionID.make(id)))
        .get())?.project_id
    })

  // Each row names the repository's folder (`main`), whether the folder without version control is that folder or a
  // subfolder of it, and how it is spelled when it is opened, from the real paths of the temporary folder and of it.
  const spellings: ReadonlyArray<{
    name: string
    main?: string
    sub: boolean
    spell: (real: string, root: string) => Effect.Effect<string, unknown, Scope.Scope>
    adopted: boolean
  }> = [
    { name: "as the disk spells it (control)", sub: true, spell: (real) => Effect.succeed(real), adopted: true },
    ...(process.platform === "win32"
      ? [
          {
            name: "with a lower-case drive letter",
            sub: true,
            spell: (real: string) => Effect.succeed(real[0]!.toLowerCase() + real.slice(1)),
            adopted: true,
          },
          // A drive made by `subst` stays in the spelling Orbit records, though every folder on it is on another drive.
          {
            name: "through a subst drive",
            sub: false,
            spell: (real: string, root: string) =>
              substed(root).pipe(Effect.map((drive) => path.join(drive, path.relative(root, real)))),
            adopted: true,
          },
          {
            name: "in a subfolder, through a subst drive",
            sub: true,
            spell: (real: string, root: string) =>
              substed(root).pipe(Effect.map((drive) => path.join(drive, path.relative(root, real)))),
            adopted: true,
          },
          // The repository's own folder spelled by its 8.3 short name, which Orbit records as it was given. A volume that
          // makes no 8.3 short names fails the row visibly.
          {
            name: "in a subfolder of a folder spelled by its 8.3 short name",
            main: "long repository folder",
            sub: true,
            spell: (real: string) =>
              Effect.sync(() => {
                const repository = path.dirname(real)
                const short = shortName(path.dirname(repository), path.basename(repository))
                if (short === undefined) throw new Error("this volume makes no 8.3 short names")
                return path.join(path.dirname(repository), short, path.basename(real))
              }),
            adopted: true,
          },
        ]
      : []),
    // One folder on Windows, whose file system ignores case; another, which is not there, elsewhere.
    {
      name: "in upper case",
      sub: true,
      spell: (real) => Effect.succeed(real.toUpperCase()),
      adopted: process.platform === "win32",
    },
  ]

  for (const spelling of spellings)
    watched.live(
      `a folder without version control opened ${spelling.name}: its session ${spelling.adopted ? "is adopted by" : "stays out of"} the repository around it`,
      () =>
        Effect.gen(function* () {
          const root = (yield* tmpdirScoped()).path
          const main = path.join(root, spelling.main ?? "main")
          const folder = spelling.sub ? path.join(main, "sub") : main
          yield* Effect.promise(() => fs.mkdir(folder, { recursive: true }))
          const spelled = yield* spelling.spell(realpathSync.native(folder), realpathSync.native(root))
          const plain = (yield* resolved(spelled)).id
          const database = yield* Database.Service
          yield* database.db
            .insert(SessionTable)
            .values({
              id: SessionID.make("ses_side_plain"),
              project_id: plain,
              directory: abs(spelled),
              slug: "plain",
              version: "test",
            })
            .run()
          yield* repository(main)
          yield* granted(main)

          const after = yield* resolved(main)

          expect(after.id).not.toBe(plain)
          expect(yield* projectOf("ses_side_plain")).toBe(spelling.adopted ? after.id : plain)
        }),
      SLOW,
    )

  watched.live(
    "a session recorded on a share is never read, and stays",
    () =>
      Effect.gen(function* () {
        const root = (yield* tmpdirScoped()).path
        const main = path.join(root, "main")
        yield* repository(main)
        const pretrust = (yield* resolved(main)).id
        const database = yield* Database.Service
        yield* database.db
          .insert(SessionTable)
          .values({
            id: SessionID.make("ses_side_share"),
            project_id: pretrust,
            directory: abs(
              process.platform === "win32" ? "\\\\orbit.invalid\\share\\main" : "//orbit.invalid/share/main",
            ),
            slug: "share",
            version: "test",
          })
          .run()
        // A project and a working tree recorded on the share: the root of every stored folder is placed by its real path
        // behind the same guard, so the share is not read for them either.
        const share = process.platform === "win32" ? "\\\\orbit.invalid\\share\\other" : "//orbit.invalid/share/other"
        yield* database.db
          .insert(ProjectTable)
          .values({ id: Project.ID.make("share-project"), worktree: abs(share), vcs: "git", sandboxes: [] })
          .run()
        yield* database.db
          .insert(WorktreeTable)
          .values({ project_id: Project.ID.make("share-project"), directory: abs(path.join(share, "linked")) })
          .run()
        yield* granted(main)
        recorded.touched.length = 0

        const after = yield* resolved(main)

        expect(after.id).not.toBe(pretrust)
        expect(sharesTouched(recorded.touched)).toEqual([])
        expect(yield* projectOf("ses_side_share")).toBe(pretrust)
      }),
    SLOW,
  )
})

// Performance (side fix round 3 of foundations-14 part 1): a resolve asks the disk for the real paths of the rows that
// could belong to its repository, and nothing about the rows of other repositories, whether their folders are there or
// gone, except once for the real path of the root of each drive they are on. It runs on every open of a folder. The
// file system records every lookup. Mutation: asking the disk about every stored row, as before, fails every row.
describe("a resolve asks the disk nothing about the rows of other repositories", () => {
  const recorded = recordedFileSystem()
  const watched = testEffect(
    AppNodeBuilder.build(
      LayerNode.group([Project.node, Database.node, Bus.node, WorkspaceTrust.node, SessionProjector.node]),
      [
        WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: false })),
        Global.node.replace(tempGlobalLayer),
        FSUtil.node.replace(recorded.layer),
      ],
    ),
  )
  const resolved = (folder: string) =>
    Effect.gen(function* () {
      const project = yield* Project.Service
      return yield* project.resolve(abs(folder))
    })
  // The paths a resolve asks the disk to place: a real path, or a link read on the way to one.
  const lookups = () =>
    recorded.calls.filter((call) => call.startsWith("real ") || call.startsWith("readLink ")).toSorted()

  // A drive that holds folders of other repositories is asked about once, for the real path of its root.
  const rows = [
    { name: "whose folders are there", present: true, drive: false },
    { name: "whose folders are gone", present: false, drive: false },
    ...(process.platform === "win32" ? [{ name: "on another drive", present: true, drive: true }] : []),
  ]
  for (const row of rows)
    watched.live(
      `with 100 rows of other repositories ${row.name}`,
      () =>
        Effect.gen(function* () {
          const root = (yield* tmpdirScoped()).path
          const main = path.join(root, "main")
          yield* repository(main, "https://example.test/owner/lookups.git")
          const trust = yield* WorkspaceTrust.Service
          yield* trust.grant(main, { persist: false, via: "test" })
          yield* resolved(main)
          recorded.calls.length = 0
          yield* resolved(main)
          const alone = lookups()

          const others = path.join(root, "others")
          yield* Effect.promise(() => fs.mkdir(others))
          const drive = row.drive ? yield* substed(realpathSync.native(others)) : undefined
          const folders = Array.from({ length: 100 }, (_, index) => path.join(drive ?? others, `clone-${index}`))
          if (row.present)
            yield* Effect.promise(() => Promise.all(folders.map((folder) => fs.mkdir(folder, { recursive: true }))))
          const database = yield* Database.Service
          for (const [index, folder] of folders.entries()) {
            const id = Project.ID.make(Hash.fast(`other:${index}`))
            yield* database.db
              .insert(ProjectTable)
              .values({ id, worktree: abs(folder), vcs: "git", sandboxes: [] })
              .run()
            yield* database.db
              .insert(WorktreeTable)
              .values({ project_id: id, directory: abs(path.join(folder, "linked")) })
              .run()
          }
          recorded.calls.length = 0
          recorded.touched.length = 0
          yield* resolved(main)

          expect(alone.filter((call) => call.startsWith("real ")).length).toBeGreaterThan(0)
          expect(recorded.touched.filter((file) => file.startsWith(others))).toEqual([])
          if (drive === undefined) return expect(lookups()).toEqual(alone)
          // Beyond the lookups of the resolve alone, the drive's root is asked about once: its link read by the share
          // guard, then its real path.
          expect(recorded.touched.filter((file) => file.startsWith(drive) && file !== drive)).toEqual([])
          const extra = alone.reduce((left, call) => {
            const index = left.indexOf(call)
            return index === -1 ? left : left.toSpliced(index, 1)
          }, lookups())
          expect(extra.toSorted()).toEqual([`readLink ${drive}`, `real ${drive}`].toSorted())
        }),
      SLOW,
    )
})
