import { expect, test, setDefaultTimeout } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ORBIT_VERSION } from "../src/version"
import { runOrb } from "./fixture/orb"
import { CLI_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

setDefaultTimeout(CLI_STALL_LIMIT)

const info = {
  id: "ses_export_test",
  projectID: "global",
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 2 },
  title: "Exported session",
  location: { directory: "/project" },
}
const transfer = {
  info,
  messages: [
    { id: "msg_first", type: "user", text: "First", time: { created: 1 } },
    { id: "msg_second", type: "user", text: "Second", time: { created: 2 } },
  ],
}
const sanitizedTransfer = {
  info: {
    ...info,
    title: "[redacted:session-title:ses_export_test]",
    location: { directory: "/[redacted:session-directory:ses_export_test]" },
  },
  messages: [
    {
      id: "msg_first",
      type: "user",
      text: "[redacted:text:msg_first]",
      time: { created: 1 },
    },
    {
      id: "msg_second",
      type: "user",
      text: "[redacted:text:msg_second]",
      time: { created: 2 },
    },
  ],
}

const status = () => Response.json({ version: ORBIT_VERSION, pid: process.pid, urls: [], paths: { tmp: "/tmp/orbit" } })
// An import asks whether the folder the session lands in is trusted first; these servers say it is.
const trusted = (url: URL) =>
  Response.json({
    directory: url.searchParams.get("location[directory]") ?? "",
    trusted: true,
    persistent: true,
    source: "saved",
    withheld: [],
    changed: [],
  })

async function run(args: string[], stdin?: string) {
  const result = await runOrb(args, { stdin })
  return [result.stdout, result.stderr, result.exitCode] as const
}

// Two `orb` starts one after the other. Limit 70 s: over 50 loaded runs (4 cores, busy loops, three files at once, cold
// transpiler cache) the row took p50 15.4 s, p95 26.4 s and at most 35.1 s, and a start of `orb` from source cannot be
// made faster than that on a loaded runner. The earlier 15 s failed on a runner (45902385785).
test(
  "export is raw by default and supports explicit sanitization",
  async () => {
    const sanitization: string[] = []
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const url = new URL(request.url)
        if (url.pathname === "/api/info") return status()
        if (url.pathname === `/api/session/${info.id}`) return Response.json({ data: info })
        if (url.pathname === `/api/experimental/session/${info.id}/export`) {
          sanitization.push(url.searchParams.get("sanitize") ?? "")
          return Response.json({ data: url.searchParams.get("sanitize") === "true" ? sanitizedTransfer : transfer })
        }
        return new Response("Not found", { status: 404 })
      },
    })

    try {
      const [stdout, , exitCode] = await run(["session", "export", info.id, "--server", server.url.toString()])
      const exported = JSON.parse(stdout)

      expect(exitCode).toBe(0)
      expect(exported).toEqual(transfer)

      const [sanitized, , sanitizedExitCode] = await run([
        "session",
        "export",
        info.id,
        "--sanitize",
        "--server",
        server.url.toString(),
      ])
      expect(sanitizedExitCode).toBe(0)
      expect(JSON.parse(sanitized)).toEqual(sanitizedTransfer)
      expect(sanitization).toEqual(["false", "true"])
    } finally {
      await server.stop(true)
    }
  },
  CLI_STALL_LIMIT,
)

// Limit 30 s: at most 13.4 s over 50 loaded runs (4 cores, busy loops, three files at once, cold transpiler cache; p50
// 6.0 s, p95 11.6 s): one start of `orb`.
test(
  "export requires a session outside an interactive terminal",
  async () => {
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const url = new URL(request.url)
        if (url.pathname === "/api/info") return status()
        if (url.pathname === "/api/location") {
          return Response.json({
            directory: "/project",
            project: { id: "global", directory: "/project", canonical: "/project" },
          })
        }
        if (url.pathname === "/api/session") return Response.json({ data: [], cursor: {} })
        return new Response("Not found", { status: 404 })
      },
    })

    try {
      const [stdout, stderr, exitCode] = await run(["session", "export", "--server", server.url.toString()])

      expect(exitCode).toBe(1)
      expect(stdout).toBe("")
      expect(stderr).toBe(`Pass a session ID when running without an interactive terminal${os.EOL}`)
    } finally {
      await server.stop(true)
    }
  },
  CLI_STALL_LIMIT,
)

