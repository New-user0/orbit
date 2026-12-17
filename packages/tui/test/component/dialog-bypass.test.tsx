// clients-ux-20-p2 T11 (§5.0 rows 23 to 27, §2.8, §2a.4, D7, class 7, class 8 and class 12): the bypass warning at start.
// A start that asks for bypass (a bypass candidate or the allow flag of clients-ux-19, or a first session whose mode
// state is bypass or holds `allow_bypass`) shows the warning once, before the first prompt, unless the person accepted it
// before (cli.json `session.bypass_accepted: true`, the person's own file). "No, exit" is first and focused, as the
// reference's is: it ends the terminal UI with status 1 and nothing the launch asked for is sent. "Yes, I accept" writes
// the key and the launch goes on. The trust question comes first, then the warning, then the `--prompt`. A bad value of
// the key costs only itself and reads as not accepted. Mini cannot ask, so a Mini start that would show the warning ends
// with one line and status 1 unless the key is set. Control: a start that does not ask for bypass shows nothing.
//
// The terminal UI rows start the real app with its `args` and cli.json; the Mini rows run the Mini's entry
// (`runMiniFrontend`) with its terminal parts replaced, as `frontend.trust.test.ts` does.
//
// Mutations: never show the warning (every warning row sends its prompt); show it after the launch's selection (the "No"
// row sees a selection); accept any truthy key (the "yes" rows start without it); skip the write on "Yes" (the next start
// asks again); show the warning before the trust question (the order row sees it first); let Mini start without the key
// (the Mini rows start).
import { afterEach, expect, mock, test } from "bun:test"
import type { TrustStatus } from "@orbit/client"
import { TUI_STALL_LIMIT } from "../../../core/test/fixture/runner-stall"
import type { TuiInput } from "../../src/app"
import { resolve } from "../../src/config"
import { runMiniFrontend } from "../../src/mini/index"
import type { MiniHost } from "../../src/mini/types"
import { createAppFixture } from "../fixture/app"
import { tmpdir } from "../fixture/fixture"
import { modeServer, sessionRoutes, type Mode } from "../fixture/permission-mode"
import { createApi, json } from "../fixture/tui-client"
import { createFooterApiFixture } from "../mini/fixture/footer-api"
import { stubCatalogLists } from "../mini/fixture/catalog"

afterEach(() => {
  mock.restore()
})

const accept = "Yes, I accept"
const decline = "No, exit"
const trustTitle = "Trust this folder?"
const bypassLaunch = { candidates: ["bypass" as const], allowBypass: true, auto: false }

type Launch = {
  args: TuiInput["args"]
  session?: Record<string, unknown>
  mode?: Mode
  bypass?: boolean
  /** The folders are not trusted until a person trusts them. */
  untrusted?: boolean
  /** Holds the first selection the server gets until the row releases it. */
  holdSet?: boolean
  /** Holds the first mode read the server gets until the row releases it. */
  holdGet?: boolean
  /** Holds the write of cli.json until the row releases it. */
  holdWrite?: boolean
  /** Whether the server's settings let a session use bypass, as `config.effective` says; unset says neither. */
  permits?: boolean
}

const effective = (bypass: boolean) => ({
  compatibility: true,
  plugins: {},
  hooks: { disabled: false, managed_only: false },
  permissions: { bypass, ...(bypass ? {} : { bypass_reason: "managed" }), always: true, mode: "default" },
})

