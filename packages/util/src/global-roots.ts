import os from "os"
import path from "path"
import { xdgBase } from "./path.js"

const home = os.homedir()
const base = (value: string | undefined, ...fallback: string[]) =>
  xdgBase(value) ?? (home ? path.join(home, ...fallback) : undefined)
const data = base(process.env.XDG_DATA_HOME, ".local", "share")
const cache = base(process.env.XDG_CACHE_HOME, ".cache")
const config = base(process.env.XDG_CONFIG_HOME, ".config")
const state = base(process.env.XDG_STATE_HOME, ".local", "state")

/**
 * The XDG base directories that root orbit's global paths. Every user shares the temporary folder on Linux and macOS, so
 * orbit's folder there carries the user's ID (`<app>-<uid>`); on Windows the temporary folder is the user's own.
 */
export function roots(app: string) {
  return {
    data: path.join(data!, app),
    cache: path.join(cache!, app),
    config: path.join(config!, app),
    state: path.join(state!, app),
    tmp: path.join(os.tmpdir(), process.platform === "win32" ? app : `${app}-${process.getuid!()}`),
  }
}
