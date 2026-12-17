// Class 10 (FU-M4-001), P7. On a terminal `orb session list` pages its output through a pager that it starts by a bare
// name, `cmd /c more` on Windows, in the folder `orb` was typed in. cross-spawn found that name with its own lookup,
// which tries the working folder before PATH, and read the `#!` line of the `cmd.cmd` it found there: the folder's file
// ran as a script and the list was never shown. The child is the real CLI in that folder; a preload says its output is
// a terminal, which a test's pipe is not. The oracle is the same run with no decoy planted.
import path from "node:path"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { decoy } from "../../core/test/fixture/decoy"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { ORBIT_VERSION } from "../src/version"
import { runOrb } from "./fixture/orb"

const sessions = [{ id: "ses_paged", title: "Paged session", time: { created: 1, updated: 1 } }].map((session) => ({
  ...session,
  projectID: "global",
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  location: { directory: "/project" },
}))

async function list(folder: string, scratch: string) {
  const preload = path.join(scratch, "terminal.ts")
  await Bun.write(preload, `Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true })\n`)
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/info")
        return Response.json({ version: ORBIT_VERSION, pid: process.pid, urls: [], paths: { tmp: "/tmp/orbit" } })
      if (url.pathname === "/api/location")
        return Response.json({
          directory: "/project",
          project: { id: "global", directory: "/project", canonical: "/project" },
        })
      if (url.pathname === "/api/session") return Response.json({ data: sessions, cursor: {} })
      return new Response("Not found", { status: 404 })
    },
  })
  try {
    return await runOrb(["session", "list", "--server", server.url.toString()], {
      cwd: folder,
      // The CLI's own bunfig, which the folder under test does not hold, and the terminal.
      bun: [`--config=${path.join(import.meta.dir, "..", "bunfig.toml")}`, `--preload=${preload}`],
      // AGENTS.md class 14: a shell that sets this variable would hide the lookup in the working folder.
      env: { NoDefaultCurrentDirectoryInExePath: undefined },
    })
  } finally {
    await server.stop(true)
  }
}

describe.skipIf(process.platform !== "win32")("the pager of orb session list", () => {
  for (const planted of [false, true])
    test(`starts the cmd of PATH, never a cmd.cmd with a #! line of the folder${planted ? "" : " (oracle)"}`, async () => {
      await using folder = await tmpdir("orbit-pager-folder-")
      // The preload lives outside the folder under test.
      await using scratch = await tmpdir("orbit-pager-preload-")
      const ran = planted ? await Effect.runPromise(decoy(folder.path, "cmd", "shebang-cmd")) : async () => []

      const result = await list(folder.path, scratch.path)

      expect(await ran()).toEqual([])
      expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({ exitCode: 0, stderr: "" })
      // `more` showed the list, with its tabs turned into spaces.
      expect(result.stdout).toMatch(/^ses_paged\s+Paged session\s/m)
    }, 60_000)
})
