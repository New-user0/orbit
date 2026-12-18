// clients-ux-19-p1 in process. permission-mode.test.ts runs every row through the real `orb` as a child, where the test
// run records none of the lines it ran. These run the same doors in this process, so their lines are recorded: the parse
// and handler of `orb -p`, `orb run`, `orb loop`, `orb flow run`, `orb eval` and the interface (`Runtime.run` with the
// production handlers, as index.ts runs them), and `runMini` with only its frontend replaced by one that opens the
// target. The server is the real one (`startModeServer`) on a port-0 address in front of it that records each request and can answer
// one route itself. Each row names the mutation it fails under.
import { NodeServices } from "@effect/platform-node"
import { afterAll, beforeAll, expect, mock, setDefaultTimeout, spyOn, test } from "bun:test"
import { Global } from "@orbit/util/global"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Npm } from "@orbit/util/npm"
import type { TuiInput } from "@orbit/tui"
import { Cause, Effect, Exit, Fiber, Option, Stream } from "effect"
import { defaultTeardown } from "effect/Runtime"
import path from "node:path"
import type { LLMEvent } from "../../ai/src"
import { TestLLM } from "../../ai/src/testing"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import {
  createSession,
  modeFiles,
  modeOf,
  scriptedModel,
  selectMode,
  startModeServer,
  type ModeHost,
} from "../../server/test/fixture/mode-http"
import { Commands, Print } from "../src/commands/commands"
import { Config } from "../src/config"
import { classify } from "../src/framework/argv"
import { Runtime } from "../src/framework/runtime"
import { requested } from "../src/permission-flags"
import { ORBIT_VERSION } from "../src/version"
import { CLI_STALL_LIMIT, stallLimit } from "../../core/test/fixture/runner-stall"

setDefaultTimeout(stallLimit(21.5))

// Mini's frontend draws on a terminal. In its place, one that settles the launch as the frontend does before it hands the
// terminal over, opens the target as it does when it starts (the first session Mini creates or opens), opens it again as
// it does after a reconnect, and ends.
const opened: Array<{ readonly sessionID: string; readonly resume: boolean | undefined }> = []
// Whether each launch gave the frontend something to settle before it hands the terminal over.
const settles: boolean[] = []
// Whether each launch told the frontend that it asks for bypass, which the frontend refuses before it settles anything
// unless the person accepted the bypass warning (`dialog-bypass.test.tsx` pins the frontend's side).
const bypasses: boolean[] = []
// What each launch told the frontend before it settles anything: the session `-s` or `--continue` names, found by the
// frontend as it finds it, the forks and selections the server had seen by then, and whether the flags ask for a mode.
const found: Array<{
  readonly existing: { sessionID: string; directory: string; fork: boolean } | undefined
  readonly changes: number
  readonly requests: boolean
}> = []
const changes: { count?: () => number } = {}
// Where a row sets it, the request the frontend settles in place of the launch's own, as the frontend's start decision
// leaves it where only the folder `orb mini` started in turns bypass off (`decideStart`).
const decided: { launch?: Parameters<typeof realMini.runMiniFrontend>[0]["mode"] } = {}
const realMini = await import("@orbit/tui/mini")
mock.module("@orbit/tui/mini", () => ({
  ...realMini,
  runMiniFrontend: async (input: Parameters<typeof realMini.runMiniFrontend>[0]) => {
    settles.push(input.settle !== undefined)
    bypasses.push(input.mode?.allowBypass === true)
    const existing = await input.existing?.(input.sdk)
    found.push({ existing, changes: changes.count?.() ?? 0, requests: (input.mode?.candidates.length ?? 0) > 0 })
    if (input.mode) await input.settle?.(decided.launch ?? input.mode)
    for (const _ of [1, 2]) {
      const target = await input.target(input.sdk, AbortSignal.timeout(CLI_STALL_LIMIT - 10_000))
      opened.push({ sessionID: target.sessionID, resume: target.resume })
    }
    return { exitCode: 0 }
  },
}))
const { runMini } = await import("../src/mini")

// The interface draws on a terminal too. In its place, one that keeps the arguments the launch hands it and ends.
const interfaceArgs: TuiInput["args"][] = []
mock.module("@orbit/tui", () => ({ run: (input: TuiInput) => Effect.sync(() => void interfaceArgs.push(input.args)) }))

// The interface's handler alone: the root without its subcommands, whose handlers are the ones below.
const handlers = [
  ...Runtime.handlers({ ...Commands, commands: {} }, () => import("../src/commands/handlers/default")),
  ...Runtime.handlers(Commands.commands.run, () => import("../src/commands/handlers/run")),
  ...Runtime.handlers(Commands.commands.loop, () => import("../src/commands/handlers/loop")),
  ...Runtime.handlers(Commands.commands.flow.commands.run, () => import("../src/commands/handlers/flow/run")),
  ...Runtime.handlers(Commands.commands.eval, () => import("../src/commands/handlers/eval")),
]
const printHandlers = Runtime.handlers(Print, () => import("../src/commands/handlers/print"))

interface Seen {
  readonly method: string
  readonly path: string
  readonly body: Record<string, unknown> | undefined
  status?: number
}

const before = { cwd: process.cwd(), stdin: process.stdin.isTTY, stdout: process.stdout.isTTY }

beforeAll(() => {
  // A terminal on standard input: a run reads no piped message, and a stream-json run has only its first message.
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true, writable: true })
  Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true, writable: true })
})

afterAll(() => {
  process.chdir(before.cwd)
  Object.defineProperty(process.stdin, "isTTY", { value: before.stdin, configurable: true, writable: true })
  Object.defineProperty(process.stdout, "isTTY", { value: before.stdout, configurable: true, writable: true })
})

/** The server, the address in front of it, and the doors run in this process with that address as `--server`. */
async function launch(input: { managed?: Record<string, unknown>; host?: ModeHost } = {}) {
  const tmp = await tmpdir("orbit-permission-mode-in-process-")
  const repo = await modeFiles(tmp.path, { managed: input.managed })
  const script = model()
  const server = await startModeServer(tmp.path, { llm: await script.make(), host: input.host })
  const seen: Seen[] = []
  // A stub answers a request itself, or holds it: a promise of `forward()` answers it as the server did, later.
  const stubs: Array<(request: Seen, forward: () => Promise<Response>) => Response | Promise<Response> | undefined> = []
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const text = request.method === "GET" || request.method === "HEAD" ? undefined : await request.text()
      const entry: Seen = {
        method: request.method,
        path: url.pathname,
        body: text?.trimStart().startsWith("{") ? JSON.parse(text) : undefined,
      }
      seen.push(entry)
      const forward = () =>
        server.fetch(new Request(url, { method: request.method, headers: request.headers, body: text }))
      const response = await (stubs.map((stub) => stub(entry, forward)).find((answer) => answer !== undefined) ??
        forward())
      entry.status = response.status
      return response
    },
  })
  const url = `http://127.0.0.1:${proxy.port}`
  process.chdir(repo)
  const folders = {
    home: path.join(tmp.path, "client-home"),
    config: path.join(tmp.path, "client-config"),
    data: path.join(tmp.path, "client-data"),
    cache: path.join(tmp.path, "client-cache"),
    state: path.join(tmp.path, "client-state"),
    tmp: path.join(tmp.path, "client-tmp"),
  }

  /**
   * Starts `orb <args> --server <address>` in this process, as index.ts runs it, with its output captured until it ends.
   * `interrupt` interrupts it as SIGINT and SIGTERM do; `done` is its end.
   */
  const start = (args: string[]) => {
    const line = classify([...args, "--server", url])
    if (line.mode === "usage") throw new Error(line.message)
    const fiber = Effect.runFork(
      (line.mode === "print"
        ? Runtime.run(Print, printHandlers, { version: ORBIT_VERSION }, line.args)
        : Runtime.run(Commands, handlers, { version: ORBIT_VERSION }, line.args)
      ).pipe(
        Effect.scoped,
        // The services index.ts gives the interface's handler.
        Effect.provide(Config.layer),
        Effect.provide(
          LayerNode.compile(LayerNode.group([Npm.node]), { replacements: [Global.node.replace(Global.layerWith(folders))] }),
        ),
        Effect.provide(Global.layerWith(folders)),
        Effect.provide(NodeServices.layer),
      ),
    )
    const done = captured(() => Effect.runPromise(Fiber.await(fiber)))
    return {
      done,
      interrupt: () => Effect.runPromise(Fiber.interrupt(fiber)),
      /** `waited`, unless the command ends first: then it fails at once with what the command printed. */
      during: <T>(waited: Promise<T>) =>
        Promise.race([
          waited,
          done.then((ended) => {
            throw new Error(`orb ended first\nstdout:\n${ended.stdout}\nstderr:\n${ended.stderr}`)
          }),
        ]),
    }
  }

  return {
    server,
    script,
    url,
    seen,
    start,
    /** Runs `orb <args> --server <address>` in this process to its end. */
    door: (args: string[]) => start(args).done,
    stub: (answer: (request: Seen, forward: () => Promise<Response>) => Response | Promise<Response> | undefined) =>
      void stubs.push(answer),
    selections: (sessionID: string) =>
      seen.filter(
        (request) => request.method === "POST" && request.path === `/api/session/${sessionID}/permission-mode`,
      ),
    prompts: () => seen.filter((request) => request.method === "POST" && request.path.endsWith("/prompt")),
    created: () =>
      seen.filter((request) => request.method === "POST" && request.path === "/api/session" && request.status === 200),
    async [Symbol.asyncDispose]() {
      process.chdir(before.cwd)
      proxy.stop(true)
      await server.close()
      await tmp[Symbol.asyncDispose]()
    },
  }
}

