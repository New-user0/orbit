export * as Permission from "./permission.js"

import { makeLocationNode } from "@orbit/util/effect/app-node"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import path from "path"
import { Context, Deferred, Effect, Exit, Layer, Schema, Stream } from "effect"
import { Permission } from "@orbit/schema/permission"
import { Bus } from "./bus.js"
import { Location } from "./location.js"
import { Agent } from "./agent.js"
import { SessionErrors } from "./session/error.js"
import { SessionEvent } from "./session/event.js"
import { SessionSchema } from "./session/schema.js"
import { SessionScratchpad } from "./session/scratchpad.js"
import { SessionStore } from "./session/store.js"
import { ToolNames } from "./tool/names.js"
import { PermissionMatch } from "./permission/match.js"
import { PathRules } from "./permission/rules.js"
import { PermissionNative } from "./permission/native.js"
import { PermissionMode } from "./permission/mode.js"
import { PermissionWitness } from "./permission/witness.js"
import { PermissionPolicy } from "./permission/policy.js"
import { PermissionSaved } from "./permission/saved.js"
import { PluginHooks } from "./plugin/hooks.js"
import { ManagedNetwork } from "./managed-network.js"
import { ManagedPolicy } from "./managed-policy.js"
import { ToolCurrentCall } from "./tool/current-call.js"
import { MemoryStore } from "./memory/store.js"
import { Bom } from "@orbit/util/bom"
import { plain } from "@orbit/util/plain"
import { fileDiff } from "./tool/plugin/file-diff.js"
import { MemoryTeam } from "./memory/team.js"
import { MemoryAgent } from "./memory/agent.js"
import { WorkingDirectories } from "./working-directories.js"
import { ShellSelect } from "./shell/select.js"

const PermissionEffect = Permission.Effect
export { PermissionEffect as Effect }
export { Origin, Rule, Ruleset, stamp, written } from "@orbit/schema/permission"
export { actionMatches, evaluate, hiddenBy, isFallthrough, merge, type Hidden } from "./permission/match.js"
const missingAgentPermissions: Permission.Ruleset = [{ action: "*", resource: "*", effect: "deny" }]

export const ID = Permission.ID
export type ID = typeof ID.Type

export const Source = Permission.Source
export type Source = typeof Source.Type

const RequestFields = {
  sessionID: Permission.Request.fields.sessionID,
  action: Permission.Request.fields.action,
  resources: Permission.Request.fields.resources,
  save: Permission.Request.fields.save,
  metadata: Permission.Request.fields.metadata,
  source: Permission.Request.fields.source,
}

export const Request = Permission.Request
export type Request = typeof Request.Type

export const Reply = Permission.Reply
export type Reply = typeof Reply.Type

export const AssertInput = Schema.Struct({
  id: ID.pipe(Schema.optional),
  ...RequestFields,
  // Other spellings of a resource that rules may be written against, keyed by that resource. They steer evaluation
  // only: they stay off the public Request and never widen what an "always" reply saves. An alias belongs to its own
  // resource and no other, so a resource without aliases is never lifted by a rule that only an alias of another
  // resource matches.
  aliases: Schema.Record(Schema.String, Schema.Array(Schema.String)).pipe(Schema.optional),
  // Resources that are where a link in a project that is not trusted leads out to. The allows that Orbit gives every
  // agent for its own folders (`Agent.folders`) do not decide them, only the person's own rules and approvals do. They
  // stay off the public Request.
  escaped: Schema.Array(Schema.String).pipe(Schema.optional),
  // Where each resource really leads once its links are followed, keyed by that resource, in a project that is trusted.
  // They steer evaluation only and stay off the public Request: a deny or an ask that matches such a place applies to the
  // resource, and an allow that matches only such a place never does.
  leads: Schema.Record(Schema.String, Schema.Array(Schema.String)).pipe(Schema.optional),
  // Set on the deny-only checks a shell command makes for the files it names: the rules that a mode puts on an agent
  // (`Agent.modeRule`) do not apply to them, since the mode asks about the command itself.
  probe: Schema.Boolean.pipe(Schema.optional),
  // Set on the folder question a shell command asks for the places it names (`ShellGuard.prepare`). The memory folder is
  // prompt-free for the file tools only, so a command that reaches into it is asked about as it would be anywhere else.
  // It stays off the public Request.
  shell: Schema.Boolean.pipe(Schema.optional),
  // Set on a shell command that runs in PowerShell, whose rules ignore case on every platform and which a native
  // `PowerShell` rule names. It stays off the public Request.
  powershell: Schema.Boolean.pipe(Schema.optional),
  // The server and tool of an MCP call, each cleaned as the action's parts are, which a native `mcp__server__tool` rule
  // names: two servers can share the joined action (`a` with `b_c`, `a_b` with `c`). It stays off the public Request.
  mcp: Schema.Struct({ server: Schema.String, tool: Schema.String }).pipe(Schema.optional),
  // The registry name of the tool whose own question this is, which a native rule naming that tool decides beside the
  // rules of the action: Write, Patch and NotebookEdit ask as Edit, Workflow as Agent and LSP as Read. Taken from the
  // call that asks (`CallTool`) when its action is the one the call's tool asks under. It stays off the public Request.
  tool: Schema.String.pipe(Schema.optional),
  // The file an Edit or Write question is about, as the tool read it before asking (`text` without its byte order mark),
  // with the name and place its preview shows. Its presence makes the question revisable: a person may answer it once
  // with their own version, which the server diffs against `text` and hands back to the tool (class 8). It stays off the
  // public Request.
  original: Schema.Struct({
    file: Schema.String,
    place: Schema.String,
    text: Schema.String,
    status: Schema.Literals(["added", "modified"]),
  }).pipe(Schema.optional),
  agent: Agent.ID.pipe(Schema.optional),
  // What the calling tool is, from its resolved traits. A mode lifts an ask only for a call that brings them and does not
  // need a person; a call that brings none gets the strict answer (class 7). A check made while a tool call runs and
  // that names none takes the call's own (`CallTraits`). They stay off the public Request.
  traits: Schema.Struct({
    readOnly: Schema.Boolean,
    requiresUserInteraction: Schema.Boolean,
    // The tool is an MCP server's.
    mcp: Schema.Boolean,
  }).pipe(Schema.optional),
  // Set by ShellGuard on a shell command whose every command is one of the file-system commands that accept-edits allows,
  // with arguments read before it runs, and every place it names inside the working directories. It stays off the public
  // Request.
  fileEdit: Schema.Boolean.pipe(Schema.optional),
  // Set by ShellGuard on a shell command whose words it cannot place: a folder change or code it runs is in a construct
  // whose order or folder Orbit does not model (`ShellGuard.Facts.unplaced`). Its first resource is the whole text. The
  // owner's rule of 14 Oct decides it: a deny of the whole text or a fragment denies; else an exact rule for the whole
  // text decides it; else an allow decides only when it is the tool's own (`*`, no specifier), and the ask that remains
  // is the question nobody wrote, which bypass lifts and a prefix allow does not. Its question offers no "always". It
  // stays off the public Request.
  unplaced: Schema.Boolean.pipe(Schema.optional),
  // Set by ShellGuard on a deny-only check (`probe`) whose resources are relative words of a shell command that may open
  // them from a folder that cannot be told. A deny meets such a word as a trailing path: one that denies a place ending
  // in the word's parts (a deny of `repo/plain/s.txt` meets `s.txt` and `plain/s.txt`). It stays off the public Request.
  trailing: Schema.Boolean.pipe(Schema.optional),
  // Set by ShellGuard on a deny-only check of fragments from any shell command. A fragment must name a place
  // covered by a Read or Edit deny, even if the command only mentions it. It stays off the public Request.
  named: Schema.Boolean.pipe(Schema.optional),
  // Set by ShellGuard beside a `named` check of real places: the fragment of the command each resource is the real place
  // of, which a refusal names. It stays off the public Request.
  spelled: Schema.Array(Schema.String).pipe(Schema.optional),
  // Set by ShellGuard on a deny-only check whose resources are shell words that are still wildcards once read (`s*`),
  // which the shell matches against the disk. A deny meets such a word where it could name a file the deny names: each
  // wildcard part is filled with a name that both the word and the deny's part name (`PermissionWitness`). It stays off
  // the public Request.
  glob: Schema.Boolean.pipe(Schema.optional),
  // Set by ShellGuard on a deny-only check with no resources, made when a shell command names more places than it may
  // look up on the disk. Any Read or Edit deny of its action that names a place then refuses the command, in every mode,
  // since the real places of its words are not all known; with none it decides nothing. It stays off the public Request.
  crowded: Schema.Boolean.pipe(Schema.optional),
}).annotate({ identifier: "Permission.AssertInput" })
export type AssertInput = typeof AssertInput.Type
export type Traits = NonNullable<AssertInput["traits"]>

/**
 * The traits of the tool call executing in this fiber, which the tool runtime sets once it has resolved them, for the
 * checks the call makes that name none of their own. Outside a tool call it is `undefined`.
 */
export const CallTraits = Context.Reference<Traits | undefined>("@orbit/Permission/CallTraits", {
  defaultValue: () => undefined,
})

/**
 * The tool whose call is executing in this fiber, by its registry name, and the action it puts its own question under
 * (its `asks` option, its `permission` option, or its name), which the registry sets around the call. Outside a tool call
 * it is `undefined`.
 */
export const CallTool = Context.Reference<{ readonly name: string; readonly action: string } | undefined>(
  "@orbit/Permission/CallTool",
  { defaultValue: () => undefined },
)

/**
 * The working directories that accept-edits lets a call change files in, out of the folders given (the session folder
 * and the project's worktree, as written or as the disk has them). A folder that is the root of a drive is none, since it
 * would hold every place on that drive. Permission and ShellGuard both decide with this, so a file tool and the shell get
 * the same answer for one place (class 3).
 */
export const workingDirectories = (folders: ReadonlyArray<string>) =>
  folders.filter((folder) => folder !== path.parse(folder).root)

/** What a refusal in don't-ask mode says, which the model reads as the tool's output. */
export const dontAskMessage = (action: string) =>
  `Not run: this session is in don't-ask mode, which refuses every call that would need approval, and this ${action} call would. Do without it, or ask the person to allow it or to change the permission mode.`

