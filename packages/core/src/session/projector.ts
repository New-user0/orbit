export * as SessionProjector from "./projector.js"

import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, lte, ne, or, sql } from "drizzle-orm"
import { DateTime, Effect, Layer, Schema, Stream } from "effect"
import path from "path"
import { Database } from "../database/database.js"
import { Bus } from "../bus.js"
import { makeGlobalNode } from "@orbit/util/effect/app-node"
import { Agent } from "@orbit/schema/agent"
import { Model } from "@orbit/schema/model"
import { NonNegativeInt } from "@orbit/schema/schema"
import { ToolNames } from "@orbit/schema/tool-names"
import { SessionEvent } from "./event.js"
import { SessionMessage } from "./message.js"
import { SessionMessageUpdater } from "./message-updater.js"
import { SessionInbox } from "./inbox.js"
import { Workspace } from "@orbit/schema/workspace"
import { InstructionState } from "./instruction-state.js"
import {
  SessionAdmissionTable,
  SessionCallTable,
  SessionInboxTable,
  SessionMessageTable,
  SessionRemovedTable,
  SessionTable,
  SessionUsageTable,
} from "./sql.js"
import { InstructionEntry } from "./instruction-entry.js"
import { Slug } from "../util/slug.js"
import { FSUtil } from "@orbit/util/fs-util"
import { Money } from "@orbit/schema/money"
import { Worktree } from "@orbit/schema/worktree"
import { Project } from "@orbit/schema/project"
import { AbsolutePath, RelativePath } from "../schema.js"
import type { SessionSchema } from "./schema.js"
import { ProjectTable } from "../project/sql.js"

type DatabaseService = Database.Interface["db"]
type MessageEvent = Exclude<
  SessionEvent.DurableEvent,
  typeof SessionEvent.Forked.Type | typeof SessionEvent.Deleted.Type
>

const decodeMessage = Schema.decodeUnknownSync(SessionMessage.Info)
const encodeMessage = Schema.encodeSync(SessionMessage.Info)

export class SessionAlreadyProjected extends Error {}

type Usage = {
  cost: number
  tokens: {
    input: number
    output: number
    reasoning: number
    cache: { read: number; write: number }
  }
}

const ForkBatchSize = 500

const decodeCall = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("tool"),
    id: Schema.String,
    name: Schema.String,
    state: Schema.Struct({ status: Schema.String }),
  }),
)
const decodeFileLines = Schema.decodeUnknownOption(
  Schema.Struct({ additions: NonNegativeInt, deletions: NonNegativeInt }),
)

/**
 * The lines a finished edit tool call added and removed, from the per-file counts its result carries. Edit, Write and
 * Patch count; NotebookEdit does not, as in the reference. A file entry that does not decode costs only itself (class 7).
 * Read before the result is applied: only a call that is still running is counted, as the projection of the result is.
 */
const changedLines = Effect.fnUntraced(function* (
  db: DatabaseService,
  event: { readonly sessionID: SessionSchema.ID; readonly assistantMessageID: SessionMessage.ID; readonly id: string; readonly metadata?: Readonly<Record<string, Schema.Json>> },
) {
  const none = { added: 0, removed: 0 }
  const files = event.metadata?.files
  if (!Array.isArray(files)) return none
  const stored = yield* db
    .select({ data: SessionMessageTable.data })
    .from(SessionMessageTable)
    .where(
      and(eq(SessionMessageTable.id, event.assistantMessageID), eq(SessionMessageTable.session_id, event.sessionID)),
    )
    .get()
    .pipe(Effect.orDie)
  const content = (stored?.data as { readonly content?: unknown } | undefined)?.content
  if (!Array.isArray(content)) return none
  const call = content
    .toReversed()
    .flatMap((part) => {
      const decoded = decodeCall(part)
      return decoded._tag === "Some" && decoded.value.id === event.id ? [decoded.value] : []
    })
    .at(0)
  if (call?.state.status !== "running" || !["Edit", "Write", "Patch"].includes(ToolNames.canonical(call.name))) return none
  return files.flatMap((file) => {
    const counts = decodeFileLines(file)
    return counts._tag === "Some" ? [counts.value] : []
  }).reduce((total, counts) => ({ added: total.added + counts.additions, removed: total.removed + counts.deletions }), none)
})

// Terminal events for active projections stay on the parent, so forks copy only settled rows. Session.fork asks the
// same question for its exact-fork tail check, so the copy rule lives in one place.
export const settledRows = [
  sql`${SessionMessageTable.type} != 'assistant' or json_extract(${SessionMessageTable.data}, '$.time.completed') is not null`,
  sql`${SessionMessageTable.type} != 'shell' or json_extract(${SessionMessageTable.data}, '$.status') != 'running'`,
  sql`${SessionMessageTable.type} != 'compaction' or json_extract(${SessionMessageTable.data}, '$.status') != 'running'`,
]

