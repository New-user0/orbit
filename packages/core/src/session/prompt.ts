export * as SessionPrompt from "./prompt.js"

import { Base64, FileAttachment, Prompt, PromptCommand } from "@orbit/schema/prompt"
import { PromptInput } from "@orbit/schema/prompt-input"
import { SessionInbox } from "@orbit/schema/session-inbox"
import type { Session } from "@orbit/schema/session"
import type { SessionMessage } from "@orbit/schema/session-message"
import type { SessionTurn } from "@orbit/schema/session-turn"
import { FSUtil } from "@orbit/util/fs-util"
import { Effect } from "effect"
import path from "path"
import { fileURLToPath } from "url"
import { Image } from "../image.js"
import { Agent } from "../agent.js"
import { FileAccess, leadsOf } from "../file-access.js"
import { Instance } from "../instance/service.js"
import { Mime } from "../mime.js"
import { Permission } from "../permission.js"
import { Plugin } from "../plugin/service.js"
import { PluginHooks } from "../plugin/hooks.js"
import { Skill } from "../skill.js"
import { AttachmentError, OutputSchemaError, SkillNotFoundError } from "./error.js"
import { SessionOutput } from "./output.js"

export type Input = {
  text: string
  files?: PromptInput.Prompt["files"]
  agents?: PromptInput.Prompt["agents"]
  skills?: PromptInput.Prompt["skills"]
  /** Not part of the plugin `session.prompt` hook payload: it is carried around the hook as admitted. */
  editor?: PromptInput.Prompt["editor"]
  /**
   * The slash command this prompt is the expansion of, from the command the server ran (`SessionCommand.execute`); no
   * client input carries it. Not part of the plugin `session.prompt` hook payload either.
   */
  command?: PromptCommand
  metadata?: Record<string, unknown>
  /** Limits and a fallback for the turn this prompt belongs to. */
  turn?: SessionTurn.Options
  delivery?: SessionInbox.Delivery
}

export const prepare = Effect.fn("SessionPrompt.prepare")(function* (request: {
  session: Session.Info
  messageID: SessionMessage.ID
  input: Input
}) {
  const fs = yield* FSUtil.Service
  const instances = yield* Instance.Service

  // Refused before anything is written, so a schema that cannot be enforced leaves no inbox row and no request.
  const output = request.input.turn?.output
  if (output) {
    const compiled = SessionOutput.compile(output.schema)
    if (!compiled.ok) return yield* new OutputSchemaError({ message: compiled.message })
  }

  return yield* Effect.gen(function* () {
    yield* Plugin.awaitActivation
    const hooks = yield* PluginHooks.Service
    const event = yield* hooks.trigger("session", "prompt", {
      sessionID: request.session.id,
      messageID: request.messageID,
      prompt: structuredClone({
        text: request.input.text,
        files: request.input.files?.slice(),
        agents: request.input.agents?.slice(),
        skills: request.input.skills?.slice(),
      }),
      metadata: structuredClone(request.input.metadata),
      delivery: request.input.delivery ?? "steer",
    })
    const input = event.prompt
    const agents = input.agents ? yield* startableAgents(input.agents) : undefined
    const editor = request.input.editor ? yield* readableEditor(request.session, request.input.editor) : undefined
    const files = input.files
      ? (yield* Effect.forEach(input.files, (file) => materializeAttachment(request.session, file), {
          concurrency: 8,
        })).filter((file) => file !== undefined)
      : undefined
    const requested = input.skills
    const selected = yield* Effect.gen(function* () {
      if (!requested?.length) return undefined
      const skillService = yield* Skill.Service
      const prepared = new Map<Skill.ID, Skill.Name>()
      return yield* Effect.forEach(requested, (attachment) =>
        Effect.gen(function* () {
          const name = prepared.get(attachment.id)
          if (name !== undefined) return { id: attachment.id, name, mention: attachment.mention }
          const skill = yield* skillService.get(attachment.id)
          if (!skill) return yield* new SkillNotFoundError({ skill: attachment.id })
          prepared.set(skill.id, skill.name)
          return {
            id: skill.id,
            name: skill.name,
            text: (yield* Skill.prepare(fs, skill).pipe(Effect.orDie)).output,
            mention: attachment.mention,
          }
        }),
      )
    })
    return {
      type: "user",
      payload: SessionInbox.UserPayload.make({
        ...Prompt.make({
          text: input.text,
          agents,
          files,
          skills: selected?.length ? selected : undefined,
          editor,
        }),
        ...(request.input.command === undefined ? {} : { command: request.input.command }),
        metadata: event.metadata,
        turn: request.input.turn,
      }),
      delivery: SessionInbox.Delivery.make(event.delivery),
    } satisfies SessionInbox.Item
  }).pipe(instances.provide(request.session))
})

