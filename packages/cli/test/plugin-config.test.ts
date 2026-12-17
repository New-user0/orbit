import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { writePluginConfig } from "../src/commands/handlers/plugin/add"
import { removePluginConfig } from "../src/commands/handlers/plugin/remove"
import { writeMcpConfig } from "../src/commands/handlers/mcp/add"
import { heldWrite } from "../../core/test/fixture/held-write"
import { canLinkFile } from "../../core/test/fixture/symlink"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { CLI_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

// `orb plugin add` and `orb plugin remove` write the global config whole, through a temporary file renamed over it. A
// server or TUI that reloads the config holds it open for a moment, and on Windows a rename over an open file fails, so
// the write waits for the reader (packages/util/src/replace-file.ts) instead of failing the command.
test("plugin add and remove write the config whole while a reader still has it open", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "config", "orbit.jsonc")
  await fs.mkdir(path.dirname(file), { recursive: true })
  await Bun.write(file, '{\n  // kept\n  "shell": "bash"\n}\n')

  const reader = await fs.open(file, "r")
  const released = Bun.sleep(300).then(() => reader.close())
  expect(await writePluginConfig(file, "orbit-plugin-demo")).toBe(true)
  await released
  expect(await fs.readFile(file, "utf8")).toBe('{\n  // kept\n  "shell": "bash",\n  "plugins": [\n    "orbit-plugin-demo"\n  ]\n}\n')
  expect(await writePluginConfig(file, "orbit-plugin-demo")).toBe(false)

  const again = await fs.open(file, "r")
  const freed = Bun.sleep(300).then(() => again.close())
  expect(await removePluginConfig(file, "orbit-plugin-demo")).toBe(true)
  await freed
  expect(await fs.readFile(file, "utf8")).toBe('{\n  // kept\n  "shell": "bash",\n  "plugins": []\n}\n')
  expect(await removePluginConfig(file, "orbit-plugin-demo")).toBe(false)
  expect(await fs.readdir(path.dirname(file))).toEqual(["orbit.jsonc"])
}, CLI_STALL_LIMIT)

// `orb mcp add` writes the project or global config the same way, so a reload never reads half of it.
const server = { type: "local", command: ["serve"] }

test("MCP add keeps the old config whole during the write", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "orbit.json")
  const old = '{\n  "shell": "bash"\n}\n'
  await fs.writeFile(file, old)
  const original = path.join(tmp.path, "original.json")
  await fs.link(file, original)
  const held = heldWrite()
  const writing = writeMcpConfig(file, "demo", server, async (target, text, options) => {
    const half = Math.floor(text.length / 2)
    await fs.writeFile(target, text.slice(0, half), options)
    await held.pause()
    await fs.appendFile(target, text.slice(half))
  })
  const during = await Promise.all([held.read(file), writing])
  expect(during[0]).toBe(old)
  expect(await Bun.file(file).json()).toEqual({ shell: "bash", mcp: { servers: { demo: server } } })
  expect(await fs.readFile(original, "utf8")).toBe(old)
  if (process.platform !== "win32") expect((await fs.stat(file)).mode & 0o777).toBe(0o600)
})

test.skipIf(!canLinkFile)("MCP add keeps the config symlink and updates its target", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "orbit.json")
  const target = path.join(tmp.path, "dotfiles", "settings.json")
  await Bun.write(target, '{"shell":"bash"}\n')
  await fs.symlink(target, file)
  await writeMcpConfig(file, "demo", server)
  expect(await fs.readlink(file)).toBe(target)
  expect(await Bun.file(target).json()).toEqual({ shell: "bash", mcp: { servers: { demo: server } } })
})

test("MCP add creates a missing config directory", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, ".orbit", "orbit.json")
  await writeMcpConfig(file, "demo", server)
  expect(await Bun.file(file).json()).toEqual({ mcp: { servers: { demo: server } } })
  expect(await fs.readdir(path.dirname(file))).toEqual(["orbit.json"])
  if (process.platform !== "win32") expect((await fs.stat(file)).mode & 0o777).toBe(0o600)
})
