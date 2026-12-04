import { homedir } from "node:os"
import { join } from "node:path"

/**
 * The registration file the service writes when no file is named: `service.json` in Orbit's state folder, as the CLI's
 * `global.state` names it. An `XDG_STATE_HOME` that is unset, empty or not fully absolute is ignored there, as the XDG
 * Base Directory spec says, so it is ignored here too: the service runs in the home folder and a client wherever it
 * was started, and a relative value would name a different file in each (class 3).
 */
export function fallback() {
  const state = process.env["XDG_STATE_HOME"]
  return join(state && fullyAbsolute(state) ? state : join(homedir(), ".local", "state"), "orbit", "service.json")
}

// `fullyAbsolutePath` in @orbit/util/path, which the client may not import; packages/client/test/service-file.test.ts
// holds the two to the same answer.
function fullyAbsolute(input: string) {
  if (process.platform !== "win32") return input.startsWith("/")
  return /^[a-zA-Z]:[\\/]/.test(input) || /^[\\/]{2}(?![?.][\\/])[^\\/]+[\\/][^\\/]/.test(input)
}
