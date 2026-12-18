// clients-ux-19-p1: `--permission-mode` and the bypass flags (spec §2, §2a, outcome matrix §5.0 rows 1–18 and 21). Every
// row runs the real `orb` from source as a child, with `--server` pointing at a port-0 address in front of the real server
// (`ServerFetch.make` through `startModeServer`) and a scripted model, so the flag parse, the handler, the requests it
// sends and the server's own answers are the production ones. The address in front records each request the child sends
// (its method, path, body and status), so a row can say what the door asked for, and it can answer one route itself for
// the rows that need an older or a stubbed server (T6, T7). The test reads and selects the mode through the server's own
// routes, never through the child, and reads the bus through `GET /api/event`.
//
// The person's config loads the posture plugin (`packages/server/test/fixture/posture-plugin`): the build agent asks
// before an edit, as the reference's default does, and a mode may lift that ask. Orbit's own build agent allows edits,
// so without it nothing in default mode would ask, and no row could tell bypass from default.
import { expect, setDefaultTimeout, spyOn, test } from "bun:test"
import path from "node:path"
import type { FileSink } from "bun"
import { Event } from "@orbit/schema/config"
import { Location } from "@orbit/schema/location"
import { AbsolutePath } from "@orbit/schema/schema"
import { Effect, Option, Stream } from "effect"
import type { LLMEvent } from "../../ai/src"
import { TestLLM } from "../../ai/src/testing"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import {
  createSession,
  type Feed,
  type ModeHost,
  type ModeServer,
  modeFiles,
  modeOf,
  scriptedModel,
  selectMode,
  startModeServer,
} from "../../server/test/fixture/mode-http"
import { Orbit } from "@orbit/client/promise"
import { requested } from "../src/permission-flags"
import { managedNotice, refuseAsRoot, restoreMode, selectLaunchMode } from "../src/permission-launch"
import { isolatedEnv } from "./fixture/environment"
import { takeStartSlot } from "./fixture/start-gate"
import { CLI_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

setDefaultTimeout(CLI_STALL_LIMIT)

const posture = path.join(import.meta.dir, "..", "..", "server", "test", "fixture", "posture-plugin")
const AUTO_NOTICE = /--auto`? skips every permission prompt for now/

/** One request the child sent, and what it was answered. */
interface Seen {
  readonly method: string
  readonly path: string
  readonly body: Record<string, unknown> | undefined
  readonly at: number
  status?: number
  answer?: { data?: Record<string, unknown> } & Record<string, unknown>
}

type Step = TestLLM.Response

/**
 * The person's config (with the posture plugin), the organization's managed settings and the root guard's process, a
 * real server over them with a scripted model, and the address in front of it that `orb --server` is given.
 */
async function launch(
  input: { user?: Record<string, unknown>; managed?: Record<string, unknown>; host?: ModeHost } = {},
) {
  const tmp = await tmpdir("orbit-permission-mode-")
  const repo = await modeFiles(tmp.path, {
    user: { plugins: [{ package: posture }], ...input.user },
    managed: input.managed,
  })
  const host: ModeHost = input.host ?? { platform: process.platform, uid: 1000, env: {} }
  const script = model()
  const llm = await script.make()
  let server = await startModeServer(tmp.path, { llm, host })
  const seen: Seen[] = []
  const stubs: Array<(request: Seen) => Response | Promise<Response> | undefined> = []
  const firstRequest = { waiters: new Set<() => void>() }
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // The event stream stays open with nothing to send for longer than Bun's default idle limit.
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const text = request.method === "GET" || request.method === "HEAD" ? undefined : await request.text()
      const entry: Seen = { method: request.method, path: url.pathname, body: parse(text), at: Date.now() }
      seen.push(entry)
      firstRequest.waiters.forEach((wake) => wake())
      const response =
        (await stubs.map((stub) => stub(entry)).find((answer) => answer !== undefined)) ??
        (await server.fetch(new Request(url, { method: request.method, headers: request.headers, body: text })))
      entry.status = response.status
      if (response.headers.get("content-type")?.includes("application/json"))
        entry.answer = await response
          .clone()
          .json()
          .catch(() => undefined)
      return response
    },
  })
  const url = `http://127.0.0.1:${proxy.port}`

  /** Starts `orb <args> --server <address>` in the repository, as a person starts it there. */
  const start = (args: string[], options: { stdin?: boolean } = {}) => {
    const slot = takeStartSlot()
    const child = slot.then((release) => {
      const spawned = Bun.spawn([process.execPath, "run", "src/index.ts", ...args, "--server", url], {
        cwd: path.join(import.meta.dir, ".."),
        env: isolatedEnv(tmp.path, {
          USERPROFILE: tmp.path,
          ORBIT_DEV_DIRECTORY: repo,
          ORBIT_CONFIG: undefined,
          ORBIT_CONFIG_CONTENT: undefined,
        }),
        stdin: options.stdin ? "pipe" : "ignore",
        stdout: "pipe",
        stderr: "pipe",
      })
      // The slot bounds how many children start at once: it is given back at the child's first request, or its end.
      const before = seen.length
      const free = () => {
        if (seen.length === before && spawned.exitCode === null) return
        firstRequest.waiters.delete(free)
        release()
      }
      firstRequest.waiters.add(free)
      void spawned.exited.then(free)
      return spawned
    })
    return running(child)
  }

  return {
    root: tmp.path,
    repo,
    host,
    url,
    seen,
    script,
    get server() {
      return server
    },
    /** Answers the requests `stub` returns a response for, in place of the server. */
    stub: (answer: (request: Seen) => Response | Promise<Response> | undefined) => void stubs.push(answer),
    start,
    /** Runs `orb <args>` to its end. */
    run: (args: string[]) => start(args).finish(),
    /** Stops the server and starts another over the same folder, with `llm` as its model: a restart. */
    restart: async (next: TestLLM.TestInterface) => {
      await server.close()
      server = await startModeServer(tmp.path, { llm: next, host })
    },
    /** The sessions the child created, with the mode each create asked for and how it was answered. */
    creates: () =>
      seen
        .filter((request) => request.method === "POST" && request.path === "/api/session")
        .map((request) => ({
          mode: request.body?.permission_mode,
          allowBypass: request.body?.allow_bypass,
          status: request.status,
          id: request.answer?.data?.id as string | undefined,
        })),
    /** The ID of the one session the child created. */
    created() {
      const made = this.creates().filter((create) => create.status === 200)
      expect(made).toHaveLength(1)
      return made[0]!.id!
    },
    /** The mode selections the child sent for `sessionID`, with their bodies and answers. */
    selections: (sessionID: string) =>
      seen.filter(
        (request) => request.method === "POST" && request.path === `/api/session/${sessionID}/permission-mode`,
      ),
    /** The permission replies the child sent. */
    replies: () =>
      seen.filter((request) => request.method === "POST" && /\/permission\/[^/]+\/reply$/.test(request.path)),
    prompts: () => seen.filter((request) => request.method === "POST" && request.path.endsWith("/prompt")),
    file: (name: string) => Bun.file(path.join(repo, name)).exists(),
    write: (name: string) =>
      TestLLM.tool(`call-${name}`, "Write", { file_path: path.join(repo, name), content: "written\n" }),
    async [Symbol.asyncDispose]() {
      proxy.stop(true)
      await server.close()
      await tmp[Symbol.asyncDispose]()
    },
  }
}

type Launched = Awaited<ReturnType<typeof launch>>

/**
 * The scripted model. A request that carries tools is a step of the agent and gets the next scripted answer, or "Done."
 * when none is left; any other request, such as a title, gets "Title". `calls` counts every request.
 */
