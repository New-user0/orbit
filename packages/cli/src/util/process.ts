import path from "node:path"
import { ORBIT_SOURCE } from "../version"

const entrypoint = process.argv[1] ? path.resolve(process.argv[1]) : undefined

export function selfCommand() {
  const runtime = path.basename(process.execPath, path.extname(process.execPath)).toLowerCase()
  if (runtime !== "bun" && runtime !== "node" && runtime !== "nodejs") return [process.execPath]
  if (!entrypoint) throw new Error("Failed to resolve CLI entrypoint")
  if (runtime === "node" || runtime === "nodejs") return [process.execPath, ...nodeFlags(), entrypoint]
  // A source run works in the folder it was started in (or the one the dev scripts name), and its server and background
  // service start there, before that folder is trusted. Bun reads, from the folder a process starts in, its bunfig.toml
  // and the .env files (.env, .env.local and .env.<NODE_ENV>, each also .local), and resolves a preload's name from there,
  // downloading the package when that folder has no node_modules. So the repository's own config, which has no preload,
  // replaces the folder's, no .env file is read (the child inherits this process's environment, which Bun loaded from
  // the folder the run was started in), and the JSX preload the source needs is named by its path in this checkout.
  if (ORBIT_SOURCE)
    return [
      process.execPath,
      `--config=${path.join(import.meta.dir, "..", "..", "..", "..", "bunfig.toml")}`,
      "--no-env-file",
      `--preload=${Bun.resolveSync("@opentui/solid/preload", import.meta.dir)}`,
      entrypoint,
    ]
  return [process.execPath, entrypoint]
}

function nodeFlags() {
  return process.execArgv.flatMap((arg, index, args) => {
    if (index > 0 && args[index - 1] === "--conditions") return []
    if (arg === "--conditions") return args[index + 1] ? [arg, args[index + 1]] : []
    if (arg.startsWith("--conditions=")) return [arg]
    if (
      arg === "--experimental-ffi" ||
      arg === "--use-system-ca" ||
      arg === "--enable-source-maps" ||
      arg === "--no-addons"
    )
      return [arg]
    if (arg === "--no-warnings" || arg.startsWith("--disable-warning=")) return [arg]
    return []
  })
}
