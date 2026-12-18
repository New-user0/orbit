export * as SessionTransfer from "./transfer.js"

import type { PromptMention } from "@orbit/schema/prompt"
import { SessionTransfer } from "@orbit/schema/session-transfer"
import { Tool } from "@orbit/schema/tool"
import { Skill } from "@orbit/schema/skill"
import { eq, inArray } from "drizzle-orm"
import { Clock, Context, DateTime, Effect, Layer, Schema } from "effect"
import { map } from "effect/Array"
import path from "path"
import { body, bodyText, plain } from "@orbit/util/plain"
import { neutralize } from "@orbit/util/reminder-text"
import { makeGlobalNode } from "@orbit/util/effect/app-node"
import { FSUtil } from "@orbit/util/fs-util"
import { Agent } from "../agent.js"
import { App } from "../app.js"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { Location } from "../location.js"
import { LocationServiceMap } from "../location-service-map.js"
import { ManagedPolicy } from "../managed-policy.js"
import { PermissionMode } from "../permission/mode.js"
import { PlanMode } from "../plan-mode.js"
import { Plugin } from "../plugin/service.js"
import { Project } from "../project.js"
import { upsertProject } from "../project/sql.js"
import { AbsolutePath, RelativePath } from "../schema.js"
import { Session } from "../session.js"
import { Snapshot } from "../snapshot.js"
import { WorkspaceTrust } from "../workspace-trust.js"
import { Slug } from "../util/slug.js"
import { SessionEvent } from "./event.js"
import { SessionMessage } from "./message.js"
import { ReminderText } from "./reminder-text.js"
import { SessionProjector } from "./projector.js"
import { SessionProviderContext } from "./provider-context.js"
import { SessionTrust } from "./trust.js"
import { SessionMessageTable, SessionTable } from "./sql.js"
import { StoredTitle } from "./stored-title.js"

export const Data = SessionTransfer.Data
export type Data = SessionTransfer.Data

export class ImportConflictError extends Schema.TaggedError<ImportConflictError>()(
  "SessionTransfer.ImportConflictError",
  { sessionID: Session.ID },
) {}

/**
 * The file's session ID does not have the shape `Session.ID.create()` gives, which a session created under an ID of
 * one's own (`orb --session`, or `id` on create) can lack. It is not repeated here, since it is never trusted as text.
 */
export class InvalidError extends Schema.TaggedError<InvalidError>()("SessionTransfer.InvalidError", {}) {
  override get message() {
    return "The imported session ID does not have the shape of a generated session ID, as one chosen when the session was created may not. Give the file a new generated session ID, and first remove the session it was exported from if that is still stored here, since the file's messages keep their IDs"
  }
}

/**
 * A message ID of the file is taken. Message IDs are unique across every session stored here, so a message the file
 * shares with a stored session, such as the one it was exported from, or with an earlier message of the file cannot be
 * written. `index` names the message by its place in the file, whose ID is not repeated here since it is never trusted
 * as text, and `holder` is the stored session that has it.
 */
export class MessageConflictError extends Schema.TaggedError<MessageConflictError>()(
  "SessionTransfer.MessageConflictError",
  { index: Schema.Number, holder: Schema.optional(Session.ID) },
) {
  override get message() {
    return this.holder === undefined
      ? `Message ${this.index} of the file has the same ID as an earlier message of the file`
      : `Message ${this.index} of the file is already stored, in session ${this.holder}. Remove that session before importing the file`
  }
}

// The exact shape of `Session.ID.create()`: the prefix, twelve hex digits of time, then fourteen base62 characters.
const SESSION_ID = /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/

export interface Interface {
  readonly export: (input: {
    sessionID: Session.ID
    sanitize?: boolean
  }) => Effect.Effect<Data, Session.NotFoundError | Session.MessageDecodeError>
  readonly import: (input: {
    data: Data
    location: Location.Ref
  }) => Effect.Effect<
    Session.Info,
    ImportConflictError | InvalidError | MessageConflictError | Session.NotFoundError | WorkspaceTrust.UntrustedError
  >
}

