// clients-ux-3-p2 C9b and §5.0 rows 25 to 29 over a real `orb acp` process and the private server it starts: the
// `additionalDirectories` of `session/new`, `session/load`, `session/resume` and `session/fork` reach the real create,
// update, fork and `PUT /api/session/:sessionID/directories` routes, and whether a read in a folder asks is what the
// real session runner decides (classes 4, 5, 8 and 12). The in-process rows of additional-directories.test.ts pin what
// the agent sends; these pin what the server makes of it.
import type { NewSessionResponse, PromptResponse } from "@agentclientprotocol/sdk"
import { afterAll, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import { existsSync } from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { canMapDrive, mapDrive } from "../../../core/test/fixture/mapped-drive"
import { canLinkFile } from "../../../core/test/fixture/symlink"
import { isolatedEnv } from "../fixture/environment"
import { runOrb } from "../fixture/orb"
import { takeStartSlot } from "../fixture/start-gate"
import { createAcpFixture, expectOk, initialize } from "./subprocess"

// The first completion reads the file outside cwd; the follow-up completion ends the turn.
function readingModel(file: () => string) {
  return (request: unknown) => {
    if (JSON.stringify(request).includes('"role":"tool"')) return "done"
    return new Response(toolCall(file()), { headers: { "content-type": "text/event-stream" } })
  }
}

// Every prompt reads the file `file` names at that moment: a request that ends with the person's message calls Read,
// and one that ends with the tool's answer, or a request with no tools (a title), ends the turn.
function promptReadingModel(file: () => string) {
  const calls = { count: 0 }
  return (request: unknown) => {
    const body = request as { readonly tools?: unknown; readonly messages?: ReadonlyArray<{ readonly role?: string }> }
    if (!body.tools || body.messages?.at(-1)?.role !== "user") return "done"
    calls.count++
    return new Response(toolCall(file(), `call_read_${calls.count}`), {
      headers: { "content-type": "text/event-stream" },
    })
  }
}

function toolCall(file: string, id = "call_read") {
  const call = { index: 0, id, type: "function", function: { name: "Read", arguments: "" } }
  const chunks = [
    { choices: [{ delta: { role: "assistant", tool_calls: [call] }, finish_reason: null }], usage: null },
    {
      choices: [
        { delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ file_path: file }) } }] } },
      ],
      usage: null,
    },
    { choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: null },
    { choices: [], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } },
  ]
  return `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`
}

type Fixture = Awaited<ReturnType<typeof createAcpFixture>>

type Answer = {
  readonly result?: unknown
  readonly error?: { readonly code: number; readonly message?: string; readonly data?: unknown }
}

// What `createAcpFixture` gives its children, so `orb session import` and `export` use the same database and config.
const env = (fixture: Fixture) => ({
  USERPROFILE: fixture.root,
  ORBIT_CONFIG: undefined,
  ORBIT_CONFIG_CONTENT: undefined,
  ORBIT_DISABLE_AUTOUPDATE: "true",
  ORBIT_MODELS_PATH: path.join(fixture.root, "models.json"),
})

/**
 * An `orb acp` child over the fixture's folders that, as an editor would, answers every `session/request_permission`
 * with "reject" and records it. The fixture's own children leave such a request unanswered, so a turn that asks never
 * ends there.
 */
