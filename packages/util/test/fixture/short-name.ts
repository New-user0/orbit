import { dlopen, FFIType } from "bun:ffi"

/**
 * The 8.3 short form of an existing file or folder, each part short where the volume gave it a short name and long
 * where it did not, or undefined off Windows and for a path that does not exist. Like `dir /x`, it reads a link's own
 * entry and does not follow it. kernel32 answers in this process, so no cmd.exe or PowerShell is started for the lookup.
 * util's tests keep their own copy so they never reach into core's test tree (util sits below core).
 */
export function shortPath(target: string) {
  if (process.platform !== "win32") return undefined
  const kernel32 = dlopen("kernel32.dll", {
    GetShortPathNameW: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
  })
  const buffer = Buffer.alloc(32_768 * 2)
  const length = kernel32.symbols.GetShortPathNameW(Buffer.from(`${target}\0`, "utf16le"), buffer, 32_768)
  kernel32.close()
  return length === 0 ? undefined : buffer.toString("utf16le", 0, length * 2)
}
