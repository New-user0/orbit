import { execFile, execFileSync, type ChildProcess } from "node:child_process"
import path from "node:path"
import { openProcessHandle } from "#process-handle"
import { ProgramLookup } from "./program-lookup.js"

type Child = {
  readonly pid?: number | undefined
  readonly exitCode: number | null
  readonly signalCode?: string | null
  kill(): unknown
}

type Result = { status: "exited" | "killed" | "stopped" } | { status: "failed"; error: unknown }

export type Launch = (pid: number) => Promise<unknown> | unknown

export const EXIT_TIMEOUT_MS = 5_000

export async function stopWindows(child: Child, launch: Launch = taskkill): Promise<Result> {
  if (child.exitCode !== null || child.signalCode != null || child.pid === undefined) return { status: "exited" }

  // The runtime closes its handle soon after it sees the exit. Open ours while its handle is still open so Windows
  // cannot give the PID to another process until taskkill has ended, even if taskkill takes minutes to start. Under
  // Node and workerd (no FFI, `null`) taskkill runs at once without that hold; under Bun a handle that cannot be opened
  // (`undefined`) leaves only the runtime's own handle, which ends the child alone.
  const close = openProcessHandle(child.pid)
  try {
    if (close === undefined) {
      child.kill()
      return { status: "killed" }
    }
    await launch(child.pid)
    return { status: "stopped" }
  } catch (error) {
    return { status: "failed", error }
  } finally {
    close?.()
  }
}

// By full path: run by name, taskkill would be looked for in the working folder before the system folder.
function command(pids: readonly number[]) {
  const args = ["/T", "/F", ...pids.flatMap((pid) => ["/PID", String(pid)])]
  return [path.join(ProgramLookup.systemFolder(), "taskkill.exe"), args] as const
}

function options() {
  return { windowsHide: true, env: ProgramLookup.environment(undefined) }
}

const pending = new Map<number, ChildProcess>()

export function pendingTaskkill(pid: number): Pick<ChildProcess, "pid" | "killed"> | undefined {
  return pending.get(pid)
}

function taskkill(pid: number) {
  return new Promise<void>((resolve, reject) => {
    const child = execFile(...command([pid]), options(), (error) => {
      if (pending.get(pid) === child) pending.delete(pid)
      if (error) return reject(error)
      resolve()
    })
    pending.set(pid, child)
  })
}

// An exited command can still have a pending taskkill, but its PID is no longer safe to target.
export function finishSync(pids: readonly number[], exited: readonly number[] = []) {
  pids.concat(exited).forEach((pid) => pending.get(pid)?.kill())
  if (pids.length) runSync(...command(pids))
}

export function runSync(file: string, args: readonly string[], timeout = EXIT_TIMEOUT_MS) {
  execFileSync(file, args, { ...options(), stdio: "ignore", timeout })
}

export * as ProcessTree from "./process-tree.js"
