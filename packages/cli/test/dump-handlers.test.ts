import { NodeFileSystem } from "@effect/platform-node"
import { Global } from "@orbit/util/global"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Npm } from "@orbit/util/npm"
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test"
import { Cause, Effect, Exit, Layer, Option } from "effect"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import api from "../src/commands/handlers/api"
import authImport from "../src/commands/handlers/auth/import"
import authList from "../src/commands/handlers/auth/list"
import authLogin from "../src/commands/handlers/auth/login"
import authLogout from "../src/commands/handlers/auth/logout"
import authSwitch from "../src/commands/handlers/auth/switch"
import debugAgents from "../src/commands/handlers/debug/agents"
import authExport from "../src/commands/handlers/auth/export"
import debugConfig from "../src/commands/handlers/debug/config"
import mcpList from "../src/commands/handlers/mcp/list"
import models from "../src/commands/handlers/models"
import pluginCheck from "../src/commands/handlers/plugin/check"
import pluginList, { format } from "../src/commands/handlers/plugin/list"
import pluginUpdate from "../src/commands/handlers/plugin/update"
import sessionDelete from "../src/commands/handlers/session/delete"
import sessionExport from "../src/commands/handlers/session/export"
import sessionList from "../src/commands/handlers/session/list"
import stats from "../src/commands/handlers/stats"
import { Config } from "../src/config"
import { ServerConnection } from "../src/services/server-connection"
import { ServiceConfig } from "../src/services/service-config"
import { ORBIT_VERSION } from "../src/version"
import { removeTree } from "../../core/test/fixture/remove-tree"

// `orb debug config`, `orb session export`, `orb stats --json` and `orb auth export` print the JSON of what a server
// holds, which a repository file or the model chose (class 9). `print-output.test.ts` and `debug-config.test.ts` run
// each as a separate process, which no coverage run sees into; these run the same handlers in this process against a
// server that answers with a set-title sequence, a C1 control sequence, DEL and a right-to-left override, and read the
// bytes each one wrote. A plain value beside the hostile one is the control that shows the answer reached the output.
const hostile = "e\u001b]0;pwned\u0007\u009b31m\u007f\u202eend"
// An integration name is shown beside the label, so it gets its own marker.
const integrationName = "i\u001b]0;integration\u0007"
const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "orbit-dump-handlers-")))
const answers = new Map<string, unknown>([
  ["/api/config", [{ scope: "flag", info: { username: hostile, shell: "plain-shell" } }]],
  [
    "/api/experimental/session/ses_dump/export",
    { data: { info: { id: "ses_dump", title: hostile }, messages: [{ text: "plain-text" }] } },
  ],
  [
    "/api/experimental/session/stats",
    { data: { sessions: 1, tools: { usage: [{ name: hostile }, { name: "plain" }] } } },
  ],
  [
    "/api/agent",
    {
      data: [
        { id: "b", description: hostile },
        { id: "a", description: "plain" },
      ],
    },
  ],
  ["/api/model/default", { data: {} }],
  [
    "/api/integration",
    {
      data: [
        { id: "dump", name: integrationName, connections: [{ type: "credential", id: "cred_dump", label: hostile }] },
      ],
    },
  ],
  // A plugin whose ID a package chose, which failed its check and has an update, beside a plain one.
  [
    "/api/plugin",
    {
      data: [
        {
          id: hostile,
          source: { type: "package", target: `hostile-plugin${hostile}`, version: hostile },
          state: { status: "loaded" },
        },
        {
          id: "plain-plugin",
          source: { type: "package", target: "plain-plugin", version: "1.0.0" },
          state: { status: "loaded" },
        },
      ],
    },
  ],
  [
    "/api/plugin/check",
    {
      data: [
        {
          id: hostile,
          source: { type: "package", target: "hostile-plugin", version: hostile, outdated: true },
          state: { status: "failed", error: hostile },
        },
        {
          id: "plain-plugin",
          source: { type: "package", target: "plain-plugin", version: "1.0.0", outdated: true },
          state: { status: "loaded" },
        },
      ],
    },
  ],
  [
    "/api/mcp",
    {
      data: [
        { name: hostile, status: { status: "failed", error: hostile } },
        { name: "plain-server", status: { status: "connected" } },
      ],
    },
  ],
  [
    "/api/model",
    {
      data: [
        { providerID: "p", id: hostile },
        { providerID: "p", id: "plain-model" },
      ],
    },
  ],
  ["/api/raw", { text: hostile, plain: "plain-answer" }],
  [
    "/api/credential",
    {
      data: [
        { id: "cred_dump", label: hostile },
        { id: "cred_plain", label: "plain" },
      ],
    },
  ],
])
const decided = new Map<string, { directory: string; trusted: boolean }>()
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === "/api/info") return Response.json({ version: ORBIT_VERSION, pid: process.pid })
    // The folder the server decided trust for, for a folder a test names; for any other it answers as a server older than
    // workspace trust, which has no such route.
    if (url.pathname === "/api/location/trust") {
      const asked = url.searchParams.get("location[directory]") ?? ""
      const status = decided.get(asked)
      if (status === undefined) return new Response("not found", { status: 404 })
      return Response.json({ ...status, persistent: false, withheld: [] })
    }
    // The update of the plain plugin fails with the hostile text as its message; the other one is updated.
    if (url.pathname === "/api/plugin/update")
      return request.json().then((body: { targets: string[] }) =>
        body.targets.includes("plain-plugin")
          ? Response.json(
              {
                message: `first line
${hostile}`,
              },
              { status: 400 },
            )
          : new Response(null, { status: 204 }),
      )
    const answer = answers.get(url.pathname)
    return answer === undefined ? new Response("not found", { status: 404 }) : Response.json(answer)
  },
})
// A server that refuses every request with the hostile text as its message, which the client hands on as the error's
// message, so each command prints it as its error line.
const failing = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    if (new URL(request.url).pathname === "/api/info")
      return Response.json({ version: ORBIT_VERSION, pid: process.pid })
    return Response.json({ message: `first line\n${hostile}` }, { status: 400 })
  },
})

