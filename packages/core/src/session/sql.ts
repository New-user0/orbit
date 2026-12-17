import { sqliteTable, text, integer, index, primaryKey, real, uniqueIndex } from "drizzle-orm/sqlite-core"
import { sql } from "drizzle-orm"
import { absoluteArrayColumn, directoryColumn, pathColumn } from "../database/path.js"
import { ProjectTable } from "../project/sql.js"
import type { SessionMessage } from "./message.js"
import type { SessionInbox } from "./inbox.js"
import type { FileDiff } from "@orbit/schema/file-diff"
import type { Permission } from "@orbit/schema/permission"
import type { Project } from "@orbit/schema/project"
import type { SessionSchema } from "./schema.js"
import type { Workspace } from "@orbit/schema/workspace"
import { Timestamps } from "../database/schema.sql.js"
import type { Instruction } from "@orbit/schema/instruction"
import type { Session } from "@orbit/schema/session"
import type { SessionEvent } from "@orbit/schema/session-event"
import type { CompactionPayload, MovePayload, SyntheticPayload, UserPayload } from "@orbit/schema/session-inbox"
import type { RevertV1 } from "@orbit/schema/session-revert"
import type { Schema } from "effect"

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
type SessionMessageData = DistributiveOmit<(typeof SessionMessage.Info)["Encoded"], "type" | "id">

export const SessionTable = sqliteTable(
  "session_v2",
  {
    id: text().$type<SessionSchema.ID>().primaryKey(),
    project_id: text()
      .$type<Project.ID>()
      .notNull()
      .references(() => ProjectTable.id, { onDelete: "cascade" }),
    workspace_id: text().$type<Workspace.ID>(),
    parent_id: text().$type<SessionSchema.ID>(),
    fork_session_id: text().$type<SessionSchema.ID>(),
    fork_boundary: text({ mode: "json" }).$type<Session.ForkBoundary>(),
    slug: text().notNull(),
    directory: directoryColumn().notNull(),
    path: pathColumn(),
    title: text(),
    version: text().notNull(),
    share_url: text(),
    summary_additions: integer(),
    summary_deletions: integer(),
    /** Lines the edit tools added and removed over the session's life; null for a session from before they were counted. */
    lines_added: integer(),
    lines_removed: integer(),
    summary_files: integer(),
    summary_diffs: text({ mode: "json" }).$type<FileDiff.LegacyInfo[]>(),
    metadata: text({ mode: "json" }).$type<Session.Metadata>(),
    cost: real().notNull().default(0),
    tokens_input: integer().notNull().default(0),
    tokens_output: integer().notNull().default(0),
    tokens_reasoning: integer().notNull().default(0),
    tokens_cache_read: integer().notNull().default(0),
    tokens_cache_write: integer().notNull().default(0),
    revert: text({ mode: "json" }).$type<Session.Revert | RevertV1>(),
    permission: text({ mode: "json" }).$type<Permission.Ruleset>(),
    /** The selected mode as written, which may be one this build does not know; null is default. */
    permission_mode: text(),
    /** Whether bypass may be selected; null is false. */
    allow_bypass: integer({ mode: "boolean" }),
    /**
     * What undoing a run's selection returns to, while one is armed: its restore target, `back`, the agent the session
     * ran as when the run armed (null when no event named it), `moved`, whether the agent switched after the run's
     * latest selection, and `owner`, the server process that armed it (`PermissionMode.Boot`).
     */
    permission_run: text({ mode: "json" }).$type<
      NonNullable<SessionEvent.PermissionModeSelected["data"]["restore"]> & {
        readonly back?: string | null
        readonly moved: boolean
        readonly owner?: string
      }
    >(),
    /** A top-level session's own working directories (`session.directories.updated`); null is none. */
    directories: absoluteArrayColumn(),
    agent: text(),
    model: text({ mode: "json" }).$type<{
      id: string
      providerID: string
      variant?: string
    }>(),
    ...Timestamps,
    time_idle: integer(),
    time_viewed: integer(),
    idle_outcome: text().$type<NonNullable<Session.Info["outcome"]>>(),
    time_compacting: integer(),
    time_archived: integer(),
    /** The execution claim timestamp (historical column name; see SessionStore.claim). */
    time_suspended: integer(),
    resume_attempts: integer().notNull().default(0),
    /**
     * The sequence of the Session's newest message when the start counted its latest resume (SessionStore.countResume),
     * or -1 when it had none. The recovered drain reads the turn as it stood at that point to decide where it enters
     * and whether the stop left it mid-work (SessionRunner's turnState); a turn that a later delivery begins, such as a
     * queued prompt, starts after it.
     */
    resume_seq: integer().notNull().default(-1),
  },
  (table) => [
    index("session_v2_project_idx").on(table.project_id),
    index("session_v2_workspace_idx").on(table.workspace_id),
    index("session_v2_parent_idx").on(table.parent_id),
    index("session_v2_time_suspended_idx")
      .on(table.time_suspended)
      .where(sql`${table.time_suspended} is not null`),
  ],
)