type Launched = Awaited<ReturnType<typeof launch>>

/** Runs `body` with stdout, stderr and the exit code captured, and gives the exit code back as it was. */
async function captured<A>(body: () => Promise<A>) {
  const stdout: string[] = []
  const stderr: string[] = []
  const code = process.exitCode
  process.exitCode = 0
  const out = spyOn(process.stdout, "write").mockImplementation((chunk) => (stdout.push(String(chunk)), true))
  const err = spyOn(process.stderr, "write").mockImplementation((chunk) => (stderr.push(String(chunk)), true))
  const result = await body().finally(() => {
    out.mockRestore()
    err.mockRestore()
  })
  const exitCode = process.exitCode
  // Bun keeps the last code when it is set to undefined, and a refusal's 1 would fail the test run.
  process.exitCode = code ?? 0
  const text = stdout.join("")
  return {
    result,
    exitCode,
    stdout: text,
    stderr: stderr.join(""),
    lines: text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>),
  }
}

/** The scripted model: a step of the agent gets the next scripted answer, or "Done." when none is left. */
function model() {
  const steps: TestLLM.Response[] = []
  const state = { steps: 0, waiters: new Set<() => void>() }
  return {
    steps,
    /** How many steps the model was asked for so far. */
    get count() {
      return state.steps
    },
    make: async () => {
      const llm = await scriptedModel()
      await Effect.runPromise(
        llm.serve((request) => {
          if (request.tools.length === 0) return TestLLM.text("Title", "text-title")
          state.steps++
          state.waiters.forEach((wake) => wake())
          return steps.shift() ?? TestLLM.text("Done.", `text-done-${state.steps}`)
        }),
      )
      return llm
    },
    /** Resolves once the model was asked for `count` steps in all. */
    stepped: (count: number) =>
      new Promise<void>((resolve) => {
        const wake = () => {
          if (state.steps < count) return
          state.waiters.delete(wake)
          resolve()
        }
        state.waiters.add(wake)
        wake()
      }),
  }
}

/** A step held until `gate` resolves, then answered with `events`. */
const held = (gate: Promise<void>, events: ReadonlyArray<LLMEvent>) =>
  Stream.fromEffect(Effect.promise(() => gate)).pipe(Stream.flatMap(() => Stream.fromIterable(events)))

/** A top-level session that finished one prompt in the mode it was left in. */
async function finished(t: Launched, mode?: string) {
  const sessionID = await createSession(t.server)
  if (mode) expect((await selectMode(t.server, sessionID, { mode })).status).toBe(200)
  t.script.steps.push(TestLLM.text("Earlier work.", "text-earlier"))
  expect((await t.server.request("POST", `/api/session/${sessionID}/prompt`, { text: "earlier" })).status).toBe(200)
  expect((await t.server.request("POST", `/api/experimental/session/${sessionID}/wait`)).status).toBe(204)
  return sessionID
}

const modeNow = async (t: Launched, sessionID: string) => (await modeOf(t.server, sessionID)).body.data
const linesOf = (text: string, pattern: RegExp) => text.split(/\r?\n/).filter((line) => pattern.test(line))
const failure = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return undefined
  const error = Cause.squash(exit.cause)
  return error instanceof Error ? error.message : JSON.stringify(error)
}

// `orb -p -r X --output-format stream-json`: the init line names the mode the run selected, a selection another client
// makes during the run is one `permission_mode` line, and a restore the server fails is said in one line. Mutations:
// leave the mode out of the init line; drop the line for a selection; drop the line for a failed restore.
test("orb -p -r X: init line, a mid-run selection's line, and a failed restore's line", async () => {
  await using t = await launch()
  const sessionID = await finished(t)
  t.stub((request) =>
    request.path === `/api/session/${sessionID}/permission-mode` && request.body?.expected !== undefined
      ? Response.json({ message: "down" }, { status: 503 })
      : undefined,
  )
  const gate = Promise.withResolvers<void>()
  t.script.steps.push(held(gate.promise, TestLLM.text("Done here.", "text-held")))
  const run = t.start([
    "-p",
    "-r",
    sessionID,
    "--permission-mode",
    "accept-edits",
    "--output-format",
    "stream-json",
    "work",
  ])
  await run.during(t.script.stepped(2))
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "accept-edits" })
  expect((await selectMode(t.server, sessionID, { mode: "dont-ask" })).status).toBe(200)
  gate.resolve()
  const done = await run.done
  expect(failure(done.result)).toBeUndefined()
  expect(done.exitCode).toBe(0)
  expect(done.lines.find((line) => line.type === "init")).toMatchObject({ permission_mode: "accept-edits" })
  expect(done.lines.filter((line) => line.type === "permission_mode")).toEqual([
    expect.objectContaining({ mode: "dont-ask", timestamp: expect.any(Number) }),
  ])
  expect(linesOf(done.stderr, /Could not put back the permission mode/)).toHaveLength(1)
  expect(t.selections(sessionID).map((selection) => [selection.body?.expected, selection.status])).toEqual([
    [undefined, 200],
    ["accept-edits", 503],
  ])
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "dont-ask" })
})

// `orb run -s X --input-format stream-json`: the run selects its mode again before it admits its message, prints a
// selection during the run as a `permission_mode` line, and leaves another client's change alone at the end with one line.
// Mutations: drop the re-selection (one selection only); drop the stream's line; send the restore without `expected`.
test("orb run -s X --input-format stream-json: re-selection, a mid-run line, and a restore that meets a change", async () => {
  await using t = await launch()
  const sessionID = await finished(t)
  const gate = Promise.withResolvers<void>()
  t.script.steps.push(held(gate.promise, TestLLM.text("Done here.", "text-held")))
  const run = t.start([
    "run",
    "--session",
    sessionID,
    "--permission-mode",
    "accept-edits",
    "--input-format",
    "stream-json",
    "--format",
    "stream-json",
    "work",
  ])
  await run.during(t.script.stepped(2))
  expect((await selectMode(t.server, sessionID, { mode: "dont-ask" })).status).toBe(200)
  gate.resolve()
  const done = await run.done
  expect(failure(done.result)).toBeUndefined()
  expect(done.lines.find((line) => line.type === "init")).toMatchObject({ permission_mode: "accept-edits" })
  // The re-selection before the message is admitted is published while the stream listens, so it is a line too.
  expect(done.lines.filter((line) => line.type === "permission_mode")).toEqual([
    expect.objectContaining({ mode: "accept-edits", timestamp: expect.any(Number) }),
    expect.objectContaining({ mode: "dont-ask", timestamp: expect.any(Number) }),
  ])
  expect(t.selections(sessionID).map((selection) => [selection.body?.scope, selection.body?.expected])).toEqual([
    ["run", undefined],
    ["run", undefined],
    [undefined, "accept-edits"],
  ])
  expect(linesOf(done.stderr, /Another client changed the permission mode/)).toHaveLength(1)
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "dont-ask" })
})

