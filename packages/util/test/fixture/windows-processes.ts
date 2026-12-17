import { dlopen, type Pointer } from "bun:ffi"
import path from "node:path"
import { ProgramLookup } from "../../src/program-lookup.js"

export const WAIT_TIMEOUT = 258
const SYNCHRONIZE = 0x00100000

export function windowsProcesses() {
  const kernel32 = dlopen(path.join(ProgramLookup.systemFolder(), "kernel32.dll"), {
    OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
    WaitForSingleObject: { args: ["ptr", "u32"], returns: "u32" },
    CreateToolhelp32Snapshot: { args: ["u32", "u32"], returns: "ptr" },
    Process32FirstW: { args: ["ptr", "ptr"], returns: "i32" },
    Process32NextW: { args: ["ptr", "ptr"], returns: "i32" },
    CloseHandle: { args: ["ptr"], returns: "i32" },
  })
  const handles: (Pointer | bigint)[] = []
  const open = (pid: number) => {
    const handle = kernel32.symbols.OpenProcess(SYNCHRONIZE, 0, pid)
    if (!handle) throw new Error(`Could not open process ${pid}`)
    handles.push(handle)
    return handle
  }
  // A snapshot can still list a finished process while its handle is open.
  const runningChildren = (name: string) => {
    const snapshot = kernel32.symbols.CreateToolhelp32Snapshot(0x2, 0)
    try {
      // PROCESSENTRY32W on 64-bit Windows: dwSize at 0, PID at 8, parent PID at 32, szExeFile at 44.
      const entry = Buffer.alloc(568)
      entry.writeUInt32LE(entry.length)
      if (!kernel32.symbols.Process32FirstW(snapshot, entry)) throw new Error("Could not read process snapshot")
      let count = 0
      do {
        if (entry.readUInt32LE(32) !== process.pid) continue
        if (
          entry
            .toString("utf16le", 44, 44 + 520)
            .split("\0")[0]
            .toLowerCase() !== name
        )
          continue
        const handle = kernel32.symbols.OpenProcess(SYNCHRONIZE, 0, entry.readUInt32LE(8))
        if (!handle) continue
        if (kernel32.symbols.WaitForSingleObject(handle, 0) === WAIT_TIMEOUT) count++
        kernel32.symbols.CloseHandle(handle)
      } while (kernel32.symbols.Process32NextW(snapshot, entry))
      return count
    } finally {
      kernel32.symbols.CloseHandle(snapshot)
    }
  }
  return {
    open,
    wait: kernel32.symbols.WaitForSingleObject,
    runningChildren,
    [Symbol.dispose]() {
      handles.forEach((handle) => kernel32.symbols.CloseHandle(handle))
      kernel32.close()
    },
  }
}