export const ReplyInput = Schema.Struct({
  requestID: ID,
  reply: Reply,
  message: Schema.String.pipe(Schema.optional),
  // The person's own version of the file for a revisable question, given only with a "once" reply.
  content: Schema.String.pipe(Schema.optional),
}).annotate({ identifier: "Permission.ReplyInput" })
export type ReplyInput = typeof ReplyInput.Type

/** What a person approved instead of the proposal: the whole new text of the file, without a byte order mark. */
export interface Revision {
  readonly content: string
}

export const AskResult = Schema.Struct({
  id: ID,
  effect: Permission.Effect,
}).annotate({ identifier: "Permission.AskResult" })
export type AskResult = typeof AskResult.Type

export { Event } from "@orbit/schema/permission"

export class DeclinedError extends Schema.TaggedError<DeclinedError>()("Permission.DeclinedError", {}) {}

export class CorrectedError extends Schema.TaggedError<CorrectedError>()("Permission.CorrectedError", {
  feedback: Schema.String,
}) {}

export class BlockedError extends Schema.TaggedError<BlockedError>()("Permission.BlockedError", {
  rules: Permission.Ruleset,
  permission: Schema.String,
  resources: Schema.Array(Schema.String),
  reason: Schema.String.pipe(Schema.optional),
}) {
  override get message() {
    return this.reason ?? `Permission denied: ${this.permission}`
  }
}

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("Permission.NotFoundError", {
  requestID: ID,
}) {}

// A reply whose revised content the question cannot take. The question stays pending for another reply.
export class RevisionError extends Schema.TaggedError<RevisionError>()("Permission.RevisionError", {
  requestID: ID,
  reason: Schema.String,
}) {
  override get message() {
    return this.reason
  }
}

export type Error = BlockedError | CorrectedError

// For a shell command Orbit cannot place (`AssertInput.unplaced`), an allow decides only when it is the tool's own, with
// no specifier (`Bash` or `shell`, and the built-in `* *` that names every tool), or when it names the whole text
// exactly (a rule, a saved grant or a session's approval of that command). A prefix allow (`Bash(git *)`) is set aside,
// so what it would have allowed is the question nobody wrote, which bypass lifts (the owner's rule of 14 Oct).
function placeable(input: Whole, rule: Permission.Rule) {
  return input.unplaced !== true || rule.effect !== "allow" || rule.resource === "*" || exact(input, rule)
}

// For a shell command Orbit cannot place, a rule that names its whole text exactly (the first resource) decides it
// alone; otherwise every resource's decision counts.
function exactly<A extends Permission.Rule | undefined>(input: Whole, decisions: A[]) {
  const first = decisions[0]
  return input.unplaced === true && first !== undefined && exact(input, first) ? [first] : decisions
}

type Whole = Pick<AssertInput, "unplaced" | "resources" | "powershell" | "mcp" | "tool">

// Whether `rule` names the whole text of a shell request exactly: a legacy rule whose pattern is the text, or a native
// one with no wildcard (`*` that is not escaped, which `prefix:*` and a trailing ` *` hold) that meets it.
function exact(input: Whole, rule: Permission.Rule) {
  const whole = input.resources[0]
  if (whole === undefined) return false
  if (rule.origin?.syntax !== "native") return rule.resource === whole
  return !/(?<!\\)\*/.test(rule.resource.replaceAll("\\\\", "")) && PermissionNative.content(rule, whole, factsOf(input))
}

// The parts of a relative shell word that name a file wherever it is opened from: those after its last `..`, without
// `.` and empty parts.
function trailingParts(word: string) {
  const parts = word.split(process.platform === "win32" ? /[\\/]/ : "/")
  return parts.slice(parts.lastIndexOf("..") + 1).filter((part) => part !== "" && part !== ".")
}

// The coordinator's decisions of 16 Dec after review rounds 20 and 21: both separators alike on every host, and only the
// tails of at most `limit` parts, the longest place a deny names. A rule part lines up only with one of a tail's last
// parts, and its samples stand for the parts before them, so a longer tail meets no deny a shorter one does not, and the
// work stays linear in the fragment.
function fragmentTails(fragment: string, limit: number) {
  const word = fragment.replaceAll("\\", "/")
  const parts = trailingParts(word)
  const tails = Array.from({ length: Math.min(limit, parts.length) }, (_, index) => parts.slice(parts.length - index - 1))
  const dashes = /^-+/.exec(word)?.[0].length
  if (!dashes) return tails
  const delimiter = word.search(/[:=]/)
  const value = delimiter >= 0 ? trailingParts(word.slice(delimiter + 1)) : []
  if (value.length <= limit) tails.push(value)
  // Glued options share every suffix after the first separator. A file name is at most `NAME_MAX` long, so a longer
  // suffix of the option names no file.
  const first = parts[0]
  if (!first || first !== word.split("/", 1)[0] || parts.length > limit) return tails
  const rest = parts.slice(1)
  const from = Math.max(dashes, first.length - NAME_MAX)
  return tails.concat(
    Array.from({ length: first.length - from }, (_, index) => first.slice(from + index))
      .filter((name) => name !== "." && name !== "..")
      .map((name) => [name, ...rest]),
  )
}

// The longest name of one file or folder on the file systems Orbit runs on (255 bytes, or UTF-16 units on NTFS).
const NAME_MAX = 255

// A shell command that changes how its program is found or loaded (a PATH, LD_*, DYLD_*, BASH_ENV, ENV or IFS assignment,
// or an `env` option) is lifted by a saved approval only when that approval is its exact text, so a grant saved for the
// program, or an `env *` saved earlier, does not lift the spellings matched below (class 8). Other spellings, such as a
// quoted assignment, are not matched and `env *` still lifts them (follow-up).
const STEERING = /(?:^|\s)(?:(?:PATH|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_\w*|BASH_ENV|ENV|IFS)=|env\s+(?:\S+\s+)*?-)/i

function steersProgram(action: string, resource: string) {
  return ToolNames.spellings(action).some((name) => name.toLowerCase() === "bash") && STEERING.test(resource)
}

export interface Interface {
  readonly close: Effect.Effect<void>
  readonly ask: (input: AssertInput) => Effect.Effect<AskResult, SessionErrors.NotFoundError>
  /**
   * Decides the input and, when it asks, waits for the answer. A revisable question (`original`) answered once with the
   * person's own version gives back that version; every other approval gives back nothing.
   */
  readonly assert: (input: AssertInput) => Effect.Effect<Revision | void, Error | SessionErrors.NotFoundError>
  /**
   * Decides the input without asking anyone: it creates no request, publishes nothing and runs no plugin hook, while the
   * configuration policies still refuse as their plugin's hook would. It says which stage decided and, when a rule did,
   * which rule, with its origin. A closed service denies at the `closed` stage. A hook that would turn the answer into
   * another is not seen here; `ask` and `assert` still run the hooks.
   */
  readonly check: (input: AssertInput) => Effect.Effect<Check, SessionErrors.NotFoundError>
  /**
   * Whether the native rules that name the input's tool (`Bash`, `Bash(cd:*)`, `PowerShell`, `Execute`), on their own,
   * deny or ask the input: every list and the managed rules, each left with only those rules, decided as `assert` decides
   * each resource. A call that would put no question of its own asks `input` then (`assert`), so a native rule that meets
   * it decides it, a whole-tool ask included: the registry for a tool that puts none (`Tool.Options.asks`), the shell
   * tool for a command that asks nothing (an assignment, a comment, a change of folder). A native allow, a native rule
   * the input does not meet, a legacy rule and a mode's rule never raise that question, so no other list's ask (a mode's,
   * a legacy whole ask, the fallthrough) reaches a call that no native rule decides. `input` is the question that call
   * puts then, built from the call's resolved values.
   */
  readonly nativelyAsked: (input: AssertInput) => Effect.Effect<boolean, SessionErrors.NotFoundError>
  /**
   * Whether `check` denies the input by the rules: a deny of a list of rules, a policy, a managed denied domain or a
   * managed rule. A refusal of don't-ask mode is not one, and a closed service denies nothing here. A caller that must
   * show several questions in a row asks it for every one of them first, so a deny anywhere stops the call before the
   * first question.
   */
  readonly denied: (input: AssertInput) => Effect.Effect<boolean, SessionErrors.NotFoundError>
  /** Whether `check` allows the input at once, with no question. */
  readonly allowed: (input: AssertInput) => Effect.Effect<boolean, SessionErrors.NotFoundError>
  /**
   * What one step of the session leaves out of what it offers the model: every tool, agent or skill that a list of rules
   * (the agent's own, each config document's, the session's), the managed rules or the managed rules for the agent deny
   * (`hiddenBy`), and every agent or skill that a configuration policy refuses by name. The rules are read once, so
   * every door of a step answers from one set of them, the old or the new, and a change made after that applies from the
   * next step; the policies are the ones in force when a listing asks. A call that names a hidden tool anyway is still
   * refused by `assert`.
   */
  readonly hidden: (
    sessionID: SessionSchema.ID,
    agent?: Agent.ID,
  ) => Effect.Effect<PermissionMatch.Hidden, SessionErrors.NotFoundError>
  /**
   * Called by a tool just before it puts a question of its own to the person (a form) outside any check of its call, as
   * WebSearch does to ask which provider may receive queries. Fails with a block naming don't-ask while the session's
   * top-level session is in don't-ask, as a check of a call that needs a person fails, so nothing is asked.
   */
  readonly consult: (input: {
    readonly sessionID: SessionSchema.ID
    readonly action: string
  }) => Effect.Effect<void, BlockedError | SessionErrors.NotFoundError>
  readonly reply: (input: ReplyInput) => Effect.Effect<void, NotFoundError | RevisionError>

