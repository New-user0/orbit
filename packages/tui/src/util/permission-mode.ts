import {
  isPermissionModeForbiddenError,
  isPermissionModeUnavailableError,
  isSessionNotFoundError,
  type OrbitClient,
  type PermissionModeForbiddenError,
  type PermissionModeState,
  type PermissionModeUnavailableError,
} from "@orbit/client/promise"
import { plain } from "@orbit/flow/plain"
import { Permission } from "@orbit/schema/permission"
import { Schema } from "effect"

export type ModeState = PermissionModeState | "unknown"
export type LaunchMode = { candidates: ReadonlyArray<Permission.Mode>; allowBypass: boolean; auto: boolean }

export const labels = {
  "accept-edits": { symbol: "⏵⏵", label: "accept edits", short: "accept" },
  plan: { symbol: "⏸", label: "plan mode", short: "plan" },
  bypass: { symbol: "⏵⏵", label: "bypass permissions", short: "bypass" },
  "dont-ask": { symbol: "⏵⏵", label: "don't ask", short: "don't ask" },
  auto: { symbol: "⏵⏵", label: "auto mode", short: "auto" },
}

export function askedIn(mode?: string) {
  if (mode === undefined) return
  if (!Schema.is(Permission.Mode)(mode)) return "asked in another permission mode"
  if (mode === "default") return
  return `asked in ${labels[mode].label}`
}

export function next(state: Pick<PermissionModeState, "mode" | "available">): Permission.Mode {
  if (state.mode === "default") return "accept-edits"
  if (state.mode === "accept-edits") return "plan"
  if (state.mode === "plan" && state.available.includes("bypass")) return "bypass"
  if ((state.mode === "plan" || state.mode === "bypass") && state.available.includes("auto")) return "auto"
  return "default"
}

/**
 * The line a refused mode shows: the server's message through `plain`. The generated client does not decode an error
 * body, so a newer server's message that is not a string gets a line of Orbit's own (class 7).
 */
export function refusalMessage(error: PermissionModeForbiddenError | PermissionModeUnavailableError) {
  const message: unknown = error.message
  return typeof message === "string" ? plain(message) : "The server refused this permission mode."
}

export function launchMode<T>(
  request: LaunchMode,
  send: (mode: Permission.Mode | undefined, allow: true | undefined) => Promise<T>,
  notify: (message: string) => void,
) {
  const allow = request.allowBypass || undefined
  const candidate = request.candidates[0]
  return send(candidate, allow).catch((error: unknown) => {
    if (candidate !== "bypass" || !isPermissionModeForbiddenError(error) || error.reason !== "managed") throw error
    notify(refusalMessage(error))
    return send(request.candidates[1], allow)
  })
}

/**
 * What `config.effective` says about permissions in one folder, read once where it enters, as the generated client does
 * not decode it: the mode a create that asks for none starts in ("unknown" for one this client does not know), whether
 * a session there can use bypass (unset when the answer does not say, as an older server's does not) and why not. A
 * `bypass_reason` that is not a string names no reason, so a newer server's value costs only itself (class 7).
 */
export function folderPermissions(effective: { permissions?: unknown } | undefined) {
  const permissions: { mode?: unknown; bypass?: unknown; bypass_reason?: unknown } | undefined =
    typeof effective?.permissions === "object" && effective.permissions !== null ? effective.permissions : undefined
  const mode = permissions?.mode ?? "default"
  const bypass = typeof permissions?.bypass === "boolean" ? permissions.bypass : undefined
  return {
    // An answer that does not say whether bypass is available says nothing of its mode either.
    mode: bypass !== undefined && Schema.is(Permission.Mode)(mode) ? mode : ("unknown" as const),
    bypass,
    reason: typeof permissions?.bypass_reason === "string" ? permissions.bypass_reason : undefined,
  }
}
export type FolderPermissions = ReturnType<typeof folderPermissions>

/**
 * How a start opens its first session: it creates one (`new`), opens one that exists (`-s`, `--continue`, the session
 * picked in `--resume`'s list), or forks one (`--fork`), which starts in default (`PermissionMode.starting`).
 */
export type StartDoor = "new" | "open" | "fork"

