// clients-ux-19-p1 in process. permission-mode.test.ts runs every row through the real `orb` as a child, where the test
// run records none of the lines it ran. These run the same doors in this process, so their lines are recorded: the parse
// and handler of `orb -p`, `orb run`, `orb loop`, `orb flow run` and the interface (`Runtime.run` with the production
// handlers, as index.ts runs them), and `runMini` with only its frontend replaced by one that opens the target. The
// server is the real one (`startModeServer`) on a port-0 address in front of it that records each request and can answer
// one route itself. Each row names the mutation it fails under.
import { NodeServices } from "@effect/platform-node"
import { afterAll, beforeAll, expect, mock, setDefaultTimeout, spyOn, test } from "bun:test"
import { Global } from "@orbit/util/global"
import { Cause, Effect, Exit, Fiber, Option, Stream } from "effect"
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
import { classify } from "../src/framework/argv"
import { Runtime } from "../src/framework/runtime"
import { requested } from "../src/permission-flags"
import { ORBIT_VERSION } from "../src/version"

setDefaultTimeout(120_000)

// Mini's frontend draws on a terminal. In its place, one that opens the target as the frontend does when it starts (the
// first session Mini creates or opens), opens it again as it does after a reconnect, and ends.
const opened: Array<{ readonly sessionID: string; readonly resume: boolean | undefined }> = []
const realMini = await import("@orbit/tui/mini")
mock.module("@orbit/tui/mini", () => ({
  ...realMini,
  runMiniFrontend: async (input: Parameters<typeof realMini.runMiniFrontend>[0]) => {
    for (const _ of [1, 2]) {
      const target = await input.target(input.sdk, AbortSignal.timeout(60_000))
      opened.push({ sessionID: target.sessionID, resume: target.resume })
    }
    return { exitCode: 0 }
  },
}))
const { runMini } = await import("../src/mini")

