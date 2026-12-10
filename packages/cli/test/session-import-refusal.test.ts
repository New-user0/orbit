import { NodeFileSystem } from "@effect/platform-node"
import { Global } from "@orbit/util/global"
import { expect, spyOn, test, setDefaultTimeout } from "bun:test"
import { Cause, Effect, Exit, Option } from "effect"
import os from "node:os"
import path from "node:path"
import importSession from "../src/commands/handlers/session/import"
import { ORBIT_VERSION } from "../src/version"
import { runOrb } from "./fixture/orb"
import { tmpdir } from "./fixture/tmpdir"
import { CLI_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

setDefaultTimeout(CLI_STALL_LIMIT)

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

// The server refuses a session ID without the generated shape with a 400 that says why (`InvalidRequestError`, field
// `info.id`). `orb session import` is a door of that refusal, so it prints the server's reason and the field, not only
// the status text "Bad Request" (class 13). The real route answers here, through a private server in the folder.
// Limit 75 s: two starts of `orb` with a private server. Under four busy loops with import-export.test.ts beside it, six
// runs took at most 12.6 s (Windows). Two plain starts took at most 35.1 s over 50 loaded runs (import-export.test.ts),
// and twice the larger, rounded up to 5 s, is 75 s.
test(
  "orb session import prints the server's reason when it refuses a malformed session ID",
  async () => {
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
      stderr: `Failed to import session: The imported session ID does not have the shape of a generated session ID, as one chosen when the session was created may not. Give the file a new generated session ID, and first remove the session it was exported from if that is still stored here, since the file's messages keep their IDs (info.id)${os.EOL}`,
    })

    // Control: an ID of the generated shape imports through the same door.
    const imported = await run("valid.json")
    expect({ code: imported.exitCode, stdout: imported.stdout }).toEqual({
      code: 0,
      stdout: `Imported session: ses_0123456789abImportRefusals${os.EOL}`,
    })
  },
  CLI_STALL_LIMIT,
)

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

// Each row runs the handler in this process against a server that answers as told, so the reason it prints is seen
// with its exit code and nothing else written.
test.each(answers)("orb session import prints %s from a refusing server", async (_, answer, printed) => {
  await using home = await tmpdir()
  const file = path.join(home.path, "session.json")
  await Bun.write(file, JSON.stringify(session("ses_0123456789abImportRefusals", home.path)))
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/info") return Response.json({ version: ORBIT_VERSION })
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
  const out: string[] = []
  const err: string[] = []
  const stdout = spyOn(process.stdout, "write").mockImplementation(
    ((text: string) => (out.push(String(text)), true)) as never,
  )
  const stderr = spyOn(process.stderr, "write").mockImplementation(
    ((text: string) => (err.push(String(text)), true)) as never,
  )
  const code = process.exitCode
  process.exitCode = 0
  const exit = await Effect.runPromiseExit(
    importSession({
      file,
      directory: Option.some(home.path),
      server: Option.some(server.url.origin),
      standalone: false,
      trust: false,
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Global.layerWith({ config: path.join(home.path, "config"), state: path.join(home.path, "state") }),
      ),
      Effect.provide(NodeFileSystem.layer),
    ),
  )
  const result = { code: process.exitCode, stdout: out.join(""), stderr: err.join("") }
  // Bun keeps the last code when it is set to undefined, and a refusal's 1 would fail the test run.
  process.exitCode = code ?? 0
  stdout.mockRestore()
  stderr.mockRestore()
  await server.stop(true)
  if (Exit.isFailure(exit)) throw Cause.squash(exit.cause)
  expect(result).toEqual({ code: 1, stdout: "", stderr: `${printed}${os.EOL}` })
})
