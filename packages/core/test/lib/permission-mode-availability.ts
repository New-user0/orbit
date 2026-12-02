import { type Context, Layer } from "effect"
import type { Permission } from "@orbit/schema/permission"
import { PermissionMode } from "@orbit/core/permission/mode"
import type { PermissionPolicy } from "@orbit/core/permission/policy"
import type { LayerNode } from "@orbit/util/effect/layer-node"

// permissions-5c adds `reason` and `message` to the fields of `PermissionMode.UnavailableError`, the global
// `PermissionMode.Probe` service with its `PermissionMode.probeNode`, and `PermissionPolicy.Interface.refusesMode`. Until
// then these views type what the tests call, so that the package typechecks on the test branch while every test still
// fails there. The builder replaces each use with the plain name and deletes this file.

/** The process the root guard reads: its platform, its user ID (none on Windows) and its environment. */
export interface Probe {
  readonly platform: NodeJS.Platform
  readonly uid: number | undefined
  readonly env: Readonly<Record<string, string | undefined>>
}

interface Seams {
  readonly Probe: Context.Key<unknown, Probe> & { readonly of: (probe: Probe) => Probe }
  readonly probeNode: { readonly replace: (layer: Layer.Layer<unknown>) => LayerNode.Replacement }
}

/**
 * `PermissionMode.probeNode.replace(Layer.succeed(PermissionMode.Probe, PermissionMode.Probe.of(probe)))`: the server
 * reads `probe` as its own process. On the base there is no probe node, and the stack fails to build.
 */
export const probed = (probe: Probe) => {
  const seams = PermissionMode as unknown as Seams
  return seams.probeNode.replace(Layer.succeed(seams.Probe, seams.Probe.of(probe)))
}

/** `error.reason`: why the mode is unavailable. */
export const reason = (error: PermissionMode.UnavailableError) =>
  (error as unknown as { readonly reason: string }).reason

/** `policy.refusesMode(mode)`: the message of the statement that turns `mode` off, or undefined. */
export const refusesMode = (policy: PermissionPolicy.Interface, mode: Permission.Mode) =>
  (policy as unknown as { readonly refusesMode: (mode: Permission.Mode) => string | undefined }).refusesMode(mode)
