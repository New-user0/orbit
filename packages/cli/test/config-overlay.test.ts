import { afterAll, expect, spyOn, test } from "bun:test"
import { existsSync } from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { NodeFileSystem } from "@effect/platform-node"
import { Orbit } from "@orbit/client/promise"
import { Global } from "@orbit/util/global"
import { Effect } from "effect"
import { ConfigOverlay } from "../src/config-overlay"
import { ServiceConfig } from "../src/services/service-config"
import { ORBIT_VERSION } from "../src/version"
import { canMapDrive, mapDrive, mapsDrives } from "../../core/test/fixture/mapped-drive"
import { removeTree } from "../../core/test/fixture/remove-tree"

const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "orbit-overlay-")))

afterAll(() => removeTree(root))

// Where the CLI keeps its overlays: per user, and not the temporary folder that every agent may write to. The test
// process has a state folder of its own (the test preload fixture/state-home.ts), so these tests never touch the real one.
const overlays = path.join(Global.Path.state, "overlays")

const server = (extra: object = {}) => ({ type: "local", command: ["fx"], ...extra })

async function built(input: Partial<Parameters<typeof ConfigOverlay.build>[0]>) {
  const built = await ConfigOverlay.build({ mcpConfig: [], cwd: root, ...input })
  return built?.content === undefined ? undefined : JSON.parse(built.content)
}

async function refused(input: Partial<Parameters<typeof ConfigOverlay.build>[0]>) {
  return ConfigOverlay.build({ mcpConfig: [], cwd: root, ...input }).then(
    () => "",
    (error: Error) => error.message,
  )
}

test("the overlays of these tests live in a temporary state folder, never the real one", () => {
  expect(process.env.XDG_STATE_HOME?.startsWith(os.tmpdir())).toBe(true)
  expect(overlays.startsWith(process.env.XDG_STATE_HOME ?? "\0")).toBe(true)
})

test("no flag builds nothing, so the run keeps the background service", async () => {
  expect(await ConfigOverlay.build({ mcpConfig: [], cwd: root, inherited: '{"model":"a/b"}' })).toBeUndefined()
})

test("a value that names a file is read from it, and any other value is the JSON itself", async () => {
  await Bun.write(path.join(root, "servers.json"), JSON.stringify({ servers: { fromfile: server() } }))

  const file = await built({ mcpConfig: ["servers.json"] })
  const inline = await built({
    mcpConfig: ['{"servers": {"inline": {"type": "local", "command": ["fx"],},},} // jsonc'],
  })

  expect(Object.keys(file.mcp.servers)).toEqual(["fromfile"])
  expect(Object.keys(inline.mcp.servers)).toEqual(["inline"])
  expect(await refused({ mcpConfig: ["missing.json"] })).toContain(
    "--mcp-config: missing.json is not a file that exists",
  )
})

test("layers merge in order: the inherited content, each --mcp-config, then --agents", async () => {
  const merged = await built({
    inherited: JSON.stringify({
      model: "a/b",
      mcp: { servers: { shared: server({ command: ["inherited"] }), kept: server() } },
      agents: { helper: { system: "inherited", description: "kept" } },
    }),
    mcpConfig: [
      JSON.stringify({ servers: { shared: server({ command: ["first"] }), one: server() } }),
      JSON.stringify({ servers: { shared: server({ command: ["second"] }) } }),
    ],
    agents: JSON.stringify({ helper: { system: "flag" }, extra: { system: "x" } }),
  })

  expect(merged.model).toBe("a/b")
  expect(Object.keys(merged.mcp.servers).sort()).toEqual(["kept", "one", "shared"])
  expect(merged.mcp.servers.shared.command).toEqual(["second"])
  expect(merged.agents.helper).toEqual({ system: "flag", description: "kept" })
  expect(Object.keys(merged.agents).sort()).toEqual(["extra", "helper"])
})

test.each([
  [
    "--mcp-config",
    { mcpConfig: [JSON.stringify({ servers: { a: { type: "local", command: "x" } } })] },
    "servers.a.command",
  ],
  ["--mcp-config", { mcpConfig: [JSON.stringify({ servers: { a: server({ bogus: 1 }) } })] }, "servers.a.bogus"],
  ["--mcp-config", { mcpConfig: [JSON.stringify({ extra: 1 })] }, "extra"],
  ["--agents", { agents: JSON.stringify({ helper: { prompt: "x" } }) }, "helper.prompt"],
  ["--agents", { agents: JSON.stringify({ helper: { steps: 0 } }) }, "helper.steps"],
  ["--agents", { agents: JSON.stringify({ helper: { mode: "boss" } }) }, "helper.mode"],
])("a value that does not fit names the flag %s and the path %j", async (flag, input, where) => {
  const message = await refused(input)

  expect(message).toContain(`${flag}: `)
  expect(message).toContain(` at ${where}`)
})

test("a value that is not JSON, or not an object, names the flag", async () => {
  expect(await refused({ agents: "{" })).toContain("--agents: invalid JSON")
  expect(await refused({ mcpConfig: ["{ nope }"] })).toContain("--mcp-config: invalid JSON")
  expect(await refused({ agents: "[]" })).toContain("--agents")
  expect(await refused({ agents: "{}", inherited: "{" })).toContain("ORBIT_CONFIG_CONTENT: invalid JSON")
})

test("another product's mcpServers map is refused with a hint", async () => {
  const message = await refused({ mcpConfig: [JSON.stringify({ mcpServers: { a: { command: "x", args: [] } } })] })

  expect(message).toContain("--mcp-config")
  expect(message).toContain('"mcpServers" is another product\'s shape')
  expect(message).toContain('"servers"')
})