// A stream-json run on a fork: the fork is a new session, so its one selection is not run-scoped, nothing undoes it, and
// the run does not select it again before its message or put it back at the end; X is left alone. Mutation: re-select
// for a run with nothing to put back (`reselect` without `run.before`: the fork gets a second selection).
test("orb run -s X --fork --input-format stream-json selects the fork's mode once and puts nothing back", async () => {
  await using t = await launch()
  const sessionID = await finished(t)
  const done = await t.door([
    "run",
    "--session",
    sessionID,
    "--fork",
    "--permission-mode",
    "accept-edits",
    "--input-format",
    "stream-json",
    "--format",
    "stream-json",
    "work",
  ])
  expect(failure(done.result)).toBeUndefined()
  const init = done.lines.find((line) => line.type === "init")
  expect(init).toMatchObject({ permission_mode: "accept-edits" })
  const fork = String(init?.sessionID)
  expect(fork).not.toBe(sessionID)
  expect(t.selections(sessionID)).toEqual([])
  expect(t.selections(fork).map((selection) => [selection.body, selection.status])).toEqual([
    [{ mode: "accept-edits" }, 200],
  ])
  expect(t.prompts().filter((request) => request.path.includes(fork))).toHaveLength(1)
  expect(await modeNow(t, fork)).toMatchObject({ mode: "accept-edits" })
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "default" })
})

// A stream-json run whose input ends before any prompt: no busy period follows the selection, so the server undoes
// nothing, and the run's own restore puts X back. Mutation: drop the restore (X stays in plan).
test("orb -p -r X with stream-json input and no prompt puts X back itself", async () => {
  await using t = await launch()
  const sessionID = await finished(t, "accept-edits")
  const done = await t.door([
    "-p",
    "-r",
    sessionID,
    "--permission-mode",
    "plan",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
  ])
  expect(failure(done.result)).toBeUndefined()
  expect(done.lines.find((line) => line.type === "init")).toMatchObject({ permission_mode: "plan" })
  expect(t.selections(sessionID).map((selection) => [selection.body?.mode, selection.status])).toEqual([
    ["plan", 200],
    ["accept-edits", 200],
  ])
  expect(done.stderr).not.toContain("permission mode")
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "accept-edits" })

  // The same with only bypass made available: the mode is the same before and after, and the restore still takes the
  // availability back. Mutation: compare the modes only (the session keeps bypass available).
  const allowed = await t.door([
    "-p",
    "-r",
    sessionID,
    "--allow-dangerously-skip-permissions",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
  ])
  expect(failure(allowed.result)).toBeUndefined()
  expect(
    t
      .selections(sessionID)
      .slice(2)
      .map((selection) => selection.body),
  ).toEqual([
    { mode: "accept-edits", allow_bypass: true, scope: "run" },
    { mode: "accept-edits", allow_bypass: false, expected: "accept-edits" },
  ])
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "accept-edits", allow_bypass: false })
})

// A policy that turns bypass off: `--auto --permission-mode plan` creates the session in plan with one notice naming it,
// and `--auto` alone with one notice that it keeps asking; neither prints the `--auto` notice. `--title` names the new
// session. Mutations: throw a managed refusal as it came (no session); drop the next candidate from the notice.
test("a managed refusal of bypass falls through to the next candidate with one notice", async () => {
  await using t = await launch({ managed: { disable_bypass_permissions: true } })
  const planned = await t.door(["run", "--auto", "--permission-mode", "plan", "--title", "Named", "say ok"])
  expect(failure(planned.result)).toBeUndefined()
  expect(planned.exitCode).toBe(0)
  expect(linesOf(planned.stderr, /does not allow skipping permission prompts/)).toEqual([
    expect.stringContaining("starts in the plan permission mode"),
  ])
  expect(linesOf(planned.stderr, /--auto skips every permission prompt for now/)).toEqual([])
  // Each try carries `allow_bypass`, which a bypass flag gives.
  const sessions = t.seen.filter((request) => request.method === "POST" && request.path === "/api/session")
  expect(
    sessions.map((request) => [request.body?.permission_mode, request.body?.allow_bypass, request.status]),
  ).toEqual([
    ["bypass", true, 403],
    ["plan", true, 200],
  ])
  const list = await t.server.request("GET", "/api/session")
  expect(JSON.stringify(list.body)).toContain('"title":"Named"')

  const asking = await t.door(["run", "--auto", "say ok"])
  expect(asking.exitCode).toBe(0)
  expect(linesOf(asking.stderr, /does not allow skipping permission prompts/)).toEqual([
    expect.stringContaining("keeps asking"),
  ])
})

// Only a policy refusal of bypass moves on. A refusal of bypass for another reason, and a policy refusal of another
// mode, end the launch with the server's reason and create nothing in a mode the launch did not ask for. The server
// gives neither answer here, so the address in front of it does. Mutations: move on from any refusal of bypass; move on
// from a policy refusal of any mode.
test("a refusal that is not a policy refusal of bypass ends the launch with the server's reason", async () => {
  await using t = await launch()
  t.stub((request) => {
    if (request.method !== "POST" || request.path !== "/api/session") return undefined
    if (request.body?.permission_mode === "bypass")
      return Response.json(
        {
          _tag: "PermissionModeForbiddenError",
          mode: "bypass",
          reason: "not_allowed",
          message: "Bypass was not given",
        },
        { status: 403 },
      )
    if (request.body?.permission_mode === "plan")
      return Response.json(
        { _tag: "PermissionModeForbiddenError", mode: "plan", reason: "managed", message: "Plan is turned off here" },
        { status: 403 },
      )
    return undefined
  })
  const bypass = await t.door(["run", "--auto", "--permission-mode", "accept-edits", "say ok"])
  expect(bypass.exitCode).toBe(1)
  expect(linesOf(bypass.stderr, /Bypass was not given/)).toHaveLength(1)
  const plan = await t.door(["run", "--permission-mode", "plan", "say ok"])
  expect(plan.exitCode).toBe(1)
  expect(linesOf(plan.stderr, /Plan is turned off here/)).toHaveLength(1)
  expect(t.created()).toEqual([])
  expect(t.prompts()).toEqual([])
})

// A run that asks for no mode reads the mode only for its init line, so a server that cannot say it does not stop the
// run. Mutation: treat a run without mode flags as one that asked for a mode (it stops with "cannot confirm").
test("a run without mode flags goes on when the server cannot say the mode", async () => {
  await using t = await launch()
  t.stub((request) =>
    request.method === "GET" && request.path.endsWith("/permission-mode")
      ? new Response("Not Found", { status: 404 })
      : undefined,
  )
  const done = await t.door(["-p", "--output-format", "stream-json", "say ok"])
  expect(failure(done.result)).toBeUndefined()
  expect(done.exitCode).toBe(0)
  expect(done.lines.find((line) => line.type === "init")).toMatchObject({ permission_mode: null })
  expect(t.prompts()).toHaveLength(1)
})