export class Service extends Context.Service<Service, Interface>()("@orbit/SessionTransfer") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const app = yield* App.Metadata
    const bus = yield* Bus.Service
    const { db } = yield* Database.Service
    const projects = yield* Project.Service
    const trust = yield* WorkspaceTrust.Service
    const fs = yield* FSUtil.Service
    const sessions = yield* Session.Service
    const locations = yield* LocationServiceMap.Service
    const policy = yield* ManagedPolicy.Service
    const host = yield* PermissionMode.Probe
    const encodeMessage = Schema.encodeSync(SessionMessage.Info)

    // The file's agent is kept only when the person has it once the Location's plugins are applied, and it is not
    // hidden: a hidden agent is one of Orbit's own. Otherwise the session runs as the default agent. A Location whose
    // services cannot start cannot tell, so the agent is dropped then too.
    const knownAgent = Effect.fnUntraced(function* (location: Location.Ref, id: Agent.ID | undefined) {
      if (id === undefined) return undefined
      const found = yield* Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        const agents = yield* Agent.Service
        yield* plugins.awaitActivation
        return yield* agents.resolve(id)
      }).pipe(
        Effect.provide(locations.get(LocationServiceMap.canonical(location))),
        Effect.catchCause(() => Effect.succeed(undefined)),
      )
      if (found !== undefined && !found.hidden) return id
      yield* Effect.logWarning("import dropped an agent the person does not have", { agent: plain(id) })
      return undefined
    })

    return Service.of({
      export: Effect.fn("SessionTransfer.export")(function* (input) {
        const data = {
          info: yield* sessions.get(input.sessionID),
          messages: (yield* sessions.messages({ sessionID: input.sessionID, order: "asc" })).filter(isSettled),
        }
        return input.sanitize ? sanitize(data) : data
      }),
      // A session file is as untrusted as a clone (classes 5 and 8). The import keeps its history and takes none of what
      // decides how the session runs: its rules, mode and model come from the person's config, as a new session's do.
      import: Effect.fn("SessionTransfer.import")(function* (input) {
        const sessionID = input.data.info.id
        // The ID names the plan file and appears in reminders, so a wrong shape is refused before anything is written.
        if (!SESSION_ID.test(sessionID)) return yield* new InvalidError()
        // The session works where it lands, so that folder is trusted before anything is read or written for it, as for a
        // session created there (trust-first, class 12).
        yield* SessionTrust.requireAt(input.location.directory).pipe(
          Effect.provideService(FSUtil.Service, fs),
          Effect.provideService(WorkspaceTrust.Service, trust),
        )
        const recorded = yield* db
          .select({ id: SessionTable.id })
          .from(SessionTable)
          .where(eq(SessionTable.id, sessionID))
          .get()
          .pipe(Effect.orDie)
        if (recorded) return yield* new ImportConflictError({ sessionID })
        // A taken message ID would fail the insert below as a defect, which a client reads as a 500, so it is refused
        // here with the rest, for every message of the file whether or not it is written (class 13).
        const ids = input.data.messages.map((message) => message.id)
        const stored = new Map(
          (yield* db
            .select({ id: SessionMessageTable.id, sessionID: SessionMessageTable.session_id })
            .from(SessionMessageTable)
            .where(inArray(SessionMessageTable.id, ids))
            .all()
            .pipe(Effect.orDie)).map((row) => [row.id, row.sessionID]),
        )
        const taken = ids.findIndex((id, index) => stored.has(id) || ids.indexOf(id) !== index)
        if (taken !== -1) return yield* new MessageConflictError({ index: taken, holder: stored.get(ids[taken]) })
        if (input.data.info.parentID) yield* sessions.get(input.data.info.parentID)
        // A child follows its top-level session's mode, so only a top-level session starts in one.
        const start =
          input.data.info.parentID === undefined
            ? yield* PermissionMode.starting(locations, policy, host, input.location, { sessionID }).pipe(
                // Only a requested mode can be refused, and an import requests none.
                Effect.catchTag("PermissionMode.UnavailableError", Effect.die),
              )
            : undefined
        const selected = start === undefined ? undefined : PermissionMode.startSelection(sessionID, start)
        const agent = yield* knownAgent(input.location, input.data.info.agent)
        const project = yield* projects.resolve(input.location.directory)
        yield* upsertProject(db, project).pipe(Effect.orDie)
        const importedAt = yield* Clock.currentTimeMillis
        const subpath = RelativePath.make(
          path.relative(project.directory, input.location.directory).replaceAll("\\", "/"),
        )
        const here = { location: input.location, projectID: project.id, subpath }
        // A native compaction window is replayed to the model as stored, system messages and all, when the route it
        // names matches, and the file's author can name any public route (classes 5 and 8). It is dropped, and the
        // transcript it stands for is replayed instead, as it is for a model that cannot replay the window.
        const windows = input.data.messages.filter(SessionProviderContext.isCheckpoint)
        if (windows.length > 0)
          yield* Effect.logWarning("import dropped native compaction windows", { count: windows.length })
        const settled = yield* Effect.forEach(
          input.data.messages.filter((message) => isSettled(message) && !SessionProviderContext.isCheckpoint(message)),
          checkpoints,
        )
        const messages = settled.map((message, index) => {
          const encoded = encodeMessage(escapeImported(message, here))
          const { id: _, type, ...data } = encoded
          return {
            id: message.id,
            session_id: sessionID,
            type,
            seq: index + 1,
            time_created: DateTime.toEpochMillis(message.time.created),
            data,
          }
        })
        yield* bus
          .publish(
            SessionEvent.Created,
            {
              sessionID,
              parentID: input.data.info.parentID,
              slug: Slug.create(),
              version: app.version,
              projectID: project.id,
              location: input.location,
              subpath,
              title: StoredTitle.of(input.data.info.title),
              agent: start?.mode === "plan" ? PlanMode.agent : agent,
              metadata: input.data.info.metadata,
            },
            {
              location: input.location,
              commit: (seq) =>
                Effect.gen(function* () {
                  if (messages.length > 0) {
                    yield* db.insert(SessionMessageTable).values(messages).run().pipe(Effect.orDie)
                    yield* Bus.reserveSequence(db, sessionID, seq + messages.length)
                  }
                  yield* db
                    .update(SessionTable)
                    .set({
                      cost: input.data.info.cost,
                      tokens_input: input.data.info.tokens.input,
                      tokens_output: input.data.info.tokens.output,
                      tokens_reasoning: input.data.info.tokens.reasoning,
                      tokens_cache_read: input.data.info.tokens.cache.read,
                      tokens_cache_write: input.data.info.tokens.cache.write,
                      time_created: DateTime.toEpochMillis(input.data.info.time.created),
                      time_updated: importedAt,
                      time_idle: input.data.info.time.idle ? DateTime.toEpochMillis(input.data.info.time.idle) : null,
                      time_viewed:
                        input.data.info.time.idle && input.data.info.time.viewed
                          ? Math.min(
                              DateTime.toEpochMillis(input.data.info.time.idle),
                              DateTime.toEpochMillis(input.data.info.time.viewed),
                            )
                          : null,
                      idle_outcome: input.data.info.time.idle ? (input.data.info.outcome ?? null) : null,
                      time_archived: input.data.info.time.archived
                        ? DateTime.toEpochMillis(input.data.info.time.archived)
                        : null,
                    })
                    .where(eq(SessionTable.id, sessionID))
                    .run()
                    .pipe(Effect.orDie)
                }),
            },
          )
          .pipe(
            Effect.catchDefect((defect) =>
              defect instanceof SessionProjector.SessionAlreadyProjected
                ? Effect.fail(new ImportConflictError({ sessionID }))
                : Effect.die(defect),
            ),
          )
        // After the messages, so that it takes a sequence they leave free. A failure before it leaves the session in
        // default, which asks more, never less.
        if (selected !== undefined)
          yield* bus.publish(SessionEvent.PermissionModeSelected, selected, { location: input.location })
        return yield* sessions.get(sessionID).pipe(Effect.orDie)
      }),
    })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [
    App.node,
    Bus.node,
    Database.node,
    LocationServiceMap.node,
    ManagedPolicy.node,
    PermissionMode.probeNode,
    Project.node,
    FSUtil.node,
    Session.node,
    WorkspaceTrust.node,
  ],
})

