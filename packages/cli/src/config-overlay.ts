export * as ConfigOverlay from "./config-overlay"

import { ConfigAgent } from "@orbit/schema/config/agent"
import { ConfigMCP } from "@orbit/schema/config/mcp"
import { FolderName } from "@orbit/util/folder-name"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { LinkShare } from "@orbit/util/link-share"
import { body, plain } from "@orbit/util/plain"
import { Service } from "@orbit/client/effect/service"
import { Orbit, type OrbitClient } from "@orbit/client/promise"
import { Effect, Schema, SchemaIssue } from "effect"
import { parse, type ParseError, printParseErrorCode } from "jsonc-parser"
import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { ServiceConfig } from "./services/service-config"
import { latestSessionOf } from "./session-target"
import { errorMessage } from "./util/error"
import { inputText, MissingInputError, readInputFile } from "./util/input-file"

/** The largest merged document one run may carry, checked before any process starts. */
export const MAX_BYTES = 4 * 1024 * 1024

/** Older than this, a private overlay folder belongs to a run that died before its server read it. */
const STALE_MS = 60 * 60 * 1000

const FOLDER = /^overlay-/

// The overlays live in Orbit's state folder, not its temporary folder: every agent may read and write the temporary
// folder without asking (`folders` in core/src/agent.ts), and on Linux it is shared between users. The state folder is
// per user and is in no agent's allowed folders.
const base = () => path.join(Global.Path.state, "overlays")

// A file `write` makes: one level below the overlays folder, in an overlay folder.
const OWN_FILE = /^overlay-[^\\/]+[\\/][^\\/]+\.json$/

// `content` is the merged document and `file` the real path of a --settings file, which travels by path so that the
// references inside it resolve beside it. Either may be missing.
const Envelope = Schema.Struct({
  version: Schema.Literal(2),
  content: Schema.optional(Schema.String),
  file: Schema.optional(Schema.String),
})

const decodeMcp = Schema.decodeUnknownResult(ConfigMCP.Info)
const decodeAgents = Schema.decodeUnknownResult(Schema.Record(Schema.String, ConfigAgent.Info))
const decodeRegistration = Schema.decodeUnknownResult(Schema.fromJsonString(Service.Info))
const decodeEnvelope = Schema.decodeUnknownResult(Schema.fromJsonString(Envelope))

type Json = { [key: string]: unknown }

export type Input = {
  /** The --settings value: a file name or the JSON itself. More than one is refused. */
  readonly settings?: ReadonlyArray<string>
  /** Each --mcp-config value, in order. */
  readonly mcpConfig?: ReadonlyArray<string>
  /** The --agents value. */
  readonly agents?: string
  /** Each --add-dir value, in order. */
  readonly addDir?: ReadonlyArray<string>
  /** The --append-system-prompt text. */
  readonly appendSystemPrompt?: string
  /** The --append-system-prompt-file name. */
  readonly appendSystemPromptFile?: string
  /** The inherited ORBIT_CONFIG_CONTENT, which the flags layer on top of. */
  readonly inherited?: string
  /** The folder a relative file name and an inline value's relative paths are taken from. */
  readonly cwd: string
}

/** A flag that adds to the run's config cannot reach a server that is already running somewhere else. */
export function conflict(input: { readonly server: string | undefined; readonly flags: ReadonlyArray<string> }) {
  if (input.server === undefined || input.flags.length === 0) return undefined
  return `${input.flags.join(" and ")} cannot be combined with --server: the config belongs to a private server started for this run`
}

/** The flags of the overlay that were given, as they are typed. */
export function given(input: Omit<Input, "cwd" | "inherited">) {
  return [
    ...(input.settings?.length ? ["--settings"] : []),
    ...(present(input.mcpConfig).length ? ["--mcp-config"] : []),
    ...(input.agents !== undefined && input.agents.trim() !== "" ? ["--agents"] : []),
    ...(present(input.addDir).length ? ["--add-dir"] : []),
    // Empty text is no text, as an empty append_system_prompt in config is none.
    ...(input.appendSystemPrompt ? ["--append-system-prompt"] : []),
    ...(input.appendSystemPromptFile?.trim() ? ["--append-system-prompt-file"] : []),
  ]
}