// A server that reports its version as the hostile text and answers every other request with status 418, whose reason
// phrase carries a C1 control and a right-to-left override: bytes a server can put there that Bun's own server does
// not send, so this one writes its responses itself.
const reason = "teapot\u009b31m\u202eend"
const raw = Bun.listen({
  hostname: "127.0.0.1",
  port: 0,
  socket: {
    data(socket, data) {
      const info = data.toString().startsWith("GET /api/info")
      const content = Buffer.from(
        JSON.stringify(info ? { version: hostile, pid: process.pid } : { text: hostile, plain: "plain-answer" }),
      )
      socket.write(
        Buffer.concat([
          Buffer.from(info ? "HTTP/1.1 200 OK" : `HTTP/1.1 418 ${reason}`, "utf8"),
          Buffer.from(
            `\r\ncontent-type: application/json\r\ncontent-length: ${content.length}\r\nconnection: close\r\n\r\n`,
          ),
          content,
        ]),
      )
      socket.end()
    },
  },
})

beforeAll(async () => {
  // `orb debug config` finds the background service by its registration file, which this one points at the server above.
  await fs.mkdir(path.join(root, "state"), { recursive: true })
  await Bun.write(
    path.join(root, "state", ServiceConfig.filename()),
    JSON.stringify({ url: server.url.origin, pid: process.pid, version: ORBIT_VERSION }),
  )
})

afterAll(async () => {
  await server.stop(true)
  await failing.stop(true)
  raw.stop(true)
  await removeTree(root)
})

const connection = { server: Option.some(server.url.origin), standalone: false, trust: false }
const folders = { config: path.join(root, "config"), state: path.join(root, "state") }

// What a command wrote to stdout and to stderr.
const captured = async (effect: Effect.Effect<unknown, unknown, Global.Service>) => {
  const chunks = { out: [] as string[], err: [] as string[] }
  const out = spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    chunks.out.push(String(chunk))
    return true
  })
  const err = spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    chunks.err.push(String(chunk))
    return true
  })
  const exit = await Effect.runPromiseExit(
    effect.pipe(Effect.scoped, Effect.provide(Global.layerWith(folders)), Effect.provide(NodeFileSystem.layer)),
  ).finally(() => {
    out.mockRestore()
    err.mockRestore()
  })
  if (Exit.isFailure(exit)) throw Cause.squash(exit.cause)
  return { out: chunks.out.join(""), err: chunks.err.join("") }
}

const written = async (
  effect: Effect.Effect<unknown, unknown, Global.Service>,
  stream: NodeJS.WriteStream = process.stdout,
) => {
  const output = await captured(effect)
  return stream === process.stderr ? output.err : output.out
}