// An imported file is as untrusted as a clone, so the import writes the text that the live publishers escape through
// the same escapers: a tool part's display name through `plain`, and a recap's text through `body`, as SessionRecap
// stores it. The stored text never holds a control or bidi character, and `body` leaves text it already escaped as it
// is, since it does not touch a backslash. Every string that lowering sends to the model as user text without escaping
// it loses every envelope look-alike (class 5), escaped as a live shell or subagent row is when lowered: a synthetic
// row's text, most of which Orbit lowers as its own envelopes, a prompt's text and its skills' text (escaped together),
// a skill row's text and a shell row's command. The escape leaves no `<` of a tag behind, so a row escaped again when
// lowered reads the same.
//
// A move names folders of the machine the file came from, and a session diff starts the Location services of the folder
// a move row names and runs git there, so a UNC name would make Orbit reach a host the file picks (classes 4 and 5).
// Every imported move names the folder the session is imported into instead, with its project and subpath: the file's
// checkpoints are trees of that folder's repository as a file without moves already has them, and no stored row names
// any other place, so neither a diff, a revert, lowering nor a client can reach one.
//
// A prompt's text, its slash command and a shell row's command go back into the person's input: `/rewind`, `/undo`,
// `/fork` and Mini's history put them there as the person's own, byte for byte (class 9). The import writes them out
// with `bodyText`, the set the terminal UI draws a body with, so what goes back is what the transcript drew and never
// a control, bidi or format character that the file chose. A mention's place counts the cells of the prompt as it was
// typed, so once the escape moves the text a mention no longer points at what it names: the attachment stays and loses
// its place, as a mention without one does.
//
// The rows after the last idle marker decide the next turn (`SessionTurn.current`): a prompt's `turn` sets its limits
// and fallback model, and a runner notice (a synthetic row's `metadata.notice`) can name a fallback model that replaces
// the session's own and counts toward the turn's continuations. An import records no idle marker, and the person's next
// prompt steers into the turn the file ended in, so every imported row loses both: the file picks no model or budget
// (class 8).
export function escapeImported(
  message: SessionMessage.Info,
  here: { location: Location.Ref; projectID: Project.ID; subpath: RelativePath },
): SessionMessage.Info {
  if (message.type === "recap") return { ...message, text: body(message.text) }
  if (message.type === "synthetic") {
    const { notice: _, ...metadata } = message.metadata ?? {}
    return { ...message, text: neutralize(message.text), metadata: message.metadata && metadata }
  }
  if (message.type === "skill") return { ...message, text: neutralize(message.text) }
  // A live system row is an instruction update that Orbit wrote, and it reaches the model as a system message. An
  // imported one is the file's text, so it is stored as a synthetic row and reaches the model as user text (class 8).
  if (message.type === "system")
    return {
      id: message.id,
      type: "synthetic",
      text: neutralize(message.text),
      description: message.description,
      time: message.time,
    }
  if (message.type === "user") {
    // Lowering sends the skills' text and then the prompt's text as parts of one user message, and a chat adapter joins
    // those parts, so they are escaped together: a tag cut across two fields is escaped in the field that holds its `<`.
    // A skill without text, which lowering leaves out, stands in as an empty part: it adds nothing to the parts joined
    // with nothing, and only a second line break beside one to the parts joined with a line break, so no match moves.
    const parts = ReminderText.neutralizeParts([
      ...(message.skills ?? []).map((skill) => skill.text ?? ""),
      message.text,
    ])
    const { turn: _, ...prompt } = message
    const text = bodyText(parts[parts.length - 1])
    const moved = text !== parts[parts.length - 1]
    const place = <T extends { mention?: PromptMention }>(item: T) => (moved ? { ...item, mention: undefined } : item)
    return {
      ...prompt,
      text,
      command: message.command && {
        name: bodyText(message.command.name),
        arguments: bodyText(message.command.arguments),
      },
      files: message.files?.map(place),
      agents: message.agents?.map(place),
      skills: message.skills?.map((skill, index) =>
        place(skill.text === undefined ? skill : { ...skill, text: parts[index] }),
      ),
    }
  }
  if (message.type === "shell") return { ...message, command: bodyText(neutralize(message.command)) }
  if (message.type === "location-switched") return { ...message, ...here, previous: message.previous && here }
  if (message.type !== "assistant") return message
  return {
    ...message,
    content: message.content.map((part) =>
      part.type === "tool" && part.displayName !== undefined ? { ...part, displayName: plain(part.displayName) } : part,
    ),
  }
}

