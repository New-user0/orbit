// clients-ux-20 (§2.1 to §2.5, §2a.1 to §2a.3): the terminal UI's Shift+Tab ring and its mode indicator, in the real app
// (`createAppFixture`) against a server that implements the two permission-mode routes and logs every request
// (`fixture/permission-mode.ts`). The terminal UI never decides the mode: a press asks the server for the next ring slot
// after the latest target, one request at a time, and the indicator shows only what the server confirmed. Every row
// reads the drawn frame (class 14).
import { expect, test } from "bun:test"
import type { TuiInput } from "../../src/app"
import { createAppFixture } from "../fixture/app"
import { tmpdir } from "../fixture/fixture"
import { json } from "../fixture/tui-client"
import { type Mode, modeServer, type ModeServer, sessionRoutes } from "../fixture/permission-mode"
import { TUI_STALL_LIMIT } from "../../../core/test/fixture/runner-stall"

type Shown = Exclude<Mode, "default">

// Orbit's words for each mode (§2.4): the symbol, the label and the short label used when the row is narrow.
const INDICATOR: Record<Shown, { symbol: string; label: string; short: string }> = {
  "accept-edits": { symbol: "⏵⏵", label: "accept edits", short: "accept" },
  plan: { symbol: "⏸", label: "plan mode", short: "plan" },
  bypass: { symbol: "⏵⏵", label: "bypass permissions", short: "bypass" },
  "dont-ask": { symbol: "⏵⏵", label: "don't ask", short: "don't ask" },
  auto: { symbol: "⏵⏵", label: "auto mode", short: "auto" },
}
const full = (mode: Shown) => `${INDICATOR[mode].symbol} ${INDICATOR[mode].label} on`
const short = (mode: Shown) => `${INDICATOR[mode].symbol} ${INDICATOR[mode].short} on`
const HINT = "(shift+tab to cycle)"

/** Whether the frame draws a mode indicator at all, in either form. */
const indicated = (frame: string) =>
  (Object.keys(INDICATOR) as Shown[]).some((mode) => frame.includes(full(mode)) || frame.includes(short(mode)))

/** Whether the frame shows `mode` as the server confirmed it: no indicator for default, else its label. */
const shows = (frame: string, mode: Mode) => (mode === "default" ? !indicated(frame) : frame.includes(full(mode)))

async function open(input: {
  server: ModeServer
  width?: number
  height?: number
  args?: TuiInput["args"]
  config?: Record<string, unknown>
  permissions?: () => object[]
  replies?: string[]
  creates?: Array<Record<string, unknown>>
  prompts?: string[]
  /** Answers config.effective as a server that leaves bypass open does, so a client auto-accept would be in force. */
  bypassOpen?: boolean
}) {
  const state = await tmpdir()
  const routes = sessionRoutes({
    server: input.server,
    permissions: input.permissions,
    replies: input.replies,
    creates: input.creates,
    prompts: input.prompts,
  })
  const setup = await createAppFixture({
    state: state.path,
    width: input.width ?? 120,
    height: input.height ?? 24,
    config: {
      animations: false,
      mouse: false,
      tabs: { mode: "off" },
      session: { sidebar: "hide" },
      keybinds: { "session.new": "f6" },
      ...input.config,
    } as never,
    args: input.args ?? { sessionID: "ses_root" },
    fetch: async (url, request) => {
      if (input.bypassOpen && url.pathname === "/api/config/effective")
        return json({
          compatibility: true,
          plugins: {},
          hooks: { disabled: false, managed_only: false },
          permissions: { bypass: true, always: true },
        })
      return routes(url, request)
    },
  })
  input.server.attach((event) => setup.events.emit(event))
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
  await until((frame) => frame.includes("Model") && frame.includes("›"), "the prompt")
  return {
    setup,
    until,
    async press() {
      setup.mockInput.pressTab({ shift: true })
      await Bun.sleep(0)
      await setup.renderOnce()
    },
    async [Symbol.asyncDispose]() {
      await setup[Symbol.asyncDispose]()
      await state[Symbol.asyncDispose]()
    },
  }
}

/** Resolves `reached`, or fails naming `what` when the terminal UI never gets there. */
async function reach(reached: Promise<void>, what: string, limit = 10_000) {
  const timer = Promise.withResolvers<never>()
  const handle = setTimeout(() => timer.reject(new Error(`the terminal UI never ${what}`)), limit)
  try {
    await Promise.race([reached, timer.promise])
  } finally {
    clearTimeout(handle)
  }
}