// Every string that a JSON value holds, at any depth.
const strings = (value: unknown): string[] => {
  if (typeof value === "string") return [value]
  if (value === null || typeof value !== "object") return []
  return Object.values(value).flatMap(strings)
}

const statsInput = {
  ...connection,
  days: Option.none(),
  year: Option.none(),
  all: true,
  project: Option.none(),
  models: false,
  tools: false,
  cost: false,
  full: false,
  json: true,
  limit: 5,
}

const dumps = [
  { command: "orb debug config", plain: "plain-shell", run: () => debugConfig({ settings: [] }) },
  {
    command: "orb session export",
    plain: "plain-text",
    run: () => sessionExport({ ...connection, session: Option.some("ses_dump"), sanitize: false }),
  },
  { command: "orb stats --json", plain: "plain", run: () => stats(statsInput) },
  { command: "orb auth export", plain: "plain", run: () => authExport({ ...connection, target: Option.none() }) },
]

test.each(dumps)("$command writes a hostile value out as JSON that parses back to it", async (row) => {
  const output = await written(row.run() as Effect.Effect<unknown, unknown, Global.Service>)

  expect(output.split(/\r?\n/).filter((line) => /\p{C}/u.test(line))).toEqual([])
  expect(strings(JSON.parse(output))).toContain(row.plain)
  expect(strings(JSON.parse(output))).toContain(hostile)
})

test("orb debug agents writes a hostile description out as JSON that parses back to it", async () => {
  const output = await written(debugAgents({}) as Effect.Effect<unknown, unknown, Global.Service>)

  expect(output.split(/\r?\n/).filter((line) => /\p{C}/u.test(line))).toEqual([])
  expect(strings(JSON.parse(output))).toContain("plain")
  expect(strings(JSON.parse(output))).toContain(hostile)
})

test.each([
  { command: "orb auth list --format json", format: "json" as const },
  { command: "orb auth list", format: "default" as const },
])("$command writes a hostile credential label with no control character", async (row) => {
  const output = await written(
    authList({ ...connection, format: row.format }) as Effect.Effect<unknown, unknown, Global.Service>,
  )

  expect(output.split(/\r?\n/).filter((line) => /\p{C}/u.test(line))).toEqual([])
  if (row.format === "json") {
    expect(strings(JSON.parse(output))).toContain(hostile)
    expect(strings(JSON.parse(output))).toContain(integrationName)
    return
  }
  expect(output).toContain("\\x1b]0;pwned")
  expect(output).toContain("\\x1b]0;integration")
})

// Every command that prints its failure as one error line goes through `printError`, and every interactive command's
// failure goes through Clack's `log.error`: both write the server's message out, keeping its line break (class 9).
const refused = { server: Option.some(failing.url.origin), standalone: false, trust: false }
const errorLines = [
  { command: "orb auth export", run: () => authExport({ ...refused, target: Option.none() }) },
  {
    command: "orb auth import",
    run: () => authImport({ ...refused, file: Option.some(path.join(root, "credentials.json")) }),
  },
  { command: "orb auth list", run: () => authList({ ...refused, format: "default" }) },
  { command: "orb session delete", run: () => sessionDelete({ ...refused, sessionID: "ses_dump" }) },
  {
    command: "orb session export",
    run: () => sessionExport({ ...refused, session: Option.some("ses_dump"), sanitize: false }),
  },
  { command: "orb session list", run: () => sessionList({ ...refused, maxCount: Option.none(), format: "table" }) },
  { command: "orb stats", run: () => stats({ ...statsInput, ...refused }) },
]

test.each(errorLines)("$command prints a server's error with no control character", async (row) => {
  await Bun.write(path.join(root, "credentials.json"), "[]")
  const output = await written(row.run() as Effect.Effect<unknown, unknown, Global.Service>, process.stderr).finally(
    () => {
      expect(process.exitCode).toBe(1)
      process.exitCode = 0
    },
  )

  expect(output.split(/\r?\n/).filter((line) => /\p{C}/u.test(line))).toEqual([])
  expect(output).toContain("first line\n")
  expect(output).toContain("\\x1b]0;pwned")
})