test("export reports a missing session without a stack trace", async () => {
  const sessionID = "ses_missing"
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/info") return status()
      if (url.pathname === `/api/experimental/session/${sessionID}/export`) {
        return Response.json(
          { _tag: "SessionNotFoundError", sessionID, message: `Session not found: ${sessionID}` },
          { status: 404 },
        )
      }
      return new Response("Not found", { status: 404 })
    },
  })

  try {
    const [stdout, stderr, exitCode] = await run(["session", "export", sessionID, "--server", server.url.toString()])

    expect(exitCode).toBe(1)
    expect(stdout).toBe("")
    expect(stderr).toBe(`Session not found: ${sessionID}${os.EOL}`)
  } finally {
    await server.stop(true)
  }
})

test("import validates a file and sends it to the resolved location", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-import-"))
  const file = path.join(root, "session.json")
  await fs.writeFile(file, JSON.stringify(transfer))
  let imported: unknown
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/info") return status()
      if (url.pathname === "/api/location/trust") return trusted(url)
      if (url.pathname === "/api/location") {
        return Response.json({
          directory: root,
          project: { id: "global", directory: root, canonical: root },
        })
      }
      if (url.pathname === "/api/experimental/session/import") {
        imported = await request.json()
        return Response.json({ data: { ...info, location: { directory: root } } })
      }
      return new Response("Not found", { status: 404 })
    },
  })

  try {
    const [stdout, , exitCode] = await run([
      "session",
      "import",
      file,
      "--directory",
      root,
      "--server",
      server.url.toString(),
    ])

    expect(exitCode).toBe(0)
    expect(stdout).toBe(`Imported session: ${info.id}${os.EOL}`)
    expect(imported).toEqual({ ...transfer, location: { directory: root } })
  } finally {
    await server.stop(true)
    await fs.rm(root, { recursive: true, force: true })
  }
})

// A checkpoint's `retain` is a message ID read from the file (class 5): a spelling that is not one is refused before any
// request goes out (class 7), and a valid one travels with the document.
test("import refuses a checkpoint whose retain is not a message ID, and sends a valid one", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-import-retain-"))
  const checkpoint = (retain: string) => ({
    id: "msg_checkpoint",
    type: "compaction",
    status: "completed",
    reason: "manual",
    summary: "Summary",
    recent: "",
    retain,
    time: { created: 3 },
  })
  const document = (retain: string) => ({ ...transfer, messages: [...transfer.messages, checkpoint(retain)] })
  const requests: string[] = []
  let imported: unknown
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      requests.push(url.pathname)
      if (url.pathname === "/api/info") return status()
      if (url.pathname === "/api/location/trust") return trusted(url)
      if (url.pathname === "/api/location")
        return Response.json({ directory: root, project: { id: "global", directory: root, canonical: root } })
      if (url.pathname === "/api/experimental/session/import") {
        imported = await request.json()
        return Response.json({ data: { ...info, location: { directory: root } } })
      }
      return new Response("Not found", { status: 404 })
    },
  })

  try {
    const send = async (name: string, retain: string) => {
      const file = path.join(root, name)
      await fs.writeFile(file, JSON.stringify(document(retain)))
      return run(["session", "import", file, "--directory", root, "--server", server.url.toString()])
    }
    const [, , refused] = await send("forged.json", "../x")
    expect(refused).toBe(1)
    expect(imported).toBeUndefined()
    expect(requests).not.toContain("/api/experimental/session/import")

    // Control: the same file with a message ID imports and keeps the reference.
    const [, , accepted] = await send("valid.json", "msg_second")
    expect(accepted).toBe(0)
    expect(imported).toMatchObject({ messages: [{}, {}, { type: "compaction", retain: "msg_second" }] })
  } finally {
    await server.stop(true)
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("import reports an existing session without a stack trace", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-import-conflict-"))
  const file = path.join(root, "session.json")
  await fs.writeFile(file, JSON.stringify(transfer))
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/info") return status()
      if (url.pathname === "/api/location/trust") return trusted(url)
      if (url.pathname === "/api/location") {
        return Response.json({
          directory: root,
          project: { id: "global", directory: root, canonical: root },
        })
      }
      if (url.pathname === "/api/experimental/session/import") return new Response("Conflict", { status: 409 })
      return new Response("Not found", { status: 404 })
    },
  })

  try {
    const [stdout, stderr, exitCode] = await run(["session", "import", file, "--server", server.url.toString()])

    expect(exitCode).toBe(0)
    expect(stdout).toBe("")
    expect(stderr).toBe(`Session already exists${os.EOL}`)
  } finally {
    await server.stop(true)
    await fs.rm(root, { recursive: true, force: true })
  }
})
