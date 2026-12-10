import path from "path"
import { runProgram } from "./run-program"
import { CORE_STALL_LIMIT } from "./runner-stall"

// net.exe by its full path: Windows looks a bare name up in the working folder first (class 10).
const net = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "net.exe")

/**
 * A drive letter mapped to `share` (Windows), as a person maps a network drive: the native real path of a file on it is
 * the share. A letter that is taken is passed over, so two runs on one machine take different ones. `undefined` when no
 * letter could be mapped. The caller unmaps it.
 */
export async function mapDrive(share: string) {
  for (const letter of "ZYXWVUTSRQPONMLKJIH") {
    const drive = `${letter}:`
    const mapped = await runProgram([net, "use", drive, share, "/persistent:no"], { deadline: CORE_STALL_LIMIT - 10_000 })
    if (mapped.success)
      return { drive, unmap: () => runProgram([net, "use", drive, "/delete", "/y"], { deadline: CORE_STALL_LIMIT - 10_000 }) }
  }
  return undefined
}

/**
 * Whether a drive can be mapped to `share` here: decided once at load by mapping one and unmapping it, so a row that
 * cannot run reports a skip and not a pass, and a row that runs fails when its own mapping fails.
 */
export async function canMapDrive(share: string) {
  const mapped = await mapDrive(share)
  await mapped?.unmap()
  return mapped !== undefined
}
