export * as WorktreeFollow from "./follow.js"

import { and, eq, gte, inArray, isNull, lte, or } from "drizzle-orm"
import { Effect } from "effect"
import path from "path"
import { FSUtil } from "@orbit/util/fs-util"
import { Project } from "@orbit/schema/project"
import type { Database } from "../database/database.js"
import { ProjectTable } from "../project/sql.js"
import { AbsolutePath } from "../schema.js"
import { SessionTable } from "../session/sql.js"

/** The folders of the sessions in no workspace under `projects`, each once. */
export const folders = Effect.fnUntraced(function* (db: Database.Interface["db"], projects: ReadonlyArray<Project.ID>) {
  if (projects.length === 0) return []
  const rows = yield* db
    .selectDistinct({ directory: SessionTable.directory })
    .from(SessionTable)
    .where(and(inArray(SessionTable.project_id, projects), isNull(SessionTable.workspace_id)))
    .all()
    .pipe(Effect.orDie)
  return rows.map((row) => row.directory)
})

/**
 * The sessions a `worktree.resolved` event moves to its project: those in no workspace under its previous project,
 * `global` or a project without version control that it adopts, whose folder is inside the event's folder (an adopted
 * project's session counts by that project's folder) and not inside one of its `nested` repositories. `Project.resolve`
 * publishes a move only when this finds a session, and the session projector moves what this returns, so a published
 * move always moves one and the projection no other.
 */
export const sessions = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  move: {
    readonly projectID: Project.ID
    readonly directory: AbsolutePath
    readonly previous: Project.ID
    readonly adopted?: ReadonlyArray<Project.ID>
    readonly nested?: ReadonlyArray<AbsolutePath>
  },
) {
  const candidates = [
    ...new Set([move.previous, Project.ID.global, ...(move.adopted ?? [])].filter((id) => id !== move.projectID)),
  ]
  if (candidates.length === 0) return []
  const rows = yield* db
    .select({
      id: SessionTable.id,
      directory: SessionTable.directory,
      projectID: SessionTable.project_id,
      canonical: ProjectTable.worktree,
    })
    .from(SessionTable)
    .innerJoin(ProjectTable, eq(SessionTable.project_id, ProjectTable.id))
    .where(
      and(
        inArray(SessionTable.project_id, candidates),
        isNull(SessionTable.workspace_id),
        or(
          move.adopted?.length ? inArray(SessionTable.project_id, move.adopted) : undefined,
          and(
            gte(SessionTable.directory, move.directory),
            lte(SessionTable.directory, AbsolutePath.make(move.directory + "\uffff")),
          ),
        ),
      ),
    )
    .all()
    .pipe(Effect.orDie)
  return rows.flatMap((row) => {
    const directory = move.adopted?.includes(row.projectID)
      ? row.canonical
      : AbsolutePath.make(path.resolve(row.directory))
    if (!FSUtil.contains(move.directory, directory)) return []
    if (move.nested?.some((folder) => FSUtil.contains(folder, directory))) return []
    return [{ id: row.id, directory }]
  })
})