// The interface's handler alone: the root without its subcommands, whose handlers are the ones below.
const handlers = [
  ...Runtime.handlers({ ...Commands, commands: {} }, () => import("../src/commands/handlers/default")),
  ...Runtime.handlers(Commands.commands.run, () => import("../src/commands/handlers/run")),
  ...Runtime.handlers(Commands.commands.loop, () => import("../src/commands/handlers/loop")),
  ...Runtime.handlers(Commands.commands.flow.commands.run, () => import("../src/commands/handlers/flow/run")),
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
        Effect.provide(
          Global.layerWith({
            home: path.join(tmp.path, "client-home"),
            config: path.join(tmp.path, "client-config"),
            data: path.join(tmp.path, "client-data"),
            cache: path.join(tmp.path, "client-cache"),
            state: path.join(tmp.path, "client-state"),
            tmp: path.join(tmp.path, "client-tmp"),
          }),
        ),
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

// `orb loop --auto --times 1` runs its session in bypass and prints the `--auto` notice. Mutation: pass no mode to the run.
test("orb loop --auto runs its session in bypass with the notice", async () => {
  await using t = await launch()
  const done = await t.door(["loop", "10s", "say ok", "--times", "1", "--auto"])
  expect(failure(done.result)).toBeUndefined()
  expect(linesOf(done.stderr, /--auto skips every permission prompt for now/)).toHaveLength(1)
  expect(t.created().map((request) => request.body?.permission_mode)).toEqual(["bypass"])
})

// The interface does not apply a launch's mode yet, so these flags stop it before it connects; a bypass flag it does
// apply still says when the server turns bypass off. Mutations: drop the check (the interface goes on and connects);
// drop the notice.
test("orb with a mode flag stops before it connects, and orb --auto says when bypass is off", async () => {
  await using t = await launch({ managed: { disable_bypass_permissions: true } })
  for (const flags of [["--permission-mode", "plan"], ["--allow-dangerously-skip-permissions"]]) {
    const stopped = await t.door(flags)
    expect(failure(stopped.result)).toContain("not applied by the interactive interface yet")
    expect(t.seen).toEqual([])
  }
  // The interface itself is not started here: the run stops at the first service this process does not provide.
  const auto = await t.door(["--auto"])
  expect(failure(auto.result)).toBeDefined()
  expect(linesOf(auto.stderr, /does not allow skipping permission prompts here/)).toHaveLength(1)
})

// `orb flow run` reaches the workflow after its bypass decision; an empty workflow runs and ends. Mutation: none beyond
// the rename; the row runs the line that prints the decision's notice.
test("orb flow run goes on past its bypass decision", async () => {
  await using t = await launch()
  const file = path.join(process.cwd(), "empty.yaml")
  await Bun.write(file, "name: empty\nnodes: []\n")
  // A run records the commit it started from.
  const commit = Bun.spawn(
    ["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "--allow-empty", "-m", "start"],
    { stdout: "ignore", stderr: "ignore" },
  )
  expect(await commit.exited).toBe(0)
  const done = await t.door(["flow", "run", file])
  expect(failure(done.result)).toBeUndefined()
  expect(done.stderr).not.toContain("permission")
})

// `orb mini -s X --permission-mode accept-edits` selects the mode on the session it opens, once, with no run scope; a
// refusal ends Mini with the server's error; a fork of a session that is not there ends it with "Session not found".
// Mutations: skip the selection for an existing session; catch the refusal; drop the "Session not found" input error.
test("orb mini applies the launch's mode to the session it opens, and stops on a refusal", async () => {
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

  const refused = await captured(() =>
    runMini({ server: { endpoint: { url: t.url } }, session: sessionID, mode: mode("auto"), paths }).then(
      () => undefined,
      (error: unknown) => error,
    ),
  )
  expect(refused.result).toMatchObject({ _tag: "PermissionModeUnavailableError", mode: "auto" })

  class Exited {
    constructor(readonly code: number | undefined) {}
  }
  const exit = spyOn(process, "exit").mockImplementation((code) => {
    throw new Exited(code === undefined || code === null ? undefined : Number(code))
  })
  const missing = await captured(() =>
    runMini({
      server: { endpoint: { url: t.url } },
      session: "ses_0123456789abNotThereAtAll",
      fork: true,
      mode: mode("accept-edits"),
      paths,
    }).then(
      () => undefined,
      (error: unknown) => error,
    ),
  ).finally(() => exit.mockRestore())
  expect(missing.result).toEqual(new Exited(1))
  expect(missing.stderr).toContain("Session not found")

  // A new session is created in the mode; a target opened after that is not. Mutation: create without the mode.
  const created = t.created().length
  const fresh = await captured(() =>
    runMini({ server: { endpoint: { url: t.url } }, mode: mode("accept-edits"), paths }),
  )
  expect(fresh.exitCode).toBe(0)
  expect(
    t
      .created()
      .slice(created)
      .map((request) => request.body?.permission_mode),
  ).toEqual(["accept-edits", undefined])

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

// `orb mini --allow-dangerously-skip-permissions` on a server that runs as root outside a sandbox stops with the server's
// line naming ORBIT_SANDBOXED=1, on a new session (which the create made before the server could say so) and on one that
// exists, and opens neither. Control: with ORBIT_SANDBOXED=1 both open. Mutation: drop the check after the create (the
// new session opens).
test("orb mini --allow-dangerously-skip-permissions stops on a root server, and ORBIT_SANDBOXED=1 lets it open", async () => {
  const host: ModeHost = { platform: "linux", uid: 0, env: {} }
  await using t = await launch({ host })
  const sessionID = await finished(t)
  const paths = { home: process.cwd(), state: process.cwd(), log: process.cwd() }
  const mode = requested({
    permissionMode: Option.none(),
    dangerouslySkipPermissions: false,
    yolo: false,
    auto: false,
    allowDangerouslySkipPermissions: true,
  })
  const targets = [{}, { session: sessionID }]
  const count = opened.length
  for (const target of targets) {
    const stopped = await captured(() =>
      runMini({ server: { endpoint: { url: t.url } }, ...target, mode, paths }).then(
        () => undefined,
        (error: unknown) => error,
      ),
    )
    expect(stopped.result).toMatchObject({
      _tag: "PermissionModeUnavailableError",
      mode: "bypass",
      reason: "environment",
      message: expect.stringContaining("ORBIT_SANDBOXED=1"),
    })
  }
  expect(opened).toHaveLength(count)
  // Nothing was selected on the session that exists.
  expect(t.selections(sessionID)).toEqual([])

  host.env.ORBIT_SANDBOXED = "1"
  for (const target of targets) {
    const ran = await captured(() => runMini({ server: { endpoint: { url: t.url } }, ...target, mode, paths }))
    expect(ran.exitCode).toBe(0)
    expect(ran.stderr).toBe("")
  }
  expect(opened.slice(count).map((entry) => entry.resume)).toEqual([false, false, true, true])
  expect(opened.slice(count + 2).map((entry) => entry.sessionID)).toEqual([sessionID, sessionID])
})

// `--allow-dangerously-skip-permissions` widens what a run may do, so on a print line a word after it is refused rather
// than read as its value. Mutation: leave it out of the widening flags (the line runs with the word as the message).
test("a word after --allow-dangerously-skip-permissions on a print line is refused", () => {
  expect(classify(["-p", "--allow-dangerously-skip-permissions", "false", "say ok"])).toMatchObject({
    mode: "usage",
    message: expect.stringContaining("--allow-dangerously-skip-permissions"),
  })
})
