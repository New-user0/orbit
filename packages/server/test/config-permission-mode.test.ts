// clients-ux-18 T15 (spec §2.7a): the starting mode, permissions-5b's `permission_mode`, is writable through
// `PATCH /api/experimental/config`, the route the TUI's `/config` row uses. The route writes only the person's own global
// file, so a project's `orbit.json` is never touched, and `null` removes the key. Drives the real route and the real
// `session.create` of the real server.
import { expect, setDefaultTimeout, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { createSession, modeFiles, modeOf, startModeServer } from "./fixture/mode-http"
import { SERVER_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

setDefaultTimeout(SERVER_STALL_LIMIT)

// Mutation: drop the key from `Config.Patch`, and the write never reaches the file.
test("the default mode is writable through config.update", async () => {
  await using tmp = await tmpdir("orbit-mode-config-")
  const project = { language: "English" }
  const repo = await modeFiles(tmp.path, { project })
  const projectFile = path.join(repo, "orbit.json")
  const globalFile = path.join(tmp.path, "config", "orbit.json")
  const projectBefore = await fs.readFile(projectFile, "utf8")
  const server = await startModeServer(tmp.path)
  try {
    const set = await server.request("PATCH", "/api/experimental/config", { permission_mode: "plan" })
    expect(set.status).toBeLessThan(300)
    expect(JSON.parse(await fs.readFile(globalFile, "utf8"))).toMatchObject({ permission_mode: "plan" })
    expect(await fs.readFile(projectFile, "utf8")).toBe(projectBefore)
    const planned = await createSession(server)
    expect((await modeOf(server, planned)).body.data).toMatchObject({ mode: "plan", root: planned })

    const removed = await server.request("PATCH", "/api/experimental/config", { permission_mode: null })
    expect(removed.status).toBeLessThan(300)
    expect(JSON.parse(await fs.readFile(globalFile, "utf8"))).not.toHaveProperty("permission_mode")
    expect(await fs.readFile(projectFile, "utf8")).toBe(projectBefore)
    const plain = await createSession(server)
    expect((await modeOf(server, plain)).body.data).toMatchObject({ mode: "default", root: plain })
  } finally {
    await server.close()
  }
})

// Class 7: a mode this build does not know is refused when it is decoded, so it never reaches the person's file, where
// it would fail every later read of it. Control (class 14): a known mode in the same file is written. Mutation: decode
// the key as a plain string, and the unknown mode is written.
test("an unknown default mode is a 400 and the global file keeps what it had", async () => {
  await using tmp = await tmpdir("orbit-mode-config-")
  await modeFiles(tmp.path, {})
  const globalFile = path.join(tmp.path, "config", "orbit.json")
  const server = await startModeServer(tmp.path)
  try {
    expect(
      (await server.request("PATCH", "/api/experimental/config", { permission_mode: "accept-edits" })).status,
    ).toBeLessThan(300)
    const refused = await server.request("PATCH", "/api/experimental/config", { permission_mode: "yolo" })
    expect(refused.status).toBe(400)
    expect(JSON.parse(await fs.readFile(globalFile, "utf8"))).toMatchObject({ permission_mode: "accept-edits" })
    const started = await createSession(server)
    expect((await modeOf(server, started)).body.data).toMatchObject({ mode: "accept-edits", root: started })
  } finally {
    await server.close()
  }
})