async function start(launch: Launch) {
  const state = await tmpdir()
  const server = modeServer({ mode: launch.mode, bypass: launch.bypass })
  const held = launch.holdSet ? server.holdNextSet() : undefined
  const read = launch.holdGet ? server.holdNextGet() : undefined
  // Where the server's settings turn bypass off, a request for it is refused as the server refuses it.
  if (launch.permits === false)
    server.refuseNextSet({ status: 403, tag: "PermissionModeForbiddenError", reason: "managed", message: "marker-managed" })
  const prompts: string[] = []
  const creates: Array<Record<string, unknown>> = []
  const routes = sessionRoutes({ server, prompts, creates })
  const config = {
    animations: false,
    tabs: { mode: "off" },
    session: { sidebar: "hide", ...launch.session },
  }
  const written: Array<Record<string, any>> = []
  const write = launch.holdWrite ? Promise.withResolvers<void>() : undefined
  const trust = { granted: launch.untrusted !== true }
  const setup = await createAppFixture({
    state: state.path,
    width: 120,
    height: 30,
    config: config as never,
    update: async (change) => {
      await write?.promise
      const draft = structuredClone(config) as Record<string, any>
      change(draft)
      written.push(draft)
      return draft as never
    },
    args: launch.args,
    fetch: async (url, request) => {
      if (url.pathname === "/api/location/trust") {
        const folder = url.searchParams.get("location[directory]") ?? ""
        if (request.method === "POST") trust.granted = true
        const status: TrustStatus = trust.granted
          ? { directory: folder, trusted: true, persistent: true, source: "saved", withheld: [] }
          : { directory: folder, trusted: false, persistent: true, withheld: [] }
        return json(status)
      }
      if (launch.permits !== undefined && url.pathname === "/api/config/effective")
        return json(effective(launch.permits))
      // A session the server does not have, as `-s` with a mistyped ID names.
      if (/^\/api\/session\/ses_missing(\/|$)/.test(url.pathname))
        return json(
          { _tag: "SessionNotFoundError", sessionID: "ses_missing", message: "Session not found: ses_missing" },
          { status: 404 },
        )
      return routes(url, request)
    },
  })
  server.attach((event) => setup.events.emit(event))
  await setup.ready
  // Every frame drawn, so a row can say the warning never showed.
  const frames: string[] = []
  const until = async (found: (frame: string) => boolean, what: string, limit = 15_000) => {
    const started = Date.now()
    while (true) {
      await setup.renderOnce()
      const frame = setup.captureCharFrame()
      frames.push(frame)
      if (found(frame)) return frame
      if (Date.now() - started > limit) throw new Error(`timed out waiting for ${what}:\n${frame}`)
      await Bun.sleep(10)
    }
  }
  return {
    server,
    held,
    read,
    write,
    prompts,
    creates,
    written,
    setup,
    until,
    frames,
    async [Symbol.asyncDispose]() {
      await setup[Symbol.asyncDispose]()
      await state[Symbol.asyncDispose]()
    },
  }
}

// The warning, or what a start without it does instead: the prompt sent. Whichever comes first ends the wait, so a start
// that never shows the warning fails on the prompt it sent rather than on a timeout.
async function warned(run: Awaited<ReturnType<typeof start>>) {
  const frame = await run.until(
    (frame) =>
      frame.includes(accept) || run.prompts.length > 0 || run.creates.length > 0 || run.server.sets().length > 0,
    "the bypass warning",
  )
  await run.setup.flush()
  await Bun.sleep(300)
  expect({ prompts: run.prompts, creates: run.creates, selections: run.server.sets() }).toEqual({
    prompts: [],
    creates: [],
    selections: [],
  })
  expect(frame).toContain(accept)
  expect(frame).toContain(decline)
  return frame
}

const spellings: Array<{ name: string; launch: Launch }> = [
  {
    name: "a bypass launch into an opened session",
    launch: { args: { sessionID: "ses_root", prompt: "hi", mode: bypassLaunch } },
  },
  {
    name: "a bypass launch from home",
    launch: { args: { prompt: "hi", mode: bypassLaunch } },
  },
  {
    name: "the allow flag alone",
    launch: { args: { sessionID: "ses_root", prompt: "hi", mode: { candidates: [], allowBypass: true, auto: false } } },
  },
  {
    name: "a first session already in bypass",
    launch: { args: { sessionID: "ses_root", prompt: "hi" }, mode: "bypass", bypass: true },
  },
  {
    name: "a first session that holds allow_bypass",
    launch: { args: { sessionID: "ses_root", prompt: "hi" }, bypass: true },
  },
  {
    // Added by the build: the mode alone calls for the warning, as an answer that names bypass without `allow_bypass`.
    name: "a first session whose mode alone is bypass",
    launch: { args: { sessionID: "ses_root", prompt: "hi" }, mode: "bypass" },
  },
  {
    // Added by the build: a first session in bypass holds back a launch's other mode too, until the warning is answered.
    name: "a first session in bypass and a launch that asks for plan",
    launch: {
      args: { sessionID: "ses_root", prompt: "hi", mode: { candidates: ["plan"], allowBypass: false, auto: false } },
      mode: "bypass",
      bypass: true,
    },
  },
  {
    // Added by the gate: `--continue` opens the latest session, which decides as `-s` does.
    name: "a --continue launch whose session is in bypass",
    launch: { args: { continue: true, prompt: "hi" }, mode: "bypass", bypass: true },
  },
  {
    // Added by the gate: a server whose settings let a session use bypass, said outright.
    name: "a bypass launch where the server's settings let a session use bypass",
    launch: { args: { sessionID: "ses_root", prompt: "hi", mode: bypassLaunch }, bypass: true, permits: true },
  },
  {
    // Row 26: a bad value costs only itself and reads as not accepted.
    name: 'a bypass launch with session.bypass_accepted "yes"',
    launch: { args: { sessionID: "ses_root", prompt: "hi", mode: bypassLaunch }, session: { bypass_accepted: "yes" } },
  },
]

