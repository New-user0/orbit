import {
  isConflictError,
  isPermissionModeForbiddenError,
  isPermissionModeUnavailableError,
  type OrbitClient,
  type PermissionModeState,
} from "@orbit/client/promise"
import { progress } from "@orbit/flow/plain"
import type { Permission } from "@orbit/schema/permission"
import { EOL } from "node:os"
import type { Requested } from "./permission-flags"
import { errorMessage } from "./util/error"

/** What `--auto` prints once per launch until it selects auto mode. */
export const AUTO_NOTICE =
  "--auto skips every permission prompt for now, the same as --dangerously-skip-permissions. A later release makes it select auto mode, which asks a classifier first."

/**
 * What a launch prints when the server refuses its bypass candidate because policy turns bypass off: the launch goes on
 * in the next candidate, or, with none left, in the mode the session would have had without the flag.
 */
export function managedNotice(next: Permission.Mode | undefined) {
  return `This server does not allow skipping permission prompts here: its settings or its organization's policy turn it off. So the bypass permission mode this launch asked for is ignored and this run ${next === undefined ? "keeps asking" : `starts in the ${next} permission mode`}.`
}

/**
 * Tries each candidate in order with `attempt` and answers with the first one the server accepts. Only a policy refusal
 * of bypass moves on to the next candidate, after `notice`; when none is left, `attempt` runs once without a mode. Every
 * other failure is thrown as it came, so a refusal carries the server's own reason and a launch never runs in a mode
 * wider than it asked for.
 */
export async function firstAccepted<A>(
  candidates: ReadonlyArray<Permission.Mode>,
  attempt: (mode: Permission.Mode | undefined) => Promise<A>,
  notice: (text: string) => void,
): Promise<A> {
  const [mode, ...rest] = candidates
  if (mode === undefined) return attempt(undefined)
  const outcome = await attempt(mode).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  )
  if ("value" in outcome) return outcome.value
  if (mode !== "bypass" || !isPermissionModeForbiddenError(outcome.error) || outcome.error.reason !== "managed")
    throw outcome.error
  notice(managedNotice(rest[0]))
  return firstAccepted(rest, attempt, notice)
}

/**
 * Applies a launch's request to a session that exists through `select`, which sends one selection for the session (with
 * `scope: "run"` for a run that puts the mode back when it ends). Answers with the mode it selected, or undefined when it
 * selected none. A request that only makes bypass available selects the mode the session is in. A refusal is thrown with
 * the server's reason; any other failure, such as an older server without the mode routes, means the mode cannot be
 * confirmed, and the launch stops.
 */
export async function selectLaunchMode(input: {
  readonly requested: Requested
  readonly current: () => Promise<PermissionModeState>
  readonly select: (body: { readonly mode: Permission.Mode; readonly allow_bypass?: true }) => Promise<unknown>
  readonly notice: (text: string) => void
}) {
  const select = async () => {
    // The root guard comes before anything is selected (`refuseAsRoot`).
    if (input.requested.allowBypass) refuseAsRoot(input.requested, await input.current())
    return firstAccepted(
      input.requested.candidates,
      async (mode) => {
        const target = mode ?? (input.requested.allowBypass ? (await input.current()).mode : undefined)
        if (target === undefined) return undefined
        await input.select({ mode: target, ...(input.requested.allowBypass ? { allow_bypass: true as const } : {}) })
        return target
      },
      input.notice,
    )
  }
  return select().catch((error: unknown) => {
    throw confirmable(error)
  })
}

/**
 * The root guard of a launch that makes bypass available: when the server refuses bypass because it runs as root outside
 * a sandbox, the launch stops with the server's reason (which names `ORBIT_SANDBOXED=1`), as a refused bypass candidate
 * stops it, even when it asked only for `--allow-dangerously-skip-permissions` and the server would otherwise go on
 * without bypass. `state` is the session's permission state, which lists that refusal first among bypass's reasons.
 */