// A mention of an agent that the subagent tool cannot start costs only itself: the hint would name something the model
// cannot use. In a folder that is not trusted a repository's own agents are not loaded, so their names drop here too.
const startableAgents = Effect.fn("SessionPrompt.startableAgents")(function* (
  requested: NonNullable<PromptInput.Prompt["agents"]>,
) {
  const service = yield* Agent.Service
  const known = yield* Effect.forEach(requested, (attachment) =>
    service.get(Agent.ID.make(attachment.name)).pipe(
      Effect.flatMap((agent) =>
        agent !== undefined && agent.mode !== "primary"
          ? Effect.succeed(true)
          : Effect.logWarning("A mentioned agent cannot be started, so it was dropped from the prompt").pipe(
              Effect.annotateLogs({ agent: attachment.name }),
              Effect.as(false),
            ),
      ),
    ),
  )
  return requested.filter((_, index) => known[index])
})

// The editor's file reaches the model without a read, so the person's read rules decide here, on the server, with the
// read tool's own resolver. It asks nobody and opens nothing. One bad field costs only itself: the prompt is admitted
// without it.
const readableEditor = Effect.fn("SessionPrompt.readableEditor")(function* (
  session: Session.Info,
  editor: NonNullable<PromptInput.Prompt["editor"]>,
) {
  const dropped = (reason: string) =>
    Effect.logWarning("The editor context was dropped from the prompt").pipe(
      Effect.annotateLogs({ reason, sessionID: session.id }),
      Effect.as(undefined),
    )
  // Only the home spellings the resolver expands pass as they are: `~`, `~/` and, on Windows, `~\`. Any other leading `~`
  // (`~name/...`) would resolve under the session folder, so it is a relative path like the rest.
  const home =
    editor.path === "~" || editor.path.startsWith("~/") || (process.platform === "win32" && editor.path.startsWith("~\\"))
  if (!home && !path.isAbsolute(editor.path))
    return yield* dropped("path is not absolute")
  if (editor.selection && editor.selection.end < editor.selection.start) return yield* dropped("selection ends before it starts")
  const decided = yield* readCheck(session, editor.path)
  if (decided.refused !== undefined) return yield* dropped(decided.refused)
  return editor
})

// Why the read rules, and through them the configuration policies, refuse `file` to the model at admission, where no
// tool reads it, or the place they let through, which is the one to read. It locates the path as the read tool does, so
// a share or device spelling is refused before anything of it is looked at on disk (class 4), asks nobody and opens
// nothing. A place outside the project is decided as the read tool decides it: the read
// rules, and a deny for the folder it is in (`external_directory`), the folder itself for a folder (classes 3 and 8).
const readCheck = Effect.fn("SessionPrompt.readCheck")(function* (session: Session.Info, file: string) {
  const access = yield* FileAccess.Service
  const permission = yield* Permission.Service
  const target = yield* access.locate(file).pipe(Effect.option)
  if (target._tag === "None") return { refused: "path names a device or a share, or could not be resolved" }
  const base = { sessionID: session.id, agent: session.agent }
  const external = access.externalRequest([target.value], base)
  const [read, folder] = yield* Effect.forEach(
    [
      {
        action: "Read",
        resources: [target.value.resource],
        save: ["*"],
        metadata: { paths: [target.value.place] },
        ...leadsOf([target.value]),
        ...base,
      },
      ...(external === undefined ? [] : [external]),
    ],
    (request) => permission.denied(request).pipe(Effect.orElseSucceed(() => true)),
  )
  if (read) return { refused: "a read rule denies the path" }
  if (folder) return { refused: "a rule denies the folder the path is in" }
  return { place: target.value.place }
})

// A mentioned file or folder that a read rule or a policy refuses is left out of the prompt with one log line, as the
// editor field is (classes 3 and 8): it reaches the model whole without a read. The prompt is admitted without it.
const materializeAttachment = Effect.fn("SessionPrompt.materializeAttachment")(function* (
  session: Session.Info,
  input: PromptInput.FileAttachment,
) {
  const label = attachmentLabel(input)
  const resolved = input.uri.startsWith("data:")
    ? {
        bytes: yield* decodeDataURL(input.uri, label),
        source: { type: "inline" as const },
        start: undefined,
        end: undefined,
        name: undefined,
        // Embedded text declares itself; sniffing it would read text that starts with "BM" as an image.
        mime: /^data:text\/plain[;,]/i.test(input.uri) ? "text/plain" : undefined,
      }
    : yield* readFileAttachment(session, input.uri)
  if (resolved === undefined) return undefined
  if (resolved.bytes.byteLength > MAX_ATTACHMENT_BYTES)
    return yield* new AttachmentError({
      uri: label,
      message: `Attachment exceeds the ${MAX_ATTACHMENT_BYTES} byte limit: ${label}`,
    })

  const mime = resolved.mime ?? Mime.detect(resolved.bytes)
  const content =
    mime === "text/plain" && resolved.start !== undefined
      ? Buffer.from(
          Buffer.from(resolved.bytes)
            .toString("utf8")
            .split("\n")
            .slice(resolved.start - 1, resolved.end)
            .join("\n"),
        )
      : resolved.bytes
  const normalized = yield* normalizeImageAttachment(input, Buffer.from(content).toString("base64"), mime)
  return FileAttachment.create({
    data: normalized.data,
    mime: normalized.mime,
    source: resolved.source,
    name: input.name ?? resolved.name,
    description: input.description,
    mention: input.mention,
  })
})