const forkTitle = (value?: string) => {
  if (value === undefined) return
  const match = value.match(/^(.+) \(fork #(\d+)\)$/)
  if (match) return `${match[1]} (fork #${Number.parseInt(match[2], 10) + 1})`
  return `${value} (fork #1)`
}

function applyUsage(db: DatabaseService, sessionID: SessionSchema.ID, value: Usage) {
  return db
    .update(SessionTable)
    .set({
      cost: sql`${SessionTable.cost} + ${value.cost}`,
      tokens_input: sql`${SessionTable.tokens_input} + ${value.tokens.input}`,
      tokens_output: sql`${SessionTable.tokens_output} + ${value.tokens.output}`,
      tokens_reasoning: sql`${SessionTable.tokens_reasoning} + ${value.tokens.reasoning}`,
      tokens_cache_read: sql`${SessionTable.tokens_cache_read} + ${value.tokens.cache.read}`,
      tokens_cache_write: sql`${SessionTable.tokens_cache_write} + ${value.tokens.cache.write}`,
      time_updated: sql`${SessionTable.time_updated}`,
    })
    .where(eq(SessionTable.id, sessionID))
    .run()
    .pipe(Effect.orDie)
}

// The limit inputs live in this table, not in the event log, which only a persisting Bus keeps.
// A record published after its Session was deleted (a title or side query that finishes late) is dropped quietly, as the
// session totals' UPDATE does: the row has a foreign key to the Session.
const recordUsage = Effect.fnUntraced(function* (
  db: DatabaseService,
  event: { readonly durable: { readonly seq: number }; readonly created: number },
  kind: "usage" | "side_query",
  value: Usage & {
    readonly sessionID: SessionSchema.ID
    readonly source: string
    readonly model?: { readonly providerID: string; readonly id: string }
  },
) {
  const session = yield* db
    .select({ id: SessionTable.id })
    .from(SessionTable)
    .where(eq(SessionTable.id, value.sessionID))
    .get()
    .pipe(Effect.orDie)
  if (!session) return
  yield* db
    .insert(SessionUsageTable)
    .values({
      session_id: value.sessionID,
      seq: event.durable.seq,
      time_created: event.created,
      kind,
      source: value.source,
      cost: value.cost,
      tokens_input: value.tokens.input,
      tokens_output: value.tokens.output,
      tokens_reasoning: value.tokens.reasoning,
      tokens_cache_read: value.tokens.cache.read,
      tokens_cache_write: value.tokens.cache.write,
      provider_id: value.model?.providerID ?? null,
      model_id: value.model?.id ?? null,
    })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
})

const publishSessionUsage = Effect.fn("SessionProjector.publishUsage")(function* (
  db: DatabaseService,
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
) {
  const row = yield* db
    .select({
      cost: SessionTable.cost,
      input: SessionTable.tokens_input,
      output: SessionTable.tokens_output,
      reasoning: SessionTable.tokens_reasoning,
      cacheRead: SessionTable.tokens_cache_read,
      cacheWrite: SessionTable.tokens_cache_write,
    })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(Effect.orDie)
  if (!row) return
  yield* bus.publish(SessionEvent.UsageUpdated, {
    sessionID,
    cost: Money.USD.make(row.cost),
    tokens: {
      input: row.input,
      output: row.output,
      reasoning: row.reasoning,
      cache: { read: row.cacheRead, write: row.cacheWrite },
    },
  })
})

const projectFork = Effect.fn("SessionProjector.projectFork")(function* (
  db: DatabaseService,
  event: typeof SessionEvent.Forked.Type,
) {
  const parent = yield* db
    .select()
    .from(SessionTable)
    .where(eq(SessionTable.id, event.data.parentID))
    .get()
    .pipe(Effect.orDie)
  if (!parent) return yield* Effect.die(new Error(`Fork parent session not found: ${event.data.parentID}`))
  const boundary = yield* db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, event.data.parentID),
        eq(SessionMessageTable.id, event.data.boundary.messageID),
      ),
    )
    .get()
    .pipe(Effect.orDie)
  if (!boundary)
    return yield* Effect.die(new Error(`Fork boundary message not found: ${event.data.boundary.messageID}`))
  const copied = yield* db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, event.data.parentID),
        event.data.boundary.type === "before"
          ? lt(SessionMessageTable.seq, boundary.seq)
          : lte(SessionMessageTable.seq, boundary.seq),
      ),
    )
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  const copiedSeq = copied?.seq

  const stored = yield* db
    .insert(SessionTable)
    .values({
      id: event.data.sessionID,
      parent_id: null,
      fork_session_id: event.data.parentID,
      fork_boundary: event.data.boundary,
      project_id: parent.project_id,
      workspace_id: parent.workspace_id,
      slug: Slug.create(),
      directory: parent.directory,
      path: parent.path,
      title: forkTitle(parent.title ?? undefined),
      agent: parent.agent,
      model: parent.model,
      metadata: parent.metadata,
      permission: parent.permission,
      version: parent.version,
      cost: 0,
      tokens_input: 0,
      tokens_output: 0,
      tokens_reasoning: 0,
      tokens_cache_read: 0,
      tokens_cache_write: 0,
      lines_added: 0,
      lines_removed: 0,
      time_created: event.created,
      time_updated: event.created,
    })
    .onConflictDoNothing()
    .returning({ sessionID: SessionTable.id })
    .get()
    .pipe(Effect.orDie)
  if (!stored) return yield* Effect.die(new SessionAlreadyProjected())

  if (event.data.instructionEntries)
    yield* InstructionEntry.initialize(db, event.data.sessionID, event.data.instructionEntries, event.created)

  let cursor = -1
  // Copied rows get new IDs, so a notice that names the attempt it replaces must follow that attempt to its copy.
  const copiedIDs = new Map<string, SessionMessage.ID>()
  while (copiedSeq !== undefined) {
    const rows = yield* db
      .select()
      .from(SessionMessageTable)
      .where(
        and(
          eq(SessionMessageTable.session_id, event.data.parentID),
          gt(SessionMessageTable.seq, cursor),
          lt(SessionMessageTable.seq, copiedSeq + 1),
          ...settledRows,
        ),
      )
      .orderBy(asc(SessionMessageTable.seq))
      .limit(ForkBatchSize)
      .all()
      .pipe(Effect.orDie)
    if (rows.length === 0) break

    const copied = rows.map((row) => ({
      row,
      id: SessionMessage.ID.make(`${SessionMessage.ID.fromEvent(event.id)}_${row.seq}`),
    }))
    copied.forEach((copy) => copiedIDs.set(copy.row.id, copy.id))
    // A clearing whose calls were not copied has nothing left to name, so it is not copied either.
    const copies = copied.flatMap((copy) => {
      const data = copiedData(copy.row, copiedIDs)
      return data === undefined ? [] : [{ ...copy, data }]
    })
    yield* db
      .insert(SessionMessageTable)
      .values(
        copies.map((copy) => ({
          id: copy.id,
          session_id: event.data.sessionID,
          type: copy.row.type,
          seq: copy.row.seq,
          time_created: copy.row.time_created,
          time_updated: copy.row.time_updated,
          data: copy.data,
        })),
      )
      .run()
      .pipe(Effect.orDie)

    cursor = rows.at(-1)!.seq
  }
  if (copiedSeq !== undefined) yield* Bus.reserveSequence(db, event.data.sessionID, copiedSeq)
  if (event.data.instructions)
    yield* InstructionState.initialize(db, event.data.sessionID, event.durable.seq, {
      initial: event.data.baseline ?? event.data.instructions,
      current: event.data.instructions,
    })
})