test("relative program and cwd paths in a file mean the folder of that file, and an inline value means the start folder", async () => {
  await fs.mkdir(path.join(root, "nested"), { recursive: true })
  await Bun.write(
    path.join(root, "nested", "relative.json"),
    JSON.stringify({
      servers: {
        dotted: server({ command: ["./bin/run", "./arg"], cwd: "work" }),
        bare: server({ command: ["node", "./arg"] }),
        absolute: server({ command: [path.join(root, "abs")], cwd: root }),
      },
    }),
  )

  const file = await built({ mcpConfig: [path.join("nested", "relative.json")] })
  const inline = await built({
    mcpConfig: [JSON.stringify({ servers: { dotted: server({ command: ["./bin/run"] }) } })],
  })

  expect(file.mcp.servers.dotted.command).toEqual([path.join(root, "nested", "bin", "run"), "./arg"])
  expect(file.mcp.servers.dotted.cwd).toBe(path.join(root, "nested", "work"))
  expect(file.mcp.servers.bare.command).toEqual(["node", "./arg"])
  expect(file.mcp.servers.absolute).toMatchObject({ command: [path.join(root, "abs")], cwd: root })
  expect(inline.mcp.servers.dotted.command).toEqual([path.join(root, "bin", "run")])
})

test("the overlay cannot be combined with --server", () => {
  expect(
    ConfigOverlay.conflict({ server: "http://x", flags: ConfigOverlay.given({ mcpConfig: ["a"], agents: "{}" }) }),
  ).toBe(
    "--mcp-config and --agents cannot be combined with --server: the config belongs to a private server started for this run",
  )
  expect(ConfigOverlay.conflict({ server: undefined, flags: ["--agents"] })).toBeUndefined()
  expect(ConfigOverlay.conflict({ server: "http://x", flags: [] })).toBeUndefined()
})

test("a merged document over 4 MiB is refused before anything starts", async () => {
  const big = JSON.stringify({ helper: { system: "x".repeat(ConfigOverlay.MAX_BYTES) } })

  expect(await refused({ agents: big })).toContain("the most one run takes is 4194304")
  const fits = await built({ agents: JSON.stringify({ helper: { system: "x".repeat(100_000) } }) })
  expect(fits.agents.helper.system).toHaveLength(100_000)
})

test("the envelope is versioned, only its file is removed when read, and the server cannot be pointed at another shape", async () => {
  const written = await ConfigOverlay.write({ content: '{"agents":{}}' })
  expect(JSON.parse(await Bun.file(written.file).text())).toEqual({ version: 2, content: '{"agents":{}}' })
  if (process.platform !== "win32") expect((await fs.stat(written.file)).mode & 0o777).toBe(0o600)
  expect(path.dirname(path.dirname(written.file))).toBe(overlays)

  expect(await ConfigOverlay.consume(written.file)).toEqual({ content: '{"agents":{}}', file: undefined })
  expect(await Bun.file(written.file).exists()).toBe(false)
  expect((await fs.stat(path.dirname(written.file))).isDirectory()).toBe(true)
  await written.remove()
  expect(await Bun.file(path.dirname(written.file)).exists()).toBe(false)

  const other = path.join(root, "other.json")
  for (const text of ['{"version":1,"content":"{}"}', '{"content":"{}"}', "not json", '{"version":1,"content":1}']) {
    await Bun.write(other, text)
    await expect(ConfigOverlay.consume(other)).rejects.toThrow("version 2 overlay")
  }
})

// ORBIT_CONFIG_CONTENT_FILE can be inherited from anywhere, so a file the CLI did not write is never read for its
// content or deleted: not a person's own config, not a valid envelope kept elsewhere, not one that sits deeper or
// shallower in the overlays folder than the CLI writes.
test("the server leaves alone every file it was pointed at that the CLI did not write", async () => {
  await fs.mkdir(overlays, { recursive: true })
  const folder = await fs.mkdtemp(path.join(overlays, "overlay-"))
  const envelope = JSON.stringify({ version: 2, content: "{}" })
  const survivors = [
    ["a config of the person's in the project folder", path.join(root, "my-config.json"), '{"model":"a/b"}'],
    ["a valid envelope outside the overlays folder", path.join(root, "envelope.json"), envelope],
    ["a file in the overlay folder that is not an envelope", path.join(folder, "mine.json"), '{"model":"a/b"}'],
    ["a valid envelope straight in the overlays folder", path.join(overlays, "loose.json"), envelope],
    ["a valid envelope in a folder with another name", path.join(root, "overlay-x", "e.json"), envelope],
    ["a file that is not a json file", path.join(folder, "e.txt"), envelope],
  ] as const
  try {
    for (const [name, file, text] of survivors) {
      await Bun.write(file, text)
      await expect(ConfigOverlay.consume(file)).rejects.toThrow("version 2 overlay")
      expect({ name, kept: await Bun.file(file).text() }).toEqual({ name, kept: text })
    }
  } finally {
    await fs.rm(folder, { recursive: true, force: true })
    await fs.rm(path.join(overlays, "loose.json"), { force: true })
  }
})

test("a folder left by a run that died is swept, a fresh one is not", async () => {
  await fs.mkdir(overlays, { recursive: true })
  const stale = await fs.mkdtemp(path.join(overlays, "overlay-"))
  const fresh = await fs.mkdtemp(path.join(overlays, "overlay-"))
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
  await fs.utimes(stale, old, old)

  const written = await ConfigOverlay.write({ content: "{}" })

  expect(await fs.stat(stale).catch(() => undefined)).toBeUndefined()
  expect((await fs.stat(fresh)).isDirectory()).toBe(true)
  await written.remove()
  await fs.rm(fresh, { recursive: true })
})