async function startAcp(fixture: Fixture) {
  const release = await takeStartSlot()
  const child = Bun.spawn([process.execPath, "run", "src/index.ts", "acp"], {
    cwd: path.join(import.meta.dir, "../.."),
    env: isolatedEnv(fixture.root, env(fixture)),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  const stderr = new Response(child.stderr).text()
  const asked: Array<{ readonly toolCall: { readonly title?: string } }> = []
  const pending = new Map<number, (message: Answer) => void>()
  const write = async (message: unknown) => {
    child.stdin.write(`${JSON.stringify(message)}\n`)
    await child.stdin.flush()
  }
  const reader = (async () => {
    const decoder = new TextDecoder()
    const state = { buffered: "" }
    for await (const chunk of child.stdout) {
      state.buffered += decoder.decode(chunk, { stream: true })
      while (state.buffered.includes("\n")) {
        const line = state.buffered.slice(0, state.buffered.indexOf("\n")).trim()
        state.buffered = state.buffered.slice(state.buffered.indexOf("\n") + 1)
        if (!line) continue
        const message = JSON.parse(line)
        if (message.method === "session/request_permission") {
          asked.push(message.params)
          await write({
            jsonrpc: "2.0",
            id: message.id,
            result: { outcome: { outcome: "selected", optionId: "reject" } },
          })
          continue
        }
        if (message.method && message.id !== undefined) {
          await write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "not supported" } })
          continue
        }
        if (message.method === undefined && message.id !== undefined) pending.get(message.id)?.(message)
      }
    }
  })()
  const next = { id: 1 }
  const send = (method: string, params: unknown) =>
    new Promise<Answer>((resolve, reject) => {
      const id = next.id++
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ${method}`)), 60_000)
      pending.set(id, (message) => {
        clearTimeout(timer)
        resolve(message)
      })
      void write({ jsonrpc: "2.0", id, method, params })
    })
  const request = async <T = { readonly sessionId: string }>(method: string, params: unknown) => {
    const answer = await send(method, params)
    if (answer.error) throw new Error(`${method} failed: ${JSON.stringify(answer.error)}`)
    return answer.result as T
  }
  await request("initialize", {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: "test", version: "0" },
  }).finally(release)
  return {
    send,
    request,
    /** The folder questions asked so far: an approval whose title names the external directory. */
    folderQuestions: () => asked.filter((item) => String(item.toolCall.title).includes("external directory")).length,
    async close() {
      child.stdin.end()
      const exited = await Promise.race([child.exited, Bun.sleep(5_000).then(() => undefined)])
      if (exited === undefined) child.kill("SIGKILL")
      await child.exited
      await reader.catch(() => {})
      return stderr
    },
  }
}

type Acp = Awaited<ReturnType<typeof startAcp>>

type Listed = {
  readonly sessions: ReadonlyArray<{ readonly sessionId: string; readonly additionalDirectories?: readonly string[] }>
}

/**
 * Prompts `sessionId` to read `file` and answers how it went: how the turn stopped, how many folder questions were asked
 * (each rejected), and whether the file's text reached the model.
 */
async function readIn(fixture: Fixture, acp: Acp, target: { file: string }, sessionId: string, file: string) {
  target.file = file
  const before = acp.folderQuestions()
  const answer = await acp.request<PromptResponse>("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: `read ${file}` }],
  })
  // The tool's answer is the last message of the request after the call; earlier turns' reads are in the history too.
  // A rejected question ends the turn there, so no request follows it.
  const last = fixture.llm.requests.at(-1) as { readonly messages: ReadonlyArray<unknown> }
  return {
    stop: answer.stopReason,
    asked: acp.folderQuestions() - before,
    read: JSON.stringify(last.messages.at(-1)).includes((await Bun.file(file).text()).trim()),
  }
}

const allowed = { stop: "end_turn", asked: 0, read: true } as const
const refused = { stop: "cancelled", asked: 1, read: false } as const

/** Two folders beside the workspace, each holding a file whose text names it. */
async function folders(fixture: Fixture) {
  const made = { a: path.join(fixture.root, "folder-a"), b: path.join(fixture.root, "folder-b") }
  await Promise.all(
    Object.entries(made).map(async ([name, folder]) => {
      await fs.mkdir(folder)
      await Bun.write(path.join(folder, "notes.txt"), `notes of folder ${name}\n`)
    }),
  )
  return { ...made, fileA: path.join(made.a, "notes.txt"), fileB: path.join(made.b, "notes.txt") }
}

const sessionID = "ses_0123456789abAcpImportedDir"

/**
 * Imports, with `orb session import`, a session file whose metadata holds the key an older ACP named its folders with,
 * set to `names`. The import keeps the file's metadata and no rules.
 */
async function importLegacy(fixture: Fixture, names: readonly string[]) {
  const file = path.join(fixture.root, "imported.json")
  await Bun.write(
    file,
    JSON.stringify({
      info: {
        id: sessionID,
        projectID: "global",
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: 1, updated: 2 },
        title: "Imported session",
        location: { directory: fixture.home },
        metadata: { host: "tui", "orbit.acp.additionalDirectories": names },
      },
      messages: [{ id: "msg_first", type: "user", text: "First", time: { created: 1 } }],
    }),
  )
  const imported = await runOrb(["session", "import", file, "--directory", fixture.home, "--standalone"], {
    home: fixture.root,
    env: env(fixture),
  })
  expect({ code: imported.exitCode, stdout: imported.stdout }).toMatchObject({
    code: 0,
    stdout: expect.stringContaining(sessionID),
  })
}

/** The session's info as `orb session export` gives it. */
async function exported(fixture: Fixture, id: string) {
  const result = await runOrb(["session", "export", id, "--standalone"], { home: fixture.root, env: env(fixture) })
  expect(result.exitCode).toBe(0)
  return JSON.parse(result.stdout).info as { readonly metadata?: unknown; readonly permissions?: readonly unknown[] }
}

const windows = process.platform === "win32"

// A named pipe that counts each connection, so a row can say that nothing opened it.
const pipeName = `\\\\.\\pipe\\orbit-acp-legacy-${process.pid}-${Date.now()}`
const pipe = { connections: 0 }
const pipeServer = windows
  ? await new Promise<net.Server>((resolve) => {
      const server = net.createServer((socket) => {
        pipe.connections++
        socket.destroy()
      })
      server.listen(pipeName, () => resolve(server))
    })
  : undefined
afterAll(() => pipeServer?.close())

// A host that resolves nowhere: a lookup of it waits for DNS and then fails, and a resolve of a name on it throws.
const share = "\\\\orbit-legacy-probe.invalid\\share"

/** A folder link in `root` to `target`. */
async function link(root: string, target: string) {
  const file = path.join(root, `link-${path.basename(target)}`)
  await fs.symlink(target, file, "dir")
  return file
}

// The names a hostile session file can put in the key. A null byte is taken by no file system, on every platform; shares,
// devices and links to them are Windows names, and a folder link needs the privilege a file link needs there.
const legacyNames: ReadonlyArray<readonly [string, (root: string) => Promise<string>]> = [
  ["a name holding a null byte", async (root) => path.join(root, "a\u0000b")],
  ...(windows
    ? ([
        ["a share", async () => share],
        ["a named pipe", async () => pipeName],
      ] as const)
    : []),
  ...(windows && canLinkFile
    ? ([
        ["a local link to a share", (root: string) => link(root, share)],
        ["a local link to a named pipe", (root: string) => link(root, pipeName)],
      ] as const)
    : []),
]

// The admin share of the drive the fixtures' temporary folders are on, for a mapped network drive that names it:
// reachable only where the Server service runs and the account may open it, and decided at load so a row that cannot
// run is a skip.
const temporary = await fs.realpath(os.tmpdir())
const driveShare = `\\\\localhost\\${temporary.slice(0, 1)}$`
const hasMappedDrive = windows && existsSync(`${driveShare}${temporary.slice(2)}`) && (await canMapDrive(driveShare))

// A row that starts `orb acp` once takes the approval rows' measured limit, 120 s (approval-harness.ts,
// APPROVAL_ROW_LIMIT), whose rows start one child each. The imported row starts `orb session import` and `export` too:
// two plain starts took at most 35.1 s over 50 loaded runs (session-import-refusal.test.ts), and the slowest loaded ACP
// row 54.89 s, so twice their sum, rounded up to 5 s, is 180 s. Idle on Windows the rows take 3.4 s and 7.4 s.
const ROW_LIMIT = 120_000
const IMPORT_ROW_LIMIT = 180_000

describe("acp additional directories subprocess", () => {
  test("tools read files in an additional directory without an external directory ask", async () => {
    const target = { file: "" }
    await using fixture = await createAcpFixture({ respond: readingModel(() => target.file) })
    // Keep the unresolved tmpdir spelling, which differs from the real path on macOS.
    const shared = path.join(fixture.root, "shared")
    target.file = path.join(shared, "notes.txt")
    await fs.mkdir(shared)
    await Bun.write(target.file, "shared root content\n")
    const acp = fixture.spawn()
    await initialize(acp)
    const session = expectOk(
      await acp.request<NewSessionResponse>("session/new", {
        cwd: fixture.home,
        additionalDirectories: [shared],
        mcpServers: [],
      }),
    )

    const result = expectOk(
      await acp.request<PromptResponse>("session/prompt", {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "read the shared notes" }],
      }),
    )

    expect(result.stopReason).toBe("end_turn")
    expect(JSON.stringify(fixture.llm.requests.at(-1))).toContain("shared root content")
  }, 60_000)

  // §5.0 row 25 through the real routes. `session/new` creates with the list; `session/resume` replaces it through the
  // PUT (the old folder asks again, the new one does not); `session/fork` makes a fork through the server's fork, which
  // copies no directories, so the fork holds only the request list; the source keeps its own. Each "asks" is the real
  // runner's folder question, rejected. Mutations: copy the source's directories in the fork (the fork's read of B does
  // not ask); add the resume list to the stored one in place of replacing it (the read of A after the resume does not
  // ask).
  test(
    "new, resume and fork set the session's own directories on the real server, and a fork has only the request list",
    async () => {
      const target = { file: "" }
      await using fixture = await createAcpFixture({ respond: promptReadingModel(() => target.file) })
      const made = await folders(fixture)
      const acp = await startAcp(fixture)
      try {
        const created = await acp.request("session/new", {
          cwd: fixture.home,
          additionalDirectories: [made.a],
          mcpServers: [],
        })
        expect(await readIn(fixture, acp, target, created.sessionId, made.fileA)).toEqual(allowed)
        // The control: a folder that is not in the list asks, and the rejected read sends nothing.
        expect(await readIn(fixture, acp, target, created.sessionId, made.fileB)).toEqual(refused)

        await acp.request("session/resume", {
          cwd: fixture.home,
          sessionId: created.sessionId,
          additionalDirectories: [made.b],
        })
        expect(await readIn(fixture, acp, target, created.sessionId, made.fileB)).toEqual(allowed)
        expect(await readIn(fixture, acp, target, created.sessionId, made.fileA)).toEqual(refused)

        const forked = await acp.request("session/fork", {
          cwd: fixture.home,
          sessionId: created.sessionId,
          additionalDirectories: [made.a],
          mcpServers: [],
        })
        expect(await readIn(fixture, acp, target, forked.sessionId, made.fileA)).toEqual(allowed)
        expect(await readIn(fixture, acp, target, forked.sessionId, made.fileB)).toEqual(refused)

        const listed = (await acp.request<Listed>("session/list", { cwd: fixture.home })).sessions
        expect(Object.fromEntries(listed.map((item) => [item.sessionId, item.additionalDirectories]))).toEqual({
          [created.sessionId]: [made.b],
          [forked.sessionId]: [made.a],
        })
      } finally {
        await acp.close()
      }
    },
    ROW_LIMIT,
  )

  // §5.0 rows 26 and 27 through the real routes (coordinator note of 3 Dec; classes 5 and 8). A session file is as
  // untrusted as a clone, and `orb session import` keeps its metadata (and no rules), so a file can carry the key an
  // older ACP named its folders with. `session/list` does not list them; a load that echoes what the list gave sets no
  // directories, and the read in that folder asks. The load takes the key off the session once, through the real
  // update. Mutations: read the legacy key in `session/list` (the folder is listed, the echoed load sets it and the read
  // does not ask); skip the legacy update (the exported metadata keeps the key).
  test(
    "an imported session's legacy key is never listed, a load with the echoed list allows nothing, and the key goes",
    async () => {
      const target = { file: "" }
      await using fixture = await createAcpFixture({ respond: promptReadingModel(() => target.file) })
      const made = await folders(fixture)
      await importLegacy(fixture, [made.a])

      const acp = await startAcp(fixture)
      try {
        const listed = (await acp.request<Listed>("session/list", { cwd: fixture.home })).sessions
        const echoed = listed.find((item) => item.sessionId === sessionID)
        expect(echoed).toBeDefined()
        expect(echoed?.additionalDirectories).toBeUndefined()

        await acp.request("session/load", {
          cwd: fixture.home,
          sessionId: sessionID,
          ...(echoed?.additionalDirectories ? { additionalDirectories: echoed.additionalDirectories } : {}),
          mcpServers: [],
        })
        expect(await readIn(fixture, acp, target, sessionID, made.fileA)).toEqual(refused)
      } finally {
        await acp.close()
      }

      expect((await exported(fixture, sessionID)).metadata).toEqual({ host: "tui" })
    },
    IMPORT_ROW_LIMIT,
  )

  // §5.0 row 27, the legacy cleanup (classes 4, 5 and 7). The key an imported session file carries names whatever the
  // file chose: a share or a device, a local link to one, or a name no file system takes. Taking the older ACP's rules
  // off reads where a name leads only from its links, part by part, and never opens or resolves a name that is or leads
  // to a share or a device; one name that cannot be resolved costs only its own rule. A fork (which copies the key) and
  // a load both answer, the key goes from both, no rule is granted, and the pipe is never opened. Mutation: resolve every
  // name with `FSUtil.resolve` again, as the cleanup did (the fork fails with an internal error in every row but the link
  // to a pipe, which resolves to itself).
  test.each(legacyNames)(
    "an imported key naming %s is dropped by a fork and a load, which open nothing and grant nothing",
    async (_label, make) => {
      await using fixture = await createAcpFixture()
      await importLegacy(fixture, [await make(fixture.root)])
      const opened = pipe.connections
      const acp = await startAcp(fixture)
      const forked = await (async () => {
        try {
          const forked = await acp.request("session/fork", {
            cwd: fixture.home,
            sessionId: sessionID,
            mcpServers: [],
          })
          await acp.request("session/load", { cwd: fixture.home, sessionId: sessionID, mcpServers: [] })
          return forked
        } finally {
          await acp.close()
        }
      })()

      for (const id of [sessionID, forked.sessionId]) {
        const info = await exported(fixture, id)
        expect({ id, metadata: info.metadata, permissions: info.permissions ?? [] }).toEqual({
          id,
          metadata: { host: "tui" },
          permissions: [],
        })
      }
      expect(pipe.connections - opened).toBe(0)
    },
    IMPORT_ROW_LIMIT,
  )

  // Spec §4.5 (class 13). Every door that takes additional directories refuses a folder that is not there as the
  // server's create and `PUT …/directories` refuse such an entry: invalid params, `field: "directories"`, the folder
  // named, before the server is asked about it (its trust answer for a folder that is not there is a failure that names
  // nothing). Nothing is created, forked or set. Mutation: drop the stat step of `ACPDirectories.parse` (each door
  // answers -32603 "Internal error").
  test(
    "a missing additional directory is refused as invalid params by new, load, resume and fork, and nothing changes",
    async () => {
      await using fixture = await createAcpFixture()
      const gone = path.join(fixture.root, "gone")
      const acp = await startAcp(fixture)
      try {
        const created = await acp.request("session/new", { cwd: fixture.home, mcpServers: [] })
        const count = async () => (await acp.request<Listed>("session/list", { cwd: fixture.home })).sessions.length
        const before = await count()
        for (const method of ["session/new", "session/load", "session/resume", "session/fork"]) {
          const answer = await acp.send(method, {
            cwd: fixture.home,
            ...(method === "session/new" ? {} : { sessionId: created.sessionId }),
            additionalDirectories: [gone],
            mcpServers: [],
          })
          expect({ method, error: answer.error }).toMatchObject({
            method,
            error: {
              code: -32602,
              message: expect.stringContaining(`${gone} cannot be a working directory: it is not there`),
              data: { field: "directories" },
            },
          })
        }
        expect(await count()).toBe(before)
      } finally {
        await acp.close()
      }
    },
    ROW_LIMIT,
  )

  // The coordinator decision of 10 Dec after review round 4 (classes 3, 7 and 13), through the real server: a fork whose
  // additional directory is a folder on a mapped network drive, whose real path is the share the server's
  // `WorkingDirectories` refuses, is refused typed and no fork remains; the control, the same folder by its local name,
  // forks with it. The agent's real-path step refuses the folder before the fork; with that step dropped the real server
  // refuses the fork's PUT and the agent removes the fork, so the row still passes (checked on Windows with a mapped
  // drive). Mutation: drop the real-path step of `ACPDirectories.parse` and the removal of the fork in
  // `ACPService.forkSession` (the fork stays in the list).
  test.skipIf(!hasMappedDrive)(
    "a fork of a folder on a mapped network drive is refused and leaves no fork, and its local name forks",
    async () => {
      await using fixture = await createAcpFixture()
      const made = await folders(fixture)
      const mapped = await mapDrive(driveShare)
      expect(mapped).toBeDefined()
      const acp = await startAcp(fixture)
      try {
        const created = await acp.request("session/new", { cwd: fixture.home, mcpServers: [] })
        // A session with no message cannot be forked.
        await acp.request("session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "hi" }] })
        const listed = async () => (await acp.request<Listed>("session/list", { cwd: fixture.home })).sessions
        const onDrive = `${mapped!.drive}${(await fs.realpath(made.a)).slice(2)}`
        expect(existsSync(onDrive)).toBe(true)

        const refusedFork = await acp.send("session/fork", {
          cwd: fixture.home,
          sessionId: created.sessionId,
          additionalDirectories: [onDrive],
          mcpServers: [],
        })
        // The agent refuses it first, by its real path; the server's refusal of the PUT is the same answer when the
        // agent lets it through. Either names the folder.
        expect(refusedFork.error?.code).toBe(-32602)
        expect(JSON.stringify(refusedFork.error)).toContain(JSON.stringify(onDrive).slice(1, -1))
        expect((await listed()).map((item) => item.sessionId)).toEqual([created.sessionId])

        const forked = await acp.request("session/fork", {
          cwd: fixture.home,
          sessionId: created.sessionId,
          additionalDirectories: [made.a],
          mcpServers: [],
        })
        expect(
          Object.fromEntries((await listed()).map((item) => [item.sessionId, item.additionalDirectories])),
        ).toEqual({ [created.sessionId]: undefined, [forked.sessionId]: [made.a] })
      } finally {
        await acp.close()
        await mapped?.unmap()
      }
    },
    ROW_LIMIT,
  )

  // §5.0 row 28 through the real server (class 4). Outside Windows a backslash is part of a folder's name, and an allow
  // placed for `<root>/a\b` would read it as a separator. A resume that names it is refused with the typed error before
  // anything is written, and the read of `<root>/a/b` asks. Mutation: drop the backslash from both checks (the resume
  // answers and the read does not ask). On Windows a backslash is the separator, so the row does not apply.
  test.skipIf(process.platform === "win32")(
    "a resume that names a folder with a backslash is refused, and the folder it would open is not granted",
    async () => {
      const target = { file: "" }
      await using fixture = await createAcpFixture({ respond: promptReadingModel(() => target.file) })
      const nested = path.join(fixture.root, "a", "b")
      await fs.mkdir(nested, { recursive: true })
      await fs.mkdir(path.join(fixture.root, "a\\b"))
      await Bun.write(path.join(nested, "notes.txt"), "notes of a/b\n")
      const acp = await startAcp(fixture)
      try {
        const created = await acp.request("session/new", { cwd: fixture.home, mcpServers: [] })
        const resumed = await acp.send("session/resume", {
          cwd: fixture.home,
          sessionId: created.sessionId,
          additionalDirectories: [path.join(fixture.root, "a\\b")],
        })
        expect(resumed.error).toMatchObject({
          code: -32602,
          data: { additionalDirectory: path.join(fixture.root, "a\\b") },
        })
        expect(await readIn(fixture, acp, target, created.sessionId, path.join(nested, "notes.txt"))).toEqual(refused)
      } finally {
        await acp.close()
      }
    },
    ROW_LIMIT,
  )
})
