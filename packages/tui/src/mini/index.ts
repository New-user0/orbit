import type { OrbitClient } from "@orbit/client"
import { Permission } from "@orbit/schema/permission"
import { Schema } from "effect"
import { resolveRunTuiConfig } from "./runtime.boot"
import { runInteractiveDeferredMode, type RunDeferredInput, type RunRuntimeDeps } from "./runtime"
import { trustRefusal } from "./trust.shared"

export type MiniFrontendInput = RunDeferredInput & {
  /**
   * What the launch settles once the folder is trusted and before the terminal is handed over, such as the permission
   * mode its flags ask for. A failure ends the Mini there, with nothing drawn, and reaches the caller as it came.
   */
  readonly settle?: () => Promise<void>
  /** Whether the launch's flags ask for bypass permissions mode or make it available. */
  readonly bypass?: boolean
  /** Whether the launch's flags ask for a mode, which a session it creates starts in instead of the configured one. */
  readonly requests?: boolean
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

/**
 * Where the folder Mini started in turns bypass off and the folder of the session the launch opens does not, the stricter
 * answer wins (class 3). The terminal UI drops the launch's request for bypass there; Mini, which settles the launch as
 * it came, does not start.
 */
const startFolderRefusal =
  "Bypass permissions mode is turned off where `orb mini` started, so it did not open a session in another folder in bypass permissions mode."

/** Where the read that says whether that warning would show fails or times out, nothing starts either (class 7). */
const unreadRefusal = "Orbit could not read the permission mode this start works in, so `orb mini` did not start. Try again."

/**
 * `deps` is a seam for tests, as in `runInteractiveDeferredMode`. Before anything the launch asks for is sent (a mode
 * selection, a fork or a create), the folders it works in are trusted and, unless the person accepted the bypass warning
 * in `orb`, the start is known not to run in bypass (§2a.4).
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
  // A launch that asks for bypass is refused before its mode is settled, so nothing it asks for is sent, unless the
  // server's settings turn bypass off in the folder the launch works in (the session's, or the start folder for a session
  // it creates): the terminal UI shows no warning there, and the request is refused there with its notice. The start
  // folder is asked too, and the stricter answer wins (class 3).
  if (input.bypass && !accepted) {
    const answers = await Promise.all(
      [...new Set([input.directory, existing?.directory ?? input.directory])].map((directory) =>
        readEffective(input.sdk, directory),
      ),
    )
    const start = answers[0]
    const acted = answers.at(-1)
    if (start === "failed" || acted === "failed") return refuse(unreadRefusal)
    if (acted?.bypass !== false) return refuse(start?.bypass === false ? startFolderRefusal : bypassRefusal)
  }
  if (!accepted) {
    const bypass = await startsInBypass(input, existing)
    if (bypass === "failed") return refuse(unreadRefusal)
    if (bypass) return refuse(bypassRefusal)
  }
  await input.settle?.()
  // The session is resolved once, here, and handed on as it is. Its folder's root, read through the client the session
  // was resolved with, bounds the Mini's walks (class 3).
  const target = await input.target(input.sdk, new AbortController().signal)
  const folder = await trustRefusal({ sdk: target.sdk ?? input.sdk, directory: target.location.directory, session: true })
  if ("refusal" in folder) return refuse(folder.refusal)
  return runInteractiveDeferredMode({ ...input, target: async () => target, root: folder.root }, deps).then(() => ({
    exitCode: 0,
  }))
}

/**
 * Whether the session the launch works in starts in bypass permissions mode or may enter it. A session it opens says so
 * in its mode state. A fork starts in default (`PermissionMode.starting`), so only the launch's flags decide it. A session
 * it creates starts in the mode the flags ask for, else in the one `config.effective` reports for a create that asks for
 * none, which is the configured `permission_mode`. A read that fails or times out is "failed", and an answer that does
 * not say the mode may stand for bypass (class 7).
 */
async function startsInBypass(input: MiniFrontendInput, existing: Awaited<ReturnType<NonNullable<MiniFrontendInput["existing"]>>>) {
  if (existing?.fork || (!existing && input.requests)) return false
  if (!existing) {
    const effective = await readEffective(input.sdk, input.directory)
    if (effective === "failed") return effective
    return effective === undefined || effective.mode === "bypass"
  }
  const state: unknown = await input.sdk.session.permissionMode
    .get({ sessionID: existing.sessionID }, { signal: AbortSignal.timeout(2_000) })
    .catch(() => "failed" as const)
  if (state === "failed") return state
  if (!Schema.is(Permission.ModeState)(state)) return true
  return state.mode === "bypass" || state.allow_bypass
}

/**
 * What `config.effective` says about permissions, read once here as the generated client does not decode it: "failed"
 * for a read that fails or does not answer within two seconds, and nothing for an answer without a known mode and a
 * boolean `bypass`, such as an older server's.
 */
async function readEffective(sdk: OrbitClient, directory: string) {
  const effective = await sdk.config
    .effective({ location: { directory } }, { signal: AbortSignal.timeout(2_000) })
    .catch(() => "failed" as const)
  if (effective === "failed") return effective
  const permissions = effective.permissions
  const mode = permissions?.mode ?? "default"
  if (typeof permissions?.bypass !== "boolean" || !Schema.is(Permission.Mode)(mode)) return
  return { mode, bypass: permissions.bypass }
}