/**
 * What the values of the overlay flags say wrong about themselves, read from the values alone before anything reads
 * the disk or a server starts: both forms of the appended text, and an --add-dir value that cannot name a folder.
 */
export function usage(input: Omit<Input, "inherited">) {
  if (input.appendSystemPrompt !== undefined && input.appendSystemPromptFile !== undefined)
    return {
      error:
        "--append-system-prompt and --append-system-prompt-file cannot be used together; give the text or the file",
    }
  return addDirFolders(present(input.addDir), input.cwd)
}

/**
 * Reads, validates and merges the flags into one config document: the inherited ORBIT_CONFIG_CONTENT, then an inline
 * --settings, then each --mcp-config in order, then --agents, the --add-dir folders (`additional_directories`) and the
 * appended text (`append_system_prompt`). A --settings file is not merged: its real path is returned beside the
 * document, so the references inside it resolve beside it. Returns undefined when no flag was given. Every error names
 * the flag and, for a value that does not fit the schema, the path inside it.
 */
export async function build(input: Input) {
  // An empty or blank --mcp-config or --agents value is skipped, as a script that passes an unset variable expects.
  const mcpConfig = present(input.mcpConfig)
  const agents = input.agents?.trim() === "" ? undefined : input.agents
  if (given({ ...input, mcpConfig, agents }).length === 0) return undefined
  const checked = usage(input)
  if ("error" in checked) throw new Error(checked.error)
  const settings = input.settings?.length
    ? await settingsSource(input.settings, input.cwd)
    : { layer: undefined, file: undefined, servers: 0 }
  const mcpLayers = await Promise.all(mcpConfig.map((value) => mcpLayer(value, input.cwd)))
  // Whether the --mcp-config and --settings values name a server, counted from the documents the server will read.
  const named = mcpLayers.some((layer) => layer.count > 0) || settings.servers > 0
  const directories = await addDirectories(checked.folders)
  const append = input.appendSystemPromptFile?.trim()
    ? await appendFile(input.appendSystemPromptFile, input.cwd)
    : input.appendSystemPrompt
  const layers = [
    ...(settings.layer ? [settings.layer] : []),
    ...mcpLayers.map((layer) => ({ mcp: layer.mcp })),
    ...(agents === undefined ? [] : [await agentsLayer(agents, input.cwd)]),
    ...(directories.length === 0 ? [] : [{ additional_directories: directories }]),
    ...(append ? [{ append_system_prompt: append }] : []),
  ]
  // A file alone leaves the inherited content where it is: the server still reads it from the environment.
  if (layers.length === 0) return { file: settings.file, named }
  const inherited =
    input.inherited === undefined
      ? {}
      : object("ORBIT_CONFIG_CONTENT", parseJsonc("ORBIT_CONFIG_CONTENT", input.inherited))
  const content = JSON.stringify(layers.reduce((document, layer) => merge(document, layer), inherited))
  const size = Buffer.byteLength(content)
  if (size > MAX_BYTES)
    throw new Error(
      `The config given with ${given(input).join(", ")} is ${size} bytes; the most one run takes is ${MAX_BYTES}`,
    )
  return { content, file: settings.file, named }
}

/**
 * Writes the document as a versioned envelope into a folder only this user can open, and returns the file and a
 * function that removes both. Folders left by runs that died are swept first. A file carries the document because the
 * environment and the command line have size limits and are visible to other processes.
 */
