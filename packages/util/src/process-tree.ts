import { execFile, execFileSync } from "node:child_process"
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
function command(pid: number) {
  return [
    path.join(ProgramLookup.systemFolder(), "taskkill.exe"),
    ["/T", "/F", "/PID", String(pid)],
    { windowsHide: true, env: ProgramLookup.environment(undefined) },
  ] as const
}

function taskkill(pid: number) {
  return new Promise<void>((resolve, reject) => {
    execFile(...command(pid), (error) => (error ? reject(error) : resolve()))
  })
}

export function taskkillSync(pid: number) {
  execFileSync(...command(pid))
}

export * as ProcessTree from "./process-tree.js"
