import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ConfigDiscovery } from "@orbit/core/config/discovery"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Location } from "@orbit/core/location"
import { AbsolutePath } from "@orbit/core/schema"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { Effect, Layer, Logger } from "effect"
import { location } from "../../core/test/fixture/location"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { isolatedEnv } from "./fixture/environment"
import { runOrb } from "./fixture/orb"
import { takeStartSlot } from "./fixture/start-gate"

// ORBIT_CONFIG names a file, and a relative name means a file in the folder the person started `orb` in. The CLI that
// starts a server makes the name absolute against that folder, and a server never reads a relative name from its own
// working folder: one it is given is not used, with one log line, so it still starts (owner, 2026-10-22: "one resolver,
// an explicit base, never `process.cwd()` on the server"; class 3, class 7; FU-M4-376). `start-dir` holds the file the
// person meant and `server-dir` holds a marker the server must never read.

const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "orbit-config-file-base-")))
const home = path.join(root, "home")
const start = path.join(root, "start-dir")
const server = path.join(root, "server-dir")
const index = path.join(import.meta.dir, "..", "src", "index.ts")
// The private server compiles the interface's JSX with the preload that the package's bunfig.toml names, which Bun reads
// from the folder a process starts in, and these processes start outside the package.
const preload = Bun.resolveSync("@opentui/solid/preload", path.join(import.meta.dir, "..")).replaceAll("\\", "/")
const windows = process.platform === "win32"
const drive = start.slice(0, 2)
// The line a server logs for a value it does not use; ORBIT_CONFIG_CONTENT_FILE has a line of its own.
const ignored = /ignoring ORBIT_CONFIG\b/g

beforeAll(async () => {
  await Promise.all(
    [start, server].map(async (folder) => {
      await fs.mkdir(folder, { recursive: true })
      await Bun.write(path.join(folder, "bunfig.toml"), `preload = ["${preload}"]\n`)
    }),
  )
  await Bun.write(path.join(start, "cfg.json"), JSON.stringify({ username: "FROM-START" }))
  await Bun.write(path.join(server, "cfg.json"), JSON.stringify({ username: "FROM-SERVER-CWD" }))
  await fs.mkdir(home, { recursive: true })
})

afterAll(() => removeTree(root))

const env = (value: string) => ({ USERPROFILE: home, ORBIT_CONFIG: value })

// Which marker a config listing holds.
const marker = (text: string) =>
  text.includes("FROM-SERVER-CWD") ? "FROM-SERVER-CWD" : text.includes("FROM-START") ? "FROM-START" : "none"

// Spellings of ORBIT_CONFIG, with what the private server started from `start-dir` loads. `runs: false` marks one this
// platform has no such spelling for.
const spellings = [
  { name: "absolute (control)", value: path.join(start, "cfg.json"), private: "FROM-START", relative: false },
  { name: "bare", value: "cfg.json", private: "FROM-START" },
  { name: "dot", value: "./cfg.json", private: "FROM-START" },
  { name: "parent", value: `..${path.sep}start-dir${path.sep}cfg.json`, private: "FROM-START" },
  // No shell expanded it, so it names a folder called `~` in the folder `orb` started in, which holds no file.
  { name: "tilde", value: "~/cfg.json", private: "none" },
  // Read against the drive of the folder `orb` started in: its root holds no such file.
  { name: "root relative", value: "\\cfg.json", private: "none", runs: windows },
  { name: "drive relative", value: `${drive}cfg.json`, private: "FROM-START", runs: windows },
].filter((row) => row.runs !== false)