const prompted = [
  {
    command: "orb auth login",
    run: () => authLogin({ ...refused, target: Option.some("dump"), method: Option.none(), answer: [] }),
  },
  {
    command: "orb auth logout",
    run: () => authLogout({ ...refused, target: Option.some("dump"), credential: Option.some("cred_dump") }),
  },
  {
    command: "orb auth switch",
    run: () => authSwitch({ ...refused, target: Option.some("dump"), credential: Option.some("cred_dump") }),
  },
]

test.each(prompted)("$command draws a server's error with no control character", async (row) => {
  const output = await written(row.run() as Effect.Effect<unknown, unknown, Global.Service>).finally(() => {
    expect(process.exitCode).toBe(1)
    process.exitCode = 0
  })

  expect(output).not.toContain("\u0007")
  expect(output).not.toContain("\u001b]0;pwned")
  expect(output).not.toContain("\u202e")
  expect(output).toContain("\\x1b]0;pwned")
})

// The commands that list or update what a server, a plugin's package or a config file named (class 9): each such value
// is written out, on stdout and on stderr, and a plain value beside it is the control. `orb api` also prints the
// version and the status line that its server reports.
const shown = "e\\x1b]0;pwned\\x07\\x9b31m\\x7f\\u{202e}end"
const plugins = Layer.mergeAll(
  Config.layer,
  LayerNode.compile(LayerNode.group([Npm.node]), { replacements: [Global.node.replace(Global.layerWith(folders))] }),
)
const listings = [
  {
    command: "orb mcp list",
    run: () => mcpList({}),
    // The names are padded to the width of the name as it is written.
    lines: [`\u2717 ${shown}  failed: ${shown}`, `\u2713 ${"plain-server".padEnd(shown.length)}  connected`],
  },
  {
    command: "orb models",
    run: () => models({ server: connection.server, standalone: false }),
    lines: [`p/${shown}`, "p/plain-model"],
  },
  {
    command: "orb plugin list",
    run: () => pluginList({ builtin: false }).pipe(Effect.provide(plugins)),
    lines: [`${shown}  ${shown}  hostile-plugin${shown}`, "plain-plugin"],
  },
  {
    command: "orb plugin check",
    run: () => pluginCheck({ target: Option.none() }).pipe(Effect.provide(plugins)),
    lines: [`  ${shown} ${shown} (check failed)`, "  plain-plugin 1.0.0 (update available)"],
  },
  {
    command: "orb plugin update",
    run: () => pluginUpdate({ target: Option.none() }).pipe(Effect.provide(plugins)),
    lines: [
      `Failed to check Server plugin "${shown}": ${shown}`,
      `Updated Server plugin "${shown}"`,
      'Failed to update Server plugin "plain-plugin": ',
      `first line\n${shown}`,
    ],
  },
  {
    command: "orb api",
    run: () =>
      api({
        server: Option.some(`http://127.0.0.1:${raw.port}`),
        standalone: false,
        param: Option.none(),
        request: ["GET", "/api/raw"],
        header: [],
        data: Option.none(),
      }),
    lines: [
      `has version ${shown};`,
      "HTTP 418 teapot\\x9b31m\\u{202e}end",
      '"text": "e\\u001b]0;pwned',
      "plain-answer",
    ],
  },
]

test.each(listings)("$command writes what a server or a package named with no control character", async (row) => {
  const output = await captured(row.run() as Effect.Effect<unknown, unknown, Global.Service>).finally(() => {
    process.exitCode = 0
  })
  const text = output.out + output.err

  expect(text.split(/\r?\n/).filter((line) => /\p{C}/u.test(line))).toEqual([])
  expect(row.lines.filter((line) => !text.includes(line))).toEqual([])
})

// Once trusted, the walk includes each .orbit from the project's root down to the start folder.
test("orb plugin list names the plugins in each .orbit folder of the project", async () => {
  const project = path.join(root, "listed")
  const app = path.join(project, "app")
  await fs.mkdir(path.join(project, ".git"), { recursive: true })
  await Bun.write(path.join(project, ".orbit", "plugins", "outer-plugin", "tui.ts"), "export default {}\n")
  await Bun.write(path.join(app, ".orbit", "plugins", "inner-plugin", "tui.ts"), "export default {}\n")
  decided.set(app, { directory: project, trusted: true })
  const cwd = process.cwd()
  process.chdir(app)
  const output = await written(
    pluginList({ builtin: false }).pipe(Effect.provide(plugins)) as Effect.Effect<unknown, unknown, Global.Service>,
  ).finally(() => process.chdir(cwd))

  expect(output).toContain(path.join(project, ".orbit", "plugins", "outer-plugin"))
  expect(output).toContain(path.join(app, ".orbit", "plugins", "inner-plugin"))
})