for (const row of spellings)
  test(`the bypass warning shows before anything is sent, and No exits 1: ${row.name}`, async () => {
    await using run = await start(row.launch)

    await warned(run)
    // "No, exit" is first and focused.
    run.setup.mockInput.pressEnter()
    await run.setup.waitFor(() => run.setup.renderer.isDestroyed)
    await run.setup.ended
    expect(process.exitCode).toBe(1)
    expect({ prompts: run.prompts, creates: run.creates, selections: run.server.sets(), written: run.written }).toEqual({
      prompts: [],
      creates: [],
      selections: [],
      written: [],
    })
  }, TUI_STALL_LIMIT)

test("Yes writes session.bypass_accepted, the launch goes on, and the next start does not ask", async () => {
  {
    // The server lets this session use bypass, so the launch's selection is taken once the warning is accepted.
    await using run = await start({ args: { sessionID: "ses_root", prompt: "hi", mode: bypassLaunch }, bypass: true })
    await warned(run)
    run.setup.mockInput.pressArrow("down")
    run.setup.mockInput.pressEnter()
    await run.until((frame) => !frame.includes(accept) && run.prompts.length > 0, "the prompt after Yes")
    await run.setup.flush()
    await Bun.sleep(300)
    expect(run.written).toHaveLength(1)
    expect(run.written[0]?.session).toEqual({ sidebar: "hide", bypass_accepted: true })
    expect(run.server.sets()).toEqual([{ mode: "bypass", allow_bypass: true }])
    expect(run.prompts).toEqual(["ses_root"])
    expect(run.setup.renderer.isDestroyed).toBe(false)
  }

  await using next = await start({
    args: { sessionID: "ses_root", prompt: "hi", mode: bypassLaunch },
    session: { bypass_accepted: true },
    bypass: true,
  })
  await next.until(() => next.prompts.length > 0, "the prompt of the next start")
  await next.setup.flush()
  await Bun.sleep(300)
  expect(next.frames.some((frame) => frame.includes(accept))).toBe(false)
  expect(next.prompts).toEqual(["ses_root"])
  expect(next.written).toEqual([])
}, TUI_STALL_LIMIT)

// Added by the build: closing the warning (Escape) declines it as the reference does, with status 0, and sends nothing.
// Mutation: treat a close as acceptance (the launch goes on); exit 1 for it.
test("closing the bypass warning exits 0 and sends nothing", async () => {
  await using run = await start({ args: { sessionID: "ses_root", prompt: "hi", mode: bypassLaunch } })

  await warned(run)
  // A status other than the one a close leaves, so that the 0 below is the terminal UI's own.
  process.exitCode = 1
  run.setup.mockInput.pressEscape()
  await run.setup.waitFor(() => run.setup.renderer.isDestroyed)
  await run.setup.ended
  expect(process.exitCode).toBe(0)
  expect({ prompts: run.prompts, creates: run.creates, selections: run.server.sets(), written: run.written }).toEqual({
    prompts: [],
    creates: [],
    selections: [],
    written: [],
  })
}, TUI_STALL_LIMIT)

