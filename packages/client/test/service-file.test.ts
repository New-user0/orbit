import { afterAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { runProgram } from "../../core/test/fixture/run-program"
import { ignoredXdg } from "../../util/test/fixture/xdg-spellings"
import { fallback } from "../src/service-file"

// Class 3: `orb serve --service` runs in the home folder and writes service.json in Orbit's state folder, and a client
// started in any other folder looks for it there when no file is named. A relative XDG_STATE_HOME read as typed was a
// different folder in each. Orbit's global folders ignore one, as the XDG Base Directory spec says, and so does the
// client, which cannot import them, so the client keeps its own copy of the check, held here to the same answer.

const roots = pathToFileURL(path.join(import.meta.dir, "..", "..", "util", "src", "global-roots.ts")).href
const root = await mkdtemp(path.join(os.tmpdir(), "orbit-service-file-"))
afterAll(() => rm(root, { recursive: true, force: true }))

describe("the client looks for service.json in the state folder the service writes it to", () => {
  test.each([...ignoredXdg(), "", path.join(root, "absolute")])("XDG_STATE_HOME %p", async (spelling) => {
    const before = process.env.XDG_STATE_HOME
    process.env.XDG_STATE_HOME = spelling
    const client = fallback()
    if (before === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = before
    const result = await runProgram(
      [
        process.execPath,
        "-e",
        `const { roots } = await import(${JSON.stringify(roots)}); console.log(roots("orbit").state)`,
      ],
      { env: { ...process.env, XDG_STATE_HOME: spelling } },
    )
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    expect(client).toBe(path.join(result.stdout.toString().trim(), "service.json"))
  })
})

// Both clients, started in a folder that holds the file a relative value names, read the one in the home folder; an
// absolute value is still used.
describe("the Effect and Promise clients discover the service in the home folder when XDG_STATE_HOME is relative", () => {
  test.each([
    ["st", "home"],
    [path.join(root, "absolute"), "absolute"],
  ])("XDG_STATE_HOME %p finds the %s service", async (spelling, expected) => {
    const pid = 4242
    using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) =>
        new URL(request.url).pathname === "/api/info"
          ? Response.json({ version: "test", pid })
          : new Response(null, { status: 404 }),
    })
    const start = path.join(root, `start-${expected}`)
    const home = path.join(root, `home-${expected}`)
    const register = async (state: string, password: string) => {
      await mkdir(path.join(state, "orbit"), { recursive: true })
      await writeFile(
        path.join(state, "orbit", "service.json"),
        JSON.stringify({ url: server.url.origin, pid, version: "test", password }),
      )
    }
    await register(path.join(start, "st"), "start")
    await register(path.join(home, ".local", "state"), "home")
    await register(path.join(root, "absolute"), "absolute")
    const result = await runProgram([process.execPath, path.join(import.meta.dir, "fixture", "discover-default.ts")], {
      cwd: start,
      env: {
        ...process.env,
        XDG_STATE_HOME: spelling,
        ...(process.platform === "win32" ? { USERPROFILE: home } : { HOME: home }),
      },
    })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    expect(JSON.parse(result.stdout.toString())).toEqual([expected, expected])
  })
})
