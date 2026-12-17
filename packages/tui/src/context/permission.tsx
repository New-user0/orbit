import { isPermissionModeForbiddenError, isPermissionModeUnavailableError, type ConfigEffective } from "@orbit/client/promise"
import { plain } from "@orbit/flow/plain"
import { Permission } from "@orbit/schema/permission"
import { Schema } from "effect"
import { createEffect, createMemo, createSignal, on, onCleanup, untrack } from "solid-js"
import { useConfig } from "../config"
import { useToast } from "../ui/toast"
import { useArgs } from "./args"
import { useClient } from "./client"
import { createSimpleContext } from "./helper"
import { useLog } from "./log"
import { createModeController, launchMode, next, refusalMessage, type LaunchMode, type ModeState } from "../util/permission-mode"
import { useRoute } from "./route"
import type { useData } from "./data"

type Create = ReturnType<typeof useData>["session"]["create"]

export function createModeState(input: {
  client: Pick<ReturnType<typeof useClient>, "api" | "event">
  session: () => string | undefined
  home: () => boolean
  directory: string
  /** Whether the person accepted the bypass warning before, in their own cli.json. */
  accepted: boolean
}) {
  const args = useArgs()
  const toast = useToast()
  const [state, change] = createSignal<ModeState>("unknown")
  // The warning shown once per start before a start in bypass permissions mode (§2.8): "policy" until the server says
  // whether a session can use bypass at all, "check" until the first session says whether it shows, "ask" until the
  // person accepts it, and "clear" once it never shows in this run. A launch that asks for bypass (every flag that asks
  // for it also makes it available, `allowBypass`) asks once the server lets a session use it; otherwise the first
  // session the launch opens decides, and a launch that opens none (a start on home) has nothing to warn about.
  const initial = input.accepted
    ? "clear"
    : args.mode?.allowBypass
      ? "policy"
      : args.sessionID || args.continue
        ? "check"
        : "clear"
  const [warning, setWarning] = createSignal<"policy" | "check" | "ask" | "clear">(initial)
  const notify = (message: string) => toast.show({ message, variant: "warning" })
  const controller = createModeController({ api: () => input.client.api.session.permissionMode, change, notify })
  // The launch's request, applied once: to the first session created or opened, which takes it from here. A home keeps
  // its own copy from when it opened, so what a create or an open takes meanwhile never changes what a pending home read
  // decides from.
  let launch = args.mode
  const home = createMemo(on(input.home, (active) => {
    if (!active) return
    const view = createHomeMode({
      launch,
      // A home read that refuses the bypass candidate hands the rest of the launch on, unless a create or an open has
      // already taken the launch, which then applies it itself.
      reduce: (from, to) => {
        if (launch === from) launch = to
      },
      notify,
      read: () =>
        input.client.api.config.effective(
          { location: { directory: input.directory } },
          { signal: AbortSignal.timeout(10_000) },
        ),
    })
    onCleanup(view.leave)
    return view
  }))
  const creating = new Map<string, Promise<unknown>>()
  const [promptBlocked, setPromptBlocked] = createSignal<string>()

  // Opens the session in view and applies the launch's request to it, once.
  function open(id: string) {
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
  }
  createEffect(on(input.session, (id) => {
    if (!id) return void controller.open()
    if (untrack(warning) === "clear") return open(id)
    // Until the warning is settled the session is only read, so nothing the launch asks for is sent before it (§2a.4).
    // The first session read while it is unsettled decides whether it shows, unless another came into view first.
    void controller.open(id)?.then(() => {
      if (id !== input.session() || untrack(warning) !== "check") return
      const current = state()
      if (current !== "unknown" && (current.mode === "bypass" || current.allow_bypass)) return setWarning("ask")
      // The session was read without the launch's request, which it takes now, before the startup prompt may go.
      if (launch) open(id)
      setWarning("clear")
    })
  }))
  // The launch goes on, its request applied to the session in view.
  function settle() {
    const id = input.session()
    if (id && launch) open(id)
    setWarning("clear")
  }
  // Where the server's settings or its organization's policy turn bypass off, the launch's request for it is refused with
  // a notice, so there is nothing to warn about. An answer that says neither (a failed read, an older server) warns.
  if (initial === "policy")
    void input.client.api.config
      .effective({ location: { directory: input.directory } }, { signal: AbortSignal.timeout(10_000) })
      .catch(() => undefined)
      .then((effective) => (homePermissions(effective)?.bypass === false ? settle() : setWarning("ask")))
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
    /**
     * Whether the bypass warning is yet to be settled ("policy", "check"), waits for its answer ("ask") or never shows
     * ("clear").
     */
    warning,
    /** The person accepted the bypass warning: the launch goes on, its request applied to the session in view. */
    accept: settle,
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
          notify(refusalMessage(error))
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

function createHomeMode(input: {
  launch: LaunchMode | undefined
  reduce: (from: LaunchMode, to: LaunchMode) => void
  notify: (message: string) => void
  read: () => Promise<ConfigEffective>
}) {
  const [mode, show] = createSignal<Permission.Mode | "unknown">("unknown")
  let launch = input.launch
  let available: Permission.Mode[] = []
  let chosen: Permission.Mode | undefined
  let presses = 0
  let pending: Promise<void> | undefined
  // Set when a create waits for this home's pending read: that read still decides from the launch after the navigation
  // the create starts has left this home.
  let taking = false

  function refresh() {
    show("unknown")
    const result = input.read().catch(() => undefined).then((effective) => {
      if (result !== pending) return
      pending = undefined
      const permissions = homePermissions(effective)
      if (!permissions) {
        presses = 0
        chosen = undefined
        return
      }
      if (!permissions.bypass && launch?.candidates[0] === "bypass") {
        // The start is told once, before any prompt, and the launch goes on without the refused candidate, so a refresh,
        // the first create and the first open neither ask for it again nor repeat the notice.
        input.notify(
          permissions.reason === "managed"
            ? "Bypass permissions mode is turned off here by this server's settings or its organization's policy."
            : `Bypass permissions mode cannot be used here${permissions.reason === undefined ? "" : ` (${plain(permissions.reason)})`}.`,
        )
        const rest = { ...launch, candidates: launch.candidates.slice(1) }
        input.reduce(launch, rest)
        launch = rest
      }
      const allow = permissions.bypass && launch?.allowBypass
      const start =
        launch?.candidates.find((candidate) => candidate !== "auto" && (candidate !== "bypass" || allow)) ??
        permissions.mode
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
    // A home that was left holds no launch any more, unless its create waits for its read: the create or the open that
    // took the launch applies it, so a read that answers later neither tells nor reduces it again.
    leave() {
      if (!taking) launch = undefined
    },
    take() {
      if (!presses && !chosen) return
      taking = true
      return Promise.resolve(pending).then(() => chosen)
    },
  }
}

/**
 * What the home ring needs from `config.effective`, read once here, as the generated client does not decode it. An
 * answer without a known mode or a boolean `bypass` is no answer; a `bypass_reason` that is not a string names no
 * reason, so a newer server's value costs only itself (class 7).
 */
function homePermissions(effective: ConfigEffective | undefined) {
  const permissions = effective?.permissions
  const mode = permissions?.mode ?? "default"
  if (typeof permissions?.bypass !== "boolean" || !Schema.is(Permission.Mode)(mode)) return
  const reason: unknown = permissions.bypass_reason
  return { mode, bypass: permissions.bypass, reason: typeof reason === "string" ? reason : undefined }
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
      accepted: config.data.session.bypass_accepted === true,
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
