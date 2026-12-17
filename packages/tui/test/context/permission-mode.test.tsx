// clients-ux-20 (§2.1 to §2.5, §2a.1 to §2a.3): the terminal UI's Shift+Tab ring and its mode indicator, in the real app
// (`createAppFixture`) against a server that implements the two permission-mode routes and logs every request
// (`fixture/permission-mode.ts`). At home the choice belongs to the next create. In a session the indicator follows
// the server's answer. Every row reads the drawn frame (class 14).
import { expect, test } from "bun:test"
import type { TuiInput } from "../../src/app"
import { createAppFixture } from "../fixture/app"
import { tmpdir } from "../fixture/fixture"
import { json } from "../fixture/tui-client"
import { location, type Mode, modeServer, type ModeServer, sessionRoutes } from "../fixture/permission-mode"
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
// A refusal's message as a server sends it, with a control sequence (class 9), and the line Orbit shows for a refusal
// whose message it cannot read (class 7).
const POLICY = "Refused by marker-policy \x1b]0;x\x07 here"
const REFUSED = "The server refused this permission mode."

/** Whether the frame draws a mode indicator at all, in either form. */
const indicated = (frame: string) =>
  (Object.keys(INDICATOR) as Shown[]).some((mode) => frame.includes(full(mode)) || frame.includes(short(mode)))

/** Whether the frame shows `mode` as the server confirmed it: no indicator for default, else its label. */
const shows = (frame: string, mode: Mode) => (mode === "default" ? !indicated(frame) : frame.includes(full(mode)))