function model() {
  const steps: Step[] = []
  const state = { calls: 0, steps: 0, waiters: new Set<() => void>() }
  const responder = (request: { readonly tools: ReadonlyArray<unknown> }): Step => {
    state.calls++
    if (request.tools.length === 0) return TestLLM.text("Title", "text-title")
    state.steps++
    state.waiters.forEach((wake) => wake())
    return steps.shift() ?? TestLLM.text("Done.", `text-done-${state.steps}`)
  }
  return {
    steps,
    get calls() {
      return state.calls
    },
    make: async () => {
      const llm = await scriptedModel()
      await Effect.runPromise(llm.serve(responder))
      return llm
    },
    /** Resolves once the model was asked for `count` steps in all; fails 10 s before the stall limit. */
    stepped: (count: number) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`the model was asked for ${state.steps} of ${count} steps`)),
          CLI_STALL_LIMIT - 10_000,
        )
        const wake = () => {
          if (state.steps < count) return
          clearTimeout(timer)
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

// The child sends JSON bodies and prints JSON lines; anything else is kept out of the parsed lists.
const parse = (text: string | undefined) =>
  text?.trimStart().startsWith("{") ? (JSON.parse(text) as Record<string, any>) : undefined

/** A child's output as it comes, with its JSON lines parsed. */
function running(spawned: Promise<Bun.Subprocess<"pipe" | "ignore", "pipe", "pipe">>) {
  const lines: Array<Record<string, any>> = []
  const state = { stdout: "", stderr: "", waiters: new Set<() => void>() }
  const reading = spawned.then(async (child) => {
    const decoder = new TextDecoder()
    const errors = (async () => {
      for await (const chunk of child.stderr) state.stderr += new TextDecoder().decode(chunk)
    })()
    let pending = ""
    for await (const chunk of child.stdout) {
      const text = decoder.decode(chunk, { stream: true })
      state.stdout += text
      pending += text
      const parts = pending.split(/\r?\n/)
      pending = parts.pop() ?? ""
      parts
        .map((part) => part.trim())
        .filter((part) => part.startsWith("{"))
        .forEach((part) => {
          const line = parse(part)
          if (line) lines.push(line)
        })
      state.waiters.forEach((wake) => wake())
    }
    await errors
  })
  /** `waited`, unless the child ends first: then it fails at once with what the child printed. */
  const during = <T>(waited: Promise<T>) =>
    Promise.race([
      waited,
      reading.then(() => {
        throw new Error(`orb ended first\nstdout:\n${state.stdout}\nstderr:\n${state.stderr}`)
      }),
    ])
  return {
    lines,
    child: spawned,
    async send(value: unknown) {
      const child = await spawned
      const stdin = child.stdin as FileSink
      stdin.write(JSON.stringify(value) + "\n")
      stdin.flush()
    },
    async end() {
      const child = await spawned
      ;(child.stdin as FileSink).end()
    },
    /** Waits for the first line that matches; fails when the child ends first, or 10 s before the stall limit, with what it printed. */
    until(match: (line: Record<string, any>) => boolean, ms = CLI_STALL_LIMIT - 10_000) {
      return during(
        new Promise<Record<string, any>>((resolve, reject) => {
          const timer = setTimeout(() => {
            state.waiters.delete(wake)
            reject(new Error(`no matching line in ${ms} ms\nstdout:\n${state.stdout}\nstderr:\n${state.stderr}`))
          }, ms)
          const wake = () => {
            const line = lines.find(match)
            if (!line) return
            clearTimeout(timer)
            state.waiters.delete(wake)
            resolve(line)
          }
          state.waiters.add(wake)
          wake()
        }),
      )
    },
    during,
    /** Waits for the child to end within `ms`; a child still running then is killed and the wait fails. */
    async finish(ms = CLI_STALL_LIMIT - 10_000) {
      const child = await spawned
      const late = Symbol("late")
      let timer: ReturnType<typeof setTimeout> | undefined
      const code = await Promise.race([
        child.exited,
        new Promise<typeof late>((resolve) => (timer = setTimeout(() => resolve(late), ms))),
      ])
      clearTimeout(timer)
      if (code === late) {
        child.kill("SIGKILL")
        await child.exited
        await reading
        throw new Error(`orb did not end within ${ms} ms\nstdout:\n${state.stdout}\nstderr:\n${state.stderr}`)
      }
      await reading
      return { code, stdout: state.stdout, stderr: state.stderr }
    },
  }
}

/** The lines of `text` that match `pattern`. */
const linesOf = (text: string, pattern: RegExp) => text.split(/\r?\n/).filter((line) => pattern.test(line))

const asked = (feed: Feed, sessionID: string) =>
  feed.events.filter((event) => event.type === "permission.asked" && event.data.sessionID === sessionID)
const replied = (feed: Feed, sessionID: string) =>
  feed.events
    .filter((event) => event.type === "permission.replied" && event.data.sessionID === sessionID)
    .map((event) => event.data.reply)

/** Waits until the session's busy period is over, through the server's own wait route. */
const idle = async (server: ModeServer, sessionID: string) =>
  expect((await server.request("POST", `/api/experimental/session/${sessionID}/wait`)).status).toBe(204)

/** A top-level session that finished one prompt in the mode it was left in: "session X finished a prompt". */
async function finished(t: Launched, mode?: string) {
  const sessionID = await createSession(t.server)
  if (mode) expect((await selectMode(t.server, sessionID, { mode })).status).toBe(200)
  t.script.steps.push(TestLLM.text("Earlier work.", "text-earlier"))
  expect((await t.server.request("POST", `/api/session/${sessionID}/prompt`, { text: "earlier" })).status).toBe(200)
  await idle(t.server, sessionID)
  return sessionID
}

const modeNow = async (t: Launched, sessionID: string) => (await modeOf(t.server, sessionID)).body.data

// T1, rows 3 and 4. A new session started with `--permission-mode plan` is created in plan, and the run's edit does not
// run. Whether plan asks before the edit (the reference) or refuses it is permissions-7-p2's (ownership row 12): at this
// base the plan agent publishes no ask, so this row pins the door, not plan's semantics. Mutation: drop the create field
// (the session reads default during the run, and the control's file is not written).
test("T1 orb -p --permission-mode plan creates the session in plan, and its edit does not run", async () => {
  await using t = await launch()
  const gate = Promise.withResolvers<void>()
  t.script.steps.push(held(gate.promise, t.write("marker.txt")))
  const run = t.start(["-p", "--permission-mode", "plan", "--output-format", "json", "write the marker"])
  await run.during(t.script.stepped(1))
  const sessionID = t.created()
  expect(t.creates()).toEqual([expect.objectContaining({ mode: "plan", status: 200 })])
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "plan" })
  gate.resolve()
  const done = await run.finish()
  expect({ code: done.code, stderr: done.code === 0 ? "" : done.stderr }).toEqual({ code: 0, stderr: "" })
  expect(await t.file("marker.txt")).toBe(false)
  expect(t.replies().filter((reply) => reply.body?.decision !== "reject")).toEqual([])
})

test("T1 row 4: --permission-mode plan with --allow-dangerously-skip-permissions carries plan and allow_bypass", async () => {
  await using t = await launch()
  const done = await t.run(["-p", "--permission-mode", "plan", "--allow-dangerously-skip-permissions", "say ok"])
  expect(done.code).toBe(0)
  expect(t.creates()).toEqual([expect.objectContaining({ mode: "plan", allowBypass: true, status: 200 })])
  expect(await modeNow(t, t.created())).toMatchObject({ mode: "plan", allow_bypass: true })
})

test("T1 control: --permission-mode accept-edits writes the file with no ask", async () => {
  await using t = await launch()
  const feed = await t.server.feed()
  t.script.steps.push(t.write("marker.txt"))
  const done = await t.run(["-p", "--permission-mode", "accept-edits", "write the marker"])
  expect({ code: done.code, stderr: done.code === 0 ? "" : done.stderr }).toEqual({ code: 0, stderr: "" })
  const sessionID = t.created()
  expect(await t.file("marker.txt")).toBe(true)
  expect(asked(feed, sessionID)).toEqual([])
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "accept-edits" })
  await feed.close()
})

// T2, row 5: each bypass flag through each headless door creates the session in bypass, so the edit runs with no ask and
// the client sends no reply. Mutation: restore the `once` branch in noninteractive.ts (the server sees one reply). The
// control of each door, with no flag, asks, and the headless run rejects the ask.
const doors = {
  "-p": (flags: string[]) => ["-p", ...flags, "write the marker"],
  run: (flags: string[]) => ["run", ...flags, "write the marker"],
  loop: (flags: string[]) => ["loop", "10s", "write the marker", "--times", "1", ...flags],
}
for (const [door, argv] of Object.entries(doors)) {
  for (const flag of ["--dangerously-skip-permissions", "--yolo", "--auto"])
    test(`T2 orb ${door} ${flag} runs in bypass and sends no reply`, async () => {
      await using t = await launch()
      const feed = await t.server.feed()
      t.script.steps.push(t.write("marker.txt"))
      const done = await t.run(argv([flag]))
      expect(done.code).toBe(0)
      const sessionID = t.created()
      expect(t.creates()).toEqual([expect.objectContaining({ mode: "bypass", allowBypass: true, status: 200 })])
      expect(await t.file("marker.txt")).toBe(true)
      expect(asked(feed, sessionID)).toEqual([])
      expect(t.replies()).toEqual([])
      expect(await modeNow(t, sessionID)).toMatchObject({ mode: "bypass" })
      await feed.close()
    })

  test(`T2 control: orb ${door} with no flag asks, and the ask is rejected`, async () => {
    await using t = await launch()
    const feed = await t.server.feed()
    t.script.steps.push(t.write("marker.txt"))
    await t.run(argv([]))
    const sessionID = t.created()
    expect(await t.file("marker.txt")).toBe(false)
    expect(asked(feed, sessionID)).toHaveLength(1)
    expect(replied(feed, sessionID)).toEqual(["reject"])
    expect(await modeNow(t, sessionID)).toMatchObject({ mode: "default" })
    await feed.close()
  })
}

// T3, row 6: only `--auto` prints the notice that it skips every prompt for now and will select auto mode later; on
// stderr for text, and as a `warning` line on stdout for `orb run --format json`. Mutation: print it for every bypass
// flag (the other two rows then carry it).
test("T3 only --auto prints its notice", async () => {
  await using t = await launch()
  const text = await t.run(["-p", "--auto", "say ok"])
  expect(text.code).toBe(0)
  expect(linesOf(text.stderr, AUTO_NOTICE)).toHaveLength(1)
  expect(text.stdout).not.toMatch(AUTO_NOTICE)

  const json = await t.run(["run", "--format", "json", "--auto", "say ok"])
  expect(json.code).toBe(0)
  const lines = json.stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
  expect(lines.filter((line) => line.type === "warning" && AUTO_NOTICE.test(String(line.message)))).toHaveLength(1)
  expect(json.stderr).not.toMatch(AUTO_NOTICE)

  for (const flag of ["--dangerously-skip-permissions", "--yolo"]) {
    const other = await t.run(["-p", flag, "say ok"])
    expect(other.code).toBe(0)
    expect(other.stderr).not.toMatch(AUTO_NOTICE)
    expect(other.stdout).not.toMatch(AUTO_NOTICE)
  }
})