/**
 * The data a row is copied with: a clearing marker names the copies of its calls' messages, and is dropped when none of
 * them was copied. A checkpoint's kept start follows to its copy. Every other row is copied as it is, apart from an
 * escalation notice.
 */
function copiedData(row: typeof SessionMessageTable.$inferSelect, copiedIDs: ReadonlyMap<string, SessionMessage.ID>) {
  // The kept start comes before its checkpoint, so it is among the copies whenever the checkpoint is.
  if (row.type === "compaction" && "retain" in row.data && row.data.retain !== undefined)
    return { ...row.data, retain: copiedIDs.get(row.data.retain) ?? row.data.retain }
  if (row.type !== "context-cleared" || !("tools" in row.data)) return replacedToCopy(row, copiedIDs)
  const [first, ...rest] = row.data.tools.flatMap((tool) => {
    const copy = copiedIDs.get(tool.assistantMessageID)
    return copy ? [{ ...tool, assistantMessageID: copy }] : []
  })
  return first === undefined ? undefined : { ...row.data, tools: [first, ...rest] as const }
}

/**
 * The runner's output-escalation notice keeps naming the parent's attempt unless it is remapped to that attempt's copy.
 * A client's synthetic message (one with a delivery) is copied as it was written: its metadata replaces nothing.
 */
function replacedToCopy(
  row: typeof SessionMessageTable.$inferSelect,
  copiedIDs: ReadonlyMap<string, SessionMessage.ID>,
) {
  if (row.type !== "synthetic" || ("delivery" in row.data && row.data.delivery !== undefined)) return row.data
  const metadata = row.data.metadata
  if (metadata?.notice !== "output-escalation" || typeof metadata.replaces !== "string") return row.data
  const copy = copiedIDs.get(metadata.replaces)
  return copy ? { ...row.data, metadata: { ...metadata, replaces: copy } } : row.data
}

