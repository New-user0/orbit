import {
  isPermissionModeForbiddenError,
  isPermissionModeUnavailableError,
  isSessionNotFoundError,
  type ConfigEffective,
} from "@orbit/client/promise"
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
  /** The folder home shows: the home route's own, else the folder the TUI started in. */
  folder: () => string
  directory: string
  /** Whether the person accepted the bypass warning before, in their own cli.json. */
  accepted: boolean
}) {
  const args = useArgs()
  const toast = useToast()
  const [state, change] = createSignal<ModeState>("unknown")
  // The warning shown once per start before a start in bypass permissions mode (§2.8), whatever chose bypass: "policy"
  // until the server says whether a session can use bypass at all, "check" until the first session in view says whether
  // it shows, "ask" until the person accepts it, "failed" while the read that decides it could not be made, and "clear"
  // once it never shows in this run. A launch that asks for bypass (every flag that asks for it also makes it available,
  // `allowBypass`) asks once the server lets a session use it in the folder the launch works in. Otherwise the first view
  // the launch works in decides: the session it opens, by its mode state, or home, by the mode `config.effective` says a
  // create starts in, which is the configured `permission_mode` when the launch asks for no mode. Nothing the launch asks
  // for is sent before the warning is settled, and a read that fails or times out never settles it (class 7): it waits
  // for a retry.
  const initial = input.accepted ? "clear" : args.mode?.allowBypass ? "policy" : "check"
  const [warning, setWarning] = createSignal<"policy" | "check" | "ask" | "failed" | "clear">(initial)
  // Which read a retry makes again once the one that decides the warning failed.
  let failed: "policy" | "check" = "check"
  const fail = (read: "policy" | "check") => {
    failed = read
    setWarning("failed")
  }
  const notify = (message: string) => toast.show({ message, variant: "warning" })
  const controller = createModeController({ api: () => input.client.api.session.permissionMode, change, notify })
  // The launch's request, applied once: to the first session created or opened, which takes it from here. A home keeps
  // its own copy from when it opened, so what a create or an open takes meanwhile never changes what a pending home read
  // decides from.
  let launch = args.mode
  // Whether the launch forks a session: what a person typed on the home it passes through while the warning was unsettled
  // is not sent from there once it is settled, as that would make a session beside the fork.
  const forks = Boolean(args.fork && (args.sessionID || args.continue))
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
        if (accepted === true) setPromptBlocked(undefined)
      })
    }
  }
  // Until the warning is settled the session is only read, so nothing the launch asks for is sent before it (§2a.4).
  // The first session read while it is unsettled decides whether it shows, unless another came into view first.
  function check(id: string) {
    void controller.open(id)?.then((read) => {
      if (id !== input.session() || untrack(warning) !== "check") return
      // A session the server does not have decides nothing: the launch goes on home, which decides.
      if (read === "missing") return
      if (read === "failed") return fail("check")
      const current = state()
      // An answer that does not decode may stand for bypass, so it warns (class 7).
      if (current === "unknown" || current.mode === "bypass" || current.allow_bypass) return setWarning("ask")
      // The session was read without the launch's request, which it takes now, before the startup prompt may go.
      if (launch) open(id)
      setWarning("clear")
    })
  }
  createEffect(on(input.session, (id) => {
    if (!id) return void controller.open()
    if (untrack(warning) === "clear") return open(id)
    check(id)
  }))
  // Home decides once it is where the launch works: the mode a create from it starts in.
  createEffect(() => {
    const view = home()
    if (!view || args.opening() || warning() !== "check") return
    const start = view.start()
    if (start === undefined) return
    if (start === "failed") return fail("check")
    setWarning(start === "bypass" || start === "unknown" ? "ask" : "clear")
  })
  // The launch goes on, its request applied to the session in view.
  function settle() {
    const id = input.session()
    if (id && launch) open(id)
    setWarning("clear")
  }
  // Whether bypass is off is decided for the folder the launch works in (class 3): the folder of the session it opens or
  // forks, or home's, where a session it creates works. The folder the TUI started in is asked too, and the stricter
  // answer wins. Where the server's settings or its organization's policy turn bypass off in the folder the launch works
  // in, the server refuses the launch's request for it there with a notice, so there is nothing to warn about. Where only
  // the start folder turns it off, the launch drops its request for bypass here, with that notice, as the server there
  // would take it. An answer that says neither (an older server) warns. The view is known once the session the launch
  // opens is in view or home is where it works; until then nothing is read.
  let deciding: string | undefined
  createEffect(() => {
    if (warning() !== "policy") return
    const id = input.session()
    const view = id ? `session ${id}` : input.home() && !args.opening() ? `home ${input.folder()}` : undefined
    if (!view || view === deciding) return
    deciding = view
    void policy(view, id)
  })
  async function policy(view: string, id: string | undefined) {
    const current = () => deciding === view && untrack(warning) === "policy"
    const folder = id
      ? await input.client.api.session.get({ sessionID: id }, { signal: AbortSignal.timeout(10_000) }).then(
          (session) => session.location.directory,
          (error: unknown) => (isSessionNotFoundError(error) ? ("missing" as const) : ("failed" as const)),
        )
      : untrack(input.folder)
    if (!current()) return
    // A session the server does not have decides nothing: the launch goes on home, which decides.
    if (folder === "missing") return
    if (folder === "failed") return fail("policy")
    const answers = await Promise.all(
      [...new Set([input.directory, folder])].map((directory) =>
        input.client.api.config
          .effective({ location: { directory } }, { signal: AbortSignal.timeout(10_000) })
          .then(homePermissions, () => "failed" as const),
      ),
    )
    if (!current()) return
    const start = answers[0]
    const acted = answers.at(-1)
    if (start === "failed" || acted === "failed") return fail("policy")
    if (acted?.bypass === false) return settle()
    if (start?.bypass !== false) return setWarning("ask")
    notify(
      start.reason === "managed"
        ? "Bypass permissions mode is turned off where Orbit started, by this server's settings or its organization's policy."
        : `Bypass permissions mode cannot be used where Orbit started${start.reason === undefined ? "" : ` (${plain(start.reason)})`}.`,
    )
    const rest = launch && launch.candidates.filter((candidate) => candidate !== "bypass")
    launch = rest?.length ? { ...launch!, candidates: rest, allowBypass: false } : undefined
    settle()
  }
  // Makes the read that failed again, for the view the launch works in now.
  function retry() {
    if (failed === "policy") {
      deciding = undefined
      return setWarning("policy")
    }
    const id = input.session()
    if (id) check(id)
    else home()?.refresh()
    setWarning("check")
  }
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
     * Whether a prompt held while the warning was unsettled may be sent now: the warning is settled and, in a session,
     * the launch's selection for it is answered; at home, the launch forks no session.
     */
    ready(sessionID: string | undefined) {
      if (warning() !== "clear") return false
      if (sessionID) return promptBlocked() !== sessionID
      return !forks
    },
    /**
     * Whether the bypass warning is yet to be settled ("policy", "check"), waits for its answer ("ask"), waits for a retry
     * of the read that decides it ("failed") or never shows ("clear").
     */
    warning,
    /** The person accepted the bypass warning: the launch goes on, its request applied to the session in view. */
    accept: settle,
    /** Reads again what decides the bypass warning, after that read failed. */
    retry,
    cycle() {
      const view = home()
      if (view) return view.cycle()
      // A press in a session sends a selection, which waits for the warning to be settled like everything else.
      if (warning() !== "clear") return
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
  // The mode a create from this home starts in, as the last read says: "unknown" for an answer that does not say it,
  // "failed" for a read that failed or timed out, and unset while a read is pending.
  const [start, setStart] = createSignal<Permission.Mode | "unknown" | "failed">()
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
    setStart(undefined)
    const result = input.read().then(homePermissions, () => "failed" as const).then((permissions) => {
      if (result !== pending) return
      pending = undefined
      if (!permissions || permissions === "failed") {
        presses = 0
        chosen = undefined
        setStart(permissions ?? "unknown")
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
      const first =
        launch?.candidates.find((candidate) => candidate !== "auto" && (candidate !== "bypass" || allow)) ??
        permissions.mode
      available = ["default", "accept-edits", "plan"]
      if (allow || (permissions.bypass && first === "bypass")) available.push("bypass")
      available.push("dont-ask")
      if (chosen && !available.includes(chosen)) chosen = undefined
      const begins = available.includes(first) ? first : "default"
      setStart(begins)
      show(chosen ?? begins)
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
    start,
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
      folder: () => (route.data.type === "home" ? route.data.location?.directory : undefined) ?? props.directory,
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
