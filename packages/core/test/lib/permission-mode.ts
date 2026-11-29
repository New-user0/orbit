import { Effect } from "effect"
import type { Permission } from "@orbit/schema/permission"
import type { Session } from "@orbit/core/session"

// permissions-5b-p1 adds `@orbit/core/permission/mode`, the `permissionMode` and `allowBypass` fields of `Session.create`,
// and the same two on `Session.Info`. Until then these views type what the tests call, so that the package typechecks on
// the test branch while every test still fails there. The builder replaces them with a plain import of `PermissionMode`
// and direct calls, and deletes this file.

/** What the Location-scoped `PermissionMode.Service` offers. */
export interface Modes {
  readonly select: (input: {
    readonly sessionID: Session.ID
    readonly mode: Permission.Mode
    readonly source: "api"
  }) => Effect.Effect<unknown, unknown>
  /** The effective mode of any session: its root's, with the walk that found the root. */
  readonly resolve: (sessionID: Session.ID) => Effect.Effect<
    {
      readonly root: Session.ID
      readonly rootMode: Permission.Mode
      readonly chain: ReadonlyArray<Session.ID>
    },
    unknown
  >
  readonly state: (sessionID: Session.ID) => Effect.Effect<
    {
      readonly mode: Permission.Mode
      readonly root: Session.ID
      readonly allow_bypass: boolean
      readonly notice?: string
    },
    unknown
  >
}

interface Module {
  readonly Service: { readonly use: (f: (service: Modes) => Effect.Effect<Modes>) => Effect.Effect<Modes> }
  readonly UnavailableError: abstract new (...args: never[]) => unknown
  readonly ChildError: abstract new (...args: never[]) => unknown
}

// A value, not a literal, so that the missing module is not a compile error.
const specifier = "@orbit/core/permission/mode"

/** The `PermissionMode` namespace. On the base the module is missing, and the test that loads it fails there. */
export const loadPermissionMode = Effect.promise(() => import(specifier)).pipe(
  Effect.map((loaded: unknown) => (loaded as { readonly PermissionMode: Module }).PermissionMode),
)

/** A session with its mode fields. */
export const moded = (info: Session.Info) =>
  info as Session.Info & { readonly permissionMode: Permission.Mode; readonly allowBypass: boolean }

/** `Session.create` with the mode fields a root session's creation takes. */
export const create = (
  sessions: Session.Interface,
  input: Parameters<Session.Interface["create"]>[0] & {
    readonly permissionMode?: Permission.Mode
    readonly allowBypass?: boolean
  },
) => sessions.create(input).pipe(Effect.map(moded))