// T1 (§5.0 row 3), the plan slot (§2.5, C7): from default with agent build, Shift+Tab twice gives plan, and the server
// switches the agent to plan; once more (bypass not available) gives default and agent build. The terminal UI draws
// what the server confirmed and the agent the events name, and `agent.cycle` has no key, so its footer hint is gone.
// Mutation: compute the next slot in the terminal UI from the agent; or cycle the agent on Shift+Tab, as the base does.
test("plan restores agent", async () => {
  const server = modeServer()
  await using app = await open({ server })
  await app.until((frame) => frame.includes("Build ·"), "agent build")
  expect(app.setup.captureCharFrame()).not.toContain("shift+tab agents")

  await app.press()
  await app.until((frame) => frame.includes(full("accept-edits")), "accept edits")
  await app.press()
  const planned = await app.until(
    (frame) => frame.includes(full("plan")) && frame.includes("Plan ·"),
    "plan mode with agent plan",
  )
  expect(planned).not.toContain(full("accept-edits"))
  expect(server.agent()).toBe("plan")

  await app.press()
  const back = await app.until(
    (frame) => !indicated(frame) && frame.includes("Build ·"),
    "default with agent build and no indicator",
  )
  expect(back).not.toContain("plan mode")
  expect(server.sets()).toEqual([{ mode: "accept-edits" }, { mode: "plan" }, { mode: "default" }])
  expect(server.mode()).toBe("default")
  expect(server.agent()).toBe("build")
})

// T2 (§5.0 rows 4 and 5, D1): the ring follows `available`. Bypass and auto are slots only while the server lists them;
// don't-ask and auto go to default. No ring request ever carries `allow_bypass` (C5, class 8). Mutation: always include
// bypass, and the first row selects bypass after plan; send `allow_bypass` with a ring press.
const RING: Array<{ name: string; start: Mode; bypass?: boolean; auto?: boolean; steps: Mode[] }> = [
  { name: "without bypass", start: "default", steps: ["accept-edits", "plan", "default"] },
  { name: "with bypass", start: "default", bypass: true, steps: ["accept-edits", "plan", "bypass", "default"] },
  {
    name: "with bypass and auto",
    start: "default",
    bypass: true,
    auto: true,
    steps: ["accept-edits", "plan", "bypass", "auto", "default"],
  },
  { name: "from don't ask", start: "dont-ask", steps: ["default"] },
  { name: "from auto", start: "auto", auto: true, steps: ["default"] },
]

for (const row of RING)
  test(`the ring follows availability: ${row.name}`, async () => {
    const server = modeServer({ mode: row.start, bypass: row.bypass, auto: row.auto })
    await using app = await open({ server })
    await app.until((frame) => shows(frame, row.start), `the starting mode ${row.start}`)
    for (const [index, mode] of row.steps.entries()) {
      await app.press()
      await app.until(
        (frame) => server.sets().length === index + 1 && server.mode() === mode && shows(frame, mode),
        `${mode} after press ${index + 1}`,
      )
    }
    expect(server.sets()).toEqual(row.steps.map((mode) => ({ mode })))
    expect(server.sets().filter((body) => "allow_bypass" in body)).toEqual([])
  })

// T2, the launch row (§2.2, §2a.3, C5): the allow flag (`--allow-dangerously-skip-permissions`, resolved by
// clients-ux-19's `requested`) makes bypass available once, on the first session the terminal UI creates, and never
// through the ring. Mutation: send it with every create; send it with a ring press.
test("the ring follows availability: a launch with the allow flag sends it once, on the first create", async () => {
  const server = modeServer({ sessions: [] })
  const creates: Array<Record<string, unknown>> = []
  const prompts: string[] = []
  await using app = await open({
    server,
    creates,
    prompts,
    args: { mode: { candidates: [], allowBypass: true, auto: false } } as TuiInput["args"],
  })
  await app.setup.mockInput.typeText("hello")
  app.setup.mockInput.pressEnter()
  await app.until(() => prompts.length === 1, "the first prompt")
  await app.press()
  await app.until(() => server.sets().length === 1, "a ring press")
  app.setup.mockInput.pressKey("F6")
  await app.setup.renderOnce()
  await app.setup.mockInput.typeText("again")
  app.setup.mockInput.pressEnter()
  await app.until(() => prompts.length === 2, "the second prompt")
  expect(creates.map((body) => body.allow_bypass)).toEqual([true, undefined])
  expect(creates.map((body) => body.permission_mode)).toEqual([undefined, undefined])
  expect(server.sets().filter((body) => "allow_bypass" in body)).toEqual([])
})