function run(db: DatabaseService, event: MessageEvent) {
  return Effect.gen(function* () {
    const decodeRow = (row: typeof SessionMessageTable.$inferSelect) =>
      decodeMessage({ ...row.data, id: row.id, type: row.type })
    const updateMessage = (message: SessionMessage.Info) => {
      const encoded = encodeMessage(message)
      const { id, type, ...data } = encoded
      return db
        .update(SessionMessageTable)
        .set({ type, time_created: DateTime.toEpochMillis(message.time.created), data })
        .where(
          and(
            eq(SessionMessageTable.id, SessionMessage.ID.make(id)),
            eq(SessionMessageTable.session_id, event.data.sessionID),
          ),
        )
        .run()
        .pipe(Effect.orDie)
    }
    const appendMessage = (message: SessionMessage.Info) => insertMessage(db, event, message)
    const adapter: SessionMessageUpdater.Adapter = {
      getAgent() {
        return db
          .select({ agent: SessionTable.agent })
          .from(SessionTable)
          .where(eq(SessionTable.id, event.data.sessionID))
          .get()
          .pipe(
            Effect.orDie,
            Effect.map((row) => (row?.agent ? Agent.ID.make(row.agent) : undefined)),
          )
      },
      getModel() {
        return db
          .select({ model: SessionTable.model })
          .from(SessionTable)
          .where(eq(SessionTable.id, event.data.sessionID))
          .get()
          .pipe(
            Effect.orDie,
            Effect.map((row) => (row?.model ? Schema.decodeUnknownSync(Model.Ref)(row.model) : undefined)),
          )
      },
      getLocation() {
        return db
          .select({
            directory: SessionTable.directory,
            workspaceID: SessionTable.workspace_id,
            projectID: SessionTable.project_id,
            subpath: SessionTable.path,
          })
          .from(SessionTable)
          .where(eq(SessionTable.id, event.data.sessionID))
          .get()
          .pipe(
            Effect.orDie,
            Effect.map((row) =>
              row
                ? {
                    location: {
                      directory: AbsolutePath.make(row.directory),
                      workspaceID: row.workspaceID ? Workspace.ID.make(row.workspaceID) : undefined,
                    },
                    projectID: row.projectID,
                    subpath: row.subpath === null ? undefined : RelativePath.make(row.subpath),
                  }
                : undefined,
            ),
          )
      },
      getCurrentAssistant() {
        return Effect.gen(function* () {
          // A newer step supersedes stale incomplete rows; never resume an older assistant projection.
          const row = yield* db
            .select()
            .from(SessionMessageTable)
            .where(
              and(eq(SessionMessageTable.session_id, event.data.sessionID), eq(SessionMessageTable.type, "assistant")),
            )
            .orderBy(desc(SessionMessageTable.seq))
            .limit(1)
            .get()
            .pipe(Effect.orDie)
          if (!row) return
          const message = decodeRow(row)
          return message.type === "assistant" && !message.time.completed ? message : undefined
        })
      },
      getAssistant(messageID) {
        return Effect.gen(function* () {
          const row = yield* db
            .select()
            .from(SessionMessageTable)
            .where(
              and(
                eq(SessionMessageTable.id, messageID),
                eq(SessionMessageTable.session_id, event.data.sessionID),
                eq(SessionMessageTable.type, "assistant"),
              ),
            )
            .get()
            .pipe(Effect.orDie)
          if (!row) return
          const message = decodeRow(row)
          return message.type === "assistant" ? message : undefined
        })
      },
      getShell(shellID) {
        return Effect.gen(function* () {
          const row = yield* db
            .select()
            .from(SessionMessageTable)
            .where(
              and(
                eq(SessionMessageTable.session_id, event.data.sessionID),
                eq(SessionMessageTable.type, "shell"),
                sql`json_extract(${SessionMessageTable.data}, '$.shellID') = ${shellID}`,
              ),
            )
            .orderBy(desc(SessionMessageTable.seq))
            .limit(1)
            .get()
            .pipe(Effect.orDie)
          if (!row) return
          const message = decodeRow(row)
          return message.type === "shell" ? message : undefined
        })
      },
      getCompaction() {
        return Effect.gen(function* () {
          const row = yield* db
            .select()
            .from(SessionMessageTable)
            .where(
              and(
                eq(SessionMessageTable.session_id, event.data.sessionID),
                eq(SessionMessageTable.type, "compaction"),
                sql`json_extract(${SessionMessageTable.data}, '$.status') = 'running'`,
              ),
            )
            .orderBy(desc(SessionMessageTable.seq))
            .limit(1)
            .get()
            .pipe(Effect.orDie)
          if (!row) return
          const message = decodeRow(row)
          return message.type === "compaction" ? message : undefined
        })
      },
      updateAssistant: updateMessage,
      updateShell: updateMessage,
      updateCompaction: updateMessage,
      appendMessage,
    }
    yield* SessionMessageUpdater.update(adapter, event)
  })
}

function insertMessage(db: DatabaseService, event: SessionEvent.DurableEvent, message: SessionMessage.Info) {
  const encoded = encodeMessage(message)
  const { id, type, ...data } = encoded
  return db
    .insert(SessionMessageTable)
    .values({
      id: SessionMessage.ID.make(id),
      session_id: event.data.sessionID,
      type,
      seq: event.durable.seq,
      time_created: DateTime.toEpochMillis(message.time.created),
      data,
    })
    .run()
    .pipe(Effect.orDie)
}