// A refusal of the mode a run on an existing session asks for ends the run with the server's reason before any prompt,
// and a server that cannot say the session's mode stops it with "cannot confirm". Mutations: read every refusal as
// "cannot confirm" (the reason is lost); go on when the mode cannot be read (a prompt is sent).
test("a refused or unconfirmable mode on an existing session stops the run before its prompt", async () => {
  await using t = await launch()
  const sessionID = await finished(t)
  const prompts = t.prompts().length
  const refused = await t.door(["run", "--session", sessionID, "--permission-mode", "auto", "say ok"])
  expect(refused.exitCode).toBe(1)
  expect(linesOf(refused.stderr, /auto permission mode cannot be used yet/)).toHaveLength(1)
  expect(linesOf(refused.stderr, /cannot confirm/i)).toEqual([])

  t.stub((request) =>
    request.method === "GET" && request.path === `/api/session/${sessionID}/permission-mode`
      ? new Response("Not Found", { status: 404 })
      : undefined,
  )
  const unknown = await t.door(["run", "--session", sessionID, "--permission-mode", "plan", "say ok"])
  expect(unknown.exitCode).toBe(1)
  expect(linesOf(unknown.stderr, /Cannot confirm the permission mode this launch asks for/)).toHaveLength(1)
  expect(t.prompts()).toHaveLength(prompts)

  // A server that reads the mode but has no route to select it (an older one) cannot confirm the selection either.
  const other = await finished(t)
  const asked = t.prompts().length
  t.stub((request) =>
    request.method === "POST" && request.path === `/api/session/${other}/permission-mode`
      ? new Response("Not Found", { status: 404 })
      : undefined,
  )
  const unselected = await t.door(["run", "--session", other, "--permission-mode", "plan", "say ok"])
  expect(unselected.exitCode).toBe(1)
  expect(linesOf(unselected.stderr, /Cannot confirm the permission mode this launch asks for/)).toHaveLength(1)
  expect(t.prompts()).toHaveLength(asked)
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "default" })
})

// `--allow-dangerously-skip-permissions` alone on an existing session selects the mode it is in with bypass made
// available, for the run only. Mutation: select nothing when no mode is named.
test("orb run -s X --allow-dangerously-skip-permissions selects X's own mode with bypass available", async () => {
  await using t = await launch()
  const sessionID = await finished(t, "accept-edits")
  const done = await t.door(["run", "--session", sessionID, "--allow-dangerously-skip-permissions", "say ok"])
  expect(done.exitCode).toBe(0)
  // The server undid the selection when the run's busy period ended, so the run's restore found X as it was and sent
  // nothing.
  expect(t.selections(sessionID).map((selection) => selection.body)).toEqual([
    { mode: "accept-edits", allow_bypass: true, scope: "run" },
  ])
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "accept-edits", allow_bypass: false })

  // A stream-json run selects the same again before it admits its message, bypass included. Mutation: leave
  // `allow_bypass` out of the re-selection.
  const streamed = await t.door([
    "-p",
    "-r",
    sessionID,
    "--allow-dangerously-skip-permissions",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "say ok",
  ])
  expect(failure(streamed.result)).toBeUndefined()
  expect(
    t
      .selections(sessionID)
      .slice(1, 3)
      .map((selection) => selection.body),
  ).toEqual([
    { mode: "accept-edits", allow_bypass: true, scope: "run" },
    { mode: "accept-edits", allow_bypass: true, scope: "run" },
  ])
})

// SIGINT and SIGTERM interrupt the command, and its process ends as soon as the command does, before the run's own end.
// So the command puts X back before it ends; the run, which goes on to the end of its step, does not put it back again
// over a change another client made after that. Interrupting the command here is what the signal does to it. Mutations:
// drop the wait in `orb -p` or in `orb loop` (X is still in accept-edits when the command ended); register no restore for
// the wait; let the run's own end restore again (a second restore is sent).
test("an interrupted orb -p or orb loop puts X back before it ends, and only once", async () => {
  await using t = await launch()
  const doors = [
    (sessionID: string) => ["-p", "-r", sessionID, "--permission-mode", "accept-edits", "work"],
    (sessionID: string) => [
      "loop",
      "10s",
      "work",
      "--session",
      sessionID,
      "--times",
      "1",
      "--permission-mode",
      "accept-edits",
    ],
  ]
  for (const args of doors) {
    const sessionID = await finished(t)
    const gate = Promise.withResolvers<void>()
    t.script.steps.push(held(gate.promise, TestLLM.text("Done here.", "text-held")))
    const steps = t.script.count
    const run = t.start(args(sessionID))
    await run.during(t.script.stepped(steps + 1))
    expect(await modeNow(t, sessionID)).toMatchObject({ mode: "accept-edits" })
    await run.interrupt()
    const done = await run.done
    expect(Exit.isFailure(done.result) && Cause.hasInterruptsOnly(done.result.cause)).toBe(true)
    expect(await modeNow(t, sessionID)).toMatchObject({ mode: "default" })

    expect((await selectMode(t.server, sessionID, { mode: "dont-ask" })).status).toBe(200)
    gate.resolve()
    expect((await t.server.request("POST", `/api/experimental/session/${sessionID}/wait`)).status).toBe(204)
    // The run ends shortly after the busy period does; a second restore would be sent at once.
    await Bun.sleep(1_000)
    expect(t.selections(sessionID).filter((selection) => selection.body?.expected !== undefined)).toHaveLength(1)
    expect(await modeNow(t, sessionID)).toMatchObject({ mode: "dont-ask" })
  }
})

// The restore is registered before the selection is sent, so a failure or a signal between the selection and the prompt
// puts X back too. Here the read after the selection fails: the run stops with "cannot confirm", sends no prompt, and X is
// back in its own mode after one restore. Mutation: register the restore once the launch's mode is applied (X stays in
// accept-edits, with no restore sent).
test("orb -p -r X puts X back when the read after its selection fails", async () => {
  await using t = await launch()
  const sessionID = await finished(t)
  const prompts = t.prompts().length
  const armed = { read: false }
  t.stub((request) => {
    if (request.path !== `/api/session/${sessionID}/permission-mode`) return undefined
    if (request.method === "POST" && request.body?.scope === "run") armed.read = true
    if (request.method !== "GET" || !armed.read) return undefined
    armed.read = false
    return Response.json({ message: "down" }, { status: 500 })
  })
  const done = await t.door(["-p", "-r", sessionID, "--permission-mode", "accept-edits", "work"])
  expect(failure(done.result)).toBeUndefined()
  expect(done.exitCode).toBe(1)
  expect(linesOf(done.stderr, /Cannot confirm the permission mode this launch asks for/)).toHaveLength(1)
  expect(t.selections(sessionID).map((selection) => [selection.body, selection.status])).toEqual([
    [{ mode: "accept-edits", scope: "run" }, 200],
    [{ mode: "default", allow_bypass: false, expected: "accept-edits" }, 200],
  ])
  expect(t.prompts()).toHaveLength(prompts)
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "default", allow_bypass: false })
})

// A signal while the read after the selection is held, and one while the answer to the selection itself is held after the
// server applied it: the command puts X back before it ends, once. In the second case it waits for that answer, so it
// cannot end while the answer is held. Interrupting the command here is what the signal does to it. Mutations: register
// the restore once the launch's mode is applied (X is still in bypass or accept-edits when the command ended); restore
// nothing for a selection that has not answered yet (the command ends while the answer is held, with X in accept-edits).
test("a signal between the selection and the prompt puts X back before orb -p ends", async () => {
  await using t = await launch()
  const cases = [
    {
      flags: ["--dangerously-skip-permissions"],
      selected: "bypass",
      // The read of the mode after the selection.
      holds: (request: Seen, armed: { selected: boolean }) => {
        if (request.method === "POST" && request.body?.scope === "run") armed.selected = true
        return request.method === "GET" && armed.selected
      },
      waits: false,
    },
    {
      flags: ["--permission-mode", "accept-edits"],
      selected: "accept-edits",
      // The answer to the selection, held after the server applied it.
      holds: (request: Seen) => request.method === "POST" && request.body?.scope === "run",
      waits: true,
    },
  ]
  for (const entry of cases) {
    const sessionID = await finished(t)
    const armed = { selected: false, done: false }
    const reached = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    t.stub((request, forward) => {
      if (armed.done || request.path !== `/api/session/${sessionID}/permission-mode`) return undefined
      if (!entry.holds(request, armed)) return undefined
      armed.done = true
      return forward().then(async (response) => {
        reached.resolve()
        await gate.promise
        return response
      })
    })
    const prompted = Promise.withResolvers<void>()
    t.stub((request, forward) =>
      request.method === "POST" && request.path === `/api/session/${sessionID}/prompt`
        ? forward().then((response) => (prompted.resolve(), response))
        : undefined,
    )
    const run = t.start(["-p", "-r", sessionID, ...entry.flags, "work"])
    await run.during(reached.promise)
    expect(await modeNow(t, sessionID)).toMatchObject({
      mode: entry.selected,
      allow_bypass: entry.selected === "bypass",
    })
    const interrupted = run.interrupt()
    // Only a wrong end can come first: the command cannot end while the answer it waits for is held.
    if (entry.waits)
      expect(await Promise.race([run.done.then(() => "ended"), Bun.sleep(500).then(() => "waiting")])).toBe("waiting")
    gate.resolve()
    await interrupted
    const done = await run.done
    expect(Exit.isFailure(done.result) && Cause.hasInterruptsOnly(done.result.cause)).toBe(true)
    expect(await modeNow(t, sessionID)).toMatchObject({ mode: "default", allow_bypass: false })
    expect(t.selections(sessionID).filter((selection) => selection.body?.expected !== undefined)).toEqual([
      expect.objectContaining({
        body: { mode: "default", allow_bypass: false, expected: entry.selected },
        status: 200,
      }),
    ])

    // The run goes on to its prompt in X's own mode, as the process would not after the signal, and does not restore
    // again when it ends.
    await prompted.promise
    expect((await t.server.request("POST", `/api/experimental/session/${sessionID}/wait`)).status).toBe(204)
    await Bun.sleep(1_000)
    expect(t.selections(sessionID).filter((selection) => selection.body?.expected !== undefined)).toHaveLength(1)
    expect(await modeNow(t, sessionID)).toMatchObject({ mode: "default", allow_bypass: false })
  }
})