// T3 (§5.0 row 6, §2.4, D3): the indicator is drawn for every mode that is not default and never dropped. At 40
// columns the label is short and the agent is cut first; the hint goes before the label shrinks, so it shows at 120 only.
// Mutation: restore "dropped first when narrow" (the indicator is the first candidate to go).
for (const width of [40, 80, 120])
  for (const mode of Object.keys(INDICATOR) as Shown[])
    test(`the indicator is drawn and never dropped: ${mode} at ${width} columns`, async () => {
      const server = modeServer({ mode, bypass: mode === "bypass", auto: mode === "auto" })
      await using app = await open({ server, width })
      const frame = await app.until(
        (frame) => frame.includes(width === 40 ? short(mode) : full(mode)),
        `${mode}'s label at ${width} columns`,
      )
      expect([mode, width, frame.includes(HINT)]).toEqual([mode, width, width === 120])
      if (width === 40) expect([mode, frame.includes("Build")]).toEqual([mode, false])
    })

// T4, forced timing (§5.0 row 7, §2a.1 steps 3 to 6): the server holds the first selection; a second press while it is
// in flight advances a pending target from that target, and the pending target is sent once when the answer comes.
// Two fast presses from default end at plan, never at accept-edits twice. Mutation: compute the second target from the
// stale state (two accept-edits); send the second press at once (two selections in flight).
test("two fast presses end two slots on, and a refusal is shown: two presses while the first selection is held", async () => {
  const server = modeServer()
  await using app = await open({ server })
  await app.until((frame) => frame.includes("Build ·"), "agent build")
  const held = server.holdNextSet()
  await app.press()
  await reach(held.reached, "sent the first selection")
  await app.press()
  await Bun.sleep(100)
  // Only one selection is ever in flight.
  expect(server.sets()).toEqual([{ mode: "accept-edits" }])
  held.release()
  await app.until(
    (frame) => server.sets().length === 2 && frame.includes(full("plan")),
    "plan after the pending target was sent",
  )
  await Bun.sleep(200)
  expect(server.sets()).toEqual([{ mode: "accept-edits" }, { mode: "plan" }])
  expect(server.mode()).toBe("plan")
})

// T4, the refusal rows (§5.0 row 8, §2a.1 step 7, classes 7, 9 and 13): the server refuses the selection with a typed
// error whose message carries a control sequence. One toast shows the server's message written out, the state is read
// again, and the ring stays where the server says. Mutation: drop the read after a refusal; draw the message raw.
for (const refusal of [
  { status: 403 as const, tag: "PermissionModeForbiddenError", reason: "managed" },
  { status: 400 as const, tag: "PermissionModeUnavailableError", reason: "environment" },
])
  test(`two fast presses end two slots on, and a refusal is shown: ${refusal.status} ${refusal.tag}`, async () => {
    const server = modeServer()
    await using app = await open({ server })
    await app.until((frame) => frame.includes("Build ·") && server.gets() > 0, "the first read")
    const reads = server.gets()
    server.refuseNextSet({ ...refusal, message: "Refused by marker-policy \x1b]0;x\x07 here" })
    await app.press()
    const frame = await app.until(
      (frame) => frame.includes("marker-policy") && server.gets() > reads,
      "the refusal toast and a fresh read",
    )
    expect(frame).toContain("\\x1b]0;x\\x07")
    expect(frame.split("marker-policy").length - 1).toBe(1)
    expect(indicated(frame)).toBe(false)
    expect(server.sets()).toEqual([{ mode: "accept-edits" }])
  })

// T5 (§5.0 row 9, §2.1, class 7): a server without the mode routes (404) turns the ring off. One toast says so, a press
// sends nothing, and a question is drawn and never answered on the person's behalf, even where the server leaves bypass
// open and the person asked for auto-accept. Mutation: send a selection anyway; answer the question.
test("an older server turns the ring off and answers nothing", async () => {
  const server = modeServer({ missing: true })
  const pending: object[] = []
  const replies: string[] = []
  await using app = await open({
    server,
    replies,
    permissions: () => pending,
    bypassOpen: true,
    config: { session: { permissions: "autoaccept" } },
    args: { sessionID: "ses_root", auto: true } as TuiInput["args"],
  })
  await app.until((frame) => /cannot change permission modes/i.test(frame), "the toast for an older server")
  const before = server.requests.length
  await app.press()
  await app.press()
  await Bun.sleep(300)
  expect(server.sets()).toEqual([])
  expect(server.requests.length).toBe(before)
  expect(indicated(await app.until(() => true, "a frame"))).toBe(false)

  const question = { id: "per_old", sessionID: "ses_root", action: "Bash", resources: ["echo hi"], save: ["echo *"] }
  pending.push(question)
  app.setup.events.emit({ id: "evt_asked", created: 3, type: "permission.asked", data: question } as never)
  await app.until((frame) => frame.includes("Allow once"), "the question drawn as a prompt")
  await Bun.sleep(300)
  expect(replies).toEqual([])

  // One toast for the session: a later read that fails again does not repeat it.
  await app.until((frame) => !/cannot change permission modes/i.test(frame), "the toast to go", 20_000)
  app.setup.events.emit({ id: "evt_config", created: 4, type: "config.updated", data: {} } as never)
  await app.until(() => server.requests.length > before, "a fresh read")
  await Bun.sleep(500)
  expect(/cannot change permission modes/i.test(await app.until(() => true, "a frame"))).toBe(false)
}, TUI_STALL_LIMIT)