export async function write(document: { readonly content?: string; readonly file?: string }) {
  await sweep()
  await fs.mkdir(base(), { recursive: true, mode: 0o700 })
  // mkdtemp creates the folder mode 0700 and fails when the name exists, so no other user can have made it first.
  const folder = await fs.mkdtemp(path.join(base(), "overlay-"))
  const file = path.join(folder, `${randomUUID()}.json`)
  const envelope = { version: 2, content: document.content, file: document.file }
  await fs.writeFile(file, JSON.stringify(envelope), { mode: 0o600, flag: "wx" })
  return { file, remove: () => fs.rm(folder, { recursive: true, force: true }) }
}

/**
 * What the server does with ORBIT_CONFIG_CONTENT_FILE: read the envelope once and delete it. The variable can be
 * inherited from anywhere, so a path outside the folders `write` makes, and a file that is not a version 2 envelope,
 * are refused and left exactly as they are. Returns the merged document and the --settings file, either of which may be
 * missing.
 */
export async function consume(file: string) {
  const refusal = new Error("ORBIT_CONFIG_CONTENT_FILE does not hold a version 2 overlay")
  refusal.name = "OverlayRefusal"
  if (!OWN_FILE.test(path.relative(base(), file))) throw refusal
  // A path of the CLI's own shape that is gone (a run that is over) is not a config for this server; any other error
  // reading an own file stops the run.
  const text = await Bun.file(file)
    .text()
    .catch((error) => {
      if (error?.code === "ENOENT") throw refusal
      throw error
    })
  const envelope = decodeEnvelope(text)
  if (envelope._tag === "Failure") throw refusal
  // Only the file: the folder around it is the CLI's to remove. The content was read, so a delete that fails (a scanner
  // holding the file on Windows) must not cost the run its config; the CLI removes the folder when the run ends.
  await fs
    .rm(file, { force: true })
    .catch((error) => console.error("could not delete the overlay file", body(errorMessage(error))))
  return { content: envelope.success.content, file: envelope.success.file }
}

/**
 * Turns the overlay flags into the private server's config: validates them, writes the envelope and names it in
 * ORBIT_CONFIG_CONTENT_FILE for the server this process starts next. Returns whether the run needs its own server;
 * the file is removed when the scope closes.
 */
export const apply = (input: Omit<Input, "cwd" | "inherited"> & { readonly server: string | undefined }) =>
  applyNamed(input).pipe(Effect.map((applied) => applied.overlay))

/**
 * `apply`, and whether the --mcp-config values name at least one server, which is read from the same text the private
 * server is handed so that a file that changes afterwards cannot change the answer.
 */
export const applyNamed = Effect.fn("cli.config-overlay.apply")(function* (
  input: Omit<Input, "cwd" | "inherited"> & { readonly server: string | undefined },
) {
  // A value that is wrong in itself is reported before the --server conflict, as any usage error is.
  const checked = usage({ ...input, cwd: process.cwd() })
  const refused = "error" in checked ? checked.error : conflict({ server: input.server, flags: given(input) })
  if (refused !== undefined) return yield* Effect.fail(new Error(refused))
  const document = yield* Effect.tryPromise({
    try: () => build({ ...input, cwd: process.cwd(), inherited: process.env.ORBIT_CONFIG_CONTENT }),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  })
  if (document === undefined) {
    // No flag: a value inherited from the environment is not this run's to hand to the server it starts.
    delete process.env.ORBIT_CONFIG_CONTENT_FILE
    return { overlay: false, named: false }
  }
  const written = yield* Effect.tryPromise({
    try: () => write(document),
    catch: (cause) => new Error(`Could not write the config for this run: ${errorMessage(cause)}`, { cause }),
  })
  process.env.ORBIT_CONFIG_CONTENT_FILE = written.file
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      delete process.env.ORBIT_CONFIG_CONTENT_FILE
      await written.remove().catch(() => undefined)
    }),
  )
  return { overlay: true, named: document.named }
})

/**
 * Called once the private server is up and has read its file: removes the variable, so nothing the interface or a
 * command starts afterwards inherits it, and the run's folder, which only the file lived in.
 */