// T4, rows 7 and 8: managed settings that turn bypass off refuse the bypass candidate with 403, and the CLI tries the next
// one with one notice, as the reference skips a policy-disabled bypass. Mutation: exit on the 403 (the run fails).
test("T4 a managed refusal of bypass falls through to --permission-mode plan with one notice", async () => {
  await using t = await launch({ managed: { disable_bypass_permissions: true } })
  const done = await t.run(["-p", "--dangerously-skip-permissions", "--permission-mode", "plan", "say ok"])
  expect({ code: done.code, stderr: done.code === 0 ? "" : done.stderr }).toMatchObject({ code: 0 })
  expect(t.creates().map((create) => [create.mode, create.status])).toEqual([
    ["bypass", 403],
    ["plan", 200],
  ])
  expect(await modeNow(t, t.created())).toMatchObject({ mode: "plan" })
  expect(linesOf(done.stderr, /policy/i)).toHaveLength(1)
})

test("T4 a managed refusal of --auto alone runs in default with one notice, and the edit is rejected", async () => {
  await using t = await launch({ managed: { disable_bypass_permissions: true } })
  const feed = await t.server.feed()
  t.script.steps.push(t.write("marker.txt"))
  const done = await t.run(["-p", "--auto", "write the marker"])
  const creates = t.creates()
  expect(creates[0]).toMatchObject({ mode: "bypass", status: 403 })
  expect(creates.slice(1)).toEqual([expect.objectContaining({ status: 200 })])
  expect(creates[1]?.mode).not.toBe("bypass")
  const sessionID = t.created()
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "default" })
  expect(linesOf(done.stderr, /policy/i)).toHaveLength(1)
  expect(await t.file("marker.txt")).toBe(false)
  expect(asked(feed, sessionID)).toHaveLength(1)
  expect(replied(feed, sessionID)).toEqual(["reject"])
  await feed.close()
})

// T5, row 9: a server that runs as root outside a sandbox refuses bypass with 400 `environment`; the launch stops with one
// line naming ORBIT_SANDBOXED=1 before any prompt, and the model is never asked. The server's process is the root guard's
// test probe, so the row runs on Windows too. Control: ORBIT_SANDBOXED=1 in the server's environment, and the run goes on.
test("T5 the root guard stops a bypass launch before the model, and ORBIT_SANDBOXED=1 lets it run", async () => {
  await using t = await launch({ host: { platform: "linux", uid: 0, env: {} } })
  t.script.steps.push(t.write("marker.txt"))
  const refused = await t.run(["-p", "--dangerously-skip-permissions", "write the marker"])
  expect(refused.code).toBe(1)
  expect(linesOf(refused.stderr, /ORBIT_SANDBOXED=1/)).toHaveLength(1)
  expect(t.script.calls).toBe(0)
  expect(t.prompts()).toEqual([])
  expect(await t.file("marker.txt")).toBe(false)

  t.host.env.ORBIT_SANDBOXED = "1"
  const sandboxed = await t.run(["-p", "--dangerously-skip-permissions", "write the marker"])
  expect({ code: sandboxed.code, stderr: sandboxed.code === 0 ? "" : sandboxed.stderr }).toMatchObject({ code: 0 })
  expect(await t.file("marker.txt")).toBe(true)
})

// T5, the allow flag alone: the reference stops a root process given `--allow-dangerously-skip-permissions` even with no
// bypass candidate, so a launch whose server refuses bypass for the environment stops too, with the server's line naming
// ORBIT_SANDBOXED=1, on a new session and on one that exists (where nothing is selected), and no prompt is sent. Control:
// with ORBIT_SANDBOXED=1 both run. Mutations: drop the guard on the state read after a create (the new launch runs), or
// the one before a selection (the resumed launch selects and runs).
test("T5 the root guard stops --allow-dangerously-skip-permissions alone, and ORBIT_SANDBOXED=1 lets it run", async () => {
  await using t = await launch({ host: { platform: "linux", uid: 0, env: {} } })
  const fresh = await t.run(["-p", "--allow-dangerously-skip-permissions", "say ok"])
  expect(fresh.code).toBe(1)
  expect(linesOf(fresh.stderr, /ORBIT_SANDBOXED=1/)).toHaveLength(1)
  expect(t.script.calls).toBe(0)
  // The server tells the guard only once the session exists, so the create was sent; bypass did not come with it.
  expect(t.creates()).toEqual([expect.objectContaining({ allowBypass: true, status: 200 })])
  expect(await modeNow(t, t.created())).toMatchObject({ mode: "default", allow_bypass: false })

  const sessionID = await finished(t)
  const resumed = await t.run(["-p", "-r", sessionID, "--allow-dangerously-skip-permissions", "say ok"])
  expect(resumed.code).toBe(1)
  expect(linesOf(resumed.stderr, /ORBIT_SANDBOXED=1/)).toHaveLength(1)
  expect(t.selections(sessionID)).toEqual([])
  expect(t.prompts()).toEqual([])

  t.host.env.ORBIT_SANDBOXED = "1"
  for (const args of [[], ["-r", sessionID]]) {
    const sandboxed = await t.run(["-p", ...args, "--allow-dangerously-skip-permissions", "say ok"])
    expect({ code: sandboxed.code, stderr: sandboxed.code === 0 ? "" : sandboxed.stderr }).toEqual({
      code: 0,
      stderr: "",
    })
  }
  expect(t.prompts()).toHaveLength(2)
})

// T6, row 10: `--permission-mode auto` reaches the server, which refuses it with 400 `unsupported` in M6; the launch ends
// with the parser's usage-error exit and one line, before any prompt. The reason is the server's text, written out through
// `plain`, so a control character in it reaches the terminal as text (class 9). A value outside the six literals never
// reaches the server.
test("T6 --permission-mode auto is a usage error with the server's reason, and nothing runs", async () => {
  await using t = await launch()
  const bogus = await t.run(["-p", "--permission-mode", "bogus", "say ok"])
  expect(bogus.code).toBe(1)
  expect(bogus.stderr).toContain("--permission-mode")
  expect(t.seen).toEqual([])

  const auto = await t.run(["-p", "--permission-mode", "auto", "say ok"])
  expect(auto.code).toBe(bogus.code)
  expect(t.creates().map((create) => [create.mode, create.status])).toEqual([["auto", 400]])
  expect(linesOf(auto.stderr, /auto permission mode cannot be used yet/)).toHaveLength(1)
  expect(t.script.calls).toBe(0)
  expect(t.prompts()).toEqual([])
})

test("T6 a control character in the server's reason is written out", async () => {
  await using t = await launch()
  const real = await t.server.request("POST", "/api/session", {
    location: { directory: t.repo },
    permission_mode: "auto",
  })
  expect(real.status).toBe(400)
  const message = "auto is off here \x1b]0;x\x07 for now"
  t.stub((request) =>
    request.method === "POST" && request.path === "/api/session" && request.body?.permission_mode === "auto"
      ? Response.json({ ...real.body, message }, { status: 400 })
      : undefined,
  )
  const auto = await t.run(["-p", "--permission-mode", "auto", "say ok"])
  expect(auto.code).toBe(1)
  expect(auto.stderr).toContain("auto is off here \\x1b]0;x\\x07 for now")
  expect(auto.stderr).not.toContain("\x1b]0;x")
  // The same refusal when the run prints JSON: wherever the reason goes, it carries no raw control character.
  const json = await t.run(["-p", "--permission-mode", "auto", "--output-format", "json", "say ok"])
  expect(json.code).toBe(1)
  expect(json.stdout + json.stderr).toContain("auto is off here")
  expect(json.stdout + json.stderr).not.toContain("\x1b]0;x")
  expect(t.script.calls).toBe(0)
})

// T7, row 11: a server without the mode routes cannot confirm the flag's mode, so the launch fails with one line and never
// runs wider or narrower than asked. Mutation: go on when the read or the selection answers 404 (the prompt is sent).
for (const flags of [["--permission-mode", "plan"], ["--dangerously-skip-permissions"]])
  test(`T7 a server without the mode route fails a resumed launch with ${flags[0]}`, async () => {
    await using t = await launch()
    const sessionID = await finished(t)
    t.stub((request) =>
      request.path.endsWith("/permission-mode") ? new Response("Not Found", { status: 404 }) : undefined,
    )
    const done = await t.run(["-p", "-r", sessionID, ...flags, "say ok"])
    expect(done.code).toBe(1)
    expect(linesOf(done.stderr, /cannot confirm/i)).toHaveLength(1)
    expect(t.prompts()).toEqual([])
    expect(await modeNow(t, sessionID)).toMatchObject({ mode: "default" })
  })

// T8, rows 1, 2 and 12, spec §2a.2: a headless run on an existing session selects the flag's mode for the run and puts the
// session back as it found it. Row 1 (control) and row 2 (the oracle) share one history: a session that finished a
// prompt in default.
test("T8 row 1: orb -p -r X --permission-mode accept-edits edits with no ask, and X reads default after", async () => {
  await using t = await launch()
  const feed = await t.server.feed()
  const sessionID = await finished(t)
  const gate = Promise.withResolvers<void>()
  t.script.steps.push(held(gate.promise, t.write("f.txt")))
  const run = t.start(["-p", "-r", sessionID, "--permission-mode", "accept-edits", "edit f"])
  await run.during(t.script.stepped(2))
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "accept-edits" })
  expect(t.selections(sessionID).map((selection) => selection.body)).toContainEqual(
    expect.objectContaining({ mode: "accept-edits", scope: "run" }),
  )
  gate.resolve()
  const done = await run.finish()
  expect(done.code).toBe(0)
  expect(await t.file("f.txt")).toBe(true)
  expect(asked(feed, sessionID)).toEqual([])
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "default" })
  await feed.close()
})

test("T8 row 2 (oracle): orb -p -r X with no flag asks once, rejects it, and X stays in default", async () => {
  await using t = await launch()
  const feed = await t.server.feed()
  const sessionID = await finished(t)
  t.script.steps.push(t.write("f.txt"))
  await t.run(["-p", "-r", sessionID, "edit f"])
  expect(await t.file("f.txt")).toBe(false)
  expect(asked(feed, sessionID)).toHaveLength(1)
  expect(replied(feed, sessionID)).toEqual(["reject"])
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "default" })
  await feed.close()
})