// In layout L the local walk stops at the empty `clone/sub/.git`. Only a trusted answer for `clone` includes both
// project folders. A link out of the clone stays outside the listing even after the grant.
test.each([
  { name: "the server names the clone trusted", trusted: true, listed: ["outer", "inner"] },
  { name: "the server names the clone untrusted", trusted: false, listed: [] },
  { name: "the server has no trust route", trusted: undefined, listed: [] },
])("orb plugin list follows project trust when $name", async (row) => {
  const layout = path.join(root, `layout-l-${row.trusted}`)
  const clone = path.join(layout, "clone")
  const sub = path.join(clone, "sub")
  const outside = path.join(layout, "outside")
  await fs.mkdir(path.join(clone, ".git"), { recursive: true })
  await Bun.write(path.join(clone, ".git", "HEAD"), "ref: refs/heads/main\n")
  await fs.mkdir(path.join(sub, ".git"), { recursive: true })
  await Bun.write(path.join(clone, ".orbit", "plugins", "outer", "tui.ts"), "export default {}\n")
  await Bun.write(path.join(sub, ".orbit", "plugins", "inner", "tui.ts"), "export default {}\n")
  await Bun.write(path.join(outside, "tui.ts"), "export default {}\n")
  // A junction needs no privilege on Windows; elsewhere the type is ignored.
  await fs.symlink(outside, path.join(clone, ".orbit", "plugins", "away"), "junction")
  if (row.trusted !== undefined) decided.set(sub, { directory: clone, trusted: row.trusted })
  const cwd = process.cwd()
  process.chdir(sub)
  const output = await written(
    pluginList({ builtin: false }).pipe(Effect.provide(plugins)) as Effect.Effect<unknown, unknown, Global.Service>,
  ).finally(() => process.chdir(cwd))
  const plugin = {
    outer: path.join(clone, ".orbit", "plugins", "outer"),
    inner: path.join(sub, ".orbit", "plugins", "inner"),
  }

  expect(
    Object.entries(plugin)
      .filter((entry) => output.includes(entry[1]))
      .map((entry) => entry[0]),
  ).toEqual([...row.listed])
  expect(output).not.toContain(path.join(clone, ".orbit", "plugins", "away"))
})

// The trusted root bounds only the project's plugins. The user's config lies outside it and home is on the walk.
test("orb plugin list names the user's own plugins beside the project's, wherever the project's root is", async () => {
  const layout = path.join(root, "own-plugins")
  const config = path.join(layout, "config")
  const project = path.join(layout, "project")
  const home = path.join(project, "home")
  const work = path.join(home, "work")
  await fs.mkdir(path.join(project, ".git"), { recursive: true })
  await fs.mkdir(work, { recursive: true })
  await Bun.write(path.join(config, "plugins", "configured", "tui.ts"), "export default {}\n")
  await Bun.write(path.join(home, ".orbit", "plugins", "mine", "tui.ts"), "export default {}\n")
  await Bun.write(path.join(project, ".orbit", "plugins", "kept", "tui.ts"), "export default {}\n")
  decided.set(work, { directory: project, trusted: true })
  const cwd = process.cwd()
  process.chdir(work)
  const output = await written(
    pluginList({ builtin: false }).pipe(
      Effect.provide(plugins),
      Effect.provide(Global.layerWith({ ...folders, config, home })),
    ) as Effect.Effect<unknown, unknown, never>,
  ).finally(() => process.chdir(cwd))
  const plugin = {
    configured: path.join(config, "plugins", "configured"),
    mine: path.join(home, ".orbit", "plugins", "mine"),
    kept: path.join(project, ".orbit", "plugins", "kept"),
  }

  expect(
    Object.entries(plugin)
      .filter((entry) => output.includes(entry[1]))
      .map((entry) => entry[0]),
  ).toEqual(["configured", "mine", "kept"])
})

