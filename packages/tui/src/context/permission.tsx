import { createEffect, createSignal, on, onCleanup } from "solid-js"
import { useConfig } from "../config"
import { useToast } from "../ui/toast"
import { useArgs } from "./args"
import { useClient } from "./client"
import { createSimpleContext } from "./helper"
import { useLog } from "./log"
import { createModeController, launchMode, type ModeState } from "../util/permission-mode"
import { useRoute } from "./route"
import type { useData } from "./data"

type Create = ReturnType<typeof useData>["session"]["create"]

export function createModeState(input: {
  client: Pick<ReturnType<typeof useClient>, "api" | "event">
  session: () => string | undefined
}) {
  const args = useArgs()
  const toast = useToast()
  const [state, change] = createSignal<ModeState>("unknown")
  const notify = (message: string) => toast.show({ message, variant: "warning" })
  const controller = createModeController({ api: () => input.client.api.session.permissionMode, change, notify })
  let launch = args.mode
  const creating = new Map<string, Promise<unknown>>()
  const [promptBlocked, setPromptBlocked] = createSignal<string>()

  createEffect(on(input.session, (id) => {
    if (!id) return void controller.open()
    const request = launch
    launch = undefined
    const pending = creating.get(id)
    if (pending) {
      controller.open()
      void pending.then(() => {
        if (id === input.session()) void controller.open(id)
      }, () => {})
      return
    }
    const ready = controller.open(id, request)
    if (request && (request.candidates.length || request.allowBypass)) {
      setPromptBlocked(id)
      void ready?.then((accepted) => {
        if (accepted) setPromptBlocked(undefined)
      })
    }
  }))
  onCleanup(input.client.event.on("server.connected", controller.refresh))
  onCleanup(input.client.event.on("config.updated", controller.refresh))
  onCleanup(input.client.event.on("session.permission.mode.selected", (event) => controller.selected(event.data.sessionID)))
  onCleanup(controller.close)

  return {
    get state() {
      return state()
    },
    get mode() {
      const current = state()
      return current === "unknown" ? current : current.mode
    },
    promptBlocked,
    cycle: controller.cycle,
    set: controller.set,
    create(create: Create, payload: Parameters<Create>[0]) {
      const request = launch
      launch = undefined
      const created = create({
        ...payload,
        send: request
          ? (body) => launchMode(request, (permission_mode, allow_bypass) =>
              input.client.api.session.create({ ...body, permission_mode, allow_bypass }), notify)
          : undefined,
      })
      creating.set(created.id, created.request)
      const done = () => creating.delete(created.id)
      void created.request.then(done, done)
      return created
    },
  }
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
    const route = useRoute()
    const toast = useToast()
    if (config.data.session.permissions !== undefined)
      toast.show({
        variant: "warning",
        message: "session.permissions is no longer read. Use Shift+Tab, orb --permission-mode, or permission_mode in orbit.json.",
      })
    const mode = createModeState({
      client,
      session: () => {
        if (route.data.type !== "session" || (args.continue && route.data.sessionID === "dummy")) return
        return route.data.sessionID
      },
    })
    const hooks = createHookPolicy({ client, directory: props.directory })
    return {
      modeState: mode,
      get mode() {
        return mode.mode
      },
      cycle: mode.cycle,
      create: mode.create,
      get hooks(): HookPolicy {
        return hooks()
      },
    }
  },
})
