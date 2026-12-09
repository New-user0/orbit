// The bodies a server encodes for the permission-mode routes (clients-ux-18), shared by the promise and effect client
// tests.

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
    {
      mode: "bypass",
      reason: "not_allowed",
      message: "The bypass permission mode has not been made available to this session",
    },
    { mode: "auto", reason: "unsupported", message: "The auto permission mode cannot be used yet" },
  ],
}
