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

// Class 3 and 5 (register FU-M4-066): a git folder that is not trusted and names no remote reuses the project row Orbit
// already holds for its path (`preferred`), which trust made earlier for a repository that has since lost its remote or
// been replaced at that path. Its sessions are made under that row, and after the grant they follow the folder to the ID
// trust gives it, as the sessions under a path-hash row do (the control). Mutation: leaving `preferred` out of the
// candidates for `previous` fails the first two rows.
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

  // Each row makes the folder and returns the ID its untrusted resolve reuses, or nothing when it is the path hash.
  const rows = [
    {
      name: "the remote was removed",
      make: (root: string) =>
        Effect.gen(function* () {
          yield* repository(root, "https://example.test/owner/gone.git")
          const earlier = yield* trustedOnce(root)
          yield* Effect.promise(() => git(root, "remote", "remove", "origin"))
          return earlier
        }),
    },
    {
      name: "another repository was cloned at the same path",
      make: (root: string) =>
        Effect.gen(function* () {
          yield* repository(root)
          const earlier = yield* trustedOnce(root)
          yield* Effect.promise(async () => {
            await removeTree(path.join(root, ".git"))
            await git(root, "init", "-b", "main")
            await git(root, "config", "commit.gpgsign", "false")
            await git(root, "config", "user.email", "test@orbit.test")
            await git(root, "config", "user.name", "Test")
            await git(root, "commit", "--allow-empty", "-m", "another repository")
          })
          return earlier
        }),
    },
    {
      name: "a path-hash row from before trust (control)",
      make: (root: string) => repository(root).pipe(Effect.as(undefined)),
    },
  ]

  for (const row of rows)
    it.live(
      `${row.name}: the sessions made before the grant move to the trusted ID`,
      () =>
        Effect.gen(function* () {
          const root = path.join((yield* tmpdirScoped()).path, "clone")
          const reused = yield* row.make(root)
          const project = yield* Project.Service
          const trust = yield* WorkspaceTrust.Service
          const database = yield* Database.Service
          const directory = abs(realpathSync.native(root))

          const before = yield* project.resolve(abs(root))
          expect(before.id).toBe(reused ?? Project.ID.make(Hash.fast(`directory:${directory}`)))
          const id = SessionID.make("ses_before_trust_reused")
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

  // The stored row is a candidate only when the untrusted resolve used it. A folder whose remote changed is named by the
  // new remote while untrusted and after the grant, so the row of the old remote is not its previous ID. Mutation: making
  // the stored row a candidate whatever the remote fails this row.
  it.live(
    "the remote was changed: the row of the old remote is not taken as the previous ID (control)",
    () =>
      Effect.gen(function* () {
        const root = path.join((yield* tmpdirScoped()).path, "clone")
        yield* repository(root, "https://example.test/owner/old.git")
        const old = yield* trustedOnce(root)
        yield* Effect.promise(() => git(root, "remote", "set-url", "origin", "https://example.test/owner/new.git"))
        const project = yield* Project.Service
        const trust = yield* WorkspaceTrust.Service

        const before = yield* project.resolve(abs(root))
        yield* trust.grant(root, { persist: false, via: "test" })
        const after = yield* project.resolve(abs(root))

        expect(before.id).not.toBe(old)
        expect(after.id).toBe(before.id)
        expect(after.previous).toBeUndefined()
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

  // With a path-hash row from before trust, the folder was named by that row while untrusted, not by the row trust made, so
  // the latter is not its previous ID either. Here the trusted folder keeps the path-hash row's name (no remote and no
  // commit), so nothing else would be chosen ahead of it. Mutation: making the stored row a candidate when a row from
  // before trust is there fails this row.
  it.live(
    "a row from before trust is there: the row trust made is not taken as the previous ID (control)",
    () =>
      Effect.gen(function* () {
        const root = path.join((yield* tmpdirScoped()).path, "clone")
        yield* Effect.promise(async () => {
          await fs.mkdir(root, { recursive: true })
          await git(root, "init", "-b", "main")
        })
        const project = yield* Project.Service
        const trust = yield* WorkspaceTrust.Service
        const hashed = Project.ID.make(Hash.fast(`directory:${abs(realpathSync.native(root))}`))

        expect((yield* project.resolve(abs(root))).id).toBe(hashed)
        yield* Effect.promise(() => git(root, "remote", "add", "origin", "https://example.test/owner/empty.git"))
        yield* trust.grant(root, { persist: false, via: "test" })
        expect((yield* project.resolve(abs(root))).id).not.toBe(hashed)
        yield* Effect.promise(() => git(root, "remote", "remove", "origin"))
        const after = yield* project.resolve(abs(root))

        expect(after.id).toBe(hashed)
        expect(after.previous).toBeUndefined()
      }),
    SLOW,
  )
})
