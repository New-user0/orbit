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
import { TUI_STALL_LIMIT } from "../../../core/test/fixture/runner-stall"
import {
  accept,
  bypassLaunch,
  bypassLine,
  decline,
  effective,
  mini,
  permits,
  start,
  trustTitle,
  unreadLine,
  warned,
  type Launch,
  type MiniRow,
} from "../fixture/bypass-start"
import type { Mode } from "../fixture/permission-mode"

afterEach(() => {
  mock.restore()
})

// The text of the toast a frame shows, its lines joined, without its close button.
const toastText = (frame: string) =>
  frame
    .split("\n")
    .flatMap((line) => {
      const from = line.indexOf("┃")
      const to = line.lastIndexOf("┃")
      return from >= 0 && to > from ? [line.slice(from + 1, to).trim().replace(/\s+x$/, "")] : []
    })
    .filter(Boolean)
    .join(" ")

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
  {
    // Fix round 1 (coordinator, 17 Dec): every source of bypass warns, the configured `permission_mode` among them, as
    // `config.effective` reports the mode a create from home starts in.
    name: "a home start whose configured mode is bypass",
    launch: { args: { prompt: "hi" }, configured: "bypass" },
  },
  {
    // Fix round 1, class 7: an answer that does not name a mode this client knows may stand for bypass.
    name: "a home start whose configured mode the client does not know",
    launch: { args: { prompt: "hi" }, configured: "future-mode" },
  },
  {
    // Fix round 1, class 7: a first session whose mode state does not decode may be in bypass.
    name: "a first session whose mode state does not decode",
    launch: { args: { sessionID: "ses_root", prompt: "hi" }, oddRead: true },
  },
  {
    // Fix round 1: a bypass launch that forks asks before it forks, so No leaves no fork behind.
    name: "a bypass launch that forks the session -s names",
    launch: { args: { sessionID: "ses_root", fork: true, prompt: "hi", mode: bypassLaunch } },
  },
  {
    name: "a bypass launch that forks the session --continue finds",
    launch: { args: { continue: true, fork: true, prompt: "hi", mode: bypassLaunch } },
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
    expect({
      prompts: run.prompts,
      creates: run.creates,
      forks: run.forks,
      selections: run.server.sets(),
      written: run.written,
    }).toEqual({
      prompts: [],
      creates: [],
      forks: [],
      selections: [],
      written: [],
    })
  }, TUI_STALL_LIMIT)

// Fix round 1 (coordinator, 17 Dec): after Yes, a launch whose warning came from the configured mode or that forks goes
// on: the create asks for no mode, so the server starts it in the configured bypass, and the fork is made once, after the
// answer, and takes the launch's request and the prompt. Mutations: fork before the warning (the No rows above see a
// fork); warn only for flags (the configured rows above send their prompt); read the forked session again each time the
// warning's state moves (the fork rows read it twice).
for (const row of [
  {
    name: "a home start whose configured mode is bypass",
    launch: { args: { prompt: "hi" }, configured: "bypass" },
    creates: [expect.not.objectContaining({ permission_mode: expect.anything() })],
    forks: [],
    prompts: [expect.stringMatching(/^ses_/)],
    selections: [],
    reads: 0,
  },
  {
    name: "a bypass launch that forks the session -s names",
    launch: { args: { sessionID: "ses_root", fork: true, prompt: "hi", mode: bypassLaunch }, rootFirst: true },
    creates: [],
    forks: ["/api/session/ses_root/fork"],
    prompts: ["ses_fork"],
    selections: [{ mode: "bypass", allow_bypass: true }],
    reads: 1,
  },
  {
    name: "a bypass launch that forks the session --continue finds",
    launch: { args: { continue: true, fork: true, prompt: "hi", mode: bypassLaunch }, rootFirst: true },
    creates: [],
    forks: ["/api/session/ses_root/fork"],
    prompts: ["ses_fork"],
    selections: [{ mode: "bypass", allow_bypass: true }],
    reads: 1,
  },
])
  test(`after Yes the launch goes on once: ${row.name}`, async () => {
    await using run = await start(row.launch)

    await warned(run)
    run.setup.mockInput.pressArrow("down")
    run.setup.mockInput.pressEnter()
    await run.until(() => run.prompts.length > 0, "the prompt after Yes")
    await run.setup.flush()
    await Bun.sleep(300)
    expect({
      prompts: run.prompts,
      creates: run.creates,
      forks: run.forks,
      selections: run.server.sets(),
      // The session a fork waits on is read once to show home in its folder, though the warning's state moves on
      // meanwhile (the server's answer about bypass, then Yes).
      reads: run.rootReads.length,
    }).toEqual({
      prompts: row.prompts,
      creates: row.creates,
      forks: row.forks,
      selections: row.selections,
      reads: row.reads,
    })
  }, TUI_STALL_LIMIT)

// Fix round 1 (coordinator, 17 Dec): `--resume`'s list warns for the session picked in it, and a list closed without a
// pick leaves the launch on home, which decides from the configured mode. Control: a picked session in default shows
// nothing. Mutations: let `--resume` start settled (the bypass rows show nothing); let home decide while the list is
// open (the picked row decides from home's default and shows nothing).
for (const row of [
  { name: "a picked session in bypass", launch: { args: { resume: "" }, mode: "bypass" as Mode, bypass: true }, pick: true, warns: true },
  { name: "a list closed on home whose configured mode is bypass", launch: { args: { resume: "" }, configured: "bypass" }, pick: false, warns: true },
  { name: "a picked session in default (control)", launch: { args: { resume: "" } }, pick: true, warns: false },
])
  test(`--resume warns for the view it lands in: ${row.name}`, async () => {
    await using run = await start(row.launch)

    await run.until((frame) => frame.includes("Sessions") && frame.includes("Session ses_root"), "the session list")
    await run.setup.flush()
    await Bun.sleep(300)
    expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
    if (row.pick) run.setup.mockInput.pressEnter()
    else run.setup.mockInput.pressEscape()
    if (row.warns) {
      await warned(run)
      run.setup.mockInput.pressEnter()
      await run.setup.waitFor(() => run.setup.renderer.isDestroyed)
      await run.setup.ended
      expect(process.exitCode).toBe(1)
      expect(run.server.sets()).toEqual([])
      return
    }
    await run.until((frame) => frame.includes("Model") && !frame.includes("Sessions"), "the picked session")
    await run.setup.flush()
    await Bun.sleep(500)
    expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
    expect(run.setup.renderer.isDestroyed).toBe(false)
  }, TUI_STALL_LIMIT)