export async function release() {
  const file = process.env.ORBIT_CONFIG_CONTENT_FILE
  delete process.env.ORBIT_CONFIG_CONTENT_FILE
  if (file === undefined || !OWN_FILE.test(path.relative(base(), file))) return
  await fs.rm(path.dirname(file), { recursive: true, force: true }).catch(() => undefined)
}

/** How long the background service has to say which sessions it is running. */
const ACTIVE_TIMEOUT_MS = 5_000

/**
 * A private server and the background service share one database, so a run that continues a session the service is
 * driving would drain it twice. Resolves the session the run will use, once, with the code the run uses (`directory`
 * is the folder the run works in, after its own change of directory), and returns its ID for the run to take as its
 * target. Looks the service up without starting it and refuses when it reports the target active, and when a service
 * is registered and alive but cannot be asked. A fork never drains the session it copies, so it is not asked about.
 */
export const refuseActive = Effect.fn("cli.config-overlay.refuse-active")(function* (input: {
  readonly client: OrbitClient
  readonly session: string | undefined
  readonly continue: boolean
  readonly fork?: boolean
  readonly directory: string
}) {
  const target = yield* Effect.tryPromise({
    try: async () =>
      input.session ?? (input.continue ? (await latestSessionOf(input.client, input.directory))?.id : undefined),
    catch: (cause) => new Error(errorMessage(cause), { cause }),
  })
  if (target === undefined || input.fork) return target
  const options = yield* ServiceConfig.options()
  const endpoint = yield* Service.discover(options).pipe(Effect.catch(() => Effect.succeed(undefined)))
  const unanswered = new Error(
    "Could not ask the background service whether the session is running, so the run stopped before sharing it",
  )
  if (endpoint === undefined) {
    // Nothing answered. A registration whose process is alive is a service that is starting, slow or of another
    // version, and it may be running this session, so only a registration that is gone or dead lets the run go on.
    if (yield* Effect.promise(() => registeredAndAlive(options.file))) return yield* Effect.fail(unanswered)
    return target
  }
  const active = yield* Effect.tryPromise({
    try: () =>
      Orbit.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) }).session.active({
        signal: AbortSignal.timeout(ACTIVE_TIMEOUT_MS),
      }),
    catch: () => unanswered,
  })
  if (target in active)
    return yield* Effect.fail(
      new Error(
        `Session ${target} is running in the background service. A run with --settings, --mcp-config, --agents, --add-dir or --append-system-prompt uses a private server and would run it a second time; stop it there or start a new session`,
      ),
    )
  return target
})

async function registeredAndAlive(file: string) {
  const text = await Bun.file(file)
    .text()
    .catch(() => undefined)
  if (text === undefined) return false
  const info = decodeRegistration(text)
  if (info._tag === "Failure") return false
  try {
    process.kill(info.success.pid, 0)
    return true
  } catch (cause) {
    // EPERM means the process exists and belongs to someone else.
    return typeof cause === "object" && cause !== null && "code" in cause && cause.code === "EPERM"
  }
}

async function sweep() {
  const entries = await fs.readdir(base(), { withFileTypes: true }).catch(() => [])
  await Promise.all(
    entries
      .filter((entry) => entry.isDirectory() && FOLDER.test(entry.name))
      .map(async (entry) => {
        const folder = path.join(base(), entry.name)
        const stat = await fs.stat(folder).catch(() => undefined)
        if (stat && Date.now() - stat.mtimeMs > STALE_MS) await fs.rm(folder, { recursive: true, force: true })
      }),
  )
}