// Every point where a resumed headless run can end, whatever it is waiting for then: the read of X's mode before the
// selection, the root guard's read, the answer to a selection the server applied, a selection whose answer is cut off
// after the server applied it, a stream's re-selection that has not reached the server yet, and the restore at the run's
// own end. In each, X is in its own mode when the command has ended and stays there, nothing the run sends after the end
// selects a mode, and the command does not end while something that can still change X is unanswered. A signal is the
// command's interruption, as in the rows above. Mutations: drop the end check of `select` (the held read's run selects
// bypass after the end); record no selection (the re-selection is not waited for, and the command ends); read every
// failed selection as refused (the cut-off selection is not put back); remove the restore from `restores` before it ran
// (the command ends during the held restore).
test("a run that ends at any point of its launch leaves X as it was, and selects nothing after", async () => {
  const route = (sessionID: string) => `/api/session/${sessionID}/permission-mode`
  const rows: ReadonlyArray<{
    readonly name: string
    readonly managed?: Record<string, unknown>
    readonly args: ReadonlyArray<string>
    /** The request held: the nth (from 1) that matches. */
    readonly holds: (request: Seen, sessionID: string, prompted: boolean) => boolean
    readonly nth: number
    /** Forwarded before it is held (the server applied it), after it is released, or answered cut off. */
    readonly hold: "applied" | "unsent" | "cut"
    readonly signal: boolean
    readonly waits: boolean
    readonly restored: ReadonlyArray<string>
    readonly exit: number
  }> = [
    {
      name: "the read before the selection",
      args: ["--dangerously-skip-permissions", "work"],
      holds: (request, sessionID) => request.method === "GET" && request.path === route(sessionID),
      nth: 1,
      hold: "unsent",
      signal: true,
      waits: false,
      restored: [],
      exit: 0,
    },
    {
      name: "the root guard's read",
      args: ["--allow-dangerously-skip-permissions", "work"],
      holds: (request, sessionID) => request.method === "GET" && request.path === route(sessionID),
      nth: 2,
      hold: "unsent",
      signal: true,
      waits: false,
      restored: [],
      exit: 0,
    },
    {
      name: "the next candidate's answer after a managed refusal",
      managed: { disable_bypass_permissions: true },
      args: ["--dangerously-skip-permissions", "--permission-mode", "plan", "work"],
      holds: (request, sessionID) =>
        request.method === "POST" && request.path === route(sessionID) && request.body?.mode === "plan",
      nth: 1,
      hold: "applied",
      signal: true,
      waits: true,
      restored: ["plan"],
      exit: 0,
    },
    {
      name: "a selection whose answer is cut off",
      args: ["--permission-mode", "accept-edits", "work"],
      holds: (request, sessionID) =>
        request.method === "POST" && request.path === route(sessionID) && request.body?.scope === "run",
      nth: 1,
      hold: "cut",
      signal: false,
      waits: false,
      restored: ["accept-edits"],
      exit: 1,
    },
    {
      name: "a stream's re-selection on its way",
      args: [
        "--permission-mode",
        "accept-edits",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "work",
      ],
      holds: (request, sessionID) =>
        request.method === "POST" && request.path === route(sessionID) && request.body?.scope === "run",
      nth: 2,
      hold: "unsent",
      signal: true,
      waits: true,
      restored: ["accept-edits"],
      exit: 0,
    },
    {
      // The server undid the run's selection when its busy period ended, so the restore's read is all it sends.
      name: "the restore at the run's own end",
      args: ["--permission-mode", "accept-edits", "work"],
      holds: (request, sessionID, prompted) =>
        prompted && request.method === "GET" && request.path === route(sessionID),
      nth: 1,
      hold: "unsent",
      signal: true,
      waits: true,
      restored: [],
      exit: 0,
    },
  ]
  const outcomes = []
  for (const row of rows) {
    await using t = await launch({ managed: row.managed })
    const sessionID = await finished(t)
    const reached = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const state = { matched: 0 }
    t.stub((request, forward) => {
      if (!row.holds(request, sessionID, t.prompts().length > 0) || ++state.matched !== row.nth) return undefined
      reached.resolve()
      if (row.hold === "cut")
        return forward().then(
          () => new Response('{"data":', { status: 200, headers: { "content-type": "application/json" } }),
        )
      if (row.hold === "applied")
        return forward().then(async (response) => {
          await gate.promise
          return response
        })
      return gate.promise.then(forward)
    })
    const run = t.start(["-p", "-r", sessionID, ...row.args])
    await run.during(reached.promise).catch((error: Error) => {
      throw new Error(`${row.name}: ${error.message}`)
    })
    const interrupted = row.signal ? run.interrupt() : Promise.resolve()
    // A command that waits cannot end while what it waits for is held, so only a wrong end comes first; one that does not
    // wait ends while it is still held.
    const ended = await Promise.race([run.done.then(() => true), Bun.sleep(row.waits ? 500 : 20_000).then(() => false)])
    const sent = t.seen.length
    const atEnd = ended ? await modeNow(t, sessionID) : undefined
    gate.resolve()
    await interrupted
    const done = await run.done
    const settled = atEnd ?? (await modeNow(t, sessionID))
    // The run goes on in this process after the signal, as the process would not: give it time to send anything late.
    await Bun.sleep(1_000)
    expect((await t.server.request("POST", `/api/experimental/session/${sessionID}/wait`)).status).toBe(204)
    outcomes.push({
      name: row.name,
      ended,
      exit: row.signal ? "interrupted" : done.exitCode,
      line: row.exit === 1 ? linesOf(done.stderr, /Cannot confirm the permission mode/).length : 0,
      atEnd: { mode: settled?.mode, allow_bypass: settled?.allow_bypass },
      after: { mode: (await modeNow(t, sessionID))?.mode, allow_bypass: (await modeNow(t, sessionID))?.allow_bypass },
      late: t.seen
        .slice(sent)
        .filter((request) => request.method === "POST" && request.path === route(sessionID) && request.body?.scope)
        .map((request) => request.body?.mode),
      restored: t
        .selections(sessionID)
        .flatMap((selection) => (selection.body?.expected ? [selection.body.expected] : [])),
    })
  }
  expect(outcomes).toEqual(
    rows.map((row) => ({
      name: row.name,
      ended: !row.waits,
      exit: row.signal ? "interrupted" : row.exit,
      line: row.exit === 1 ? 1 : 0,
      atEnd: { mode: "default", allow_bypass: false },
      after: { mode: "default", allow_bypass: false },
      late: [],
      restored: [...row.restored],
    })),
  )
})