// Fix round 1 (coordinator, 17 Dec, class 7): a read that decides whether the warning shows and that fails or times out
// never skips it. The start shows "could not read the permission mode" with Retry, sends nothing, and goes on only once
// a read succeeds: a start that does not call for the warning then sends its prompt, and one that does shows it.
// Mutation: skip the warning on a failed read (each row sends its prompt, or for the bypass launch shows no question
// first). Added by the test gate: retry the session's read in place of the one that failed, or forget which one failed
// (the row into a session in default sends its selection without the warning).
for (const row of [
  { name: "home's read of the configured mode fails", launch: { args: { prompt: "hi" } }, down: "effective" as const, warns: false },
  {
    name: "the first session's read fails",
    launch: { args: { sessionID: "ses_root", prompt: "hi" } },
    down: "mode" as const,
    warns: false,
  },
  {
    name: "the read of whether a bypass launch can use bypass fails",
    launch: { args: { sessionID: "ses_root", prompt: "hi", mode: bypassLaunch }, bypass: true },
    down: "effective" as const,
    warns: true,
  },
  {
    // Added by the test gate: the retry makes that read again, not the session's, which for a session in default would
    // settle the warning without asking.
    name: "the read of whether a bypass launch can use bypass fails, into a session in default",
    launch: { args: { sessionID: "ses_root", prompt: "hi", mode: bypassLaunch } },
    down: "effective" as const,
    warns: true,
  },
  {
    name: "a server that cannot report modes",
    launch: { args: { sessionID: "ses_root", prompt: "hi" } },
    down: "older" as const,
    warns: false,
  },
  {
    name: "the first session's read times out",
    launch: { args: { sessionID: "ses_root", prompt: "hi" } },
    down: "hang" as const,
    warns: false,
  },
])
  test(`a mode read that fails waits for a retry and sends nothing: ${row.name}`, async () => {
    const down = { [row.down]: true }
    await using run = await start({ ...row.launch, down })

    const frame = await run.until(
      (frame) => frame.includes("could not read the permission mode") || run.prompts.length > 0 || frame.includes(accept),
      "the failed read",
      25_000,
    )
    expect(frame).toContain("could not read the permission mode")
    expect(frame).toContain("Retry")
    await run.setup.flush()
    await Bun.sleep(300)
    expect({ prompts: run.prompts, creates: run.creates, selections: run.server.sets() }).toEqual({
      prompts: [],
      creates: [],
      selections: [],
    })
    expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
    down[row.down] = false
    // Retry is first and focused.
    run.setup.mockInput.pressEnter()
    if (row.warns) {
      expect(await warned(run)).not.toContain("could not read the permission mode")
      return
    }
    await run.until(() => run.prompts.length > 0, "the prompt after the retry")
    await run.setup.flush()
    await Bun.sleep(300)
    expect(run.prompts).toHaveLength(1)
    expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
    expect(await run.until(() => true, "the frame after the retry")).not.toContain("could not read the permission mode")
  }, TUI_STALL_LIMIT)

