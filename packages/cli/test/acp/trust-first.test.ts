import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "../fixture/tmpdir"
import { makeSession, rpcError, startWire } from "./wire-fixture"

// trust-first over the wire, in this process: the editor picks the folder of each ACP session, and no session opens in a
// folder that is not trusted (class 12). `trust-first.subprocess.test.ts` runs the same doors against a real server; these
// pin how the agent carries the refusal to the editor: a JSON-RPC error whose data says what it is and names the folder,
// so the editor can tell it from a failure (class 13).
const refusal = {
  _tag: "UntrustedFolderError",
  directory: "/workspace",
  persistent: true,
  message: "/workspace is not trusted. Trust it with `orb trust`, or start `orb` there and answer the question.",
}

describe("acp trust-first over the wire", () => {
  test("session/new carries the server's refusal of an untrusted folder to the editor as a typed error", async () => {
    await using acp = await startWire({
      fetch: (request) =>
        request.method === "POST" && request.path === "/api/session"
          ? Response.json(refusal, { status: 403 })
          : undefined,
    })
    await acp.initialize()

    const error = await rpcError(acp.request("session/new", { cwd: "/workspace", mcpServers: [] }))

    expect(error).toMatchObject({
      code: -32600,
      data: { type: "untrusted_folder", directory: "/workspace", persistent: true },
    })
    expect(error.message).toContain("/workspace is not trusted")
    expect(acp.server.sessions.size).toBe(0)
  })

  test("session/load and session/resume ask about the session's own folder and open nothing in one that is not trusted", async () => {
    const asked: string[] = []
    await using acp = await startWire({
      fetch: (request) => {
        if (request.path !== "/api/location/trust") return undefined
        asked.push(request.query["location[directory]"] ?? "")
        return Response.json({
          directory: "/projects/app\u001b]0;owned\u0007",
          trusted: false,
          persistent: false,
          withheld: [],
          changed: [],
        })
      },
    })
    acp.server.sessions.set("ses_saved", makeSession("ses_saved"))
    await acp.initialize()
    // The agent subscribes to the server's events when it starts, apart from any session. On a cold Windows runner that
    // request reached the server after the first refusal below, where it read as a request made after the answer
    // (`Received: "/api/event"`). Waiting for it here leaves the check below unchanged.
    await acp.until(
      () => acp.server.requests.some((request) => request.path === "/api/event"),
      "the agent's event stream",
    )

    for (const method of ["session/load", "session/resume"] as const) {
      const before = acp.server.requests.length
      const error = await rpcError(acp.request(method, { cwd: "/workspace", sessionId: "ses_saved", mcpServers: [] }))
      expect({ method, error }).toMatchObject({
        method,
        error: {
          code: -32600,
          data: { type: "untrusted_folder", directory: "/projects/app\u001b]0;owned\u0007", persistent: false },
        },
      })
      // The folder's name reaches the editor's text without what would act on a terminal (class 9).
      expect(error.message).toContain("/projects/app")
      expect(error.message).toContain("is not trusted")
      expect(error.message).not.toContain("\u001b")
      // Nothing was attached or replayed after the answer.
      const after = acp.server.requests.slice(before)
      expect(after.at(-1)?.path).toBe("/api/location/trust")
    }
    // Each asked about the folder the saved session works in.
    expect(asked).toEqual(["/workspace", "/workspace"])
  })

  // The editor picks the folder, which need not be the one a person's shell is in, so the advice names it: a bare
  // `orb trust` would trust the shell's folder (class 3). A name no quoting makes safe gets no command (class 9).
  // Mutation: dropping the folder from `trustCommand`'s command fails the first row.
  for (const row of [
    { name: "a plain name", directory: "/projects/app", advice: "Trust it with `orb trust /projects/app`" },
    {
      name: "a name with a terminal escape",
      directory: "/projects/app\u001b]0;owned\u0007",
      advice: "Trust it by typing `orb trust` and the folder",
    },
  ])
    test(`the refusal of an editor's folder with ${row.name} names it in its advice only when it is safe to paste`, async () => {
      await using acp = await startWire({
        fetch: (request) =>
          request.path === "/api/location/trust"
            ? Response.json({ directory: row.directory, trusted: false, persistent: true, withheld: [], changed: [] })
            : undefined,
      })
      acp.server.sessions.set("ses_saved", makeSession("ses_saved"))
      await acp.initialize()
      const error = await rpcError(
        acp.request("session/load", { cwd: "/workspace", sessionId: "ses_saved", mcpServers: [] }),
      )
      expect(error).toMatchObject({ code: -32600, data: { type: "untrusted_folder", directory: row.directory } })
      expect(error.message).toContain(row.advice)
      expect(error.message).not.toContain("\u001b")
    })

  test("session/load opens a session in a trusted folder: the control for the row above", async () => {
    await using acp = await startWire()
    acp.server.sessions.set("ses_saved", makeSession("ses_saved"))
    await acp.initialize()

    await acp.request("session/load", { cwd: "/workspace", sessionId: "ses_saved", mcpServers: [] })
    expect(acp.server.requests.some((request) => request.path === "/api/location/trust")).toBe(true)
  })

  // An additional directory is opened to the session's tools, so every door that takes one asks about each of them
  // too: one that is not trusted is refused with the same typed error, naming it, before a session is created, forked,
  // updated or given directories (class 3, class 12). The control is a trusted additional directory, which each door
  // sets (clients-ux-3-p2: through the session's directories, `PUT /api/session/:sessionID/directories`).
  test("every door that takes additional directories refuses one that is not trusted, and grants a trusted one", async () => {
    // The agent refuses a folder that is not there before the server is asked, so these are real folders.
    await using tmp = await tmpdir()
    const folder = (name: string) => fs.mkdir(path.join(tmp.path, name)).then(() => path.join(tmp.path, name))
    const untrusted = await folder("other")
    await using acp = await startWire({
      fetch: (request) =>
        request.path === "/api/location/trust" && request.query["location[directory]"] === untrusted
          ? Response.json({ directory: untrusted, trusted: false, persistent: true, withheld: [], changed: [] })
          : undefined,
    })
    acp.server.sessions.set("ses_saved", makeSession("ses_saved"))
    await acp.initialize()
    const methods = ["session/new", "session/load", "session/resume", "session/fork"] as const
    const call = (method: (typeof methods)[number], directory: string) =>
      method === "session/new"
        ? acp.request(method, { cwd: "/workspace", mcpServers: [], additionalDirectories: [directory] })
        : acp.request(method, {
            cwd: "/workspace",
            sessionId: "ses_saved",
            mcpServers: [],
            additionalDirectories: [directory],
          })
    const changes = () =>
      acp.server.requests.filter(
        (request) =>
          (request.method === "POST" && /^\/api\/session(\/[^/]+\/fork)?$/.test(request.path)) ||
          request.method === "PATCH" ||
          (request.method === "PUT" && request.path.endsWith("/directories")),
      ).length
    for (const method of methods) {
      const before = changes()
      const error = await rpcError(call(method, untrusted))
      expect({ method, error }).toMatchObject({
        method,
        error: { code: -32600, data: { type: "untrusted_folder", directory: untrusted } },
      })
      expect({ method, changed: changes() - before }).toEqual({ method, changed: 0 })
    }
    // The control: a trusted additional directory, one for each door, is granted by it.
    for (const method of methods) {
      const before = changes()
      await call(method, await folder(`trusted-${method.replace("/", "-")}`))
      expect({ method, changed: changes() > before }).toEqual({ method, changed: true })
    }
  })
})