async function mcpLayer(value: string, cwd: string) {
  const flag = "--mcp-config"
  const source = await read(flag, value, cwd)
  const document = object(flag, parseJsonc(flag, source.text))
  if ("mcpServers" in document)
    throw new Error(
      `${flag}: "mcpServers" is another product's shape. Use {"servers": {"<name>": {"type": "local", "command": ["<program>", "<argument>"]}}} instead`,
    )
  const decoded = decodeMcp(document, { onExcessProperty: "error", errors: "all" })
  if (decoded._tag === "Failure") throw new Error(describe(flag, decoded.failure.issue))
  const servers = decoded.success.servers
  if (servers === undefined) return { count: 0, mcp: anchorFiles(flag, document, source.directory) }
  const raw = document.servers as Record<string, Json>
  return {
    count: Object.keys(servers).length,
    mcp: anchorFiles(
      flag,
      {
        ...document,
        servers: Object.fromEntries(
          Object.entries(raw).map(([name, server]) => [name, anchor(server, source.directory)]),
        ),
      },
      source.directory,
    ),
  }
}

async function agentsLayer(value: string, cwd: string) {
  const flag = "--agents"
  const source = await read(flag, value, cwd)
  const document = object(flag, parseJsonc(flag, source.text))
  const decoded = decodeAgents(document, { onExcessProperty: "error", errors: "all" })
  if (decoded._tag === "Failure") throw new Error(describe(flag, decoded.failure.issue))
  return { agents: anchorFiles(flag, document, source.directory) }
}

// Core resolves a relative {file:...} in the merged document against the folder it opens, which may be a clone that
// ships a file of that name. A reference the person wrote means the folder of the file that holds it (or the folder
// they typed an inline value in), so it is made absolute here. `~/` and absolute references stay as they are, and so
// does a path with no drive, or no root after its drive, which core refuses (class 4): resolved here, it would name a
// file in this process's own folder on that drive.
function anchorFiles<T extends Json>(flag: string, layer: T, directory: string): T {
  const text = JSON.stringify(layer)
  if (!text.includes("{file:")) return layer
  return JSON.parse(
    // A reference may hold {env:VAR} tokens, which core expands before it reads the file.
    text.replace(/\{file:((?:[^{}]|\{env:[^}]*\})+)\}/g, (token, reference: string) => {
      const expanded = leadingEnv(reference)
      if (expanded.startsWith("{") || expanded.startsWith("~/") || path.isAbsolute(expanded) || FSUtil.driveless(expanded))
        return token
      // Only the part before the first token is a path this process can resolve; the rest is core's to expand.
      const split = expanded.indexOf("{")
      const head = split < 0 ? expanded : expanded.slice(0, split)
      const resolved = path.resolve(directory, head).replaceAll("\\", "/")
      // The token has no way to quote these, so a folder that holds them cannot be named.
      if (/["}]/.test(resolved)) throw new Error(`${flag}: cannot resolve ${shown(token)} from ${shown(directory)}`)
      const rest = split < 0 ? "" : `${/[\\/]$/.test(head) ? "/" : ""}${expanded.slice(split)}`
      return `{file:${resolved}${rest}}`
    }),
  )
}

// A reference that starts with {env:NAME} means what NAME holds (the server inherits this process's environment, and
// core reads it for the content layer), so whether the path is relative depends on that value.
function leadingEnv(reference: string) {
  const match = /^\{env:([^}]*)\}([^]*)$/.exec(reference)
  return match === null ? reference : `${process.env[match[1]] ?? ""}${match[2]}`
}

// A local server's program and working folder, when they are relative paths, mean the folder of the file that names
// them, not the folder the run starts in. A bare program name is a PATH lookup and stays as it is. A working folder
// relative to a drive (`C:x`) stays as written for core to decide from the Location's folder: resolved here, it would
// be this process's own folder on that drive (class 4).
function anchor(server: Json, directory: string) {
  if (server.type !== "local") return server
  const command = server.command as ReadonlyArray<string>
  const program = command[0]
  return {
    ...server,
    ...(program !== undefined && /[\\/]/.test(program) && !path.isAbsolute(program)
      ? { command: [path.resolve(directory, program), ...command.slice(1)] }
      : {}),
    ...(typeof server.cwd === "string" && !path.isAbsolute(server.cwd) && !FSUtil.driveless(server.cwd)
      ? { cwd: path.resolve(directory, server.cwd) }
      : {}),
  }
}

