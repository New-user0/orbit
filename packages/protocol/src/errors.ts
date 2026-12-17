import { Schema } from "effect"
import { Permission } from "@orbit/schema/permission"
import { AbsolutePath } from "@orbit/schema/schema"
import { Skill } from "@orbit/schema/skill"

export class InvalidRequestError extends Schema.TaggedError<InvalidRequestError>()(
  "InvalidRequestError",
  {
    message: Schema.String,
    kind: Schema.optional(Schema.String),
    field: Schema.optional(Schema.String),
  },
  { httpApiStatus: 400 },
) {}

export class RpcError extends Schema.TaggedError<RpcError>()(
  "RpcError",
  {
    type: Schema.String,
    message: Schema.String,
    data: Schema.optional(Schema.Unknown),
  },
  { httpApiStatus: 400 },
) {}

export class RpcInternalError extends Schema.TaggedError<RpcInternalError>()(
  "RpcInternalError",
  {
    type: Schema.Literals(["rpc.internal", "rpc.invalid_output"]),
    message: Schema.String,
    data: Schema.optional(Schema.Unknown),
  },
  { httpApiStatus: 500 },
) {}

export class UnauthorizedError extends Schema.TaggedError<UnauthorizedError>()(
  "UnauthorizedError",
  { message: Schema.String },
  { httpApiStatus: 401 },
) {}

export class ConflictError extends Schema.TaggedError<ConflictError>()(
  "ConflictError",
  {
    message: Schema.String,
    resource: Schema.optional(Schema.String),
  },
  { httpApiStatus: 409 },
) {}

export class SessionBusyError extends Schema.TaggedError<SessionBusyError>()(
  "SessionBusyError",
  {
    sessionID: Schema.String,
    message: Schema.String,
  },
  { httpApiStatus: 409 },
) {}

/**
 * A session interrupt ended a prompt's admission while it was still being prepared, so nothing was admitted. A request
 * that names the same message ID again gets this answer while the server keeps it. The message is a fixed sentence.
 */
export class PromptInterruptedError extends Schema.TaggedError<PromptInterruptedError>()(
  "PromptInterruptedError",
  {
    sessionID: Schema.String,
    messageID: Schema.String,
    message: Schema.String,
  },
  { httpApiStatus: 409 },
) {}

/**
 * A code-only rewind that cannot put a prompt's files back: the folder takes no snapshots (`disabled`), the message has
 * no checkpoint (`no-checkpoint`), or the restore failed (`failed`). The message is a fixed sentence.
 */
export class RewindFilesError extends Schema.TaggedError<RewindFilesError>()(
  "RewindFilesError",
  {
    sessionID: Schema.String,
    messageID: Schema.String,
    reason: Schema.Literals(["disabled", "no-checkpoint", "failed"]),
    message: Schema.String,
  },
  { httpApiStatus: 409 },
) {}

export class ServiceUnavailableError extends Schema.TaggedError<ServiceUnavailableError>()(
  "ServiceUnavailableError",
  {
    message: Schema.String,
    service: Schema.optional(Schema.String),
  },
  { httpApiStatus: 503 },
) {}

export class UnknownError extends Schema.TaggedError<UnknownError>()(
  "UnknownError",
  {
    message: Schema.String,
    ref: Schema.optional(Schema.String),
  },
  { httpApiStatus: 500 },
) {}

export class ProviderNotFoundError extends Schema.TaggedError<ProviderNotFoundError>()(
  "ProviderNotFoundError",
  {
    providerID: Schema.String,
    message: Schema.String,
  },
  { httpApiStatus: 404 },
) {}

export class IntegrationNotFoundError extends Schema.TaggedError<IntegrationNotFoundError>()(
  "IntegrationNotFoundError",
  {
    integrationID: Schema.String,
    message: Schema.String,
  },
  { httpApiStatus: 404 },
) {}

export class IntegrationAttemptNotFoundError extends Schema.TaggedError<IntegrationAttemptNotFoundError>()(
  "IntegrationAttemptNotFoundError",
  {
    integrationID: Schema.String,
    attemptID: Schema.String,
    message: Schema.String,
  },
  { httpApiStatus: 404 },
) {}

export class IntegrationMethodNotFoundError extends Schema.TaggedError<IntegrationMethodNotFoundError>()(
  "IntegrationMethodNotFoundError",
  {
    integrationID: Schema.String,
    methodID: Schema.String,
    message: Schema.String,
  },
  { httpApiStatus: 404 },
) {}

export class ProjectNotFoundError extends Schema.TaggedError<ProjectNotFoundError>()(
  "ProjectNotFoundError",
  {
    projectID: Schema.String,
    message: Schema.String,
  },
  { httpApiStatus: 404 },
) {}

export class FileNotFoundError extends Schema.TaggedError<FileNotFoundError>()(
  "FileNotFoundError",
  {
    path: Schema.String,
    message: Schema.String,
  },
  { httpApiStatus: 404 },
) {}

export class AgentNotFoundError extends Schema.TaggedError<AgentNotFoundError>()(
  "AgentNotFoundError",
  {
    agentID: Schema.String,
    message: Schema.String,
  },
  { httpApiStatus: 404 },
) {}

