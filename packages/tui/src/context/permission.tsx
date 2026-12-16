import { isPermissionModeForbiddenError, isPermissionModeUnavailableError, type ConfigEffective } from "@orbit/client/promise"
import { plain } from "@orbit/flow/plain"
import { Permission } from "@orbit/schema/permission"
import { Schema } from "effect"
import { createEffect, createMemo, createSignal, on, onCleanup } from "solid-js"
import { useConfig } from "../config"
import { useToast } from "../ui/toast"
import { useArgs } from "./args"
import { useClient } from "./client"
import { createSimpleContext } from "./helper"
import { useLog } from "./log"
import { createModeController, launchMode, next, type LaunchMode, type ModeState } from "../util/permission-mode"
import { useRoute } from "./route"
import type { useData } from "./data"

type Create = ReturnType<typeof useData>["session"]["create"]

export function createModeState(input: {
  client: Pick<ReturnType<typeof useClient>, "api" | "event">
  session: () => string | undefined
  home: () => boolean
  directory: string
}) {
  const args = useArgs()
  const toast = useToast()
  const [state, change] = createSignal<ModeState>("unknown")
  const notify = (message: string) => toast.show({ message, variant: "warning" })
  const controller = createModeController({ api: () => input.client.api.session.permissionMode, change, notify })
  let launch = args.mode
  const home = createMemo(on(input.home, (active) => {
    if (!active) return
    return createHomeMode(resolveLaunch, () =>
      input.client.api.config.effective(
        { location: { directory: input.directory } },
        { signal: AbortSignal.timeout(10_000) },
      ),
    )
  }))
  const creating = new Map<string, Promise<unknown>>()
  const [promptBlocked, setPromptBlocked] = createSignal<string>()

  function resolveLaunch(bypass: boolean, reason?: string) {
    if (bypass || launch?.candidates[0] !== "bypass") return launch
    // The home read answers for this launch as its create would: the start is told once, before any prompt, and the
    // launch goes on without the refused candidate, so a refresh, the first create and the first open neither ask for it
    // again nor repeat the notice.
    notify(
      reason === "managed"
        ? "Bypass permissions mode is turned off here by this server's settings or its organization's policy."
        : `Bypass permissions mode cannot be used here${reason === undefined ? "" : ` (${plain(reason)})`}.`,
    )
    launch = { ...launch, candidates: launch.candidates.slice(1) }
    return launch
  }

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
  function refresh() {
    if (input.home()) return home()?.refresh()
    return controller.refresh()
  }
  onCleanup(input.client.event.on("server.connected", refresh))
  onCleanup(input.client.event.on("config.updated", refresh))
  onCleanup(input.client.event.on("session.permission.mode.selected", (event) => controller.selected(event.data.sessionID)))
  onCleanup(controller.close)

  return {
    get mode() {
      const view = home()
      if (view) return view.mode()
      const current = state()
      return current === "unknown" ? current : current.mode
    },
    promptBlocked,
    cycle() {
      const view = home()
      if (view) return view.cycle()
      controller.cycle()
    },
    set: controller.set,
    create(create: Create, payload: Parameters<Create>[0]) {
      const request = launch
      launch = undefined
      const choice = home()?.take()
      const submit: NonNullable<Parameters<Create>[0]["send"]> = async (body) => {
        const send = (permission_mode?: Permission.Mode, allow_bypass?: true) =>
          input.client.api.session.create({ ...body, permission_mode, allow_bypass })
        const selected = await choice
        if (!selected) return request ? launchMode(request, send, notify) : send()
        const allow = request?.allowBypass || undefined
        return send(selected, allow).catch((error: unknown) => {
          if (!isPermissionModeForbiddenError(error) && !isPermissionModeUnavailableError(error)) throw error
          notify(plain(error.message))
          return send("default", allow)
        })
      }
      const created = create({ ...payload, send: choice || request ? submit : undefined })
      creating.set(created.id, created.request)
      const done = () => creating.delete(created.id)
      void created.request.then(done, done)
      return created
    },
  }
}

function createHomeMode(
  resolveLaunch: (bypass: boolean, reason?: string) => LaunchMode | undefined,
  read: () => Promise<ConfigEffective>,
) {
  const [mode, show] = createSignal<Permission.Mode | "unknown">("unknown")
  let available: Permission.Mode[] = []
  let chosen: Permission.Mode | undefined
  let presses = 0
  let pending: Promise<void> | undefined

  function refresh() {
    show("unknown")
    const result = read().catch(() => undefined).then((effective) => {
      if (result !== pending) return
      pending = undefined
      const permissions = effective?.permissions
      const configured = permissions?.mode ?? "default"
      if (typeof permissions?.bypass !== "boolean" || !Schema.is(Permission.Mode)(configured)) {
        presses = 0
        chosen = undefined
        return
      }
      const launch = resolveLaunch(permissions.bypass, permissions.bypass_reason)
      const allow = permissions.bypass && launch?.allowBypass
      const start =
        launch?.candidates.find((candidate) => candidate !== "auto" && (candidate !== "bypass" || allow)) ?? configured
      available = ["default", "accept-edits", "plan"]
      if (allow || (permissions.bypass && start === "bypass")) available.push("bypass")
      available.push("dont-ask")
      if (chosen && !available.includes(chosen)) chosen = undefined
      show(chosen ?? (available.includes(start) ? start : "default"))
      while (presses > 0) {
        presses--
        cycle()
      }
    })
    pending = result
  }

  function cycle() {
    if (pending) {
      presses++
      return
    }
    const current = mode()
    if (current === "unknown") return
    chosen = next({ mode: current, available })
    show(chosen)
  }

  refresh()
  return {
    mode,
    refresh,
    cycle,
    take() {
      if (!presses && !chosen) return
      // Navigation can start before the read that a home press is waiting for finishes.
      return Promise.resolve(pending).then(() => {
        const selection = chosen
        chosen = undefined
        return selection
      })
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
      directory: props.directory,
      home: () => route.data.type === "home",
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
