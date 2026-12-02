import { Layer } from "effect"
import { Config } from "@orbit/core/config"
import { ManagedPolicy } from "@orbit/core/managed-policy"

/**
 * For a test Location graph that stands in only for the services its test uses: `Session.create` reads a new session's
 * starting mode from the Location's config, and here that config names none, so every session starts in default.
 */
export const defaultPermissionMode = Layer.mergeAll(Config.testLayer(), ManagedPolicy.layer)