// Added by the build, forced timing: the launch's selection is answered before the startup prompt goes, both once the
// warning is accepted and, for a launch that does not ask for bypass, once the first session's read has settled that no
// warning shows. The selection is held each time, and the first read is answered only once everything else the prompt
// waits for is ready. Mutation: settle the warning before the selection is sent (the prompt goes while the selection is
// held).
for (const row of [
  {
    name: "after Yes",
    launch: { args: { sessionID: "ses_root", prompt: "hi", mode: bypassLaunch }, bypass: true },
    yes: true,
    selection: { mode: "bypass", allow_bypass: true },
  },
  {
    name: "after the first session's read",
    launch: {
      args: { sessionID: "ses_root", prompt: "hi", mode: { candidates: ["plan" as const], allowBypass: false, auto: false } },
      holdGet: true,
    },
    yes: false,
    selection: { mode: "plan" },
  },
])
  test(`the launch's selection is answered before the startup prompt goes: ${row.name}`, async () => {
    await using run = await start({ ...row.launch, holdSet: true })
    if (run.read) {
      await run.read.reached
      await run.until((frame) => frame.includes("Model") && frame.includes("› hi"), "the prompt waiting for the read")
      await run.setup.flush()
      // Until the read says whether the session calls for the warning, it does not show.
      expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
      run.read.release()
    }
    if (row.yes) {
      await warned(run)
      run.setup.mockInput.pressArrow("down")
      run.setup.mockInput.pressEnter()
    }
    await run.until(() => run.server.sets().length > 0, "the launch's selection")
    await run.setup.flush()
    await Bun.sleep(300)
    expect(run.prompts).toEqual([])
    run.held!.release()
    await run.until(() => run.prompts.length > 0, "the prompt after the selection")
    expect(run.server.sets()).toEqual([row.selection])
    expect(run.prompts).toEqual(["ses_root"])
  }, TUI_STALL_LIMIT)

// Row 24 and §2a.4: the trust question first, then the warning, then the one prompt.
test("a bypass launch in a folder that is not trusted asks about trust, then warns, then sends one prompt", async () => {
  await using run = await start({ args: { prompt: "hi", mode: bypassLaunch }, untrusted: true })

  await run.until((frame) => frame.includes(trustTitle), "the trust question")
  await run.setup.flush()
  await Bun.sleep(300)
  expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
  expect({ prompts: run.prompts, creates: run.creates }).toEqual({ prompts: [], creates: [] })
  // The question about the folder the terminal UI started in starts on Trust.
  run.setup.mockInput.pressEnter()

  const frame = await warned(run)
  expect(frame).not.toContain(trustTitle)
  run.setup.mockInput.pressArrow("down")
  run.setup.mockInput.pressEnter()
  await run.until(() => run.prompts.length > 0, "the prompt after both answers")
  await run.setup.flush()
  await Bun.sleep(300)
  expect(run.prompts).toHaveLength(1)
  expect(run.creates).toEqual([expect.objectContaining({ permission_mode: "bypass", allow_bypass: true })])
}, TUI_STALL_LIMIT)

// Row 27 (control): a start that does not ask for bypass shows no warning and sends its prompt, into the session it opens
// and from home, where no session decides anything. Mutation (added by the gate): leave a start on home waiting for a
// first session (its prompt is never sent).
for (const row of [
  { name: "into an opened session", args: { sessionID: "ses_root", prompt: "hi" } },
  { name: "from home", args: { prompt: "hi" } },
])
  test(`a launch without bypass shows no warning (control): ${row.name}`, async () => {
    await using run = await start({ args: row.args })

    await run.until(() => run.prompts.length > 0, "the startup prompt")
    await run.setup.flush()
    await Bun.sleep(300)
    expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
    expect(run.prompts).toHaveLength(1)
  }, TUI_STALL_LIMIT)

