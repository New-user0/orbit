// clients-ux-20-p2 T9 (§5.0 rows 20 and 21, §2.10, §2a.4, FU-M2-091, class 3 and class 12): a `--prompt` is submitted
// only once the folder of the session in view is trusted. `orb --prompt <text> -s <session>` where the session works in
// a folder that is not trusted and is not the folder the terminal UI started in: the trust question opens for the
// session's folder, and the startup prompt waits in the input while it does. Trusting the folder (here with `orb trust`,
// whose `trust.updated` the server publishes) sends it once; "Not now" leaves it in the input, unsent. Control: a session
// whose folder is trusted sends it at once. Each row starts the real app with its `args`.
//
// Before: the session route gated the startup prompt on `typing()`, which is open for any folder that is not the start
// folder, so the prompt was sent while the question about the session's folder was opening. Mutation: gate on `typing()`
// again (rows "trusted after the question" and "Not now" send the prompt while the question is open).
import { expect, test } from "bun:test"
import type { TrustStatus } from "@orbit/client"
import type { TuiInput } from "../../../src/app"
import { TUI_STALL_LIMIT } from "../../../../core/test/fixture/runner-stall"
import { createAppFixture } from "../../fixture/app"
import { tmpdir } from "../../fixture/fixture"
import { modeServer, sessionRoutes } from "../../fixture/permission-mode"
import { json } from "../../fixture/tui-client"

const title = "Trust this folder?"
// The session's folder: not the folder the terminal UI started in, and not the server's default location (`/work`).
const elsewhere = "/elsewhere/app"
const marker = "STARTUP_PROMPT_WAITS_FOR_TRUST"

function status(folder: string, trusted: boolean): TrustStatus {
  return trusted
    ? { directory: folder, trusted: true, persistent: true, source: "saved", withheld: [] }
    : { directory: folder, trusted: false, persistent: true, withheld: [] }
}