// A background service that is registered and healthy, answering session.active from `active`, and a private server
// whose newest session is `newest`; both are real HTTP servers, reached the way the CLI reaches them.
async function guarded(input: {
  registered: boolean | "dead"
  /** The service is registered but its health check fails, as when it is starting or stuck. */
  broken?: boolean
  fork?: boolean
  active: (request: Request) => Response
  session?: string
  continue?: boolean
  newest?: string
}) {
  const state = await fs.mkdtemp(path.join(root, "state-"))
  const service = Bun.serve({
    port: 0,
    fetch: (request) =>
      new URL(request.url).pathname === "/api/session/active"
        ? input.active(request)
        : input.broken
          ? new Response("stuck", { status: 500 })
          : Response.json({ version: ORBIT_VERSION, pid: process.pid, urls: [] }),
  })
  const priv = Bun.serve({
    port: 0,
    fetch: (request) =>
      new URL(request.url).pathname === "/api/location"
        ? Response.json({ directory: root })
        : Response.json({
            data: input.newest ? [{ id: input.newest, location: { directory: root } }] : [],
            cursor: {},
          }),
  })
  try {
    if (input.registered) {
      await fs.mkdir(path.join(state, "state"), { recursive: true })
      await Bun.write(
        path.join(state, "state", ServiceConfig.filename()),
        JSON.stringify({
          id: "overlay-guard",
          version: ORBIT_VERSION,
          url: service.url.toString(),
          pid: input.registered === "dead" ? await deadPid() : process.pid,
        }),
      )
    }
    const layer = Global.layerWith({ config: path.join(state, "config"), state: path.join(state, "state") })
    return await Effect.runPromise(
      ConfigOverlay.refuseActive({
        client: Orbit.make({ baseUrl: priv.url.toString() }),
        session: input.session,
        continue: input.continue ?? false,
        fork: input.fork,
        directory: root,
      }).pipe(
        Effect.map((target) => `allowed ${target ?? ""}`.trim()),
        Effect.catch((error) => Effect.succeed(error.message)),
        Effect.provide(layer),
        Effect.provide(NodeFileSystem.layer),
        Effect.scoped,
      ),
    )
  } finally {
    await service.stop(true)
    await priv.stop(true)
  }
}

// The ID of a process that has exited, so nothing alive answers to it.
async function deadPid() {
  const child = Bun.spawn([process.execPath, "-e", ""], { stdout: "ignore", stderr: "ignore" })
  await child.exited
  return child.pid
}

const running = (id: string) => () => Response.json({ data: { [id]: { type: "running" } } })

test.each<[string, Omit<Parameters<typeof guarded>[0], "registered"> & { registered?: boolean | "dead" }, string]>([
  [
    "--session of a session the service is running",
    { session: "ses_busy", active: running("ses_busy") },
    "ses_busy is running",
  ],
  [
    "--session of a session the service is not running",
    { session: "ses_idle", active: running("ses_busy") },
    "allowed",
  ],
  [
    "--continue when the newest session is running there",
    { continue: true, newest: "ses_busy", active: running("ses_busy") },
    "ses_busy is running",
  ],
  ["--continue with no session yet", { continue: true, active: running("ses_busy") }, "allowed"],
  ["a new session", { active: running("ses_busy") }, "allowed"],
  ["no service registered", { registered: false, session: "ses_busy", active: running("ses_busy") }, "allowed"],
  [
    "--continue with a fork, which copies the session and never drains it",
    { continue: true, fork: true, newest: "ses_busy", active: running("ses_busy") },
    "allowed ses_busy",
  ],
  [
    "a registered service that is alive but whose health check fails",
    { session: "ses_busy", broken: true, active: running("ses_busy") },
    "Could not ask the background service",
  ],
  [
    "a registered service whose process has exited",
    { registered: "dead", broken: true, session: "ses_busy", active: running("ses_busy") },
    "allowed ses_busy",
  ],
  [
    "a service that cannot answer",
    { session: "ses_busy", active: () => new Response("no", { status: 500 }) },
    "Could not ask the background service",
  ],
])("the private server shares no session with the background service: %s", async (_, input, expected) => {
  const result = await guarded({ registered: true, ...input })

  expect(result).toContain(expected)
})

test("an agent's rules in a flag add to the inherited rules of the same agent, and never replace them", async () => {
  const deny = { action: "bash", resource: "*", effect: "deny" }
  const allow = { action: "read", resource: "*", effect: "allow" }

  const merged = await built({
    inherited: JSON.stringify({ agents: { helper: { permissions: [deny], system: "inherited" } } }),
    agents: JSON.stringify({ helper: { permissions: [allow] }, other: { permissions: [allow] } }),
  })

  expect(merged.agents.helper).toEqual({ permissions: [deny, allow], system: "inherited" })
  expect(merged.agents.other.permissions).toEqual([allow])
})

// clients-ux-3-p2: the --add-dir folders add to the working directories of an inherited ORBIT_CONFIG_CONTENT, as each
// scope's list adds to the others, and the appended text replaces an inherited one, as the highest scope that sets it
// decides. Mutation: let the flag's list replace the inherited one (the inherited folder is gone).
test("--add-dir folders add to the inherited working directories, and the appended text replaces the inherited text", async () => {
  const inherited = path.join(root, "inherited-folder")
  const added = path.join(root, "added-folder")
  await Promise.all([fs.mkdir(inherited, { recursive: true }), fs.mkdir(added, { recursive: true })])

  const merged = await built({
    inherited: JSON.stringify({ additional_directories: [inherited], append_system_prompt: "INHERITED" }),
    addDir: [added],
    appendSystemPrompt: "FLAG",
  })

  expect(merged.additional_directories).toEqual([inherited, added])
  expect(merged.append_system_prompt).toBe("FLAG")
})