// The shape of a value decides, never the disk: a value that starts (after whitespace) with { or a /* comment, or a //
// comment followed by more lines, is inline JSONC, and anything else is a file name. A folder that ships a file named
// after the text a person types must not replace it. A file whose name starts with { is reached as ./{...}.
async function read(flag: string, value: string, cwd: string) {
  if (inline(value)) return { text: value, directory: cwd }
  const file = path.resolve(cwd, value)
  const stat = await fs.stat(file).catch(() => undefined)
  if (!stat?.isFile()) throw new Error(`${flag}: ${shown(value)} is not a file that exists and is not JSON`)
  if (stat.size > MAX_BYTES)
    throw new Error(`${flag}: ${shown(value)} is ${stat.size} bytes; the most one run takes is ${MAX_BYTES}`)
  return { text: await Bun.file(file).text(), directory: path.dirname(file) }
}

// A // value on one line is all comment and cannot hold an object: it is an absolute path (//server/share/x.json).
export function inline(value: string) {
  return /^(\{|\/\*|\/\/[^\r\n]*[\r\n])/.test(value.trim())
}

// Windows names that open a device, not a file, in any folder and with any extension: opening CON waits for the console.
const DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|com[1-9]|lpt[1-9])([.:].*)?$/i

/**
 * The --settings value, by its shape alone: inline JSON becomes a layer of the merged document, anything else is a file
 * that travels by path. Both are checked here, before any server starts.
 */
async function settingsSource(values: ReadonlyArray<string>, cwd: string) {
  const flag = "--settings"
  if (values.length > 1) throw new Error(`${flag} was given ${values.length} times; give one file or one JSON value`)
  const value = values[0]
  if (value.trim() === "") throw new Error(`${flag}: the value is empty; give a file or the JSON itself`)
  if (inline(value)) {
    // Windows PowerShell 5.1 removes the double quotes inside an argument it passes to a program.
    const hint = value.includes('"') ? "" : "; the shell may have removed the double quotes, a file avoids that"
    const layer = anchorFiles(flag, object(flag, parseJsonc(flag, value, hint)), cwd)
    return { layer, file: undefined, servers: serverCount(layer) }
  }
  const file = await settingsFile(value, cwd)
  return { layer: undefined, file: file.path, servers: file.servers }
}

// How many MCP servers a settings document names, for the managed_only refusal. Core checks the shape when it loads.
function serverCount(document: Json) {
  const mcp = document.mcp
  if (!isObject(mcp) || !isObject(mcp.servers)) return 0
  return Object.keys(mcp.servers).length
}

function present(values: ReadonlyArray<string> | undefined) {
  return (values ?? []).filter((value) => value.trim() !== "")
}

/**
 * The --add-dir values as folders, each read from the folder the command was typed in (`~` from the home folder), or the
 * usage error of the first that cannot name one. A share or device spelling connects to what it names when it is read,
 * and the server places an allow for each folder that reads `*` and `?` as wildcards and, outside Windows, a backslash
 * as a separator, so such a name would open the folders beside it. Each is checked as typed and as read, as the server
 * checks it, before anything follows a link or a server starts (class 4). On Windows a local name whose links lead to a
 * share or a device is refused as one: the links are read one part at a time and never followed, since the stat that
 * follows would connect to the host a clone's link names before the folder's trust is decided.
 */
function addDirFolders(values: ReadonlyArray<string>, cwd: string) {
  const read = values.map((value) => ({ value, folder: FSUtil.resolveNamed(cwd, value, Global.Path.home) }))
  const error = read.map((item) => addDirError(item.value, item.folder)).find((item) => item !== undefined)
  if (error !== undefined) return { error }
  return {
    folders: read.flatMap((item) => (item.folder === undefined ? [] : [{ value: item.value, folder: item.folder }])),
  }
}