// The finalizer reads the mode again once the run is over (§2a.2 step 4): a read after the model was let go is the
// finalizer's, since the run reads the mode before its prompt.
test("T8 orb -p -r X --permission-mode plan runs in plan, and X is back in accept-edits after", async () => {
  await using t = await launch()
  const sessionID = await finished(t, "accept-edits")
  const gate = Promise.withResolvers<void>()
  t.script.steps.push(held(gate.promise, TestLLM.text("Planned.", "text-planned")))
  const run = t.start(["-p", "-r", sessionID, "--permission-mode", "plan", "make a plan"])
  await run.during(t.script.stepped(2))
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "plan" })
  const released = Date.now()
  gate.resolve()
  const done = await run.finish()
  expect(done.code).toBe(0)
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "accept-edits" })
  expect(
    t.seen.filter(
      (request) =>
        request.method === "GET" &&
        request.path === `/api/session/${sessionID}/permission-mode` &&
        request.at >= released,
    ).length,
  ).toBeGreaterThan(0)
})

// The finalizer is the only restore when no busy period follows the selection: a stream-json run whose input ends before
// any prompt. The server's undo waits for a busy period that never comes. Mutation: remove the finalizer (X stays in plan).
test("T8 a stream-json run on X that ends its input before any prompt puts X back", async () => {
  await using t = await launch()
  const sessionID = await finished(t, "accept-edits")
  const run = t.start(
    [
      "-p",
      "-r",
      sessionID,
      "--permission-mode",
      "plan",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
    ],
    { stdin: true },
  )
  await run.until((line) => line.type === "init")
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "plan" })
  await run.end()
  const done = await run.finish()
  expect(done.code).toBe(0)
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "accept-edits" })
  expect(t.script.calls).toBe(1)
})

// Row 12, forced: SIGINT while an ask is pending. The run's mode (default, under the posture plugin) asks before the edit,
// and a stream-json run hands the ask to its controller, which leaves it pending; the signal is sent once the ask is
// printed. Bun cannot send SIGINT to a child on Windows, so this row runs on Linux (as stream-input.test.ts's SIGINT row).
test.skipIf(process.platform === "win32")(
  "T8 SIGINT while an ask is pending: X is back in accept-edits after exit",
  async () => {
    await using t = await launch()
    const sessionID = await finished(t, "accept-edits")
    t.script.steps.push(t.write("f.txt"))
    const run = t.start(
      [
        "-p",
        "-r",
        sessionID,
        "--permission-mode",
        "default",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
      ],
      { stdin: true },
    )
    await run.send({ type: "user", text: "edit f" })
    await run.until((line) => line.type === "permission_request")
    expect(await modeNow(t, sessionID)).toMatchObject({ mode: "default" })
    ;(await run.child).kill("SIGINT")
    const done = await run.finish()
    expect(done.code).not.toBe(0)
    expect(await modeNow(t, sessionID)).toMatchObject({ mode: "accept-edits" })
    expect(await t.file("f.txt")).toBe(false)
  },
)

// T14, rows 13 and 14, forced: the CLI is killed while the model holds its step, so no finalizer runs. The selection was
// sent with `scope: "run"`, so the server undoes it when the busy period ends, with no client involved; and when the
// server restarts first, startup recovery undoes it before the prompt another client queued runs. Mutation: send the
// selection without `scope` (X stays in bypass).
test("T14 a killed headless run is undone by the server at the end of the busy period", async () => {
  await using t = await launch()
  const sessionID = await finished(t)
  const gate = Promise.withResolvers<void>()
  t.script.steps.push(held(gate.promise, TestLLM.text("Never seen.", "text-killed")))
  const run = t.start(["-p", "-r", sessionID, "--dangerously-skip-permissions", "work"])
  await run.during(t.script.stepped(2))
  expect(t.selections(sessionID).map((selection) => selection.body)).toContainEqual(
    expect.objectContaining({ mode: "bypass", allow_bypass: true, scope: "run" }),
  )
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "bypass" })
  const child = await run.child
  child.kill("SIGKILL")
  await child.exited
  const after = t.seen.length
  gate.resolve()
  await idle(t.server, sessionID)
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "default", allow_bypass: false })
  expect(t.seen.slice(after)).toEqual([])
})

test("T14 row 14: a killed run, then a restart, is undone at startup recovery before a queued prompt runs", async () => {
  await using t = await launch()
  const sessionID = await finished(t)
  const stuck = Promise.withResolvers<void>()
  t.script.steps.push(held(stuck.promise, TestLLM.text("Never.", "text-never")))
  const run = t.start(["-p", "-r", sessionID, "--dangerously-skip-permissions", "work"])
  await run.during(t.script.stepped(2))
  expect(t.selections(sessionID).map((selection) => selection.body)).toContainEqual(
    expect.objectContaining({ mode: "bypass", scope: "run" }),
  )
  const child = await run.child
  child.kill("SIGKILL")
  await child.exited
  // Another client queues a prompt behind the held step.
  expect(
    (await t.server.request("POST", `/api/session/${sessionID}/prompt`, { text: "queued", delivery: "queue" })).status,
  ).toBe(200)
  const next = await scriptedModel()
  const ready = Promise.withResolvers<ModeServer>()
  const observed: unknown[] = []
  await Effect.runPromise(
    next.serve(() =>
      Stream.fromEffect(
        Effect.promise(async () => {
          observed.push((await modeOf(await ready.promise, sessionID)).body.data?.mode)
        }),
      ).pipe(Stream.flatMap(() => Stream.fromIterable(TestLLM.text("Done.", "text-after")))),
    ),
  )
  await t.restart(next)
  ready.resolve(t.server)
  await Effect.runPromise(next.wait(1))
  await idle(t.server, sessionID)
  const state = await modeNow(t, sessionID)
  expect(state).toMatchObject({ mode: "default", allow_bypass: false })
  expect(state?.notice).toBeUndefined()
  expect(observed.length).toBeGreaterThan(0)
  expect(observed.every((mode) => mode === "default")).toBe(true)
  stuck.resolve()
})

// T9, row 15, forced: another client selects dont-ask while the model holds the run's step. That selection wins: the run's
// restore names the mode it set as `expected`, gets 409, leaves the change and says so in one line; the server's undo
// was disarmed by the other selection. Mutation: drop `expected` (X ends in default).
test("T9 a restore never overwrites another client's change", async () => {
  await using t = await launch()
  const sessionID = await finished(t)
  const gate = Promise.withResolvers<void>()
  t.script.steps.push(held(gate.promise, TestLLM.text("Done here.", "text-held")))
  const run = t.start(["-p", "-r", sessionID, "--permission-mode", "accept-edits", "work"])
  await run.during(t.script.stepped(2))
  expect((await selectMode(t.server, sessionID, { mode: "dont-ask" })).status).toBe(200)
  gate.resolve()
  const done = await run.finish()
  expect(done.code).toBe(0)
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "dont-ask" })
  const restores = t.selections(sessionID).filter((selection) => selection.body?.expected !== undefined)
  expect(restores.map((selection) => [selection.body?.expected, selection.status])).toEqual([["accept-edits", 409]])
  expect(linesOf(done.stderr, /permission mode/i)).toHaveLength(1)
})

// T16, row 16, forced: a stream-json run admits two prompts in two busy periods. The server undoes the run's selection at
// the end of the first; the test waits for that undo before it sends the second line, and the run selects the mode again
// before admitting it, so the second prompt's edit runs with no ask. After its input ends, X is back. Mutation: send the
// selection once (the second prompt asks).
test("T16 a stream-json run keeps its mode across busy periods and restores it after EOF", async () => {
  await using t = await launch()
  const sessionID = await finished(t)
  const feed = await t.server.feed()
  const run = t.start(
    [
      "-p",
      "-r",
      sessionID,
      "--permission-mode",
      "accept-edits",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
    ],
    { stdin: true },
  )
  t.script.steps.push(TestLLM.text("First.", "text-first"))
  await run.send({ type: "user", text: "first" })
  await run.until((line) => line.type === "result")
  await feed.until(
    (events) =>
      events.some(
        (event) =>
          event.type === "session.permission.mode.selected" &&
          event.data.sessionID === sessionID &&
          event.data.source === "revert",
      ),
    "the server's undo at the end of the first busy period",
  )
  t.script.steps.push(t.write("f2.txt"))
  await run.send({ type: "user", text: "second" })
  // An ask in the wrong mode would wait for this controller's answer, so either line ends the wait.
  await run.until(
    (line) =>
      line.type === "permission_request" ||
      (line.type === "result" && run.lines.filter((each) => each.type === "result").length >= 2),
  )
  expect(run.lines.filter((line) => line.type === "permission_request")).toEqual([])
  expect(await t.file("f2.txt")).toBe(true)
  expect(t.selections(sessionID).filter((selection) => selection.body?.scope === "run").length).toBeGreaterThanOrEqual(
    2,
  )
  await run.end()
  const done = await run.finish()
  expect(done.code).toBe(0)
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "default" })
  await feed.close()
})

// T17, row 17: a configured `permission_mode: bypass` that cannot start (managed settings turn bypass off) starts the
// session in default with `ModeState.notice`, and the run prints that notice once. The reference starts a configured
// bypass when it is allowed, so the row uses the policy refusal to reach the notice. Mutation: never print the notice.
test("T17 a configured mode that cannot start is named once", async () => {
  await using t = await launch({ user: { permission_mode: "bypass" }, managed: { disable_bypass_permissions: true } })
  const feed = await t.server.feed()
  t.script.steps.push(t.write("marker.txt"))
  const done = await t.run(["-p", "write the marker"])
  const sessionID = t.created()
  const state = await modeNow(t, sessionID)
  expect(state).toMatchObject({ mode: "default" })
  expect(state?.notice).toContain("so the session started in default")
  expect(linesOf(done.stderr, /so the session started in default/)).toHaveLength(1)
  expect(await t.file("marker.txt")).toBe(false)
  expect(replied(feed, sessionID)).toEqual(["reject"])
  await feed.close()
})