const normalizeImageAttachment = Effect.fn("SessionPrompt.normalizeImageAttachment")(function* (
  input: PromptInput.FileAttachment,
  data: string,
  mime: string,
) {
  if (!mime.startsWith("image/")) return { data: Base64.make(data), mime }
  const image = yield* Image.Service
  const label = attachmentLabel(input)
  const content = { uri: label, content: data, encoding: "base64" as const, mime }
  const normalized = yield* image.normalize(label, content).pipe(
    Effect.catchTag("Image.ResizerUnavailableError", () => Effect.succeed({ content })),
    Effect.mapError((error) => new AttachmentError({ uri: label, message: error.message })),
  )
  return { data: Base64.make(normalized.content.content), mime: normalized.content.mime }
})

const readFileAttachment = Effect.fn("SessionPrompt.readFileAttachment")(function* (
  session: Session.Info,
  uri: string,
) {
  const fs = yield* FSUtil.Service
  const url = yield* Effect.try({
    try: () => new URL(uri),
    catch: () => new AttachmentError({ uri, message: `Invalid attachment URI: ${uri}` }),
  })
  if (url.protocol !== "file:")
    return yield* new AttachmentError({ uri, message: `Unsupported attachment URI: ${uri}` })
  const start = positiveInt(url.searchParams.get("start"))
  const end = positiveInt(url.searchParams.get("end"))
  const file = yield* Effect.try({
    try: () => {
      url.search = ""
      url.hash = ""
      return fileURLToPath(url)
    },
    catch: () => new AttachmentError({ uri, message: `Invalid file URI: ${uri}` }),
  })
  // Decided before anything of the path is opened, as the read tool decides it, and the place decided is what is read.
  const decided = yield* readCheck(session, file)
  if (decided.refused !== undefined)
    return yield* Effect.logWarning("A mentioned file was dropped from the prompt").pipe(
      Effect.annotateLogs({ reason: decided.refused, sessionID: session.id, uri }),
      Effect.as(undefined),
    )
  const target = decided.place
  const info = yield* fs
    .stat(target)
    .pipe(Effect.mapError(() => new AttachmentError({ uri, message: `Unable to read attachment: ${uri}` })))
  if (info.type === "Directory") {
    const entries = yield* fs
      .readDirectoryEntries(target)
      .pipe(Effect.mapError(() => new AttachmentError({ uri, message: `Unable to read attachment: ${uri}` })))
    return {
      bytes: Buffer.from(
        entries
          .filter((entry) => entry.type === "file" || entry.type === "directory")
          .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "directory" ? -1 : 1))
          .map((entry) => entry.name + (entry.type === "directory" ? path.sep : ""))
          .join("\n"),
      ),
      source: { type: "uri" as const, uri },
      start: undefined,
      end: undefined,
      name: path.basename(file),
      mime: "application/x-directory",
    }
  }
  if (info.type !== "File") return yield* new AttachmentError({ uri, message: `Attachment is not a file: ${uri}` })
  if (Number(info.size) > MAX_ATTACHMENT_BYTES)
    return yield* new AttachmentError({
      uri,
      message: `Attachment exceeds the ${MAX_ATTACHMENT_BYTES} byte limit: ${uri}`,
    })
  const bytes = yield* fs
    .readFile(target)
    .pipe(Effect.mapError(() => new AttachmentError({ uri, message: `Unable to read attachment: ${uri}` })))
  return { bytes, source: { type: "uri" as const, uri }, start, end, name: path.basename(file), mime: undefined }
})

const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024

// A data URL is the whole file; errors and logs must name the attachment, not echo its bytes.
function attachmentLabel(input: PromptInput.FileAttachment) {
  return input.name ?? (input.uri.startsWith("data:") ? "inline attachment" : input.uri)
}

function decodeDataURL(uri: string, label: string) {
  return Effect.try({
    try: () => {
      const comma = uri.indexOf(",")
      if (comma === -1) throw new Error("Invalid data URL")
      const metadata = uri.slice(5, comma)
      const payload = uri.slice(comma + 1)
      if (!metadata.split(";").some((part) => part.toLowerCase() === "base64"))
        return Buffer.from(decodeURIComponent(payload))
      const bytes = Buffer.from(payload, "base64")
      if (bytes.toString("base64") !== payload) throw new Error("Non-canonical base64")
      return bytes
    },
    catch: () => new AttachmentError({ uri: label, message: `Invalid attachment data URL: ${label}` }),
  })
}

function positiveInt(value: string | null) {
  if (value === null) return
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
}
