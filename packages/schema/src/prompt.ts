import { Schema } from "effect"
import { optional } from "./schema.js"
import { statics } from "./schema.js"
import { Skill } from "./skill.js"

export interface PromptMention extends Schema.Schema.Type<typeof PromptMention> {}
export const PromptMention = Schema.Struct({
  start: Schema.Finite,
  end: Schema.Finite,
  text: Schema.String,
}).annotate({ identifier: "Prompt.Mention" })

export const FileSource = Schema.Union([
  Schema.Struct({ type: Schema.Literal("inline") }),
  Schema.Struct({ type: Schema.Literal("uri"), uri: Schema.String }),
])
  .pipe(Schema.toTaggedUnion("type"))
  .annotate({ identifier: "Prompt.FileSource" })
export type FileSource = typeof FileSource.Type

export const Base64 = Schema.String.check(
  Schema.isPattern(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/),
).annotate({ identifier: "Prompt.Base64" })
export type Base64 = typeof Base64.Type

export interface FileAttachment extends Schema.Schema.Type<typeof FileAttachment> {}
export const FileAttachment = Schema.Struct({
  data: Base64,
  mime: Schema.String,
  source: FileSource,
  name: Schema.String.pipe(optional),
  description: Schema.String.pipe(optional),
  mention: PromptMention.pipe(optional),
})
  .annotate({ identifier: "Prompt.FileAttachment" })
  .pipe(
    statics((schema) => ({
      create: (input: FileAttachment) =>
        schema.make({
          data: input.data,
          mime: input.mime,
          source: input.source,
          name: input.name,
          description: input.description,
          mention: input.mention,
        }),
    })),
  )

export interface AgentAttachment extends Schema.Schema.Type<typeof AgentAttachment> {}
export const AgentAttachment = Schema.Struct({
  name: Schema.String,
  mention: PromptMention.pipe(optional),
}).annotate({ identifier: "Prompt.AgentAttachment" })

export interface SkillAttachment extends Schema.Schema.Type<typeof SkillAttachment> {}
export const SkillAttachment = Schema.Struct({
  id: Skill.ID,
  name: Skill.Name,
  text: Schema.String.pipe(optional),
  mention: PromptMention.pipe(optional),
}).annotate({ identifier: "Prompt.SkillAttachment" })

const Line = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

/**
 * One problem the editor reports in the open file, as its language tools gave it. Every string came from the repository
 * or a tool that read it, so the server writes each on one line, as data, outside its own note.
 */
export interface EditorProblem extends Schema.Schema.Type<typeof EditorProblem> {}
export const EditorProblem = Schema.Struct({
  /** 1-based. */
  line: Line,
  /** 1-based. */
  column: Line,
  severity: Schema.Literals(["error", "warning", "information", "hint"]),
  message: Schema.String,
  code: Schema.String.pipe(optional),
  source: Schema.String.pipe(optional),
}).annotate({ identifier: "Prompt.EditorProblem" })

/**
 * The most problems one editor field may carry. The client sends the open file's errors and warnings, and a large
 * generated file can report tens of thousands, each stored on the message and returned by every read of it, so a field
 * with more is refused at decoding (class 7).
 */
export const EDITOR_PROBLEMS_MAX = 1000

/**
 * What the person's editor showed when the prompt was sent: the file that is open and, optionally, the selected lines
 * and the problems the editor reports in that file. The client converts the editor's positions before sending: lines
 * are 1-based and inclusive, and a selection that ends at column 0 of its last line stops at the line before it. A
 * selection that ends before it starts is dropped at admission, and the prompt is admitted without the field. The read
 * rules decide the whole field by its path, so a file they refuse sends neither its selection nor its problems. A
 * command (`session.command`) accepts the field but does not carry it on. A steer delivered while the agent is still
 * working is stored with the field, but the model is not shown it: only a prompt sent while idle carries the editor
 * context.
 */
export interface EditorContext extends Schema.Schema.Type<typeof EditorContext> {}
export const EditorContext = Schema.Struct({
  /** The absolute path the editor reported. */
  path: Schema.NonEmptyString,
  selection: Schema.Struct({
    start: Line,
    end: Line,
    text: Schema.String,
  }).pipe(optional),
  /**
   * The problems the editor reports in the file, at most `EDITOR_PROBLEMS_MAX`. With them and no selection, the model is
   * told only about these.
   */
  problems: Schema.Array(EditorProblem).check(Schema.isMaxLength(EDITOR_PROBLEMS_MAX)).pipe(optional),
}).annotate({ identifier: "Prompt.EditorContext" })

/**
 * The slash command a prompt was given as: the command's name and its arguments as the person typed them (empty when
 * none). The prompt's text is the command's expansion, which the model reads; a client shows `/name arguments`. The
 * server records it from the command it ran, and no client prompt input carries it.
 */
export interface PromptCommand extends Schema.Schema.Type<typeof PromptCommand> {}
export const PromptCommand = Schema.Struct({
  name: Schema.String,
  arguments: Schema.String,
}).annotate({ identifier: "Prompt.Command" })

export interface Prompt extends Schema.Schema.Type<typeof Prompt> {}
export const Prompt = Schema.Struct({
  text: Schema.String,
  files: Schema.Array(FileAttachment).pipe(optional),
  agents: Schema.Array(AgentAttachment).pipe(optional),
  skills: Schema.Array(SkillAttachment).pipe(optional),
  editor: EditorContext.pipe(optional),
})
  .annotate({ identifier: "Prompt" })
  .pipe(
    statics((schema) => ({
      equivalence: Schema.toEquivalence(schema),
      fromUserMessage: (input: Pick<Prompt, "text" | "files" | "agents" | "skills" | "editor">) =>
        schema.make({
          text: input.text,
          ...(input.files === undefined ? {} : { files: input.files }),
          ...(input.agents === undefined ? {} : { agents: input.agents }),
          ...(input.skills === undefined ? {} : { skills: input.skills }),
          ...(input.editor === undefined ? {} : { editor: input.editor }),
        }),
    })),
  )
