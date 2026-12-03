import { createEffect, createSignal, onCleanup } from "solid-js"
import { useConfig } from "../config"
import { useToast } from "../ui/toast"
import { useArgs } from "./args"
import { useClient } from "./client"
import { createSimpleContext } from "./helper"
import { useLog } from "./log"

export type PermissionMode = "prompt" | "autoaccept"

// What the toast says for each answer that leaves auto-accept off. Only the server's refusal names causes, and all of
// them, since its no covers its settings, a `permission.mode` statement of any scope and its root guard alike. An answer
// that is missing or could not be read says only that it cannot be confirmed (class 13).
const NOT_IN_FORCE = {
  refused:
    "Auto-accept is not available on this server: its settings or its organization's policy turn it off, or it runs as root without ORBIT_SANDBOXED=1. Permission prompts stay on.",
  unreported:
    "Cannot confirm that this server allows auto-accept (the server does not report it), so permission prompts stay on.",
  unreachable:
    "Cannot confirm that this server allows auto-accept (it could not be asked), so permission prompts stay on until it answers.",
}

/**
 * The permission mode in force. Auto-accept is what was asked for (the --auto flag or the setting) only while the
 * server says it leaves it open. It starts as prompt; a server that does not report it, or a first read that fails,
 * leaves it at prompt, so a guess never skips a prompt, and a read that fails after an answer keeps that answer. When
 * auto-accept was asked for and is not in force, a toast says why, once for each reason, so an answer that follows a
 * failed first read is told too, and a refusal that comes back after the server lifted it is not told again.
 */
export function createPermissionMode(input: {
  client: Pick<ReturnType<typeof useClient>, "api" | "event">
  directory: string
  requested: () => PermissionMode
  toast: Pick<ReturnType<typeof useToast>, "show">
}) {
  const log = useLog({ component: "permission" })
  const [answer, setAnswer] = createSignal<"pending" | "open" | keyof typeof NOT_IN_FORCE>("pending")
  const refresh = () =>
    input.client.api.config
      .effective({ location: { directory: input.directory } })
      .then((effective) =>
        setAnswer(
          effective.permissions === undefined ? "unreported" : effective.permissions.bypass ? "open" : "refused",
        ),
      )
      .catch((error) => {
        log.warn("failed to read the effective configuration", { error })
        if (answer() === "pending") setAnswer("unreachable")
      })

  void refresh()
  onCleanup(input.client.event.on("server.connected", refresh))
  onCleanup(input.client.event.on("config.updated", refresh))

  const told = new Set<string>()
  createEffect(() => {
    const current = answer()
    if (input.requested() !== "autoaccept" || current === "pending" || current === "open" || told.has(current)) return
    told.add(current)
    input.toast.show({ message: NOT_IN_FORCE[current], variant: "warning" })
  })

  return () => (input.requested() === "autoaccept" && answer() === "open" ? "autoaccept" : "prompt")
}

export type HookPolicy = "open" | "disabled" | "managed_only" | "unknown"

/**
 * Whether managed settings let a command that stands in for a hook (the status line) run. "unknown" until the server
 * has answered, after a failed read (the last answer stays) and for a server that does not report it: a client does not
 * run the command on a guess, which is the refusal class 7 asks for. Disabled wins over managed-only, as for hooks.
 */
export function createHookPolicy(input: {
  client: Pick<ReturnType<typeof useClient>, "api" | "event">
  directory: string
}) {
  const log = useLog({ component: "permission" })
  const [policy, setPolicy] = createSignal<HookPolicy>("unknown")
  const refresh = () =>
    input.client.api.config
      .effective({ location: { directory: input.directory } })
      .then((effective) =>
        setPolicy(
          effective.hooks === undefined
            ? "unknown"
            : effective.hooks.disabled
              ? "disabled"
              : effective.hooks.managed_only
                ? "managed_only"
                : "open",
        ),
      )
      .catch((error) => log.warn("failed to read the effective configuration", { error }))

  void refresh()
  onCleanup(input.client.event.on("server.connected", refresh))
  onCleanup(input.client.event.on("config.updated", refresh))
  return policy
}

export const { use: usePermission, provider: PermissionProvider } = createSimpleContext({
  name: "Permission",
  init: (props: { directory: string }) => {
    const args = useArgs()
    const config = useConfig()
    const client = useClient()
    const mode = createPermissionMode({
      client,
      directory: props.directory,
      requested: () => (args.auto ? "autoaccept" : config.data.session.permissions),
      toast: useToast(),
    })
    const hooks = createHookPolicy({ client, directory: props.directory })
    return {
      get mode(): PermissionMode {
        return mode()
      },
      get hooks(): HookPolicy {
        return hooks()
      },
    }
  },
})