describe("ORBIT_CONFIG is read from the folder orb started in, and a server never reads one from its own folder", () => {
  test.each(spellings)(
    "a private server started from that folder: $name",
    async (row) => {
      const result = await runOrb(["api", "--standalone", "GET", "/api/config"], {
        cwd: start,
        home,
        env: env(row.value),
      })
      expect({ code: result.exitCode, stderr: result.stderr }).toEqual({ code: 0, stderr: "" })
      expect(marker(result.stdout)).toBe(row.private)
    },
    120_000,
  )

  // A server started with a value it inherited, as from a unit file or a process that did not resolve it: the folder
  // it started in is not the person's, so a relative value is not used.
  test.each(spellings)(
    "orb serve given the value as it was inherited: $name",
    async (row) => {
      const served = await serve(row.value)
      if (row.relative === false) {
        expect(marker(served.config)).toBe("FROM-START")
        expect(served.stderr.match(ignored) ?? []).toEqual([])
        return
      }
      expect(marker(served.config)).toBe("none")
      expect(served.stderr.match(ignored) ?? []).toHaveLength(1)
    },
    120_000,
  )

  // The core boundary itself, as an SDK host that passes `config.file` reaches it.
  test.each(spellings)("the core config sources given the value: $name", async (row) => {
    const lines: string[] = []
    const logger = Logger.make((entry) => {
      const message = Array.isArray(entry.message) ? entry.message.join(" ") : String(entry.message)
      if (message.match(ignored)) lines.push(message)
    })
    const sources = await Effect.runPromise(
      ConfigDiscovery.discover({ file: row.value }).pipe(
        Effect.provide(Logger.layer([logger])),
        Effect.provide(
          Layer.succeed(
            Location.Service,
            Location.Service.of(location({ directory: AbsolutePath.make(path.join(root, "project")) })),
          ),
        ),
        Effect.provide(
          AppNodeBuilder.build(LayerNode.group([FSUtil.node, Global.node]), [
            Global.node.replace(Global.layerWith({ home, config: path.join(home, "config") })),
          ]),
        ),
      ),
    )
    if (row.relative === false) {
      expect({ explicit: sources.explicit, lines }).toEqual({ explicit: AbsolutePath.make(row.value), lines: [] })
      return
    }
    expect({ explicit: sources.explicit, lines: lines.length }).toEqual({ explicit: undefined, lines: 1 })
  })
})

// `orb serve` in `server-dir` with ORBIT_CONFIG set to `value`, asked for the config of its default Location.
async function serve(value: string) {
  const release = await takeStartSlot()
  const child = Bun.spawn([process.execPath, "run", "--preload", preload, index, "serve", "--stdio", "--port", "0"], {
    cwd: server,
    env: isolatedEnv(home, { ...env(value), PWD: server, ORBIT_PASSWORD: "secret", ORBIT_PRINT_LOGS: "1" }),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  const stderr = new Response(child.stderr).text()
  try {
    const url = await listening(child.stdout).finally(release)
    const response = await fetch(new URL("/api/config", url), {
      headers: { authorization: `Basic ${btoa("orbit:secret")}` },
    })
    expect(response.status).toBe(200)
    return { config: await response.text(), stderr: await stopped(child, stderr) }
  } catch (error) {
    throw new Error(`orb serve failed: ${String(error)}\n${await stopped(child, stderr)}`)
  }
}

async function stopped(child: ReturnType<typeof Bun.spawn>, stderr: Promise<string>) {
  if (child.stdin && typeof child.stdin !== "number") child.stdin.end()
  await child.exited
  return stderr
}

// The URL a server started with --stdio prints once it listens.
async function listening(stdout: ReadableStream<Uint8Array>) {
  const reader = stdout.getReader()
  const decoder = new TextDecoder()
  let text = ""
  while (true) {
    const line = text
      .split("\n")
      .slice(0, -1)
      .find((item) => item.startsWith('{"url"'))
    if (line !== undefined) {
      reader.releaseLock()
      return (JSON.parse(line) as { url: string }).url
    }
    const chunk = await reader.read()
    if (chunk.done) throw new Error(`exited before it listened: ${text}`)
    text += decoder.decode(chunk.value)
  }
}