// Added by the gate (§2a.4): a bypass launch whose session never opens (`-s` names a session the server does not have,
// or its fork fails) lands on home, which is then where it works, so home shows the warning before anything can be
// sent. Before: home waited for the session as for a fork that passes through it, so the warning never showed there and
// the first session created from home took bypass without it. Mutations: never let home warn for a launch that names a
// session (both rows wait, with nothing shown); let only a session in view settle it (the fork row waits).
for (const row of [
  { name: "a session that is not found", args: { sessionID: "ses_missing", mode: bypassLaunch } },
  { name: "a fork that fails", args: { sessionID: "ses_missing", fork: true, mode: bypassLaunch } },
])
  test(`a bypass launch whose session never opens warns on home: ${row.name}`, async () => {
    await using run = await start({ args: row.args })

    const frame = await warned(run)
    expect(frame).toContain("Welcome")
    run.setup.mockInput.pressEnter()
    await run.setup.waitFor(() => run.setup.renderer.isDestroyed)
    await run.setup.ended
    expect(process.exitCode).toBe(1)
    expect({ prompts: run.prompts, creates: run.creates, selections: run.server.sets() }).toEqual({
      prompts: [],
      creates: [],
      selections: [],
    })
  }, TUI_STALL_LIMIT)

// Added by the gate (§2a.4, FU-M2-091): a `--prompt` from home in a folder that is not trusted waits for the question,
// and goes once the folder is trusted. Mutation: drop the wait for trust (the prompt fires while the question is open,
// where the prompt refuses it, and is not sent after Trust).
test("a --prompt from home in a folder that is not trusted waits for the question and goes after Trust", async () => {
  await using run = await start({ args: { prompt: "hi" }, untrusted: true })

  await run.until((frame) => frame.includes(trustTitle), "the trust question")
  await run.setup.flush()
  await Bun.sleep(300)
  expect({ prompts: run.prompts, creates: run.creates }).toEqual({ prompts: [], creates: [] })
  // The question about the folder the terminal UI started in starts on Trust.
  run.setup.mockInput.pressEnter()
  await run.until(() => run.prompts.length > 0, "the prompt after Trust")
  await run.setup.flush()
  await Bun.sleep(300)
  expect(run.prompts).toHaveLength(1)
  expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
}, TUI_STALL_LIMIT)

// Added by the gate (§2a.3, the reference): where the server's settings or its organization's policy turn bypass off, a
// launch that asks for it is not warned, because it cannot take bypass: its request is refused with the notice and the
// launch goes on. A server that says neither warns (the rows above, whose server does not answer `permissions`).
// Mutations: warn whatever the server says (both rows show it); skip the warning unless the server permits bypass
// outright (the rows above send their prompt).
const bypassThenPlan = { candidates: ["bypass" as const, "plan" as const], allowBypass: true, auto: false }
for (const row of [
  { name: "from home", args: { prompt: "hi", mode: bypassThenPlan }, creates: [{ permission_mode: "plan" }], sets: [] },
  {
    name: "into an opened session",
    args: { sessionID: "ses_root", prompt: "hi", mode: bypassThenPlan },
    creates: [],
    sets: [
      { mode: "bypass", allow_bypass: true },
      { mode: "plan", allow_bypass: true },
    ],
  },
])
  test(`a bypass launch where the server turns bypass off shows no warning and goes on: ${row.name}`, async () => {
    await using run = await start({ args: row.args, permits: false })

    await run.until(() => run.prompts.length > 0, "the startup prompt")
    await run.setup.flush()
    await Bun.sleep(300)
    expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
    expect(run.prompts).toHaveLength(1)
    expect(run.creates).toEqual(row.creates.map((create) => expect.objectContaining(create)))
    expect(run.server.sets()).toEqual(row.sets)
    expect(run.written).toEqual([])
  }, TUI_STALL_LIMIT)

// Added by the gate: while "Yes" writes cli.json the warning takes no other answer, so a "No, exit" pressed meanwhile
// does not end a start the person accepted. Mutation: leave the warning open to answers while the write is pending (the
// second answer exits 1).
test("the bypass warning takes no other answer while Yes writes cli.json", async () => {
  await using run = await start({
    args: { sessionID: "ses_root", prompt: "hi", mode: bypassLaunch },
    bypass: true,
    holdWrite: true,
  })
  await warned(run)
  run.setup.mockInput.pressArrow("down")
  run.setup.mockInput.pressEnter()
  await run.setup.flush()
  run.setup.mockInput.pressArrow("up")
  run.setup.mockInput.pressEnter()
  await run.setup.flush()
  await Bun.sleep(300)
  expect(run.setup.renderer.isDestroyed).toBe(false)
  expect(run.prompts).toEqual([])
  run.write!.resolve()
  await run.until(() => run.prompts.length > 0, "the prompt after Yes")
  expect(run.setup.renderer.isDestroyed).toBe(false)
  expect(run.prompts).toEqual(["ses_root"])
}, TUI_STALL_LIMIT)