function addDirError(value: string, folder: string | undefined) {
  if (folder === undefined) return `--add-dir: ${shown(value)} holds a null byte or is relative to another drive`
  const refused = FolderName.refusalAt(value, folder)
  if (refused === "share") return `--add-dir: ${shown(value)} is a network share or device path; give a local folder`
  if (refused === "wildcard")
    return `--add-dir: ${shown(value)} holds "*", "?" or, outside Windows, "\\", which a folder named here cannot`
  return undefined
}

/**
 * The --add-dir folders that are there. One that is not is skipped with no line; a file is skipped with one line that
 * names the folder holding it, which is likely the one meant. Where each really leads is asked too, as the server's
 * `WorkingDirectories` asks it (classes 3 and 7): a folder on a mapped network drive leads to the share, and outside
 * Windows a link can lead to a folder whose name holds a wildcard. The server would skip such a folder with a line only
 * in its own log and the run would ask for every read in it, so the value is refused here in one line. The links on
 * the way were read and found local (`addDirError`), so the real path follows only local links.
 */
async function addDirectories(folders: ReadonlyArray<{ readonly value: string; readonly folder: string }>) {
  const found = await Promise.all(
    folders.map(async (item) => {
      const target = await fs
        .realpath(item.folder)
        .then(async (real) => ({ real, stat: await fs.stat(real) }))
        .catch(() => undefined)
      if (target === undefined) return undefined
      const led = FolderName.refusal(target.real)
      if (led === "share")
        throw new Error(`--add-dir: ${shown(item.value)} leads to a network share or device path; give a local folder`)
      if (led === "wildcard")
        throw new Error(
          `--add-dir: ${shown(item.value)} leads to a folder whose name holds "*", "?" or, outside Windows, "\\", which a folder named here cannot`,
        )
      if (target.stat.isDirectory()) return item.folder
      process.stderr.write(
        `--add-dir: ${plain(item.folder)} is a file, not a folder, so it is skipped; its folder is ${plain(path.dirname(item.folder))}\n`,
      )
      return undefined
    }),
  )
  return found.filter((folder) => folder !== undefined)
}

/**
 * The text of --append-system-prompt-file, read by the reader every CLI file input shares, with the overlay's limit.
 * A file that is not there is named by the path it was looked for at.
 */
async function appendFile(name: string, cwd: string) {
  const flag = "--append-system-prompt-file"
  const read = await readInputFile(name, cwd, MAX_BYTES).catch((error: Error) => {
    throw new Error(
      error instanceof MissingInputError ? `${flag}: ${plain(error.file)} was not found` : `${flag}: ${error.message}`,
    )
  })
  return inputText(read.bytes)
}

