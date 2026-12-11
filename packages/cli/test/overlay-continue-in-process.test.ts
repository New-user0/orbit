// clients-ux-3 C1 (FU-M2-072, class 3) in process: with `--settings`, `--mcp-config` or `--agents` the run uses a private
// server, and the session that `--continue` would pick is settled once, in the folder the process was started in, before
// the run takes it as its target. config-overlay-flags.test.ts pins the refusal through the real `orb` child; this row
// runs the same handler in this process, where the test run records which of its lines ran.
//
// Folder A holds an imported session and folder B holds none. The handler runs in A with PWD naming B. A background
// service is registered by a process that is alive (this one) at an address that does not answer, so a run that settles
// a session must stop before it shares it, and a run that settles none goes on: `--rewind-files` then stops it, naming
// the session it rewinds. Mutations: settling the session in the folder PWD names finds none, and so does skipping the
// check, so the run goes on to the rewind.
import { NodeFileSystem } from "@effect/platform-node"
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test"
import { Cause, Effect, Exit, Option } from "effect"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { ended, entry, sourceEnv, spawnIn, startable } from "./fixture/source-run"
import { startSlot } from "./fixture/start-gate"
import { CLI_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "orbit-overlay-continue-")))
const A = path.join(root, "work", "start-a")
const B = path.join(root, "work", "pwd-b")
const id = "ses_0123456789abOverlayContinu"
const before = { cwd: process.cwd(), argv: process.argv[1], env: { ...process.env } }

// The private server is the CLI's own `serve`, started with the command `selfCommand` builds from process.argv[1] when
// its module loads. In this process that is the test runner's, so the handler is loaded with the CLI's entry in its
// place; this file has a module registry of its own, so the handler's modules load here first. The private server's
// folder is the folder this process is in when they load.
await fs.mkdir(A, { recursive: true })
await fs.mkdir(B, { recursive: true })
process.chdir(A)
process.argv[1] = entry
const { headlessInput } = await import("../src/commands/handlers/run")
const { Global } = await import("@orbit/util/global")
const { selfCommand } = await import("../src/util/process")
const { ServiceConfig } = await import("../src/services/service-config")
process.argv[1] = before.argv!
process.chdir(before.cwd)

// A background service that answers nothing, registered by a process that is alive.
const silent = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("down", { status: 503 }) })

beforeAll(async () => {
  await Bun.write(
    path.join(root, "state", ServiceConfig.filename()),
    JSON.stringify({ url: silent.url.origin, pid: process.pid }),
  )
  await startable(A)
  await Bun.write(
    path.join(A, `${id}.json`),
    JSON.stringify({
      info: {
        id,
        projectID: "global",
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: 1, updated: 2 },
        title: "Imported",
        location: { directory: A },
      },
      messages: [{ id: `msg_${id.slice(4)}`, type: "user", text: "First", time: { created: 1 } }],
    }),
  )
  const imported = await startSlot(() =>
    ended(spawnIn(A, root, ["session", "import", `${id}.json`, "--standalone"]), "orb session import", CLI_STALL_LIMIT - 10_000),
  )
  expect({ code: imported.code, stderr: imported.code === 0 ? "" : imported.stderr }).toEqual({ code: 0, stderr: "" })
})

afterAll(async () => {
  process.chdir(before.cwd)
  await silent.stop(true)
  await removeTree(root)
})

test("--agents with --continue settles the session in the folder the process was started in, not the one PWD names", async () => {
  // The private server is this checkout's CLI, as the handler loaded above starts it.
  expect(selfCommand().at(-1)).toBe(entry)
  const out: string[] = []
  const stdout = spyOn(process.stdout, "write").mockImplementation(((text: string) => (out.push(String(text)), true)) as never)
  const stderr = spyOn(process.stderr, "write").mockImplementation((() => true) as never)
  const code = process.exitCode
  process.exitCode = 0
  // The private server inherits this process's environment: the database the session was imported into, and PWD naming B.
  Object.entries(sourceEnv(root, { PWD: B })).forEach(([key, value]) => {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  })
  process.chdir(A)
  try {
    const exit = await Effect.runPromiseExit(
      headlessInput({
        server: Option.none(),
        standalone: false,
        trust: false,
        bare: false,
        settings: [],
        mcpConfig: [],
        agents: Option.some("{}"),
        addDir: [],
        appendSystemPrompt: Option.none(),
        appendSystemPromptFile: Option.none(),
        message: [],
        continue: true,
        session: Option.none(),
        resume: Option.none(),
        fork: false,
        model: Option.none(),
        agent: Option.none(),
        format: "result",
        envelope: true,
        jsonSchema: Option.none(),
        file: [],
        inputFormat: Option.none(),
        title: Option.none(),
        thinking: false,
        maxSteps: Option.none(),
        maxCost: Option.none(),
        maxTokens: Option.none(),
        fallbackModel: Option.none(),
        toolLabels: false,
        promptSuggestions: false,
        auto: false,
        yolo: false,
        dangerouslySkipPermissions: false,
        permissionMode: Option.none(),
        allowDangerouslySkipPermissions: false,
        rewindFiles: Option.some("msg_0123456789abNotInTheSessio"),
      }).pipe(
        Effect.scoped,
        Effect.provide(Global.layerWith({ config: path.join(root, "config"), state: path.join(root, "state") })),
        Effect.provide(NodeFileSystem.layer),
      ),
    )
    if (Exit.isFailure(exit)) throw Cause.squash(exit.cause)
    const lines = out.join("").trim().split(/\r?\n/)
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0]!)).toMatchObject({
      type: "result",
      is_error: true,
      error: "Could not ask the background service whether the session is running, so the run stopped before sharing it",
    })
  } finally {
    stdout.mockRestore()
    stderr.mockRestore()
    process.exitCode = code ?? 0
    process.chdir(before.cwd)
    Object.keys(process.env)
      .filter((key) => !(key in before.env))
      .forEach((key) => delete process.env[key])
    Object.assign(process.env, before.env)
  }
}, CLI_STALL_LIMIT)
