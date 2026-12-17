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

/** `deps` is a seam for tests, as in `runInteractiveDeferredMode`. */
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
  // A launch that asks for bypass is refused before its mode is settled, so nothing it asks for is sent, unless the
  // server's settings turn bypass off: the terminal UI shows no warning there, and the request is refused with its notice.
  if (input.bypass && !accepted && !(await bypassOff(input.sdk, input.directory))) return refuse(bypassRefusal)
  await input.settle?.()
  // `-s`, `--continue` and `--fork` open a session that may work in another folder, which must be trusted too, and whose
  // root then bounds the Mini's walks (class 3). The session is resolved once, here, and handed on as it is.
  const target = await input.target(input.sdk, new AbortController().signal)
  const sdk = target.sdk ?? input.sdk
  const folder = await trustRefusal({ sdk, directory: target.location.directory, session: true })
  if ("refusal" in folder) return refuse(folder.refusal)
  if (!accepted && (await inBypass(sdk, target.sessionID))) return refuse(bypassRefusal)
  return runInteractiveDeferredMode({ ...input, target: async () => target, root: folder.root }, deps).then(() => ({
    exitCode: 0,
  }))
}

/**
 * Whether the server's settings or its organization's policy turn bypass off, as `config.effective` says. A read that
 * fails or times out, or an older server's answer, says not, so the Mini refuses as where the warning would show.
 */
async function bypassOff(sdk: MiniFrontendInput["sdk"], directory: string) {
  const effective = await sdk.config
    .effective({ location: { directory } }, { signal: AbortSignal.timeout(2_000) })
    .catch(() => undefined)
  return effective?.permissions?.bypass === false
}

/**
 * Whether the session is in bypass permissions mode or may enter it. A read that fails or times out says neither, as the
 * terminal UI's mode state reads it (unknown), and the server keeps deciding every ask whatever the Mini shows.
 */
async function inBypass(sdk: MiniFrontendInput["sdk"], sessionID: string) {
  const state = await sdk.session.permissionMode
    .get({ sessionID }, { signal: AbortSignal.timeout(2_000) })
    .catch(() => undefined)
  return state?.mode === "bypass" || state?.allow_bypass === true
}