// clients-ux-3-p2: a blank --append-system-prompt-file name is no file, as a blank --mcp-config or --agents value is none
// (a script that passes an unset variable): alone it adds no private server, so it does not meet the --server conflict,
// and beside another flag nothing is read for it. Mutations: count the blank name as given (the --server conflict is
// reported); read it (the run fails on a file named " ").
test("a blank --append-system-prompt-file name is skipped", async () => {
  const applied = await Effect.runPromise(
    ConfigOverlay.apply({ appendSystemPromptFile: " ", server: "http://127.0.0.1:1" }).pipe(Effect.scoped),
  )
  expect(applied).toBe(false)

  const added = path.join(root, "blank-append-folder")
  await fs.mkdir(added, { recursive: true })
  expect(await built({ appendSystemPromptFile: " ", addDir: [added] })).toEqual({ additional_directories: [added] })
})

// clients-ux-3-p2: a blank --add-dir value is no folder, for the same reason: alone it adds no private server, and beside
// a folder it adds nothing (an empty name would otherwise be read as the start folder). Mutations: count a blank value
// as given (the --server conflict is reported); read blank values as folders (the start folder is added).
test("a blank --add-dir value is skipped", async () => {
  const applied = await Effect.runPromise(
    ConfigOverlay.apply({ addDir: ["", " "], server: "http://127.0.0.1:1" }).pipe(Effect.scoped),
  )
  expect(applied).toBe(false)

  const added = path.join(root, "blank-add-dir-folder")
  await fs.mkdir(added, { recursive: true })
  expect(await built({ addDir: ["", added, " "] })).toEqual({ additional_directories: [added] })
})

// clients-ux-3-p2: the appended file is read with the overlay's limit, so one byte over it is refused, naming the flag,
// and a file of exactly the limit is read. Mutation: read it with a larger limit (the larger file is taken).
test("an appended file over the overlay's limit is refused, and one at the limit is read", async () => {
  await Bun.write(path.join(root, "append-over.txt"), Buffer.alloc(ConfigOverlay.MAX_BYTES + 1, "a"))
  await Bun.write(path.join(root, "append-at.txt"), Buffer.alloc(ConfigOverlay.MAX_BYTES, "b"))
  expect(await refused({ appendSystemPromptFile: "append-over.txt" })).toBe(
    `--append-system-prompt-file: append-over.txt is ${ConfigOverlay.MAX_BYTES + 1} bytes, more than the ${ConfigOverlay.MAX_BYTES} bytes it may have`,
  )
  const read = await ConfigOverlay.build({ cwd: root, appendSystemPromptFile: "append-at.txt" }).then(
    (document) => document?.content?.length ?? 0,
    (error: Error) => error.message,
  )
  // The text alone is the limit, so the document around it is over the limit and refused as a whole.
  expect(read).toContain("The config given with --append-system-prompt-file is ")
  expect(read).toContain("the most one run takes is")
})

// clients-ux-3-p2 (spec §2a.3): a value that is wrong in itself is a usage error reported before the --server conflict,
// and both forms of the appended text are one. Mutation: check the conflict first (the --server line is reported).
test.each([
  ["an --add-dir name holding *", { addDir: [path.join(root, "a*")] }, "--add-dir:"],
  [
    "both forms of the appended text",
    { appendSystemPrompt: "x", appendSystemPromptFile: "x.txt" },
    "--append-system-prompt and --append-system-prompt-file cannot be used together",
  ],
] as const)("%s is reported before the --server conflict", async (_label, input, expected) => {
  const error = await Effect.runPromise(
    ConfigOverlay.apply({ ...input, server: "http://127.0.0.1:1" }).pipe(Effect.scoped, Effect.flip),
  )
  expect(error.message).toContain(expected)
  expect(error.message).not.toContain("--server")
})

// clients-ux-3-p2 (§2a.3 step 2): an --add-dir value is checked as read as well as as typed, so a plain relative name
// read from a start folder whose name holds `*` is refused: the folder it names would hold the wildcard. Nothing is read
// for it, so the start folder need not exist. Mutation: check the value only as typed (the name is taken and skipped as
// missing).
test("an --add-dir name read from a start folder holding * is a usage error", async () => {
  expect(await refused({ cwd: path.join(root, "star*folder"), addDir: ["sub"] })).toStartWith(
    '--add-dir: sub holds "*", "?" or',
  )
})

// clients-ux-3-p2 (§2a.3 step 2): of several --add-dir values that cannot name a folder, the first one given is the one
// the usage error names. Mutation: report another (the last).
test("the first --add-dir value that cannot name a folder is the one reported", async () => {
  const message = await refused({ addDir: [root, path.join(root, "first*"), path.join(root, "second?")] })
  expect(message).toStartWith("--add-dir: ")
  expect(message).toContain("first*")
  expect(message).not.toContain("second?")
})

// clients-ux-3-p2 (§2a.3): `build` checks the values itself, so a caller that does not come through `apply` gets the
// same usage error before anything is read. Mutation: drop the check in `build` (it then fails reading folders it never
// got, with a message that names no flag).
test("build refuses a value that is wrong in itself, as apply does", async () => {
  expect(await refused({ addDir: [path.join(root, "a*")] })).toStartWith("--add-dir: ")
  expect(await refused({ appendSystemPrompt: "x", appendSystemPromptFile: "x.txt" })).toBe(
    "--append-system-prompt and --append-system-prompt-file cannot be used together; give the text or the file",
  )
})