// `orb loop --auto --times 1` runs its session in bypass and prints the `--auto` notice. Mutation: pass no mode to the run.
test("orb loop --auto runs its session in bypass with the notice", async () => {
  await using t = await launch()
  const done = await t.door(["loop", "10s", "say ok", "--times", "1", "--auto"])
  expect(failure(done.result)).toBeUndefined()
  expect(linesOf(done.stderr, /--auto skips every permission prompt for now/)).toHaveLength(1)
  expect(t.created().map((request) => request.body?.permission_mode)).toEqual(["bypass"])
})

const root = { platform: "linux", uid: 0, env: {} } as const

for (const flags of [
  ["--allow-dangerously-skip-permissions"],
  ["--auto"],
  ["--yolo"],
  ["--dangerously-skip-permissions"],
  ["--permission-mode", "bypass"],
])
  test(`orb ${flags.join(" ")} stops before opening the interface as root outside a sandbox`, async () => {
    await using t = await launch({ host: root })
    interfaceArgs.length = 0
    const done = await t.door(flags)
    expect(failure(done.result)).toMatch(/^[^\r\n]*ORBIT_SANDBOXED=1[^\r\n]*$/)
    expect(Exit.isFailure(done.result) && Cause.pretty(done.result.cause).split(/\r?\n/)).toHaveLength(1)
    defaultTeardown(done.result, (code) => expect(code).toBe(1))
    expect(interfaceArgs).toEqual([])
    expect(t.seen.filter((request) => request.method === "POST" && request.path === "/api/session")).toEqual([])
  })

const permitted: Array<{ host: ModeHost; flags: string[]; mode: TuiInput["args"]["mode"] }> = [
  {
    host: { ...root, env: { ORBIT_SANDBOXED: "1" } },
    flags: ["--allow-dangerously-skip-permissions"],
    mode: { candidates: [], allowBypass: true, auto: false },
  },
  {
    host: root,
    flags: ["--permission-mode", "plan"],
    mode: { candidates: ["plan"], allowBypass: false, auto: false },
  },
]
for (const row of permitted)
  test(`orb ${row.flags.join(" ")} opens the interface as root with a permitted request`, async () => {
    await using t = await launch({ host: row.host })
    interfaceArgs.length = 0
    const done = await t.door(row.flags)
    expect(failure(done.result)).toBeUndefined()
    expect(interfaceArgs.map((args) => args.mode)).toEqual([row.mode])
    expect(t.seen.filter((request) => request.path === "/api/config/effective")).toHaveLength(row.mode?.allowBypass ? 1 : 0)
  })

// The last row is a newer server's failure whose message is not a string (class 7, redesign round 3, B10): the refusal
// line names the error's tag instead. Mutation: let `errorMessage` return the message whatever it is (the last row
// ends in a defect, not one refusal line).
for (const row of [
  { message: "marker\ncheck\x1b]0;x\x07", shown: "marker\\ncheck\\x1b]0;x\\x07" },
  { message: 42 as unknown as string, shown: "InvalidRequestError" },
])
  test(`orb stops before opening the interface when the bypass check fails: a ${typeof row.message} message`, async () => {
    await using t = await launch()
    interfaceArgs.length = 0
    t.stub((request) =>
      request.path === "/api/config/effective"
        ? Response.json({ _tag: "InvalidRequestError", message: row.message }, { status: 400 })
        : undefined,
    )
    const done = await t.door(["--auto"])
    expect(failure(done.result)).toContain(row.shown)
    expect(Exit.isFailure(done.result) && Cause.pretty(done.result.cause).split(/\r?\n/)).toHaveLength(1)
    defaultTeardown(done.result, (code) => expect(code).toBe(1))
    expect(interfaceArgs).toEqual([])
  })

test("orb leaves the bypass decision to an older server without permission settings", async () => {
  await using t = await launch()
  interfaceArgs.length = 0
  t.stub((request) => request.path === "/api/config/effective" ? Response.json({ compatibility: true }) : undefined)
  const done = await t.door(["--auto"])
  expect(failure(done.result)).toBeUndefined()
  expect(interfaceArgs.map((args) => args.mode)).toEqual([{ candidates: ["bypass"], allowBypass: true, auto: true }])
})

test("orb hands the interface its request and leaves the managed bypass notice to it", async () => {
  await using t = await launch({ managed: { disable_bypass_permissions: true } })
  const rows: Array<{ flags: string[]; mode: TuiInput["args"]["mode"] }> = [
    { flags: ["--permission-mode", "plan"], mode: { candidates: ["plan"], allowBypass: false, auto: false } },
    { flags: ["--allow-dangerously-skip-permissions"], mode: { candidates: [], allowBypass: true, auto: false } },
    { flags: [], mode: { candidates: [], allowBypass: false, auto: false } },
    { flags: ["--auto"], mode: { candidates: ["bypass"], allowBypass: true, auto: true } },
  ]
  for (const row of rows) {
    interfaceArgs.length = 0
    const started = await t.door(row.flags)
    expect({ flags: row.flags, failure: failure(started.result), modes: interfaceArgs.map((args) => args.mode) }).toEqual({
      flags: row.flags,
      failure: undefined,
      modes: [row.mode],
    })
    expect(linesOf(started.stderr, /does not allow skipping permission prompts/)).toEqual([])
  }
})

// `orb flow run --auto` and `orb eval --auto` leave a policy refusal of bypass to each node's session create: under
// managed settings that turn bypass off, they read `config.effective` once, before the first node, only for the root
// guard's reason (clients-ux-52-p2, §2a.1 step 2), find `managed`, print no notice and run the workflow or suite; an
// empty one runs and ends without a word about permissions. They read it only when a node would start in bypass (the
// coordinator decision of 11 Dec): a YAML workflow is listed first, so an empty one is not asked about, while a suite
// cannot be listed and is. The nodes' modes and the root stop are pinned in flow.test.ts (P2-T1, P2-T4, the eval row).
// Mutations: print the server's notice from that read, as the commands did before, or stop on `managed`, and the
// command's row fails; read it for a workflow that lists no node, and the flow row fails.
const emptyRuns = [
  {
    name: "orb flow run --auto",
    file: "empty.yaml",
    text: "name: empty\nnodes: []\n",
    args: ["flow", "run", "--auto"],
    reads: 0,
  },
  {
    name: "orb eval --auto",
    file: "empty.json",
    text: JSON.stringify({ name: "empty", models: ["none/none"], tasks: [] }),
    args: ["eval", "--auto"],
    reads: 1,
  },
]
for (const row of emptyRuns)
  test(`${row.name} reaches the run without asking the server about bypass`, async () => {
    await using t = await launch({ managed: { disable_bypass_permissions: true } })
    const file = path.join(process.cwd(), row.file)
    await Bun.write(file, row.text)
    // A run records the commit it started from.
    const commit = Bun.spawn(
      ["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "--allow-empty", "-m", "start"],
      { stdout: "ignore", stderr: "ignore" },
    )
    expect(await commit.exited).toBe(0)
    const done = await t.door([...row.args, file])
    expect(failure(done.result)).toBeUndefined()
    expect(done.stderr).not.toContain("permission")
    expect(t.seen.filter((request) => request.path.endsWith("/config/effective"))).toHaveLength(row.reads)
  })

// `orb mini -s X --permission-mode accept-edits` selects the mode on the session it opens, once, with no run scope.
// Mutation: skip the selection for an existing session.
test("orb mini applies the launch's mode to the session it opens", async () => {
  await using t = await launch()
  const sessionID = await finished(t)
  const paths = { home: process.cwd(), state: process.cwd(), log: process.cwd() }
  const mode = (permissionMode: "accept-edits" | "auto") =>
    requested({
      permissionMode: Option.some(permissionMode),
      dangerouslySkipPermissions: false,
      yolo: false,
      auto: false,
      allowDangerouslySkipPermissions: false,
    })
  const selected = await captured(() =>
    runMini({ server: { endpoint: { url: t.url } }, session: sessionID, mode: mode("accept-edits"), paths }),
  )
  expect(selected.exitCode).toBe(0)
  expect(opened).toEqual([
    { sessionID, resume: true },
    { sessionID, resume: true },
  ])
  // Once, for the first open only: the session opened again after a reconnect keeps the mode it has then.
  expect(t.selections(sessionID).map((selection) => selection.body)).toEqual([{ mode: "accept-edits" }])
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "accept-edits" })

  // A new session is created in the mode before the frontend starts, and the frontend's first open is that session; a
  // target opened after that is not created in the mode. Mutations: create without the mode; let the frontend open a
  // session of its own in place of the settled one (a third session is created).
  const created = t.created().length
  const count = opened.length
  const fresh = await captured(() =>
    runMini({ server: { endpoint: { url: t.url } }, mode: mode("accept-edits"), paths }),
  )
  expect(fresh.exitCode).toBe(0)
  expect(
    t
      .created()
      .slice(created)
      .map((request) => request.body?.permission_mode ?? "none"),
  ).toEqual(["accept-edits", "none"])
  expect(await modeNow(t, opened[count]!.sessionID)).toMatchObject({ mode: "accept-edits" })

  // Only a launch that makes bypass available reads a new session's mode for the root guard, so a launch that does not is
  // not stopped by a read that would fail: the session is created in its mode and opens. Mutation: read for every launch
  // with a mode (the failed read stops this one with "Cannot confirm").
  const reads: string[] = []
  const before = t.created().length
  t.stub((request) => {
    if (request.method !== "GET" || !request.path.endsWith("/permission-mode")) return undefined
    reads.push(request.path)
    return Response.json({ message: "down" }, { status: 500 })
  })
  const unread = await captured(() =>
    runMini({ server: { endpoint: { url: t.url } }, mode: mode("accept-edits"), paths }),
  )
  expect(unread.exitCode).toBe(0)
  expect(unread.stderr).toBe("")
  expect(reads).toEqual([])
  expect(t.created()[before]?.body?.permission_mode).toBe("accept-edits")
})