// The session routes of `permission-mode.ts`, with the session in view working in `elsewhere`, and a trust route that
// trusts every folder but `elsewhere` until it is granted.
function startup(input: { trusted: boolean; hold?: boolean }) {
  const server = modeServer()
  // Holds every read of the session folder's trust until the row releases it.
  const held = input.hold ? { reached: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() } : undefined
  const prompts: string[] = []
  const forks: string[] = []
  const routes = sessionRoutes({ server, prompts })
  const trust = { granted: input.trusted }
  const session = {
    id: "ses_root",
    title: "Session elsewhere",
    projectID: "proj",
    location: { directory: elsewhere },
    agent: "build",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  return {
    server,
    prompts,
    forks,
    trust,
    held,
    fetch: async (url: URL, request: Request) => {
      if (url.pathname === "/api/location/trust") {
        const folder = url.searchParams.get("location[directory]") ?? ""
        if (request.method === "POST") trust.granted = true
        if (held && folder === elsewhere && request.method === "GET") {
          held.reached.resolve()
          await held.release.promise
        }
        return json(status(folder, folder !== elsewhere || trust.granted))
      }
      // The catalogs answer for the folder asked about, so the session's folder has its agents and models.
      const asked = url.searchParams.get("location[directory]")
      const location = { directory: asked ?? "/work", project: { id: "proj", directory: asked ?? "/work" } }
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "provider", name: "Provider" }] })
      if (url.pathname === "/api/model")
        return json({ location, data: [{ id: "model", providerID: "provider", name: "Model", variants: [] }] })
      if (url.pathname === "/api/session" && request.method === "GET") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}` && request.method === "GET") return json({ data: session })
      // `-s ses_root --fork`: the fork answers a while after the start folder's trust has been read, so the home screen
      // is up, with its folder trusted, before the forked session comes into view.
      if (url.pathname === `/api/session/${session.id}/fork` && request.method === "POST") {
        forks.push(url.pathname)
        await Bun.sleep(1_000)
        // The fork starts in default, as every fork does (`PermissionMode.starting`), and its mode is read as the server's.
        server.adopt("ses_fork", { mode: "default", allow_bypass: false })
        return json({ data: { ...session, id: "ses_fork" } })
      }
      if (url.pathname === "/api/session/ses_fork" && request.method === "GET")
        return json({ data: { ...session, id: "ses_fork" } })
      return routes(url, request)
    },
  }
}

async function start(input: {
  trusted: boolean
  state: string
  mode?: TuiInput["args"]["mode"]
  fork?: boolean
  hold?: boolean
}) {
  const fixture = startup(input)
  const setup = await createAppFixture({
    state: input.state,
    width: 120,
    height: 30,
    config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide" } },
    args: { sessionID: "ses_root", prompt: marker, mode: input.mode, fork: input.fork },
    fetch: fixture.fetch,
  })
  fixture.server.attach((event) => setup.events.emit(event))
  await setup.ready
  const until = async (found: (frame: string) => boolean, what: string, limit = 15_000) => {
    const started = Date.now()
    while (true) {
      await setup.renderOnce()
      const frame = setup.captureCharFrame()
      if (found(frame)) return frame
      if (Date.now() - started > limit) throw new Error(`timed out waiting for ${what}:\n${frame}`)
      await Bun.sleep(10)
    }
  }
  return { ...fixture, setup, until }
}

for (const answer of ["trusted after the question", "Not now"] as const)
  test(`a --prompt into a session whose folder is not trusted waits for the question: ${answer}`, async () => {
    await using state = await tmpdir()
    const run = await start({ trusted: false, state: state.path })
    await using _setup = run.setup

    const asked = await run.until((frame) => frame.includes(title), "the question about the session's folder")
    expect(asked).toContain(elsewhere)
    // Whatever else the terminal UI is ready for, nothing is sent while the question is open.
    await run.until((frame) => frame.includes("Model"), "the prompt behind the question")
    await run.setup.flush()
    await Bun.sleep(500)
    expect(run.prompts).toEqual([])

    if (answer === "Not now") {
      run.setup.mockInput.pressEscape()
      const left = await run.until((frame) => !frame.includes(title), "the question to close")
      await run.setup.flush()
      await Bun.sleep(500)
      // The text waits in the input, unsent, as the reference leaves nothing to run before the question is answered.
      expect(run.prompts).toEqual([])
      expect(left).toContain(marker)
      expect(run.setup.renderer.currentFocusedEditor?.plainText).toBe(marker)
      return
    }

    // `orb trust` in another terminal: the server publishes the change and the terminal UI reads the folder again.
    run.trust.granted = true
    run.setup.events.emit({
      id: "evt_trust_elsewhere",
      created: 1,
      type: "trust.updated",
      data: { directory: elsewhere, trusted: true },
    } as never)
    await run.until((frame) => !frame.includes(title) && run.prompts.length > 0, "the prompt after trust")
    await run.setup.flush()
    await Bun.sleep(300)
    expect(run.prompts).toEqual(["ses_root"])
  }, TUI_STALL_LIMIT)

test("a --prompt into a session whose folder is trusted is sent at once (control)", async () => {
  await using state = await tmpdir()
  const run = await start({ trusted: true, state: state.path })
  await using _setup = run.setup

  const frame = await run.until(() => run.prompts.length > 0, "the startup prompt")
  expect(frame).not.toContain(title)
  await run.setup.flush()
  await Bun.sleep(300)
  expect(run.prompts).toEqual(["ses_root"])
}, TUI_STALL_LIMIT)

// Added by the build (§2a.4, class 3): a bypass launch into a session whose folder is not trusted asks about that folder
// before it shows the bypass warning, even though the folder the terminal UI started in is trusted, and the warning still
// comes once the question is answered. Mutations: show the warning before the folder in view has been read (it opens
// for the start folder, ahead of the question); show it from the home screen a fork passes through (the fork row).
// Fix round 1 (coordinator, 17 Dec): the fork waits for the warning, so its row asks about the folder of the session it
// forks, on home, then warns, and nothing is forked meanwhile. Mutation: fork before the warning (the fork row sees one).
for (const fork of [false, true])
  test(
    `a bypass launch into a session whose folder is not trusted asks about that folder before it warns${fork ? ": --fork" : ""}`,
    async () => {
      await using state = await tmpdir()
      const run = await start({
        trusted: false,
        state: state.path,
        mode: { candidates: ["bypass"], allowBypass: true, auto: false },
        fork,
      })
      await using _setup = run.setup
      const frames: string[] = []
      const seen = async (found: (frame: string) => boolean, what: string) =>
        run.until((frame) => {
          frames.push(frame)
          return found(frame)
        }, what)

      await seen((frame) => frame.includes(title), "the question about the session's folder")
      await run.setup.flush()
      await Bun.sleep(300)
      expect(frames.some((frame) => frame.includes("Yes, I accept"))).toBe(false)
      run.setup.mockInput.pressEscape()
      const warned = await seen((frame) => frame.includes("Yes, I accept"), "the bypass warning after the question")
      expect(warned).not.toContain(title)
      await run.setup.flush()
      await Bun.sleep(300)
      expect(run.prompts).toEqual([])
      expect(run.forks).toEqual([])
      expect(run.server.sets()).toEqual([])
    },
    TUI_STALL_LIMIT,
  )

// Added by the test gate (class 3), forced timing: a trust status read for one folder says nothing about the next one in
// view, so while the read of the session's folder is out no question opens for it, though the read of the folder home
// showed has settled. Both folders are trusted, and the read of the session's folder is held until the row releases it.
// Mutation: let the settled read of the last folder stand for the next one (the question opens for the session's
// folder while its read is held).
test("no question opens for a session's folder while its read is out", async () => {
  await using state = await tmpdir()
  const run = await start({ trusted: true, state: state.path, fork: true, hold: true })
  await using _setup = run.setup
  const frames: string[] = []
  const seen = async (found: (frame: string) => boolean, what: string) =>
    run.until((frame) => {
      frames.push(frame)
      return found(frame)
    }, what)

  await run.held!.reached.promise
  await run.setup.flush()
  await Bun.sleep(500)
  await seen(() => true, "the frame while the read is held")
  expect(frames.some((frame) => frame.includes(title))).toBe(false)
  expect(run.prompts).toEqual([])
  run.held!.release.resolve()
  await seen(() => run.prompts.length > 0, "the prompt once the folder is read")
  expect(frames.some((frame) => frame.includes(title))).toBe(false)
  expect(run.prompts).toEqual(["ses_fork"])
}, TUI_STALL_LIMIT)