  readonly get: (id: ID) => Effect.Effect<Request | undefined>
  readonly forSession: (sessionID: SessionSchema.ID) => Effect.Effect<ReadonlyArray<Request>>
  readonly list: () => Effect.Effect<ReadonlyArray<Request>>
  /** The tool call that was executing when a still-pending request was made, if one was. */
  readonly callOf: (id: ID) => Effect.Effect<ToolCurrentCall.Call | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@orbit/Permission") {}

/**
 * The stage of an evaluation that decided it, in the order they run: the service was closed; a list of rules denied (the
 * floor); a configuration policy refused; a managed denied domain refused; a managed rule decided; an ask that someone
 * wrote held; the rules allowed; a permission mode lifted an ask or refused one in don't-ask; or nothing decided and the
 * question nobody wrote stands.
 */
export type Stage =
  | "closed"
  | "floor"
  | "policy"
  | "network"
  | "managed"
  | "explicit-ask"
  | "allow"
  | "mode"
  | "default"

/** What `check` decided, the stage that decided it and, when a rule did, that rule. */
export interface Check {
  readonly effect: Permission.Effect
  readonly stage: Stage
  readonly rule?: Permission.Rule
  readonly message?: string
}

/** What one evaluation decided, the stage and rule that decided it, and, for an ask, the mode it was asked in. */
interface Result extends Check {
  readonly rules: Permission.Ruleset
  readonly mode?: Permission.Mode
  /** An ask that no grant lifts: one that someone wrote held over every allow, or a managed ask binds. */
  readonly lasting?: boolean
}

interface Pending {
  readonly request: Request
  readonly agent?: Agent.ID
  // Kept here rather than on the public Request so re-evaluating a pending request after an "always" reply sees them.
  readonly aliases?: AssertInput["aliases"]
  readonly escaped?: AssertInput["escaped"]
  readonly leads?: AssertInput["leads"]
  readonly shell?: AssertInput["shell"]
  readonly powershell?: AssertInput["powershell"]
  readonly mcp?: AssertInput["mcp"]
  readonly tool?: AssertInput["tool"]
  readonly original?: AssertInput["original"]
  readonly traits?: AssertInput["traits"]
  readonly fileEdit?: AssertInput["fileEdit"]
  readonly unplaced?: AssertInput["unplaced"]
  readonly deferred: Deferred.Deferred<Revision | void, DeclinedError | CorrectedError>
  // The tool call that was executing when the request was made, for deciding and explaining it. Never on the public Request.
  readonly call?: ToolCurrentCall.Call
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const location = yield* Location.Service
    const agents = yield* Agent.Service
    const sessions = yield* SessionStore.Service
    const saved = yield* PermissionSaved.Service
    const policy = yield* PermissionPolicy.Service
    const hooks = yield* PluginHooks.Service
    const managed = yield* ManagedPolicy.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const memory = yield* MemoryStore.Service
    const teams = yield* MemoryTeam.Service
    const agentMemory = yield* MemoryAgent.Service
    const modes = yield* PermissionMode.Reader
    const directories = yield* WorkingDirectories.Service
    const shells = yield* ShellSelect.Service
    // The session folder and the project's worktree as written and as the disk has them. A session reached through a link
    // gets real-path leads, so a lead is also written in the project's own spelling before rules are matched against it.
    const spelled = [location.directory, path.resolve(location.project.directory)]
    // Any failure keeps the spelled path, not only NotFound: `resolve` dies on a link loop, and a folder that cannot be
    // resolved must not stop the permission layer from starting.
    const realOf = (folder: string) =>
      fs.resolve(folder).pipe(
        Effect.map(FSUtil.normalizePath),
        Effect.catchCause(() => Effect.succeed(folder)),
      )
    const real = yield* Effect.forEach(spelled, realOf)
    // The working directories that accept-edits allows edits in: the session folder and the project's worktree, as written
    // and as the disk has them, less a folder that is the root of a drive (`workingDirectories`).
    const working = workingDirectories([...spelled, ...real])
    // Orbit's own folders as spelled and as the disk has them. An allow of Orbit's own is written for both, so a rule the
    // person wrote for the spelling (a deny on the linked config folder) must also decide a place named by its real path.
    // The temporary folder is not one of them: it is taken by its name (`Agent`), so a link another user planted at it
    // does not make the place it leads to a place in it, for the person's rules either (class 4).
    const orbitSpelled = [global.data, global.config].map((folder) => path.resolve(folder))
    const orbitReal = yield* Effect.forEach(orbitSpelled, realOf)
    // What the anchors of a native path rule stand for in this Location (`PathRules`).
    const anchors = { directory: location.directory, config: global.config, home: global.home }
    // A relative resource is a place under the session folder, never under the server's own working folder.
    const respelled = (action: string, resource: string) => {
      const canonical = ToolNames.canonical(action)
      if (canonical !== "external_directory" && canonical !== "Read" && canonical !== "Edit") return []
      const place = path.resolve(location.directory, resource)
      return orbitReal.flatMap((folder, index) => {
        const inside = path.relative(folder, place)
        return inside === "" || inside.startsWith("..") || path.isAbsolute(inside)
          ? []
          : [path.join(orbitSpelled[index]!, inside)]
      })
    }
    // The places a deny may name for a shell word whose folder cannot be told (`AssertInput.trailing`): the word from the
    // session folder, and for each deny of its action, the place the deny names with its last parts replaced by the
    // word's, so a deny of `repo/plain/s.txt` meets `s.txt` and `plain/s.txt`, one of `**/.env` meets `.env`, and one of
    // `secret/**` meets `a/b.txt` (the coordinator's decision of 12 Dec after review round 6 of permissions-3a-p2; the
    // last case from its test gate).
    //
    // The deny's place is filled in where its pattern does not name its own spelling (`x/[ab]/s.txt` names `x/a/s.txt`),
    // and a word that is still a wildcard (`AssertInput.glob`) has each wildcard part filled with a name that both it and
    // the deny's part it stands in for name (`s*` against `s.txt` is `s.txt`), so the deny's own matcher decides a place
    // the word could name (the decision after review round 7).
    const trailed = (input: Pick<AssertInput, "action" | "resources" | "powershell" | "mcp" | "tool" | "glob">, rules: Permission.Ruleset) => [
      ...new Set(
        input.resources.flatMap((word) => {
          const parts = trailingParts(word)
          if (parts.length === 0) return []
          return [
            filled(parts, [], input.glob === true).join("/"),
            ...denials(input, rules).flatMap((denial) => aligned(parts, denial, input)),
          ]
        }),
      ),
    ]
    // The places a deny may name for a shell word that is still a wildcard where its folder is known (`AssertInput.glob`
    // without `trailing`): the word with each wildcard part filled with a name that both it and the part of the deny's
    // place it stands against name, the parts read from the start up to the deny's first `**` and from the end after it.
    // A relative wildcard rule (`plain/**`) is read from the session folder, as the file tools name a place inside it, so
    // a word inside that folder is read from there for it (the coordinator's note after the gate on 207173b9); every
    // other deny, and a word outside it, from the root.
    const patterned = (input: Pick<AssertInput, "action" | "resources" | "powershell" | "mcp" | "tool">, rules: Permission.Ruleset) => [
      ...new Set(
        input.resources.flatMap((word) => {
          const place = path.resolve(location.directory, word)
          const inside = path.relative(location.directory, place)
          const rooted = place.replaceAll("\\", "/").split("/")
          const relative = inside.startsWith("..") || path.isAbsolute(inside) ? undefined : inside.replaceAll("\\", "/").split("/")
          return [
            filled(word.split("/"), [], true).join("/"),
            ...denials(input, rules).map((denial) => {
              const written = deniedPlace(denial.rule)
              const parts = path.isAbsolute(FSUtil.windowsPath(written)) || written.startsWith("~") ? rooted : (relative ?? rooted)
              const deep = denial.place.indexOf("**")
              const against = parts.map((_, at) =>
                deep === -1 || at < deep ? denial.place[at] : denial.place[denial.place.length - (parts.length - at)],
              )
              return filled(parts, against.map((part) => part && denial.pattern(part)), true).join("/")
            }),
          ]
        }),
      ),
    ]
    // Each deny of the input's action, with its place split into parts, how a part is read as a pattern in
    // `PermissionWitness`'s spelling, and a name the part names. A native path rule has `*`, `?` and classes; a wildcard
    // rule `*` and `?` alone; a literal rule none.
    const denials = (input: Pick<AssertInput, "action" | "powershell" | "mcp" | "tool">, rules: Permission.Ruleset) =>
      rules.flatMap((rule) => {
        if (rule.effect !== "deny" || !PermissionMatch.names(input.action, rule, factsOf(input))) return []
        const native = rule.origin?.syntax === "native" && ["Read", "Edit"].includes(ToolNames.canonical(rule.action))
        const literal = native && rule.resource.startsWith(PathRules.LITERAL)
        const pattern = (part: string) =>
          literal ? part.replace(/[*?[\\]/g, "\\$&") : native ? part : part.replace(/[[\\]/g, "\\$&")
        return [{ rule, place: deniedPlace(rule).split(/[\\/]/), sample: (part: string) => PermissionWitness.sample(pattern(part)), pattern }]
      })
    const literalPart = (part: string) => /[^*]/.test(part)
    // Replace each possible number of final parts. A trailing word can stand entirely under a wildcard folder.
    // A named fragment must overlap a literal part, even for a one-part legacy pattern such as *.env.
    const aligned = (
      parts: string[],
      denial: ReturnType<typeof denials>[number],
      input: Pick<AssertInput, "glob" | "named">,
      end = denial.place.length,
    ) =>
      parts.slice(0, end).flatMap((_, index) => {
        const place = denial.place
        const keep = end - index - 1
        if (keep < 1 && !(input.named && end === 1)) return []
        const replaced = place.slice(keep, end)
        const against = parts.map((_, at) => replaced[replaced.length - (parts.length - at)])
        if (input.named && !against.some((part, at) => part && literalPart(part) && /[^*?]/.test(parts[at]!))) return []
        return [
          [
            ...place.slice(0, keep).map(denial.sample),
            ...filled(parts, against.map((part) => part && denial.pattern(part)), input.glob === true),
            ...place.slice(end).map(denial.sample),
          ].join("/"),
        ]
      })
    // Native anchors can give even a tool-wide rule a directory. Stars alone still name no place.
    const placed = (input: Pick<AssertInput, "action" | "powershell" | "mcp" | "tool">, rules: Permission.Ruleset) =>
      denials(input, rules).filter(
        (denial) => !Agent.isModeRule(denial.rule) && denial.place.some(literalPart) && !/^\*+$/.test(denial.rule.resource),
      )
    const named = (input: AssertInput, rules: Permission.Ruleset) => {
      const places = placed(input, rules)
      if (places.length === 0) return []
      const facts = factsOf(input)
      const limit = Math.max(...places.map((denial) => denial.place.length))
      return input.resources.flatMap((fragment, at) => {
        const direct = /^~(?:[\\/]|$)/.test(fragment) || path.isAbsolute(FSUtil.windowsPath(fragment))
        const tails = fragmentTails(fragment, limit)
        return places.flatMap((denial) => {
          const folder = denial.place.findLastIndex((part) => part !== "**") + 1
          const candidates = new Set([
            ...(direct ? [fragment] : []),
            ...tails.flatMap((parts) => [
              ...aligned(parts, denial, input),
              // Test a child of the named folder against the original rule.
              ...(folder < denial.place.length ? aligned(parts, denial, input, folder) : []),
            ]),
          ])
          return [...candidates].flatMap((resource) => {
            // A different deny (especially "*") cannot turn this alignment into a match.
            const verdict = PermissionMatch.verdict(
              input.action,
              subjectsOf(input, resource),
              leadsOf(input, resource),
              [[denial.rule]],
              anchors,
              facts,
            )
            return verdict?.effect === "deny"
              ? [{ fragment: input.spelled?.[at] ?? fragment, resource, rule: denial.rule }]
              : []
          })
        })
      })
    }
    // A word's parts with each wildcard part filled: with a name it shares with the part it stands against, or else with
    // a name of its own. A word that is no pattern keeps its parts.
    const filled = (parts: readonly string[], against: readonly (string | undefined)[], glob: boolean) =>
      parts.map((part, at) => {
        if (!glob || !PermissionWitness.glob(part)) return part
        const other = against[at]
        return (other === undefined ? undefined : PermissionWitness.meet(part, other)) ?? PermissionWitness.sample(part)
      })
    // The place a deny names, as its matcher reads it: a wildcard rule's pattern as written, which its matcher compares
    // with the spelling it is given; a native path rule's pattern below its anchor (the root, a drive, the home folder, its
    // document's folder or the session folder, `PathRules`). A `!` rule gives a place nothing matches.
    const deniedPlace = (rule: Permission.Rule) => {
      const pattern = rule.resource
      if (rule.origin?.syntax !== "native" || !["Read", "Edit"].includes(ToolNames.canonical(rule.action))) return pattern
      // A literal (`=/c/x`) and a `//` pattern are read from the root, a Windows drive as the first part.
      const rooted = pattern.startsWith(PathRules.LITERAL) || pattern.startsWith("//") ? pattern.slice(1) : undefined
      if (rooted !== undefined)
        return process.platform === "win32" ? rooted.replace(/^\/([a-z])(?=\/|$)/i, "$1:") : rooted
      if (pattern.startsWith("~/")) return global.home + pattern.slice(1)
      if (pattern.startsWith("/")) return PathRules.rootOf(rule.origin, anchors) + pattern
      return `${location.directory}/${pattern.replace(/^\.\//, "")}`
    }
    const pending = new Map<ID, Pending>()
    // Each `session.directories.updated` this Permission has taken, counted, and for each root the count at its last one.
    // A question records the count before it is decided, so it can tell whether its root's list changed after that.
    const updates = { seen: 0, roots: new Map<SessionSchema.ID, number>() }
    // Takes a question out of `pending` while it is still `item`, and says whether it did. Every settle goes through here
    // with no wait between the look and the take, so two settles of one question cannot both win.
    const claim = (id: ID, item: Pending) => {
      if (pending.get(id) !== item) return false
      pending.delete(id)
      return true
    }
    // Saved approvals are the person's own answers, so Orbit's allows are taken out of every list but not they: one that
    // has the same value as an allow of Orbit's (an "always" for the global config folder) still decides a place a link
    // leads to.
    // FileAccess asks inside the project with a path relative to the session folder, while a rule written with `~`,
    // `$HOME` or a drive path is absolute. A file tool's place is therefore also tried by where it is.
    const resolved = (action: string, resource: string) => {
      const canonical = ToolNames.canonical(action)
      return (canonical === "Read" || canonical === "Edit") && !path.isAbsolute(resource)
        ? [path.resolve(location.directory, resource)]
        : []
    }
    // A file tool's place in the session folder or the worktree, under that folder's real spelling, when the session
    // started through another one (a link, a junction, an 8.3 short name or a drive made with `subst`). A deny or an ask
    // written for where the file really is must decide it, but an allow is for the place as named (class 3), so this is
    // one more lead, in every spelling a rule may give it (`leadSpellings`), never a subject.
    const unspelled = (action: string, resource: string) => {
      const canonical = ToolNames.canonical(action)
      if (canonical !== "Read" && canonical !== "Edit") return []
      const place = path.resolve(location.directory, resource)
      return spelled.flatMap((folder, index) =>
        FSUtil.contains(folder, place) && !FSUtil.contains(real[index]!, place)
          ? [leadSpellings(path.join(real[index]!, path.relative(folder, place)))]
          : [],
      )
    }
    // The spellings of every place a resource leads to: the request's leads, and its place under the real folder.
    const leadsOf = (input: Pick<AssertInput, "action" | "leads">, resource: string) => [
      ...(input.leads?.[resource] ?? []).map(leadSpellings),
      ...unspelled(input.action, resource),
    ]
    const fileAction = (action: string) => {
      const canonical = ToolNames.canonical(action)
      return canonical === "external_directory" || canonical === "Read" || canonical === "Edit"
    }
    // The memory folders a request is decided against: the project's private folder, the team folder while team
    // memory is on (context-memory-11), as `MemoryTeam` resolved it once for the Location (class 3), and the roots of
    // every agent's memory that `MemoryAgent` accepted (context-memory-10). Only a file tool's request can be for one,
    // so no other request asks about them.
    const memoryFolders = Effect.fnUntraced(function* (action: string) {
      if (!fileAction(action)) return [memory]
      const team = yield* teams.current()
      return [memory, ...(team === undefined ? [] : [team]), ...(yield* agentMemory.current())]
    })
    // The memory folder a file tool's request is for (context-memory-9), if any: the place it names is in the folder by
    // one of its spellings, and every real place it leads to is in the real folder, so a link inside the folder that
    // points out of it is not (class 4). A call that a link of an untrusted project leads in is the person's to decide
    // (`escaped`). A shell command is never one, nor the folder question it asks: the shell's own rules decide it.
    const inMemory = (
      folders: readonly MemoryTeam.Folder[],
      input: Pick<AssertInput, "action" | "escaped" | "leads" | "shell">,
      resource: string,
    ) => {
      if (!fileAction(input.action)) return undefined
      if (input.shell || input.escaped?.includes(resource)) return undefined
      const place = path.isAbsolute(resource) ? resource : path.resolve(location.directory, resource)
      return folders.find(
        (memory) =>
          [memory.folder, memory.real].some((folder) => FSUtil.contains(folder, place)) &&
          (input.leads?.[resource] ?? [place]).every((lead) => FSUtil.contains(memory.real, lead)),
      )
    }
    // A place in the real memory folder, named as the folder is spelled. The carve-out accepts either spelling of a folder
    // that is a link, so a deny written with the link's spelling must also decide a call made by the real path (class 3).
    // A call by the link's spelling brings its real place as a lead, which the deny of the real spelling meets already.
    const memorySpelled = (memory: MemoryTeam.Folder, resource: string) => {
      const inside = path.relative(
        memory.real,
        path.isAbsolute(resource) ? resource : path.resolve(location.directory, resource),
      )
      return inside.startsWith("..") || path.isAbsolute(inside) ? [] : [path.join(memory.folder, inside)]
    }
    const subjectsOf = (input: Pick<AssertInput, "action" | "aliases" | "named">, resource: string) => {
      const place = input.named ? FSUtil.windowsPath(resource.replace(/^~(?=[\\/]|$)/, () => global.home)) : resource
      return [
        resource,
        ...(input.aliases?.[resource] ?? []),
        ...(place === resource ? [] : [place]),
        ...resolved(input.action, place),
        ...respelled(input.action, place),
      ]
    }
    // What the lists of rules decide about one resource. In each list (the agent's own, each config document's, the
    // session's, the saved approvals) the last matching rule speaks, as in one list it always did, and the lists combine
    // so that no list lifts a deny or a written ask of another. The places a link leads to are decided by the lists
    // together too, so an allow one list holds for the link does not lift another list's question for the place it leads
    // to (`PermissionMatch.verdict`).
    const decide = (
      folders: readonly MemoryTeam.Folder[],
      input: Pick<
        AssertInput,
        "action" | "aliases" | "escaped" | "leads" | "shell" | "probe" | "named" | "powershell" | "mcp" | "tool" | "unplaced" | "resources"
      >,
      resource: string,
      lists: ReadonlyArray<Permission.Ruleset>,
    ) => {
      const facts = factsOf(input)
      const subjects = subjectsOf(input, resource)
      const leads = leadsOf(input, resource)
      // The deny-only checks a shell command makes for the files it names skip a mode's rules (`probe`).
      const used = lists.map((rules) => (input.probe ? rules.filter((rule) => !Agent.isModeRule(rule)) : rules))
      // A memory folder is written and read without a question, as the reference's file tools do: no ask of the
      // person's, no default question for a place outside the project and no mode's deny reaches it, while a deny of the
      // person's, the session's or an agent's own still decides, by the last rule of its list that allows or denies
      // (classes 4, 8).
      const memoryFolder = inMemory(folders, input, resource)
      if (memoryFolder !== undefined) {
        const spellings = [...subjects, ...memorySpelled(memoryFolder, resource)]
        const ruled = PermissionMatch.verdict(
          input.action,
          spellings,
          leads,
          used.map((rules) => rules.filter((rule) => rule.effect !== "ask" && !Agent.isModeRule(rule))),
          anchors,
          facts,
        )
        return ruled?.effect === "deny"
          ? ruled
          : ({ action: input.action, resource: "*", effect: "allow" } satisfies Permission.Rule)
      }
      // Every allow Orbit writes for a folder (its own folders, a scratchpad, saved tool results, a memory folder, a
      // working directory, the plan folder) is held to that folder (`Agent.heldFolders`). It is written for the spelling
      // that a call gives, and a link inside the folder can lead out of it, so such an allow decides only a call whose
      // real place is in the folder too: a link that points out is decided by the rules for the place it points to. A
      // call with no leads is where it is named, and that place must be in the folder too: the rule is a wildcard, which
      // reads a `\` as a separator, so outside Windows it would match `wd\x` beside the folder `wd` as if it were `wd/x`
      // (class 4). The memory allow is for the file tools, so it never decides the folder question of a shell command
      // (class 8); the other allows do, as the shell's paths are checked against them too.
      const contained = (rule: Permission.Rule) => {
        if (input.shell && Agent.isMemoryAllow(rule)) return false
        const folders = Agent.heldFolders(rule)
        return (
          folders === undefined ||
          (input.leads?.[resource] ?? [path.resolve(location.directory, resource)]).every((lead) =>
            folders.some((folder) => FSUtil.contains(folder, lead)),
          )
        )
      }
      const steers = steersProgram(input.action, resource)
      // Orbit's own allows do not decide a place that a link of an untrusted project leads out to (`escaped`), and a saved
      // approval decides a command that steers its program only when it is that command's exact text.
      const usable = (rule: Permission.Rule) =>
        contained(rule) &&
        !(input.escaped?.includes(resource) && Agent.isOwnFolder(rule)) &&
        !(steers && rule.origin?.source === "saved" && (rule.resource !== resource || /[*?]/.test(rule.resource))) &&
        placeable(input, rule)
      return PermissionMatch.decide(
        input.action,
        subjects,
        leads,
        used.map((rules) => rules.filter(usable)),
        anchors,
        facts,
      )
    }
    let closed = false

    const close = Effect.gen(function* () {
      closed = true
      yield* Effect.forEach(Array.from(pending.values()), (item) =>
        bus
          .publish(Permission.Event.Replied, {
            sessionID: item.request.sessionID,
            requestID: item.request.id,
            reply: "reject",
          })
          .pipe(Effect.ensuring(Deferred.fail(item.deferred, new DeclinedError()))),
      )
      pending.clear()
    }).pipe(Effect.uninterruptible)
    yield* Effect.addFinalizer(() => close)

    const savedRules = Effect.fnUntraced(function* () {
      return Permission.stamp(
        (yield* saved.list({ projectID: location.project.id })).map((item) => ({
          action: item.action,
          resource: item.resource,
          effect: "allow" as const,
        })),
        { source: "saved" },
      )
    })

    // Under managed_permissions_only a session can only narrow what the agent allows, never widen it.
    const configured = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, agentID?: Agent.ID) {
      const session = yield* sessions.get(sessionID)
      if (!session) return yield* new SessionErrors.NotFoundError({ sessionID })
      const name = agentID ?? session.agent
      const agent = yield* agents.resolve(name)
      // A session's rules are its own whatever origin a stored one claims (class 8).
      const own = Permission.stamp(session.permissions ?? [], { source: "session" })
      return {
        // The agent the config rules came from, so an ask or session that names none still gets the default agent's
        // managed rules.
        agent: agent?.id ?? name,
        // The agent's lists (its own, and one per config document), then the session's.
        lists: [
          ...PermissionMatch.groups(
            // The allow for editing in a scratchpad names the scratchpad of this session's lineage and no other, the
            // allow for saved tool results names this session's own folder and no other, and the allow for the memory
            // folder names the folder of this Location and the agent memory roots it accepted, so an agent that keeps
            // Orbit's own folders after a deny of everything, as Explore does, can reach an agent's memory folder outside
            // the project too. The allow for the working directories names each working directory of this session, read
            // once for this check, so a check that meets a change of the config is decided by one set, the old or the new.
            Agent.placeWorkingDirectories(
              Agent.placeMemory(
                Agent.narrowToolOutput(
                  Agent.narrowScratchpad(agent?.permissions ?? missingAgentPermissions, SessionScratchpad.key(session)),
                  session.id,
                ),
                [memory, ...(yield* agentMemory.current())],
              ),
              yield* directories.current(session.id),
            ),
          ),
          managed.current().restrictions.managed_permissions_only ? own.filter((rule) => rule.effect !== "allow") : own,
        ],
      }
    })