export function refuseAsRoot(requested: Requested, state: PermissionModeState) {
  const refusal = requested.allowBypass
    ? state.unavailable.find((entry) => entry.mode === "bypass" && entry.reason === "environment")
    : undefined
  if (refusal === undefined) return
  throw Object.assign(new Error(refusal.message), {
    _tag: "PermissionModeUnavailableError" as const,
    mode: refusal.mode,
    reason: refusal.reason,
  })
}

/** Reads the session's permission state, failing with the line a launch stops with when it cannot. */
export const readMode = (client: OrbitClient, sessionID: string) =>
  client.session.permissionMode.get({ sessionID }).catch((error: unknown) => {
    throw confirmable(error)
  })

/** One selection a headless run sent: the mode it named, the state the session had before the run, and its answer. */
export type Selection = {
  readonly mode: Permission.Mode
  readonly before: PermissionModeState
  readonly answer: Promise<unknown>
}

/**
 * After a run on a session that exists: puts back the mode and bypass availability the session had before the run, unless
 * it already has them (the server undid the run's selection first). `selections` holds every selection the run sent, and
 * no more can come. A selection still on its way may yet be applied, so the restore waits for every answer first. Only a
 * refusal the server declared selected nothing; any other failure, a cut-off answer among them, may have been applied, so
 * the session is read and compared. The restore names the last mode that may have been applied, so a selection another
 * client made during the run is left alone, with one line that says so. The wait, the read and the selection together
 * get `limit` milliseconds, since a signal waits for this before the command ends: a server that stops answering costs one
 * line, and the server's own undo of the run's selection is left to put the session back.
 */
export async function restoreMode(input: {
  readonly client: OrbitClient
  readonly sessionID: string
  readonly selections: ReadonlyArray<Selection>
  readonly limit: number
}) {
  // One signal for the wait and both requests, which ends the wait for an answer and for its body.
  const signal = AbortSignal.timeout(input.limit)
  const report = (failed: unknown) =>
    process.stderr.write(
      (signal.aborted
        ? "The server did not answer in time, so the run could not put back the permission mode this session had before it; the server undoes the run's selection itself when the session's work ends."
        : isConflictError(failed)
          ? "Another client changed the permission mode of this session during the run, so the run left it as that client set it."
          : `Could not put back the permission mode this session had before the run: ${progress(errorMessage(failed))}`) +
        EOL,
    )
  const applied = await Promise.race([
    Promise.all(
      input.selections.map((selection) =>
        selection.answer.then(
          () => true,
          (error) => !declared(error),
        ),
      ),
    ),
    new Promise<undefined>((resolve) => signal.addEventListener("abort", () => resolve(undefined), { once: true })),
  ])
  if (applied === undefined) return void report(signal.reason)
  const selected = input.selections.findLast((_, index) => applied[index])
  if (selected === undefined) return
  const now = await input.client.session.permissionMode
    .get({ sessionID: input.sessionID }, { signal })
    .catch(() => undefined)
  if (now?.mode === selected.before.mode && now.allow_bypass === selected.before.allow_bypass) return
  const failed = await input.client.session.permissionMode
    .set(
      {
        sessionID: input.sessionID,
        mode: selected.before.mode,
        allow_bypass: selected.before.allow_bypass,
        expected: selected.mode,
      },
      { signal },
    )
    .then(
      () => undefined,
      (error: unknown) => error,
    )
  if (failed !== undefined) report(failed)
}

// An error body the server declared, such as a refusal, carries its `_tag`: the server answered, and changed nothing. A
// failed request or a cut-off answer does not, and may have been applied.
function declared(error: unknown) {
  return typeof error === "object" && error !== null && "_tag" in error
}

// A refusal keeps the server's reason. Anything else (a route an older server does not have, a failed request) is a mode
// the launch cannot confirm.
function confirmable(error: unknown) {
  if (isPermissionModeForbiddenError(error) || isPermissionModeUnavailableError(error)) return error
  return new Error(`Cannot confirm the permission mode this launch asks for: ${errorMessage(error)}`)
}