// The file is checked the way core reads it, so a file that passes here is one core loads: UTF-8 with or without a
// byte-order mark. It is `stat`ed before anything opens it, so a device or a pipe is refused rather than waited on.
async function settingsFile(value: string, cwd: string) {
  const flag = "--settings"
  const typed = path.resolve(cwd, value)
  const refuse = (why: string) => new Error(`${flag}: ${shown(value)} ${why}`)
  // A share or device spelling (two separators or the NT `\??\`, as typed or once a share working folder is put in
  // front) is refused before anything opens it, as core refuses it for ORBIT_CONFIG: opening it connects to the host it
  // names, and core cannot match it to the local file it may name without connecting (class 4). The value is checked as
  // typed, since on POSIX path.resolve makes `//host/x` a local `/host/x`. On Windows `ofSync` answers for the resolved
  // path: its own share or device spelling, a local link on the way to a share or a device, or a chain of links not
  // followed to its end, found by reading the links alone, as core finds it, and refused before the stat that would
  // follow it.
  const share = "is a network or device path; copy the file to a local drive"
  if (LinkShare.isShare(value) || LinkShare.ofSync(typed) !== undefined) throw refuse(share)
  const device =
    process.platform === "win32"
      ? DEVICE.test(path.basename(typed).replace(/[. ]+$/, ""))
      : /^\/(dev|proc)\//.test(typed)
  if (device) throw refuse("is not a regular file; pass the JSON itself instead")
  const stat = await fs.stat(typed).catch(() => undefined)
  if (!stat?.isFile()) throw refuse("is not a file that exists and is not JSON")
  if (stat.size > MAX_BYTES) throw refuse(`is ${stat.size} bytes; the most one run takes is ${MAX_BYTES}`)
  // A failure after the stat (permission denied, a file another program holds open, a file removed since) names the
  // flag, like the rest, whether resolving the file or reading it fails. A real path that is a share (a file on a mapped
  // network drive) is not read: core would refuse it as the explicit file, so the run would start without it.
  const read = await fs
    .realpath(typed)
    .then(async (file) => ({
      file,
      bytes: LinkShare.isShare(file) ? undefined : new Uint8Array(await Bun.file(file).arrayBuffer()),
    }))
    .catch((error) => {
      throw refuse(`could not be read: ${errorMessage(error)}`)
    })
  if (read.bytes === undefined) throw refuse(share)
  if ((read.bytes[0] === 0xff && read.bytes[1] === 0xfe) || (read.bytes[0] === 0xfe && read.bytes[1] === 0xff))
    throw refuse("is UTF-16; save it as UTF-8")
  const text = new TextDecoder().decode(read.bytes)
  // An empty file is an empty document, as in any other config file, and there is nothing for the server to load.
  if (text.trim() === "") return { path: undefined, servers: 0 }
  const document = object(`${flag} ${shown(value)}`, parseJsonc(`${flag} ${shown(value)}`, text))
  return { path: read.file, servers: serverCount(document) }
}

// What a value says about itself in an error: short, and without characters that act on a terminal.
function shown(value: string) {
  return plain(value.length > 80 ? `${value.slice(0, 80)}...` : value)
}

function parseJsonc(flag: string, text: string, hint = ""): unknown {
  const errors: ParseError[] = []
  const value: unknown = parse(text, errors, { allowTrailingComma: true })
  if (errors.length > 0)
    throw new Error(
      `${flag}: invalid JSON (${printParseErrorCode(errors[0].error)} at offset ${errors[0].offset})${hint}`,
    )
  return value
}

function object(flag: string, value: unknown): Json {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Json
  throw new Error(`${flag}: expected a JSON object`)
}

function describe(flag: string, issue: SchemaIssue.Issue) {
  return SchemaIssue.makeFormatterStandardSchemaV1()(issue)
    .issues.map((item) =>
      plain(`${flag}: ${item.message} at ${item.path?.length ? item.path.map(String).join(".") : "the top level"}`),
    )
    .join("\n")
}

// Maps whose entries a later layer replaces whole, as core does across documents: a later `url` must not keep an
// earlier server's headers, nor a later command its environment. Agents and providers still merge by key.
const WHOLE_ENTRIES = new Set(["mcp.servers", "lsp", "formatter", "references", "commands"])

function merge(base: Json, layer: Json, at = ""): Json {
  return Object.fromEntries(
    [...new Set([...Object.keys(base), ...Object.keys(layer)])].map((key) => {
      const left = base[key]
      const right = layer[key]
      if (!(key in layer)) return [key, left]
      if (isObject(left) && isObject(right) && !WHOLE_ENTRIES.has(at))
        return [key, merge(left, right, at ? `${at}.${key}` : key)]
      // Rules and working directories add up across documents, as the config layers do, so a flag's do not drop the
      // inherited ones.
      if ((key === "permissions" || key === "additional_directories") && Array.isArray(left) && Array.isArray(right))
        return [key, [...left, ...right]]
      return [key, right]
    }),
  )
}

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