    // What the managed rules say about a resource: a deny of any managed file's top-level rules (`written`) or of its
    // rules for the agent (`agent`), else an ask, else an allow (`PermissionMatch.managedVerdict`), or nothing, which
    // leaves the resource to the hooks and the rest.
    function managedRule(
      folders: readonly MemoryTeam.Folder[],
      input: Pick<
        AssertInput,
        "action" | "aliases" | "escaped" | "leads" | "shell" | "named" | "powershell" | "mcp" | "tool" | "unplaced" | "resources"
      >,
      resource: string,
      top: Permission.Ruleset,
      agent: Permission.Ruleset,
    ) {
      const written = top.filter((rule) => placeable(input, rule))
      const forAgent = agent.filter((rule) => placeable(input, rule))
      // A managed ask does not reach a memory folder either; a managed deny does, by either spelling of the folder.
      const memoryFolder = inMemory(folders, input, resource)
      const reaching = (rules: Permission.Ruleset) =>
        memoryFolder === undefined ? rules : rules.filter((rule) => rule.effect !== "ask")
      return PermissionMatch.managedVerdict(
        input.action,
        [...subjectsOf(input, resource), ...(memoryFolder === undefined ? [] : memorySpelled(memoryFolder, resource))],
        leadsOf(input, resource),
        reaching(written),
        anchors,
        factsOf(input),
        reaching(forAgent),
      )
    }