export const SessionMessageTable = sqliteTable(
  "session_message",
  {
    id: text().$type<SessionMessage.ID>().primaryKey(),
    session_id: text()
      .$type<SessionSchema.ID>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    type: text().$type<SessionMessage.Type>().notNull(),
    seq: integer().notNull(),
    ...Timestamps,
    data: text({ mode: "json" }).notNull().$type<SessionMessageData>(),
  },
  (table) => [
    uniqueIndex("session_message_session_seq_idx").on(table.session_id, table.seq),
    index("session_message_session_type_seq_idx").on(table.session_id, table.type, table.seq),
    index("session_message_session_time_created_id_idx").on(table.session_id, table.time_created, table.id),
    index("session_message_time_created_idx").on(table.time_created),
  ],
)

export const SessionPendingTable = sqliteTable(
  "session_pending",
  {
    id: text().$type<SessionMessage.ID>().primaryKey(),
    session_id: text()
      .$type<SessionSchema.ID>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    type: text().$type<SessionInbox.Info["type"]>().notNull(),
    data: text({ mode: "json" }).$type<UserPayload | SyntheticPayload | Record<string, never>>().notNull(),
    delivery: text().$type<SessionInbox.Delivery>(),
    admitted_seq: integer().notNull(),
    time_created: integer()
      .notNull()
      .$default(() => Date.now()),
  },
  (table) => [
    index("session_pending_session_delivery_seq_idx").on(table.session_id, table.delivery, table.admitted_seq),
    uniqueIndex("session_pending_session_compaction_idx")
      .on(table.session_id)
      .where(sql`${table.type} = 'compaction'`),
    uniqueIndex("session_pending_session_admitted_seq_idx").on(table.session_id, table.admitted_seq),
  ],
)

export const SessionInboxTable = sqliteTable(
  "session_inbox",
  {
    id: text().$type<SessionMessage.ID>().primaryKey(),
    session_id: text()
      .$type<SessionSchema.ID>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    type: text().$type<SessionInbox.Info["type"]>().notNull(),
    payload: text({ mode: "json" }).$type<UserPayload | SyntheticPayload | CompactionPayload | MovePayload>().notNull(),
    delivery: text().$type<SessionInbox.Delivery>().notNull(),
    enqueued_seq: integer().notNull(),
    time_created: integer()
      .notNull()
      .$default(() => Date.now()),
  },
  (table) => [
    index("session_inbox_session_delivery_seq_idx").on(table.session_id, table.delivery, table.enqueued_seq),
    uniqueIndex("session_inbox_session_enqueued_seq_idx").on(table.session_id, table.enqueued_seq),
  ],
)

/**
 * What a Session spent on compaction, titles and other side queries, kept by the projector so that turn limits and
 * stats do not depend on the optional event log (`Bus` persists events only when asked to, which CLI servers do not).
 */
export const SessionUsageTable = sqliteTable(
  "session_usage",
  {
    session_id: text()
      .$type<SessionSchema.ID>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    seq: integer().notNull(),
    time_created: integer().notNull(),
    kind: text().$type<"usage" | "side_query">().notNull(),
    source: text().notNull(),
    cost: real().notNull(),
    tokens_input: integer().notNull(),
    tokens_output: integer().notNull(),
    tokens_reasoning: integer().notNull(),
    tokens_cache_read: integer().notNull(),
    tokens_cache_write: integer().notNull(),
    /** The model the call used; null on records written before they named it. */
    provider_id: text(),
    model_id: text(),
  },
  (table) => [
    primaryKey({ columns: [table.session_id, table.seq] }),
    index("session_usage_time_idx").on(table.time_created),
  ],
)

