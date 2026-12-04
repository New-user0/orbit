import { describe, expect, test } from "bun:test"
import { DevicePath } from "@orbit/core/device-path"

const OLD = "10.0.19045"
const NEW = "10.0.26200"

// Every platform's table runs on any host, because `blocked` chooses its rules from the platform argument.
const cases: ReadonlyArray<readonly [NodeJS.Platform, string, boolean]> = [
  ["linux", "/dev/zero", true],
  ["linux", "/dev/random", true],
  ["linux", "/dev/urandom", true],
  ["linux", "/dev/full", true],
  ["linux", "/dev/stdin", true],
  ["linux", "/dev/stdout", true],
  ["linux", "/dev/stderr", true],
  ["linux", "/dev/tty", true],
  ["linux", "/dev/tty1", true],
  ["linux", "/dev/ttyS0", true],
  ["linux", "/dev/console", true],
  ["linux", "/dev/pts/0", true],
  ["linux", "/dev/fd/0", true],
  ["linux", "/proc/self/fd/0", true],
  ["linux", "/proc/123/fd/0", true],
  ["linux", "/proc/thread-self/fd/0", true],
  ["linux", "/proc/self/task/42/fd/0", true],
  ["linux", "/proc/123/task/42/fd/0", true],
  ["linux", "/proc/thread-self/task/42/fd/3", true],
  ["linux", "/dev/ptmx", true],
  ["darwin", "/dev/cu.usbmodem1", true],
  ["linux", "/proc/self/task/abc/fd/0", false],
  ["linux", "/proc/thread-self/status", false],
  ["linux", "/dev/./zero", true],
  ["linux", "/tmp/../dev/zero", true],
  ["darwin", "/dev/zero", true],
  ["darwin", "/dev/fd/3", true],
  ["darwin", "/dev/ttys001", true],
  ["linux", "/dev-notes/a.md", false],
  ["linux", "/dev/null.txt", false],
  ["linux", "/home/me/dev/zero", false],
  ["linux", "/proc/self/status", false],
  ["linux", "/proc/123/cmdline", false],
  ["linux", "/proc/abc/fd/0", false],
  ["linux", "/work/stdin", false],
  ["win32", "C:\\work\\NUL", true],
  ["win32", "C:\\work\\nul.txt", true],
  ["win32", "C:\\work\\con.txt", true],
  ["win32", "C:\\work\\CON", true],
  ["win32", "C:\\work\\Prn.log", true],
  ["win32", "C:\\work\\AUX.tar.gz", true],
  ["win32", "C:\\work\\COM1", true],
  ["win32", "C:\\work\\com9.txt", true],
  ["win32", "C:\\work\\LPT1", true],
  ["win32", "C:\\work\\COM\u00b9", true],
  ["win32", "C:\\work\\LPT\u00b3.txt", true],
  ["win32", "C:\\work\\com\u00b2", true],
  ["win32", "C:\\work\\lpt9.md", true],
  ["win32", "C:\\work\\CONIN$", true],
  ["win32", "C:\\work\\CONOUT$", true],
  ["win32", "C:\\work\\NUL.", true],
  ["win32", "C:\\work\\nul .txt", true],
  ["win32", "C:/work/nul", true],
  ["win32", "\\\\.\\PhysicalDrive0", true],
  ["win32", "\\\\.\\COM1", true],
  ["win32", "\\\\?\\GLOBALROOT\\Device\\x", true],
  ["win32", "//./PhysicalDrive0", true],
  ["win32", "C:\\work\\console.log", false],
  ["win32", "C:\\work\\con-notes.md", false],
  ["win32", "C:\\work\\nullable.ts", false],
  ["win32", "C:\\work\\COM10", false],
  ["win32", "C:\\work\\COM0", false],
  ["win32", "C:\\work\\aux-file\\readme.md", false],
  ["win32", "C:\\work\\a.nul", false],
  ["win32", "C:\\dev\\zero", false],
  // The Windows names are plain files elsewhere.
  ["linux", "/work/nul", false],
  ["linux", "/work/CON.txt", false],
  ["darwin", "/work/COM1", false],
  // The Unix devices are not Windows paths.
  ["win32", "/dev/zero", false],
  // FU-M3-078: the kernel log and the tracing pipes block a read until the kernel writes, though `stat` calls them
  // regular files, so only the list refuses them.
  ["linux", "/proc/kmsg", true],
  ["linux", "/proc/./kmsg", true],
  ["linux", "/tmp/../proc/kmsg", true],
  ["linux", "/sys/kernel/tracing/trace_pipe", true],
  ["linux", "/sys/kernel/debug/tracing/trace_pipe", true],
  ["linux", "/sys/kernel/tracing/trace_pipe_raw", true],
  ["linux", "/sys/kernel/debug/tracing/trace_pipe_raw", true],
  ["linux", "/sys/kernel/tracing/per_cpu/cpu0/trace_pipe", true],
  ["linux", "/sys/kernel/tracing/per_cpu/cpu0/trace_pipe_raw", true],
  ["linux", "/sys/kernel/debug/tracing/per_cpu/cpu12/trace_pipe_raw", true],
  // A tracing instance has its own pipes, whole and per CPU, under either mount.
  ["linux", "/sys/kernel/tracing/instances/foo/trace_pipe", true],
  ["linux", "/sys/kernel/debug/tracing/instances/foo/trace_pipe", true],
  ["linux", "/sys/kernel/tracing/instances/foo/per_cpu/cpu0/trace_pipe_raw", true],
  ["linux", "/sys/kernel/debug/tracing/instances/foo/per_cpu/cpu0/trace_pipe_raw", true],
  ["darwin", "/proc/kmsg", true],
  // A plain tracing file ends, and names that only look like the devices are files.
  ["linux", "/sys/kernel/tracing/trace", false],
  ["linux", "/sys/kernel/tracing/per_cpu/cpu0/trace", false],
  ["linux", "/sys/kernel/tracing/instances/foo/trace", false],
  ["linux", "/sys/kernel/debug/tracing/instances/foo/per_cpu/cpu0/trace", false],
  ["linux", "/sys/kernel/tracing/instances/trace_pipe", false],
  ["linux", "/sys/kernel/tracing/instances/foo/bar/trace_pipe", false],
  ["linux", "/sys/kernel/tracing/per_cpu/cpux/trace_pipe", false],
  ["linux", "/sys/kernel/tracing/per_cpu/cpu/trace_pipe", false],
  ["linux", "/sys/kernel/tracing/trace_pipe.bak", false],
  ["linux", "/home/me/sys/kernel/tracing/trace_pipe", false],
  ["linux", "/proc/kmsg.bak", false],
  ["linux", "/proc/kmsg/x", false],
  ["linux", "/home/me/proc/kmsg", false],
  // Not devices on Windows.
  ["win32", "/proc/kmsg", false],
  ["win32", "/sys/kernel/tracing/trace_pipe", false],
  ["win32", "/sys/kernel/debug/tracing/per_cpu/cpu0/trace_pipe_raw", false],
  ["win32", "/sys/kernel/tracing/instances/foo/trace_pipe", false],
]