// Fix round 1 (class 15): a write of cli.json that fails on Yes is shown once, the launch goes on, and with nothing
// written the next start asks again. Mutation: end the launch when the write fails (no prompt is sent).
test("a Yes whose write fails shows the failure once and the launch goes on", async () => {
  {
    await using run = await start({
      args: { sessionID: "ses_root", prompt: "hi", mode: bypassLaunch },
      bypass: true,
      failWrite: true,
    })
    await warned(run)
    run.setup.mockInput.pressArrow("down")
    run.setup.mockInput.pressEnter()
    await run.until((frame) => frame.includes("marker-write-failed"), "the failed write")
    await run.until(() => run.prompts.length > 0, "the prompt after Yes")
    await run.setup.flush()
    await Bun.sleep(300)
    expect(run.prompts).toEqual(["ses_root"])
    expect(run.written).toEqual([])
    expect(run.frames.filter((frame) => frame.includes(accept)).length).toBeGreaterThan(0)
    expect(run.setup.renderer.isDestroyed).toBe(false)
  }
  await using next = await start({ args: { sessionID: "ses_root", prompt: "hi", mode: bypassLaunch }, bypass: true })
  await warned(next)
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
// Added by the test gate: a configured bypass that the server turns off is not the mode a create from home starts in
// (it starts in default), so home shows no warning. Mutation: decide from the configured mode rather than the mode a
// create starts in (the row warns, and its prompt is never sent).
for (const row of [
  { name: "into an opened session", args: { sessionID: "ses_root", prompt: "hi" } },
  { name: "from home", args: { prompt: "hi" } },
  {
    name: "from home, whose configured bypass the server turns off",
    args: { prompt: "hi" },
    configured: "bypass",
    permits: false,
  },
])
  test(`a launch without bypass shows no warning (control): ${row.name}`, async () => {
    await using run = await start({ args: row.args, configured: row.configured, permits: row.permits })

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
// Fix round 1: a session that is not found decides nothing, not even as a failed read, so home decides from the configured
// mode. Mutation: take the read of a session that is not there as a failed read (the row shows "could not read").
// Added by the test gate: leave the launch waiting for its session when a fork made at once fails (the fork row without
// bypass never warns).
// Added by the gate on 9559d696: a `--continue` that finds no session works on home too. Mutation: leave the launch
// waiting for a session when the list has none (the row never warns).
for (const row of [
  { name: "a session that is not found", args: { sessionID: "ses_missing", mode: bypassLaunch } },
  { name: "a --continue that finds no session", args: { continue: true, mode: bypassLaunch }, listEmpty: true },
  { name: "a fork that fails", args: { sessionID: "ses_missing", fork: true, mode: bypassLaunch } },
  { name: "a session that is not found, with a configured bypass", args: { sessionID: "ses_missing" }, configured: "bypass" },
  {
    // Added by the test gate: a launch without bypass forks at once, and a fork that fails leaves it on home, which then
    // decides from the configured mode.
    name: "a fork without bypass that fails, with a configured bypass",
    args: { sessionID: "ses_missing", fork: true },
    configured: "bypass",
  },
])
  test(`a bypass launch whose session never opens warns on home: ${row.name}`, async () => {
    await using run = await start({ args: row.args, configured: row.configured, listEmpty: row.listEmpty })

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
    // Added by the test gate: a session the server does not have has no folder to ask about, so only the folder home
    // shows is asked whether bypass is off. Mutation: go on with a session that is not found as if its folder had been
    // read (the server is asked about a folder named "missing").
    expect(run.effectiveFolders.filter((folder) => folder !== "/work")).toEqual([])
  }, TUI_STALL_LIMIT)

// Added by the gate on 9559d696: a `--continue` whose read of the latest session fails lands on home too, which then
// warns, and shows the failure. The read is held until the placeholder's own failure has shown, so the failure it shows
// is the last toast. Mutations: leave the launch waiting for its session when that read fails (the warning never
// shows); drop the failure's toast (no frame shows the 503); let the placeholder's view settle the launch (the home it
// leaves for warns while the read is held).
test("a bypass --continue whose read of the latest session fails warns on home and shows the failure", async () => {
  await using run = await start({
    args: { continue: true, prompt: "hi", mode: bypassLaunch },
    down: { list: true },
    holdList: true,
  })

  await run.until((frame) => frame.includes("Session not found: dummy"), "the placeholder's failure")
  await run.until((frame) => frame.includes("Welcome") && frame.includes("›"), "the home the placeholder leaves for")
  await run.setup.flush()
  await Bun.sleep(1000)
  await run.until(() => true, "the frame while the read is held")
  expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
  run.list!.resolve()
  await run.until((frame) => toastText(frame).includes("UnexpectedStatus: 503"), "the failure of the read")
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

// Added by the gate on 9559d696: what a person sends on the home a `--continue` start passes through while it reads the
// latest session is held, and the session it then opens takes it into its input, unsent. The read is held. Mutation:
// open the session without what was held (its input is empty).
test("text sent on the home a --continue start passes through goes into the session it opens", async () => {
  await using run = await start({ args: { continue: true }, holdList: true })

  await run.until((frame) => frame.includes("Session not found: dummy"), "the placeholder's failure")
  await run.until((frame) => frame.includes("Welcome") && frame.includes("›"), "the home the placeholder leaves for")
  await run.setup.mockInput.typeText("typed")
  run.setup.mockInput.pressEnter()
  await run.until((frame) => frame.includes("› typed"), "the typed text kept in the input")
  await run.setup.flush()
  await Bun.sleep(500)
  expect({ creates: run.creates, prompts: run.prompts }).toEqual({ creates: [], prompts: [] })
  run.list!.resolve()
  const frame = await run.until(
    (frame) => !frame.includes("Welcome") && frame.includes("› typed"),
    "the held text in the session's input",
  )
  expect(frame).not.toContain(accept)
  // The session it opens is the one the read found, whose mode was read to decide it.
  expect(run.server.gets()).toBeGreaterThan(0)
  await run.setup.flush()
  await Bun.sleep(300)
  expect({ creates: run.creates, prompts: run.prompts }).toEqual({ creates: [], prompts: [] })
}, TUI_STALL_LIMIT)

// Added by the test gate: a fork starts in default (`PermissionMode.starting`), so a launch that does not ask for bypass
// forks at once, without reading the session it forks, and the fork decides: it shows no warning, though the folder's
// configured mode is bypass. Mutation: hold every fork for the warning, not only a bypass launch's (the launch shows home
// in the parent's folder, which warns from its configured mode, and nothing is forked).
test("a fork without bypass is made at once and decides, whatever the folder's configured mode", async () => {
  await using run = await start({ args: { sessionID: "ses_root", fork: true, prompt: "hi" }, configured: "bypass" })

  await run.until(() => run.prompts.length > 0 || run.frames.at(-1)!.includes(accept), "the prompt in the fork")
  await run.setup.flush()
  await Bun.sleep(300)
  expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
  expect({ forks: run.forks, prompts: run.prompts, reads: run.rootReads }).toEqual({
    forks: ["/api/session/ses_root/fork"],
    prompts: ["ses_fork"],
    reads: [],
  })
}, TUI_STALL_LIMIT)

// Added by the test gate, forced timing: a bypass launch that forks reads the session it forks to show home in its
// folder. Fix round 2 (class 3): whether bypass is off is decided for that folder, so where the server turns bypass off
// the fork is made only once that read has answered, never while it is out, and it then stays in view with no warning.
// The read is held, and nothing is forked meanwhile. Mutations: decide for the start folder only (the fork is made while
// the read is held); let the late answer show home anyway (the frame after the fork is home's).
test("a bypass fork where the server turns bypass off waits for the folder of the session it forks", async () => {
  await using run = await start({
    args: { sessionID: "ses_root", fork: true, prompt: "hi", mode: bypassThenPlan },
    permits: false,
    holdRoot: true,
  })

  await run.until(() => run.rootReads.length > 0, "the read of the session it forks")
  await run.setup.flush()
  await Bun.sleep(500)
  expect({ forks: run.forks, prompts: run.prompts }).toEqual({ forks: [], prompts: [] })
  run.root!.resolve()
  await run.until(() => run.prompts.length > 0, "the prompt in the fork")
  await run.setup.flush()
  await Bun.sleep(500)
  await run.setup.flush()
  const after = await run.until(() => true, "the fork in view")
  expect(after).not.toContain("Welcome")
  expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
  expect({ forks: run.forks, prompts: run.prompts, reads: run.rootReads.length, selections: run.server.sets() }).toEqual({
    forks: ["/api/session/ses_root/fork"],
    prompts: ["ses_fork"],
    reads: 1,
    selections: [{ mode: "plan", allow_bypass: true }],
  })
}, TUI_STALL_LIMIT)

// Added by the test gate, forced timing: a `--continue --fork` bypass launch reads the session it forks to decide for the
// folder it works in. Round 3 (coordinator, 17 Dec): while that read is out, the placeholder session a `--continue` start
// shows is not found and its view leaves for home, which the launch only passes through: nothing is forked or decided
// there. The read is held; once it answers (the server turns bypass off), the fork is made and stays in view with its
// prompt. Before: home decided while the read was out and the fork was made from the start folder's answer. Mutation:
// let the home the placeholder leaves for decide (the fork is made while the read is held).
test("a --continue --fork launch waits for the read of the session it forks, whatever home it passes through", async () => {
  await using run = await start({
    args: { continue: true, fork: true, prompt: "hi", mode: bypassThenPlan },
    permits: false,
    holdRoot: true,
  })

  await run.until(() => run.rootReads.length > 0, "the read of the session it forks")
  await run.setup.flush()
  await Bun.sleep(500)
  expect({ forks: run.forks, prompts: run.prompts, creates: run.creates }).toEqual({ forks: [], prompts: [], creates: [] })
  run.root!.resolve()
  await run.until(() => run.prompts.length > 0, "the prompt in the fork")
  await run.setup.flush()
  await Bun.sleep(500)
  await run.setup.flush()
  const after = await run.until(() => true, "the frame after the read answers")
  expect(after).not.toContain("Welcome")
  expect(after).toContain("› hi")
  expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
  expect({ forks: run.forks, prompts: run.prompts, reads: run.rootReads.length }).toEqual({
    forks: ["/api/session/ses_root/fork"],
    prompts: ["ses_fork"],
    reads: 1,
  })
}, TUI_STALL_LIMIT)

// Added by the test gate (class 7): the "could not read the permission mode" question ends the terminal UI as the
// warning does: "Exit" with status 1 and a close with status 0, and nothing the launch asked for is sent either way.
// Mutations: make every answer a retry (the Exit row stays open); exit 0 for "Exit"; exit for a close that a retry
// made (the Retry rows above end); end with 1 for a close.
for (const row of [
  { name: "Exit", answer: "exit" as const, status: 1 },
  { name: "a close", answer: "close" as const, status: 0 },
])
  test(`the could-not-read question ends the start with its status: ${row.name}`, async () => {
    await using run = await start({ args: { sessionID: "ses_root", prompt: "hi" }, down: { mode: true } })

    await run.until((frame) => frame.includes("could not read the permission mode"), "the failed read", 25_000)
    // A status other than the one the answer leaves, so that the status below is the terminal UI's own.
    process.exitCode = row.status === 0 ? 1 : 0
    if (row.answer === "exit") {
      run.setup.mockInput.pressArrow("down")
      run.setup.mockInput.pressEnter()
    }
    if (row.answer === "close") run.setup.mockInput.pressEscape()
    await run.setup.waitFor(() => run.setup.renderer.isDestroyed)
    await run.setup.ended
    expect(process.exitCode).toBe(row.status)
    expect({ prompts: run.prompts, creates: run.creates, selections: run.server.sets(), written: run.written }).toEqual({
      prompts: [],
      creates: [],
      selections: [],
      written: [],
    })
  }, TUI_STALL_LIMIT)

// Added by the test gate: a session the server does not have decides nothing, so home decides from its configured mode,
// and a home whose configured mode is default shows no warning. Mutation: take a session that is not there as an answer
// that does not decode (the warning shows on home).
test("a launch whose session is not found shows no warning on a home in default", async () => {
  await using run = await start({ args: { sessionID: "ses_missing" } })

  await run.until((frame) => frame.includes("Welcome"), "home")
  await run.setup.flush()
  await Bun.sleep(1_000)
  await run.until(() => true, "the frame after home")
  expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
  expect(run.setup.renderer.isDestroyed).toBe(false)
}, TUI_STALL_LIMIT)

// Added by the test gate, forced timing: a bypass launch that forks keeps home in the folder it started in until the
// session it forks has been read, and the warning waits for home in that session's folder. The read is held, and nothing
// shows meanwhile. Mutation: let home warn while the launch's session is still opening (the warning shows during the
// held read).
test("a bypass fork shows no warning until the session it forks has been read", async () => {
  await using run = await start({
    args: { sessionID: "ses_root", fork: true, prompt: "hi", mode: bypassLaunch },
    holdRoot: true,
  })

  await run.until(() => run.rootReads.length > 0, "the read of the session it forks")
  await run.setup.flush()
  await Bun.sleep(500)
  await run.until(() => true, "the frame while the read is held")
  expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
  run.root!.resolve()
  await warned(run)
}, TUI_STALL_LIMIT)

// Added by the test gate: the warning and the could-not-read question are drawn in the middle of the terminal, not in
// its upper part where other dialogs open. Mutation: drop either dialog's centering (its rows sit in the upper half).
for (const row of [
  { name: "the bypass warning", launch: { args: { sessionID: "ses_root", prompt: "hi", mode: bypassLaunch } } as Launch, title: "Bypass permissions mode", last: accept },
  { name: "the could-not-read question", launch: { args: { sessionID: "ses_root", prompt: "hi" }, down: { mode: true } } as Launch, title: "Permission mode", last: "Exit" },
])
  test(`${row.name} is drawn in the middle of the terminal`, async () => {
    await using run = await start({ ...row.launch, height: 60 })

    const frame = await run.until((frame) => frame.includes(row.title) && frame.includes(row.last), row.name, 25_000)
    const lines = frame.split("\n")
    const top = lines.findIndex((line) => line.includes(row.title))
    const bottom = lines.findLastIndex((line) => line.includes(row.last))
    expect(Math.abs((top + bottom) / 2 - lines.length / 2)).toBeLessThanOrEqual(3)
  }, TUI_STALL_LIMIT)

// Added by the test gate (FU-M2-091): home's `--prompt` waits for the folder in view to be trusted now, not for the
// prompt to have taken typing once. Under `--resume`'s list the start folder is read as trusted, then `orb trust
// --revoke` turns it off, and the list is closed: the question opens and the prompt stays unsent. Mutation: wait for
// `typing()` (the prompt goes, as the prompt took typing while the folder was trusted).
test("a --prompt from home waits when its folder stops being trusted before it goes", async () => {
  await using run = await start({ args: { prompt: "hi", resume: "" } })

  await run.until((frame) => frame.includes("Sessions") && frame.includes("Session ses_root"), "the session list")
  await run.setup.flush()
  await Bun.sleep(300)
  run.trust.granted = false
  const before = run.answered.length
  run.setup.events.emit({
    id: "evt_trust_revoked",
    created: 1,
    type: "trust.updated",
    data: { directory: "/work", trusted: false },
  } as never)
  await run.until(
    () => run.answered.slice(before).some((status) => status.directory === "/work" && !status.trusted),
    "the read after the revoke",
  )
  await run.setup.flush()
  await Bun.sleep(300)
  run.setup.mockInput.pressEscape()
  await run.until((frame) => frame.includes(trustTitle), "the question about the folder")
  await run.setup.flush()
  await Bun.sleep(500)
  expect({ prompts: run.prompts, creates: run.creates }).toEqual({ prompts: [], creates: [] })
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
    // The selection of bypass is refused before it reaches the mode server, whichever view dropped it first.
    sets: [{ mode: "plan", allow_bypass: true }],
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

// Fix round 2 (coordinator, 17 Dec, class 3): whether bypass is off is decided for the folder the launch works in, the
// folder of the session `-s` or `--continue` opens, and the folder the terminal UI started in is asked too: the stricter
// answer wins. Where the session's folder turns bypass off, the server there refuses the launch's request with its
// notice, so no warning shows. Where only the start folder turns it off, the launch drops its request for bypass, and the
// session is never given it. Where both let a session use it, the warning shows. Mutation: read the start folder only
// (the first rows warn, the second select bypass in the session without a warning).
const bypassThenEdits = { candidates: ["bypass" as const, "accept-edits" as const], allowBypass: true, auto: false }
for (const opens of [
  { name: "-s", args: { sessionID: "ses_root" }, session: "ses_root" },
  { name: "--continue", args: { continue: true }, session: "ses_root" },
  // The fork works in the folder of the session it forks, where home is shown until the warning is settled.
  { name: "-s --fork", args: { sessionID: "ses_root", fork: true }, session: "ses_fork" },
])
  for (const row of [
    {
      name: "the session's folder turns bypass off",
      folders: { "/work": true, "/other": false },
      warns: false,
      notice: "marker-managed",
      sets: [{ mode: "accept-edits", allow_bypass: true }],
    },
    {
      name: "only the start folder turns bypass off",
      folders: { "/work": false, "/other": true },
      warns: false,
      // The first line of the notice, which wraps in its toast.
      notice: "Bypass permissions mode is turned off where Orbit",
      // Bypass is neither selected nor made available: the launch's next mode is, without `allow_bypass`.
      sets: [{ mode: "accept-edits" }],
    },
    { name: "both folders let a session use bypass", folders: { "/work": true, "/other": true }, warns: true },
  ])
    test(`a bypass launch into a ${opens.name} session in another folder: ${row.name}`, async () => {
      await using run = await start({
        args: { ...opens.args, prompt: "hi", mode: bypassThenEdits },
        sessionFolder: "/other",
        folders: row.folders,
      })

      if (row.warns) {
        await warned(run)
        expect(run.effectiveFolders).toContain("/other")
        run.setup.mockInput.pressEnter()
        await run.setup.waitFor(() => run.setup.renderer.isDestroyed)
        await run.setup.ended
        expect(process.exitCode).toBe(1)
        expect({ prompts: run.prompts, forks: run.forks, selections: run.server.sets() }).toEqual({
          prompts: [],
          forks: [],
          selections: [],
        })
        return
      }
      await run.until((frame) => frame.includes(row.notice!), "the notice")
      await run.until(() => run.prompts.length > 0, "the startup prompt")
      await run.setup.flush()
      await Bun.sleep(300)
      expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
      expect({ prompts: run.prompts, selections: run.server.sets(), mode: run.server.mode(opens.session) }).toEqual({
        prompts: [opens.session],
        selections: row.sets!,
        mode: "accept-edits",
      })
    }, TUI_STALL_LIMIT)

// Added by the test gate (class 3): where only the start folder turns bypass off and the launch asks for nothing but
// bypass (the flag that selects it, or the allow flag alone), nothing is left of its request once bypass is dropped: the
// session is sent no selection, so it is never given bypass. Mutation: keep the launch's request when nothing but bypass
// is left of it (the session is given bypass, with no warning).
for (const row of [
  { name: "a bypass launch", mode: bypassLaunch },
  { name: "the allow flag alone", mode: { candidates: [], allowBypass: true, auto: false } },
])
  test(`${row.name} into a -s session in another folder where only the start folder turns bypass off selects nothing`, async () => {
    await using run = await start({
      args: { sessionID: "ses_root", prompt: "hi", mode: row.mode },
      sessionFolder: "/other",
      folders: { "/work": false, "/other": true },
    })

    await run.until((frame) => frame.includes("Bypass permissions mode is turned off where Orbit"), "the notice")
    await run.until(() => run.prompts.length > 0, "the startup prompt")
    await run.setup.flush()
    await Bun.sleep(300)
    expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
    expect({ prompts: run.prompts, selections: run.server.sets(), mode: run.server.mode("ses_root") }).toEqual({
      prompts: ["ses_root"],
      selections: [],
      mode: "default",
    })
  }, TUI_STALL_LIMIT)

// Added by the gate on 9559d696 (class 9): where only the start folder turns bypass off for a reason other than the
// server's settings, the notice names that reason through `plain`, and names none where the server gives none, as an
// older one does. Mutations: say "turned off by this server's settings" for every reason (no row shows "cannot be
// used"); put the reason in unescaped (the first row draws the escape itself); put the parenthesised reason in whatever
// it holds (the second row draws " (undefined)"); take a reason that is not a string as it came (`plain` throws on it,
// and the third row never goes on).
for (const row of [
  {
    name: "a reason with control characters",
    reason: "marker-reason\n\x1b]0;x\x07",
    shows: " (marker-reason\\n\\x1b]0;x\\x07)",
  },
  { name: "no reason", reason: undefined, shows: "" },
  { name: "no reason where the reason is not a string", reason: 9876, shows: "" },
])
  test(`the notice where only the start folder turns bypass off names ${row.name}`, async () => {
    await using run = await start({
      args: { sessionID: "ses_root", prompt: "hi", mode: bypassLaunch },
      sessionFolder: "/other",
      folders: { "/work": false, "/other": true },
      reasons: { "/work": row.reason },
    })

    const frame = await run.until(
      (frame) => frame.includes("Bypass permissions mode cannot be used where"),
      "the notice",
    )
    await run.until(() => run.prompts.length > 0, "the startup prompt")
    expect(frame).not.toContain("\x1b")
    expect(toastText(frame)).toContain(`Bypass permissions mode cannot be used where Orbit started${row.shows}.`)
    expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
    expect({ prompts: run.prompts, selections: run.server.sets() }).toEqual({ prompts: ["ses_root"], selections: [] })
  }, TUI_STALL_LIMIT)

// Fix round 2 (coordinator, 17 Dec, class 12): while the read that decides the warning is out, or the warning waits for
// its answer, the prompt keeps what is typed and holds Enter. The held text goes into the session once the warning is
// accepted, and No ends the terminal UI with nothing sent to any session. Rows: the mode read of the session `-s` opens,
// and of the session picked in `--resume`'s list, held. Mutation: let Enter through while the warning is unsettled (each
// row sends while the read is held).
for (const row of [
  { name: "the session -s opens", launch: { args: { sessionID: "ses_root" } }, resume: false },
  { name: "the session picked in --resume's list", launch: { args: { resume: "" } }, resume: true },
])
  for (const answer of ["yes", "no"] as const)
    test(`Enter is held while the mode read of ${row.name} is out: ${answer}`, async () => {
      await using run = await start({ ...row.launch, mode: "bypass", bypass: true, holdGet: true })

      if (row.resume) {
        await run.until((frame) => frame.includes("Sessions") && frame.includes("Session ses_root"), "the session list")
        await run.setup.flush()
        run.setup.mockInput.pressEnter()
      }
      await run.read!.reached
      await run.until((frame) => frame.includes("Model") && frame.includes("›"), "the prompt during the held read")
      await run.setup.mockInput.typeText("typed")
      run.setup.mockInput.pressEnter()
      await run.until((frame) => frame.includes("› typed"), "the typed text kept in the input")
      await run.setup.flush()
      await Bun.sleep(500)
      expect(run.prompts).toEqual([])
      run.read!.release()
      await warned(run)
      if (answer === "no") {
        run.setup.mockInput.pressEnter()
        await run.setup.waitFor(() => run.setup.renderer.isDestroyed)
        await run.setup.ended
        expect(process.exitCode).toBe(1)
        expect({ prompts: run.prompts, creates: run.creates, selections: run.server.sets() }).toEqual({
          prompts: [],
          creates: [],
          selections: [],
        })
        return
      }
      run.setup.mockInput.pressArrow("down")
      run.setup.mockInput.pressEnter()
      await run.until(() => run.prompts.length > 0, "the held text after Yes")
      await run.setup.flush()
      await Bun.sleep(300)
      expect({ prompts: run.prompts, creates: run.creates }).toEqual({ prompts: ["ses_root"], creates: [] })
    }, TUI_STALL_LIMIT)

// Fix round 2 (class 12): a bypass launch that forks shows home in the folder of the session it forks while the server is
// asked whether bypass is off there. Enter on that home is held, so no session is created from it with the launch's
// bypass, and No ends the terminal UI with nothing created or forked; after Yes the fork is made once and nothing is
// created beside it. Mutation: let Enter through while the read is out (home creates a session in bypass).
for (const answer of ["yes", "no"] as const)
  test(`Enter is held on the home of a bypass fork while the server is asked about bypass: ${answer}`, async () => {
    await using run = await start({
      args: { sessionID: "ses_root", fork: true, mode: bypassLaunch },
      holdRoot: true,
    })

    // The start's own reads are made while the read of the session it forks is held; the reads after it are held.
    await run.until((frame) => run.rootReads.length > 0 && frame.includes("Welcome") && frame.includes("›"), "the start")
    await run.setup.flush()
    await Bun.sleep(300)
    run.holdEffective()
    run.root!.resolve()
    await run.until(() => run.effectiveHeld.length > 0, "the read about bypass")
    await run.until((frame) => frame.includes("Welcome") && frame.includes("›"), "home's prompt")
    await run.setup.mockInput.typeText("typed")
    run.setup.mockInput.pressEnter()
    await run.until((frame) => frame.includes("› typed"), "the typed text kept in the input")
    await run.setup.flush()
    await Bun.sleep(500)
    expect({ creates: run.creates, forks: run.forks, prompts: run.prompts }).toEqual({ creates: [], forks: [], prompts: [] })
    run.effectiveHold.resolve()
    await warned(run)
    if (answer === "no") {
      run.setup.mockInput.pressEnter()
      await run.setup.waitFor(() => run.setup.renderer.isDestroyed)
      await run.setup.ended
      expect(process.exitCode).toBe(1)
      expect({ creates: run.creates, forks: run.forks, prompts: run.prompts }).toEqual({ creates: [], forks: [], prompts: [] })
      return
    }
    run.setup.mockInput.pressArrow("down")
    run.setup.mockInput.pressEnter()
    await run.until(() => run.server.sets().length > 0, "the fork's selection")
    await run.setup.flush()
    await Bun.sleep(500)
    expect({ creates: run.creates, forks: run.forks, selections: run.server.sets(), prompts: run.prompts }).toEqual({
      creates: [],
      forks: ["/api/session/ses_root/fork"],
      selections: [{ mode: "bypass", allow_bypass: true }],
      prompts: [],
    })
    // Round 3 (finding 3): the held text is carried into the fork's input, where the person sends it. Mutation: leave it
    // on the home the launch passed through (the fork's input is empty).
    const frame = await run.until((frame) => frame.includes("› typed"), "the held text in the fork's input")
    expect(frame).not.toContain("Welcome")
  }, TUI_STALL_LIMIT)

// Fix round 2: Shift+Tab in a session sends a selection, so it waits for the warning like the launch's own. The read of
// whether bypass is off is held after the session's mode was read, and a press meanwhile sends nothing. Mutation: let the
// press through (it selects accept edits before the warning).
test("Shift+Tab in a session sends nothing while the warning is unsettled", async () => {
  await using run = await start({
    args: { sessionID: "ses_root", mode: bypassLaunch },
    sessionFolder: "/other",
    holdEffective: "/other",
  })

  await run.until(() => run.server.gets() > 0 && run.effectiveHeld.length > 0, "the session's read")
  await run.until((frame) => frame.includes("Model") && frame.includes("›"), "the session's prompt")
  await run.setup.flush()
  await Bun.sleep(300)
  run.setup.mockInput.pressTab({ shift: true })
  await run.setup.flush()
  await Bun.sleep(500)
  expect(run.server.sets()).toEqual([])
  run.effectiveHold.resolve()
  await warned(run)
}, TUI_STALL_LIMIT)

// Fix round 2 (class 3 and class 7): the folder a bypass launch works in is read before it is decided for, and a read
// that fails there never skips the warning: the read of the session's own folder, and the read of whether bypass is off
// in it, each fail alone, and the start shows "could not read the permission mode" and sends nothing. Mutations: decide
// from the start folder when the session's folder cannot be read (each row warns or sends).
// Added by the test gate: the read of whether bypass is off in the folder the terminal UI started in fails while the
// session's folder lets a session use it. Mutation: decide from the session's folder alone when the start folder's read
// fails (the row warns).
// Round 3: where the read of the session itself fails, its view cannot load it either and leaves for home, which is where
// the launch then works, so it is decided for home: the warning shows there and nothing is sent (the row below).
for (const row of [
  { name: "the read of whether bypass is off in the session's folder fails", launch: { folders: { "/other": "down" } } as Partial<Launch> },
  {
    name: "the read of whether bypass is off in the start folder fails",
    launch: { folders: { "/work": "down", "/other": true } } as Partial<Launch>,
  },
])
  test(`a bypass launch into a session in another folder waits when ${row.name}`, async () => {
    await using run = await start({
      args: { sessionID: "ses_root", prompt: "hi", mode: bypassLaunch },
      sessionFolder: "/other",
      ...row.launch,
    })

    const frame = await run.until(
      (frame) => frame.includes("could not read the permission mode") || run.prompts.length > 0 || frame.includes(accept),
      "the failed read",
      25_000,
    )
    expect(frame).toContain("could not read the permission mode")
    await run.setup.flush()
    await Bun.sleep(300)
    expect({ prompts: run.prompts, creates: run.creates, selections: run.server.sets() }).toEqual({
      prompts: [],
      creates: [],
      selections: [],
    })
  }, TUI_STALL_LIMIT)

test("a bypass launch into a session that cannot be read is decided for the home its view leaves for", async () => {
  await using run = await start({
    args: { sessionID: "ses_root", prompt: "hi", mode: bypassLaunch },
    sessionFolder: "/other",
    down: { session: true },
  })

  expect(await warned(run)).toContain("Welcome")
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

// Fix round 2: text held while the warning was unsettled goes into the session only once the launch's selection for it
// is answered, as the startup prompt does. The text is typed while the read of whether bypass is off is held, and the
// selection is held after Yes. Mutation: send the held text as soon as the warning is settled (it goes while the
// selection is held).
for (const again of [false, true])
  test(`held text goes only once the launch's selection is answered${again ? ", and not again after the person sent it" : ""}`, async () => {
    await using run = await start({
      args: { sessionID: "ses_root", mode: bypassLaunch },
      // The fixture's server takes a selection of bypass only for a session that holds it already.
      bypass: true,
      sessionFolder: "/other",
      holdEffective: "/other",
      holdSet: true,
    })

    await run.until(() => run.effectiveHeld.length > 0, "the read about bypass")
    await run.until((frame) => frame.includes("Model") && frame.includes("›"), "the prompt during the held read")
    await run.setup.mockInput.typeText("typed")
    run.setup.mockInput.pressEnter()
    await run.until((frame) => frame.includes("› typed"), "the typed text kept in the input")
    await run.setup.flush()
    await Bun.sleep(300)
    expect(run.prompts).toEqual([])
    run.effectiveHold.resolve()
    await warned(run)
    run.setup.mockInput.pressArrow("down")
    run.setup.mockInput.pressEnter()
    await run.until(() => run.server.sets().length > 0, "the launch's selection")
    await run.setup.flush()
    await Bun.sleep(500)
    expect(run.prompts).toEqual([])
    // Added for the gate's clearing: once the warning is settled, an Enter of the person's own sends at once, and the
    // held one is dropped, so a draft typed after it stays in the input. Mutation: keep it held (the answered selection
    // sends the draft too).
    if (again) {
      run.setup.mockInput.pressEnter()
      await run.until(() => run.prompts.length > 0, "the person's own Enter")
      await run.setup.mockInput.typeText("draft")
      await run.until((frame) => frame.includes("› draft"), "the draft")
    }
    run.held!.release()
    await run.until(() => run.prompts.length > 0, "the held text after the selection")
    await run.setup.flush()
    await Bun.sleep(500)
    expect({ prompts: run.prompts, selections: run.server.sets() }).toEqual({
      prompts: ["ses_root"],
      selections: [{ mode: "bypass", allow_bypass: true }],
    })
    if (again) expect(await run.until(() => true, "the frame after the selection")).toContain("› draft")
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
const miniRows: MiniRow[] = [
  // Row 25: the session `-s` or `--continue` names.
  { name: "a session in bypass, key unset", existing: { fork: false }, mode: "bypass", outcome: bypassLine },
  { name: 'a session in bypass, key "yes"', existing: { fork: false }, mode: "bypass", accepted: "yes", outcome: bypassLine },
  { name: "a session in bypass, key set", existing: { fork: false }, mode: "bypass", accepted: true, outcome: "starts" },
  { name: "a session in default, key unset (control)", existing: { fork: false }, outcome: "starts" },
  // Added by the build: either half of the state calls for the warning on its own.
  { name: "a session in bypass mode alone", existing: { fork: false }, mode: "bypass", allow: false, outcome: bypassLine },
  { name: "a session in default that holds allow_bypass", existing: { fork: false }, allow: true, outcome: bypassLine },
  // Fix round 1 (coordinator, 17 Dec): a fork starts in default (`PermissionMode.starting`), whatever its parent is in.
  { name: "a fork of a session in bypass", existing: { fork: true }, mode: "bypass", outcome: "starts" },
  // Fix round 1: a session the launch creates starts in the configured mode, unless the launch asks for one.
  { name: "a new session whose configured mode is bypass", effective: permits("bypass"), outcome: bypassLine },
  { name: "a new session whose configured mode is bypass, key set", effective: permits("bypass"), accepted: true, outcome: "starts" },
  {
    name: "a new session whose configured mode is bypass and a launch that asks for plan",
    effective: permits("bypass"),
    requests: true,
    outcome: "starts",
  },
  { name: "a new session whose configured mode is default (control)", outcome: "starts" },
  // Fix round 1, class 7: an answer that does not say the mode may stand for bypass, and a read that fails or times out
  // starts nothing.
  { name: "a new session whose configured mode the client does not know", effective: permits("future-mode"), outcome: bypassLine },
  { name: "a new session on a server that does not report permissions", effective: { compatibility: true, plugins: {} }, outcome: bypassLine },
  // Added by the test gate: an answer that says whether bypass is available but names no mode reports a default start,
  // as the terminal UI's home reads it. Mutation: take a missing mode as bypass (the row is refused).
  {
    name: "a new session on a server that names no mode (default, control)",
    effective: { compatibility: true, plugins: {}, permissions: { bypass: true, always: true } },
    outcome: "starts",
  },
  { name: "a new session whose configured mode cannot be read", effective: "fails", outcome: unreadLine },
  { name: "a new session whose configured mode is not read in time", effective: "hangs", outcome: unreadLine },
  { name: "a session whose mode cannot be read", existing: { fork: false }, read: "fails", outcome: unreadLine },
  { name: "a session whose mode is not read in time", existing: { fork: false }, read: "hangs", outcome: unreadLine },
  { name: "a session whose mode state does not decode", existing: { fork: false }, read: "odd", outcome: bypassLine },
  // Added by the build: a launch whose flags ask for bypass (`orb mini --dangerously-skip-permissions` and the allow
  // flag). Added by the gate: where the server's settings turn bypass off (`config.effective`) the terminal UI shows no
  // warning, so the Mini starts without the key too.
  { name: "a bypass launch, key unset", bypass: true, requests: true, effective: effective(true), outcome: bypassLine },
  { name: "a bypass launch, key set", bypass: true, requests: true, accepted: true, outcome: "starts" },
  // Added by the gate on 9559d696: the allow flag alone, once the warning was accepted, is settled too, so the session
  // it opens is given bypass to switch to. Mutation: settle only a launch that names a mode (the row settles nothing).
  { name: "the allow flag alone, key set", bypass: true, accepted: true, existing: { fork: false }, outcome: "starts" },
  { name: "a bypass launch where the server turns bypass off", bypass: true, requests: true, effective: effective(false), outcome: "starts" },
  { name: "a bypass launch on a server that does not report permissions", bypass: true, effective: { compatibility: true }, outcome: bypassLine },
  { name: "a bypass launch whose server cannot say", bypass: true, effective: "fails", outcome: unreadLine },
  { name: "a bypass launch that forks", bypass: true, requests: true, existing: { fork: true }, effective: effective(true), outcome: bypassLine },
  // Fix round 2 (coordinator, 17 Dec, class 3): a bypass launch into a session in another folder is decided for that
  // folder, and the start folder is asked too: the stricter answer wins. Where the session's folder turns bypass off, the
  // server there refuses the request with its notice and the Mini starts; where only the start folder turns it off, Mini
  // cannot drop the request and does not start; where both permit it, the warning would show. Mutation: read the start
  // folder only (the first row is refused, the second starts).
  ...[false, true].flatMap((fork): MiniRow[] => [
    {
      name: `a bypass launch into a ${fork ? "fork of a " : ""}session whose folder turns bypass off`,
      bypass: true,
      requests: true,
      existing: { fork, folder: "/projects/other" },
      folders: { "/projects/app": effective(true), "/projects/other": effective(false) },
      outcome: "starts",
    },
    // Round 3 (coordinator, 17 Dec): as in the terminal UI, the request for bypass is dropped there with its notice, and
    // nothing is left to settle.
    {
      name: `a bypass launch into a ${fork ? "fork of a " : ""}session in another folder where only the start folder turns it off`,
      bypass: true,
      requests: true,
      existing: { fork, folder: "/projects/other" },
      folders: { "/projects/app": effective(false), "/projects/other": effective(true) },
      outcome: "starts",
      notice: "turned off where Orbit started",
      settles: false,
    },
    // Added by the gate on 9559d696: what is settled is what the decision left of the request, the launch's next mode
    // without bypass, not the request as the flags gave it. Mutation: settle the flags' request (bypass is settled).
    {
      name: `a bypass then plan launch into a ${fork ? "fork of a " : ""}session elsewhere, only the start folder off`,
      launch: { candidates: ["bypass", "plan"], allowBypass: true, auto: false },
      existing: { fork, folder: "/projects/other" },
      folders: { "/projects/app": effective(false), "/projects/other": effective(true) },
      outcome: "starts",
      notice: "turned off where Orbit started",
      settled: [{ candidates: ["plan"], allowBypass: false, auto: false }],
    },
    {
      name: `a bypass launch into a ${fork ? "fork of a " : ""}session in another folder where both permit it`,
      bypass: true,
      requests: true,
      existing: { fork, folder: "/projects/other" },
      folders: { "/projects/app": effective(true), "/projects/other": effective(true) },
      outcome: bypassLine,
    },
    {
      name: `a bypass launch into a ${fork ? "fork of a " : ""}session in another folder whose folder cannot be read`,
      bypass: true,
      requests: true,
      existing: { fork, folder: "/projects/other" },
      folders: { "/projects/app": effective(false), "/projects/other": "fails" },
      outcome: unreadLine,
    },
    // Added by the test gate: the start folder cannot be read while the session's folder lets a session use bypass.
    // Mutation: decide from the session's folder alone when the start folder's read fails (the row gets the warning's
    // line).
    {
      name: `a bypass launch into a ${fork ? "fork of a " : ""}session in another folder whose start folder cannot be read`,
      bypass: true,
      requests: true,
      existing: { fork, folder: "/projects/other" },
      folders: { "/projects/app": "fails", "/projects/other": effective(true) },
      outcome: unreadLine,
    },
  ]),
]

// Row 25 and fix round 1 (coordinator, 17 Dec): Mini cannot ask. A Mini start that would show the bypass warning, or
// whose mode cannot be read, ends with one line and status 1 before it settles the launch's mode, selects, forks or
// creates a session, or hands the terminal over, unless the person accepted the warning in `orb`; a bad value of the key
// is not acceptance. Mutations: check the session's mode after the target is resolved (every refused row resolves it);
// let a failed read through (the unread rows start); read the configured mode for a launch that asks for a mode (the plan
// row is refused); read the parent's mode for a fork (the fork row is refused); check the flags after `settle` (the
// bypass rows settle).
// Fix round 2 (coordinator, 17 Dec): the same in Mini. While the mode read of the session `-s` names is out, nothing is
// settled, resolved or drawn, so there is no prompt to type into, and the start then ends with the warning's line.
// Mutation: hand the terminal over before the read answers (the order has entries while it is held).
test("a Mini start whose session's mode read is held settles and draws nothing until it answers", async () => {
  const reached = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const order: string[] = []
  const running = mini({
    name: "a held read",
    existing: { fork: false },
    mode: "bypass",
    outcome: bypassLine,
    hold: { reached: () => reached.resolve(), release: release.promise },
    order,
  })
  await reached.promise
  await Bun.sleep(300)
  expect(order).toEqual([])
  release.resolve()
  const run = await running
  expect({ result: run.result, order: run.order, selections: run.selections }).toEqual({
    result: { exitCode: 1 },
    order: [],
    selections: [],
  })
  expect(run.written.stderr).toEqual([expect.stringContaining(bypassLine)])
}, TUI_STALL_LIMIT)

for (const row of miniRows)
  test(`a Mini start that would show the bypass warning ends with one line: ${row.name}`, async () => {
    const run = await mini(row)

    if (row.outcome === "starts") {
      expect({ result: run.result, stderr: run.written.stderr, order: run.order }).toEqual({
        result: { exitCode: 0 },
        stderr: row.notice ? [expect.stringContaining(row.notice)] : [],
        order: [
          ...(row.settles === false || (!row.bypass && !row.requests && !row.launch) ? [] : ["settle"]),
          "target",
          "lifecycle",
        ],
      })
      if (row.settled) expect(run.settled).toEqual(row.settled)
      return
    }
    expect({ result: run.result, order: run.order, stdout: run.written.stdout, selections: run.selections }).toEqual({
      result: { exitCode: 1 },
      order: [],
      stdout: [],
      selections: [],
    })
    expect(run.written.stderr).toHaveLength(1)
    expect(run.written.stderr[0]).toContain(row.outcome)
    expect(run.written.stderr[0]).toEndWith("\n")
  }, TUI_STALL_LIMIT)

// Added by the gate on 9559d696 (§2a.4, class 12): a home the person opens in another folder (`/open`) before the start
// has acted is decided for that folder, whose configured mode can be bypass. Mutations: key a home's decision without
// its folder (it is not decided again, and no warning shows); read the start folder for a create (the configured mode
// of `/work` decides); take the start folder as home's folder (the same).
test("a home opened in another folder before anything is sent is decided for that folder", async () => {
  await using run = await start({
    args: {},
    folders: { "/work": true, "/other": true },
    modes: { "/work": "default", "/other": "bypass" },
    projects: ["/work", "/other"],
  })

  await run.until((frame) => frame.includes("Welcome") && frame.includes("›"), "home")
  await run.setup.flush()
  await Bun.sleep(500)
  await openProject(run, "other")
  const frame = await warned(run)
  expect(frame).toContain("/other")
  run.setup.mockInput.pressEnter()
  await run.setup.waitFor(() => run.setup.renderer.isDestroyed)
  await run.setup.ended
  expect(process.exitCode).toBe(1)
  expect(run.creates).toEqual([])
}, TUI_STALL_LIMIT)

// Added by the gate on 9559d696, forced timing: a decision for a home that was left before it answered decides nothing.
// The read for `/other`, whose configured mode is bypass, is held while the person goes back to `/work`, and answers
// there. Mutation: apply whichever decision answers (the late one shows the warning on the home in `/work`).
test("a decision for a home left before it answered decides nothing", async () => {
  await using run = await start({
    args: {},
    folders: { "/work": true, "/other": true },
    modes: { "/work": "default", "/other": "bypass" },
    projects: ["/work", "/other"],
    holdEffective: "/other",
  })

  await run.until((frame) => frame.includes("Welcome") && frame.includes("›"), "home")
  await run.setup.flush()
  await Bun.sleep(500)
  await openProject(run, "other")
  await run.until(() => run.effectiveHeld.includes("/other"), "the read for /other")
  await openProject(run, "work")
  await run.until((frame) => frame.includes("Welcome") && frame.includes("/work"), "home in /work")
  await run.setup.flush()
  await Bun.sleep(500)
  run.effectiveHold.resolve()
  await run.setup.flush()
  await Bun.sleep(1000)
  await run.until(() => true, "the frame after the late answer")
  expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
}, TUI_STALL_LIMIT)

// Added by the gate on 9559d696: the warning shows once per start, so a person who accepted it on one home is not asked
// again on a home in another folder that would start in bypass. Mutation: forget the acceptance (the second home
// warns).
test("the warning accepted on one home is not shown again on another", async () => {
  await using run = await start({
    args: {},
    folders: { "/work": true, "/other": true },
    modes: { "/work": "bypass", "/other": "bypass" },
    projects: ["/work", "/other"],
  })

  await warned(run)
  run.setup.mockInput.pressArrow("down")
  run.setup.mockInput.pressEnter()
  await run.until((frame) => !frame.includes(accept) && frame.includes("›"), "home after Yes")
  await run.setup.flush()
  await Bun.sleep(500)
  const count = run.frames.length
  await openProject(run, "other")
  await run.until((frame) => frame.includes("Welcome") && frame.includes("/other"), "home in /other")
  await run.setup.flush()
  await Bun.sleep(1000)
  await run.until(() => true, "a frame")
  expect(run.frames.slice(count).some((frame) => frame.includes(accept))).toBe(false)
}, TUI_STALL_LIMIT)

// Added by the gate on 9559d696: once the start has acted on its first session, a home opened later is not decided
// again, so a folder whose configured mode is bypass does not warn there. Mutation: leave the start unacted when it
// opens its session (the home in `/other` warns).
test("a home opened after the start's session is not decided again", async () => {
  await using run = await start({
    args: { sessionID: "ses_root", prompt: "hi" },
    folders: { "/work": true, "/other": true },
    modes: { "/work": "default", "/other": "bypass" },
    projects: ["/work", "/other"],
  })

  await run.until(() => run.prompts.length > 0, "the startup prompt")
  await run.setup.flush()
  await Bun.sleep(500)
  await openProject(run, "other")
  await run.until((frame) => frame.includes("Welcome") && frame.includes("/other"), "home in /other")
  await run.setup.flush()
  await Bun.sleep(1000)
  await run.until(() => true, "a frame")
  expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
}, TUI_STALL_LIMIT)

// Added by the gate on 9559d696: a bypass fork of a session the server does not have says so, as the session view does
// for one it opens. Mutation: drop the notice (no frame shows it).
test("a bypass fork of a session that is not there says so", async () => {
  await using run = await start({ args: { sessionID: "ses_missing", fork: true, mode: bypassLaunch } })

  await warned(run)
  expect(run.frames.some((frame) => frame.includes("Session not found: ses_missing"))).toBe(true)
}, TUI_STALL_LIMIT)

// Added by the gate on 9559d696: an Enter on the empty input of the home a `--continue` start passes through holds
// nothing, so the session it opens still takes its `--prompt`. The read of the latest session is held. Mutation: carry
// whatever was held, empty or not (the session takes the empty input in place of `--prompt`, and nothing is sent).
test("an Enter on the empty input of a home a --continue start passes through leaves --prompt alone", async () => {
  await using run = await start({ args: { continue: true, prompt: "hi" }, holdList: true })

  await run.until((frame) => frame.includes("Session not found: dummy"), "the placeholder's failure")
  await run.until((frame) => frame.includes("Welcome") && frame.includes("›"), "the home the placeholder leaves for")
  run.setup.mockInput.pressEnter()
  await run.setup.flush()
  await Bun.sleep(500)
  expect(run.prompts).toEqual([])
  run.list!.resolve()
  await run.until(() => run.prompts.length > 0, "the startup prompt")
  expect(run.prompts).toEqual(["ses_root"])
}, TUI_STALL_LIMIT)

// Added by the gate on 9559d696 (class 3): where both folders turn bypass off, the server in the session's folder
// refuses the launch's request with its own notice, whichever door the launch comes through, also when it passes
// through a home first. The home a fork or a `--continue` start passes through leaves the launch to that session's
// decision. Mutations: let a home the launch passes through reduce the launch (the fork and held `--continue` rows show
// no server notice); decide a home while the launch's session is still coming (the held `--continue` row, the same).
for (const opens of [
  { name: "-s", args: { sessionID: "ses_root" }, session: "ses_root", held: false },
  { name: "--continue", args: { continue: true }, session: "ses_root", held: false },
  { name: "--continue whose read is held", args: { continue: true }, session: "ses_root", held: true },
  { name: "-s --fork", args: { sessionID: "ses_root", fork: true }, session: "ses_fork", held: false },
])
  test(`a bypass launch into a ${opens.name} session where both folders turn bypass off`, async () => {
    await using run = await start({
      args: { ...opens.args, prompt: "hi", mode: bypassThenEdits },
      sessionFolder: "/other",
      folders: { "/work": false, "/other": false },
      holdList: opens.held,
    })

    if (opens.held) {
      await run.until((frame) => frame.includes("Session not found: dummy"), "the placeholder's failure")
      await run.until((frame) => frame.includes("Welcome") && frame.includes("›"), "the home it leaves for")
      await run.setup.flush()
      await Bun.sleep(1000)
      run.list!.resolve()
    }
    await run.until((frame) => frame.includes("marker-managed"), "the notice")
    await run.until(() => run.prompts.length > 0, "the startup prompt")
    await run.setup.flush()
    await Bun.sleep(300)
    expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
    expect({ prompts: run.prompts, selections: run.server.sets(), mode: run.server.mode(opens.session) }).toEqual({
      prompts: [opens.session],
      selections: [{ mode: "accept-edits", allow_bypass: true }],
      mode: "accept-edits",
    })
  }, TUI_STALL_LIMIT)

// Added by the gate on 9559d696 (class 7): a create whose launch names a mode starts in that mode whatever the folder's
// configured mode, so its start reads nothing that could hold it, and a read that fails does not. Mutation: read the
// folder's configured mode for that create too (the failed read holds the start with "could not read").
test("a launch that names a mode starts from home without a read that could fail", async () => {
  await using run = await start({
    args: { prompt: "hi", mode: { candidates: ["plan"], allowBypass: false, auto: false } },
    down: { effective: true },
  })

  await run.until(() => run.prompts.length > 0, "the startup prompt")
  await run.setup.flush()
  await Bun.sleep(300)
  expect(run.frames.some((frame) => frame.includes("could not read the permission mode"))).toBe(false)
  expect(run.creates.map((create) => create.permission_mode)).toEqual(["plan"])
}, TUI_STALL_LIMIT)

// Added by the gate on 9559d696 (class 3): on a home in another folder, where only the folder the terminal UI started
// in turns bypass off, the launch drops bypass with its notice, and a create there starts in the mode the launch names,
// not in that folder's configured bypass, so no warning shows. Mutation: let the configured mode decide a create whose
// launch names a mode (the home in `/other` warns).
test("a launch that names a mode shows no warning on a home whose configured mode is bypass", async () => {
  await using run = await start({
    args: { mode: { candidates: ["plan"], allowBypass: true, auto: false } },
    folders: { "/work": false, "/other": true },
    modes: { "/other": "bypass" },
    projects: ["/work", "/other"],
  })

  await run.until((frame) => frame.includes("Welcome") && frame.includes("›"), "home")
  await run.setup.flush()
  await Bun.sleep(500)
  await openProject(run, "other")
  await run.until((frame) => frame.includes("turned off where Orbit"), "the notice")
  await run.setup.flush()
  await Bun.sleep(1000)
  const frame = await run.until(() => true, "the home in /other after its decision")
  expect(frame).toContain("plan mode on")
  expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
}, TUI_STALL_LIMIT)

// Added by the gate on 9559d696 (class 3): on a home opened in another folder whose trust read is still out, that
// folder's question comes before the bypass warning, as for any folder in view. The read is held. Mutation: let the
// warning show before the folder in view has been read (it shows on `/other` while its read is held).
test("a home opened in another folder asks about that folder before it warns", async () => {
  await using run = await start({
    args: {},
    folders: { "/work": true, "/other": true },
    modes: { "/other": "bypass" },
    projects: ["/work", "/other"],
    untrustedFolders: ["/other"],
    holdTrust: "/other",
  })

  await run.until((frame) => frame.includes("Welcome") && frame.includes("›"), "home")
  await run.setup.flush()
  await Bun.sleep(500)
  await openProject(run, "other")
  await run.until(() => run.trustHeld.length > 0, "the trust read for /other")
  await run.setup.flush()
  await Bun.sleep(1000)
  await run.until(() => true, "the frame while the read is held")
  expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
  run.trustHold.resolve()
  await run.until((frame) => frame.includes(trustTitle) || frame.includes(accept), "the folder's question")
  expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
}, TUI_STALL_LIMIT)

// Opens the project in `folder` (`/open`, filtered to it) and waits for its home.
async function openProject(run: Awaited<ReturnType<typeof start>>, folder: string) {
  await run.setup.mockInput.typeText("/open")
  run.setup.mockInput.pressEnter()
  await run.until((frame) => frame.includes("Projects"), "the open dialog")
  await run.setup.flush()
  await Bun.sleep(300)
  await run.setup.mockInput.typeText(folder)
  const other = folder === "work" ? "other" : "work"
  await run.until((frame) => frame.includes(`Project /${folder}`) && !frame.includes(`Project /${other}`), "the filter")
  run.setup.mockInput.pressEnter()
  await run.until((frame) => frame.includes("Welcome") && !frame.includes("Projects"), "home")
}