// T13, row 21: the stream-json init line carries the mode in force once the flag was applied, read from the server, and
// every selection of the run's root session during the run is one `permission_mode` line.
test("T13 the init line carries the applied mode, and a mid-run change prints one permission_mode line", async () => {
  await using t = await launch()
  const gate = Promise.withResolvers<void>()
  t.script.steps.push(held(gate.promise, TestLLM.text("Done here.", "text-held")))
  const run = t.start(["-p", "--permission-mode", "accept-edits", "--output-format", "stream-json", "work"])
  const init = await run.until((line) => line.type === "init")
  expect(init.permission_mode).toBe("accept-edits")
  await run.during(t.script.stepped(1))
  const sessionID = t.created()
  expect((await selectMode(t.server, sessionID, { mode: "dont-ask" })).status).toBe(200)
  await run.until((line) => line.type === "permission_mode")
  gate.resolve()
  const done = await run.finish()
  expect(done.code).toBe(0)
  expect(run.lines.filter((line) => line.type === "permission_mode")).toEqual([
    expect.objectContaining({ type: "permission_mode", mode: "dont-ask", timestamp: expect.any(Number) }),
  ])
})

// T10, row 18: `orb mini --permission-mode accept-edits` creates its session in that mode, and its first prompt runs in
// it. The real `orb mini` parse and handler run in a pseudo-terminal until the model is asked for that prompt; the Mini
// runtime harness alone skips the flag parse. Control: without the flag the session is in default.
for (const flags of [["--permission-mode", "accept-edits"], []])
  test(`T10 orb mini ${flags.length ? flags.join(" ") : "(control, no flag)"} runs its session in ${flags.length ? "accept-edits" : "default"}`, async () => {
    await using t = await launch()
    const gate = Promise.withResolvers<void>()
    t.script.steps.push(held(gate.promise, TestLLM.text("ok", "text-mini")))
    const release = await takeStartSlot()
    const screen: string[] = []
    const child = Bun.spawn(
      [process.execPath, "run", "src/index.ts", "mini", ...flags, "--prompt", "say ok", "--server", t.url],
      {
        cwd: path.join(import.meta.dir, ".."),
        env: isolatedEnv(t.root, {
          USERPROFILE: t.root,
          ORBIT_DEV_DIRECTORY: t.repo,
          ORBIT_CONFIG: undefined,
          ORBIT_CONFIG_CONTENT: undefined,
        }),
        terminal: { cols: 120, rows: 40, data: (_terminal, data) => void screen.push(Buffer.from(data).toString()) },
      },
    )
    const state = await Promise.race([
      t.script.stepped(1).then(() => modeNow(t, t.created())),
      child.exited.then(() => undefined),
      Bun.sleep(CLI_STALL_LIMIT - 10_000).then(() => undefined),
    ]).finally(async () => {
      release()
      gate.resolve()
      child.kill("SIGKILL")
      await child.exited
      child.terminal?.close()
    })
    if (state === undefined) throw new Error(`orb mini asked no model. Screen:\n${screen.join("").slice(-4000)}`)
    expect(state).toMatchObject({ mode: flags.length ? "accept-edits" : "default" })
  })

// Rows the build adds beside the spec's, one for each path of the doors that no row above takes, so that each line that
// decides behaviour has a test that fails when it breaks.

// Resolve a resume target to reach the interactive launch path, then stop before taking over the terminal.
for (const flags of [["--permission-mode", "plan"], ["--allow-dangerously-skip-permissions"]])
  test(`orb ${flags[0]} proceeds to interactive session lookup`, async () => {
    await using t = await launch()
    const id = "ses_0123456789abNotThereAtAll"
    const done = await t.run([...flags, "--resume", id, "--fork"])
    expect(done.code).toBe(1)
    expect(done.stderr).toContain("--fork with --resume needs the ID of an existing session")
    expect(t.seen.some((request) => request.path === `/api/session/${id}`)).toBe(true)
  })

// A selection the server refuses on a session that exists is reported with the server's reason, as a create's is, and
// nothing runs. Mutation: read every failure of the selection as "cannot confirm" (the reason is lost).
test("orb -p -r X --permission-mode auto is refused with the server's reason, and X keeps its mode", async () => {
  await using t = await launch()
  const sessionID = await finished(t)
  const done = await t.run(["-p", "-r", sessionID, "--permission-mode", "auto", "say ok"])
  expect(done.code).toBe(1)
  expect(linesOf(done.stderr, /auto permission mode cannot be used yet/)).toHaveLength(1)
  expect(linesOf(done.stderr, /cannot confirm/i)).toEqual([])
  expect(t.prompts()).toEqual([])
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "default" })
})

// `--allow-dangerously-skip-permissions` alone on a session that exists keeps its mode and makes bypass available for
// the run; the run puts that back too. Mutation: select nothing when no mode is named (no selection is sent).
test("orb -p -r X --allow-dangerously-skip-permissions makes bypass available for the run only", async () => {
  await using t = await launch()
  const sessionID = await finished(t)
  const done = await t.run(["-p", "-r", sessionID, "--allow-dangerously-skip-permissions", "say ok"])
  expect(done.code).toBe(0)
  expect(t.selections(sessionID).map((selection) => selection.body)).toContainEqual(
    expect.objectContaining({ mode: "default", allow_bypass: true, scope: "run" }),
  )
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "default", allow_bypass: false })
})

// Coordinator decision of 9 Dec: `--permission-mode bypass` makes bypass available as the bypass flags do, as the
// reference makes it available whenever the mode flag is bypass, so a launch on a session that exists runs in bypass
// through each door that resumes one: its edit needs no ask, and X is put back after. The control: once the run is over
// X has bypass no longer, so a selection of bypass without the flag stays refused. Mutation: make bypass available only
// for the skip flags and the allow flag (each selection is refused with not_allowed, and the launch exits 1).
const resumers = {
  "-p -r": (sessionID: string) => ["-p", "-r", sessionID, "--permission-mode", "bypass", "write the marker"],
  "run --session": (sessionID: string) => [
    "run",
    "--session",
    sessionID,
    "--permission-mode",
    "bypass",
    "write the marker",
  ],
  "loop --session": (sessionID: string) => [
    "loop",
    "10s",
    "write the marker",
    "--session",
    sessionID,
    "--times",
    "1",
    "--permission-mode",
    "bypass",
  ],
}
for (const [door, argv] of Object.entries(resumers))
  test(`orb ${door} X --permission-mode bypass runs in bypass, and X is put back after`, async () => {
    await using t = await launch()
    const feed = await t.server.feed()
    const sessionID = await finished(t)
    t.script.steps.push(t.write("marker.txt"))
    const done = await t.run(argv(sessionID))
    expect({ code: done.code, stderr: done.code === 0 ? "" : done.stderr }).toMatchObject({ code: 0 })
    expect(t.selections(sessionID).map((selection) => [selection.body, selection.status])).toContainEqual([
      { mode: "bypass", allow_bypass: true, scope: "run" },
      200,
    ])
    expect(await t.file("marker.txt")).toBe(true)
    expect(asked(feed, sessionID)).toEqual([])
    expect(t.replies()).toEqual([])
    expect(await modeNow(t, sessionID)).toMatchObject({ mode: "default", allow_bypass: false })
    expect((await selectMode(t.server, sessionID, { mode: "bypass" })).status).toBe(403)
    await feed.close()
  })

// With managed settings that turn bypass off, the bypass candidate is refused with 403 and the launch falls through with
// one notice: X keeps its mode for the run, and the edit is asked about and rejected. The notice names no flag the launch
// did not give. Mutation: throw the managed refusal (exit 1); name the skip flags in the notice.
test("orb -p -r X --permission-mode bypass under a policy that turns bypass off keeps asking, with one notice", async () => {
  await using t = await launch({ managed: { disable_bypass_permissions: true } })
  const feed = await t.server.feed()
  const sessionID = await finished(t)
  t.script.steps.push(t.write("marker.txt"))
  const done = await t.run(["-p", "-r", sessionID, "--permission-mode", "bypass", "write the marker"])
  expect({ code: done.code, stderr: done.code === 0 ? "" : done.stderr }).toMatchObject({ code: 0 })
  expect(t.selections(sessionID).map((selection) => [selection.body, selection.status])).toEqual([
    [{ mode: "bypass", allow_bypass: true, scope: "run" }, 403],
    [{ mode: "default", allow_bypass: true, scope: "run" }, 200],
  ])
  expect(linesOf(done.stderr, /policy/i)).toEqual([expect.stringContaining("keeps asking")])
  expect(done.stderr).not.toMatch(/--auto|--yolo|--dangerously-skip-permissions/)
  expect(await t.file("marker.txt")).toBe(false)
  expect(replied(feed, sessionID)).toEqual(["reject"])
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "default", allow_bypass: false })
  await feed.close()
})

