import path from "node:path"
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
 * ORBIT_CONFIG and ORBIT_MODELS_PATH name a file and ORBIT_CONFIG_DIR a folder, and a relative name means one in the
 * folder the person started `orb` in (`cwd`). Each is made absolute here, once, so what a command reads after it moves to
 * another folder, and what every server it starts inherits, names what the person meant (class 3). `orb serve` is the server
 * itself (`serves`): a relative value it is handed was inherited from a process that did not resolve it, so it is left
 * as it is, and the server does not use a relative ORBIT_CONFIG. No shell expanded a `~` in them, so `~` is a folder
 * name like any other.
 */
export function resolveConfigFile(env: NodeJS.ProcessEnv, cwd: string, serves: boolean) {
  if (serves) return
  located.forEach((name) => {
    const value = env[name]
    if (value) env[name] = path.resolve(cwd, value)
  })
}

const located = ["ORBIT_CONFIG", "ORBIT_CONFIG_DIR", "ORBIT_MODELS_PATH"]

export * as Env from "./env"
