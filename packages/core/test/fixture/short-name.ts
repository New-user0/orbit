import { dlopen, FFIType } from "bun:ffi"
import path from "path"

/**
 * The 8.3 short form of an existing file or folder, each part short where the volume gave it a short name and long
 * where it did not, or undefined off Windows and for a path that does not exist. Like `dir /x`, it reads a link's own
 * entry and does not follow it. kernel32 answers in this process: a cmd.exe or PowerShell started for the lookup is
 * read from a Windows runner's C: disk, which stops answering for minutes at a time (docs/known-failures.md,
 * server-load-timeouts).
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

/**
 * The 8.3 short name that Windows gave `name` in `directory`, or undefined where there is none: off Windows, on a volume
 * that does not make short names, or for a name that is already short.
 */
export function shortName(directory: string, name: string) {
  const short = shortPath(path.join(directory, name))
  const last = short === undefined ? undefined : path.win32.basename(short)
  return last !== undefined && /~\d/.test(last) ? last : undefined
}
