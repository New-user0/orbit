import path from "node:path"
import { FSUtil } from "@orbit/util/fs-util"
import { Config } from "effect"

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
 * ORBIT_CONFIG names a file, and a relative name means one in the folder the person started `orb` in (`cwd`). It is made
 * absolute here, once, so every server this process starts reads the file the person meant, whichever folder that
 * server runs in. `orb serve` is the server itself (`serves`): a relative value it is handed was inherited from a
 * process that did not resolve it, so it is left as it is, and the server does not use it (class 3). No shell expanded
 * a `~` in it, so `~` is a folder name like any other.
 */
export function resolveConfigFile(env: NodeJS.ProcessEnv, cwd: string, serves: boolean) {
  const value = env.ORBIT_CONFIG
  if (!value || serves || FSUtil.fullyAbsolute(value)) return
  env.ORBIT_CONFIG = path.resolve(cwd, value)
}

export * as Env from "./env"
