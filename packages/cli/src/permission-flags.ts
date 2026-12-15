import type { Permission } from "@orbit/schema/permission"
import { Option } from "effect"

/**
 * The permission modes a launch asks for, in the order they are tried, and whether it makes bypass available to the
 * session. A bypass flag (`--dangerously-skip-permissions`, `--yolo` or `--auto`) comes first and `--permission-mode`
 * second; the server's configured `permission_mode` is the last candidate, which a create gets by naming no mode. Any
 * bypass flag, `--permission-mode bypass` or `--allow-dangerously-skip-permissions` makes bypass available, so a launch
 * that asks for bypass on a session that exists can select it. Every door that takes these flags calls this, and it does
 * no I/O: the server decides which candidate it accepts.
 */
export function requested(flags: {
  readonly permissionMode: Option.Option<Permission.Mode>
  readonly dangerouslySkipPermissions: boolean
  readonly yolo: boolean
  readonly auto: boolean
  readonly allowDangerouslySkipPermissions: boolean
}) {
  const bypass = flags.dangerouslySkipPermissions || flags.yolo || flags.auto
  const candidates: ReadonlyArray<Permission.Mode> = [
    ...new Set([...(bypass ? (["bypass"] as const) : []), ...Option.toArray(flags.permissionMode)]),
  ]
  return {
    candidates,
    allowBypass:
      bypass || flags.allowDangerouslySkipPermissions || Option.getOrUndefined(flags.permissionMode) === "bypass",
    auto: flags.auto,
  }
}

export type Requested = ReturnType<typeof requested>