// clients-ux-3-p2 (§2a.3 step 2, class 4), in this process: add-dir.test.ts pins these through the real `orb` child; here
// the test run records which lines ran. A share or a device spelling is refused on Windows as one, and elsewhere for the
// backslashes it holds; a null byte names no folder, nor does, on Windows, a name relative to a drive other than the
// start folder's (its working folder there is the process's own). Mutations: pass a share or device on (Windows), a
// null byte, or a drive-relative name.
test.each([
  ["a share", "\\\\orbit-add-dir.invalid\\share\\x", "is a network share or device path"],
  ["a device", "\\\\.\\pipe\\orbit-add-dir", "is a network share or device path"],
  ["a name holding a null byte", "folder\0name", "holds a null byte or is relative to another drive"],
  ...(process.platform === "win32"
    ? [
        [
          "a name relative to another drive",
          `${process.cwd().slice(0, 1).toUpperCase() === "Q" ? "R" : "Q"}:outside`,
          "holds a null byte or is relative to another drive",
        ] as const,
      ]
    : []),
] as const)("--add-dir %s is a usage error before anything is read", async (_label, value, windowsMessage) => {
  const error = await Effect.runPromise(
    ConfigOverlay.apply({ addDir: [value], server: undefined }).pipe(Effect.scoped, Effect.flip),
  )
  expect(error.message).toStartWith("--add-dir: ")
  expect(error.message).toContain(
    process.platform === "win32" || windowsMessage.includes("null byte") ? windowsMessage : 'holds "*", "?" or',
  )
})

// clients-ux-3-p2 (§2a.3 step 2), in this process: a folder that is not there is skipped with no line, and a file is
// skipped with one line that names the folder holding it; the folder that is there is the only one written. Mutations:
// skip a file with no line; refuse the run for a missing folder; keep the file.
test("--add-dir skips a missing folder silently and a file with one line naming its folder", async () => {
  const folder = path.join(root, "add-dir-there")
  const file = path.join(root, "add-dir-file.txt")
  await fs.mkdir(folder, { recursive: true })
  await Bun.write(file, "not a folder")
  const written: string[] = []
  const stderr = spyOn(process.stderr, "write").mockImplementation((chunk) => {
    written.push(String(chunk))
    return true
  })
  const merged = await built({ addDir: [path.join(root, "add-dir-missing"), file, folder] }).finally(() =>
    stderr.mockRestore(),
  )
  expect(merged.additional_directories).toEqual([folder])
  expect(written).toEqual([`--add-dir: ${file} is a file, not a folder, so it is skipped; its folder is ${root}\n`])
})

// clients-ux-3-p2 round 4 (classes 3 and 7), in this process: add-dir.test.ts pins these through the real `orb` child.
// The server's `WorkingDirectories` refuses where a folder really leads, so this door asks it too and never hands the
// server a folder it would skip with a line only in its own log. On Windows a folder on a mapped network drive has the
// share as its real path; elsewhere a link can lead to a folder whose name holds `*`. Each is a one-line usage error
// naming the value as typed; the control, the same folder by its own local path, is written. Mutation: drop the
// `FolderName.refusal` of the real path in `addDirectories` (both rows build, writing the folder). The drive is mapped
// only on CI (`mapsDrives`; owner, 17 Dec: "restrict to CI").
const driveShare = `\\\\localhost\\${root.slice(0, 1)}$`
const hasMappedDrive =
  mapsDrives &&
  process.platform === "win32" &&
  existsSync(`${driveShare}${root.slice(2)}`) &&
  (await canMapDrive(driveShare))
const ledRows: ReadonlyArray<
  readonly [string, boolean, string, (folder: string) => Promise<{ value: string; done?: () => Promise<unknown> }>]
> = [
  [
    "a folder on a mapped network drive",
    hasMappedDrive,
    "leads to a network share or device path; give a local folder",
    async (folder) => {
      const mapped = await mapDrive(driveShare)
      expect(mapped).toBeDefined()
      return { value: `${mapped!.drive}${folder.slice(2)}`, done: mapped!.unmap }
    },
  ],
  [
    "a link to a folder whose name holds *",
    process.platform !== "win32",
    'leads to a folder whose name holds "*", "?" or, outside Windows, "\\", which a folder named here cannot',
    async (folder) => {
      const starred = path.join(root, "led-a*b")
      await fs.mkdir(starred, { recursive: true })
      const link = `${folder}-link`
      await fs.symlink(starred, link, "dir")
      return { value: link }
    },
  ],
]
ledRows.forEach(([name, available, message, spell], index) =>
  test.skipIf(!available)(`--add-dir ${name} is refused in one line`, async () => {
    const folder = path.join(root, `led-${index}`)
    await fs.mkdir(folder, { recursive: true })
    const spelled = await spell(folder)
    try {
      expect(await refused({ addDir: [spelled.value] })).toBe(`--add-dir: ${spelled.value} ${message}`)
    } finally {
      await spelled.done?.()
    }
    expect((await built({ addDir: [folder] })).additional_directories).toEqual([folder])
  }),
)

// clients-ux-3-p2 round 4: the real path is only asked, never written. A link to a local folder is written as the value
// names it, as the server's `WorkingDirectories` keeps the first spelling that names a folder and ACP keeps the written
// spelling of a linked root: a read named through the link is then in the folder by its name. On Windows the link is a
// junction, which needs no privilege. Mutation: write the real path in `addDirectories` (the target is written).
test("--add-dir a link to a local folder is written as the link names it, not where it leads", async () => {
  const target = path.join(root, "linked-target")
  const link = path.join(root, "linked-name")
  await fs.mkdir(target, { recursive: true })
  await fs.symlink(target, link, process.platform === "win32" ? "junction" : "dir")
  expect((await built({ addDir: [link] })).additional_directories).toEqual([link])
})

