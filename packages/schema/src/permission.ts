export * as Permission from "./permission.js"

import { Schema } from "effect"
import { FileDiff } from "./file-diff.js"
import { optional } from "./schema.js"
import { ephemeral, inventory } from "./event.js"
import { ascending } from "./identifier.js"
import { SessionID } from "./session-id.js"
import { statics } from "./schema.js"

export const ID = Schema.String.check(Schema.isStartsWith("per")).pipe(
  Schema.brand("Permission.ID"),
  statics((schema) => ({ create: (id?: string) => schema.make(id ?? "per_" + ascending()) })),
)
export type ID = typeof ID.Type

export const Source = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("tool"),
    messageID: Schema.String,
    id: Schema.String,
  }),
]).annotate({ identifier: "Permission.Source" })
export type Source = typeof Source.Type

export const Mode = Schema.Literals(["default", "accept-edits", "plan", "bypass", "dont-ask", "auto"]).annotate({
  identifier: "Permission.Mode",
  description:
    "How permission requests are decided: default asks, accept-edits allows file edits, plan is read-only, bypass allows everything, dont-ask refuses what would be asked, auto lets a classifier decide",
})
export type Mode = typeof Mode.Type

const RequestFields = {
  sessionID: SessionID,
  action: Schema.String,
  resources: Schema.Array(Schema.String),
  save: Schema.Array(Schema.String).pipe(optional),
  metadata: Schema.Record(Schema.String, Schema.Unknown).pipe(optional),
  source: Source.pipe(optional),
  message: Schema.String.pipe(optional),
  // Set on an Edit or Write question: a person may answer it once with their own version of the file instead of the
  // proposal. The server keeps the text it read, so the reply carries only the new content.
  revisable: Schema.Boolean.pipe(optional),
  // The mode the session was in when the question was asked. A server older than this field leaves it out, and a client
  // reads its absence as not known, never as a mode.
  mode: Mode.pipe(optional),
}

export const Request = Schema.Struct({
  id: ID,
  ...RequestFields,
}).annotate({ identifier: "Permission.Request" })
export interface Request extends Schema.Schema.Type<typeof Request> {}

export const ModeSource = Schema.Literals(["create", "config", "api", "tool", "policy", "revert"]).annotate({
  identifier: "Permission.ModeSource",
  description:
    "Who selected a permission mode: the request that created the session, the config it started from, a client, a tool, organization policy, or the server undoing a run's selection",
})
export type ModeSource = typeof ModeSource.Type

/**
 * A mode that cannot be used now. `reason` is `environment`, `managed`, `not_allowed` or `unsupported` today; it decodes
 * as any string, so a reason added by a newer server still reaches an older client. `message` is the server's own text.
 */
export class ModeUnavailableError extends Schema.TaggedError<ModeUnavailableError>()(
  "PermissionMode.UnavailableError",
  {
    mode: Mode,
    reason: Schema.String,
    message: Schema.String,
  },
) {}

/** A mode a selection would refuse now, with the reason and the server's text, as `ModeUnavailableError` gives them. */
export const ModeRefusal = Schema.Struct({
  mode: Mode,
  reason: Schema.String,
  message: Schema.String,
}).annotate({ identifier: "Permission.ModeRefusal" })
export interface ModeRefusal extends Schema.Schema.Type<typeof ModeRefusal> {}

export const ModeState = Schema.Struct({
  /** The mode in force: the root session's, and plan while the root runs as the plan agent. */
  mode: Mode,
  /** The top-level session whose mode applies. */
  root: SessionID,
  /** Whether bypass has been made available to the session. `available` says whether a selection would take it now. */
  allow_bypass: Schema.Boolean,
  /** Set when the configured starting mode could not be used, so the session started in default. */
  notice: Schema.String.pipe(optional),
  /** The modes a selection would accept now, in the order a client cycles through them. Read again on each request. */
  available: Schema.Array(Mode),
  /** Every other mode, in the same order, with why a selection would refuse it now. */
  unavailable: Schema.Array(ModeRefusal),
}).annotate({ identifier: "Permission.ModeState" })
export interface ModeState extends Schema.Schema.Type<typeof ModeState> {}

export const Reply = Schema.Literals(["once", "always", "reject"]).annotate({ identifier: "Permission.Reply" })
export type Reply = typeof Reply.Type

const Asked = ephemeral({ type: "permission.asked", schema: Request.fields })
const Replied = ephemeral({
  type: "permission.replied",
  schema: {
    sessionID: SessionID,
    requestID: ID,
    reply: Reply,
    // Present when the person answered with their own version: the diff the server approved, from the file as the
    // question read it to that version, at the place the question named. It is what the tool then writes.
    files: Schema.Array(Schema.Struct({ ...FileDiff.Info.fields, place: Schema.String })).pipe(optional),
  },
})
export const Event = { Asked, Replied, Definitions: inventory(Asked, Replied) }

export const Effect = Schema.Literals(["allow", "deny", "ask"]).annotate({ identifier: "Permission.Effect" })
export type Effect = typeof Effect.Type

/**
 * Where a rule came from, as the server's own loaders set it. It lives in memory only: a stored session or a saved
 * approval keeps none, and every door that reads rules from outside the server drops the one a rule brings and sets its
 * own, so no document, file or client can give a rule one of Orbit's marks.
 */
export const Origin = Schema.Struct({
  /** Orbit's own built-in rule, an agent's entry, a config document's top-level list, a managed file, a session, or a saved approval. */
  source: Schema.Literals(["builtin", "agent", "config", "managed", "session", "saved"]),
  /** The config scope of the document the rule was read from. */
  scope: Schema.String.pipe(optional),
  /** The absolute path of the document the rule was read from, when there is one. */
  document: Schema.String.pipe(optional),
  /** How the rule is written. Absent means the legacy wildcard syntax. */
  syntax: Schema.Literals(["legacy", "native"]).pipe(optional),
  /** A rule that Orbit makes for its own purposes, which changes what the rule may decide. */
  mark: Schema.Literals([
    "own-folder",
    "mode",
    "default-ask",
    "scratchpad",
    "tool-output",
    "memory",
    "plan-folder",
    "posture",
    "working",
  ]).pipe(optional),
  /**
   * The folders a marked allow is held to: those a scratchpad or tool-output allow may be cut to, and those that a cut
   * allow or a memory allow names, each as spelled and as the disk has it.
   */
  folders: Schema.Array(Schema.String).pipe(optional),
}).annotate({ identifier: "Permission.Origin" })
export interface Origin extends Schema.Schema.Type<typeof Origin> {}

export interface Rule extends Schema.Schema.Type<typeof Rule> {}
export const Rule = Schema.Struct({
  action: Schema.String,
  resource: Schema.String,
  effect: Effect,
  origin: Origin.pipe(optional),
}).annotate({ identifier: "Permission.Rule" })

export const Ruleset = Schema.Array(Rule).annotate({ identifier: "Permission.Ruleset" })
export type Ruleset = typeof Ruleset.Type

/** `rules` with only their action, resource and effect: what a session keeps of the rules it is given. */
export const written = (rules: Ruleset): Rule[] =>
  rules.map((rule) => ({ action: rule.action, resource: rule.resource, effect: rule.effect }))

/** `rules` as one loader read them: each keeps its action, resource and effect, and takes `origin` in place of any it had. */
export const stamp = (rules: Ruleset, origin: Origin): Rule[] => written(rules).map((rule) => ({ ...rule, origin }))
