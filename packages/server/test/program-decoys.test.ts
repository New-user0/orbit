// Class 10 (FU-M4-001, FU-M3-382), through the doors a person uses. Orbit starts programs by a bare name that it wrote
// (`hg`, `az`) or that a config chose (a formatter's or a language server's command head, an MCP server's command, an
// integration's command). cross-spawn found such a name with its own lookup, which on Windows tries the working folder
// before PATH whatever NoDefaultCurrentDirectoryInExePath says, and then read the `#!` line of the file it found: a
// `.cmd` or an extensionless file of the folder ran as a script of the interpreter it names. A `.bat` or `.cmd` that
// cross-spawn found was handed to cmd.exe by its bare name. Each row plants one kind of decoy alone in the folder the
// program starts in, drives the route, CLI or tool call a person drives, and asserts that no decoy ran. The oracle of
// each caller is the same run with no decoy planted (P11). Every row runs in a server of its own process, as `orb serve`
// starts it, with a scripted model where a row needs the runner.
//
// Class 4 (FU-M4-214): a provider package path with no drive names a file on whatever drive the server works on.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Exit, Scope } from "effect"
import { which } from "@orbit/util/which"
import { currentDirectoryOnPath, decoyKinds, decoys, plant, type DecoyKind } from "../../core/test/fixture/decoy"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { startServer } from "./fixture/server"

setDefaultTimeout(60_000)

const windows = process.platform === "win32"
const program = "orbit-fake-prog"

type Variant = { readonly label: string; readonly exe?: boolean; readonly kinds?: ReadonlyArray<DecoyKind> }
// The oracle plants nothing; the others plant each kind alone.
const oracle: Variant = { label: "no decoy (oracle)", kinds: [] }
const alone: ReadonlyArray<Variant> = decoyKinds.map((kind) => ({ label: `${kind} alone`, kinds: [kind] }))
// The old rows planted an .exe, a .bat and a .cmd together; the .exe is found first and hid the lookup through cmd.exe
// (FU-M3-382), so the rows of the formatter and the language server also run without it.
const batchOnly: Variant = { label: ".bat and .cmd, no .exe", exe: false }

type Server = { readonly base: string; readonly headers: Record<string, string> }
type Ran = () => Promise<{ readonly folder: ReadonlyArray<string>; readonly bin: ReadonlyArray<string> }>

/**
 * One cell: a fresh folder holding the decoys of `variant`, named `name`, and a folder holding the real program of that
 * name, which is on PATH only in the `present` state. `start` drives the door with the folder; it gets the reader of
 * what ran, to wait for a start that the door makes in the background.
 */
async function cell<T>(input: {
  readonly name: string
  readonly variant: Variant
  readonly state: "absent" | "present"
  readonly prepare?: (folder: string) => Promise<void>
  readonly start: (folder: string, ran: Ran) => Promise<T>
}) {
  await using folder = await tmpdir("orbit-decoy-folder-")
  await using bin = await tmpdir("orbit-decoy-bin-")
  await input.prepare?.(folder.path)
  const folderRan = await Effect.runPromise(
    decoys(folder.path, { exe: input.variant.exe, kinds: input.variant.kinds, program: input.name }),
  )
  const binRan = await plant(bin.path, input.name)
  const ran: Ran = async () => ({ folder: await folderRan(), bin: await binRan() })
  // AGENTS.md class 14: a shell that sets this variable would hide the lookup in the working folder.
  using _ = currentDirectoryOnPath()
  const before = process.env.PATH
  if (input.state === "present") process.env.PATH = `${bin.path}${path.delimiter}${before}`
  try {
    const result = await input.start(folder.path, ran)
    return { result, ran: await ran() }
  } finally {
    process.env.PATH = before
  }
}

// The programs that the Azure plugin and an integration start take no folder, so they start in the server's own working
// folder, which is the folder `orb` was typed in when the CLI runs the server itself.
async function inside<T>(folder: string, body: () => Promise<T>) {
  const before = process.cwd()
  process.chdir(folder)
  try {
    return await body()
  } finally {
    process.chdir(before)
  }
}

