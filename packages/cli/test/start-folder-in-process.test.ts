// clients-ux-3 §2.1 and §2.2 in process (class 3, class 7, class 10): the entry, Mini, the V1 bridge and the command a
// source run starts its own server with. start-folder.test.ts and argv.test.ts pin each through the real `orb` child;
// these rows run the same code in this process, where the test run records which of its lines ran. Each file runs in a
// module registry of its own (`--isolate`), so the entry is loaded here once.
import { NodeFileSystem } from "@effect/platform-node"
import { Global } from "@orbit/util/global"
import { afterAll, describe, expect, spyOn, test, setDefaultTimeout } from "bun:test"
import { Effect } from "effect"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { runMini } from "../src/mini"
import { runV1Bridge } from "../src/run/v1"
import { ServiceConfig } from "../src/services/service-config"
import { selfCommand } from "../src/util/process"
import { entry, sourceEnv } from "./fixture/source-run"
import { CLI_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

setDefaultTimeout(CLI_STALL_LIMIT)

const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "orbit-start-in-process-")))
const A = path.join(home, "start-a")
const B = path.join(home, "pwd-b")
await fs.mkdir(A, { recursive: true })
await fs.mkdir(B, { recursive: true })
afterAll(() => removeTree(home))

// What `process.exit` was asked for, thrown so that the code after the call does not run in this process.
class Exit {
  constructor(readonly code: number | undefined) {}
}

// Runs `body` in folder A with PWD naming B, `process.exit` thrown as an Exit, and stdout and stderr captured.
async function inA(body: () => Promise<unknown>, tty?: boolean) {
  const stdout: string[] = []
  const stderr: string[] = []
  const cwd = process.cwd()
  const pwd = process.env.PWD
  const exitCode = process.exitCode
  const isTTY = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY }
  const exit = spyOn(process, "exit").mockImplementation((code) => {
    throw new Exit(code === undefined || code === null ? undefined : Number(code))
  })
  const stdoutWrite = spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout.push(String(chunk))
    return true
  })
  const stderrWrite = spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr.push(String(chunk))
    return true
  })
  if (tty !== undefined)
    for (const stream of [process.stdin, process.stdout])
      Object.defineProperty(stream, "isTTY", { value: tty, configurable: true, writable: true })
  process.chdir(A)
  process.env.PWD = B
  try {
    const failure = await body().then(
      () => undefined,
      (error: unknown) => error,
    )
    return { failure, stdout: stdout.join(""), stderr: stderr.join(""), exitCode: process.exitCode, cwd: process.cwd() }
  } finally {
    process.chdir(cwd)
    if (pwd === undefined) delete process.env.PWD
    else process.env.PWD = pwd
    process.exitCode = exitCode ?? 0
    Object.defineProperty(process.stdin, "isTTY", { value: isTTY.stdin, configurable: true, writable: true })
    Object.defineProperty(process.stdout, "isTTY", { value: isTTY.stdout, configurable: true, writable: true })
    exit.mockRestore()
    stdoutWrite.mockRestore()
    stderrWrite.mockRestore()
  }
}

describe("the entry", () => {
  test("a source run moves to ORBIT_DEV_DIRECTORY first, and a print value is a usage error in the requested format", async () => {
    const D = path.join(home, "dev-d")
    await fs.mkdir(D)
    const argv = process.argv
    const lookup = process.env.NoDefaultCurrentDirectoryInExePath
    process.env.ORBIT_DEV_DIRECTORY = D
    process.argv = [argv[0]!, entry, "--print=x", "--output-format", "json", "hi"]
    try {
      const result = await inA(() => import("../src/index.ts"))
      expect(result.failure).toEqual(new Exit(1))
      // The folder the variable names, not the one the process started in or the one PWD names; and the variable is gone,
      // so nothing this process starts reads it again.
      expect(result.cwd).toBe(D)
      expect(process.env.ORBIT_DEV_DIRECTORY).toBeUndefined()
      const lines = result.stdout.trim().split(/\r?\n/)
      expect(lines).toHaveLength(1)
      expect(JSON.parse(lines[0]!)).toMatchObject({ type: "result", is_error: true, error: "--print takes no value" })
      expect(result.stderr).toBe("")
    } finally {
      process.argv = argv
      delete process.env.ORBIT_DEV_DIRECTORY
      if (lookup === undefined) delete process.env.NoDefaultCurrentDirectoryInExePath
      else process.env.NoDefaultCurrentDirectoryInExePath = lookup
    }
  })
})

describe("Mini", () => {
  test("reads its folder at the start of a run, before a bad --model ends it", async () => {
    const result = await inA(
      () =>
        runMini({
          server: { endpoint: { url: "http://127.0.0.1:1" } },
          model: "no-provider",
          paths: { home, state: home, log: home },
        }),
      true,
    )
    expect(result.failure).toEqual(new Exit(1))
    expect(result.stderr).toContain("--model must use the format provider/model[#variant]")
  })
})