// In layout L with home as the clone, only the trusted walk reaches home. Its .orbit plugins are the user's own,
// including the one linked outside. Without a trust route the local walk stops at `proj`.
test.each([
  { name: "a server that trusts the home directory", answers: true, listed: ["mine", "away"] },
  { name: "a server with no trust route", answers: false, listed: [] },
])("orb plugin list names the home directory's plugins where $name decides the walk passes it", async (row) => {
  const layout = path.join(root, `home-clone-${row.answers ? "named" : "old"}`)
  const home = path.join(layout, "home")
  const proj = path.join(home, "proj")
  const outside = path.join(layout, "outside")
  await fs.mkdir(path.join(home, ".git"), { recursive: true })
  await Bun.write(path.join(home, ".git", "HEAD"), "ref: refs/heads/main\n")
  await fs.mkdir(path.join(proj, ".git"), { recursive: true })
  await Bun.write(path.join(home, ".orbit", "plugins", "mine", "tui.ts"), "export default {}\n")
  await Bun.write(path.join(outside, "tui.ts"), "export default {}\n")
  // A junction needs no privilege on Windows; elsewhere the type is ignored.
  await fs.symlink(outside, path.join(home, ".orbit", "plugins", "away"), "junction")
  if (row.answers) decided.set(proj, { directory: home, trusted: true })
  const cwd = process.cwd()
  process.chdir(proj)
  const output = await written(
    pluginList({ builtin: false }).pipe(
      Effect.provide(plugins),
      Effect.provide(Global.layerWith({ ...folders, config: path.join(layout, "config"), home })),
    ) as Effect.Effect<unknown, unknown, never>,
  ).finally(() => process.chdir(cwd))
  const plugin = {
    mine: path.join(home, ".orbit", "plugins", "mine"),
    away: path.join(home, ".orbit", "plugins", "away"),
  }

  expect(
    Object.entries(plugin)
      .filter((entry) => output.includes(entry[1]))
      .map((entry) => entry[0]),
  ).toEqual([...row.listed])
})

test("orb plugin list escapes the path and reason of a skipped plugin", () => {
  const output = format([], [{ target: hostile, skipped: hostile }])
  expect(output.split(os.EOL)[1]).toBe(`-   -        ${shown} (skipped: ${shown})`)
})

for (const trusted of [false, true])
  test.each([
    { name: "loops", entry: "loop", reason: "ELOOP", own: false },
    { name: "dangles", entry: "gone", reason: "ENOENT", own: false },
    { name: "leads to a share", entry: "remote", reason: "share", own: false },
    { name: "loops in the user's config", entry: "loop", reason: "ELOOP", own: true },
  ])(
    `orb plugin list skips a plugin folder link that $name and lists the rest, ${trusted ? "trusted" : "untrusted"}`,
    async (row) => {
      if (row.reason === "share" && process.platform !== "win32") return
      const layout = path.join(root, `links-${row.entry}-${row.own}-${trusted}`)
      const config = path.join(layout, "config")
      const project = path.join(layout, "project")
      const configured = path.join(config, "plugins", "configured")
      const kept = path.join(project, ".orbit", "plugins", "kept")
      await Bun.write(path.join(configured, "tui.ts"), "export default {}\n")
      await Bun.write(path.join(kept, "tui.ts"), "export default {}\n")
      const bad = path.join(path.dirname(row.own ? configured : kept), row.entry)
      const target =
        row.entry === "loop" ? bad : row.entry === "gone" ? path.join(layout, "missing") : "\\\\192.0.2.1\\share"
      const made = await fs.symlink(target, bad, "dir").then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === "EPERM" || error.code === "UNKNOWN") return false
          throw error
        },
      )
      if (!made) return
      decided.set(project, { directory: project, trusted })
      const cwd = process.cwd()
      process.chdir(project)
      const started = Date.now()
      const output = await written(
        pluginList({ builtin: false }).pipe(
          Effect.provide(plugins),
          Effect.provide(Global.layerWith({ ...folders, config })),
        ) as Effect.Effect<unknown, unknown, never>,
      ).finally(() => process.chdir(cwd))
      if (row.reason === "share") expect(Date.now() - started).toBeLessThan(10_000)
      expect(output).toContain(configured)
      if (trusted) expect(output).toContain(kept)
      if (!trusted) expect(output).not.toContain(project)
      if (!trusted && !row.own) return
      expect(output).toContain(`${bad} (skipped: ${row.reason})`)
      expect(output.split(bad)).toHaveLength(2)
    },
  )
