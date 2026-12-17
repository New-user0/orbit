import { EOL } from "node:os"
import path from "node:path"
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises"
import { replaceFile } from "@orbit/util/replace-file-plain"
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
    const configPath = yield* Effect.promise(() => resolveConfigPath(input.global ? global.config : process.cwd()))
    yield* Effect.promise(() => writeMcpConfig(configPath, input.name, server))
    process.stdout.write(`MCP server "${input.name}" added to ${configPath}` + EOL)
  }),
)

export async function resolveConfigPath(directory: string) {
  const candidates = [
    path.join(directory, "orbit.json"),
    path.join(directory, "orbit.jsonc"),
    path.join(directory, ".orbit", "orbit.json"),
    path.join(directory, ".orbit", "orbit.jsonc"),
  ]
  for (const candidate of candidates) {
    if (
      await stat(candidate).then(
        (info) => info.isFile(),
        () => false,
      )
    )
      return candidate
  }
  return candidates[0]
}

export async function writeMcpConfig(
  configPath: string,
  name: string,
  server: unknown,
  write: (file: string, text: string, options: { mode: number }) => Promise<void> = writeFile,
) {
  const text = await readFile(configPath, "utf8").catch((error) => {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return
    throw error
  })
  const target = text === undefined ? configPath : await realpath(configPath)
  const source = text ?? "{}"
  const edits = modify(source, ["mcp", "servers", name], server, {
    formattingOptions: { tabSize: 2, insertSpaces: true },
  })
  await mkdir(path.dirname(target), { recursive: true })
  const temp = `${target}.tmp-${crypto.randomUUID()}`
  await write(temp, applyEdits(source, edits), { mode: 0o600 })
  await replaceFile(temp, target)
}
