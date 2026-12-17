import { dlopen } from "bun:ffi"
import { systemFolder } from "../program-lookup.js"

const openKernel32 = () =>
  dlopen(systemFolder() + "\\kernel32.dll", {
    OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
    CloseHandle: { args: ["ptr"], returns: "i32" },
  })
const libraries: { kernel32?: ReturnType<typeof openKernel32> } = {}
const SYNCHRONIZE = 0x00100000

// A closer for a handle that holds the process ID; `undefined` when it cannot be opened. Node's file answers `null`.
export function openProcessHandle(pid: number): (() => void) | null | undefined {
  if (process.platform !== "win32") return
  try {
    const kernel32 = (libraries.kernel32 ??= openKernel32()).symbols
    const handle = kernel32.OpenProcess(SYNCHRONIZE, 0, pid)
    if (!handle) return
    const state = { open: true }
    return () => {
      if (!state.open) return
      state.open = false
      kernel32.CloseHandle(handle)
    }
  } catch {
    return undefined
  }
}