// A step's checkpoints and changed paths reach git and the restore (class 5). A checkpoint that is not a tree ID, or a
// path that is not a plain name inside the work tree, is dropped with one log line, and the message keeps the rest
// (class 7).
const checkpoints = Effect.fnUntraced(function* (message: SessionMessage.Info) {
  if (message.type !== "assistant" || !message.snapshot) return message
  const snapshot = message.snapshot
  const start = snapshot.start === undefined || Snapshot.isTree(snapshot.start) ? snapshot.start : undefined
  const end = snapshot.end === undefined || Snapshot.isTree(snapshot.end) ? snapshot.end : undefined
  const files = snapshot.files?.filter(plainPath)
  const dropped = [
    start !== snapshot.start ? "start" : undefined,
    end !== snapshot.end ? "end" : undefined,
    files?.length !== snapshot.files?.length ? "files" : undefined,
  ].filter((field) => field !== undefined)
  if (dropped.length === 0) return message
  yield* Effect.logWarning("import dropped checkpoint fields that are not well formed", {
    messageID: message.id,
    fields: dropped,
  })
  return { ...message, snapshot: { start, end, files } }
})

// An empty name and an absolute one have an empty part, so the part check refuses them too.
function plainPath(file: string) {
  return !/[\\:\0]/.test(file) && file.split("/").every((part) => part !== "" && part !== "." && part !== "..")
}