export type StartDecision =
  /** The start would run in bypass, or a flag makes it available: ask first, then apply `launch`. */
  | { result: "warn"; launch: LaunchMode | undefined; folder: string | undefined; notice: string | undefined }
  /** Nothing grants bypass, or the person accepted the warning before: apply `launch` without asking. */
  | { result: "apply"; launch: LaunchMode | undefined; folder: string | undefined; notice: string | undefined }
  /** A read that decides it failed or timed out: nothing is sent until a read succeeds (class 7). */
  | { result: "refuse"; folder: string | undefined }
  /** The server has no session by that ID, so the start does not open it and decides again where it lands. */
  | { result: "missing" }

/**
 * The one decision every start makes before it creates, forks, selects or sends anything (§2a.4; coordinator, 17 Dec,
 * round 3), in the terminal UI and in Mini alike. It reads only what it needs:
 *
 * - A launch whose flags ask for bypass or make it available (`allowBypass`, which every bypass flag sets) reads
 *   `config.effective` for the folder the start began in and for the folder its first session works in (class 3). Where
 *   either turns bypass off, no flag grants it, and the stricter answer wins: where only the start folder does, the
 *   launch drops its request for bypass with a notice, as the server in the session's folder would take it; where the
 *   session's folder does, the server there refuses it with its own notice.
 * - The session it opens grants bypass when its mode state is bypass, holds `allow_bypass`, or does not decode. A fork
 *   starts in default. A create starts in the launch's first mode, else in the one `config.effective` reports for the
 *   folder it works in; an answer that names no mode this client knows may be bypass.
 *
 * Where anything grants bypass the result is "warn", unless the person accepted the warning before ("apply"). Any read
 * that fails or times out is "refuse": never "no bypass".
 */
export async function decideStart(input: {
  door: StartDoor
  launch: LaunchMode | undefined
  accepted: boolean
  /** The folder the start began in. */
  directory: string
  /** The folder the first session works in: the session's own, or for a create the folder it is made in. */
  folder: () => Promise<string | "missing" | "failed">
  effective: (directory: string) => Promise<FolderPermissions | "failed">
  /** The mode state of the session the start opens; "unknown" for an answer that does not decode. */
  state: () => Promise<Pick<PermissionModeState, "mode" | "allow_bypass"> | "unknown" | "missing" | "failed">
}): Promise<StartDecision> {
  const asks = input.launch?.allowBypass === true
  if (input.accepted && !asks) return { result: "apply", launch: input.launch, folder: undefined, notice: undefined }
  // The mode a create starts in, where the launch names one that no policy can refuse.
  const named = input.launch?.candidates.find((candidate) => candidate !== "auto" && candidate !== "bypass")
  const folders = asks || (input.door === "new" && !named && !input.accepted)
  const [permissions, state] = await Promise.all([
    folders ? readFolders(input, asks) : undefined,
    input.door === "open" && !input.accepted ? input.state() : undefined,
  ])
  if (permissions === "missing" || state === "missing") return { result: "missing" }
  if (permissions === "failed" || state === "failed") return { result: "refuse", folder: undefined }
  const folder = permissions?.folder
  const start = permissions?.start
  const acted = permissions?.acted
  if (start === "failed" || acted === "failed") return { result: "refuse", folder }
  const onlyStart = asks && start?.bypass === false && acted?.bypass !== false
  const launch = onlyStart ? withoutBypass(input.launch!) : input.launch
  const grants = asks && start?.bypass !== false && acted?.bypass !== false
  const first = launch?.candidates.find((candidate) => candidate !== "auto" && (candidate !== "bypass" || grants))
  // A configured bypass that the folder turns off is not what a create starts in: the server starts it in default.
  const runs =
    input.door === "open"
      ? state === "unknown" || state?.mode === "bypass" || state?.allow_bypass === true
      : input.door === "new" && !first && (acted?.mode === "unknown" || (acted?.mode === "bypass" && acted.bypass))
  const notice = onlyStart ? startFolderNotice(start!) : undefined
  return { result: (grants || runs) && !input.accepted ? "warn" : "apply", launch, folder, notice }
}

async function readFolders(input: Parameters<typeof decideStart>[0], asks: boolean) {
  const folder = await input.folder()
  if (folder === "missing" || folder === "failed") return folder
  const directories = asks ? [...new Set([input.directory, folder])] : [folder]
  const answers = await Promise.all(directories.map(input.effective))
  return { folder, start: asks ? answers[0] : undefined, acted: answers.at(-1) }
}