// A fork is a new session: it gets the flag's mode for good, and the session it came from keeps its own. Mutation: give
// the fork's selection `scope: "run"` (the server undoes it when the run's work ends).
test("orb -p -r X --fork --permission-mode accept-edits leaves the fork in accept-edits and X in default", async () => {
  await using t = await launch()
  const sessionID = await finished(t)
  const done = await t.run(["-p", "-r", sessionID, "--fork", "--permission-mode", "accept-edits", "say ok"])
  expect(done.code).toBe(0)
  const forks = t.seen.filter((request) => request.method === "POST" && request.path.endsWith(`/${sessionID}/fork`))
  expect(forks).toHaveLength(1)
  const fork = String(forks[0]!.answer?.data?.id)
  expect(t.selections(fork).map((selection) => selection.body)).toEqual([{ mode: "accept-edits" }])
  expect(await modeNow(t, fork)).toMatchObject({ mode: "accept-edits" })
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "default" })
})

// A restore the server fails is said in one line, and the run still ends as it would have. The input ends before any
// prompt, so no busy period follows and only the run's restore could put X back. Mutation: drop the line.
test("a restore that fails says so in one line", async () => {
  await using t = await launch()
  const sessionID = await finished(t, "accept-edits")
  t.stub((request) =>
    request.path === `/api/session/${sessionID}/permission-mode` && request.body?.expected !== undefined
      ? Response.json({ message: "down" }, { status: 503 })
      : undefined,
  )
  const run = t.start(
    [
      "-p",
      "-r",
      sessionID,
      "--permission-mode",
      "plan",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
    ],
    { stdin: true },
  )
  await run.until((line) => line.type === "init")
  await run.end()
  const done = await run.finish()
  expect(done.code).toBe(0)
  expect(linesOf(done.stderr, /Could not put back the permission mode/)).toHaveLength(1)
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "plan" })
})

// SIGTERM interrupts the command, which ends the process without the run's own end, so the command puts X back before it
// ends. The input is still open and no busy period follows, so only the run's restore can do it. Bun cannot send a
// signal to a child on Windows, so this row runs on Linux. Mutation: drop the wait in the handler (X stays in plan).
test.skipIf(process.platform === "win32")("SIGTERM puts X back before the run exits", async () => {
  await using t = await launch()
  const sessionID = await finished(t, "accept-edits")
  const run = t.start(
    [
      "-p",
      "-r",
      sessionID,
      "--permission-mode",
      "plan",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
    ],
    { stdin: true },
  )
  await run.until((line) => line.type === "init")
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "plan" })
  ;(await run.child).kill("SIGTERM")
  const done = await run.finish()
  expect(done.code).not.toBe(0)
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "accept-edits" })
})

// A stream-json input run prints a selection made during the run as a `permission_mode` line, as a run with one prompt
// does (T13). Mutation: drop the line in the stream driver.
test("a stream-json input run prints a permission_mode line for a selection during the run", async () => {
  await using t = await launch()
  const gate = Promise.withResolvers<void>()
  t.script.steps.push(held(gate.promise, TestLLM.text("Done here.", "text-held")))
  const run = t.start(
    ["-p", "--permission-mode", "accept-edits", "--input-format", "stream-json", "--output-format", "stream-json"],
    { stdin: true },
  )
  const init = await run.until((line) => line.type === "init")
  expect(init.permission_mode).toBe("accept-edits")
  await run.send({ type: "user", text: "work" })
  await run.during(t.script.stepped(1))
  expect((await selectMode(t.server, t.created(), { mode: "dont-ask" })).status).toBe(200)
  const line = await run.until((each) => each.type === "permission_mode")
  expect(line).toMatchObject({ mode: "dont-ask", timestamp: expect.any(Number) })
  gate.resolve()
  await run.until((each) => each.type === "result")
  await run.end()
  expect((await run.finish()).code).toBe(0)
})

// The notice of a configured mode that could not start belongs to the run that made the session: a later run on it says
// nothing. Mutation: print the notice for a session that exists too.
test("T17 row: a run on the session afterwards does not print the notice again", async () => {
  await using t = await launch({ user: { permission_mode: "bypass" }, managed: { disable_bypass_permissions: true } })
  const first = await t.run(["-p", "say ok"])
  expect(linesOf(first.stderr, /so the session started in default/)).toHaveLength(1)
  const sessionID = t.created()
  expect((await modeNow(t, sessionID))?.notice).toContain("so the session started in default")
  const again = await t.run(["-p", "-r", sessionID, "say ok"])
  expect(again.code).toBe(0)
  expect(linesOf(again.stderr, /so the session started in default/)).toEqual([])
})

// `orb loop` prints the launch's notices once, with its first run; the later runs select the mode again and say nothing.
// Mutation: print them with every run (two notices).
test("orb loop --auto prints its notice once over two runs", async () => {
  await using t = await launch()
  const done = await t.run(["loop", "10s", "say ok", "--times", "2", "--auto"])
  expect(done.code).toBe(0)
  expect(t.prompts()).toHaveLength(2)
  expect(linesOf(done.stderr, AUTO_NOTICE)).toHaveLength(1)
})

// T10 row: Mini opening a session that exists selects the flag's mode on it, and keeps it (an interactive launch does not
// put the mode back). `--permission-mode bypass` makes bypass available as it selects it (coordinator decision of 9 Dec).
// Mutations: drop the selection for an opened session (X stays in default); make bypass available only for the skip
// flags (the bypass selection is refused and Mini ends before the model is asked).
for (const [mode, selection] of [
  ["accept-edits", { mode: "accept-edits" }],
  ["bypass", { mode: "bypass", allow_bypass: true }],
] as const)
  test(`T10 row: orb mini -s X --permission-mode ${mode} selects the mode on the session it opens`, async () => {
    await using t = await launch()
    const sessionID = await finished(t)
    const gate = Promise.withResolvers<void>()
    t.script.steps.push(held(gate.promise, TestLLM.text("ok", "text-mini")))
    const release = await takeStartSlot()
    const screen: string[] = []
    const child = Bun.spawn(
      [
        process.execPath,
        "run",
        "src/index.ts",
        "mini",
        "-s",
        sessionID,
        "--permission-mode",
        mode,
        "--prompt",
        "say ok",
        "--server",
        t.url,
      ],
      {
        cwd: path.join(import.meta.dir, ".."),
        env: isolatedEnv(t.root, {
          USERPROFILE: t.root,
          ORBIT_DEV_DIRECTORY: t.repo,
          ORBIT_CONFIG: undefined,
          ORBIT_CONFIG_CONTENT: undefined,
          // The person accepted the bypass warning in `orb` before (dialog-bypass.test.tsx pins Mini's refusal without).
          ORBIT_CLI_CONFIG_CONTENT: JSON.stringify({ session: { bypass_accepted: true } }),
        }),
        terminal: { cols: 120, rows: 40, data: (_terminal, data) => void screen.push(Buffer.from(data).toString()) },
      },
    )
    const state = await Promise.race([
      t.script.stepped(2).then(() => modeNow(t, sessionID)),
      child.exited.then(() => undefined),
      Bun.sleep(CLI_STALL_LIMIT - 10_000).then(() => undefined),
    ]).finally(async () => {
      release()
      gate.resolve()
      child.kill("SIGKILL")
      await child.exited
      child.terminal?.close()
    })
    if (state === undefined) throw new Error(`orb mini asked no model. Screen:\n${screen.join("").slice(-4000)}`)
    expect(state).toMatchObject({ mode })
    expect(t.creates()).toEqual([])
    expect(t.selections(sessionID).map((selection) => selection.body)).toEqual([selection])
  })

// T10 refusals, spec §2.2 ("the same refusal handling" as `orb -p`): whatever stops a Mini launch because of its mode flags
// is one line on the terminal and exit 1, before any prompt. The real `orb mini` runs in a pseudo-terminal, as a person
// starts it, and the screen is read as a terminal gets it. One row for each way a launch is stopped: a create or a
// selection the server refuses, with a reason carrying a title sequence, a screen clear and a line break; the root guard
// after a create and before a selection; a server without the mode route. Asserts exit 1, exactly one line once the
// terminal's own sequences are taken out, the reason written out with no raw title sequence, no model call, no prompt,
// and X untouched. Mutations: let the frontend open the first session (no `settle`: the frontend retries the refusal and
// the process prints it raw with stacks); drop the wrap of `settle`'s failure (a stack); drop `plain` in Mini's `fail`
// (the title sequence reaches the terminal).
const PTY_HOSTILE = "MARK\x1b]0;PWNED\x07\x1b[2J\nEND"
const PTY_WRITTEN = "MARK\\x1b]0;PWNED\\x07\\x1b[2J\\nEND"
const ptyRoot: ModeHost = { platform: "linux", uid: 0, env: {} }
const restated = (answer: { status: number; body: unknown }) =>
  Response.json({ ...(answer.body as Record<string, unknown>), message: PTY_HOSTILE }, { status: answer.status })
