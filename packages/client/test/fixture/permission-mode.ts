import type { Effect } from "effect"

// The bodies a server encodes for the permission-mode routes (clients-ux-18), shared by the promise and effect client
// tests, and the calls those routes add to the generated clients.

export const sessionID = "ses_test"

export const forbidden = {
  _tag: "PermissionModeForbiddenError",
  mode: "bypass",
  reason: "managed",
  message: "The bypass permission mode is turned off by organization policy",
} as const

export const unavailable = {
  _tag: "PermissionModeUnavailableError",
  mode: "auto",
  reason: "unsupported",
  message: "The auto permission mode cannot be used yet: nothing here can decide its requests",
} as const

export const state = {
  mode: "accept-edits",
  root: sessionID,
  allow_bypass: false,
  available: ["default", "accept-edits", "plan", "dont-ask"],
  unavailable: [
    { mode: "bypass", reason: "not_allowed", message: "The bypass permission mode was not made available" },
    { mode: "auto", reason: "unsupported", message: "The auto permission mode cannot be used yet" },
  ],
}

export interface SetInput {
  readonly sessionID: string
  readonly mode: string
  readonly allow_bypass?: boolean
  readonly expected?: string
  readonly scope?: "run"
}

/**
 * `session.permissionMode` of a generated client, as `bun run generate` makes it from the routes. It is read through this
 * shape so the tests compile on a tree that has not generated it yet, where it is missing and each call fails.
 */
export const promiseModes = (session: object) =>
  (
    session as {
      readonly permissionMode: {
        readonly get: (input: { readonly sessionID: string }) => Promise<unknown>
        readonly set: (input: SetInput) => Promise<unknown>
      }
    }
  ).permissionMode

export const effectModes = (session: object) =>
  (
    session as {
      readonly permissionMode: {
        readonly get: (input: { readonly sessionID: string }) => Effect.Effect<unknown, unknown>
        readonly set: (input: SetInput) => Effect.Effect<unknown, unknown>
      }
    }
  ).permissionMode