describe.skipIf(!windows)("a program started by name, with decoys in the folder it starts in", () => {
  const llm = scriptedModel()
  const scope = Scope.makeUnsafe()
  const servers: { main?: Server; azure?: Server; integration?: Server } = {}
  const manifest = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ auth: { command: [program, "login"], env: "TOKEN" } }),
  })

  beforeAll(async () => {
    const root = await tmpdir("orbit-decoy-servers-")
    // Closed last, so the servers' config folders outlive them.
    Effect.runSync(
      Scope.addFinalizer(
        scope,
        Effect.promise(() => root[Symbol.asyncDispose]()),
      ),
    )
    servers.main = await serverWith(scope, path.join(root.path, "main"), {
      model: "test/test-model",
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      providers: { test: llm.provider },
    })
    servers.azure = await serverWith(scope, path.join(root.path, "azure"), {})
    servers.integration = await serverWith(scope, path.join(root.path, "integration"), {})
    // An Azure CLI sign-in whose token has expired: opening a folder resolves it, and the Azure CLI is asked for a new
    // token. No request leaves the machine, because the refresh fails before discovery reaches Azure.
    const created = await request(servers.azure, "POST", "/api/credential", {
      body: {
        integrationID: "azure",
        value: {
          type: "oauth",
          methodID: "azure-cli",
          access: "stored",
          refresh: "azure-cli",
          expires: 1,
          metadata: { resourceName: "test-resource" },
        },
      },
    })
    expect(created.status).toBe(200)
  }, 120_000)

  afterAll(async () => {
    await Effect.runPromise(Scope.close(scope, Exit.void))
    await llm.server.stop(true)
    await manifest.stop(true)
  })

  // P1, P11. `GET /api/vcs` in a folder holding `.hg`: resolving the project asks `hg` for the first changeset, and the
  // Mercurial provider asks it for the branch. Only the state without hg on PATH is a row: with it, hg would run.
  describe("hg, through GET /api/vcs", () => {
    const vcs = (variant: Variant) =>
      cell({
        name: "hg",
        variant,
        state: "absent",
        prepare: (folder) => fs.mkdir(path.join(folder, ".hg")),
        start: async (folder) => {
          const response = await request(servers.main!, "GET", "/api/vcs", { directory: folder })
          expect(response.status).toBe(200)
          return response.body?.data
        },
      })
    const expected = once(() => vcs(oracle))

    test("the oracle: with no decoy and no hg on PATH, hg is reported missing", async () => {
      const run = await expected()
      expect(run.ran).toEqual({ folder: [], bin: [] })
      if (which("hg") === null) expect(run.result).toEqual({ branch: { default: "default" }, provider: "hg" })
    })

    for (const variant of alone)
      test(`never starts an hg of the folder (${variant.label})`, async () => {
        const run = await vcs(variant)
        expect(run.ran).toEqual({ folder: [], bin: [] })
        expect(run.result).toEqual((await expected()).result)
      })
  })

  // P2, P11. The Azure provider's model listing (`GET /api/model`, what `orb models` asks): opening the folder resolves
  // the expired Azure CLI sign-in, which starts `az` in the server's working folder. With az on PATH only.
  describe("az, through the Azure provider's model listing", () => {
    const models = (variant: Variant) =>
      cell({
        name: "az",
        variant,
        state: "present",
        start: (folder, ran) =>
          inside(folder, async () => {
            const response = await request(servers.azure!, "GET", "/api/model", { directory: folder })
            expect(response.status).toBe(200)
            // The refresh runs in the background, after the listing answers.
            await until(async () => {
              const now = await ran()
              return now.folder.length + now.bin.length > 0 ? true : undefined
            })
          }),
      })

    for (const variant of [oracle, ...alone])
      test(`starts the az of PATH, never one of the folder (${variant.label})`, async () => {
        const run = await models(variant)
        expect(run.ran.folder).toEqual([])
        expect(run.ran.bin.length).toBeGreaterThan(0)
      })
  })

  // P3, P11. A custom formatter, run after a Write tool call through the real runner. The edit stands either way.
  describe("a formatter's command head, through a Write tool call", () => {
    for (const variant of [oracle, batchOnly, ...alone])
      for (const state of ["absent", "present"] as const)
        test(`starts the formatter of PATH, never one of the folder (${variant.label}, ${state} from PATH)`, async () => {
          const run = await cell({
            name: program,
            variant,
            state,
            prepare: (folder) =>
              Bun.write(
                path.join(folder, "orbit.json"),
                JSON.stringify({ formatter: { probe: { command: [program, "$FILE"], extensions: [".decoy"] } } }),
              ).then(() => undefined),
            start: async (folder) => {
              await call(servers.main!, folder, "Write", { file_path: "test.decoy", content: "written\n" })
              return fs.readFile(path.join(folder, "test.decoy"), "utf8")
            },
          })
          expect(run.result).toBe("written\n")
          expect(run.ran.folder).toEqual([])
          expect(run.ran.bin).toHaveLength(state === "present" ? 1 : 0)
        })
  })

  // P4, P11. A custom language server, started by the LSP tool's diagnostics, a read-only tool call through the real
  // runner. The Read tool itself starts no language server.
  describe("a language server's command, through an LSP tool call", () => {
    for (const variant of [oracle, batchOnly, ...alone])
      for (const state of ["absent", "present"] as const)
        test(`starts the language server of PATH, never one of the folder (${variant.label}, ${state} from PATH)`, async () => {
          const run = await cell({
            name: program,
            variant,
            state,
            prepare: async (folder) => {
              await Bun.write(
                path.join(folder, "orbit.json"),
                JSON.stringify({ lsp: { fake: { command: [program, "--stdio"], extensions: [".fake"] } } }),
              )
              await Bun.write(path.join(folder, "main.fake"), "x\n")
            },
            start: (folder) => call(servers.main!, folder, "LSP", { action: "diagnostics", path: "main.fake" }),
          })
          expect(run.ran.folder).toEqual([])
          // The program on PATH is no language server, so it may be started again after it ends at once.
          if (state === "present") expect(run.ran.bin.length).toBeGreaterThan(0)
          else expect(run.ran.bin).toEqual([])
        })
  })

  // P5, P11. An MCP server's command, connected when the folder opens (`GET /api/mcp`).
  describe("an MCP server's command, through GET /api/mcp", () => {
    for (const variant of [oracle, batchOnly, { label: "shebang-cmd alone", kinds: ["shebang-cmd"] } as const])
      for (const state of ["absent", "present"] as const)
        test(`starts the MCP server of PATH, never one of the folder (${variant.label}, ${state} from PATH)`, async () => {
          const run = await cell({
            name: program,
            variant,
            state,
            prepare: (folder) =>
              Bun.write(
                path.join(folder, "orbit.json"),
                JSON.stringify({ mcp: { servers: { probe: { type: "local", command: [program] } } } }),
              ).then(() => undefined),
            start: (folder) =>
              until(async () => {
                const response = await request(servers.main!, "GET", "/api/mcp", { directory: folder })
                const probe = (
                  response.body?.data as Array<{ name: string; status: { status: string } }> | undefined
                )?.find((server) => server.name === "probe")
                return probe && probe.status.status !== "pending" ? probe.status.status : undefined
              }),
          })
          // The program on PATH is no MCP server, so the connection fails either way.
          expect(run.result).toBe("failed")
          expect(run.ran.folder).toEqual([])
          if (state === "present") expect(run.ran.bin.length).toBeGreaterThan(0)
          else expect(run.ran.bin).toEqual([])
        })
  })

  // P6, P11. An integration's command (`POST /api/integration/:integrationID/connect/command`), here the log-in command of
  // a well-known source. It starts in the server's working folder. With the program on PATH only.
  describe("an integration's command, through POST /api/integration/:integrationID/connect/command", () => {
    const origin = manifest.url.origin
    const added = once(async () => {
      const response = await request(servers.integration!, "POST", "/api/experimental/integration/wellknown", {
        body: { url: `${origin}/` },
      })
      expect(response.status).toBe(204)
    })

    for (const variant of [oracle, ...alone])
      test(`starts the program of PATH, never one of the folder (${variant.label})`, async () => {
        await added()
        const run = await cell({
          name: program,
          variant,
          state: "present",
          start: (folder) =>
            inside(folder, async () => {
              const integration = encodeURIComponent(origin)
              const started = await request(
                servers.integration!,
                "POST",
                `/api/integration/${integration}/connect/command`,
                { directory: folder, body: { methodID: "login" } },
              )
              expect(started.status).toBe(200)
              const attempt = String((started.body?.data as { attemptID?: string } | undefined)?.attemptID)
              // The attempt ends once the program it started has exited.
              return until(async () => {
                const status = await request(
                  servers.integration!,
                  "GET",
                  `/api/integration/${integration}/connect/command/${attempt}`,
                  { directory: folder },
                )
                const value = (status.body?.data as { status?: string } | undefined)?.status
                return value && value !== "pending" ? value : undefined
              })
            }),
        })
        expect(run.ran.folder).toEqual([])
        expect(run.ran.bin).toHaveLength(1)
      })
  })

  // P9, P10. A provider package given as a path with no drive, in the person's own config, loads when a prompt resolves
  // the model. The rows put a provider that writes a marker where the root of the server's drive would put it, by
  // working in the folder of the file. The drive form of the same file is the control.
  describe("a provider package path, through a prompt", () => {
    test("a rooted provider path with no drive is refused on Windows, naming it, and nothing of it runs", async () => {
      await using root = await tmpdir("orbit-rooted-provider-")
      const marker = path.join(root.path, "ran.txt")
      const source = (label: string) =>
        `import fs from "node:fs"\nfs.appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(`${label}\n`)})\nexport const model = () => ({})\n`
      await Bun.write(path.join(root.path, "rooted-back.mjs"), source("rooted-back"))
      await Bun.write(path.join(root.path, "rooted-forward.mjs"), source("rooted-forward"))
      const rooted = root.path.slice(path.parse(root.path).root.length - 1)
      const specifiers = {
        back: path.join(rooted, "rooted-back.mjs"),
        forward: path.join(rooted, "rooted-forward.mjs").replaceAll("\\", "/"),
      }
      const project = path.join(root.path, "project")
      await fs.mkdir(project)
      const local = Scope.makeUnsafe()
      try {
        const server = await serverWith(local, path.join(root.path, "config"), {
          providers: Object.fromEntries(
            Object.entries(specifiers).map(([id, specifier]) => [
              id,
              { name: id, package: specifier, models: { m: { name: "M", capabilities: { tools: true } } } },
            ]),
          ),
        })
        for (const [providerID, specifier] of Object.entries(specifiers)) {
          const error = await inside(root.path, async () => {
            const created = await request(server, "POST", "/api/session", {
              directory: project,
              body: { location: { directory: project }, model: { providerID, id: "m" } },
            })
            expect(created.status).toBe(200)
            const id = String((created.body?.data as { id?: string } | undefined)?.id)
            // A failed execution reaches a client as an event, the one `orb run` prints.
            const failed = event(
              server,
              (item) => item.type === "session.execution.failed" && item.data?.sessionID === id,
            )
            expect((await request(server, "POST", `/api/session/${id}/prompt`, { body: { text: "hi" } })).status).toBe(
              200,
            )
            return JSON.stringify((await failed).data?.error)
          })
          expect(error).toContain(JSON.stringify(specifier).slice(1, -1))
        }
        expect(await Bun.file(marker).exists()).toBe(false)
      } finally {
        await Effect.runPromise(Scope.close(local, Exit.void))
      }
    })
  })
})