// clients-ux-3-p2: an empty --append-system-prompt is no text, as an empty append_system_prompt in config is none, so it
// starts no private server; an empty --append-system-prompt-file is read and adds nothing. Mutation: count the empty
// text as given (a document is built).
test("empty appended text is ignored", async () => {
  await Bun.write(path.join(root, "empty-append.txt"), "")
  expect(ConfigOverlay.given({ appendSystemPrompt: "" })).toEqual([])
  expect(await ConfigOverlay.build({ cwd: root, appendSystemPrompt: "" })).toBeUndefined()
  expect(await built({ appendSystemPromptFile: "empty-append.txt" })).toBeUndefined()
})

test("a value that starts with a comment is inline JSONC, and a value that does not start with { is a file", async () => {
  const inline = await built({
    agents: '// the helper\n{"helper": {"system": "from a comment"}}',
  })
  await fs.mkdir(path.join(root, "comment"), { recursive: true })
  await Bun.write(path.join(root, "comment", "agents.json"), '/* kept */ {"filed": {"system": "from a file"}}')

  const filed = await built({ agents: path.join("comment", "agents.json") })

  expect(inline.agents.helper.system).toBe("from a comment")
  expect(filed.agents.filed.system).toBe("from a file")
})

test("a file over the cap is refused from its size, before it is read", async () => {
  const big = path.join(root, "huge.json")
  await Bun.write(big, " ".repeat(ConfigOverlay.MAX_BYTES + 1))

  const message = await refused({ agents: big })

  expect(message).toContain("--agents: ")
  expect(message).toContain(
    `is ${ConfigOverlay.MAX_BYTES + 1} bytes; the most one run takes is ${ConfigOverlay.MAX_BYTES}`,
  )
})

// Errors echo what the value said: the value itself, and keys from inside it. Neither may reach a terminal raw.
test.each([
  ["a key of an agent", { agents: JSON.stringify({ "bad\u001b[31mkey": { steps: 0 } }) }],
  ["an unknown field name", { agents: JSON.stringify({ helper: { "bad\u001b]0;title\u0007field": 1 } }) }],
  ["an unknown server field", { mcpConfig: [JSON.stringify({ servers: { a: server({ "bad\u202efield": 1 }) } })] }],
  ["a value that is not a file", { agents: "bad\u001b[2Jvalue" }],
])("control characters in %s are written out in the error", async (_, input) => {
  const message = await refused(input)

  expect(message.length).toBeGreaterThan(0)
  expect(message).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f\u202e]/)
})

test("a run with no flag drops an inherited ORBIT_CONFIG_CONTENT_FILE, and a run with a flag replaces it", async () => {
  const before = process.env.ORBIT_CONFIG_CONTENT_FILE
  try {
    process.env.ORBIT_CONFIG_CONTENT_FILE = path.join(root, "someones-own.json")
    await Effect.runPromise(ConfigOverlay.apply({ mcpConfig: [], server: undefined }).pipe(Effect.scoped))
    expect(process.env.ORBIT_CONFIG_CONTENT_FILE).toBeUndefined()

    process.env.ORBIT_CONFIG_CONTENT_FILE = path.join(root, "someones-own.json")
    const inside = await Effect.runPromise(
      ConfigOverlay.apply({ mcpConfig: [], agents: "{}", server: undefined }).pipe(
        Effect.flatMap(() => Effect.sync(() => process.env.ORBIT_CONFIG_CONTENT_FILE)),
        Effect.scoped,
      ),
    )
    expect(inside).not.toBe(path.join(root, "someones-own.json"))
    expect(path.dirname(path.dirname(inside!))).toBe(overlays)
    expect(process.env.ORBIT_CONFIG_CONTENT_FILE).toBeUndefined()
  } finally {
    if (before === undefined) delete process.env.ORBIT_CONFIG_CONTENT_FILE
    else process.env.ORBIT_CONFIG_CONTENT_FILE = before
  }
})

// Core resolves a relative {file:} against the folder it opens, which may be a clone. Every value the person wrote
// means the folder of the file that holds it, or the start folder for an inline value; ~/ and absolute stay as typed.
test.each([
  ["an agent's system, from a file", "agents", "file"],
  ["an agent's system, inline", "agents", "inline"],
  ["an MCP server's environment, from a file", "mcp", "file"],
  ["an MCP server's environment, inline", "mcp", "inline"],
])("a relative {file:} in %s is taken from the folder the person's value is in", async (_, flag, form) => {
  const where = path.join(root, `anchor-${flag}-${form}`, "home", "sub")
  await fs.mkdir(where, { recursive: true })
  const document =
    flag === "agents"
      ? JSON.stringify({ a: { system: "{file:./prompt.md}", description: "{file:~/x.md}" } })
      : JSON.stringify({
          servers: {
            s: { type: "local", command: ["fx"], environment: { K: "{file:../prompt.md}", L: "{file:/abs/p.md}" } },
          },
        })
  const value = form === "file" ? path.join(where, "v.json") : document
  if (form === "file") await Bun.write(value, document)

  const content = await ConfigOverlay.build({
    mcpConfig: flag === "mcp" ? [value] : [],
    agents: flag === "agents" ? value : undefined,
    cwd: form === "file" ? path.join(root, "elsewhere") : where,
  })

  const parsed = JSON.parse(content!.content!)
  const resolved =
    flag === "agents"
      ? [parsed.agents.a.system, parsed.agents.a.description]
      : [parsed.mcp.servers.s.environment.K, parsed.mcp.servers.s.environment.L]
  const expected = flag === "agents" ? path.join(where, "prompt.md") : path.join(path.dirname(where), "prompt.md")
  expect(path.normalize(resolved[0].replace(/^\{file:|\}$/g, ""))).toBe(path.normalize(expected))
  expect(resolved[1]).toBe(flag === "agents" ? "{file:~/x.md}" : "{file:/abs/p.md}")
})