// The lines on the screen, without the terminal's own sequences (cursor, colour, title), which a pseudo-terminal adds
// around what the process wrote, and without the warning that this client from source is not the server's version.
const screenText = (screen: string) =>
  screen
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^Warning: Server at \S+ has version /.test(line))
for (const row of [
  {
    name: "a create refused as unsupported",
    existing: false,
    flags: ["--permission-mode", "auto"],
    stub: async (t: Launched) => {
      const real = await t.server.request("POST", "/api/session", {
        location: { directory: t.repo },
        permission_mode: "auto",
      })
      expect(real.status).toBe(400)
      t.stub((request) => (request.method === "POST" && request.path === "/api/session" ? restated(real) : undefined))
    },
    line: PTY_WRITTEN,
  },
  {
    name: "the root guard after a create",
    host: ptyRoot,
    existing: false,
    flags: ["--allow-dangerously-skip-permissions"],
    line: "ORBIT_SANDBOXED=1",
  },
  {
    name: "a selection refused as unsupported",
    existing: true,
    flags: ["--permission-mode", "auto"],
    stub: async (t: Launched, sessionID: string) => {
      const real = await t.server.request("POST", `/api/session/${sessionID}/permission-mode`, { mode: "auto" })
      expect(real.status).toBe(400)
      t.stub((request) =>
        request.method === "POST" && request.path === `/api/session/${sessionID}/permission-mode`
          ? restated(real)
          : undefined,
      )
    },
    line: PTY_WRITTEN,
  },
  {
    name: "the root guard before a selection",
    host: ptyRoot,
    existing: true,
    flags: ["--dangerously-skip-permissions"],
    line: "ORBIT_SANDBOXED=1",
  },
  {
    name: "a server without the mode route",
    existing: true,
    flags: ["--permission-mode", "plan"],
    stub: async (t: Launched, sessionID: string) =>
      t.stub((request) =>
        request.path === `/api/session/${sessionID}/permission-mode`
          ? new Response(PTY_HOSTILE, { status: 404 })
          : undefined,
      ),
    line: "Cannot confirm the permission mode this launch asks for",
  },
] as const)
  test(`T10 refusals: orb mini stops on ${row.name} with one plain line`, async () => {
    await using t = await launch({ host: "host" in row ? row.host : undefined })
    const sessionID = row.existing ? await finished(t) : undefined
    if ("stub" in row && row.stub) await row.stub(t, sessionID ?? "")
    const calls = t.script.calls
    const release = await takeStartSlot()
    const screen: string[] = []
    const child = Bun.spawn(
      [
        process.execPath,
        "run",
        "src/index.ts",
        "mini",
        ...(sessionID ? ["-s", sessionID] : []),
        ...row.flags,
        "--prompt",
        "say ok",
        "--server",
        t.url,
      ],
      {
        cwd: path.join(import.meta.dir, ".."),
        env: isolatedEnv(t.root, {
          USERPROFILE: t.root,
          ORBIT_DEV_DIRECTORY: t.repo,
          ORBIT_CONFIG: undefined,
          ORBIT_CONFIG_CONTENT: undefined,
          // The person accepted the bypass warning in `orb` before, so the root guard is what stops these launches.
          ORBIT_CLI_CONFIG_CONTENT: JSON.stringify({ session: { bypass_accepted: true } }),
        }),
        terminal: { cols: 400, rows: 40, data: (_terminal, data) => void screen.push(Buffer.from(data).toString()) },
      },
    )
    const code = await Promise.race([child.exited, Bun.sleep(CLI_STALL_LIMIT - 10_000).then(() => "late" as const)]).finally(release)
    if (code === "late") child.kill("SIGKILL")
    await child.exited
    // The terminal can pass on what the process wrote after the process ended.
    for (const _ of Array.from({ length: 50 })) {
      if (screenText(screen.join("")).some((line) => line.includes(row.line))) break
      await Bun.sleep(100)
    }
    child.terminal?.close()
    const raw = screen.join("")
    expect({
      code,
      lines: screenText(raw),
      raw: raw.includes("\x1b]0;PWNED"),
      calls: t.script.calls - calls,
      prompts: t.prompts().length,
      mode: sessionID ? (await modeNow(t, sessionID))?.mode : undefined,
    }).toEqual({
      code: 1,
      lines: [expect.stringContaining(row.line)],
      raw: false,
      calls: 0,
      prompts: 0,
      mode: sessionID ? "default" : undefined,
    })
  })

// The V1 bridge's `dangerouslySkipPermissions` asks the server for bypass as the flag does. Mutation: pass false for it
// (the session is created in default).
test("the V1 bridge's dangerouslySkipPermissions creates its session in bypass", async () => {
  await using t = await launch()
  const { runV1Bridge } = await import("../src/run/v1")
  const exitCode = process.exitCode
  await runV1Bridge({
    message: ["say ok"],
    format: "json",
    file: [],
    server: t.url,
    directory: t.repo,
    dangerouslySkipPermissions: true,
  })
  process.exitCode = exitCode
  expect(t.creates()).toEqual([expect.objectContaining({ mode: "bypass", allowBypass: true, status: 200 })])
})

// When the server has undone the run's selection by the time the run ends, the restore reads the mode, finds the session
// as it was, and sends nothing. Mutation: always send the restore (it is refused with 409 and the run says so).
test("a run whose selection the server undid first sends no restore", async () => {
  await using t = await launch()
  const sessionID = await finished(t)
  const done = await t.run(["-p", "-r", sessionID, "--permission-mode", "accept-edits", "say ok"])
  expect(done.code).toBe(0)
  expect(t.selections(sessionID).filter((selection) => selection.body?.expected !== undefined)).toEqual([])
  expect(linesOf(done.stderr, /permission mode/i)).toEqual([])
  expect(await modeNow(t, sessionID)).toMatchObject({ mode: "default" })
})

// A launch that asked for a mode stops when the server cannot say which mode is in force, even where it could select one:
// a session that exists is read before anything is selected, and a new one after it was created. Mutation: go on when
// the read fails (the selection is sent, or the prompt runs).
test("a server that cannot read the mode stops a resumed launch before it selects", async () => {
  await using t = await launch()
  const sessionID = await finished(t)
  t.stub((request) =>
    request.method === "GET" && request.path.endsWith("/permission-mode")
      ? new Response("Not Found", { status: 404 })
      : undefined,
  )
  const done = await t.run(["-p", "-r", sessionID, "--permission-mode", "accept-edits", "say ok"])
  expect(done.code).toBe(1)
  expect(linesOf(done.stderr, /cannot confirm/i)).toHaveLength(1)
  expect(t.selections(sessionID).filter((selection) => selection.method === "POST")).toEqual([])
  expect(t.prompts()).toEqual([])
})

test("a server that cannot read the mode stops a new launch before its prompt", async () => {
  await using t = await launch()
  t.stub((request) =>
    request.method === "GET" && request.path.endsWith("/permission-mode")
      ? new Response("Not Found", { status: 404 })
      : undefined,
  )
  const done = await t.run(["-p", "--permission-mode", "accept-edits", "say ok"])
  expect(done.code).toBe(1)
  expect(linesOf(done.stderr, /cannot confirm/i)).toHaveLength(1)
  expect(t.creates()).toEqual([expect.objectContaining({ mode: "accept-edits", status: 200 })])
  expect(t.prompts()).toEqual([])
})

// FU-M3-332: `orb loop --auto` follows the session's mode, so once managed settings turn bypass off the loop stops
// approving. Run 1 runs in bypass and its edit needs no ask; policy then turns bypass off on the running server, which
// moves the session to default; run 2 asks for bypass again, is refused with the notice, and its edit is asked about and
// rejected. Mutation: answer asks with "once" again in noninteractive.ts (the second file is written).
test("orb loop --auto stops approving when bypass is turned off (FU-M3-332)", async () => {
  await using t = await launch()
  const feed = await t.server.feed()
  t.script.steps.push(t.write("first.txt"))
  const run = t.start(["loop", "10s", "write the files", "--times", "2", "--auto"])
  await run.during(t.script.stepped(2))
  // The model has answered run 1's last step by now, so the next step it is asked for is run 2's.
  t.script.steps.push(t.write("second.txt"))
  const sessionID = t.created()
  expect(await t.file("first.txt")).toBe(true)
  await Effect.runPromise(
    t.server.policy().set("file", { statements: [], restrictions: { disable_bypass_permissions: true } }),
  )
  await Effect.runPromise(
    t.server
      .bus()
      .publish(Event.Updated, {}, { location: Location.Ref.make({ directory: AbsolutePath.make(t.repo) }) }),
  )
  await run.during(
    feed.until(() => feed.modes(sessionID).some((event) => event.data.source === "policy"), "the policy move"),
  )
  const done = await run.finish()
  expect(done.code).toBe(0)
  expect(t.prompts()).toHaveLength(2)
  expect(await t.file("second.txt")).toBe(false)
  expect(replied(feed, sessionID)).toEqual(["reject"])
  expect(linesOf(done.stderr, /policy/i)).toHaveLength(1)
  await feed.close()
})

// The rows below call the launch helpers every headless door shares in this process, so their lines are recorded; the
// rows above drive the same behaviour through the real `orb`. The server is the real one behind a port-0 address, with
// the root guard's process as a test value.

const flags = (input: Partial<Parameters<typeof requested>[0]> = {}) =>
  requested({
    permissionMode: Option.none(),
    dangerouslySkipPermissions: false,
    yolo: false,
    auto: false,
    allowDangerouslySkipPermissions: false,
    ...input,
  })

// A launch makes bypass available whenever it asks for bypass, as the reference does: a skip flag, the allow flag, or the
// mode flag set to bypass. No other mode flag makes it available. Mutation: drop the mode flag's term (its row is false).
test("requested: bypass is available for each flag that asks for it, and for no other mode", () => {
  const rows = [
    { flags: {}, allowBypass: false, candidates: [] },
    { flags: { permissionMode: Option.some("bypass" as const) }, allowBypass: true, candidates: ["bypass"] },
    {
      flags: { permissionMode: Option.some("accept-edits" as const) },
      allowBypass: false,
      candidates: ["accept-edits"],
    },
    { flags: { permissionMode: Option.some("plan" as const) }, allowBypass: false, candidates: ["plan"] },
    { flags: { dangerouslySkipPermissions: true }, allowBypass: true, candidates: ["bypass"] },
    { flags: { yolo: true }, allowBypass: true, candidates: ["bypass"] },
    { flags: { auto: true }, allowBypass: true, candidates: ["bypass"] },
    { flags: { allowDangerouslySkipPermissions: true }, allowBypass: true, candidates: [] },
    {
      flags: { yolo: true, permissionMode: Option.some("bypass" as const) },
      allowBypass: true,
      candidates: ["bypass"],
    },
  ]
  for (const row of rows)
    expect({ flags: row.flags, ...flags(row.flags) }).toMatchObject({
      flags: row.flags,
      allowBypass: row.allowBypass,
      candidates: row.candidates,
    })
})