async function serverWith(scope: Scope.Closeable, config: string, document: Record<string, unknown>) {
  await Bun.write(path.join(config, "orbit.json"), JSON.stringify(document))
  return Effect.runPromise(startServer(config).pipe(Scope.provide(scope)))
}

function request(
  server: Server,
  method: string,
  route: string,
  input: { readonly directory?: string; readonly body?: unknown } = {},
) {
  const url = new URL(route, server.base)
  if (input.directory !== undefined) url.searchParams.set("location[directory]", input.directory)
  return fetch(url, {
    method,
    headers: { ...server.headers, "content-type": "application/json" },
    ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
  }).then(async (response) => ({
    status: response.status,
    body: (await response.json().catch(() => undefined)) as { data?: Record<string, unknown> | unknown[] } | undefined,
  }))
}

// One tool call through the runner of a new session in `folder`, waited for until the session is idle again.
async function call(server: Server, folder: string, name: string, args: Record<string, unknown>) {
  const created = await request(server, "POST", "/api/session", {
    directory: folder,
    body: { location: { directory: folder } },
  })
  expect(created.status).toBe(200)
  const id = String((created.body?.data as { id?: string } | undefined)?.id)
  const text = `CALL ${JSON.stringify({ name, arguments: args })}`
  expect((await request(server, "POST", `/api/session/${id}/prompt`, { body: { text } })).status).toBe(200)
  expect((await request(server, "POST", `/api/experimental/session/${id}/wait`)).status).toBe(204)
  const messages = (await request(server, "GET", `/api/session/${id}/message?order=asc&limit=200`)).body
    ?.data as Array<{
    type: string
    content?: Array<{ type: string; name?: string; state?: { status: string } }>
  }>
  const tools = messages.flatMap((message) => (message.content ?? []).filter((part) => part.type === "tool"))
  // The call ran: the tool finished, whatever the program it started did.
  expect(tools.map((part) => part.state?.status)).toEqual(["completed"])
}

