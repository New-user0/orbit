import { EOL } from "node:os"
import path from "node:path"
import { chmod, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises"
import { code, replaceFile } from "@orbit/util/replace-file-plain"
import { FSUtil } from "@orbit/util/fs-util"
import { LinkShare } from "@orbit/util/link-share"
import { plain, plainPath } from "@orbit/util/plain"
import { Effect, Option } from "effect"
import { applyEdits, modify } from "jsonc-parser"
import { Global } from "@orbit/util/global"
import { ManagedPath } from "@orbit/util/managed-path"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"

export default Runtime.handler(
  Commands.commands.mcp.commands.add,
  Effect.fn("cli.mcp.add")(function* (input) {
    const url = Option.getOrUndefined(input.url)
    const headers = Option.getOrUndefined(input.header)
    const environment = Option.getOrUndefined(input.env)
    // The CLI framework strands `--` operands on the root command, so read the local server command
    // straight from argv after `--`. This also lets the command carry its own flags (e.g. `npx -y`).
    const dash = process.argv.indexOf("--")
    const command = dash === -1 ? [...input.command] : process.argv.slice(dash + 1)

    const hasCommand = command.length > 0
    if (url && hasCommand)
      return yield* Effect.fail(new Error("Provide either --url <url> or a command after --, not both"))
    if (!url && !hasCommand) return yield* Effect.fail(new Error("Provide either --url <url> or a command after --"))
    if (url && !URL.canParse(url)) return yield* Effect.fail(new Error(`Invalid URL: ${url}`))
    if (url && environment) return yield* Effect.fail(new Error("--env is only valid for local MCP servers"))
    if (hasCommand && headers) return yield* Effect.fail(new Error("--header is only valid for remote MCP servers"))

    const server = url
      ? { type: "remote" as const, url, ...(headers ? { headers } : {}) }
      : { type: "local" as const, command, ...(environment ? { environment } : {}) }

    // The organization's lists apply before anything is written: reconcile would drop the server and say nothing.
    const { ServerManaged } = yield* Effect.promise(() => import("@orbit/server/managed"))
    const refusal = yield* ServerManaged.mcpRefusal(
      ManagedPath.directory(process.platform, process.env),
      input.name,
      server,
    )
    if (refusal) return yield* Effect.fail(new Error(refusal))

    const global = yield* Global.Service
    const target = yield* addMcpServer(
      input.global ? global.config : process.cwd(),
      input.global ? "global" : "project",
      input.name,
      server,
    )
    process.stdout.write(`MCP server "${input.name}" added to ${plainPath(target)}` + EOL)
  }),
)

type ConfigWriter = (file: string, text: string, options: { mode?: number }) => Promise<void>
type ConfigIO = { read?: (file: string) => Promise<string>; write?: ConfigWriter }

export function addMcpServer(
  directory: string,
  scope: "global" | "project",
  name: string,
  server: unknown,
  io: ConfigIO = {},
) {
  const failure = (error: unknown) => new Error(plain(error instanceof Error ? error.message : String(error)))
  return Effect.gen(function* () {
    // Only the write and cleanup delay Ctrl-C. Resolving or reading a linked config can stall on a share.
    const plan = yield* Effect.tryPromise({
      try: async () => {
        const file = await resolveConfigPath(directory, scope)
        return planMcpConfig(file, name, server, scope === "project" ? directory : undefined, io.read)
      },
      catch: failure,
    })
    return yield* Effect.tryPromise({
      try: () => commitMcpConfig(plan, io.write),
      catch: failure,
    }).pipe(Effect.uninterruptible)
  })
}

export async function resolveConfigPath(directory: string, scope: "global" | "project" = "global") {
  const candidates = [
    path.join(directory, "orbit.json"),
    path.join(directory, "orbit.jsonc"),
    path.join(directory, ".orbit", "orbit.json"),
    path.join(directory, ".orbit", "orbit.jsonc"),
  ]
  for (const candidate of candidates) {
    // Even stat follows a link to a share and can authenticate to a host chosen by the project.
    if (scope === "project") requireLocalPath(candidate)
    if ((await stat(candidate).catch(missing))?.isFile()) return candidate
  }
  return candidates[0]
}

function requireLocalPath(file: string) {
  const share = LinkShare.ofSync(file)
  if (share !== undefined)
    throw new Error(`Refusing project config ${plainPath(file)} because it leads to ${plainPath(share)}`)
}

// A name that is not there, also when a part of it is a file (`.orbit` as a file), is a config that is missing.
function missing(error: unknown) {
  if (code(error) === "ENOENT" || code(error) === "ENOTDIR") return
  throw error
}

export async function writeMcpConfig(
  configPath: string,
  name: string,
  server: unknown,
  project: string | undefined,
  io: ConfigIO = {},
) {
  return commitMcpConfig(await planMcpConfig(configPath, name, server, project, io.read), io.write)
}

async function planMcpConfig(
  configPath: string,
  name: string,
  server: unknown,
  project: string | undefined,
  read = (file: string) => readFile(file, "utf8"),
) {
  if (project !== undefined) requireLocalPath(configPath)
  const real = await realpath(configPath).catch(missing)
  const folder = project === undefined ? undefined : await realpath(project)
  if (folder !== undefined && real !== undefined && !FSUtil.contains(folder, real))
    throw new Error(
      `Refusing project config ${plainPath(configPath)} because it leads outside the working folder to ${plainPath(real)}`,
    )

  // At project scope discovery creates only orbit.json in the working folder. Rename replaces a dangling link itself.
  const target = real ?? (folder === undefined ? configPath : path.join(folder, "orbit.json"))
  const source = real === undefined ? "{}" : await read(real)
  const mode = real !== undefined ? (await stat(real)).mode & 0o777 : project === undefined ? 0o600 : undefined
  const edits = modify(source, ["mcp", "servers", name], server, {
    formattingOptions: { tabSize: 2, insertSpaces: true },
  })
  if (real === undefined && project === undefined) await mkdir(path.dirname(target), { recursive: true })
  return { target, real, mode, text: applyEdits(source, edits) }
}

async function commitMcpConfig(plan: Awaited<ReturnType<typeof planMcpConfig>>, write: ConfigWriter = writeFile) {
  const temp = `${plan.target}.tmp-${crypto.randomUUID()}`
  await write(temp, plan.text, plan.mode === undefined ? {} : { mode: plan.mode })
    .then(async () => {
      // Creation applies the process umask, which can take away bits the replaced file had.
      if (plan.mode !== undefined && process.platform !== "win32") await chmod(temp, plan.mode)
      await replaceFile(temp, plan.target)
    })
    .catch(async (error) => {
      await rm(temp, { force: true }).catch(() => undefined)
      throw error
    })
  return plan.real ?? realpath(plan.target)
}
