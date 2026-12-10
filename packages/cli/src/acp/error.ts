import { RequestError } from "@agentclientprotocol/sdk"
import { plain } from "@orbit/util/plain"
import { Schema } from "effect"

export class SessionNotFoundError extends Schema.TaggedError<SessionNotFoundError>()("ACPSessionNotFoundError", {
  sessionId: Schema.String,
}) {}

export class SessionDirectoryMismatchError extends Schema.TaggedError<SessionDirectoryMismatchError>()(
  "ACPSessionDirectoryMismatchError",
  { sessionId: Schema.String, cwd: Schema.String },
) {}

export class InvalidConfigOptionError extends Schema.TaggedError<InvalidConfigOptionError>()(
  "ACPInvalidConfigOptionError",
  { configId: Schema.String },
) {}

export class InvalidModelError extends Schema.TaggedError<InvalidModelError>()("ACPInvalidModelError", {
  modelId: Schema.String,
  providerId: Schema.optional(Schema.String),
}) {}

export class InvalidEffortError extends Schema.TaggedError<InvalidEffortError>()("ACPInvalidEffortError", {
  effort: Schema.String,
}) {}

export class InvalidModeError extends Schema.TaggedError<InvalidModeError>()("ACPInvalidModeError", {
  mode: Schema.String,
}) {}

/**
 * An additional directory whose name cannot be a working folder: not absolute; holding `*`, `?` or, outside Windows,
 * `\`; or a share or device path, or a name whose links lead to one. It is refused before anything opens it (class 13).
 */
export class InvalidAdditionalDirectoryError extends Schema.TaggedError<InvalidAdditionalDirectoryError>()(
  "ACPInvalidAdditionalDirectoryError",
  { directory: Schema.String, reason: Schema.Literals(["relative", "wildcard", "share"]) },
) {}

export class AuthRequiredError extends Schema.TaggedError<AuthRequiredError>()("ACPAuthRequiredError", {}) {}

export class UnknownAuthMethodError extends Schema.TaggedError<UnknownAuthMethodError>()("ACPUnknownAuthMethodError", {
  methodId: Schema.String,
}) {}

export class InvalidRequestError extends Schema.TaggedError<InvalidRequestError>()("ACPInvalidRequestError", {
  message: Schema.String,
  field: Schema.optional(Schema.String),
}) {}

export class ServiceFailureError extends Schema.TaggedError<ServiceFailureError>()("ACPServiceFailureError", {
  safeMessage: Schema.String,
  service: Schema.optional(Schema.String),
  errorName: Schema.optional(Schema.String),
}) {}

/**
 * The folder of the session is not trusted, so no session opens there (trust-first, class 12). The editor gets the
 * folder and whether a grant for it can be stored, typed so it can tell the refusal from a failure (class 13).
 */
export class UntrustedFolderError extends Schema.TaggedError<UntrustedFolderError>()("ACPUntrustedFolderError", {
  directory: Schema.String,
  persistent: Schema.Boolean,
  message: Schema.String,
}) {}

/**
 * The server refused a permission mode: policy turns it off, the session was not given it, or it cannot run where the
 * server runs. The editor gets the server's own reason (class 13).
 */
export class PermissionModeRefusedError extends Schema.TaggedError<PermissionModeRefusedError>()(
  "ACPPermissionModeRefusedError",
  { mode: Schema.String, reason: Schema.String, message: Schema.String },
) {}

export class ServerUnavailableError extends Schema.TaggedError<ServerUnavailableError>()(
  "ACPServerUnavailableError",
  {},
) {}

const Errors = Schema.Union([
  SessionNotFoundError,
  SessionDirectoryMismatchError,
  InvalidConfigOptionError,
  InvalidModelError,
  InvalidEffortError,
  InvalidModeError,
  InvalidAdditionalDirectoryError,
  AuthRequiredError,
  UnknownAuthMethodError,
  InvalidRequestError,
  ServiceFailureError,
  ServerUnavailableError,
  UntrustedFolderError,
  PermissionModeRefusedError,
])

export type Error = typeof Errors.Type

export const is = Schema.is(Errors)

export function toRequestError(error: Error): RequestError {
  switch (error._tag) {
    case "ACPSessionNotFoundError":
      return RequestError.invalidParams({ sessionId: error.sessionId }, `session not found: ${error.sessionId}`)
    case "ACPSessionDirectoryMismatchError":
      return RequestError.invalidParams(
        { sessionId: error.sessionId, cwd: error.cwd },
        `session ${error.sessionId} does not belong to cwd: ${error.cwd}`,
      )
    case "ACPInvalidConfigOptionError":
      return RequestError.invalidParams({ configId: error.configId }, `unknown config option: ${error.configId}`)
    case "ACPInvalidModelError":
      return RequestError.invalidParams(
        { providerId: error.providerId, modelId: error.modelId },
        `model not found: ${error.modelId}`,
      )
    case "ACPInvalidEffortError":
      return RequestError.invalidParams({ effort: error.effort }, `effort not found: ${error.effort}`)
    case "ACPInvalidModeError":
      return RequestError.invalidParams({ mode: error.mode }, `mode not found: ${error.mode}`)
    case "ACPInvalidAdditionalDirectoryError":
      return RequestError.invalidParams(
        { additionalDirectory: error.directory, reason: error.reason },
        `additional directory ${directoryReasons[error.reason]}: ${plain(error.directory)}`,
      )
    case "ACPAuthRequiredError":
      return RequestError.authRequired({}, "provider authentication required")
    case "ACPUnknownAuthMethodError":
      return RequestError.invalidParams({ methodId: error.methodId }, `unknown auth method: ${error.methodId}`)
    case "ACPInvalidRequestError":
      return RequestError.invalidParams(error.field ? { field: error.field } : {}, error.message)
    case "ACPServiceFailureError":
      return RequestError.internalError(
        {
          ...(error.service ? { service: error.service } : {}),
          ...(error.errorName ? { errorName: error.errorName } : {}),
        },
        error.safeMessage,
      )
    case "ACPServerUnavailableError":
      return RequestError.internalError({ errorName: "ServerUnavailable" }, "Orbit server is unavailable")
    case "ACPPermissionModeRefusedError":
      return RequestError.invalidRequest(
        { type: "permission_mode", mode: error.mode, reason: error.reason },
        plain(error.message),
      )
    case "ACPUntrustedFolderError":
      return RequestError.invalidRequest(
        { type: "untrusted_folder", directory: error.directory, persistent: error.persistent },
        error.message,
      )
  }
  const exhaustive: never = error
  return exhaustive
}

const directoryReasons = {
  relative: "must be an absolute path",
  wildcard: 'cannot hold "*", "?" or, outside Windows, "\\"',
  share: "cannot be a network share or device path, or lead to one",
}

export function fromUnknown(error: unknown, service?: string) {
  const errorName = error instanceof Error ? error.name : undefined
  return new ServiceFailureError({ safeMessage: "Internal service failure", service, errorName })
}

export * as ACPError from "./error"