// Row 25: Mini cannot ask. A Mini start whose first session is in bypass ends with one line and status 1 before the
// terminal is handed over, unless the person accepted the warning in `orb`; a bad value of the key is not acceptance.
// Control: a first session in default starts without the key.
function host(written: { stdout: string[]; stderr: string[] }): MiniHost {
  return {
    version: "local",
    terminal: { stdin: process.stdin },
    platform: "linux",
    stdout: { write: (value) => void written.stdout.push(value) },
    stderr: { write: (value) => void written.stderr.push(value) },
    files: { readText: async () => "" },
    editor: { open: async () => undefined },
    paths: { home: "/home/test" },
    signals: {
      sigint: { subscribe: () => () => {} },
      sigusr2: { subscribe: () => () => {} },
    },
    startup: { showTiming: false, now: () => 0 },
    diagnostics: {},
    preferences: {
      resolveVariant: async () => undefined,
      saveVariant: async () => {},
    },
  }
}

const miniRows = [
  { name: "bypass, key unset", mode: "bypass" as Mode, accepted: undefined, starts: false },
  { name: 'bypass, key "yes"', mode: "bypass" as Mode, accepted: "yes", starts: false },
  { name: "bypass, key set", mode: "bypass" as Mode, accepted: true, starts: true },
  { name: "default, key unset (control)", mode: "default" as Mode, accepted: undefined, starts: true },
  // Added by the build: either half of the state calls for the warning on its own.
  { name: "bypass mode alone, key unset", mode: "bypass" as Mode, allow: false, accepted: undefined, starts: false },
  { name: "default mode that holds allow_bypass, key unset", mode: "default" as Mode, allow: true, accepted: undefined, starts: false },
]

for (const row of miniRows)
  test(`a Mini start that would show the bypass warning ends with one line: ${row.name}`, async () => {
    const written = { stdout: [] as string[], stderr: [] as string[] }
    const server = modeServer({ mode: row.mode, bypass: "allow" in row ? row.allow : row.mode === "bypass" })
    const sdk = createApi(
      Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input.toString(), init)
          const url = new URL(request.url)
          if (url.pathname === "/api/location/trust")
            return json({
              directory: url.searchParams.get("location[directory]") ?? "",
              trusted: true,
              persistent: true,
              source: "saved",
              withheld: [],
            })
          return (await server.handle(url, request)) ?? new Response("not found", { status: 404 })
        },
        { preconnect: () => {} },
      ),
    )
    stubCatalogLists(sdk)
    const api = createFooterApiFixture({ events: [] }).api
    const lifecycles: string[] = []

    const result = await runMiniFrontend(
      {
        host: host(written),
        sdk,
        directory: "/projects/app",
        settle: async () => {},
        target: async () => ({
          sessionID: "ses_root",
          location: {
            directory: "/projects/app",
            project: { id: "pro-1", directory: "/projects/app", canonical: "/projects/app" },
          },
          agent: "build",
          model: undefined,
          variant: undefined,
          resume: true,
        }),
        agent: "build",
        model: undefined,
        variant: undefined,
        files: [],
        tuiConfig: resolve(
          { session: row.accepted === undefined ? {} : { bypass_accepted: row.accepted } } as never,
          { terminalSuspend: false },
        ),
      },
      {
        createRuntimeLifecycle: async () => {
          lifecycles.push("lifecycle")
          return {
            footer: api,
            onResize: () => () => {},
            refreshTheme: () => {},
            setTitle: () => {},
            resetForReplay: () => Promise.resolve(),
            close: () => Promise.resolve(),
          }
        },
        streamTransport: Promise.resolve({
          createSessionTransport: async () => {
            api.close()
            return {
              runPromptTurn: async () => {},
              admitPromptTurn: async () => {},
              waitForIdle: async () => {},
              interruptActiveTurn: async () => {},
              selectSubagent: () => {},
              replayOnResize: async () => false,
              close: async () => {},
            }
          },
          formatUnknownError: (error: unknown) => String(error),
        }),
      },
    )

    if (row.starts) {
      expect({ result, stderr: written.stderr, lifecycles }).toEqual({
        result: { exitCode: 0 },
        stderr: [],
        lifecycles: ["lifecycle"],
      })
      return
    }
    expect(result).toEqual({ exitCode: 1 })
    expect(lifecycles).toEqual([])
    expect(written.stdout).toEqual([])
    expect(written.stderr).toHaveLength(1)
    expect(written.stderr[0]).toContain("accept the bypass warning once in `orb` first")
    expect(written.stderr[0]).toEndWith("\n")
    // Nothing was selected for the session on the way out.
    expect(server.sets()).toEqual([])
  })