// T14, forced timing (§5.0 row 16, §2a.2 step 2): another client selects accept-edits while the terminal UI's first read
// is held, so that read answers default after the event was published. The event schedules a fresh read, reads run one
// at a time and the last answer wins: the final state is the event's. Mutation: apply only the first read's answer;
// drop events that arrive while a read is in flight.
test("a mode event that arrives before the first read is not lost", async () => {
  const server = modeServer()
  const held = server.holdNextGet()
  await using state = await tmpdir()
  const routes = sessionRoutes({ server })
  await using setup = await createAppFixture({
    state: state.path,
    width: 120,
    height: 24,
    config: { animations: false, mouse: false, tabs: { mode: "off" }, session: { sidebar: "hide" } },
    args: { sessionID: "ses_root" },
    fetch: routes,
  })
  server.attach((event) => setup.events.emit(event))
  await setup.ready
  await reach(held.reached, "read the permission mode")
  server.select("ses_root", "accept-edits")
  await Bun.sleep(50)
  held.release()
  const started = Date.now()
  while (true) {
    await setup.renderOnce()
    const frame = setup.captureCharFrame()
    if (frame.includes(full("accept-edits"))) break
    if (Date.now() - started > 15_000) throw new Error(`the event's mode never showed:\n${frame}`)
    await Bun.sleep(10)
  }
  expect(server.gets()).toBeGreaterThanOrEqual(2)
})

// T17 (§5.0 row 18, §2.1): the server's `ModeState.notice` (the configured mode that could not be used) is shown once
// for the session, as a toast, however often the state is read again. Mutation: show it on every read; never show it.
test("a start-mode notice is shown once", async () => {
  const notice = "The configured marker-notice mode could not be used here, so this session started in default."
  const server = modeServer({ notice })
  await using app = await open({ server })
  await app.until((frame) => frame.includes("marker-notice"), "the notice")
  await app.until((frame) => !frame.includes("marker-notice"), "the toast to go", 20_000)
  const reads = server.gets()
  app.setup.events.emit({ id: "evt_config", created: 4, type: "config.updated", data: {} } as never)
  app.setup.events.emit({ id: "evt_connected_again", created: 5, type: "server.connected", data: {} } as never)
  await app.until(() => server.gets() > reads, "a fresh read")
  await Bun.sleep(500)
  expect(await app.until(() => true, "a frame")).not.toContain("marker-notice")
}, TUI_STALL_LIMIT)

test("a press before the first mode read waits for the answer", async () => {
  const server = modeServer()
  const held = server.holdNextGet()
  await using app = await open({ server })
  await reach(held.reached, "started the first read")
  await app.press()
  expect(server.sets()).toEqual([])
  held.release()
  await app.until((frame) => frame.includes(full("accept-edits")), "accept edits after the read")
  expect(server.sets()).toEqual([{ mode: "accept-edits" }])
})

test("Shift+Tab belongs to a pending permission question until it is answered", async () => {
  const server = modeServer()
  const question = { id: "per_wait", sessionID: "ses_root", action: "Bash", resources: ["echo hi"], save: ["echo *"] }
  const pending: object[] = []
  await using app = await open({ server, permissions: () => pending })
  pending.push(question)
  app.setup.events.emit({ id: "evt_question", created: 3, type: "permission.asked", data: question })
  await app.until((frame) => frame.includes("Allow once"), "the permission question")
  await app.press()
  await app.setup.flush()
  expect(server.sets()).toEqual([])
  pending.pop()
  app.setup.events.emit({
    id: "evt_reply",
    created: 4,
    type: "permission.replied",
    data: { sessionID: question.sessionID, requestID: question.id, reply: "once" },
  })
  await app.until((frame) => !frame.includes("Allow once") && frame.includes("›"), "the prompt to return")
  await app.press()
  await app.until((frame) => frame.includes(full("accept-edits")), "the next ring slot")
  expect(server.sets()).toEqual([{ mode: "accept-edits" }])
})
