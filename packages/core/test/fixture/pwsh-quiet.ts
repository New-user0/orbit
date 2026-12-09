import fs from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"

const NAMES = ["POWERSHELL_TELEMETRY_OPTOUT", "POWERSHELL_UPDATECHECK"]

/**
 * Runs `effect` with PowerShell 7's usage-data and update-check variables taken out of this process's environment, then
 * puts back what was there. The machine that runs the tests may set them itself (the Linux test image does), which would
 * hide whether Orbit sets them.
 */
export const withoutPwshSettings = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const before = Object.fromEntries(
        Object.keys(process.env)
          .filter((name) => NAMES.includes(name.toUpperCase()))
          .map((name) => [name, process.env[name]]),
      )
      for (const name of Object.keys(before)) delete process.env[name]
      return before
    }),
    () => effect,
    (before) =>
      Effect.sync(() => {
        Object.assign(process.env, before)
      }),
  )

/**
 * A program named `pwsh` in `directory` that prints `probe:<POWERSHELL_TELEMETRY_OPTOUT>:<POWERSHELL_UPDATECHECK>` and
 * ignores its arguments, for a door that starts the shell it is given. POSIX only.
 */
export async function fakePwsh(directory: string) {
  const file = path.join(directory, "pwsh")
  await fs.writeFile(file, '#!/bin/sh\necho "probe:$POWERSHELL_TELEMETRY_OPTOUT:$POWERSHELL_UPDATECHECK"\n', { mode: 0o755 })
  return file
}