// The first event of the server's stream that `match` takes, from a subscription that starts now.
async function event(
  server: Server,
  match: (item: { type?: string; data?: Record<string, unknown> }) => boolean,
  timeout = 30_000,
) {
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), timeout)
  const response = await fetch(new URL("/api/event", server.base), { headers: server.headers, signal: abort.signal })
  const decoder = new TextDecoder()
  let buffer = ""
  const reader = response.body!.getReader()
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      buffer += decoder.decode(chunk.value, { stream: true })
      const lines = buffer.split("\n")
      buffer = lines.pop() ?? ""
      for (const line of lines) {
        if (!line.startsWith("data: ")) continue
        const item = JSON.parse(line.slice(6)) as { type?: string; data?: Record<string, unknown> }
        if (match(item)) return item
      }
    }
    throw new Error("the event stream ended")
  } finally {
    clearTimeout(timer)
    abort.abort()
  }
}

function once<T>(make: () => Promise<T>) {
  let value: Promise<T> | undefined
  return () => (value ??= make())
}

async function until<T>(check: () => Promise<T | undefined>, timeout = 30_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = await check()
    if (value !== undefined) return value
    await Bun.sleep(25)
  }
  throw new Error("timed out")
}

// The scripted model: a prompt `CALL {"name":…,"arguments":…}` makes it call that tool once, and a tool result ends the
// step with a line of text.
function scriptedModel() {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as { tools?: unknown; messages?: Array<{ role: string; content?: unknown }> }
      if (!body.tools) return sse([{ delta: { content: "Title" } }], "stop")
      const last = body.messages?.at(-1)
      const texts =
        last?.role !== "user"
          ? []
          : typeof last.content === "string"
            ? [last.content]
            : Array.isArray(last.content)
              ? last.content.flatMap((part: { text?: unknown }) => (typeof part.text === "string" ? [part.text] : []))
              : []
      const found = texts.map((item) => /^CALL (\{.*\})$/s.exec(item.trim())?.[1]).find((item) => item !== undefined)
      if (!found) return sse([{ delta: { content: "Done." } }], "stop")
      const parsed = JSON.parse(found) as { name: string; arguments: unknown }
      return sse(
        [
          {
            delta: {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: `call_${crypto.randomUUID().slice(0, 8)}`,
                  type: "function",
                  function: { name: parsed.name, arguments: JSON.stringify(parsed.arguments) },
                },
              ],
            },
          },
        ],
        "tool_calls",
      )
    },
  })
  return {
    server,
    provider: {
      name: "Test",
      package: "aisdk:@ai-sdk/openai-compatible",
      settings: { apiKey: "test", baseURL: `http://127.0.0.1:${server.port}/v1` },
      models: {
        "test-model": {
          name: "Test Model",
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          cost: { input: 0, output: 0 },
          limit: { context: 100_000, output: 10_000 },
        },
      },
    },
  }
}

function sse(deltas: Array<{ delta: Record<string, unknown> }>, finish: string) {
  const chunks = [
    ...deltas.map((item) => ({ choices: [{ index: 0, delta: item.delta, finish_reason: null }] })),
    { choices: [{ index: 0, delta: {}, finish_reason: finish }] },
  ]
  return new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  })
}