/** The launch without its request for bypass: none of it is left when it asked for nothing else. */
function withoutBypass(launch: LaunchMode) {
  const candidates = launch.candidates.filter((candidate) => candidate !== "bypass")
  if (!candidates.length) return undefined
  return { ...launch, candidates, allowBypass: false }
}

function startFolderNotice(start: FolderPermissions) {
  if (start.reason === "managed")
    return "Bypass permissions mode is turned off where Orbit started, by this server's settings or its organization's policy."
  return `Bypass permissions mode cannot be used where Orbit started${start.reason === undefined ? "" : ` (${plain(start.reason)})`}.`
}

const valid = Schema.is(Permission.ModeState)

export function createModeController(input: {
  api: () => OrbitClient["session"]["permissionMode"]
  change: (state: ModeState) => void
  notify: (message: string) => void
}) {
  const failed = new Set<string>()
  const noticed = new Set<string>()
  let presses = 0
  let view: ReturnType<typeof watch> | undefined

  function watch(sessionID: string) {
    const controller = new AbortController()
    const options = () => ({ signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]) })
    let state: ModeState | undefined
    // What the last read came to: true once a valid state is in, false when it is not, "missing" when the server has no
    // such session, and "failed" when the read itself failed or timed out (class 7).
    let reads: Promise<boolean | "missing" | "failed"> = Promise.resolve(false)
    let target: Permission.Mode | undefined
    let pending: Permission.Mode | undefined

    function confirm(answer?: PermissionModeState) {
      if (controller.signal.aborted) return false
      state = answer && valid(answer) ? answer : "unknown"
      input.change(state)
      if (state === "unknown") {
        presses = 0
        if (failed.has(sessionID)) return false
        failed.add(sessionID)
        input.notify("This server cannot change permission modes.")
        return false
      }
      if (state.notice && !noticed.has(sessionID)) {
        noticed.add(sessionID)
        input.notify(plain(state.notice))
      }
      while (presses > 0) {
        presses--
        cycle()
      }
      return true
    }

    function refused(error: unknown) {
      pending = undefined
      if (controller.signal.aborted) return false
      if (!isPermissionModeForbiddenError(error) && !isPermissionModeUnavailableError(error)) return confirm()
      presses = 0
      input.notify(refusalMessage(error))
      refresh()
      return false
    }

    function refresh(launch?: LaunchMode) {
      reads = reads.then(async () => {
        if (controller.signal.aborted) return false
        const answer = await input
          .api()
          .get({ sessionID }, options())
          .catch((error: unknown) => (isSessionNotFoundError(error) ? ("missing" as const) : ("failed" as const)))
        if (controller.signal.aborted) return false
        if (typeof answer === "string") {
          confirm()
          return answer
        }
        if (!launch || (!launch.candidates.length && !launch.allowBypass)) return confirm(answer)
        if (!valid(answer)) return confirm()
        return launchMode(
          launch,
          (mode, allow_bypass) => input.api().set({ sessionID: answer.root, mode: mode ?? answer.mode, allow_bypass }, options()),
          input.notify,
        ).then(confirm, refused)
      })
      return reads
    }

    function set(mode: Permission.Mode) {
      if (!state || state === "unknown") return
      if (target) {
        pending = mode
        return
      }
      target = mode
      void input.api().set({ sessionID: state.root, mode }, options()).then(
        (answer) => {
          target = undefined
          confirm(answer)
          const queued = pending
          pending = undefined
          if (!controller.signal.aborted && queued && queued !== answer?.mode) set(queued)
        },
        (error: unknown) => {
          target = undefined
          refused(error)
        },
      )
    }

    function cycle() {
      if (!state) {
        presses++
        return
      }
      if (state !== "unknown") set(next({ mode: pending ?? target ?? state.mode, available: state.available }))
    }

    return {
      close: () => controller.abort(),
      refresh,
      selected(id: string) {
        if (!state || state === "unknown" || state.root === id) void refresh()
      },
      set,
      cycle,
    }
  }

  return {
    open(sessionID?: string, launch?: LaunchMode) {
      if (view || !sessionID) presses = 0
      view?.close()
      input.change("unknown")
      view = sessionID ? watch(sessionID) : undefined
      return view?.refresh(launch)
    },
    refresh: () => view?.refresh(),
    selected: (id: string) => view?.selected(id),
    cycle() {
      // Mini can receive input before its session resolver finishes.
      if (view) return view.cycle()
      presses++
    },
    set: (mode: Permission.Mode) => view?.set(mode),
    close: () => view?.close(),
  }
}
