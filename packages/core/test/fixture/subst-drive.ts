import path from "path"
import { Effect } from "effect"
import { runProgram } from "./run-program"
import { CORE_STALL_LIMIT } from "./runner-stall"

// subst.exe by its full path: Windows looks a bare name up in the working folder first (class 10).
const subst = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "subst.exe")

/**
 * A drive letter made from `folder` with `subst` (Windows), as `Q:`, removed when the scope closes. A letter is taken by
 * making the drive, never by looking first: test files run in parallel workers, so a letter that looked free can be
 * taken by another file before its `subst`, and a drive made from a folder that is gone looks free and is not. A letter
 * whose `subst` fails is passed over. Dies when no letter could be made.
 */
export const substDrive = (folder: string) =>
  Effect.acquireRelease(
    Effect.promise(() => take(folder)).pipe(
      Effect.flatMap((drive) =>
        drive === undefined ? Effect.die(new Error("no free drive letter for subst")) : Effect.succeed(drive),
      ),
    ),
    (drive) => Effect.promise(() => runProgram([subst, drive, "/D"], { deadline: CORE_STALL_LIMIT - 10_000 })),
  )

async function take(folder: string) {
  for (const letter of "QRSTUVWXYZ") {
    const made = await runProgram([subst, `${letter}:`, folder], { deadline: CORE_STALL_LIMIT - 10_000 })
    if (made.success) return `${letter}:`
  }
  return undefined
}
