import { Effect, Layer } from "effect"
import { PermissionMode } from "@orbit/core/permission/mode"

/**
 * For a test Location graph that stands in only for the services its test uses: `Session.create` asks the Location for
 * a new session's starting mode, and here every session starts in default.
 */
export const defaultPermissionMode = Layer.mock(PermissionMode.Service, {
  initial: () => Effect.succeed({ mode: "default", allowBypass: false, source: "create" }),
})
