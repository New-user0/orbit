import { expect, test } from "bun:test"
import os from "node:os"
import path from "node:path"
import { ORBIT_VERSION } from "../src/version"
import { runOrb } from "./fixture/orb"
import { tmpdir } from "./fixture/tmpdir"

const session = (id: string, directory: string) => ({
  info: {
    id,
    projectID: "global",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 2 },
    title: "Exported session",
    location: { directory },
  },
  messages: [{ id: "msg_first", type: "user", text: "First", time: { created: 1 } }],
})

// The server refuses a session ID that Orbit did not make with a 400 that says why (`InvalidRequestError`, field
// `info.id`). `orb session import` is a door of that refusal, so it prints the server's reason and the field, not only
// the status text "Bad Request" (class 13). The real route answers here, through a private server in the folder.
// Limit 75 s: two starts of `orb` with a private server. Under four busy loops with import-export.test.ts beside it, six
// runs took at most 12.6 s (Windows). Two plain starts took at most 35.1 s over 50 loaded runs (import-export.test.ts),
// and twice the larger, rounded up to 5 s, is 75 s.
test("orb session import prints the server's reason when it refuses a malformed session ID", async () => {
  await using home = await tmpdir()
  const folder = path.join(home.path, "work")
  // The `ses` prefix with a path in it: the old check took any ID that began with `ses`.
  await Bun.write(path.join(folder, "forged.json"), JSON.stringify(session("ses_../../escape", folder)))
  await Bun.write(path.join(folder, "valid.json"), JSON.stringify(session("ses_0123456789abImportRefusals", folder)))
  const run = (file: string) =>
    runOrb(["session", "import", path.join(folder, file), "--directory", folder, "--standalone", "--trust"], {
      home: home.path,
    })

  const refused = await run("forged.json")
  expect({ code: refused.exitCode, stdout: refused.stdout, stderr: refused.stderr }).toEqual({
    code: 1,
    stdout: "",
    stderr: `Failed to import session: The imported session ID does not have the shape of an Orbit session ID (info.id)${os.EOL}`,
  })

  // Control: an ID Orbit makes imports through the same door.
  const imported = await run("valid.json")
  expect({ code: imported.exitCode, stdout: imported.stdout }).toEqual({
    code: 0,
    stdout: `Imported session: ses_0123456789abImportRefusals${os.EOL}`,
  })
}, 75_000)

// What another server, or one behind a proxy, might answer instead. A reason without a field prints alone, a body that
// is not an error document falls back to the status text, and the server's text cannot act on the terminal (class 9).
const answers = [
  [
    "a reason without a field",
    () => Response.json({ _tag: "SessionNotFoundError", message: "Session not found: ses_gone" }, { status: 404 }),
    "Failed to import session: Session not found: ses_gone",
  ],
  [
    "a body that is not an error document",
    () => new Response("upstream down", { status: 502, statusText: "Bad Gateway" }),
    "Failed to import session: Bad Gateway",
  ],
  [
    "a reason with control characters",
    () =>
      Response.json(
        { _tag: "InvalidRequestError", message: "Refused\x1b]0;owned\x07\nnext", field: "info\x1b[2Jid" },
        { status: 400 },
      ),
    String.raw`Failed to import session: Refused\x1b]0;owned\x07\nnext (info\x1b[2Jid)`,
  ],
] as const

// Limit 30 s: one start of `orb`. Locally under four busy loops a row took at most 5.6 s; one plain start took at most
// 13.4 s over 50 loaded runs (import-export.test.ts), and twice that, rounded up to 5 s, is 30 s.
test.each(answers)(
  "orb session import prints %s from a refusing server",
  async (_, answer, printed) => {
    await using home = await tmpdir()
    const file = path.join(home.path, "session.json")
    await Bun.write(file, JSON.stringify(session("ses_0123456789abImportRefusals", home.path)))
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const url = new URL(request.url)
        if (url.pathname === "/api/info")
          return Response.json({ version: ORBIT_VERSION, pid: process.pid, urls: [], paths: { tmp: "/tmp/orbit" } })
        if (url.pathname === "/api/location/trust")
          return Response.json({
            directory: url.searchParams.get("location[directory]") ?? "",
            trusted: true,
            persistent: true,
            source: "saved",
            withheld: [],
            changed: [],
          })
        if (url.pathname === "/api/location")
          return Response.json({
            directory: home.path,
            project: { id: "global", directory: home.path, canonical: home.path },
          })
        if (url.pathname === "/api/experimental/session/import") return answer()
        return new Response("Not found", { status: 404 })
      },
    })

    try {
      const result = await runOrb(
        ["session", "import", file, "--directory", home.path, "--server", server.url.toString()],
        { home: home.path },
      )
      expect({ code: result.exitCode, stdout: result.stdout, stderr: result.stderr }).toEqual({
        code: 1,
        stdout: "",
        stderr: `${printed}${os.EOL}`,
      })
    } finally {
      await server.stop(true)
    }
  },
  30_000,
)