function isSettled(message: SessionMessage.Info) {
  if (message.type === "assistant") return message.time.completed !== undefined
  if (message.type === "shell" || message.type === "compaction") return message.status !== "running"
  return true
}

function redact(kind: string, id: string, value: string) {
  return value.trim() ? `[redacted:${kind}:${id}]` : value
}

function metadata(kind: string, id: string, value: Readonly<Record<string, unknown>> | undefined) {
  if (!value) return value
  return Object.keys(value).length > 0 ? { redacted: `${kind}:${id}` } : value
}

function sanitize(data: Data): Data {
  return {
    info: {
      ...data.info,
      title: data.info.title === undefined ? undefined : redact("session-title", data.info.id, data.info.title),
      metadata:
        data.info.metadata && Object.keys(data.info.metadata).length > 0
          ? { redacted: `session-metadata:${data.info.id}` }
          : data.info.metadata,
      location: {
        ...data.info.location,
        directory: AbsolutePath.make(`/${redact("session-directory", data.info.id, data.info.location.directory)}`),
      },
      revert: data.info.revert
        ? {
            ...data.info.revert,
            files: data.info.revert.files?.map((file, index) => ({
              ...file,
              file: redact("revert-file", String(index), file.file),
              patch: redact("revert-patch", String(index), file.patch),
            })),
          }
        : undefined,
    },
    messages: data.messages.map(sanitizeMessage),
  }
}