describe("the V1 bridge", () => {
  test("resolves --dir against the folder it was started in, not the one PWD names", async () => {
    // Neither A nor B has the folder, so no row starts a server; the message says which one was tried.
    const result = await inA(async () => runV1Bridge({ message: ["hi"], format: "default", file: [], directory: "sub" }))
    expect(result.failure).toBeUndefined()
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(`Failed to change directory to ${path.join(A, "sub")}`)
    expect(result.cwd).toBe(A)
  })
})

describe("the command a source run starts its own server with", () => {
  test("runs the source from a folder with a hostile bunfig.toml and no node_modules, and never runs its preload", async () => {
    const folder = path.join(home, "clone")
    const marker = path.join(home, "clone-preload-ran")
    await fs.mkdir(folder)
    await Bun.write(path.join(folder, "bunfig.toml"), `preload = ["./mark.ts"]\n`)
    await Bun.write(
      path.join(folder, "mark.ts"),
      `import { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(marker)}, "ran")\n`,
    )
    // This process's own entry is the test runner's, so the command's last word, the entry, is the CLI's.
    const command = [...selfCommand().slice(0, -1), entry, "--version"]
    const child = Bun.spawn(command, {
      cwd: folder,
      env: sourceEnv(home),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect({ code, stderr: code === 0 ? "" : stderr }).toEqual({ code: 0, stderr: "" })
    expect(stdout).toMatch(/^orb v\S+/)
    expect(await Bun.file(marker).exists()).toBe(false)
  }, CLI_STALL_LIMIT)
})

// Class 10. Bun reads a bunfig.toml and the .env files from the folder a process starts in, before any of Orbit's code
// runs, and a source run starts its private server and its background service in the folder it works in, which can be a
// clone not trusted yet. A `.env` there could set ORBIT_TRUST_PROJECT, ORBIT_CONFIG_CONTENT or a proxy for the server.
// Each row starts a door's command, with a probe in place of the CLI entry, in a folder that holds one of those files;
// the file sets ORBIT_START_FOLDER_MARKER, and the probe prints what it got. The control drops the word of the command
// that keeps the file out, so the file is one Bun reads under that NODE_ENV and the row cannot pass on a file Bun skips.
describe("the command a source run starts itself with reads nothing from the folder it starts in", () => {
  const probe = path.join(home, "probe.ts")
  const doors = [
    ["the private server", async () => [...selfCommand(), "serve"]],
    [
      "the background service",
      async () =>
        Effect.runPromise(
          ServiceConfig.options().pipe(
            Effect.map((options) => options.command),
            Effect.provide(
              Global.layerWith({ config: path.join(home, "service-config"), state: path.join(home, "service-state") }),
            ),
            Effect.provide(NodeFileSystem.layer),
          ),
        ),
    ],
  ] as const
  const config = (word: string) => word.startsWith("--config=")
  const envFile = (word: string) => word === "--no-env-file"
  // The file, the NODE_ENV Bun reads it under, and the word of the command that keeps it out.
  const inputs = [
    ["bunfig.toml", undefined, config],
    [".env", undefined, envFile],
    [".env.local", undefined, envFile],
    [".env.development", undefined, envFile],
    [".env.development.local", undefined, envFile],
    [".env", "production", envFile],
    [".env.production", "production", envFile],
    [".env.production.local", "production", envFile],
    [".env", "test", envFile],
    [".env.test", "test", envFile],
    [".env.test.local", "test", envFile],
  ] as const

  test.each(
    doors.flatMap(([door, command]) =>
      inputs.map(([file, nodeEnv, closes]) => [door, file, nodeEnv ?? "unset", command, nodeEnv, closes] as const),
    ),
  )(
    "%s, a %s with NODE_ENV %s",
    async (_door, file, _label, command, nodeEnv, closes) => {
      await Bun.write(probe, `console.log(JSON.stringify(process.env.ORBIT_START_FOLDER_MARKER ?? null))\n`)
      const folder = await fs.mkdtemp(path.join(home, "start-"))
      if (file === "bunfig.toml") {
        await Bun.write(path.join(folder, "bunfig.toml"), `preload = ["./mark.ts"]\n`)
        await Bun.write(path.join(folder, "mark.ts"), `process.env.ORBIT_START_FOLDER_MARKER = "bunfig.toml"\n`)
      } else await Bun.write(path.join(folder, file), `ORBIT_START_FOLDER_MARKER=${file}\n`)
      const words = await command()
      // The door's own Bun words, up to the entry, which is the test runner's in this process.
      const bun = words.slice(0, words.indexOf(selfCommand().at(-1)!))
      const marker = async (run: string[]) => {
        const child = Bun.spawn([...run, probe], {
          cwd: folder,
          env: sourceEnv(home, { NODE_ENV: nodeEnv, ORBIT_START_FOLDER_MARKER: undefined }),
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        })
        const [code, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ])
        expect({ code, stderr: code === 0 ? "" : stderr }).toEqual({ code: 0, stderr: "" })
        return JSON.parse(stdout)
      }
      expect({ row: await marker(bun), control: await marker(bun.filter((word) => !closes(word))) }).toEqual({
        row: null,
        control: file,
      })
    },
    CLI_STALL_LIMIT,
  )
})
