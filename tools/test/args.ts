import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// Arguments for `bun test` in one package: parallel worker processes and the package's committed timings file, so the
// slowest files start first and `--shard` splits the files by time. ORBIT_TEST_WORKERS=1 gives the serial run used for
// debugging.
//
// Windows and Linux runners take very different times for the same file, so each keeps its own timings:
// `test/timings.windows.json` on Windows and `test/timings.json` elsewhere. `--update-timings` writes the platform's
// file, and Windows falls back to `test/timings.json` until it has one.
//
// Every run preloads tools/test/heartbeat.ts (`HEARTBEAT`), which tells the runner's watchdog which file each worker is
// in, so a file that hangs is stopped at its deadline in a serial run as in a parallel one.
//
// A package whose files are small and many passes `--serial`: every file a parallel worker runs starts a fresh module
// registry, which costs about a second on Windows, so its parallel run is slower than its serial one. It runs in one
// process unless ORBIT_TEST_WORKERS asks for workers. The flag is read here and never reaches `bun test`. A run in one
// process also gives each file a fresh registry (`--isolate`): the heartbeat is preloaded once for each registry, so
// without it the heartbeat would write one line for the whole run and the watchdog could stop no file in it. The
// registries cost the serial packages' runs more time (docs/known-failures.md, stall-228s), and the watchdog bounds a
// hung file to its deadline in them.
export const HEARTBEAT = path.join(import.meta.dir, "heartbeat.ts")

export function testArgs(extra: string[], cwd = process.cwd(), platform = process.platform) {
  const serial = extra.includes("--serial")
  const rest = extra.filter((arg) => arg !== "--serial")
  const workers = workerCount(serial)
  const update = rest.includes("--update-timings")
  const timings = timingsFile(cwd, platform, update)
  if (workers === 1)
    return ["test", "--isolate", `--preload=${HEARTBEAT}`, ...rest.filter((arg) => arg !== "--update-timings")]
  return [
    "test",
    `--parallel=${workers}`,
    `--preload=${HEARTBEAT}`,
    ...(update || fs.existsSync(timings) ? [`--timings=${timings}`] : []),
    ...rest,
  ]
}

// The timings file of the platform: Windows's own once it has one (or once a run is to write it), else the Linux one.
// The watchdog reads it for every run, one process or several, so a file has the same deadline in both.
export function timingsFile(cwd: string, platform: string = process.platform, update = false) {
  const windows = path.join(cwd, "test", "timings.windows.json")
  return platform === "win32" && (update || fs.existsSync(windows)) ? windows : path.join(cwd, "test", "timings.json")
}

function workerCount(serial: boolean) {
  const requested = Number(process.env.ORBIT_TEST_WORKERS)
  if (Number.isInteger(requested) && requested >= 1) return requested
  if (serial) return 1
  return Math.max(2, Math.floor(os.availableParallelism() / 2))
}