function sanitizeMessage(message: SessionMessage.Info): SessionMessage.Info {
  const meta = metadata("message-metadata", message.id, message.metadata)
  if (message.type === "user")
    return {
      ...message,
      metadata: meta,
      text: redact("text", message.id, message.text),
      // The arguments are what the person typed, so they go as the text does, and the name as a skill's or an agent's.
      command: message.command
        ? {
            name: redact("command-name", message.id, message.command.name),
            arguments: redact("command-arguments", message.id, message.command.arguments),
          }
        : undefined,
      files: message.files?.map((file, index) => ({
        ...file,
        data: "",
        source: { type: "inline" },
        name: file.name === undefined ? undefined : redact("file-name", String(index), file.name),
        description:
          file.description === undefined ? undefined : redact("file-description", String(index), file.description),
        mention: file.mention
          ? { ...file.mention, text: redact("file-mention", String(index), file.mention.text) }
          : undefined,
      })),
      agents: message.agents?.map((agent, index) => ({
        ...agent,
        name: redact("agent-name", String(index), agent.name),
        mention: agent.mention
          ? { ...agent.mention, text: redact("agent-mention", String(index), agent.mention.text) }
          : undefined,
      })),
      editor: message.editor
        ? {
            path: redact("editor-path", message.id, message.editor.path),
            selection: message.editor.selection
              ? {
                  ...message.editor.selection,
                  text: redact("editor-selection", message.id, message.editor.selection.text),
                }
              : undefined,
          }
        : undefined,
      skills: message.skills?.map((skill, index) => ({
        ...skill,
        name: Skill.Name.make(redact("skill-name", String(index), skill.name)),
        text: skill.text === undefined ? undefined : redact("skill", String(index), skill.text),
        mention: skill.mention
          ? { ...skill.mention, text: redact("skill-mention", String(index), skill.mention.text) }
          : undefined,
      })),
    }
  if (message.type === "synthetic")
    return {
      ...message,
      metadata: meta,
      text: redact("synthetic", message.id, message.text),
      description:
        message.description === undefined
          ? undefined
          : redact("synthetic-description", message.id, message.description),
    }
  if (message.type === "system") return { ...message, metadata: meta, text: redact("system", message.id, message.text) }
  if (message.type === "skill") return { ...message, metadata: meta, text: redact("skill", message.id, message.text) }
  // The away summary restates the task and the next step, so it is transcript content like any other.
  if (message.type === "recap") return { ...message, metadata: meta, text: redact("recap", message.id, message.text) }
  if (message.type === "shell")
    return {
      ...message,
      metadata: meta,
      command: redact("shell-command", message.id, message.command),
      output: message.output
        ? { ...message.output, output: redact("shell-output", message.id, message.output.output) }
        : undefined,
    }
  if (message.type === "assistant")
    return {
      ...message,
      metadata: meta,
      content: message.content.map((content) => {
        if (content.type === "text")
          return {
            ...content,
            text: redact("text", message.id, content.text),
            state: content.state ? { redacted: `text-state:${message.id}` } : undefined,
          }
        if (content.type === "reasoning")
          return {
            ...content,
            text: redact("reasoning", message.id, content.text),
            state: content.state ? { redacted: `reasoning-state:${message.id}` } : undefined,
          }
        return {
          ...content,
          providerState: content.providerState ? { redacted: `tool-provider-state:${message.id}` } : undefined,
          providerResultState: content.providerResultState
            ? { redacted: `tool-provider-result-state:${message.id}` }
            : undefined,
          // The override describes the content redacted below, so an import of it would wrap a result it does not fit.
          override: undefined,
          state: sanitizeToolState(message.id, content.state),
        }
      }),
    }
  if (message.type === "compaction") {
    if (message.status === "failed")
      return {
        ...message,
        metadata: meta,
      }
    return {
      ...message,
      metadata: meta,
      summary: redact("compaction-summary", message.id, message.summary),
      recent: redact("compaction-recent", message.id, message.recent),
      ...(message.status === "completed"
        ? { providerState: metadata("compaction-provider-state", message.id, message.providerState) }
        : {}),
    }
  }
  return { ...message, metadata: meta }
}

function sanitizeToolState(id: string, state: SessionMessage.ToolState): SessionMessage.ToolState {
  if (state.status === "streaming") return { ...state, input: redact("tool-input", id, state.input) }
  if (state.status === "running")
    return { ...state, input: { redacted: `tool-input:${id}` }, metadata: { redacted: `tool-metadata:${id}` } }
  const meta = state.metadata === undefined ? undefined : { redacted: `tool-metadata:${id}` }
  if (state.status === "completed")
    return {
      ...state,
      input: { redacted: `tool-input:${id}` },
      content: map(state.content, (item) => sanitizeToolContent(id, item)),
      metadata: meta,
    }
  return {
    ...state,
    input: { redacted: `tool-input:${id}` },
    content: state.content ? map(state.content, (item) => sanitizeToolContent(id, item)) : undefined,
    metadata: meta,
  }
}

function sanitizeToolContent(id: string, content: Tool.Content): Tool.Content {
  if (content.type === "text") return { ...content, text: redact("tool-output", id, content.text) }
  return {
    ...content,
    uri: redact("tool-file-uri", id, content.uri),
    name: content.name === undefined ? undefined : redact("tool-file-name", id, content.name),
  }
}