// Added by the build: a Mini launch whose flags ask for bypass (`orb mini --dangerously-skip-permissions` and the allow
// flag) is refused before its mode is settled, so nothing it asks for is sent and no session is looked up; with the key
// set it settles and starts. Added by the gate: where the server's settings turn bypass off (`config.effective`) the
// terminal UI shows no warning, so the Mini starts without the key too. Mutations: check the flags after `settle` (the
// refused row settles); drop the check (the refused row starts); refuse whatever the server says (the managed row is
// refused).
for (const row of [
  { name: "is refused before it settles", accepted: false, off: false, starts: false },
  { name: "starts once the warning was accepted", accepted: true, off: false, starts: true },
  { name: "starts where the server turns bypass off", accepted: false, off: true, starts: true },
])
  test(`a Mini launch that asks for bypass ${row.name}`, async () => {
    const accepted = row.accepted
    const written = { stdout: [] as string[], stderr: [] as string[] }
    const server = modeServer({ mode: "default" })
    const sdk = createApi(
      Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input.toString(), init)
          const url = new URL(request.url)
          if (url.pathname === "/api/location/trust")
            return json({ directory: "/projects/app", trusted: true, persistent: true, source: "saved", withheld: [] })
          if (row.off && url.pathname === "/api/config/effective") return json(effective(false))
          return (await server.handle(url, request)) ?? new Response("not found", { status: 404 })
        },
        { preconnect: () => {} },
      ),
    )
    stubCatalogLists(sdk)
    const api = createFooterApiFixture({ events: [] }).api
    const order: string[] = []

    const result = await runMiniFrontend(
      {
        host: host(written),
        sdk,
        directory: "/projects/app",
        bypass: true,
        settle: async () => void order.push("settle"),
        target: async () => {
          order.push("target")
          return {
            sessionID: "ses_root",
            location: {
              directory: "/projects/app",
              project: { id: "pro-1", directory: "/projects/app", canonical: "/projects/app" },
            },
            agent: "build",
            model: undefined,
            variant: undefined,
            resume: true,
          }
        },
        agent: "build",
        model: undefined,
        variant: undefined,
        files: [],
        tuiConfig: resolve({ session: accepted ? { bypass_accepted: true } : {} } as never, { terminalSuspend: false }),
      },
      {
        createRuntimeLifecycle: async () => {
          order.push("lifecycle")
          return {
            footer: api,
            onResize: () => () => {},
            refreshTheme: () => {},
            setTitle: () => {},
            resetForReplay: () => Promise.resolve(),
            close: () => Promise.resolve(),
          }
        },
        streamTransport: Promise.resolve({
          createSessionTransport: async () => {
            api.close()
            return {
              runPromptTurn: async () => {},
              admitPromptTurn: async () => {},
              waitForIdle: async () => {},
              interruptActiveTurn: async () => {},
              selectSubagent: () => {},
              replayOnResize: async () => false,
              close: async () => {},
            }
          },
          formatUnknownError: (error: unknown) => String(error),
        }),
      },
    )

    if (row.starts) {
      expect({ result, stderr: written.stderr, order }).toEqual({
        result: { exitCode: 0 },
        stderr: [],
        order: ["settle", "target", "lifecycle"],
      })
      return
    }
    expect({ result, order, requests: server.requests }).toEqual({ result: { exitCode: 1 }, order: [], requests: [] })
    expect(written.stderr).toHaveLength(1)
    expect(written.stderr[0]).toContain("accept the bypass warning once in `orb` first")
  })