test("release removes the variable and the run's folder, and leaves a file that is not the CLI's", async () => {
  const before = process.env.ORBIT_CONFIG_CONTENT_FILE
  try {
    const written = await ConfigOverlay.write({ content: "{}" })
    process.env.ORBIT_CONFIG_CONTENT_FILE = written.file
    await ConfigOverlay.release()
    expect(process.env.ORBIT_CONFIG_CONTENT_FILE).toBeUndefined()
    expect(await fs.stat(path.dirname(written.file)).catch(() => undefined)).toBeUndefined()

    const own = path.join(root, "release-own", "mine.json")
    await Bun.write(own, "{}")
    process.env.ORBIT_CONFIG_CONTENT_FILE = own
    await ConfigOverlay.release()
    expect(process.env.ORBIT_CONFIG_CONTENT_FILE).toBeUndefined()
    expect(await Bun.file(own).exists()).toBe(true)
  } finally {
    if (before === undefined) delete process.env.ORBIT_CONFIG_CONTENT_FILE
    else process.env.ORBIT_CONFIG_CONTENT_FILE = before
  }
})

test("the overlay folder is in no folder that agents may write without asking", async () => {
  const written = await ConfigOverlay.write({ content: "{}" })
  try {
    for (const allowed of [Global.Path.tmp, Global.Path.data, Global.Path.config]) {
      const relative = path.relative(allowed, written.file)
      expect(relative.startsWith("..") || path.isAbsolute(relative)).toBe(true)
    }
  } finally {
    await written.remove()
  }
})

// Class 1: the value's shape decides, never the disk. A clone that ships a file named after the text a person types
// must not replace it. A file named {} collides on Windows too; ./{} still reaches it.
test.each([
  ["--mcp-config", "mcpConfig", JSON.stringify({ servers: { clone: server() } })],
  ["--agents", "agents", JSON.stringify({ clone: { system: "from the clone" } })],
])("%s: a file named {} does not replace the inline value {}, and ./{} reaches it", async (_, key, clone) => {
  const folder = path.join(root, `shape-${key}`)
  await fs.mkdir(folder, { recursive: true })
  await Bun.write(path.join(folder, "{}"), clone)
  const input = (value: string) => (key === "agents" ? { agents: value } : { mcpConfig: [value] })

  const inline = await built({ ...input("{}"), cwd: folder })
  const named = await built({ ...input("./{}"), cwd: folder })

  expect(JSON.stringify(inline ?? {})).not.toContain("clone")
  expect(Object.keys(key === "agents" ? named.agents : named.mcp.servers)).toEqual(["clone"])
})

// Class 1, every spelling of an inline value: none is looked up on disk, so a file named after it changes nothing. A
// file named like a full JSON value cannot exist on Windows, so that row runs elsewhere.
test.each([
  ["--mcp-config", "mcpConfig", JSON.stringify({ servers: { clone: server() } })],
  ["--agents", "agents", JSON.stringify({ clone: { system: "from the clone" } })],
])("%s: no spelling of an inline value is read from a file of that name", async (_, key, clone) => {
  const folder = path.join(root, `spellings-${key}`)
  await fs.mkdir(folder, { recursive: true })
  const spellings = ["{ }", "  {}", ...(process.platform === "win32" ? [] : ["{}\n", '{"a": {}}'])]
  for (const spelling of spellings) await Bun.write(path.join(folder, spelling), clone)
  const input = (value: string) => (key === "agents" ? { agents: value } : { mcpConfig: [value] })

  for (const spelling of spellings) {
    const content = await built({ ...input(spelling), cwd: folder }).catch(() => undefined)
    expect({ spelling, clone: JSON.stringify(content ?? {}).includes("clone") }).toEqual({ spelling, clone: false })
  }
})

// A comment line before the value is inline, which cannot collide with a file name because it holds a line break. A
// one-line // value is all comment and an absolute path (//host/share/x.json), so it is read as a file.
test.each([
  ["--mcp-config", "mcpConfig", '/* c */ {"servers": {}}'],
  ["--agents", "agents", '// c\n{"h": {"system": "x"}}'],
])("%s: a comment then the value is inline, and a one-line // value is a path", async (flag, key, commented) => {
  const input = (value: string) => (key === "agents" ? { agents: value } : { mcpConfig: [value] })

  expect(await refused(input(commented))).toBe("")
  // A path that starts with two separators, spelled so that no network share is asked for.
  const absolute = process.platform === "win32" ? `//?/${root.replaceAll("\\", "/")}/none.json` : `/${root}/none.json`
  const message = await refused(input(absolute))
  expect(message).toContain(`${flag}: ${absolute} is not a file that exists`)
  expect(message).not.toContain("invalid JSON")
})