export class SessionNotFoundError extends Schema.TaggedError<SessionNotFoundError>()(
  "SessionNotFoundError",
  {
    sessionID: Schema.String,
    message: Schema.String,
  },
  { httpApiStatus: 404 },
) {}

/**
 * The request is only answered for a main session, and this one is a child of `parentID`. The message names both, so a
 * client can ask for the main session instead.
 */
export class MainSessionOnlyError extends Schema.TaggedError<MainSessionOnlyError>()(
  "MainSessionOnlyError",
  {
    sessionID: Schema.String,
    parentID: Schema.String,
    message: Schema.String,
  },
  { httpApiStatus: 409 },
) {}

export class MessageNotFoundError extends Schema.TaggedError<MessageNotFoundError>()(
  "MessageNotFoundError",
  {
    sessionID: Schema.String,
    messageID: Schema.String,
    message: Schema.String,
  },
  { httpApiStatus: 404 },
) {}

export class SkillNotFoundError extends Schema.TaggedError<SkillNotFoundError>()(
  "SkillNotFoundError",
  {
    skill: Skill.ID,
    message: Schema.String,
  },
  { httpApiStatus: 404 },
) {}

export class McpServerNotFoundError extends Schema.TaggedError<McpServerNotFoundError>()(
  "McpServerNotFoundError",
  {
    server: Schema.String,
    message: Schema.String,
  },
  { httpApiStatus: 404 },
) {}

export class CommandNotFoundError extends Schema.TaggedError<CommandNotFoundError>()(
  "CommandNotFoundError",
  {
    command: Schema.String,
    message: Schema.String,
  },
  { httpApiStatus: 404 },
) {}

export class CommandExecutionError extends Schema.TaggedError<CommandExecutionError>()(
  "CommandExecutionError",
  {
    command: Schema.String,
    message: Schema.String,
  },
  { httpApiStatus: 500 },
) {}

export class InvalidCursorError extends Schema.TaggedError<InvalidCursorError>()(
  "InvalidCursorError",
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

export class PermissionNotFoundError extends Schema.TaggedError<PermissionNotFoundError>()(
  "PermissionNotFoundError",
  {
    requestID: Schema.String,
    message: Schema.String,
  },
  { httpApiStatus: 404 },
) {}

export class FormNotFoundError extends Schema.TaggedError<FormNotFoundError>()(
  "FormNotFoundError",
  {
    id: Schema.String,
    message: Schema.String,
  },
  { httpApiStatus: 404 },
) {}

export class FormAlreadySettledError extends Schema.TaggedError<FormAlreadySettledError>()(
  "FormAlreadySettledError",
  {
    id: Schema.String,
    message: Schema.String,
  },
  { httpApiStatus: 409 },
) {}

export class FormInvalidAnswerError extends Schema.TaggedError<FormInvalidAnswerError>()(
  "FormInvalidAnswerError",
  {
    id: Schema.String,
    message: Schema.String,
  },
  { httpApiStatus: 400 },
) {}

export class ForbiddenError extends Schema.TaggedError<ForbiddenError>()(
  "ForbiddenError",
  { message: Schema.String },
  { httpApiStatus: 403 },
) {}

export class PtyNotFoundError extends Schema.TaggedError<PtyNotFoundError>()(
  "PtyNotFoundError",
  {
    ptyID: Schema.String,
    message: Schema.String,
  },
  { httpApiStatus: 404 },
) {}

export class ShellNotFoundError extends Schema.TaggedError<ShellNotFoundError>()(
  "ShellNotFoundError",
  {
    id: Schema.String,
    message: Schema.String,
  },
  { httpApiStatus: 404 },
) {}

/**
 * The request would start work in a folder that is not trusted: a session, a prompt, a command, a terminal, a worktree.
 * Nothing a folder supplies loads, and no work starts there, until a person trusts it. `directory` is the folder to
 * trust, the project's canonical root, and `persistent` whether a grant for it can be stored on disk (false for the home
 * directory and filesystem roots).
 */
export class UntrustedFolderError extends Schema.TaggedError<UntrustedFolderError>()(
  "UntrustedFolderError",
  {
    directory: AbsolutePath,
    persistent: Schema.Boolean,
    message: Schema.String,
  },
  { httpApiStatus: 403 },
) {}

/**
 * A permission mode that policy forbids for the session: organization policy turns it off (`managed`), or the session
 * was not given bypass (`not_allowed`). A reason this client does not know is one of a newer server's, and is read as
 * forbidden too. `message` is the server's own text.
 */
export class PermissionModeForbiddenError extends Schema.TaggedError<PermissionModeForbiddenError>()(
  "PermissionModeForbiddenError",
  {
    mode: Permission.Mode,
    reason: Schema.String,
    message: Schema.String,
  },
  { httpApiStatus: 403 },
) {}

/**
 * A permission mode that cannot run where the server runs: it runs as root outside a sandbox (`environment`), or nothing
 * can decide the mode's requests yet (`unsupported`). `message` is the server's own text.
 */
export class PermissionModeUnavailableError extends Schema.TaggedError<PermissionModeUnavailableError>()(
  "PermissionModeUnavailableError",
  {
    mode: Permission.Mode,
    reason: Schema.String,
    message: Schema.String,
  },
  { httpApiStatus: 400 },
) {}
