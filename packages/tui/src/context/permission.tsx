import {
  isPermissionModeForbiddenError,
  isPermissionModeUnavailableError,
  isSessionNotFoundError,
  type ConfigEffective,
  type LocationRef,
} from "@orbit/client/promise"
import { plain } from "@orbit/flow/plain"
import { Permission } from "@orbit/schema/permission"
import { Schema } from "effect"
import { batch, createEffect, createMemo, createSignal, on, onCleanup, untrack } from "solid-js"
import { useConfig } from "../config"
import { useToast } from "../ui/toast"
import { useArgs } from "./args"
import { useClient } from "./client"
import { createSimpleContext } from "./helper"
import { useLog } from "./log"
import {
  createModeController,
  decideStart,
  folderPermissions,
  launchMode,
  next,
  refusalMessage,
  type LaunchMode,
  type ModeState,
} from "../util/permission-mode"
import type { PromptInfo } from "../prompt/history"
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
  /**
   * Shows home in `location`, the folder of the session a fork waits on (or the start folder when that is not known), so
   * that the folder's question and then the warning, or the could-not-read question, are asked there.
   */
  show: (location: LocationRef | undefined) => void
}) {
  const args = useArgs()
  const toast = useToast()
  const [state, change] = createSignal<ModeState>("unknown")
  // The warning shown once per start before a start in bypass permissions mode (§2.8), whatever chose bypass. Every view
  // the launch can work in first (a create from home, the session `-s`, `--continue` or `--resume`'s list opens, the
  // session `--fork` forks) is decided by `decideStart` before anything is created, forked, selected or sent: "deciding"
  // until it has answered, "ask" until the person answers the warning, "failed" while a read it needs failed or timed out
  // (class 7), until a retry, and "clear" once the launch may go on in that view.
  const [warning, setWarning] = createSignal<"deciding" | "ask" | "failed" | "clear">("deciding")
  const notify = (message: string) => toast.show({ message, variant: "warning" })
  const controller = createModeController({ api: () => input.client.api.session.permissionMode, change, notify })
  // The launch's request, applied once: to the first session created or opened, which takes it from here. A home keeps
  // its own copy from when it opened, so what a create or an open takes meanwhile never changes what a pending home read
  // decides from.
  let launch = args.mode
  // Whether the person accepted the warning, before or in this run: it shows once per start.
  let accepted = input.accepted
  // Set once the launch has acted on its first session (opened, created or forked it): no later view is decided.
  const [acted, setActed] = createSignal(false)
  // The session a `--fork` launch forks, until the fork is made or fails.
  const [parent, setParent] = createSignal<string>()
  // What a person sent on a home the launch passes through while it forks or opens a session: the session it lands in
  // takes it into its input.
  let carry: { prompt: () => PromptInfo; drop: () => void } | undefined
  const home = createMemo(on(input.home, (active) => {
    if (!active) return
    const view = createHomeMode({
      launch,
      // A home read that refuses the bypass candidate hands the rest of the launch on, where the launch works on this
      // home, unless a create or an open has already taken the launch, which then applies it itself. A home the launch
      // passes through on its way to a fork or a session it opens leaves the launch to that view's decision.
      reduce: (from, to) => {
        if (launch === from && untrack(door)?.door === "new") launch = to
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

  // The session the decision read through the controller, which keeps watching it.
  let watched: string | undefined
  // Opens the session in view and applies the launch's request to it, once. A session the decision read already, with
  // nothing to apply, is left as it is, so that the refreshes its mode events queued meanwhile still run.
  function open(id: string) {
    setActed(true)
    const request = launch
    launch = undefined
    if (!request && watched === id) return
    watched = undefined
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
  createEffect(on(input.session, (id) => {
    if (!id) {
      watched = undefined
      return void controller.open()
    }
    if (untrack(acted)) open(id)
  }))

  // The view the launch works in first, until it acts there: the session a fork waits on, the session in view, or home
  // once the launch's own session will not come (`args.opening`). Each new view is decided again.
  const door = createMemo(
    () => {
      if (acted()) return
      const forking = parent()
      if (forking) return { door: "fork" as const, id: forking, key: `fork ${forking}` }
      const id = input.session()
      if (id) return { door: "open" as const, id, key: `open ${id}` }
      if (input.home() && !args.opening()) return { door: "new" as const, id: undefined, key: `new ${input.folder()}` }
    },
    undefined,
    { equals: (a, b) => a?.key === b?.key },
  )
  const [attempt, setAttempt] = createSignal(0)
  // What is known of the trust of the folder in view, as `useBypassWarning` reports it, and a count of the config
  // reloads the server has announced once a decision has read the config. The start is decided only on settled inputs
  // (§2a.4; coordinator, 18 Dec, round 4): while a folder is not trusted, the server withholds what its config says (its
  // `permission_mode` among it), so the decision waits until the folder in view is trusted and no question about it is
  // due, open or waiting for its grant's answer, and it is made again on every later change to that trust, or to the
  // config it read, before the launch acts. A folder left untrusted ("Not now") decides nothing, so nothing the launch
  // asks for runs there until it is trusted.
  const [trusted, setTrusted] = createSignal<boolean>()
  const [asking, setAsking] = createSignal(false)
  const [revision, setRevision] = createSignal(0)
  // Whether a decision has read the config, which a reload then makes stale.
  let configRead = false
  let deciding: object | undefined
  createEffect(() => {
    const view = door()
    // A fork starts in default (`PermissionMode.starting`), so nothing its folder's config withholds can make it bypass:
    // it is decided at once, on the home it passes through, and that folder's question comes on the home it shows there.
    const known = view?.door === "fork" ? undefined : { trusted: trusted(), asking: asking() }
    // Every run is a decision of its own, told apart by identity: one that a later run superseded never stands, even
    // when the trust state it was made on comes back (the start folder's, none while the session's folder is read, then
    // that folder's), since the later run cut its reads short.
    const key = view && { view: view.key, attempt: attempt(), revision: revision(), ...known }
    deciding = key
    if (!view) return
    setWarning("deciding")
    if (known && (known.trusted !== true || known.asking)) return
    let location: LocationRef | undefined
    const given = launch
    void decideStart({
      door: view.door,
      launch: given,
      accepted,
      directory: input.directory,
      folder: async () => {
        if (!view.id) return untrack(input.folder)
        return input.client.api.session.get({ sessionID: view.id }, { signal: AbortSignal.timeout(10_000) }).then(
          (session) => {
            location = session.location
            return session.location.directory
          },
          (error: unknown) => (isSessionNotFoundError(error) ? ("missing" as const) : ("failed" as const)),
        )
      },
      effective: (directory) => {
        configRead = true
        return input.client.api.config
          .effective({ location: { directory } }, { signal: AbortSignal.timeout(10_000) })
          .then(folderPermissions, () => "failed" as const)
      },
      // Read through the controller, so the indicator shows what was read; the launch's request is sent only once the
      // start goes on (`open`).
      state: async () => {
        watched = view.id
        const read = await controller.open(view.id)
        if (read === "missing" || read === "failed") return read
        const current = untrack(state)
        return read === true && current !== "unknown" ? current : "unknown"
      },
    }).then((decision) => {
      if (deciding !== key) return
      if (decision.result === "missing") {
        // A session that is not there leaves its view for home, which decides then; a fork of it fails the same way.
        if (view.door !== "fork") return
        setParent(undefined)
        args.opened()
        toast.show({ message: `Session not found: ${view.id}`, variant: "error" })
        return
      }
      if (decision.result === "refuse") {
        setWarning("failed")
        if (view.door === "fork") input.show(location)
        return
      }
      // Where the decision drops the request for bypass, that stands; otherwise what a home read took from the launch
      // meanwhile does.
      if (decision.launch !== given) launch = decision.launch
      if (decision.notice) notify(decision.notice)
      if (decision.result === "apply") return go(view)
      setWarning("ask")
      if (view.door === "fork") input.show(location)
    })
  })
  // The launch goes on in the view it was decided for. A session it opens takes its request now; a fork is made once
  // `forking` says so, and a create takes it when it is made.
  function go(view: { door: "new" | "open" | "fork"; id: string | undefined }) {
    // The session takes the launch's request before anything that waits for the decision runs.
    batch(() => {
      if (view.door === "open" && view.id) open(view.id)
      setWarning("clear")
    })
  }
  function refresh() {
    if (input.home()) return home()?.refresh()
    return controller.refresh()
  }
  onCleanup(input.client.event.on("server.connected", refresh))
  onCleanup(input.client.event.on("config.updated", refresh))
  // After home's own read has started, so that a read held after the event is that one.
  onCleanup(
    input.client.event.on("config.updated", () => {
      if (configRead) setRevision((value) => value + 1)
    }),
  )
  onCleanup(input.client.event.on("session.permission.mode.selected", (event) => controller.selected(event.data.sessionID)))
  onCleanup(controller.close)

  // Whether a prompt in this view may be sent now: the launch's decision is settled and, on home, the launch works there
  // rather than passing through it on the way to the session it forks or opens.
  const sends = (sessionID: string | undefined) =>
    warning() === "clear" && (sessionID !== undefined || (parent() === undefined && !args.opening()))

  return {
    get mode() {
      const view = home()
      if (view) return view.mode()
      const current = state()
      return current === "unknown" ? current : current.mode
    },
    promptBlocked,
    sends,
    /**
     * Whether a prompt held while the start was being decided may be sent now: it may be sent (`sends`) and, in a
     * session, the launch's selection for it is answered.
     */
    ready(sessionID: string | undefined) {
      if (!sends(sessionID)) return false
      return sessionID === undefined || promptBlocked() !== sessionID
    },
    /**
     * Whether the bypass warning is being decided ("deciding"), waits for its answer ("ask"), waits for a retry of a read
     * that decides it ("failed") or lets the launch go on ("clear").
     */
    warning,
    /** The person accepted the bypass warning: the launch goes on in the view it was decided for. */
    accept() {
      accepted = true
      const view = untrack(door)
      if (view) go(view)
      else setWarning("clear")
    },
    /** Decides the view the launch works in again, after a read that decides it failed. */
    retry: () => setAttempt((value) => value + 1),
    /**
     * What is known of the trust of the folder in view, which the start's decision waits on: `trusted` is unset until
     * it is read, and `asking` is set while its question is due, open or waiting for its grant's answer.
     */
    trusts(view: { trusted: boolean | undefined; asking: boolean }) {
      batch(() => {
        setTrusted(view.trusted)
        setAsking(view.asking)
      })
    },
    /** The session a `--fork` launch forks; it waits for the decision about the folder that session works in. */
    fork(id: string) {
      if (!untrack(acted)) setParent(id)
    },
    /** The session a `--fork` launch forks, once its decision lets the fork be made. */
    forking() {
      const view = door()
      return view?.door === "fork" && warning() === "clear" ? view.id : undefined
    },
    /** The fork was made: it is the launch's first session, which takes the launch's request when it is in view. */
    forked() {
      setActed(true)
      setParent(undefined)
    },
    /** The fork failed: the launch works on home now, which decides. */
    unfork() {
      setParent(undefined)
    },
    /**
     * Keeps what a person sent on a home while it could not be sent there, so that the session the launch lands in, when
     * it passes through that home on its way to a fork or a session it opens, takes it into its input (`carried`).
     */
    carry(held: { prompt: () => PromptInfo; drop: () => void } | undefined) {
      carry = held
    },
    /** Takes what `carry` kept, which that home then no longer sends. */
    carried() {
      const held = carry
      carry = undefined
      held?.drop()
      const prompt = held?.prompt()
      return prompt?.text.trim() ? prompt : undefined
    },
    cycle() {
      const view = home()
      if (view) return view.cycle()
      // A press in a session sends a selection, which waits for the decision like everything else.
      if (warning() !== "clear") return
      controller.cycle()
    },
    set: controller.set,
    create(create: Create, payload: Parameters<Create>[0]) {
      setActed(true)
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
      show: (location) => {
        route.navigate({ type: "home", location })
        args.opened()
      },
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