// Added by the gate on 9559d696: `orb mini` applies the request its frontend settles, which where only the folder it
// started in turns bypass off is the launch's request without bypass, not the request as the flags gave it. Mutation:
// apply the flags' request (the selection makes bypass available).
test("orb mini applies the request its frontend settles, not the one its flags gave", async () => {
  await using t = await launch()
  const sessionID = await finished(t)
  const paths = { home: process.cwd(), state: process.cwd(), log: process.cwd() }
  const mode = requested({
    permissionMode: Option.some("accept-edits"),
    dangerouslySkipPermissions: false,
    yolo: false,
    auto: false,
    allowDangerouslySkipPermissions: true,
  })
  expect(mode).toMatchObject({ candidates: ["accept-edits"], allowBypass: true })
  decided.launch = mode && { ...mode, allowBypass: false }
  const result = await captured(() =>
    runMini({ server: { endpoint: { url: t.url } }, session: sessionID, mode, paths }),
  ).finally(() => {
    decided.launch = undefined
  })
  expect(result.exitCode).toBe(0)
  expect(t.selections(sessionID).map((selection) => selection.body)).toEqual([{ mode: "accept-edits" }])
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "accept-edits", allow_bypass: false })
})

// Control: a Mini launch without mode flags gives the frontend nothing to settle, so the frontend opens its first session
// itself, as before this unit, and nothing reads or selects a mode. The same holds for flags that name no mode
// (`requested` with no candidate and bypass not made available). Mutation: settle every launch (`settle` never
// undefined); settle a launch whose flags name no mode.
test("control: orb mini without mode flags settles nothing and selects nothing", async () => {
  await using t = await launch()
  const sessionID = await finished(t)
  const paths = { home: process.cwd(), state: process.cwd(), log: process.cwd() }
  const none = requested({
    permissionMode: Option.none(),
    dangerouslySkipPermissions: false,
    yolo: false,
    auto: false,
    allowDangerouslySkipPermissions: false,
  })
  const outcomes = []
  for (const mode of [undefined, none]) {
    const count = settles.length
    const first = opened.length
    const result = await captured(() =>
      runMini({ server: { endpoint: { url: t.url } }, session: sessionID, mode, paths }),
    )
    outcomes.push({
      exitCode: result.exitCode,
      stderr: result.stderr,
      settles: settles.slice(count),
      bypasses: bypasses.slice(count),
      opened: opened.slice(first),
    })
  }
  expect(outcomes).toEqual(
    [1, 2].map(() => ({
      exitCode: 0,
      stderr: "",
      settles: [false],
      bypasses: [false],
      opened: [
        { sessionID, resume: true },
        { sessionID, resume: true },
      ],
    })),
  )
  expect(t.seen.filter((request) => request.path.endsWith("/permission-mode"))).toEqual([])
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "default" })
})

// clients-ux-20-p2 fix round 1 (coordinator, 17 Dec): the frontend asks about the folder and the mode of the session the
// launch works in before anything is selected, forked or created, so `orb mini` hands it that session, found as the
// target finds it but without changing anything: `-s` names it, `--fork` marks it as the one forked, `--continue` finds
// the latest, and a launch that creates a session (no flag, or `-s` naming a session that is not there) gives none. It
// also says whether the flags ask for a mode, which a session it creates starts in. Mutations: give the fork in place of
// its parent, or fork before the frontend asks (the fork row's parent or `changes` differs); give `--continue` no session
// (its row finds none); say the flags ask for a mode whatever they are (the no-flag rows say so). Added by the test gate:
// the folder handed on is the session's own, which for a session in a subfolder is not the one `orb mini` runs in
// (class 3). Mutation: hand on the folder `orb mini` runs in (the subfolder row names it).
test("orb mini gives the frontend the session it names before anything changes it", async () => {
  await using t = await launch()
  const sessionID = await finished(t)
  await Bun.write(path.join(t.server.repo, "sub", ".keep"), "")
  const elsewhere = await createSession(t.server, { location: { directory: path.join(t.server.repo, "sub") } })
  const folderOf = async (id: string) => {
    const location = (await t.server.request("GET", `/api/session/${id}`)).body.data?.location
    return (location as { directory: string }).directory
  }
  const folders = { [sessionID]: await folderOf(sessionID), [elsewhere]: await folderOf(elsewhere) }
  expect(folders[elsewhere]).not.toBe(process.cwd())
  changes.count = () =>
    t.seen.filter((request) => request.method === "POST" && /\/(fork|permission-mode)$/.test(request.path)).length
  const paths = { home: process.cwd(), state: process.cwd(), log: process.cwd() }
  const plan = requested({
    permissionMode: Option.some("accept-edits"),
    dangerouslySkipPermissions: false,
    yolo: false,
    auto: false,
    allowDangerouslySkipPermissions: false,
  })
  const rows = [
    { name: "-s", input: { session: sessionID }, existing: { sessionID, fork: false }, requests: false, opens: "named" },
    {
      name: "-s with a mode",
      input: { session: sessionID, mode: plan },
      existing: { sessionID, fork: false },
      requests: true,
      opens: "named",
    },
    {
      name: "-s --fork",
      input: { session: sessionID, fork: true },
      existing: { sessionID, fork: true },
      requests: false,
      opens: "fork",
    },
    {
      name: "-s naming a session in a subfolder",
      input: { session: elsewhere },
      existing: { sessionID: elsewhere, fork: false },
      requests: false,
      opens: "named",
    },
    { name: "a new session", input: {}, existing: undefined, requests: false, opens: "created" },
    {
      name: "-s naming no session",
      input: { session: "ses_0123456789abNotThereAtAll" },
      existing: undefined,
      requests: false,
      opens: "created",
    },
  ]
  const outcomes = []
  for (const row of rows) {
    const count = found.length
    const before = changes.count()
    const first = opened.length
    const result = await captured(() => runMini({ server: { endpoint: { url: t.url } }, paths, ...row.input }))
    const seen = found[count]
    outcomes.push({
      name: row.name,
      exitCode: result.exitCode,
      existing: seen?.existing && { sessionID: seen.existing.sessionID, fork: seen.existing.fork },
      directory: seen?.existing?.directory,
      changed: (seen?.changes ?? 0) - before,
      requests: seen?.requests,
      // The session the target then opens: the one found, its fork, or one it created.
      opens:
        opened[first]?.sessionID === (row.existing?.sessionID ?? sessionID)
          ? "named"
          : opened[first]?.resume
            ? "fork"
            : "created",
    })
  }
  // `--continue` finds the session the target opens, whichever is the latest of the folder `orb mini` runs in.
  const count = found.length
  const first = opened.length
  const continued = await captured(() => runMini({ server: { endpoint: { url: t.url } }, paths, continue: true }))
  changes.count = undefined
  expect(outcomes).toEqual(
    rows.map((row) => ({
      name: row.name,
      exitCode: 0,
      existing: row.existing,
      directory: row.existing && folders[row.existing.sessionID],
      changed: 0,
      requests: row.requests,
      opens: row.opens,
    })),
  )
  expect(continued.exitCode).toBe(0)
  expect(found[count]?.existing?.sessionID).toBe(opened[first]?.resume ? opened[first]?.sessionID : undefined)
})

