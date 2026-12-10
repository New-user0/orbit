import { runInteractiveDeferredMode, type RunDeferredInput, type RunRuntimeDeps } from "./runtime"
import { trustRefusal } from "./trust.shared"

export type MiniFrontendInput = RunDeferredInput & {
  /**
   * What the launch settles once the folder is trusted and before the terminal is handed over, such as the permission
   * mode its flags ask for. A failure ends the Mini there, with nothing drawn, and reaches the caller as it came.
   */
  readonly settle?: () => Promise<void>
}
export type MiniFrontendResult = {
  exitCode: number
}

/** `deps` is a seam for tests, as in `runInteractiveDeferredMode`. */
export async function runMiniFrontend(input: MiniFrontendInput, deps?: RunRuntimeDeps): Promise<MiniFrontendResult> {
  // Before the terminal is handed over: a folder that is not trusted, or one the server cannot answer for, ends here.
  const answer = await trustRefusal({ sdk: input.sdk, directory: input.directory })
  if ("refusal" in answer) {
    input.host.stderr.write(`${answer.refusal}\n`)
    return { exitCode: 1 }
  }
  await input.settle?.()
  return runInteractiveDeferredMode({ ...input, root: answer.root }, deps).then(() => ({ exitCode: 0 }))
}