    // Every spelling a rule can be written in for one lead, since rules are written as the project names its files: the real
    // path, the same place under the project's folders as they are spelled (a session folder reached through a link has
    // real-path leads), and each of those relative to the session folder. A relative that climbs out of the session folder
    // (`../out/b.txt` from a session folder below the worktree) is kept while its place is in one of the project's folders
    // as spelled, since a trusted folder names that file so and a rule may be written for it (class 3). The plugin hooks
    // are shown the same spellings (`evaluateInput`), so a policy and a rule cannot disagree on what a lead is called.
    const leadSpellings = (lead: string) => {
      const places = [
        lead,
        ...real.flatMap((folder, index) =>
          FSUtil.contains(folder, lead) ? [path.join(spelled[index]!, path.relative(folder, lead))] : [],
        ),
      ]
      const relatives = places.flatMap((place) => {
        const relative = path.relative(location.directory, place)
        return relative === "" ||
          path.isAbsolute(relative) ||
          (relative.startsWith("..") && !spelled.some((folder) => FSUtil.contains(folder, place)))
          ? []
          : [relative.replaceAll("\\", "/")]
      })
      return [...places, ...relatives]
    }

    // What a plugin hook is shown of each resource, keyed by that resource, leaving out a resource with nothing to show.
    // Its aliases: the request's own, and a file tool's resource relative to the session folder joined by where it is,
    // as the rules try it (`resolved`), so a policy written with the absolute path decides it in a trusted folder as in
    // an untrusted one, and a later allow of either spelling lifts a broad deny of it. Its leads: one list per place it
    // leads to, of every spelling `stricter` tries for that place, so a policy written for the path as an untrusted
    // project spells it refuses the place a link there leads to, as a rule does (class 3), and the spellings of one place
    // are decided together, as a rule decides them.
    const byResource = <A>(resources: ReadonlyArray<string>, of: (resource: string) => ReadonlyArray<A>) => {
      const entries = resources.flatMap((resource) => {
        const values = of(resource)
        return values.length === 0 ? [] : [[resource, values] as const]
      })
      return entries.length === 0 ? undefined : Object.fromEntries(entries)
    }

    // A legacy deny or ask that names the action only with its case ignored (`Shell` for `shell`) still decides, and the
    // person is told once for each such rule and spelling (`PermissionMatch.folded`).
    const folds = new Set<string>()
    const reportFolded = (action: string, rules: ReadonlyArray<Permission.Rule>) =>
      Effect.forEach(
        rules,
        (rule) => {
          const spelling = PermissionMatch.folded(action, rule)
          const key = `${rule.action}\0${spelling}`
          if (spelling === undefined || folds.has(key)) return Effect.void
          folds.add(key)
          return Effect.logWarning(
            `a permission rule names ${plain(rule.action)}, which matched ${spelling} only with its case ignored; tool names are matched with their case, so write ${ToolNames.canonical(spelling)}`,
          )
        },
        { discard: true },
      )

    function relevant(input: AssertInput, rules: Permission.Ruleset) {
      return rules.filter((rule) => PermissionMatch.names(input.action, rule, factsOf(input)))
    }

    // What a policy is shown of a request: the hook's subject, in every spelling the rules try.
    const policySubject = (input: Pick<AssertInput, "action" | "resources" | "aliases" | "leads">) => ({
      action: input.action,
      resources: input.resources,
      aliases: byResource(input.resources, (resource) => [
        ...(input.aliases?.[resource] ?? []),
        ...resolved(input.action, resource),
      ]),
      leads: byResource(input.resources, (resource) => leadsOf(input, resource)),
    })

    // The configuration policies' refusal for a check that runs no plugin hook (`denied`, `allowed`): the policy plugin's
    // own decision, installed in `PermissionPolicy`, so a policy refuses a file for the editor field, the file-change
    // reminder and the shell guard's probes as it refuses the tool, and no other plugin code runs there (classes 3, 8).
    const refusedByPolicy = (input: Pick<AssertInput, "action" | "resources" | "aliases" | "leads">) =>
      policy.refuses(policySubject(input))

    // An ask that nobody wrote: the fallthrough, the built-in default ask, or a rule of the default posture.
    const unwritten = (rule: Permission.Rule) =>
      PermissionMatch.isFallthrough(rule) || Agent.isDefaultAsk(rule) || Agent.isPostureRule(rule)

