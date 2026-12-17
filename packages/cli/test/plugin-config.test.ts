import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Fiber } from "effect"
import { writePluginConfig } from "../src/commands/handlers/plugin/add"
import { removePluginConfig } from "../src/commands/handlers/plugin/remove"
import { addMcpServer, resolveConfigPath, writeMcpConfig } from "../src/commands/handlers/mcp/add"
import { plainPath } from "@orbit/util/plain"
import { runOrb } from "./fixture/orb"
import { startable } from "./fixture/source-run"
import { DEADLINE_MS, heldWrite } from "../../core/test/fixture/held-write"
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
  if (process.platform !== "win32") await fs.chmod(file, 0o644)
  const original = path.join(tmp.path, "original.json")
  await fs.link(file, original)
  const held = heldWrite()
  const writing = writeMcpConfig(file, "demo", server, tmp.path, { write: held.write })
  const during = await Promise.all([held.read(file), writing])
  expect(during[0]).toBe(old)
  expect(await Bun.file(file).json()).toEqual({ shell: "bash", mcp: { servers: { demo: server } } })
  expect(await fs.readFile(original, "utf8")).toBe(old)
  if (process.platform !== "win32") expect((await fs.stat(file)).mode & 0o777).toBe(0o644)
})

test("MCP add stops at once when interrupted while it reads the config", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "orbit.json")
  const old = '{"shell":"bash"}\n'
  await fs.writeFile(file, old)
  // Stands in for a config linked to an unreachable share or a FIFO, whose read can stay pending.
  const started = Promise.withResolvers<void>()
  const read = Promise.withResolvers<string>()
  await Effect.runPromise(
    Effect.gen(function* () {
      const adding = yield* addMcpServer(tmp.path, "global", "demo", server, {
        read() {
          started.resolve()
          return read.promise
        },
      }).pipe(Effect.forkChild)
      yield* Effect.promise(() => started.promise).pipe(Effect.timeout(DEADLINE_MS))
      yield* Fiber.interrupt(adding).pipe(
        Effect.timeout(DEADLINE_MS),
        Effect.ensuring(Effect.sync(() => read.resolve(old))),
      )
    }),
  )
  await Bun.sleep(100)
  expect(await fs.readdir(tmp.path)).toEqual(["orbit.json"])
  expect(await fs.readFile(file, "utf8")).toBe(old)
})

test("MCP add finishes the write before interruption completes", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "orbit.json")
  await fs.writeFile(file, '{"shell":"bash"}\n')
  const held = heldWrite()
  const files = await Effect.runPromise(
    Effect.gen(function* () {
      const writing = yield* addMcpServer(tmp.path, "project", "demo", server, { write: held.write }).pipe(
        Effect.forkChild,
      )
      yield* Effect.promise(() => held.started)
      const interrupted = yield* Fiber.interrupt(writing).pipe(
        Effect.andThen(Effect.promise(() => fs.readdir(tmp.path))),
        Effect.forkChild({ startImmediately: true }),
      )
      yield* Effect.sleep(50)
      held.release()
      return yield* Fiber.join(interrupted)
    }).pipe(Effect.ensuring(Effect.sync(held.release)), Effect.timeout(DEADLINE_MS)),
  )
  expect(files).toEqual(["orbit.json"])
  expect(await Bun.file(file).json()).toEqual({ shell: "bash", mcp: { servers: { demo: server } } })
})

test("MCP add removes the temporary file when writing fails", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "orbit.jsonc")
  const old = '{"shell":"bash"}\n'
  await fs.writeFile(file, old)
  const failure = new Error("disk full")
  const writing = writeMcpConfig(file, "demo", server, tmp.path, {
    async write(temp, text, options) {
      await fs.writeFile(temp, text.slice(0, 10), options)
      throw failure
    },
  })
  await expect(writing).rejects.toBe(failure)
  expect(await fs.readFile(file, "utf8")).toBe(old)
  expect(await fs.readdir(tmp.path)).toEqual(["orbit.jsonc"])
})

const directoryLink = process.platform === "win32" ? "junction" : "dir"

for (const name of ["orbit.json", "orbit.jsonc"]) {
  for (const link of ["file", "nested file", "directory"]) {
    const check = test.skipIf(link !== "directory" && !canLinkFile)
    check("MCP add refuses a " + link + " link outside the working folder for " + name, async () => {
      await using tmp = await tmpdir()
      const project = path.join(tmp.path, "project\u202e")
      const outside = path.join(tmp.path, "outside\u202e")
      const target = path.join(outside, name)
      const old = '{"shell":"outside-marker"}\n'
      await Bun.write(target, old)
      const folder = link === "file" ? project : path.join(project, ".orbit")
      await fs.mkdir(project)
      if (link === "directory") await fs.symlink(outside, folder, directoryLink)
      if (link === "nested file") await fs.mkdir(folder)
      if (link !== "directory") await fs.symlink(target, path.join(folder, name))
      const file = await resolveConfigPath(project, "project")
      expect(file).toBe(path.join(folder, name))
      await expect(writeMcpConfig(file, "demo", server, project)).rejects.toThrow(
        plainPath(file) + " because it leads outside the working folder to " + plainPath(target),
      )
      expect(await fs.readFile(target, "utf8")).toBe(old)
      expect(await fs.readdir(project)).toEqual([link === "file" ? name : ".orbit"])
      expect(await fs.readdir(folder)).toEqual([name])
      expect(await fs.readdir(outside)).toEqual([name])
      if (process.platform !== "win32") await fs.chmod(target, 0o664)
      expect(await writeMcpConfig(file, "demo", server, undefined)).toBe(target)
      expect(await Bun.file(target).json()).toEqual({ shell: "outside-marker", mcp: { servers: { demo: server } } })
      if (process.platform !== "win32") expect((await fs.stat(target)).mode & 0o777).toBe(0o664)
    })
  }
}