/**
 * The one-shot calls charged to a Session that were sent and have recorded nothing yet (`SessionEvent.CallSent`), each
 * with the estimate it records if it never ends. A row is removed in the commit that records what the call spent.
 */
export const SessionCallTable = sqliteTable(
  "session_call",
  {
    id: text().primaryKey(),
    session_id: text()
      .$type<SessionSchema.ID>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    seq: integer().notNull(),
    kind: text().$type<"title" | "side_query">().notNull(),
    purpose: text().notNull(),
    provider_id: text().notNull(),
    model_id: text().notNull(),
    cost: real().notNull(),
    tokens_input: integer().notNull(),
    tokens_output: integer().notNull(),
    tokens_reasoning: integer().notNull(),
    tokens_cache_read: integer().notNull(),
    tokens_cache_write: integer().notNull(),
  },
  (table) => [index("session_call_session_idx").on(table.session_id)],
)

/**
 * The stats of the sessions that retention removed (`SessionRetention`), so that `orb stats` keeps their history after
 * the messages are gone. One row per session, 15-minute bucket, kind and key: every real time zone is a whole number of
 * quarter hours from UTC, so a bucket never straddles a local day. It outlives its session, so it has no foreign key.
 */
export const SessionStatsArchiveTable = sqliteTable(
  "session_stats_archive",
  {
    id: integer().primaryKey({ autoIncrement: true }),
    session_id: text().$type<SessionSchema.ID>().notNull(),
    project_id: text().$type<Project.ID>().notNull(),
    subagent: integer({ mode: "boolean" }).notNull(),
    bucket: integer().notNull(),
    kind: text().$type<"user" | "step" | "tool" | "usage">().notNull(),
    provider_id: text(),
    model_id: text(),
    variant: text(),
    name: text(),
    status: text(),
    count: integer().notNull(),
    cost: real().notNull(),
    tokens_input: integer().notNull(),
    tokens_output: integer().notNull(),
    tokens_reasoning: integer().notNull(),
    tokens_cache_read: integer().notNull(),
    tokens_cache_write: integer().notNull(),
  },
  (table) => [
    index("session_stats_archive_session_idx").on(table.session_id),
    index("session_stats_archive_bucket_idx").on(table.bucket),
  ],
)

/**
 * The IDs of the sessions this database removed (`SessionRetention`). Their saved-result and scratchpad folders lie under
 * roots that every database on the machine shares (each channel and `ORBIT_DB` has its own), so retention removes only a
 * folder named here and never one that another database's session may still use. A row goes once neither root holds a
 * folder of its name. It outlives its session, so it has no foreign key.
 */
export const SessionRemovedTable = sqliteTable("session_removed", {
  id: text().$type<SessionSchema.ID>().primaryKey(),
})

/**
 * When each user input was admitted, kept after the input leaves the inbox: a turn limit binds a subagent to the turn
 * that admitted its prompt, and the delivered message only records the delivery time. Cancelled inputs are removed.
 */
export const SessionAdmissionTable = sqliteTable(
  "session_admission",
  {
    id: text().$type<SessionMessage.ID>().primaryKey(),
    session_id: text()
      .$type<SessionSchema.ID>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    time_created: integer().notNull(),
  },
  (table) => [index("session_admission_session_idx").on(table.session_id, table.time_created)],
)

export const InstructionEntryTable = sqliteTable(
  "instruction_entry",
  {
    session_id: text()
      .$type<SessionSchema.ID>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    key: text().notNull(),
    value: text({ mode: "json" }).$type<Schema.Json>(),
    removed: integer({ mode: "boolean" }).notNull().default(false),
    ...Timestamps,
  },
  (table) => [primaryKey({ columns: [table.session_id, table.key] })],
)

export const InstructionBlobTable = sqliteTable("instruction_blob", {
  hash: text().$type<Instruction.Hash>().primaryKey(),
  value: text({ mode: "json" }).$type<Schema.Json>(),
})

export const InstructionStateTable = sqliteTable("instruction_state", {
  session_id: text()
    .$type<SessionSchema.ID>()
    .primaryKey()
    .references(() => SessionTable.id, { onDelete: "cascade" }),
  epoch_start: integer().notNull(),
  through_seq: integer().notNull(),
  initial_values: text({ mode: "json" }).notNull().$type<Instruction.Values>(),
  current_values: text({ mode: "json" }).notNull().$type<Instruction.Values>(),
})