    // Every place of an edit's resource, its own and each one it leads to, is in one of the working directories (class 4).
    // A resource without leads is where it is: FileAccess gives a lead wherever the disk has the place elsewhere.
    // The registry gate's `*` names no place: a tool it asks about can write anywhere, so it is not lifted for being here.
    // A file named `*` is then asked about too, which is the strict side.
    const inWorking = (input: AssertInput, resource: string) =>
      resource !== "*" &&
      [path.resolve(location.directory, resource), ...(input.leads?.[resource] ?? [])].every((place) =>
        working.some((folder) => FSUtil.contains(folder, place)),
      )

    // Whether `mode` lifts the ask `rule` gave `resource`. Only an ask that nobody wrote is lifted, for a call that brings
    // its traits and does not need a person, and never for a place that a link in an untrusted project leads out to.
    // Bypass lifts each of those. Accept-edits lifts an edit inside the working directories, and a shell command that
    // ShellGuard found to only make, remove, move, copy or edit files there (`fileEdit`); never the folder question.
    const lifts = (input: AssertInput, mode: Permission.Mode | undefined, rule: Permission.Rule, resource: string) => {
      if (rule.effect !== "ask") return true
      if (input.traits === undefined || input.traits.requiresUserInteraction) return false
      if (!unwritten(rule) || input.escaped?.includes(resource)) return false
      if (mode === "bypass") return true
      if (mode !== "accept-edits") return false
      if (ToolNames.canonical(input.action) === "Edit") return inWorking(input, resource)
      return input.fileEdit === true && ToolNames.spellings(input.action).includes("Bash")
    }

    // `hooked` false leaves the plugin hooks out, for a check that must not reach plugin code (`check`).
    const evaluateInput = Effect.fnUntraced(function* (given: AssertInput, hooked = true) {
      const current = managed.current()
      const only = current.restrictions.managed_permissions_only === true
      const configuredRules = yield* configured(given.sessionID, given.agent)
      // Saved approvals are grants; managed_permissions_only ignores every one of them.
      const approvals = only ? [] : yield* savedRules()
      const rules = configuredRules.lists.flat()
      const all = [...rules, ...approvals]
      // The managed layer, which runs last (`decided` below). A managed file's rules for the agent are decided apart from
      // its top-level rules, so neither lifts the other's deny.
      const forAgent = configuredRules.agent === undefined ? [] : (current.agentRules[configuredRules.agent] ?? [])
      const layer = [...current.rules, ...forAgent]
      // A command whose places could not all be looked up meets every deny that names a place (`AssertInput.crowded`).
      if (given.crowded) {
        const held = placed(given, [...all, ...layer])[0]?.rule
        if (held === undefined) return { effect: "allow" as const, stage: "allow" as const, rules }
        return {
          effect: "deny" as const,
          stage: "floor" as const,
          rule: held,
          message:
            `Permission denied: the command names more paths than Orbit can check against the ${given.action} deny rule ` +
            `"${plain(held.resource)}". Orbit refuses such a command in every mode while a Read or Edit deny is in force. ` +
            "Split it into shorter commands or use a narrower pattern.",
          rules,
        }
      }
      // Keep the fragment beside each candidate while all the lists decide it, including any later allow.
      const candidates = given.named ? named(given, [...all, ...layer]) : undefined
      if (candidates?.length === 0) return { effect: "allow" as const, stage: "allow" as const, rules }
      const input = candidates
        ? { ...given, resources: candidates.map((candidate) => candidate.resource) }
        : given.trailing === true
          ? { ...given, resources: trailed(given, [...all, ...layer]) }
          : given.glob === true
            ? { ...given, resources: patterned(given, [...all, ...layer]) }
            : given
      const reason = (index: number, rule: Permission.Rule) => {
        const candidate = candidates?.[index]
        if (!candidate) return undefined
        return `Permission denied: the command names "${plain(candidate.fragment)}", which the ${input.action} deny rule "${plain(rule.resource)}" covers. Orbit refuses a shell command that names a file under a Read or Edit deny, even one it only mentions. Reword the command if it does not open that file.`
      }
      const folders = yield* memoryFolders(input.action)
      const each = input.resources.map((resource) =>
        decide(folders, input, resource, [...configuredRules.lists, approvals]),
      )
      yield* reportFolded(input.action, each)
      // The floor: a deny of any list denies, and nothing after it is asked.
      const floor = each.find((rule) => rule.effect === "deny")
      if (floor !== undefined)
        return { effect: "deny" as const, stage: "floor" as const, rule: floor, message: reason(each.indexOf(floor), floor), rules }
      // A rule that names the whole text of a shell command Orbit cannot place decides it alone, once no deny of a
      // fragment did (the owner's rule of 14 Oct).
      const decisions = exactly(input, each)
      // An ask that a rule wrote (yours, the project's, an agent's built-in `.env` ask, a mode's) is explicit, and so is a
      // lead onto such a rule (a grant's lead onto the person's ask). A lead onto the built-in default ask is not.
      // The built-in `external_directory * ask` of every agent is the default question, so it counts like the fallthrough,
      // and so does a rule of the default posture.
      const explicit = decisions.some((rule) => rule.effect === "ask" && !unwritten(rule))
      // What the rules decided before a mode, a hook or the managed layer: an ask that someone wrote, which no allow
      // lifted and an "always" could not lift either; an allow of every resource; or the question nobody wrote.
      const held = decisions.find((rule) => rule.effect === "ask" && !PermissionMatch.liftable(rule))
      const ruling: Pick<Result, "stage" | "rule"> =
        held !== undefined
          ? { stage: "explicit-ask", rule: held }
          : decisions.every((rule) => rule.effect === "allow")
            ? { stage: "allow", rule: decisions[0] }
            : {
                stage: "default",
                rule: decisions.find((rule) => rule.effect === "ask" && !PermissionMatch.isFallthrough(rule)),
              }
      // The mode stage: the root's mode in force, read now, lifts the asks it may (`lifts`). Rules are never rewritten.
      // What the rules give under a mode: an ask while one of their asks is not lifted (`lifts` passes every other rule).
      const asks = decisions.some((rule) => rule.effect === "ask")
      const ruled = (mode: Permission.Mode | undefined): Permission.Effect =>
        decisions.some((rule, index) => !lifts(input, mode, rule, input.resources[index]!)) ? "ask" : "allow"
      const effect = ruled(asks ? (yield* modes.resolve(input.sessionID))?.rootMode : undefined)
      // With the hooks left out, the configuration policies still refuse, as their plugin's hook would (`refusedByPolicy`).
      const refused = hooked ? undefined : refusedByPolicy(input)
      if (refused !== undefined) return { effect: "deny" as const, stage: "policy" as const, message: refused, rules }
      const judge = (handed: Permission.Effect) =>
        hooked
          ? hooks.trigger("permission", "evaluate", {
              sessionID: input.sessionID,
              agent: input.agent,
              ...policySubject(input),
              metadata: input.metadata,
              source: input.source,
              effect: handed,
            })
          : Effect.succeed({ effect: handed, message: undefined as string | undefined })
      const event = yield* judge(effect)
      // The managed layer runs last and in core, so no plugin hook (nor a later classifier) can override it. Order:
      // configured deny > managed rule > plugin hooks > grants and config rules > default ask.
      const decided = exactly(
        input,
        input.resources.map((resource) => managedRule(folders, input, resource, current.rules, forAgent)),
      )
      const blocked =
        current.organization === undefined
          ? "Blocked by managed settings"
          : `Blocked by ${current.organization}'s managed settings`
      // What the hooks' answer to `handed` decides with the rules and a managed allow. A hook's allow answers the question
      // nobody wrote; an ask that a rule wrote stays an ask, in every mode. A managed allow lifts only the default ask that
      // no rule spoke to. It never undoes an ask that a rule or a plugin hook gave (the hook left the effect as it was
      // handed it, or it is not lifted), nor a hook's deny, and it does not decide a place that a link in an untrusted
      // project leads out to. Only a managed ask or deny overrides those. No mode lifts a written ask, so the hooks were
      // handed an ask whenever one is `explicit`, and a handed ask means a resource asked, so `decided` is not empty.
      const outcome = (handed: Permission.Effect, answer: typeof event): Result => {
        const answered = answer.effect === "allow" && explicit ? "ask" : answer.effect
        const lifted =
          answered === "ask" &&
          handed === "ask" &&
          !explicit &&
          decided.every((rule, index) => rule?.effect === "allow" && !input.escaped?.includes(input.resources[index]!))
        const by: Pick<Result, "stage" | "rule"> = lifted
          ? { stage: "managed", rule: decided[0] }
          : handed === "allow" && ruling.stage !== "allow"
            ? { stage: "mode" }
            : ruling
        return {
          effect: lifted ? "allow" : answered,
          message: answer.message,
          rules: all,
          lasting: held !== undefined,
          ...by,
        }
      }
      // A managed ask tightens an allow, never a hook's deny, and binds in every mode but don't-ask.
      const bound = decided.find((rule) => rule?.effect === "ask")
      // The call puts its own question to a person (AskUserQuestion's form, ExitPlanMode's), which no rule, grant, hook or
      // mode answers in its place: don't-ask refuses it like any question.
      const person = input.traits?.requiresUserInteraction === true
      // Don't-ask runs last, after the hooks and the managed layer, by the mode read after the hooks last ran: a mode
      // selected while a hook ran decides the call, however many times it changed. When the rules give something else
      // under that reading than what the hooks were handed, the hooks are handed what the rules give now and decide
      // again, as they would have, a managed allow lifts that answer as it lifts any (`outcome`), and the mode is read
      // again after them. An ask the new mode lifts is handed the allow, which a hook may still ask about or refuse, even
      // where a hook or a managed allow had answered it; an allow that a lift gave is handed the ask, which a hook's allow
      // answers only where it answers any ask. Under a managed ask the hooks are handed the new value too, so one that
      // refuses it refuses the held check as it refuses a new one, while the managed ask still binds over any other
      // answer. A hook's deny is its decision about the call and keeps its own message. Only a reading that agrees with
      // what the hooks were last handed decides: don't-ask then refuses what is still an ask, or a call that needs a
      // person, with nothing asked. So a call is decided by one mode, the one an ask names (`Request.mode`), as a new
      // check made then would be. Each further run of the hooks follows a selection made while they ran, so this ends.
      const settle = (
        handed: Permission.Effect,
        answer: typeof event,
      ): Effect.Effect<Result, Effect.Error<ReturnType<typeof judge>> | SessionErrors.NotFoundError> =>
        Effect.gen(function* () {
          const result: Result =
            bound !== undefined
              ? {
                  effect: answer.effect === "deny" ? "deny" : "ask",
                  message: answer.message,
                  rules: all,
                  stage: "managed",
                  rule: bound,
                  lasting: true,
                }
              : outcome(handed, answer)
          // Rules with no ask give the allow in every mode, so `asks` only spares that allow a reading of the mode. Over
          // rules that ask, an allow is read again however it came: from a lift, or from a hook or a managed allow that
          // answered the ask, which a new mode would hand the hooks as an allow.
          if (result.effect === "deny" || (result.effect === "allow" && !asks && !person)) return result
          const now = (yield* modes.resolve(input.sessionID))?.rootMode
          const given = ruled(now)
          if (given !== handed) return yield* settle(given, yield* judge(given))
          if (now === "dont-ask" && (result.effect === "ask" || person))
            return {
              effect: "deny" as const,
              stage: "mode" as const,
              message: dontAskMessage(input.action),
              rules: result.rules,
            }
          return result.effect === "ask" ? { ...result, mode: now } : result
        })
      // denied_domains binds every URL-bearing action and beats grants, config allows and hook allows. Only the deny list
      // does: allowed_domains and allow_managed_domains_only govern the shell sandbox, never a fetch.
      if (
        ManagedNetwork.bearsUrl(input.action) &&
        ManagedNetwork.denies(current.restrictions.network?.denied_domains ?? [], input.resources)
      )
        return { effect: "deny" as const, stage: "network" as const, message: blocked, rules: [...all, ...layer] }
      const refusal = decided.find((rule) => rule?.effect === "deny")
      if (refusal !== undefined)
        return {
          effect: "deny" as const,
          stage: "managed" as const,
          rule: refusal,
          message: reason(decided.indexOf(refusal), refusal) ?? blocked,
          rules: [...all, ...layer],
        }
      return yield* settle(effect, event)
    })