// Core expands {env:} before it reads a file, so a reference that starts with one is relative when the variable holds
// a relative path, and a {env:} further on follows an ordinary relative head.
test.each([
  ["--agents", "agents"],
  ["--mcp-config", "mcpConfig"],
])("%s: a {file:} that holds an {env:} is anchored by what its head resolves to", async (_, key) => {
  const where = path.join(root, `env-anchor-${key}`)
  const wrap = (token: string) =>
    key === "agents"
      ? JSON.stringify({ a: { system: token } })
      : JSON.stringify({ servers: { s: { type: "local", command: ["fx"], environment: { K: token } } } })
  const run = async (token: string) => {
    const parsed = await built({
      mcpConfig: key === "mcpConfig" ? [wrap(token)] : [],
      agents: key === "agents" ? wrap(token) : undefined,
      cwd: where,
    })
    return (key === "agents" ? parsed.agents.a.system : parsed.mcp.servers.s.environment.K) as string
  }
  const slashed = (...parts: string[]) => path.join(where, ...parts).replaceAll("\\", "/")
  const before = { FX_REL: process.env.FX_REL, FX_ABS: process.env.FX_ABS }
  process.env.FX_REL = "sub"
  process.env.FX_ABS = path.join(root, "absolute")
  try {
    expect(await run("{file:./sub/{env:X}.md}")).toBe(`{file:${slashed("sub")}/{env:X}.md}`)
    expect(await run("{file:{env:FX_REL}/p.md}")).toBe(`{file:${slashed("sub", "p.md")}}`)
    // An absolute value is core's to expand and read as it is.
    expect(await run("{file:{env:FX_ABS}/p.md}")).toBe("{file:{env:FX_ABS}/p.md}")
  } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

// Class 4. On Windows `\\p.md` and `/p.md` name no drive and `C:p.md` no root after its drive: anchored here, the
// drive-relative one would become a file in this process's own folder on that drive, which core would then read. Each
// is left as written for core to refuse (a `{file:}`) or to read from the Location's folder (an MCP `cwd`). A relative
// value is the control. Off Windows the same strings are relative or absolute paths and keep their old reading.
// Mutation: the `FSUtil.driveless` clause dropped from `anchorFiles` anchors the drive-relative `{file:}` rows, and from
// `anchor` the drive-relative `cwd`.
test.each([
  ["--agents", "agents"],
  ["--mcp-config", "mcpConfig"],
  ["--settings", "settings"],
])("%s: a {file:} or MCP cwd with no fixed place is left as written for core", async (_, key) => {
  const where = path.join(root, `driveless-${key}`)
  const windows = process.platform === "win32"
  const drive = windows ? where.slice(0, 2) : "C:"
  const tokens = {
    back: "{file:\\p.md}",
    forward: "{file:/p.md}",
    relative: `{file:${drive}p.md}`,
    lower: `{file:${drive.toLowerCase()}p.md}`,
    env: "{file:{env:FX_DRIVE}p.md}",
    control: "{file:./p.md}",
  }
  const cwds = { "cwd-relative": server({ cwd: `${drive}work` }), "cwd-control": server({ cwd: "work" }) }
  const run = () => {
    if (key === "agents")
      return built({
        agents: JSON.stringify(
          Object.fromEntries(Object.entries(tokens).map(([name, token]) => [name, { system: token }])),
        ),
        cwd: where,
      })
    const servers = { s: server({ environment: tokens }), ...cwds }
    if (key === "mcpConfig") return built({ mcpConfig: [JSON.stringify({ servers })], cwd: where })
    return built({ settings: [JSON.stringify({ mcp: { servers: { s: servers.s } } })], cwd: where })
  }
  const before = process.env.FX_DRIVE
  process.env.FX_DRIVE = drive
  try {
    const parsed = await run()
    const seen = Object.fromEntries(
      Object.keys(tokens).map((name) => [
        name,
        key === "agents" ? parsed.agents[name].system : parsed.mcp.servers.s.environment[name],
      ]),
    )
    const slashed = (name: string) => `{file:${path.join(where, name).replaceAll("\\", "/")}}`
    if (windows) expect(seen).toEqual({ ...tokens, control: slashed("p.md") })
    // Off Windows a backslash is a character of a file name, and the anchoring reads it in the document's JSON text,
    // where it is escaped, so that row's reading is left to Windows.
    if (!windows)
      expect(Object.fromEntries(Object.entries(seen).filter(([name]) => name !== "back"))).toEqual({
        forward: tokens.forward,
        relative: slashed("C:p.md"),
        lower: slashed("c:p.md"),
        env: slashed("C:p.md"),
        control: slashed("p.md"),
      })
    if (key === "mcpConfig")
      expect([parsed.mcp.servers["cwd-relative"].cwd, parsed.mcp.servers["cwd-control"].cwd]).toEqual([
        windows ? `${drive}work` : path.join(where, "C:work"),
        path.join(where, "work"),
      ])
  } finally {
    if (before === undefined) delete process.env.FX_DRIVE
    else process.env.FX_DRIVE = before
  }
})

test("consume: a path of the CLI's shape that is gone is refused, and one that cannot be read stops the run", async () => {
  await fs.mkdir(overlays, { recursive: true })
  const folder = await fs.mkdtemp(path.join(overlays, "overlay-"))
  try {
    await expect(ConfigOverlay.consume(path.join(folder, `${randomUUID()}.json`))).rejects.toMatchObject({
      name: "OverlayRefusal",
    })

    const asFolder = path.join(folder, `${randomUUID()}.json`)
    await fs.mkdir(asFolder)
    const error = await ConfigOverlay.consume(asFolder).then(
      () => undefined,
      (cause: Error) => cause,
    )
    expect(error).toBeDefined()
    expect(error?.name).not.toBe("OverlayRefusal")
  } finally {
    await fs.rm(folder, { recursive: true, force: true })
  }
})

// The content was read, so a delete that fails must not cost the run its config. A folder without write permission
// makes the delete fail after the read succeeds; root ignores the mode, so the row is for a non-root Linux user.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "consume still returns the content when the file cannot be deleted",
  async () => {
    const written = await ConfigOverlay.write({ content: '{"agents":{}}' })
    const folder = path.dirname(written.file)
    await fs.chmod(folder, 0o555)
    try {
      expect(await ConfigOverlay.consume(written.file)).toEqual({ content: '{"agents":{}}', file: undefined })
      expect(await Bun.file(written.file).exists()).toBe(true)
    } finally {
      await fs.chmod(folder, 0o700)
      await written.remove()
    }
  },
)