function projectIdle(
  db: DatabaseService,
  event:
    | typeof SessionEvent.Execution.Succeeded.Type
    | typeof SessionEvent.Execution.Failed.Type
    | typeof SessionEvent.Execution.Interrupted.Type,
) {
  return Effect.gen(function* () {
    yield* run(db, event)
    if (event.type === SessionEvent.Execution.Interrupted.type && event.data.reason === "shutdown") return
    const time = event.created
    const outcome =
      event.type === SessionEvent.Execution.Succeeded.type
        ? "succeeded"
        : event.type === SessionEvent.Execution.Failed.type
          ? "failed"
          : "interrupted"
    yield* db
      .update(SessionTable)
      .set({
        // Unread uses a strict timestamp comparison, so every terminal must advance even within one millisecond.
        time_idle: sql`max(${time}, coalesce(${SessionTable.time_idle} + 1, ${time}))`,
        idle_outcome: outcome,
        time_updated: sql`${SessionTable.time_updated}`,
      })
      .where(eq(SessionTable.id, event.data.sessionID))
      .run()
      .pipe(Effect.orDie)
  })
}

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const db = (yield* Database.Service).db
    yield* bus.project(SessionEvent.Created, (event) =>
      Effect.gen(function* () {
        const stored = yield* db
          .insert(SessionTable)
          .values({
            id: event.data.sessionID,
            project_id: event.data.projectID,
            workspace_id: event.data.location.workspaceID ? Workspace.ID.make(event.data.location.workspaceID) : null,
            parent_id: event.data.parentID,
            slug: event.data.slug,
            directory: event.data.location.directory,
            path: event.data.subpath,
            title: event.data.title,
            agent: event.data.agent,
            model: event.data.model,
            metadata: event.data.metadata,
            permission: event.data.permissions,
            version: event.data.version,
            lines_added: 0,
            lines_removed: 0,
            time_created: event.created,
            time_updated: event.created,
          })
          .onConflictDoNothing()
          .returning({ sessionID: SessionTable.id })
          .get()
          .pipe(Effect.orDie)
        if (!stored) return yield* Effect.die(new SessionAlreadyProjected())
      }),
    )
    yield* bus.project(SessionEvent.Moved, (event) =>
      Effect.gen(function* () {
        yield* run(db, event)
        yield* db
          .update(SessionTable)
          .set({
            directory: event.data.location.directory,
            path: event.data.subpath,
            ...(event.data.projectID ? { project_id: event.data.projectID } : {}),
            workspace_id: event.data.location.workspaceID ? Workspace.ID.make(event.data.location.workspaceID) : null,
            time_updated: event.created,
          })
          .where(eq(SessionTable.id, event.data.sessionID))
          .run()
          .pipe(Effect.orDie)
      }),
    )
    // Sessions whose ownership came from the directory's previous resolution
    // follow its new identity. Location, transcript, instructions, and recency
    // are untouched: the session did not move, its directory got identified.
    yield* bus.project(Worktree.Event.Resolved, (event) =>
      Effect.gen(function* () {
        const move = (sessionID: SessionSchema.ID, relative: string) =>
          db
            .update(SessionTable)
            .set({
              project_id: event.data.projectID,
              path: RelativePath.make(relative.replaceAll("\\", "/")),
              // Self-assignment suppresses the column's $onUpdate: adoption is not activity.
              time_updated: sql`${SessionTable.time_updated}`,
            })
            .where(eq(SessionTable.id, sessionID))
            .run()
            .pipe(Effect.orDie)
        // The resolve names the sessions it moved, by the repository of each session's real folder, which the projection
        // cannot read. An event written before it did names them by its earlier projects and its folder, as below.
        if (event.data.sessions) {
          yield* Effect.forEach(event.data.sessions, (session) => move(session.id, session.path), { discard: true })
          return
        }
        const candidates = [
          ...new Set(
            [event.data.previous, Project.ID.global, ...(event.data.adopted ?? [])].filter(
              (id) => id !== event.data.projectID,
            ),
          ),
        ]
        if (candidates.length === 0) return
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
                event.data.adopted?.length ? inArray(SessionTable.project_id, event.data.adopted) : undefined,
                and(
                  gte(SessionTable.directory, event.data.directory),
                  lte(SessionTable.directory, AbsolutePath.make(event.data.directory + "\uffff")),
                ),
              ),
            ),
          )
          .all()
          .pipe(Effect.orDie)
        yield* Effect.forEach(
          rows,
          (row) => {
            const directory = event.data.adopted?.includes(row.projectID)
              ? row.canonical
              : AbsolutePath.make(path.resolve(row.directory))
            if (!FSUtil.contains(event.data.directory, directory)) return Effect.void
            return move(row.id, path.relative(event.data.directory, directory))
          },
          { discard: true },
        )
      }),
    )
    yield* bus.project(SessionEvent.Deleted, (event) =>
      Effect.gen(function* () {
        yield* db.delete(SessionTable).where(eq(SessionTable.id, event.data.sessionID)).run().pipe(Effect.orDie)
        yield* db
          .insert(SessionRemovedTable)
          .values({ id: event.data.sessionID })
          .onConflictDoNothing()
          .run()
          .pipe(Effect.orDie)
      }),
    )
    yield* bus.project(SessionEvent.AgentSelected, (event) =>
      Effect.gen(function* () {
        yield* run(db, event)
        yield* db
          .update(SessionTable)
          .set({
            agent: event.data.agent,
            // While a run's selection is armed, a switch marks that the agent changed after the run's latest selection,
            // and the first switch after an arming that named no agent names the one the session ran as until then: no
            // switch came in between, and a selection's own switch names it even when the session has none of its own.
            // A run's own switch is followed in its batch by the run's selection, which clears the mark.
            permission_run: sql`CASE WHEN ${SessionTable.permission_run} IS NULL THEN NULL
              WHEN json_type(${SessionTable.permission_run}, '$.back') IS NULL
                THEN json_set(${SessionTable.permission_run}, '$.back', ${event.data.previous ?? null}, '$.moved', json('true'))
              ELSE json_set(${SessionTable.permission_run}, '$.moved', json('true')) END`,
            time_updated: event.created,
          })
          .where(eq(SessionTable.id, event.data.sessionID))
          .run()
          .pipe(Effect.orDie)
      }),
    )
    yield* bus.project(SessionEvent.ModelSelected, (event) =>
      Effect.gen(function* () {
        yield* run(db, event)
        yield* db
          .update(SessionTable)
          .set({ model: event.data.model, time_updated: event.created })
          .where(eq(SessionTable.id, event.data.sessionID))
          .run()
          .pipe(Effect.orDie)
      }),
    )
    yield* bus.project(SessionEvent.Renamed, (event) =>
      db
        .update(SessionTable)
        .set({ title: event.data.title, time_updated: event.created })
        .where(eq(SessionTable.id, event.data.sessionID))
        .run()
        .pipe(Effect.orDie),
    )
    yield* bus.project(SessionEvent.MetadataUpdated, (event) =>
      db
        .update(SessionTable)
        .set({ metadata: event.data.metadata, time_updated: event.created })
        .where(eq(SessionTable.id, event.data.sessionID))
        .run()
        .pipe(Effect.orDie),
    )
    yield* bus.project(SessionEvent.Permissions, (event) =>
      db
        .update(SessionTable)
        .set({ permission: event.data.permissions, time_updated: event.created })
        .where(eq(SessionTable.id, event.data.sessionID))
        .run()
        .pipe(Effect.orDie),
    )
    yield* bus.project(SessionEvent.DirectoriesUpdated, (event) =>
      db
        .update(SessionTable)
        .set({
          directories: event.data.directories.length === 0 ? null : [...event.data.directories],
          time_updated: event.created,
        })
        .where(eq(SessionTable.id, event.data.sessionID))
        .run()
        .pipe(Effect.orDie),
    )
    yield* bus.project(SessionEvent.PermissionModeSelected, (event) =>
      db
        .update(SessionTable)
        .set({
          // Kept as written: a mode this build does not know costs only itself when it is read.
          permission_mode: event.data.mode,
          ...(event.data.allow_bypass === undefined ? {} : { allow_bypass: event.data.allow_bypass }),
          // A run's selection arms its undo once, and a re-send keeps the first target; any other selection, the undo
          // itself included, disarms it. Every selection of the run clears `moved`, which a later agent switch sets. The
          // arming names the agent to go back to, `back`, when it entered or left plan; otherwise the first agent switch
          // after it does.
          permission_run:
            event.data.scope !== "run" || event.data.source === "revert"
              ? null
              : event.data.restore === undefined
                ? sql`json_set(${SessionTable.permission_run}, '$.moved', json('false'))`
                : { ...event.data.restore, back: event.data.restore.agent, moved: false },
          time_updated: event.created,
        })
        .where(eq(SessionTable.id, event.data.sessionID))
        .run()
        .pipe(Effect.orDie),
    )
    yield* bus.project(SessionEvent.Viewed, (event) => {
      const idle = event.data.idle
      return db
        .update(SessionTable)
        .set({
          // Monotone watermark: a duplicate or stale view never regresses, and a terminal event
          // committing after the viewer's observation keeps the newer idle transition unread.
          time_viewed: sql`max(${idle}, coalesce(${SessionTable.time_viewed}, ${idle}))`,
          time_updated: sql`${SessionTable.time_updated}`,
        })
        .where(eq(SessionTable.id, event.data.sessionID))
        .run()
        .pipe(Effect.orDie)
    })
    yield* bus.project(SessionEvent.MessageContentUpdated, (event) => run(db, event))
    yield* bus.project(SessionEvent.UsageRecorded, (event) =>
      Effect.gen(function* () {
        yield* applyUsage(db, event.data.sessionID, event.data)
        yield* recordUsage(db, event, "usage", event.data)
      }),
    )
    yield* bus.project(SessionEvent.SideQueryRecorded, (event) =>
      Effect.gen(function* () {
        yield* applyUsage(db, event.data.sessionID, event.data)
        yield* recordUsage(db, event, "side_query", { ...event.data, source: event.data.purpose })
      }),
    )
    // A call's mark is kept only while its Session is there (the delete cascades), and its end removes it.
    yield* bus.project(SessionEvent.CallSent, (event) =>
      Effect.gen(function* () {
        const session = yield* db
          .select({ id: SessionTable.id })
          .from(SessionTable)
          .where(eq(SessionTable.id, event.data.sessionID))
          .get()
          .pipe(Effect.orDie)
        if (!session) return
        yield* db
          .insert(SessionCallTable)
          .values({
            id: event.data.callID,
            session_id: event.data.sessionID,
            seq: event.durable.seq,
            kind: event.data.kind,
            purpose: event.data.purpose,
            provider_id: event.data.model.providerID,
            model_id: event.data.model.id,
            cost: event.data.cost,
            tokens_input: event.data.tokens.input,
            tokens_output: event.data.tokens.output,
            tokens_reasoning: event.data.tokens.reasoning,
            tokens_cache_read: event.data.tokens.cache.read,
            tokens_cache_write: event.data.tokens.cache.write,
          })
          .onConflictDoNothing()
          .run()
          .pipe(Effect.orDie)
      }),
    )
    yield* bus.project(SessionEvent.CallEnded, (event) =>
      db.delete(SessionCallTable).where(eq(SessionCallTable.id, event.data.callID)).run().pipe(Effect.orDie),
    )
    yield* bus.project(SessionEvent.Forked, (event) => projectFork(db, event))
    yield* bus.project(SessionEvent.InboxDelivered, (event) =>
      Effect.gen(function* () {
        const input = yield* SessionInbox.projectDelivered(db, {
          id: event.data.inboxID,
          sessionID: event.data.sessionID,
        })
        if (input.type === "compaction" || input.type === "move") return
        // The message keeps the delivery it left the inbox with: a queued input is where a new turn starts.
        yield* insertMessage(
          db,
          event,
          input.type === "user"
            ? {
                id: input.id,
                type: "user",
                metadata: input.payload.metadata,
                text: input.payload.text,
                files: input.payload.files,
                agents: input.payload.agents,
                skills: input.payload.skills,
                editor: input.payload.editor,
                command: input.payload.command,
                turn: input.payload.turn,
                delivery: input.delivery,
                time: { created: DateTime.makeUnsafe(event.created) },
              }
            : {
                id: input.id,
                type: "synthetic",
                text: input.payload.text,
                description: input.payload.description,
                metadata: input.payload.metadata,
                delivery: input.delivery,
                time: { created: DateTime.makeUnsafe(event.created) },
              },
        )
      }),
    )
    yield* bus.project(SessionEvent.InboxEnqueued, (event) =>
      Effect.gen(function* () {
        yield* SessionInbox.projectAdmitted(db, {
          enqueuedSeq: event.durable.seq,
          id: event.data.inboxID,
          sessionID: event.data.sessionID,
          item: event.data.item,
          timeCreated: event.created,
        })
        if (event.data.item.type === "user")
          yield* db
            .insert(SessionAdmissionTable)
            .values({ id: event.data.inboxID, session_id: event.data.sessionID, time_created: event.created })
            .onConflictDoNothing()
            .run()
            .pipe(Effect.orDie)
        yield* db
          .update(SessionTable)
          .set({ time_updated: event.created })
          .where(eq(SessionTable.id, event.data.sessionID))
          .run()
          .pipe(Effect.orDie)
      }),
    )
    yield* bus.project(SessionEvent.InboxCancelled, (event) =>
      Effect.gen(function* () {
        yield* SessionInbox.projectCancelled(db, {
          id: event.data.inboxID,
          sessionID: event.data.sessionID,
        })
        yield* db
          .delete(SessionAdmissionTable)
          .where(eq(SessionAdmissionTable.id, event.data.inboxID))
          .run()
          .pipe(Effect.orDie)
      }),
    )
    yield* bus.project(SessionEvent.InboxDeliveryChanged, (event) =>
      SessionInbox.projectDeliveryChanged(db, {
        id: event.data.inboxID,
        sessionID: event.data.sessionID,
        delivery: event.data.delivery,
      }),
    )
    yield* bus.project(SessionEvent.Execution.Succeeded, (event) => projectIdle(db, event))
    yield* bus.project(SessionEvent.Execution.Failed, (event) => projectIdle(db, event))
    yield* bus.project(SessionEvent.Execution.Interrupted, (event) => projectIdle(db, event))
    yield* bus.project(SessionEvent.InstructionsUpdated, (event) =>
      Effect.gen(function* () {
        yield* run(db, event)
        yield* InstructionState.apply(db, event.data.sessionID, event.durable.seq, event.data.delta)
      }),
    )
    yield* bus.project(SessionEvent.Synthetic, (event) => run(db, event))
    yield* bus.project(SessionEvent.RecapRecorded, (event) => run(db, event))
    yield* bus.project(SessionEvent.ContextCleared, (event) => run(db, event))
    yield* bus.project(SessionEvent.Skill.Activated, (event) => run(db, event))
    yield* bus.project(SessionEvent.Shell.Started, (event) => run(db, event))
    yield* bus.project(SessionEvent.Shell.Ended, (event) => run(db, event))
    yield* bus.project(SessionEvent.Step.Started, (event) => run(db, event))
    yield* bus.project(SessionEvent.Step.Streamed, (event) => run(db, event))
    yield* bus.project(SessionEvent.Step.Ended, (event) =>
      Effect.gen(function* () {
        yield* run(db, event)
        yield* applyUsage(db, event.data.sessionID, event.data)
      }),
    )
    yield* bus.project(SessionEvent.Step.Failed, (event) =>
      Effect.gen(function* () {
        yield* run(db, event)
        if (event.data.cost !== undefined && event.data.tokens !== undefined)
          yield* applyUsage(db, event.data.sessionID, { cost: event.data.cost, tokens: event.data.tokens })
      }),
    )
    yield* bus.project(SessionEvent.Text.Started, (event) => run(db, event))
    yield* bus.project(SessionEvent.Text.Ended, (event) => run(db, event))
    yield* bus.project(SessionEvent.Tool.Input.Started, (event) => run(db, event))
    yield* bus.project(SessionEvent.Tool.Input.Ended, (event) => run(db, event))
    yield* bus.project(SessionEvent.Tool.Called, (event) => run(db, event))
    yield* bus.project(SessionEvent.Tool.Success, (event) =>
      Effect.gen(function* () {
        const lines = yield* changedLines(db, event.data)
        yield* run(db, event)
        if (lines.added === 0 && lines.removed === 0) return
        // A session from before the counter keeps null columns, and null plus a count stays null, so it never starts
        // from a partial count.
        yield* db
          .update(SessionTable)
          .set({
            lines_added: sql`${SessionTable.lines_added} + ${lines.added}`,
            lines_removed: sql`${SessionTable.lines_removed} + ${lines.removed}`,
            time_updated: sql`${SessionTable.time_updated}`,
          })
          .where(eq(SessionTable.id, event.data.sessionID))
          .run()
          .pipe(Effect.orDie)
      }),
    )
    yield* bus.project(SessionEvent.Tool.Failed, (event) => run(db, event))
    yield* bus.project(SessionEvent.Tool.Overridden, (event) => run(db, event))
    yield* bus.project(SessionEvent.Reasoning.Started, (event) => run(db, event))
    yield* bus.project(SessionEvent.Reasoning.Ended, (event) => run(db, event))
    yield* bus.project(SessionEvent.RetryScheduled, (event) => run(db, event))
    yield* bus.project(SessionEvent.Compaction.Started, (event) => run(db, event))
    yield* bus.project(SessionEvent.Compaction.Ended, (event) =>
      Effect.gen(function* () {
        yield* run(db, event)
        yield* InstructionState.advanceEpoch(db, event.data.sessionID, event.durable.seq)
      }),
    )
    yield* bus.project(SessionEvent.Compaction.Failed, (event) => run(db, event))
    yield* bus.project(SessionEvent.RevertEvent.Staged, (event) =>
      Effect.gen(function* () {
        const revert = event.data.revert
        yield* db
          .update(SessionTable)
          .set({
            revert: { ...revert, files: revert.files ? [...revert.files] : undefined },
            time_updated: event.created,
          })
          .where(eq(SessionTable.id, event.data.sessionID))
          .run()
          .pipe(Effect.orDie)
      }),
    )
    yield* bus.project(SessionEvent.RevertEvent.Cleared, (event) =>
      db
        .update(SessionTable)
        .set({ revert: null, time_updated: event.created })
        .where(eq(SessionTable.id, event.data.sessionID))
        .run()
        .pipe(Effect.orDie, Effect.asVoid),
    )
    yield* bus.project(SessionEvent.RevertEvent.Committed, (event) =>
      Effect.gen(function* () {
        const boundary = yield* db
          .select({ seq: SessionMessageTable.seq })
          .from(SessionMessageTable)
          .where(
            and(eq(SessionMessageTable.session_id, event.data.sessionID), eq(SessionMessageTable.id, event.data.to)),
          )
          .get()
          .pipe(Effect.orDie)
        if (!boundary) return yield* Effect.die(new Error(`Revert boundary message not found: ${event.data.to}`))
        // A revert leaves the session in the folder it is in, so the record of each move stays: it is what tells which
        // folder an earlier step ran in, and so which snapshot repository holds its trees.
        yield* db
          .delete(SessionMessageTable)
          .where(
            and(
              eq(SessionMessageTable.session_id, event.data.sessionID),
              gte(SessionMessageTable.seq, boundary.seq),
              ne(SessionMessageTable.type, "location-switched"),
            ),
          )
          .run()
          .pipe(Effect.orDie)
        // A person's pending prompts, compactions and moves outlive the rewind, as a queue does; only the notices that
        // the rewound work left waiting go with it.
        yield* db
          .delete(SessionInboxTable)
          .where(
            and(
              eq(SessionInboxTable.session_id, event.data.sessionID),
              gte(SessionInboxTable.enqueued_seq, boundary.seq),
              eq(SessionInboxTable.type, "synthetic"),
            ),
          )
          .run()
          .pipe(Effect.orDie)
        yield* db
          .update(SessionTable)
          .set({ revert: null, time_updated: event.created })
          .where(eq(SessionTable.id, event.data.sessionID))
          .run()
          .pipe(Effect.orDie)
        yield* InstructionState.reset(db, event.data.sessionID)
      }),
    )
    yield* bus
      .subscribe([
        SessionEvent.Step.Ended,
        SessionEvent.Step.Failed,
        SessionEvent.UsageRecorded,
        SessionEvent.SideQueryRecorded,
      ])
      .pipe(
        Stream.runForEach((event) => {
          if (
            event.type === SessionEvent.Step.Failed.type &&
            (event.data.cost === undefined || event.data.tokens === undefined)
          )
            return Effect.void
          return publishSessionUsage(db, bus, event.data.sessionID)
        }),
        Effect.forkScoped({ startImmediately: true }),
      )
  }),
)

export const node = makeGlobalNode({ name: "session-projector", layer, deps: [Bus.node, Database.node] })
