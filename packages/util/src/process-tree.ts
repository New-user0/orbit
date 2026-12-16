import { execFile } from "node:child_process"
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

export async function stopWindows(child: Child, launch: (pid: number) => Promise<unknown> = taskkill): Promise<Result> {
  if (child.exitCode !== null || child.signalCode != null || child.pid === undefined) return { status: "exited" }

  // The runtime closes its handle soon after it sees the exit. Open ours while its handle is still open so Windows
  // cannot give the PID to another process until taskkill has ended, even if taskkill takes minutes to start.
  const close = openProcessHandle(child.pid)
  try {
    if (!close) {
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
function taskkill(pid: number) {
  return new Promise<void>((resolve, reject) => {
    execFile(
      path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
      ["/T", "/F", "/PID", String(pid)],
      { windowsHide: true, env: ProgramLookup.environment(undefined) },
      (error) => (error ? reject(error) : resolve()),
    )
  })
}

export * as ProcessTree from "./process-tree.js"