describe("DevicePath.blocked", () => {
  for (const [platform, file, expected] of cases)
    test(`${platform} ${file} is ${expected ? "blocked" : "allowed"}`, () => {
      expect(DevicePath.blocked(file, platform, OLD)).toBe(expected)
    })

  // FU-M3-077: from Windows 11 (build 22000) a reserved name with an extension is an ordinary file, and only the bare
  // name, once trailing dots and spaces are dropped, is a device. The namespace forms are devices on every build.
  const builds: ReadonlyArray<readonly [string, string, boolean, boolean]> = [
    // path, name, blocked on 10.0.19045, blocked on 10.0.26200
    ["C:\\work\\con.txt", "an extension", true, false],
    ["C:\\work\\nul .txt", "a space before the extension", true, false],
    ["C:\\work\\AUX.tar.gz", "two extensions", true, false],
    ["C:\\work\\com1.log", "a port with an extension", true, false],
    ["C:\\work\\CON", "the bare name", true, true],
    ["C:\\work\\con.", "a trailing dot", true, true],
    ["C:\\work\\con ", "a trailing space", true, true],
    ["C:\\work\\NUL..", "trailing dots", true, true],
    ["C:\\work\\COM\u00b9", "a superscript port", true, true],
    ["C:\\work\\CONIN$", "the console input", true, true],
    ["\\\\.\\COM1", "the device namespace", true, true],
    ["\\\\?\\GLOBALROOT\\Device\\x", "the root namespace", true, true],
    ["C:\\work\\console.log", "a name that only starts like one", false, false],
  ]
  for (const [file, name, old, current] of builds) {
    test(`win32 ${name} (${file}): blocked ${old} on 10.0.19045, ${current} on 10.0.26200`, () => {
      expect(DevicePath.blocked(file, "win32", OLD)).toBe(old)
      expect(DevicePath.blocked(file, "win32", NEW)).toBe(current)
    })
  }

  test("a release that cannot be read keeps the older rule", () => {
    expect(DevicePath.blocked("C:\\work\\con.txt", "win32", "unknown")).toBe(true)
  })

  test("defaults to the host platform", () => {
    expect(DevicePath.blocked(process.platform === "win32" ? "C:\\work\\NUL" : "/dev/zero")).toBe(true)
  })
})