// "missing" answers without `permissions`, as an older server does; the fixture's own answer reports a default start.
type Effective = { bypass?: boolean; mode?: Mode; bypass_reason?: unknown } | "failed" | "missing"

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
  /**
   * What `config.effective` answers about permissions, or a function that says it at each read. `bypass_reason` can be
   * any value, as a newer server could send.
   */
  effective?: Effective | (() => Effective)
  refuseCreate?: Parameters<typeof sessionRoutes>[0]["refuseCreate"]
  /** The sessions the server lists; the session in view by default. */
  sessions?: string[]
  /** Sessions that run under another (subagents), by their parent. */
  parents?: Record<string, string>
  /** Holds a request until the promise it returns settles. */
  gate?: (url: URL, request: Request) => Promise<void> | undefined
}) {
  const state = await tmpdir()
  const routes = sessionRoutes({
    server: input.server,
    sessions: input.sessions,
    parents: input.parents,
    permissions: input.permissions,
    replies: input.replies,
    creates: input.creates,
    refuseCreate: input.refuseCreate,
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
      // These rows are about the ring: the warning before a bypass start was accepted (dialog-bypass.test.tsx pins it).
      session: { sidebar: "hide", bypass_accepted: true },
      keybinds: { "session.new": "f6" },
      ...input.config,
    } as never,
    args: input.args ?? { sessionID: "ses_root" },
    fetch: async (url, request) => {
      await input.gate?.(url, request)
      const effective = typeof input.effective === "function" ? input.effective() : input.effective
      if (effective && url.pathname === "/api/config/effective") {
        if (effective === "failed") return json({ message: "unavailable" }, { status: 503 })
        if (effective === "missing")
          return json({ compatibility: true, plugins: {}, hooks: { disabled: false, managed_only: false } })
        return json({
          compatibility: true,
          plugins: {},
          hooks: { disabled: false, managed_only: false },
          permissions: { ...effective, always: true },
        })
      }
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
// again, and the ring stays where the server says. The last row is a newer server's refusal whose message is not a
// string (class 7, redesign round 3, B6): the generic line stands for it, and the next press is sent. Mutation: drop the
// read after a refusal; draw the message raw; hand the message to `plain` undecoded (the last row throws, no toast).
for (const refusal of [
  { status: 403 as const, tag: "PermissionModeForbiddenError", reason: "managed", message: POLICY, shown: "marker-policy" },
  { status: 400 as const, tag: "PermissionModeUnavailableError", reason: "environment", message: POLICY, shown: "marker-policy" },
  { status: 403 as const, tag: "PermissionModeForbiddenError", reason: "managed", message: 42 as never, shown: REFUSED },
])
  test(`two fast presses end two slots on, and a refusal is shown: ${refusal.status} ${refusal.tag} ${typeof refusal.message}`, async () => {
    const server = modeServer()
    await using app = await open({ server })
    await app.until((frame) => frame.includes("Build ·") && server.gets() > 0, "the first read")
    const reads = server.gets()
    server.refuseNextSet(refusal)
    await app.press()
    const frame = await app.until(
      (frame) => frame.includes(refusal.shown) && server.gets() > reads,
      "the refusal toast and a fresh read",
    )
    if (refusal.message === POLICY) expect(frame).toContain("\\x1b]0;x\\x07")
    expect(frame.split(refusal.shown).length - 1).toBe(1)
    expect(indicated(frame)).toBe(false)
    expect(server.sets()).toEqual([{ mode: "accept-edits" }])
    await app.press()
    await app.until((frame) => frame.includes(full("accept-edits")), "the next press")
  })

// T5 (§5.0 row 9, §2.1, class 7): a server without the mode routes (404) turns the ring off. One toast says so, a press
// sends nothing, and a question is drawn and never answered on the person's behalf, even where the server leaves bypass
// open and the person asked for auto-accept. Mutation: send a selection anyway; answer the question.
test("an older server turns the ring off and answers nothing", async () => {
  const server = modeServer({ missing: true })
  const prompts: string[] = []
  const pending: object[] = []
  const replies: string[] = []
  await using app = await open({
    server,
    replies,
    permissions: () => pending,
    effective: { bypass: true },
    prompts,
    config: { session: { permissions: "autoaccept", bypass_accepted: true } },
    args: {
      sessionID: "ses_root",
      prompt: "wait for bypass",
      mode: { candidates: ["bypass"], allowBypass: true, auto: true },
    },
  })
  await app.until((frame) => /cannot change permission modes/i.test(frame), "the toast for an older server")
  const before = server.requests.length
  await app.press()
  await app.press()
  await Bun.sleep(300)
  expect(server.sets()).toEqual([])
  expect(server.requests.length).toBe(before)
  expect(prompts).toEqual([])
  expect(app.setup.renderer.currentFocusedEditor?.plainText).toBe("wait for bypass")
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
  expect(server.sets()).toEqual([])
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

// Rows the test gate added (clients-ux-20-p1): each fails under a mutation of the ring that no row above fails under.

const PLAN_LAUNCH = { candidates: ["plan"], allowBypass: false, auto: false } as const

// §2a.1 steps 3, 4 and 6: presses while a selection is in flight advance the pending target from the pending target
// itself. Four presses from default come back round to the slot in flight, so nothing is sent after it. Mutations:
// advance from the target in flight (plan follows); send a pending target that equals the answer.
test("presses that come back round to the slot in flight send nothing more", async () => {
  const server = modeServer()
  await using app = await open({ server })
  await app.until((frame) => frame.includes("Build ·") && server.gets() > 0, "the first read")
  const held = server.holdNextSet()
  await app.press()
  await reach(held.reached, "sent the first selection")
  for (let press = 2; press <= 4; press++) await app.press()
  held.release()
  await app.until((frame) => frame.includes(full("accept-edits")), "accept edits")
  await Bun.sleep(200)
  expect(server.sets()).toEqual([{ mode: "accept-edits" }])
})

// §2a.1 step 7: a refusal clears the pending target, so the next press starts from what the server says. Mutation: keep
// the pending target (the next press sends the slot after it).
test("a refusal drops the press waiting behind it", async () => {
  const server = modeServer()
  await using app = await open({ server })
  await app.until((frame) => frame.includes("Build ·") && server.gets() > 0, "the first read")
  const held = server.holdNextSet()
  server.refuseNextSet({ status: 403, tag: "PermissionModeForbiddenError", reason: "managed", message: "marker-refused" })
  await app.press()
  await reach(held.reached, "sent the first selection")
  await app.press()
  const reads = server.gets()
  held.release()
  await app.until((frame) => frame.includes("marker-refused") && server.gets() > reads, "the refusal and a fresh read")
  await app.press()
  await app.until(() => server.sets().length === 2, "the next press")
  expect(server.sets()).toEqual([{ mode: "accept-edits" }, { mode: "accept-edits" }])
})

// §2a.1 step 7 for a launch (§2a.3): a press made while the launch's selection is in flight waits for the state, and a
// refusal of that selection drops it, so the ring stays where the server says. Mutation: keep the press.
test("a press while the launch's selection is refused is dropped", async () => {
  const server = modeServer()
  const held = server.holdNextSet()
  server.refuseNextSet({ status: 403, tag: "PermissionModeForbiddenError", reason: "not_allowed", message: "marker-refused" })
  await using app = await open({ server, args: { sessionID: "ses_root", mode: PLAN_LAUNCH } as TuiInput["args"] })
  await reach(held.reached, "sent the launch's selection")
  await app.press()
  const reads = server.gets()
  held.release()
  await app.until((frame) => frame.includes("marker-refused") && server.gets() > reads, "the refusal and a fresh read")
  await Bun.sleep(200)
  expect(server.sets()).toEqual([{ mode: "plan" }])
})

// §2a.3 step 2 for an open (class 7, redesign round 3, B7): a launch's bypass candidate that the server refuses by
// managed policy is told once and the next candidate is sent; a newer server's message that is not a string gets the
// generic line. Mutation: hand the message to `plain` undecoded, and the last row turns the ring off ("cannot change
// permission modes") instead of sending plan.
for (const row of [
  { message: "marker-managed", shown: "marker-managed" },
  { message: 42 as unknown as string, shown: REFUSED },
])
  test(`a managed refusal of the launch's bypass on open sends the next candidate: a ${typeof row.message} message`, async () => {
    const server = modeServer()
    server.refuseNextSet({ status: 403, tag: "PermissionModeForbiddenError", reason: "managed", message: row.message })
    await using app = await open({
      server,
      args: { sessionID: "ses_root", mode: { candidates: ["bypass", "plan"], allowBypass: true, auto: true } } as TuiInput["args"],
    })
    const frame = await app.until(
      (frame) => frame.includes(row.shown) && frame.includes(full("plan")),
      "the refusal and plan",
    )
    expect(frame).not.toMatch(/cannot change permission modes/i)
    expect(frame.split(row.shown).length - 1).toBe(1)
    expect(server.sets()).toEqual([
      { mode: "bypass", allow_bypass: true },
      { mode: "plan", allow_bypass: true },
    ])
  })

// §2a.1 steps 2 to 4: every press made before the first read is applied once the state is known, as presses made then
// would be: three presses from default end at default with two selections, the first and the last. Mutation: apply one
// press for each answer (three selections).
test("three presses before the first mode read apply as fast presses do", async () => {
  const server = modeServer()
  const held = server.holdNextGet()
  await using app = await open({ server })
  await reach(held.reached, "started the first read")
  for (let press = 1; press <= 3; press++) await app.press()
  held.release()
  await app.until(() => server.sets().length === 2 && server.mode() === "default", "default after the read")
  await Bun.sleep(200)
  expect(server.sets()).toEqual([{ mode: "accept-edits" }, { mode: "default" }])
})

// §2.1 and §2a.2 step 3 (class 7): a selection that fails without a typed refusal leaves the state unknown, with the
// one toast, and the ring off. Mutation: keep the last state.
test("a selection that fails without a typed refusal turns the ring off", async () => {
  const server = modeServer({ mode: "accept-edits" })
  await using app = await open({ server })
  await app.until((frame) => frame.includes(full("accept-edits")), "accept edits")
  server.refuseNextSet({ status: 500 as never, tag: "InternalServerError", reason: "internal", message: "marker-internal" })
  await app.press()
  const frame = await app.until((frame) => /cannot change permission modes/i.test(frame), "the toast")
  expect(indicated(frame)).toBe(false)
})

// §2a.2 step 3: an answer to a selection that cannot be read leaves the state unknown, and a press waiting behind it is
// not sent. Mutation: send it while the state is unknown.
test("a press waiting behind an answer that cannot be read is not sent", async () => {
  const server = modeServer()
  await using app = await open({ server })
  await app.until((frame) => frame.includes("Build ·") && server.gets() > 0, "the first read")
  const held = server.holdNextSet()
  server.answerNextSet({ mode: "accept-edits" })
  await app.press()
  await reach(held.reached, "sent the first selection")
  await app.press()
  held.release()
  await app.until((frame) => /cannot change permission modes/i.test(frame), "the toast")
  await Bun.sleep(200)
  expect(server.sets()).toEqual([{ mode: "accept-edits" }])
})

// T17 with a line break (§2a.2 step 4, class 9): the notice reaches the toast through `plain`, which writes the break
// out. Mutation: show it raw.
test("a start-mode notice is written out", async () => {
  const server = modeServer({ notice: "marker-notice\nnext line" })
  await using app = await open({ server })
  const frame = await app.until((frame) => frame.includes("marker-notice"), "the notice")
  expect(frame).toContain("marker-notice\\nnext line")
})

// §2.1: leaving a session for home clears the indicator, and nothing of the session's state is drawn there. Mutations:
// keep the session's state when no session is in view; keep the last state until the next read.
test("the indicator leaves with the session", async () => {
  const server = modeServer({ mode: "plan" })
  await using app = await open({ server })
  await app.until((frame) => frame.includes(full("plan")), "plan")
  app.setup.mockInput.pressKey("F6")
  await app.until((frame) => frame.includes("›") && !indicated(frame), "no indicator at home")
})

// §2.1 and §2a.1 step 6: leaving a session while a selection is in flight drops its answer and the press waiting behind
// it. Mutations: let a closed view draw its answer; send its pending press; leave the old view open.
test("leaving a session drops its selection in flight", async () => {
  const server = modeServer()
  await using app = await open({ server })
  await app.until((frame) => frame.includes("Build ·") && server.gets() > 0, "the first read")
  const held = server.holdNextSet()
  await app.press()
  await reach(held.reached, "sent the first selection")
  await app.press()
  app.setup.mockInput.pressKey("F6")
  await app.setup.renderOnce()
  held.release()
  await Bun.sleep(300)
  expect(indicated(await app.until(() => true, "a frame"))).toBe(false)
  expect(server.sets()).toEqual([{ mode: "accept-edits" }])
})

// §2a.2 and §2a.3: reads a session left still had queued, and the launch selection its first read would lead to, are
// dropped. Mutations: start a queued read after leaving; select the launch's mode after leaving.
test("leaving a session drops the reads and the launch selection it was waiting on", async () => {
  const server = modeServer()
  const held = server.holdNextGet()
  const prompts: string[] = []
  await using app = await open({ server, prompts, args: { sessionID: "ses_root", mode: PLAN_LAUNCH } as TuiInput["args"] })
  await reach(held.reached, "started the launch's read")
  app.setup.events.emit({ id: "evt_config", created: 9, type: "config.updated", data: {} } as never)
  app.setup.mockInput.pressKey("F6")
  await app.setup.renderOnce()
  held.release()
  await app.setup.mockInput.typeText("hello")
  app.setup.mockInput.pressEnter()
  await app.until(() => prompts.length === 1, "the new session's prompt")
  await Bun.sleep(200)
  expect(server.sets()).toEqual([])
  expect(server.requests.filter((item) => item.method === "GET" && item.path === "/api/session/ses_root/permission-mode")).toHaveLength(1)
})

// §2a.1 step 2: a press waiting for a session's first read belongs to that session; a new session does not inherit it.
// Mutation: carry the press over.
test("a press waiting for a read is dropped when the session changes", async () => {
  const server = modeServer()
  const held = server.holdNextGet()
  const prompts: string[] = []
  await using app = await open({ server, prompts })
  await reach(held.reached, "started the first read")
  await app.press()
  app.setup.mockInput.pressKey("F6")
  await app.setup.renderOnce()
  held.release()
  await app.setup.mockInput.typeText("hello")
  app.setup.mockInput.pressEnter()
  await app.until(() => prompts.length === 1 && server.gets() >= 2, "the new session's read")
  await Bun.sleep(200)
  expect(server.sets()).toEqual([])
})

// §2a.2 step 1: a reconnect reads the mode again. Mutation: read only on mount and config changes.
test("a reconnect reads the mode again", async () => {
  const server = modeServer()
  await using app = await open({ server })
  await app.until((frame) => frame.includes("Build ·") && server.gets() > 0, "the first read")
  // The change publishes nothing the terminal UI sees: only the reconnect can bring it.
  server.attach(() => {})
  server.select("ses_root", "accept-edits")
  app.setup.events.emit({ id: "evt_connected_again", created: 9, type: "server.connected", data: {} } as never)
  await app.until((frame) => frame.includes(full("accept-edits")), "the mode after the reconnect")
})

test("the mode fixture refuses a selection sent directly to a child", async () => {
  const server = modeServer({ roots: { ses_child: "ses_root" } })
  const url = new URL("http://orbit.test/api/session/ses_child/permission-mode")
  const response = await server.handle(url, new Request(url, { method: "POST", body: JSON.stringify({ mode: "plan" }) }))
  expect(response?.status).toBe(400)
  expect(await response?.json()).toMatchObject({
    _tag: "InvalidRequestError",
    kind: "child_session",
    message: expect.stringContaining("ses_root"),
  })
  expect(server.mode()).toBe("default")
})

// §2.2 (clients-ux-18 D4): the target is the state's root, for a press and for a launch, when the session in view is
// under another. Mutations: select the session in view instead of the root, for either.
for (const launch of [false, true])
  test(`a session under another selects its root: ${launch ? "the launch" : "a press"}`, async () => {
    const server = modeServer({ roots: { ses_child: "ses_root" } })
    await using app = await open({
      server,
      sessions: ["ses_root", "ses_child"],
      args: { sessionID: "ses_child", ...(launch ? { mode: PLAN_LAUNCH } : {}) } as TuiInput["args"],
    })
    if (!launch) {
      await app.until((frame) => frame.includes("Build ·") && server.gets() > 0, "the first read")
      await app.press()
    }
    await app.until((frame) => frame.includes(full(launch ? "plan" : "accept-edits")), "the root's new mode")
    expect(server.requests.filter((item) => item.method === "POST").map((item) => item.path)).toEqual([
      "/api/session/ses_root/permission-mode",
    ])
  })

test("a child view follows a mode event on its root", async () => {
  const server = modeServer({ roots: { ses_child: "ses_root" }, mode: "accept-edits" })
  await using app = await open({
    server,
    sessions: ["ses_root", "ses_child"],
    args: { sessionID: "ses_child" },
  })
  await app.until((frame) => frame.includes(full("accept-edits")), "the child's first read")
  const reads = server.gets()
  server.select("ses_root", "plan")
  await app.until((frame) => frame.includes(full("plan")), "plan after the root event")
  expect(server.gets()).toBeGreaterThan(reads)
  expect(server.sets()).toEqual([])
})

// §2.1 for an optimistic create: a session whose create answers after the person left it is not read, and its mode is
// not drawn where they went. Mutation: read it whatever is in view.
test("a session created after the person left it is not read", async () => {
  const server = modeServer({ sessions: [] })
  const creates: Array<Record<string, unknown>> = []
  const created = Promise.withResolvers<void>()
  const reached = Promise.withResolvers<void>()
  await using app = await open({
    server,
    creates,
    args: { mode: PLAN_LAUNCH } as TuiInput["args"],
    gate: (url, request) => {
      if (url.pathname !== "/api/session" || request.method !== "POST") return
      reached.resolve()
      return created.promise
    },
  })
  await app.setup.mockInput.typeText("hello")
  app.setup.mockInput.pressEnter()
  await reach(reached.promise, "sent the create")
  app.setup.mockInput.pressKey("F6")
  await app.setup.renderOnce()
  created.resolve()
  await app.until(() => creates.length === 1, "the create")
  await Bun.sleep(300)
  const id = String(creates[0]!.id)
  expect(server.requests.filter((item) => item.path === `/api/session/${id}/permission-mode`)).toEqual([])
  expect(indicated(await app.until(() => true, "a frame"))).toBe(false)
})

// §2a.3 for `--continue`: the launch's request waits for the session the launch continues, not the placeholder route
// shown while it is found. Mutation: treat the placeholder as the first session (its read fails and uses the request).
test("a continued session gets the launch's mode", async () => {
  const server = modeServer()
  await using app = await open({ server, args: { continue: true, mode: PLAN_LAUNCH } as TuiInput["args"] })
  const frame = await app.until((frame) => frame.includes(full("plan")), "plan on the continued session")
  expect(frame).not.toMatch(/cannot change permission modes/i)
  expect(server.sets()).toEqual([{ mode: "plan" }])
})

test("Shift+Tab at home, then the first prompt, creates the session in that mode", async () => {
  const server = modeServer({ sessions: [] })
  const creates: Array<Record<string, unknown>> = []
  const prompts: string[] = []
  await using app = await open({ server, creates, prompts, args: {}, effective: { bypass: false } })
  expect(indicated(app.setup.captureCharFrame())).toBe(false)
  await app.press()
  await app.until((frame) => frame.includes(full("accept-edits")), "accept edits at home")
  await app.press()
  await app.until((frame) => frame.includes(full("plan")), "plan at home")
  expect(creates).toEqual([])
  expect(server.requests).toEqual([])
  await app.setup.mockInput.typeText("hello")
  app.setup.mockInput.pressEnter()
  await app.until((frame) => prompts.length === 1 && server.gets() > 0 && frame.includes(full("plan")), "plan in the session")
  expect(creates).toHaveLength(1)
  expect(creates[0]).toMatchObject({ permission_mode: "plan", id: prompts[0] })
  expect(creates[0]).not.toHaveProperty("allow_bypass")
  expect(server.sets()).toEqual([])
})

for (const launch of [false, true])
  test(`the indicator before the session follows the ${launch ? "launch" : "configured mode"}`, async () => {
    const server = modeServer()
    const creates: Array<Record<string, unknown>> = []
    await using app = await open({
      server,
      creates,
      args: launch ? { mode: PLAN_LAUNCH } : {},
      effective: { bypass: false, mode: launch ? "default" : "plan" },
    })
    await app.until((frame) => frame.includes(full("plan")), "the initial plan indicator")
    expect(creates).toEqual([])
    expect(server.requests).toEqual([])
  })

for (const submit of [false, true])
  test(`a neutral state while the read is pending at home: ${submit ? "submit immediately" : "wait for the indicator"}`, async () => {
    const server = modeServer()
    const creates: Array<Record<string, unknown>> = []
    const held = Promise.withResolvers<void>()
    const effective = { bypass: false, mode: "plan" as Mode }
    await using app = await open({
      server,
      creates,
      args: {},
      effective,
      gate: (url) => url.pathname === "/api/config/effective" && effective.mode === "default" ? held.promise : undefined,
    })
    await app.until((frame) => frame.includes(full("plan")), "plan before the settings change")
    effective.mode = "default"
    app.setup.events.emit({ id: "evt_config", created: 4, type: "config.updated", data: {} } as never)
    await app.until((frame) => !indicated(frame), "a neutral indicator during the read")
    await app.press()
    expect(indicated(app.setup.captureCharFrame())).toBe(false)
    expect(creates).toEqual([])
    expect(server.requests).toEqual([])
    if (submit) {
      await app.press()
      await app.setup.mockInput.typeText("hello")
      app.setup.mockInput.pressEnter()
      await app.until((frame) => !frame.includes("Welcome back."), "navigation before the create")
      expect(creates).toEqual([])
    }
    held.resolve()
    if (submit) {
      await app.until((frame) => server.gets() === 1 && frame.includes(full("plan")), "both presses in the new session")
      expect(creates.map((body) => body.permission_mode)).toEqual(["plan"])
      expect(server.sets()).toEqual([])
      return
    }
    await app.until((frame) => frame.includes(full("accept-edits")), "the held home press")
    expect(server.requests).toEqual([])
  })

// The last row is a server whose permissions name a mode but say nothing about bypass. Mutation: accept any permissions
// object as an answer, and the ring starts at its mode, so the press reaches the create.
for (const effective of ["missing", "failed", { bypass: true, mode: "future-mode" as Mode }, { mode: "plan" as Mode }] as const)
  test(`home drops presses when permissions are ${effective === "missing" ? "missing" : effective === "failed" ? "unreadable" : "bypass" in effective ? "unknown" : "silent on bypass"}`, async () => {
    const server = modeServer()
    const creates: Array<Record<string, unknown>> = []
    await using app = await open({ server, creates, args: {}, effective })
    await app.press()
    const frame = app.setup.captureCharFrame()
    expect(indicated(frame)).toBe(false)
    expect(frame).not.toMatch(/cannot change permission modes|future-mode/i)
    await app.setup.mockInput.typeText("hello")
    app.setup.mockInput.pressEnter()
    await app.until(() => server.gets() > 0, "the new session's read")
    expect(creates).toHaveLength(1)
    expect(creates[0]).not.toHaveProperty("permission_mode")
    expect(server.sets()).toEqual([])
  })

// Navigation can start while the read a home press waits for is pending; when that read ends without an answer, the
// press is dropped and the create names no mode, so the server starts the session in its configured mode. Mutation:
// create it in default instead.
test("a press held for a read that ends without an answer creates the session in the configured mode", async () => {
  const server = modeServer({ sessions: [] })
  const creates: Array<Record<string, unknown>> = []
  const prompts: string[] = []
  const held = Promise.withResolvers<void>()
  const effective = { bypass: false, mode: "plan" as Mode }
  await using app = await open({
    server,
    creates,
    prompts,
    args: {},
    effective,
    gate: (url) => url.pathname === "/api/config/effective" && (effective.mode as string) === "future-mode" ? held.promise : undefined,
  })
  await app.until((frame) => frame.includes(full("plan")), "plan before the settings change")
  effective.mode = "future-mode" as Mode
  app.setup.events.emit({ id: "evt_config", created: 4, type: "config.updated", data: {} } as never)
  await app.until((frame) => !indicated(frame), "a neutral indicator during the read")
  await app.press()
  await app.setup.mockInput.typeText("hello")
  app.setup.mockInput.pressEnter()
  await app.until((frame) => !frame.includes("Welcome back."), "navigation before the create")
  expect(creates).toEqual([])
  held.resolve()
  await app.until(() => prompts.length === 1, "the prompt in the new session")
  expect(creates).toHaveLength(1)
  expect(creates[0]).not.toHaveProperty("permission_mode")
})

// A configured mode the ring cannot offer at home (bypass the server refuses, or auto) starts the ring at default.
// Mutation: start the ring at the configured mode, and the press goes from it to default.
for (const mode of ["bypass", "auto"] as const)
  test(`home starts the ring at default for a configured ${mode} it cannot offer`, async () => {
    const server = modeServer()
    await using app = await open({ server, args: {}, effective: { bypass: false, mode } })
    await app.press()
    await app.until((frame) => frame.includes(full("accept-edits")), "accept edits after default")
    expect(server.requests).toEqual([])
  })

// `--permission-mode auto` is not a slot of the ring at home, so the indicator shows the configured mode. Mutation: take
// the auto candidate as the start, and the indicator falls back to default.
test("home skips an auto launch candidate and shows the configured mode", async () => {
  const server = modeServer()
  await using app = await open({
    server,
    args: { mode: { candidates: ["auto"], allowBypass: false, auto: false } },
    effective: { bypass: false, mode: "plan" },
  })
  await app.until((frame) => frame.includes(full("plan")), "the configured plan")
  expect(server.requests).toEqual([])
})

// A settings refresh at home keeps the person's choice while the server still offers it, and drops it once the server
// no longer does. Mutation: show the configured start after a refresh; keep a choice the server no longer offers.
test("a home choice survives a settings refresh until the server stops offering it", async () => {
  const server = modeServer({ sessions: [] })
  const creates: Array<Record<string, unknown>> = []
  const prompts: string[] = []
  const effective = { bypass: true, mode: "default" as Mode }
  let hold: PromiseWithResolvers<void> | undefined
  await using app = await open({
    server,
    creates,
    prompts,
    args: { mode: ALLOW },
    effective,
    gate: (url) => (url.pathname === "/api/config/effective" ? hold?.promise : undefined),
  })
  const refresh = async (created: number) => {
    const held = Promise.withResolvers<void>()
    hold = held
    app.setup.events.emit({ id: `evt_config_${created}`, created, type: "config.updated", data: {} } as never)
    await app.until((frame) => !indicated(frame), "a neutral indicator during the refresh")
    hold = undefined
    held.resolve()
  }
  await app.press()
  await app.until((frame) => frame.includes(full("accept-edits")), "accept edits at home")
  await refresh(4)
  await app.until((frame) => frame.includes(full("accept-edits")), "accept edits after the refresh")
  await app.press()
  await app.press()
  await app.until((frame) => frame.includes(full("bypass")), "bypass at home")
  effective.bypass = false
  await refresh(5)
  await app.press()
  await app.until((frame) => frame.includes(full("accept-edits")), "accept edits after the dropped bypass")
  expect(server.requests).toEqual([])
  expect(creates).toEqual([])
})

// The ring at home offers don't ask, so a configured don't ask is the start. Mutation: leave it out of the ring, and the
// indicator falls back to default.
test("home shows a configured don't ask", async () => {
  const server = modeServer()
  await using app = await open({ server, args: {}, effective: { bypass: false, mode: "dont-ask" } })
  await app.until((frame) => frame.includes(full("dont-ask")), "the configured don't ask")
  expect(server.requests).toEqual([])
})

// The home read asks about the folder the terminal UI runs in, so that folder's own `permission_mode` is the start.
// Mutation: read the server's settings without a location.
test("home reads the permission settings of the folder it runs in", async () => {
  const server = modeServer()
  const reads: URL[] = []
  await using app = await open({
    server,
    args: {},
    effective: { bypass: false, mode: "plan" },
    gate: (url) => {
      if (url.pathname === "/api/config/effective") reads.push(url)
      return undefined
    },
  })
  await app.until((frame) => frame.includes(full("plan")), "the configured plan")
  expect(reads.length).toBeGreaterThan(0)
  expect(reads.filter((url) => !decodeURIComponent(url.search).includes(location.directory))).toEqual([])
})

// An answer that comes after a newer read was asked for is dropped: the newer read decides. Mutation: apply every
// answer as it arrives, and the older answer replaces the newer one.
test("a stale home read does not replace a newer one", async () => {
  const server = modeServer()
  const effective = { bypass: false, mode: "accept-edits" as Mode }
  let hold: PromiseWithResolvers<void> | undefined
  let reads = 0
  await using app = await open({
    server,
    args: {},
    effective,
    gate: (url) => {
      if (url.pathname !== "/api/config/effective") return undefined
      reads++
      return hold?.promise
    },
  })
  await app.until((frame) => frame.includes(full("accept-edits")), "the configured accept edits")
  const first = Promise.withResolvers<void>()
  hold = first
  const before = reads
  app.setup.events.emit({ id: "evt_config_4", created: 4, type: "config.updated", data: {} } as never)
  await app.until(() => reads > before, "the first refresh's read")
  hold = undefined
  effective.mode = "plan"
  app.setup.events.emit({ id: "evt_config_5", created: 5, type: "config.updated", data: {} } as never)
  await app.until((frame) => frame.includes(full("plan")), "the newer read's plan")
  effective.mode = "accept-edits"
  first.resolve()
  await Bun.sleep(300)
  await app.setup.renderOnce()
  expect(app.setup.captureCharFrame()).toContain(full("plan"))
})

// A read that ends without an answer drops the choice made before it and the presses waiting for it: the next create
// names no mode, and a later answer does not replay the presses. Mutation: keep the choice; keep the presses.
test("a read that ends without an answer drops the home choice", async () => {
  const server = modeServer({ sessions: [] })
  const creates: Array<Record<string, unknown>> = []
  const prompts: string[] = []
  const effective = { bypass: false, mode: "default" as Mode }
  await using app = await open({ server, creates, prompts, args: {}, effective })
  await app.press()
  await app.until((frame) => frame.includes(full("accept-edits")), "accept edits at home")
  effective.mode = "future-mode" as Mode
  app.setup.events.emit({ id: "evt_config", created: 4, type: "config.updated", data: {} } as never)
  await app.until((frame) => !indicated(frame), "the read without an answer")
  await app.setup.mockInput.typeText("hello")
  app.setup.mockInput.pressEnter()
  await app.until(() => prompts.length === 1, "the prompt in the new session")
  expect(creates).toHaveLength(1)
  expect(creates[0]).not.toHaveProperty("permission_mode")
})

test("presses held for a read that ends without an answer are not replayed on the next read", async () => {
  const server = modeServer()
  const held = Promise.withResolvers<void>()
  const effective = { bypass: false, mode: "accept-edits" as Mode }
  let unanswered = 0
  await using app = await open({
    server,
    args: {},
    effective,
    gate: async (url) => {
      if (url.pathname !== "/api/config/effective" || (effective.mode as string) !== "future-mode") return
      await held.promise
      unanswered++
    },
  })
  await app.until((frame) => frame.includes(full("accept-edits")), "the configured accept edits")
  effective.mode = "future-mode" as Mode
  app.setup.events.emit({ id: "evt_config_4", created: 4, type: "config.updated", data: {} } as never)
  await app.until((frame) => !indicated(frame), "a neutral indicator during the read")
  await app.press()
  held.resolve()
  await app.until(() => unanswered > 0, "the read without an answer")
  // The terminal UI handles the answer in the same few ticks the fixture's server sends it in.
  await Bun.sleep(500)
  effective.mode = "plan"
  app.setup.events.emit({ id: "evt_config_5", created: 5, type: "config.updated", data: {} } as never)
  await app.until((frame) => frame.includes(full("plan")), "the next read's plan")
})

// With no press at home, a pending read does not hold the first prompt's create back: the create reaches the server
// while the read is still open (the read's own time limit would end it). Mutation: wait for the read whenever one is
// pending.
test("the first prompt without a press does not wait for the home read", async () => {
  const server = modeServer({ sessions: [] })
  const creates: Array<Record<string, unknown>> = []
  const held = Promise.withResolvers<void>()
  const effective = { bypass: false, mode: "plan" as Mode }
  let ended = false
  await using app = await open({
    server,
    creates,
    args: {},
    effective,
    gate: (url, request) => {
      if (url.pathname !== "/api/config/effective" || effective.mode !== "default") return
      request.signal.addEventListener("abort", () => {
        ended = true
      })
      return held.promise
    },
  })
  await app.until((frame) => frame.includes(full("plan")), "plan before the settings change")
  effective.mode = "default"
  app.setup.events.emit({ id: "evt_config", created: 4, type: "config.updated", data: {} } as never)
  await app.until((frame) => !indicated(frame), "a neutral indicator during the read")
  await app.setup.mockInput.typeText("hello")
  app.setup.mockInput.pressEnter()
  await app.until(() => creates.length === 1, "the create while the read is pending")
  expect(ended).toBe(false)
  expect(creates[0]).not.toHaveProperty("permission_mode")
  held.resolve()
})

// The home read has a time limit: a server that never answers it leaves the indicator neutral, and the first prompt
// after a press still creates its session, in the configured mode, once the limit passes. Mutation: read without a
// limit, and the create waits forever.
test("a home read that never answers gives up at its limit", async () => {
  const server = modeServer({ sessions: [] })
  const creates: Array<Record<string, unknown>> = []
  const prompts: string[] = []
  const never = Promise.withResolvers<void>()
  const effective = { bypass: false, mode: "plan" as Mode }
  await using app = await open({
    server,
    creates,
    prompts,
    args: {},
    effective,
    gate: (url) => url.pathname === "/api/config/effective" && effective.mode === "default" ? never.promise : undefined,
  })
  await app.until((frame) => frame.includes(full("plan")), "plan before the settings change")
  effective.mode = "default"
  app.setup.events.emit({ id: "evt_config", created: 4, type: "config.updated", data: {} } as never)
  await app.until((frame) => !indicated(frame), "a neutral indicator during the read")
  await app.press()
  await app.setup.mockInput.typeText("hello")
  app.setup.mockInput.pressEnter()
  await app.until(() => prompts.length === 1, "the create after the read's limit", TUI_STALL_LIMIT - 10_000)
  expect(creates).toHaveLength(1)
  expect(creates[0]).not.toHaveProperty("permission_mode")
  never.resolve()
}, TUI_STALL_LIMIT)

// A create that fails for a reason other than the mode is not retried in default: the person sees the failure. The last
// row's message is not a string, as a newer server could send (class 7, redesign round 3, B9): the failure names the
// error's tag instead, or, when the tag is not a string either, both as text. Mutation: retry every failed create in
// default; let `errorMessage` return the message or the name whatever it is (that row's toast never shows).
for (const row of [
  { tag: "InvalidRequestError", message: "marker-invalid", shown: "marker-invalid" },
  { tag: "InvalidRequestError", message: 42 as unknown as string, shown: "InvalidRequestError" },
  { tag: 7 as unknown as string, message: 42 as unknown as string, shown: "7: 42" },
])
  test(`a create that fails for another reason is not retried in default: a ${typeof row.tag} tag, a ${typeof row.message} message`, async () => {
    const server = modeServer({ sessions: [] })
    const creates: Array<Record<string, unknown>> = []
    const prompts: string[] = []
    await using app = await open({
      server,
      creates,
      prompts,
      args: {},
      effective: { bypass: false },
      refuseCreate: () => ({ status: 400, tag: row.tag, reason: "invalid", message: row.message }),
    })
    await app.press()
    await app.until((frame) => frame.includes(full("accept-edits")), "accept edits at home")
    await app.setup.mockInput.typeText("hello")
    app.setup.mockInput.pressEnter()
    await app.until((frame) => frame.includes("Creating a session failed") && frame.includes(row.shown), "the failed create")
    expect(creates.map((body) => body.permission_mode)).toEqual(["accept-edits"])
    expect(prompts).toEqual([])
  })

test("home refreshes on reconnect and when returning from a session", async () => {
  const server = modeServer()
  const effective = { bypass: true, mode: "plan" as Mode }
  await using app = await open({ server, effective, args: {} })
  await app.until((frame) => frame.includes(full("plan")), "configured plan")
  effective.mode = "bypass"
  app.setup.events.emit({ id: "evt_connected", created: 3, type: "server.connected", data: {} } as never)
  await app.until((frame) => frame.includes(full("bypass")), "configured bypass after reconnect")
  await app.press()
  await app.until((frame) => !indicated(frame), "default after bypass")
  await app.setup.mockInput.typeText("hello")
  app.setup.mockInput.pressEnter()
  await app.until(() => server.gets() > 0, "the session's read")
  effective.mode = "accept-edits"
  app.setup.mockInput.pressKey("F6")
  await app.until((frame) => frame.includes(full("accept-edits")), "fresh settings on returning home")
  expect(server.sets()).toEqual([])
})

const ALLOW = { candidates: [], allowBypass: true, auto: false } as const
for (const row of [
  { bypass: true, allow: false, steps: ["accept-edits", "plan", "default"] },
  { bypass: true, allow: true, steps: ["accept-edits", "plan", "bypass", "default"] },
  { bypass: false, allow: true, steps: ["accept-edits", "plan", "default"] },
] as const)
  test(`an unavailable mode is not offered at home: bypass ${row.bypass}, allow ${row.allow}`, async () => {
    const server = modeServer()
    const creates: Array<Record<string, unknown>> = []
    await using app = await open({
      server,
      creates,
      args: row.allow ? { mode: ALLOW } : {},
      effective: { bypass: row.bypass },
    })
    expect(indicated(app.setup.captureCharFrame())).toBe(false)
    for (const mode of row.steps) {
      await app.press()
      await app.until((frame) => shows(frame, mode), `${mode} at home`)
    }
    expect(server.requests).toEqual([])
    expect(creates).toEqual([])
  })

// The last row is a newer server's refusal whose message is not a string (class 7, redesign round 3, B5): the generic line
// stands for it and the session still starts in default. Mutation: hand the message to `plain` undecoded, and the
// create fails with a TypeError instead.
for (const row of [
  { status: 403 as const, message: "marker-policy \x1b]0;x\x07", shown: "marker-policy" },
  { status: 400 as const, message: "marker-policy \x1b]0;x\x07", shown: "marker-policy" },
  { status: 403 as const, message: 42 as unknown as string, shown: REFUSED },
])
  test(`a refused create starts the session in default: ${row.status} with a ${typeof row.message} message`, async () => {
    const status = row.status
    const server = modeServer({ sessions: [] })
    const creates: Array<Record<string, unknown>> = []
    const prompts: string[] = []
    await using app = await open({
      server,
      creates,
      prompts,
      args: { mode: ALLOW },
      effective: { bypass: true },
      refuseCreate: (body) => body.permission_mode === "accept-edits" ? {
        status,
        tag: status === 403 ? "PermissionModeForbiddenError" : "PermissionModeUnavailableError",
        reason: status === 403 ? "managed" : "environment",
        message: row.message,
      } : undefined,
    })
    await app.press()
    await app.until((frame) => frame.includes(full("accept-edits")), "accept edits at home")
    await app.setup.mockInput.typeText("hello")
    app.setup.mockInput.pressEnter()
    const frame = await app.until(
      (frame) => frame.includes(row.shown) && server.gets() > 0 && prompts.length === 1,
      "the warning and the session in default",
    )
    expect(frame.split(row.shown).length - 1).toBe(1)
    if (row.shown === "marker-policy") expect(frame).toContain("marker-policy \\x1b]0;x\\x07")
    expect(frame).not.toContain("\x1b")
    expect(indicated(frame)).toBe(false)
    expect(creates.map((body) => [body.id, body.permission_mode, body.allow_bypass])).toEqual([
      [prompts[0], "accept-edits", true],
      [prompts[0], "default", true],
    ])
    expect(server.sets()).toEqual([])
    app.setup.mockInput.pressKey("F6")
    await app.setup.renderOnce()
    await app.setup.mockInput.typeText("again")
    app.setup.mockInput.pressEnter()
    await app.until(() => prompts.length === 2, "the second session")
    expect(creates).toHaveLength(3)
    expect(creates[2]).not.toHaveProperty("permission_mode")
    expect(creates[2]).not.toHaveProperty("allow_bypass")
  })

const managedNotice = "Bypass permissions mode is turned off"

// The server refuses bypass before the first prompt. Mutations: omit the notice, repeat it on refresh, or keep
// bypass for the create and show marker-managed after the prompt.
test("a bypass launch refused by managed policy shows one notice at home, before any prompt, and none after it", async () => {
  const server = modeServer({ sessions: [] })
  const creates: Array<Record<string, unknown>> = []
  const prompts: string[] = []
  const effective = { bypass: false, bypass_reason: "managed", mode: "default" as Mode }
  await using app = await open({
    server,
    creates,
    prompts,
    args: { mode: { candidates: ["bypass"], allowBypass: true, auto: true } },
    effective,
    refuseCreate: (body) => body.permission_mode === "bypass" ? {
      status: 403,
      tag: "PermissionModeForbiddenError",
      reason: "managed",
      message: "marker-managed",
    } : undefined,
  })
  const home = await app.until((frame) => frame.includes(managedNotice), "the managed notice at home")
  expect(creates).toEqual([])
  expect(server.requests).toEqual([])
  expect(indicated(home)).toBe(false)
  await app.until((frame) => !frame.includes(managedNotice), "the toast to go", 20_000)
  effective.mode = "accept-edits"
  app.setup.events.emit({ id: "evt_config", created: 4, type: "config.updated", data: {} } as never)
  const refreshed = await app.until((frame) => frame.includes(full("accept-edits")), "the refreshed home mode")
  expect(refreshed).not.toContain(managedNotice)

  await app.setup.mockInput.typeText("hello")
  app.setup.mockInput.pressEnter()
  await app.until(() => prompts.length === 1 && server.gets() > 0, "the first prompt and session read")
  await Bun.sleep(500)
  await app.setup.renderOnce()
  const frame = app.setup.captureCharFrame()
  expect(frame).not.toContain(managedNotice)
  expect(frame).not.toContain("marker-managed")
  expect(creates.map((body) => [body.permission_mode, body.allow_bypass])).toEqual([[undefined, true]])
}, TUI_STALL_LIMIT)

// Other refusals leave plan for the create. Always using the managed wording loses the reason. Omitting plain
// leaves a line break because the toast itself escapes terminal controls but preserves newlines.
test("a blocked bypass launch writes out the reason at home and creates in plan without a second notice", async () => {
  const server = modeServer({ sessions: [] })
  const creates: Array<Record<string, unknown>> = []
  const prompts: string[] = []
  await using app = await open({
    server,
    creates,
    prompts,
    args: { mode: { candidates: ["bypass", "plan"], allowBypass: true, auto: true } },
    effective: { bypass: false, bypass_reason: "marker-reason\n\x1b]0;x\x07" },
  })
  const home = await app.until(
    (frame) => frame.includes(full("plan")) && frame.includes("Bypass permissions mode"),
    "plan and the home notice",
  )
  expect(home).toContain("Bypass permissions mode cannot be used here (")
  expect(home).not.toContain("\x1b")
  expect(home).toContain("marker-reason\\n\\x1b]0;x\\x07).")
  await app.until((frame) => !frame.includes("Bypass permissions mode"), "the toast to go", 20_000)
  await app.setup.mockInput.typeText("hello")
  app.setup.mockInput.pressEnter()
  const frame = await app.until(
    (frame) => prompts.length === 1 && server.gets() > 0 && frame.includes(full("plan")),
    "plan in the new session",
  )
  expect(frame).not.toContain("Bypass permissions mode")
  expect(creates.map((body) => [body.permission_mode, body.allow_bypass])).toEqual([["plan", true]])
}, TUI_STALL_LIMIT)

// A server that predates bypass_reason refuses bypass without one, so the notice names no reason rather than drawing
// "undefined". A newer server could send a reason that is not a string (class 7, redesign round 3, B1 to B3): that
// reason is absent too, and costs only itself, so the ring still starts at the next candidate and moves on a press.
// Mutations: put the parenthesised reason in whatever it holds; hand a reason that is not a string to `plain` (it
// throws, and the ring stays neutral with the press lost).
for (const reason of [undefined, 9876, { code: "managed" }, null])
  test(`a bypass launch refused without a readable reason names none at home: ${JSON.stringify(reason) ?? "none"}`, async () => {
    await using app = await open({
      server: modeServer({ sessions: [] }),
      args: { mode: { candidates: ["bypass", "plan"], allowBypass: true, auto: true } },
      effective: { bypass: false, bypass_reason: reason },
    })
    const home = await app.until(
      (frame) => frame.includes(full("plan")) && frame.includes("Bypass permissions mode"),
      "plan and the home notice",
    )
    expect(home).toContain("Bypass permissions mode cannot be used here.")
    expect(home).not.toMatch(/undefined|null|9876|\[object/)
    await app.press()
    await app.until((frame) => !indicated(frame), "default after plan")
    await app.press()
    await app.until((frame) => frame.includes(full("accept-edits")), "accept edits after default")
  })

// A permitted launch needs no refusal notice. Mutation: warn for every leading bypass candidate.
test("an allowed bypass launch shows bypass at home without a notice", async () => {
  await using app = await open({
    server: modeServer({ sessions: [] }),
    args: { mode: { candidates: ["bypass"], allowBypass: true, auto: true } },
    effective: { bypass: true },
  })
  await app.until((frame) => frame.includes(full("bypass")), "bypass at home")
  await Bun.sleep(300)
  await app.setup.renderOnce()
  expect(app.setup.captureCharFrame()).not.toContain("Bypass permissions mode")
})

// The home notice stands for the refused candidate, so opening an existing session sends only the rest of the launch,
// and no second notice. Mutation: send the refused bypass candidate again on open.
test("home shows a notice for a blocked candidate and opening an existing session applies the rest of the launch", async () => {
  const server = modeServer()
  await using app = await open({
    server,
    args: { mode: { candidates: ["bypass", "plan"], allowBypass: true, auto: true } },
    effective: { bypass: false, bypass_reason: "managed" },
    config: { keybinds: { "session.list": "f7" } },
  })
  await app.until(
    (frame) => frame.includes(full("plan")) && frame.includes(managedNotice),
    "plan and the managed notice at home",
  )
  await app.until((frame) => !frame.includes(managedNotice), "the toast to go", 20_000)
  await app.press()
  await app.until((frame) => !indicated(frame), "default at home")
  expect(server.requests).toEqual([])
  app.setup.mockInput.pressKey("F7")
  await app.until((frame) => frame.includes("Session ses_root"), "the session list")
  app.setup.mockInput.pressEnter()
  const frame = await app.until((frame) => frame.includes(full("plan")), "the launch on open")
  expect(frame).not.toContain(managedNotice)
  expect(server.sets()).toEqual([{ mode: "plan", allow_bypass: true }])
}, TUI_STALL_LIMIT)

// Mutation: forward a home press to the session controller, which replays it on the first session read.
test("a press at home leaves an existing session opened next unchanged", async () => {
  const server = modeServer()
  await using app = await open({
    server,
    args: {},
    effective: { bypass: false },
    config: { keybinds: { "session.new": "f6", "session.list": "f7" } },
  })
  await app.press()
  await app.until((frame) => frame.includes(full("accept-edits")), "accept edits at home")
  app.setup.mockInput.pressKey("F7")
  await app.until((frame) => frame.includes("Session ses_root"), "the session list")
  app.setup.mockInput.pressEnter()
  await app.until((frame) => frame.includes("Build ·") && server.gets() > 0, "the session's read")
  await Bun.sleep(200)
  expect(server.sets()).toEqual([])
})

// Redesign round 3, class A (timing): a home read can still be pending when the first prompt creates a session or the
// person opens an existing one, and the create or the open takes the launch while it is. Each row lets the start-up
// reads answer, then holds the home's next read (a refresh after `config.updated` or `server.connected`; the read at
// mount is always followed by the start-up `server.connected` refresh, so the read that decides is a refresh) across
// that moment, and then answers it. In A3 to A5 the start-up reads allow bypass and the held read is the first that
// refuses it, as a home whose first read is still pending would see. A1 to A3: a press is held for the read, so the
// create waits for it, and the press is replayed from the launch the home opened with (plan, so the next slot is
// default; a refused bypass is told once and plan is next). A4 and A5: the create or the open does not wait and applies
// the launch itself, so the late answer of a home it left gives no notice of its own. Mutations: decide from the live
// launch, which the create clears (A1 to A3 replay from the configured default and send accept-edits; A3 shows no
// notice); let a home that was left, or whose create took nothing from it, decide when its read answers (A4 and A5
// show the home notice after the server's).
const MANAGED_REFUSAL = { status: 403 as const, tag: "PermissionModeForbiddenError", reason: "managed", message: "marker-managed" }
const BYPASS_PLAN = { candidates: ["bypass", "plan"], allowBypass: true, auto: true } as const
const REFUSES_BYPASS = { bypass: false, bypass_reason: "managed", mode: "default" as Mode }
const HELD_HOME = [
  {
    name: "A1: a refresh after config.updated, a press and the first prompt",
    event: "config.updated",
    act: "press",
    launch: PLAN_LAUNCH,
    before: { bypass: false, mode: "default" as Mode },
    held: { bypass: false, mode: "default" as Mode },
    shown: "plan",
    creates: [["default", undefined]],
    notice: undefined,
  },
  {
    name: "A2: a refresh after server.connected, a press and the first prompt",
    event: "server.connected",
    act: "press",
    launch: PLAN_LAUNCH,
    before: { bypass: false, mode: "default" as Mode },
    held: { bypass: false, mode: "default" as Mode },
    shown: "plan",
    creates: [["default", undefined]],
    notice: undefined,
  },
  {
    name: "A3: the first read that refuses a bypass launch, a press and the first prompt",
    event: "config.updated",
    act: "press",
    launch: BYPASS_PLAN,
    before: { bypass: true, mode: "default" as Mode },
    held: REFUSES_BYPASS,
    shown: "bypass",
    creates: [["default", true]],
    notice: managedNotice,
  },
  {
    name: "A4: the first read that refuses a bypass launch, and the first prompt without a press",
    event: "config.updated",
    act: "submit",
    launch: BYPASS_PLAN,
    before: { bypass: true, mode: "default" as Mode },
    held: REFUSES_BYPASS,
    shown: "bypass",
    creates: [["bypass", true], ["plan", true]],
    notice: "marker-managed",
  },
  {
    name: "A5: the first read that refuses a bypass launch, and opening an existing session",
    event: "config.updated",
    act: "open",
    launch: BYPASS_PLAN,
    before: { bypass: true, mode: "default" as Mode },
    held: REFUSES_BYPASS,
    shown: "bypass",
    creates: [],
    notice: "marker-managed",
  },
] as const
for (const row of HELD_HOME)
  test(`a home read held across a create or an open decides from the launch the home opened with: ${row.name}`, async () => {
    const server = modeServer({ sessions: row.act === "open" ? ["ses_root"] : [] })
    const creates: Array<Record<string, unknown>> = []
    const prompts: string[] = []
    const held = Promise.withResolvers<void>()
    let hold = false
    let effective: Effective = row.before
    let answered = 0
    let reads = 0
    let last = Date.now()
    if (row.act === "open") server.refuseNextSet(MANAGED_REFUSAL)
    await using app = await open({
      server,
      creates,
      prompts,
      args: { mode: row.launch },
      effective: () => effective,
      config: { keybinds: { "session.new": "f6", "session.list": "f7" } },
      refuseCreate: (body) => (row.act === "submit" && body.permission_mode === "bypass" ? MANAGED_REFUSAL : undefined),
      // Holds the next read about the folder the terminal UI runs in after the event, which is the home's: the
      // permission context listens before the status line's policy, the compatibility switch and the plugins.
      gate: async (url) => {
        if (url.pathname !== "/api/config/effective") return
        last = Date.now()
        reads++
        if (!hold || !decodeURIComponent(url.search).includes(location.directory)) return
        hold = false
        await held.promise
        answered++
      },
    })
    await app.until((frame) => frame.includes(full(row.shown)), `${row.shown} from the start-up reads`)
    // Every start-up read has answered once none has come for a while; the held read is then the event's.
    await app.until(() => Date.now() - last > 300, "the start-up reads to settle")
    effective = row.held
    hold = true
    app.setup.events.emit({ id: "evt_hold", created: 4, type: row.event, data: {} } as never)
    await app.until((frame) => !indicated(frame), "a neutral indicator during the read")
    if (row.act === "open") {
      app.setup.mockInput.pressKey("F7")
      await app.until((frame) => frame.includes("Session ses_root"), "the session list")
      app.setup.mockInput.pressEnter()
      await app.until(
        (frame) => server.sets().length === 2 && frame.includes(full("plan")) && frame.includes(row.notice ?? ""),
        "the launch applied on open",
      )
    }
    if (row.act !== "open") {
      if (row.act === "press") await app.press()
      await app.setup.mockInput.typeText("hello")
      app.setup.mockInput.pressEnter()
      await app.until((frame) => !frame.includes("Welcome back."), "navigation before the read answers")
      if (row.act === "press") expect(creates).toEqual([])
      if (row.act === "submit") await app.until(() => prompts.length === 1, "the create that does not wait")
    }
    expect(answered).toBe(0)
    held.resolve()
    await app.until(() => answered > 0, "the held read's answer")
    await app.until(() => row.act === "open" || prompts.length === 1, "the prompt in the new session")
    if (row.notice) await app.until((frame) => frame.includes(row.notice), "the notice")
    // The terminal UI handles the held answer in the few ticks after the fixture sends it.
    await Bun.sleep(500)
    await app.setup.renderOnce()
    const frame = app.setup.captureCharFrame()
    expect(creates.map((body) => [body.permission_mode, body.allow_bypass])).toEqual(row.creates.map((item) => [...item]))
    if (row.notice) expect(frame.split(row.notice).length - 1).toBe(1)
    if (row.notice !== managedNotice) expect(frame).not.toContain(managedNotice)
    expect(frame).not.toMatch(/cannot change permission modes/i)
    if (row.act === "open")
      expect(server.sets()).toEqual([
        { mode: "bypass", allow_bypass: true },
        { mode: "plan", allow_bypass: true },
      ])
    if (row.act !== "press") return
    // The create took the launch, so the next home starts from the configured mode, not from what the held read left
    // of the launch. Mutation: hand the rest of the launch on even after a create took it (A3 shows plan here).
    const before = reads
    app.setup.mockInput.pressKey("F6")
    await app.until((frame) => frame.includes("Welcome back.") && reads > before, "the next home and its read")
    await Bun.sleep(300)
    await app.setup.renderOnce()
    expect(indicated(app.setup.captureCharFrame())).toBe(false)
  }, TUI_STALL_LIMIT)

// §2a.1 step 1 for a subagent: a question one of the session's subagents asks owns Shift+Tab too, while it is pending.
// Mutation: look only at the session in view's own questions.
test("Shift+Tab belongs to a subagent's pending permission question too", async () => {
  const server = modeServer()
  const question = { id: "per_child", sessionID: "ses_child", action: "Bash", resources: ["echo hi"], save: ["echo *"] }
  const pending: object[] = []
  await using app = await open({
    server,
    sessions: ["ses_root", "ses_child"],
    parents: { ses_child: "ses_root" },
    permissions: () => pending,
  })
  await app.until((frame) => frame.includes("Build ·") && server.gets() > 0, "the first read")
  pending.push(question)
  app.setup.events.emit({ id: "evt_question", created: 3, type: "permission.asked", data: question })
  await app.until((frame) => frame.includes("Allow once"), "the subagent's question")
  await app.press()
  await app.setup.flush()
  await Bun.sleep(100)
  expect(server.sets()).toEqual([])
})

// §2.4 (a test gate row): the indicator's width comes off the row's budget before the agent, model and provider are laid
// out, so they give way (the provider goes) and the label is drawn whole. Mutation: lay them out over the whole width.
test("the indicator takes its width from the model and provider", async () => {
  const server = modeServer({ mode: "bypass", bypass: true })
  await using app = await open({ server, width: 56 })
  const frame = await app.until((frame) => frame.includes(full("bypass")), "the bypass label")
  const row = frame.split("\n").find((line) => line.includes(full("bypass"))) ?? ""
  expect(row).not.toContain("Provider")
})

// clients-ux-20-p2 (§2.8, §2a.3 and §2a.4), forced timing: with the bypass warning not yet accepted, a launch's request
// waits for the first session's read, which decides whether the warning shows. When another session comes into view
// before that read answers, the late answer decides nothing, and the launch goes to the session in view once its own
// read answers. Both reads are held, and the first is answered while the second is still held, every time. Mutation:
// let the late answer decide (it applies the launch to the session that left the view).
test("a first session's read that answers after another came into view applies the launch to the one in view", async () => {
  const server = modeServer({ sessions: ["ses_root", "ses_other"] })
  const held = { ses_root: Promise.withResolvers<void>(), ses_other: Promise.withResolvers<void>() }
  const reached = { ses_root: Promise.withResolvers<void>(), ses_other: Promise.withResolvers<void>() }
  const used = new Set<string>()
  await using app = await open({
    server,
    sessions: ["ses_root", "ses_other"],
    args: { sessionID: "ses_root", mode: { candidates: ["plan"], allowBypass: false, auto: false } },
    // The warning was not accepted, so the launch waits for the first read.
    config: { session: { sidebar: "hide" }, keybinds: { "session.new": "f6", "session.list": "f7" } },
    gate: (url, request) => {
      const id = /^\/api\/session\/([^/]+)\/permission-mode$/.exec(url.pathname)?.[1]
      if (request.method !== "GET" || (id !== "ses_root" && id !== "ses_other") || used.has(id)) return
      used.add(id)
      reached[id].resolve()
      return held[id].promise
    },
  })
  await reach(reached.ses_root.promise, "read the first session's mode")
  app.setup.mockInput.pressKey("F7")
  await app.until((frame) => frame.includes("Session ses_other"), "the session list")
  app.setup.mockInput.pressArrow("down")
  app.setup.mockInput.pressEnter()
  await reach(reached.ses_other.promise, "read the other session's mode")
  held.ses_root.resolve()
  await Bun.sleep(300)
  expect(server.sets()).toEqual([])
  held.ses_other.resolve()
  await app.until((frame) => frame.includes(full("plan")), "the launch on the session in view")
  expect(server.requests.filter((request) => request.method === "POST")).toEqual([
    { method: "POST", path: "/api/session/ses_other/permission-mode", body: { mode: "plan" } },
  ])
}, TUI_STALL_LIMIT)
