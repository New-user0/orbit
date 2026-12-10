import type { OrbitClient } from "@orbit/client/promise"
import { jsonLine, plain } from "@orbit/flow/plain"
import { Effect } from "effect"
import { errorMessage } from "./error"

/**
 * What every door that can select the mode that skips permission prompts says when the server reports it off. The server
 * answers only yes or no, and its no covers the root guard and a `permission.mode` statement of any scope as well as the
 * managed keys, so the notice names each cause and the root guard's remedy rather than blaming one of them.
 */
export const BYPASS_REFUSED_NOTICE =
  "This server does not allow skipping permission prompts here: its settings or its organization's policy turn it off, or it runs as root without ORBIT_SANDBOXED=1. So --auto, --yolo and --dangerously-skip-permissions are ignored and this run keeps asking. Where nothing can answer, a question is declined."

/**
 * Whether a command that may have asked to skip permission prompts keeps the mode, and the one-line notice to print
 * when it does not. The server decides whether the mode can be used, so this asks the server that will run the work.
 * Nothing is asked when the command did not request the mode. When the server turns it off, or cannot say (an error, an
 * older server without the answer), the mode is dropped and the command goes on with its prompts: that is
 * never wider than the request, since every rule still applies and a question nobody can answer is declined.
 */
export const bypassDecision = Effect.fn("cli.managedBypass")(function* (
  client: OrbitClient,
  directory: string,
  requested: boolean,
) {
  if (!requested) return { auto: false, notice: undefined }
  const effective = yield* Effect.tryPromise({
    try: () => client.config.effective({ location: { directory } }),
    catch: errorMessage,
  }).pipe(Effect.catch((reason) => Effect.succeed(reason)))
  if (typeof effective === "string")
    return {
      auto: false,
      notice: `Cannot confirm that this server allows skipping permission prompts (${plain(effective)}), so the request is ignored and this run keeps asking.`,
    }
  // A server older than this answer has no `permissions`: read that as unknown, not as allowed.
  const bypass = effective.permissions?.bypass
  if (bypass === true) return { auto: true, notice: undefined }
  return {
    auto: false,
    notice:
      bypass === false
        ? BYPASS_REFUSED_NOTICE
        : "Cannot confirm that this server allows skipping permission prompts (the server does not report it), so the request is ignored and this run keeps asking.",
  }
})

/**
 * Prints a notice about the permission mode of a launch once. A run that prints event lines (`--format json` or
 * `stream-json`) gets a `warning` line on stdout, in the same stream as its other lines, written as `jsonLine` writes one.
 * Every other door writes one line to stderr through `plain`, and so does a run with the result envelope, so the lines
 * that a script reads from stdout keep their fixed shapes. A notice can carry the server's text, so nothing in it may
 * split the line or act on the terminal (class 9).
 */
export function printModeNotice(notice: string | undefined, format?: string, envelope = false) {
  if (notice === undefined) return
  if ((format === "json" || format === "stream-json") && !envelope) {
    process.stdout.write(jsonLine({ type: "warning", timestamp: Date.now(), message: notice }) + "\n")
    return
  }
  process.stderr.write(`${plain(notice)}\n`)
}
