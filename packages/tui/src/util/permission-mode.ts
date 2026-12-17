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
