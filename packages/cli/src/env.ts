import path from "node:path"
import { Config } from "effect"
import { FSUtil } from "@orbit/util/fs-util"

// Every environment variable the CLI reads, in one place. Consumers yield
// these instead of touching process.env so the full surface stays visible,
// typed, and redacted where secret.

// The orbit server password: sent by clients connecting to an explicit
// --server, and adopted by a manually run or standalone server. The legacy
// name is still honored.
export const password = Config.redacted("ORBIT_PASSWORD").pipe(
  Config.orElse(() => Config.redacted("ORBIT_SERVER_PASSWORD")),
  Config.withDefault(undefined),
)

// Server credentials, and the run's config overlay, which can hold MCP server settings and headers that tools in a
// session's shell have no business reading.
const withheld = new Set([
  "ORBIT_PASSWORD",
  "ORBIT_SERVER_PASSWORD",
  "ORBIT_CONFIG_CONTENT",
  "ORBIT_CONFIG_CONTENT_FILE",
])

export function session() {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        // ORBIT_EDITOR_* tells a terminal UI which editor window it runs in: it stays with the terminal.
        entry[1] !== undefined && !withheld.has(entry[0]) && !entry[0].startsWith("ORBIT_EDITOR_"),
    ),
  )
}

/**
 * Every variable that names a file, a folder or a program, with what a relative name in it means (class 3, class 10).
 * `locate` applies it as the first thing a command does (`Runtime.run`), before it connects (`Network.install` follows
 * it), so what the command reads, and what every process it starts inherits, is an absolute name or none. The CLI's own
 * `Global`, built before any command, keeps the spelling it was given: FU-M6-007. No shell expanded a `~` in them, so
 * `~` is a folder name like any other. The upgrade note, the trust doc and the register row name each of these
 * (packages/cli/test/env.test.ts).
 * - `file`, and `files` (a list separated like PATH, each entry on its own): a relative name means one in the folder the
 *   person started `orb` in, and is made absolute against it. `orb serve` is the server itself: a relative name it is
 *   handed was inherited from a process that did not resolve it, so it is not used.
 * - `program`: a program is started from the folder of whatever starts it, which for a shell is a session's, so a
 *   relative name would be looked up there, as a relative PATH entry would be (`which` skips those). It is never used.
 */
export const located = {
  ORBIT_CONFIG: "file",
  ORBIT_CONFIG_DIR: "file",
  ORBIT_MODELS_PATH: "file",
  ORBIT_CA_CERTS: "files",
  ORBIT_CLIENT_CERT: "file",
  ORBIT_CLIENT_KEY: "file",
  TACHYON_CERT_PATH: "file",
  ORBIT_ZED_DB: "file",
  ORBIT_PTY_RUNTIME_DIR: "file",
  ORBIT_GIT_BASH_PATH: "program",
  ORBIT_PTY_BIN: "program",
} as const

/**
 * Applies `located` to `env` for a process started in `cwd`; `serves` is true for `orb serve`. A name that is not used
 * is taken out of the environment, and each variable it was taken from is returned with it, for the caller to log once
 * its logger runs (class 7).
 */
export function locate(env: NodeJS.ProcessEnv, cwd: string, serves: boolean) {
  return Object.entries(located).flatMap(([name, kind]) => {
    const value = env[name]
    if (!value) return []
    const entries = kind === "files" ? value.split(path.delimiter).flatMap((entry) => entry.trim() || []) : [value]
    const refused = entries.filter((entry) => !FSUtil.fullyAbsolute(entry) && (serves || kind === "program"))
    const kept = entries
      .filter((entry) => !refused.includes(entry))
      .map((entry) => (FSUtil.fullyAbsolute(entry) ? entry : path.resolve(cwd, entry)))
    if (kept.length === 0) delete env[name]
    else env[name] = kept.join(path.delimiter)
    return refused.length === 0 ? [] : [{ name, value: refused.join(path.delimiter) }]
  })
}

export * as Env from "./env"