// The notice is the same whichever flag asked for bypass, so it names none of them. Mutation: name the skip flags again.
test("managedNotice names no flag, and says what the run does instead", () => {
  for (const next of [undefined, "plan" as const]) {
    const text = managedNotice(next)
    expect(text).not.toMatch(/--auto|--yolo|--dangerously-skip-permissions|--permission-mode/)
    expect(text).toContain(next === undefined ? "keeps asking" : "starts in the plan permission mode")
  }
})

/** A real server whose root guard reads `host`, behind a port-0 address that records the POSTs, and a client of it. */
async function hostServer(host: ModeHost) {
  const tmp = await tmpdir("orbit-permission-launch-")
  await modeFiles(tmp.path)
  const server = await startModeServer(tmp.path, { host })
  const posts: string[] = []
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (request.method === "POST") posts.push(new URL(request.url).pathname)
      return server.fetch(request)
    },
  })
  return {
    server,
    posts,
    client: Orbit.make({ baseUrl: `http://127.0.0.1:${proxy.port}` }),
    async [Symbol.asyncDispose]() {
      proxy.stop(true)
      await server.close()
      await tmp[Symbol.asyncDispose]()
    },
  }
}

// The root guard reads the state the server answers: as root outside a sandbox, bypass is refused for the environment, and
// a launch that makes bypass available stops with the server's reason. A launch that does not ask for bypass, and a
// sandboxed server, go on. Mutations: refuse for any reason bypass is unavailable (the sandboxed session, which was not
// given bypass, throws); ignore whether the launch asked for bypass (the accept-edits launch throws).
test("refuseAsRoot stops a launch that makes bypass available on a root server, and only that one", async () => {
  const host: ModeHost = { platform: "linux", uid: 0, env: {} }
  await using setup = await hostServer(host)
  const sessionID = await createSession(setup.server)
  const allow = flags({ allowDangerouslySkipPermissions: true })
  const asRoot = (await modeOf(setup.server, sessionID)).body.data as Parameters<typeof refuseAsRoot>[1]
  const refused = await Promise.resolve()
    .then(() => refuseAsRoot(allow, asRoot))
    .then(
      () => undefined,
      (error: unknown) => error,
    )
  expect(refused).toMatchObject({ _tag: "PermissionModeUnavailableError", mode: "bypass", reason: "environment" })
  expect(String((refused as Error).message)).toContain("ORBIT_SANDBOXED=1")
  expect(() => refuseAsRoot(flags({ permissionMode: Option.some("accept-edits") }), asRoot)).not.toThrow()

  host.env.ORBIT_SANDBOXED = "1"
  const sandboxed = (await modeOf(setup.server, sessionID)).body.data as Parameters<typeof refuseAsRoot>[1]
  expect(sandboxed.unavailable).toContainEqual(expect.objectContaining({ mode: "bypass", reason: "not_allowed" }))
  expect(() => refuseAsRoot(allow, sandboxed)).not.toThrow()
})

// On a session that exists, the guard comes before any selection: nothing is posted to the mode route, and the refusal
// reaches the door as the server's own refusal. Mutation: drop the guard in selectLaunchMode (the selection is sent and
// accepted without bypass, and nothing is thrown).
test("selectLaunchMode stops before it selects when a root server refuses bypass", async () => {
  await using setup = await hostServer({ platform: "linux", uid: 0, env: {} })
  const sessionID = await createSession(setup.server)
  const select = (body: { readonly mode: "default" | "accept-edits" | "plan" | "bypass" | "dont-ask" | "auto" }) =>
    setup.client.session.permissionMode.set({ sessionID, ...body, scope: "run" })
  const outcome = await selectLaunchMode({
    requested: flags({ allowDangerouslySkipPermissions: true }),
    current: () => setup.client.session.permissionMode.get({ sessionID }),
    select,
    notice: () => {},
  }).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(outcome).toMatchObject({ _tag: "PermissionModeUnavailableError", reason: "environment" })
  expect(setup.posts).toEqual([])

  // Control: a launch that does not make bypass available is not guarded, so it never reads the state for the guard and
  // a read that would fail cannot stop it. Mutation: guard every launch (the failing read stops this one).
  const reads: string[] = []
  const chosen = await selectLaunchMode({
    requested: flags({ permissionMode: Option.some("accept-edits") }),
    current: () => (reads.push(sessionID), Promise.reject(new Error("no mode route"))),
    select,
    notice: () => {},
  })
  expect({ chosen, reads }).toEqual({ chosen: "accept-edits", reads: [] })
  expect(setup.posts).toEqual([`/api/session/${sessionID}/permission-mode`])
})

// The restore after a run, from the selections the run sent. It waits for every answer within its limit, and puts the
// session back unless every selection was refused: only an error the server declared selected nothing, so a cut-off
// answer, which the server may have applied, is put back. It names the last selection that may have been applied. A
// server that stops answering, before or after the answers, costs one line once the limit passes, and the command can
// end. The rows that wait for the limit get 400 ms and must have waited 350 ms; the others get 10 s, so that load cannot
// abort their requests. Each row has its own deadline, so a restore that never ends fails the row rather than hanging it.
// Mutations: read every failure as refused (the cut-off row sends nothing); name the first selection (the row with two
// selections that may have been applied names bypass); wait without the limit (the deadline fires); drop the line when
// the wait passes the limit.
test("restoreMode waits for every selection within its limit and puts back any that may have been applied", async () => {
  const before = { mode: "default" as const, root: "ses_wait", allow_bypass: false, available: [], unavailable: [] }
  const refused = () =>
    Promise.reject(Object.assign(new Error("refused"), { _tag: "PermissionModeForbiddenError", reason: "managed" }))
  const rows = [
    { name: "no selection", selections: [], server: "answers", requests: [], line: undefined, waits: false },
    {
      name: "every selection refused",
      selections: [{ mode: "bypass" as const, answer: refused() }],
      server: "answers",
      requests: [],
      line: undefined,
      waits: false,
    },
    {
      name: "an answer cut off after the server applied it",
      selections: [{ mode: "plan" as const, answer: Promise.reject(new Error("socket closed")) }],
      server: "answers",
      requests: ["GET", "POST plan"],
      line: undefined,
      waits: false,
    },
    {
      name: "a managed refusal of bypass, then the next candidate",
      selections: [
        { mode: "bypass" as const, answer: refused() },
        { mode: "plan" as const, answer: Promise.resolve() },
      ],
      server: "answers",
      requests: ["GET", "POST plan"],
      line: undefined,
      waits: false,
    },
    {
      name: "two selections that may have been applied, the last named",
      selections: [
        { mode: "bypass" as const, answer: Promise.reject(new Error("socket closed")) },
        { mode: "plan" as const, answer: Promise.resolve() },
      ],
      server: "answers",
      requests: ["GET", "POST plan"],
      line: undefined,
      waits: false,
    },
    {
      name: "a re-selection that answers late, within the limit",
      selections: [
        { mode: "plan" as const, answer: Promise.resolve() },
        { mode: "plan" as const, answer: Bun.sleep(150) },
      ],
      server: "answers",
      requests: ["GET", "POST plan"],
      line: undefined,
      waits: false,
    },
    {
      name: "a selection still unanswered at the limit",
      selections: [{ mode: "plan" as const, answer: new Promise<never>(() => {}) }],
      server: "answers",
      requests: [],
      line: "The server did not answer in time",
      waits: true,
    },
    {
      name: "a server that stops answering the restore",
      selections: [{ mode: "plan" as const, answer: Promise.resolve() }],
      server: "hangs",
      requests: ["GET"],
      line: "The server did not answer in time",
      waits: true,
    },
  ]
  rows.forEach((row) => row.selections.forEach((selection) => void selection.answer.catch(() => undefined)))
  const hung = Promise.withResolvers<Response>()
  const requests: string[] = []
  const state = { server: "answers" }
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const text = await request.text()
      const body = text ? JSON.parse(text) : undefined
      requests.push(request.method === "GET" ? "GET" : `POST ${body?.expected}`)
      if (state.server === "hangs") return hung.promise
      return Response.json({ data: { ...before, mode: request.method === "GET" ? "plan" : "default" } })
    },
  })
  const client = Orbit.make({ baseUrl: `http://127.0.0.1:${proxy.port}` })
  const written: string[] = []
  const stderr = spyOn(process.stderr, "write").mockImplementation((chunk) => (written.push(String(chunk)), true))
  const outcomes = await (async () => {
    const results = []
    for (const row of rows) {
      state.server = row.server
      requests.length = 0
      written.length = 0
      const started = Date.now()
      const outcome = await Promise.race([
        restoreMode({
          client,
          sessionID: "ses_wait",
          selections: row.selections.map((selection) => ({ ...selection, before })),
          limit: row.waits ? 400 : 10_000,
        }).then(() => "ended" as const),
        Bun.sleep(20_000).then(() => "late" as const),
      ])
      results.push({
        name: row.name,
        outcome,
        waited: row.waits && Date.now() - started >= 350,
        requests: [...requests],
        lines: written.join("").split(/\r?\n/).filter(Boolean),
      })
    }
    return results
  })().finally(() => {
    stderr.mockRestore()
    hung.resolve(new Response(null, { status: 503 }))
    proxy.stop(true)
  })
  expect(outcomes).toEqual(
    rows.map((row) => ({
      name: row.name,
      outcome: "ended",
      waited: row.waits,
      requests: row.requests,
      lines: row.line ? [expect.stringContaining(row.line)] : [],
    })),
  )
})