    const consult = Effect.fn("Permission.consult")(function* (input: {
      readonly sessionID: SessionSchema.ID
      readonly action: string
    }) {
      if ((yield* modes.resolve(input.sessionID))?.rootMode !== "dont-ask") return
      return yield* new BlockedError({
        rules: [],
        permission: input.action,
        resources: [],
        reason: dontAskMessage(input.action),
      })
    })

    const check = Effect.fn("Permission.check")(function* (input: AssertInput) {
      if (closed) return { effect: "deny" as const, stage: "closed" as const }
      const result: Result = yield* evaluateInput(input, false)
      return {
        effect: result.effect,
        stage: result.stage,
        ...(result.rule === undefined ? {} : { rule: result.rule }),
        ...(input.named && result.message !== undefined ? { message: result.message } : {}),
      }
    })

    // A refusal of don't-ask mode is the mode's answer to a question, not a deny of the rules.
    const denied = Effect.fn("Permission.denied")(function* (input: AssertInput) {
      if (closed) return false
      const result = yield* check(input)
      return result.effect === "deny" && result.stage !== "mode"
    })

    // A check that names no traits of its own takes those of the tool call it is made in, when there is one.
    const withTraits = Effect.fnUntraced(function* (given: AssertInput) {
      const input = yield* withTool(given)
      if (input.traits !== undefined) return input
      const traits = yield* CallTraits
      return traits === undefined ? input : { ...input, traits }
    })

    // A check that names no tool takes the tool of the call it is made in when it asks under that tool's own action, so a
    // native `Write` rule decides Write's Edit question. Another question the call asks (a shell command's folders) is
    // not the tool's own, and no rule of the tool's name decides it.
    const withTool = Effect.fnUntraced(function* (input: AssertInput) {
      if (input.tool !== undefined) return input
      const call = yield* CallTool
      if (call === undefined || ToolNames.canonical(call.action) !== ToolNames.canonical(input.action)) return input
      return { ...input, tool: call.name }
    })

    // A pending question as it was asked, for deciding it again.
    const asked = (item: Pending): AssertInput => ({
      ...item.request,
      agent: item.agent,
      aliases: item.aliases,
      escaped: item.escaped,
      leads: item.leads,
      shell: item.shell,
      powershell: item.powershell,
      mcp: item.mcp,
      tool: item.tool,
      traits: item.traits,
      fileEdit: item.fileEdit,
      unplaced: item.unplaced,
    })

    const allowed = Effect.fn("Permission.allowed")(function* (input: AssertInput) {
      return (yield* check(input)).effect === "allow"
    })

    // The lists `check` decides with and the managed rules it ends in, in the lists it decides them in. The
    // shell tool runs in the session shell, so in PowerShell a native `PowerShell` deny names it, as it names its calls.
    const hidden = Effect.fn("Permission.hidden")(function* (sessionID: SessionSchema.ID, agentID?: Agent.ID) {
      const powershell = yield* sessionPowerShell
      const ruled = PermissionMatch.hiddenBy(yield* everyList(sessionID, agentID))
      // A configuration policy that refuses one agent or skill refuses its call at `check`'s policy stage, so the
      // listings leave it out too (class 8). Only a name is asked: a policy's last match for the tool as a whole (`*`)
      // would hide a tool a later statement allows part of, as a list's deny of `*` followed by an allow hides nothing.
      return ((action, name, mcp, facts) =>
        ruled(action, name, mcp, { ...facts, powershell }) ||
        (name !== undefined &&
          refusedByPolicy({ action, resources: [name] }) !== undefined)) satisfies PermissionMatch.Hidden
    })

    // Whether the session shell is PowerShell, which the shell tool runs its commands in.
    const sessionPowerShell = Effect.map(shells.resolve({ priority: "compat" }), (shell) =>
      ["powershell", "pwsh"].includes(ShellSelect.name(shell)),
    )