test.skipIf(!canLinkFile)("MCP add keeps the project config symlink and updates its target", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "orbit.json")
  const target = path.join(tmp.path, "dotfiles", "settings.json")
  await Bun.write(target, '{"shell":"bash"}\n')
  await fs.symlink(target, file)
  const project = process.platform === "win32" ? tmp.path.toUpperCase() : tmp.path
  expect(await writeMcpConfig(file, "demo", server, project)).toBe(target)
  expect(await fs.readlink(file)).toBe(target)
  expect(await Bun.file(target).json()).toEqual({ shell: "bash", mcp: { servers: { demo: server } } })
})

test.skipIf(!canLinkFile)("MCP add replaces a dangling link without creating its target", async () => {
  await using tmp = await tmpdir()
  const project = path.join(tmp.path, "project")
  const missing = path.join(tmp.path, "missing.json")
  const file = path.join(project, "orbit.json")
  await fs.mkdir(project)
  await fs.symlink(missing, file, "file")
  expect(await resolveConfigPath(project, "project")).toBe(file)
  expect(await writeMcpConfig(file, "demo", server, project)).toBe(file)
  expect((await fs.lstat(file)).isFile()).toBe(true)
  expect(await Bun.file(file).json()).toEqual({ mcp: { servers: { demo: server } } })
  expect(await Bun.file(missing).exists()).toBe(false)
})

test("MCP add creates orbit.json in the working folder even with a linked .orbit directory", async () => {
  await using tmp = await tmpdir()
  const project = path.join(tmp.path, "project")
  const outside = path.join(tmp.path, "outside")
  await fs.mkdir(project)
  await fs.mkdir(outside)
  await fs.symlink(outside, path.join(project, ".orbit"), directoryLink)
  const file = await resolveConfigPath(project, "project")
  expect(file).toBe(path.join(project, "orbit.json"))
  expect(await writeMcpConfig(file, "demo", server, project)).toBe(file)
  expect(await Bun.file(file).json()).toEqual({ mcp: { servers: { demo: server } } })
  expect(await fs.readdir(outside)).toEqual([])
  if (process.platform !== "win32") {
    const control = path.join(project, "default-mode")
    await fs.writeFile(control, "")
    expect((await fs.stat(file)).mode & 0o777).toBe((await fs.stat(control)).mode & 0o777)
  }
})

// A part of a candidate that is a file (`.orbit` as a file) makes that candidate missing, as it did before the share
// and containment checks, not an error.
test("MCP add writes orbit.json in the working folder when .orbit is a file", async () => {
  await using tmp = await tmpdir()
  await fs.writeFile(path.join(tmp.path, ".orbit"), "not a folder")
  const file = await resolveConfigPath(tmp.path, "project")
  expect(file).toBe(path.join(tmp.path, "orbit.json"))
  await writeMcpConfig(file, "demo", server, tmp.path)
  expect(await Bun.file(file).json()).toEqual({ mcp: { servers: { demo: server } } })
})

test.skipIf(process.platform !== "win32" || !canLinkFile)("MCP add refuses a share before probing the file", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "orbit.json")
  const share = "\\\\127.0.0.1\\orbit-no-such-share$\\orbit.json"
  await fs.symlink(share, file, "file")
  await expect(resolveConfigPath(tmp.path, "project")).rejects.toThrow(share)
  await expect(writeMcpConfig(file, "demo", server, tmp.path)).rejects.toThrow(share)
})

test.skipIf(process.platform !== "win32")("MCP add refuses a device before probing the file", async () => {
  const device = "\\\\.\\orbit-no-such-device"
  await expect(resolveConfigPath(device, "project")).rejects.toThrow(device)
})

test.skipIf(!canLinkFile)("orb mcp add prints the escaped real path and refuses an outside target", async () => {
  await using tmp = await tmpdir()
  const cwd = await startable(path.join(tmp.path, "project"))
  const file = path.join(cwd, "orbit.json")
  const target = path.join(cwd, "settings\u202e.json")
  await fs.writeFile(target, "{}")
  await fs.symlink(target, file)
  const args = ["mcp", "add", "demo", "--", "serve"]
  const added = await runOrb(args, { cwd })
  expect(added.exitCode).toBe(0)
  expect(added.stdout).toContain("added to " + plainPath(target))
  expect(added.stdout).not.toContain("\u202e")
  const outside = path.join(tmp.path, "outside\u202e.json")
  await fs.writeFile(outside, "{}")
  await fs.unlink(file)
  await fs.symlink(outside, file)
  const refused = await runOrb(args, { cwd })
  expect(refused.exitCode).not.toBe(0)
  expect(refused.stderr).toContain(file)
  expect(refused.stderr).toContain(plainPath(outside))
  expect(refused.stderr).not.toContain("\u202e")
  expect(await fs.readFile(outside, "utf8")).toBe("{}")
}, CLI_STALL_LIMIT)

test("MCP add creates a missing global config directory", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, ".orbit", "orbit.json")
  await writeMcpConfig(file, "demo", server, undefined)
  expect(await Bun.file(file).json()).toEqual({ mcp: { servers: { demo: server } } })
  expect(await fs.readdir(path.dirname(file))).toEqual(["orbit.json"])
  if (process.platform !== "win32") expect((await fs.stat(file)).mode & 0o777).toBe(0o600)
})
