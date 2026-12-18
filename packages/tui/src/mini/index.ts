import type { OrbitClient } from "@orbit/client"
import { Permission } from "@orbit/schema/permission"
import { Schema } from "effect"
import { decideStart, folderPermissions, type LaunchMode } from "../util/permission-mode"
import { resolveRunTuiConfig } from "./runtime.boot"
import { runInteractiveDeferredMode, type RunDeferredInput, type RunRuntimeDeps } from "./runtime"
import { trustRefusal } from "./trust.shared"

export type MiniFrontendInput = RunDeferredInput & {
  /**
   * Applies the launch's mode request, as the start decided it (`decideStart`), before the terminal is handed over, so
   * that a session Mini opens or creates starts in the mode its flags ask for. A failure ends the Mini there, with
   * nothing drawn, and reaches the caller as it came. It is called only when something is left to apply.
   */
  readonly settle?: (mode: LaunchMode) => Promise<void>
  /** The mode request of the launch's flags (clients-ux-19 `requested`). */
  readonly mode?: LaunchMode
  /**
   * The session that `-s` or `--continue` names, found without selecting, forking or creating anything, with its folder
   * and whether the launch forks it; none when the launch creates a session.
   */
  readonly existing?: (sdk: OrbitClient) => Promise<{ sessionID: string; directory: string; fork: boolean } | undefined>
}
export type MiniFrontendResult = {
  exitCode: number
}

/**
 * The Mini cannot show the warning that the terminal UI shows before a start in bypass permissions mode, so it does not
 * start where that warning would show until the person has accepted it in `orb`.
 */
const bypassRefusal =
  "Bypass permissions mode lets Orbit run tools without asking, and `orb mini` cannot show the warning about it, so it did not start: accept the bypass warning once in `orb` first."

/** Where a read that decides whether that warning would show fails or times out, nothing starts either (class 7). */
const unreadRefusal = "Orbit could not read the permission mode this start works in, so `orb mini` did not start. Try again."

/**
 * `deps` is a seam for tests, as in `runInteractiveDeferredMode`. Before anything the launch asks for is sent (a mode
 * selection, a fork or a create), the folders it works in are trusted and the start is decided as the terminal UI decides
 * it (`decideStart`, §2a.4): where the terminal UI would warn, Mini, which cannot ask, does not start unless the person
 * accepted the warning in `orb`; where a read fails, it does not start either; otherwise it applies what the decision
 * left of the launch, after its notice.
 */
export async function runMiniFrontend(input: MiniFrontendInput, deps?: RunRuntimeDeps): Promise<MiniFrontendResult> {
  const refuse = (text: string) => {
    input.host.stderr.write(`${text}\n`)
    return { exitCode: 1 }
  }
  // Before the terminal is handed over: a folder that is not trusted, or one the server cannot answer for, ends here.
  const start = await trustRefusal({ sdk: input.sdk, directory: input.directory })
  if ("refusal" in start) return refuse(start.refusal)
  // Only the person's own cli.json can accept the warning, and only with `true` (a bad value costs only itself).
  const accepted = (await resolveRunTuiConfig(input.tuiConfig, input.host.platform)).session.bypass_accepted === true
  // `-s` and `--continue` name a session that may work in another folder, which must be trusted too before it is
  // selected or forked (class 3).
  const existing = await input.existing?.(input.sdk)
  if (existing) {
    const folder = await trustRefusal({ sdk: input.sdk, directory: existing.directory, session: true })
    if ("refusal" in folder) return refuse(folder.refusal)
  }
  const options = () => ({ signal: AbortSignal.timeout(2_000) })
  const decision = await decideStart({
    door: existing ? (existing.fork ? "fork" : "open") : "new",
    launch: input.mode,
    accepted,
    directory: input.directory,
    folder: async () => existing?.directory ?? input.directory,
    effective: (directory) =>
      input.sdk.config.effective({ location: { directory } }, options()).then(folderPermissions, () => "failed" as const),
    state: () =>
      input.sdk.session.permissionMode.get({ sessionID: existing!.sessionID }, options()).then(
        (state: unknown) => (Schema.is(Permission.ModeState)(state) ? state : ("unknown" as const)),
        () => "failed" as const,
      ),
  })
  // A session found a moment ago that the server no longer has cannot be decided for either.
  if (decision.result === "refuse" || decision.result === "missing") return refuse(unreadRefusal)
  if (decision.result === "warn") return refuse(bypassRefusal)
  if (decision.notice) input.host.stderr.write(`${decision.notice}\n`)
  if (decision.launch && (decision.launch.candidates.length || decision.launch.allowBypass))
    await input.settle?.(decision.launch)
  // The session is resolved once, here, and handed on as it is. Its folder's root, read through the client the session
  // was resolved with, bounds the Mini's walks (class 3).
  const target = await input.target(input.sdk, new AbortController().signal)
  const folder = await trustRefusal({ sdk: target.sdk ?? input.sdk, directory: target.location.directory, session: true })
  if ("refusal" in folder) return refuse(folder.refusal)
  return runInteractiveDeferredMode({ ...input, target: async () => target, root: folder.root }, deps).then(() => ({
    exitCode: 0,
  }))
}