    // Every list of rules for the session and agent, and the managed rules with the managed rules for the agent, in the
    // lists the managed layer decides them in (`PermissionMatch.managedLists`).
    const everyList = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, agentID?: Agent.ID) {
      const current = managed.current()
      const configuredRules = yield* configured(sessionID, agentID)
      return [
        ...configuredRules.lists,
        ...PermissionMatch.managedLists(
          current.rules,
          configuredRules.agent === undefined ? [] : (current.agentRules[configuredRules.agent] ?? []),
        ),
      ]
    })

    // What the native rules decide about the input on their own: each list and the managed rules keep only their native
    // rules, and each resource is decided by them as `assert` decides it, so only a rule that names the input's tool
    // (`PermissionNative.names`: for the shell, PowerShell in a PowerShell session) and meets it speaks. Only a deny or an
    // ask counts: when no native rule meets the input the answer is the fallthrough, which counts as nothing.
    const nativelyAsked = Effect.fn("Permission.nativelyAsked")(function* (input: AssertInput) {
      const lists = (yield* everyList(input.sessionID, input.agent)).map((rules) =>
        rules.filter((rule) => rule.origin?.syntax === "native"),
      )
      const folders = yield* memoryFolders(input.action)
      return input.resources.some((resource) => {
        const rule = decide(folders, input, resource, lists)
        return rule.effect !== "allow" && !PermissionMatch.isFallthrough(rule)
      })
    })

    function request(input: AssertInput, result: Result): Request {
      return {
        id: input.id ?? ID.create(),
        sessionID: input.sessionID,
        action: input.action,
        resources: input.resources,
        // An "always" reply would save a grant, which lifts neither an ask that someone wrote nor a managed ask, whatever
        // stage reports it, and managed_permissions_only ignores grants, so none of them offers one. Nor does a shell
        // command Orbit cannot place: only a grant of its exact text would decide it (the owner's rule of 14 Oct).
        save:
          result.lasting || input.unplaced === true || managed.current().restrictions.managed_permissions_only
            ? undefined
            : input.save,
        metadata: input.metadata,
        source: input.source,
        message: result.message,
        revisable: input.original ? true : undefined,
        mode: result.mode,
      }
    }

    const create = (
      request: Request,
      input: Pick<
        AssertInput,
        | "agent"
        | "aliases"
        | "escaped"
        | "leads"
        | "shell"
        | "powershell"
        | "mcp"
        | "tool"
        | "original"
        | "traits"
        | "fileEdit"
        | "unplaced"
      >,
    ) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const deferred = yield* Deferred.make<Revision | void, DeclinedError | CorrectedError>()
          const item: Pending = {
            request,
            agent: input.agent,
            aliases: input.aliases,
            escaped: input.escaped,
            leads: input.leads,
            shell: input.shell,
            powershell: input.powershell,
            mcp: input.mcp,
            tool: input.tool,
            original: input.original,
            traits: input.traits,
            fileEdit: input.fileEdit,
            unplaced: input.unplaced,
            deferred,
            call: yield* ToolCurrentCall.Current,
          }
          if (closed) {
            yield* Deferred.fail(deferred, new DeclinedError())
            return item
          }
          if (pending.has(request.id))
            return yield* Effect.die(new Error(`Duplicate pending permission ID: ${request.id}`))
          pending.set(request.id, item)
          yield* bus
            .publish(Permission.Event.Asked, request)
            .pipe(Effect.onError(() => Effect.sync(() => pending.delete(request.id))))
          return item
        }),
      )

    const ask = Effect.fn("Permission.ask")(function* (given: AssertInput) {
      if (closed) return { id: given.id ?? ID.create(), effect: "deny" as const }
      const input = yield* withTraits(given)
      const since = updates.seen
      const result: Result = yield* evaluateInput(input)
      const value = request(input, result)
      if (result.effect === "ask") yield* caught(yield* create(value, input), since)
      return { id: value.id, effect: result.effect }
    })

    const assert = Effect.fn("Permission.assert")((given: AssertInput) =>
      Effect.gen(function* () {
        if (closed) return yield* Effect.die(new DeclinedError())
        const input = yield* withTraits(given)
        const since = updates.seen
        const result: Result = yield* evaluateInput(input)
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            if (result.effect === "deny") {
              return yield* new BlockedError({
                rules: relevant(input, result.rules),
                permission: input.action,
                resources: input.resources,
                reason: result.message,
              })
            }
            if (result.effect === "allow") return
            const item = yield* create(request(input, result), input)
            return yield* restore(caught(item, since).pipe(Effect.andThen(Deferred.await(item.deferred)))).pipe(
              // Deliberate defect tunnel: leaves wrap execution in blanket `mapError`, which
              // must not convert a user's decline into model-facing tool output. The decline
              // resurfaces as a typed failure at SessionModelRequest.executeTool. A decline
              // WITH feedback (CorrectedError) intentionally stays typed so the leaf can turn
              // it into ToolFailure and the model continues.
              Effect.catchTag("Permission.DeclinedError", (error) => Effect.die(error)),
              // A prompt whose waiter is interrupted (a cancelled call, an interrupted step) is closed for clients
              // the way `close` closes it, so none is left showing a stale question.
              Effect.onExit((exit) =>
                Exit.hasInterrupts(exit) && pending.has(item.request.id)
                  ? bus.publish(Permission.Event.Replied, {
                      sessionID: item.request.sessionID,
                      requestID: item.request.id,
                      reply: "reject",
                    })
                  : Effect.void,
              ),
              Effect.ensuring(
                Effect.sync(() => {
                  pending.delete(item.request.id)
                }),
              ),
            )
          }),
        )
      }),
    )

    const reply = Effect.fn("Permission.reply")((input: ReplyInput) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const existing = pending.get(input.requestID)
          if (!existing) return yield* new NotFoundError({ requestID: input.requestID })
          const revised = input.content === undefined ? undefined : yield* revise(existing, input.reply, input.content)
          // Claimed before anything is published: a question is settled only by whoever takes it out of `pending`, so a
          // reply and the re-check after a mode change (`recheck`) never both settle it.
          if (!claim(input.requestID, existing)) return yield* new NotFoundError({ requestID: input.requestID })
          // A version equal to the file as it was read keeps nothing of the proposal, so it is a reject, as when the
          // person undoes the proposal in the editor.
          const decision = revised === null ? "reject" : input.reply
          yield* bus.publish(Permission.Event.Replied, {
            sessionID: existing.request.sessionID,
            requestID: existing.request.id,
            reply: decision,
            ...(revised ? { files: revised.files } : {}),
          })

          if (decision === "reject") {
            yield* Deferred.fail(
              existing.deferred,
              input.message ? new CorrectedError({ feedback: input.message }) : new DeclinedError(),
            )
            for (const [id, item] of pending) {
              if (item.request.sessionID !== existing.request.sessionID || !claim(id, item)) continue
              yield* bus.publish(Permission.Event.Replied, {
                sessionID: item.request.sessionID,
                requestID: item.request.id,
                reply: "reject",
              })
              // Feedback applies to the whole batch, so parallel asks don't end the step.
              yield* Deferred.fail(
                item.deferred,
                input.message ? new CorrectedError({ feedback: input.message }) : new DeclinedError(),
              )
            }
            return
          }

          // Under managed_permissions_only an "always" reply acts as "once": nothing is saved and no other ask is lifted.
          const always = decision === "always" && !managed.current().restrictions.managed_permissions_only
          if (always && existing.request.save?.length) {
            yield* saved.add({
              projectID: location.project.id,
              action: existing.request.action,
              resources: existing.request.save,
            })
          }
          yield* Deferred.succeed(existing.deferred, revised ? { content: revised.content } : undefined)
          if (!always || !existing.request.save?.length) return

          for (const [id, item] of pending) {
            const result = yield* evaluateInput(asked(item)).pipe(
              Effect.catchTag("Session.NotFoundError", () => Effect.undefined),
            )
            if (result?.effect !== "allow" || !claim(id, item)) continue
            yield* bus.publish(Permission.Event.Replied, {
              sessionID: item.request.sessionID,
              requestID: item.request.id,
              reply: "always",
            })
            yield* Deferred.succeed(item.deferred, undefined)
          }
        }),
      ),
    )

    // Checks a reply's revised content against its question. Only a "once" reply to a question the tool made revisable
    // takes one; anything else is refused before anything is published, so the question stays. `null` means the content
    // equals the file as the question read it.
    const revise = Effect.fnUntraced(function* (existing: Pending, decision: Reply, revision: string) {
      const original = existing.original
      if (decision !== "once")
        return yield* new RevisionError({
          requestID: existing.request.id,
          reason: "Revised content can only be given with a once reply",
        })
      if (!original)
        return yield* new RevisionError({
          requestID: existing.request.id,
          reason: "This question does not take revised content: only an Edit or Write approval does",
        })
      const content = Bom.split(revision).text
      if (content === original.text) return null
      return {
        content,
        files: [{ ...fileDiff(original.file, original.text, content, original.status), place: original.place }],
      }
    })

    // Decides a pending question again with the inputs it kept, and settles it as allowed, once, when it now allows.
    const redecide = Effect.fnUntraced(function* (id: ID, item: Pending) {
      const result = yield* evaluateInput(asked(item)).pipe(
        Effect.catchTag("Session.NotFoundError", () => Effect.undefined),
      )
      if (result?.effect !== "allow") return
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          if (!claim(id, item)) return
          yield* bus.publish(Permission.Event.Replied, {
            sessionID: item.request.sessionID,
            requestID: item.request.id,
            reply: "once",
          })
          yield* Deferred.succeed(item.deferred, undefined)
        }),
      )
    })

    // A question is decided before it is pending, so a mode selected or a root's working directories set in between, whose
    // re-check pass (`recheck`) listed the pending questions before this one was among them, would never reach it. Once
    // it is pending, the mode is read again, and a mode other than the one it was asked in, or an update of its root's
    // directories taken after `since` (the count before it was decided), decides it again here. An update the re-check
    // pass has not taken yet reaches the question there, since it is pending by then.
    const caught = Effect.fnUntraced(function* (item: Pending, since: number) {
      const now = yield* modes
        .resolve(item.request.sessionID)
        .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.undefined))
      const changed = now !== undefined && (updates.roots.get(now.root) ?? 0) > since
      if (now?.rootMode !== item.request.mode || changed) yield* redecide(item.request.id, item)
    })

    // After a session's mode or agent changes (a selection, leaving or entering plan, a revocation by policy), or its
    // root's own working directories do, each pending question of its root's family is decided again with the inputs it
    // kept, plugin hooks included. One that now allows is settled as allowed once; one that now denies or still asks stays
    // pending for the person.
    const recheck = Effect.fn("Permission.recheck")(function* (sessionID: SessionSchema.ID) {
      if (closed || pending.size === 0) return
      const family = (id: SessionSchema.ID) =>
        modes.resolve(id).pipe(
          Effect.map((resolved) => resolved?.root),
          Effect.catchTag("Session.NotFoundError", () => Effect.undefined),
        )
      const root = yield* family(sessionID)
      if (root === undefined) return
      for (const [id, item] of [...pending]) {
        if ((yield* family(item.request.sessionID)) !== root) continue
        yield* redecide(id, item)
      }
    })
    // Every Location's events, not only this one's: a session event reaches only its own session's Location, while a family
    // can span Locations (a root or a child that entered a worktree) and its questions stay where they were asked. The bus
    // keeps to the Location it finds in the subscriber's context, so the subscription runs without one, and each re-check
    // with this one.
    yield* bus.subscribe([
      SessionEvent.PermissionModeSelected,
      SessionEvent.AgentSelected,
      SessionEvent.DirectoriesUpdated,
    ]).pipe(
      Stream.runForEach((event) =>
        Effect.suspend(() => {
          // Counted before the re-check lists the pending questions, so a question pending too late for that list sees
          // the count (`caught`). The event names the root (`WorkingDirectories.set`).
          if (event.type === SessionEvent.DirectoriesUpdated.type)
            updates.roots.set(event.data.sessionID, ++updates.seen)
          return recheck(event.data.sessionID)
        }).pipe(
          Effect.catchCause((cause) => Effect.logError("failed to decide pending questions again", { cause })),
          Effect.provideService(Location.Service, location),
        ),
      ),
      Effect.updateContext((context: Context.Context<never>) => Context.omit(Location.Service)(context)),
      Effect.forkScoped({ startImmediately: true }),
    )

    const list = Effect.fn("Permission.list")(function* () {
      return Array.from(pending.values(), (item) => item.request)
    })

    const get = Effect.fn("Permission.get")(function* (id: ID) {
      return pending.get(id)?.request
    })

    const forSession = Effect.fn("Permission.forSession")(function* (sessionID: SessionSchema.ID) {
      return Array.from(pending.values(), (item) => item.request).filter((request) => request.sessionID === sessionID)
    })

    const callOf = Effect.fn("Permission.callOf")(function* (id: ID) {
      return pending.get(id)?.call
    })

    return Service.of({
      ask,
      assert,
      nativelyAsked,
      check,
      denied,
      allowed,
      hidden,
      consult,
      reply,
      get,
      forSession,
      list,
      callOf,
      close,
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Bus.node,
    Location.node,
    Agent.node,
    SessionStore.node,
    PermissionSaved.node,
    PermissionPolicy.node,
    PermissionMode.readerNode,
    PluginHooks.node,
    ManagedPolicy.node,
    Global.node,
    FSUtil.node,
    MemoryStore.node,
    // Before `MemoryTeam`: with it after, a Location whose config cannot be read failed with an interruption in place
    // of the config's own error (test/location-layer.test.ts, "retries after repairing config reference").
    MemoryAgent.node,
    MemoryTeam.node,
    WorkingDirectories.node,
    ShellSelect.node,
  ],
})

// What a request says that a native rule may name beyond its action and resources (`PermissionMatch.Facts`).
function factsOf(input: Pick<AssertInput, "powershell" | "mcp" | "tool">): PermissionMatch.Facts {
  return { powershell: input.powershell, mcp: input.mcp, tool: input.tool }
}
