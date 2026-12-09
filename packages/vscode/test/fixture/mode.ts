import type { OrbitClient, PermissionMode } from "@orbit/client"
import { Controller, type limits, type TrustAnswer, type Update } from "../../src/controller"
import type { TrustView } from "../../src/protocol"

// What clients-ux-21 part 1 adds to the chat, read through one typed shape until it is built, so the tree type-checks
// before it exists; at runtime each row still fails for that reason. Once it is built, the tests read these from
// `src/controller` and `src/protocol` and this file goes.

/** The mode the chat shows: the server's state for the session's root, or `unknown` when the server cannot say. */
export type ModeView =
  | {
      readonly mode: PermissionMode
      readonly available: ReadonlyArray<PermissionMode>
      readonly allowBypass: boolean
    }
  | "unknown"

/** The update the controller emits whenever it has read the state. */
export type ModeUpdate = { readonly type: "mode"; readonly view: ModeView }

/** The person's `orbit.allowDangerouslySkipPermissions`, read when a create or a `set` goes out. */
export type ModeOptions = { readonly allowBypass: () => boolean }

/** The controller with the dropdown's call, and the settings it reads, as its constructor takes them. */
export const ModeController = Controller as unknown as new (
  client: OrbitClient,
  directory: string,
  emit: (update: Update | ModeUpdate) => void,
  ask: (trust: TrustView) => Promise<TrustAnswer>,
  wait?: typeof limits,
  options?: ModeOptions,
) => Controller & { setMode(mode: PermissionMode): Promise<void> }