// Whatever stops a Mini launch because of its mode flags is one line through `plain` and exit 1, before the frontend
// opens anything (spec §2.2: the same refusal handling as `orb -p`). One row for each way a launch is stopped: a create or
// a selection the server refuses, with its reason carrying a title sequence, a screen clear and a line break; the root
// guard after a create and before a selection; a mode that cannot be confirmed; a session that is not there. Mutations:
// let the frontend open the first session (no `settle`: the refusal reaches the frontend, which opens nothing and rejects);
// drop the wrap of `settle`'s failure (`runMini` rejects with the error); drop `plain` in `fail` (the reason's control
// characters reach stderr raw).
const HOSTILE = "MARK\x1b]0;PWNED\x07\x1b[2J\nEND"
const WRITTEN = "MARK\\x1b]0;PWNED\\x07\\x1b[2J\\nEND"
const ROOT: ModeHost = { platform: "linux", uid: 0, env: {} }

test("orb mini stops on whatever stops its launch with one plain line and exit 1, and opens nothing", async () => {
  // The server's own refusal, with its reason replaced by `HOSTILE`.
  const restated = (answer: { status: number; body: unknown }) =>
    Response.json({ ...(answer.body as Record<string, unknown>), message: HOSTILE }, { status: answer.status })
  const rows: ReadonlyArray<{
    readonly name: string
    readonly host?: ModeHost
    readonly existing: boolean
    readonly flags: Partial<Parameters<typeof requested>[0]>
    readonly session?: string
    readonly stub?: (t: Launched, sessionID: string) => Promise<void>
    readonly line: string
  }> = [
    {
      name: "a create refused as unsupported",
      existing: false,
      flags: { permissionMode: Option.some("auto") },
      stub: async (t) => {
        const real = await t.server.request("POST", "/api/session", {
          location: { directory: process.cwd() },
          permission_mode: "auto",
        })
        expect(real.status).toBe(400)
        t.stub((request) => (request.method === "POST" && request.path === "/api/session" ? restated(real) : undefined))
      },
      line: WRITTEN,
    },
    {
      name: "a create refused as not allowed",
      existing: false,
      flags: { permissionMode: Option.some("plan") },
      stub: async (t) => {
        // A selection of bypass on a session that was not given it is refused as not allowed.
        const real = await t.server.request("POST", `/api/session/${await createSession(t.server)}/permission-mode`, {
          mode: "bypass",
        })
        expect(real.status).toBe(403)
        t.stub((request) => (request.method === "POST" && request.path === "/api/session" ? restated(real) : undefined))
      },
      line: WRITTEN,
    },
    {
      name: "the root guard after a create",
      host: ROOT,
      existing: false,
      flags: { allowDangerouslySkipPermissions: true },
      line: "ORBIT_SANDBOXED=1",
    },
    {
      name: "a selection refused as unsupported",
      existing: true,
      flags: { permissionMode: Option.some("auto") },
      stub: async (t, sessionID) => {
        const real = await t.server.request("POST", `/api/session/${sessionID}/permission-mode`, { mode: "auto" })
        expect(real.status).toBe(400)
        t.stub((request) =>
          request.method === "POST" && request.path === `/api/session/${sessionID}/permission-mode`
            ? restated(real)
            : undefined,
        )
      },
      line: WRITTEN,
    },
    {
      name: "the root guard before a selection",
      host: ROOT,
      existing: true,
      flags: { dangerouslySkipPermissions: true },
      line: "ORBIT_SANDBOXED=1",
    },
    {
      name: "a server without the mode route",
      existing: true,
      flags: { permissionMode: Option.some("plan") },
      stub: async (t, sessionID) =>
        t.stub((request) =>
          request.path === `/api/session/${sessionID}/permission-mode`
            ? new Response(HOSTILE, { status: 404 })
            : undefined,
        ),
      line: "Cannot confirm the permission mode this launch asks for",
    },
    {
      name: "a read after the create that fails",
      existing: false,
      flags: { allowDangerouslySkipPermissions: true },
      stub: async (t) =>
        t.stub((request) =>
          request.method === "GET" && request.path.endsWith("/permission-mode")
            ? Response.json({ message: HOSTILE }, { status: 500 })
            : undefined,
        ),
      line: "Cannot confirm the permission mode this launch asks for",
    },
    {
      name: "a fork of a session that is not there",
      existing: false,
      session: "ses_0123456789abNotThereAtAll",
      flags: { permissionMode: Option.some("accept-edits") },
      line: "Session not found",
    },
  ]
  class Exited {
    constructor(readonly code: number | undefined) {}
  }
  const paths = { home: process.cwd(), state: process.cwd(), log: process.cwd() }
  const outcomes = []
  for (const row of rows) {
    await using t = await launch({ host: row.host })
    const sessionID = row.existing ? await finished(t) : undefined
    await row.stub?.(t, sessionID ?? "")
    const count = opened.length
    const created = t.created().length
    const exit = spyOn(process, "exit").mockImplementation((code) => {
      throw new Exited(code === undefined || code === null ? undefined : Number(code))
    })
    const stopped = await captured(() =>
      runMini({
        server: { endpoint: { url: t.url } },
        session: sessionID ?? row.session,
        fork: row.session !== undefined,
        mode: requested({
          permissionMode: Option.none(),
          dangerouslySkipPermissions: false,
          yolo: false,
          auto: false,
          allowDangerouslySkipPermissions: false,
          ...row.flags,
        }),
        paths,
      }).then(
        () => undefined,
        (error: unknown) => error,
      ),
    ).finally(() => exit.mockRestore())
    outcomes.push({
      name: row.name,
      result: stopped.result,
      lines: stopped.stderr.split(/\r?\n/).filter(Boolean),
      raw: /\x1b\]|\x07|\x1b\[2J/.test(stopped.stderr),
      opened: opened.length - count,
      bypass: bypasses.at(-1),
      mode: sessionID ? (await modeNow(t, sessionID))?.mode : undefined,
      selected: sessionID ? t.selections(sessionID).filter((selection) => selection.status === 200).length : 0,
      // A launch that stops before the create sends nothing; one stopped by the root guard after it made the session.
      created: t.created().length - created,
    })
  }
  expect(outcomes).toEqual(
    rows.map((row) => ({
      name: row.name,
      result: new Exited(1),
      lines: [expect.stringContaining(row.line)],
      raw: false,
      opened: 0,
      // Every flag that asks for bypass makes it available, and only those tell the frontend that the launch asks for it.
      bypass: row.flags.allowDangerouslySkipPermissions === true || row.flags.dangerouslySkipPermissions === true,
      mode: row.existing ? "default" : undefined,
      selected: 0,
      created:
        row.name === "the root guard after a create" || row.name === "a read after the create that fails" ? 1 : 0,
    })),
  )
})

// `--allow-dangerously-skip-permissions` widens what a run may do, so on a print line a word after it is refused rather
// than read as its value. Mutation: leave it out of the widening flags (the line runs with the word as the message).
test("a word after --allow-dangerously-skip-permissions on a print line is refused", () => {
  expect(classify(["-p", "--allow-dangerously-skip-permissions", "false", "say ok"])).toMatchObject({
    mode: "usage",
    message: expect.stringContaining("--allow-dangerously-skip-permissions"),
  })
})
