// clients-ux-20 T6 (§5.0 row 10, §2.1, class 8): the terminal UI never answers a question on the person's behalf. The
// server decides the mode; a client auto-accept is gone. With cli.json `session.permissions: "autoaccept"`, `--auto`
// and a server that leaves bypass open (so the old client auto-accept would have been in force), a question that
// reaches the terminal UI is drawn as a prompt and the reply counter reads 0. Control (class 14): the same start
// without either request also draws it. Mutation: restore the effect that replied `once` to every question
// (`routes/session/index.tsx`), or the skip that hid the prompt under auto-accept.
import { expect, test } from "bun:test"
import { createAppFixture } from "../../fixture/app"
import { tmpdir } from "../../fixture/fixture"
import { modeServer, sessionRoutes } from "../../fixture/permission-mode"
import { json } from "../../fixture/tui-client"

for (const requested of [true, false])
  test(`the TUI never answers an ask itself: ${requested ? "cli.json autoaccept and --auto" : "control, nothing requested"}`, async () => {
    await using state = await tmpdir()
    const server = modeServer({ bypass: true })
    const pending: object[] = []
    const replies: string[] = []
    const routes = sessionRoutes({ server, permissions: () => pending, replies })
    await using setup = await createAppFixture({
      state: state.path,
      width: 120,
      height: 30,
      config: {
        animations: false,
        mouse: false,
        tabs: { mode: "off" },
        // The warning before a bypass start was accepted: these rows are about the asks.
        session: { sidebar: "hide", bypass_accepted: true, ...(requested ? { permissions: "autoaccept" } : {}) },
      } as never,
      args: {
        sessionID: "ses_root",
        mode: requested ? { candidates: ["bypass"], allowBypass: true, auto: true } : undefined,
      },
      fetch: async (url, request) => {
        if (url.pathname === "/api/config/effective")
          return json({
            compatibility: true,
            plugins: {},
            hooks: { disabled: false, managed_only: false },
            permissions: { bypass: true, always: true },
          })
        return routes(url, request)
      },
    })
    server.attach((event) => setup.events.emit(event))
    await setup.ready
    const until = async (found: (frame: string) => boolean, what: string) => {
      const started = Date.now()
      while (true) {
        await setup.renderOnce()
        const frame = setup.captureCharFrame()
        if (found(frame)) return frame
        if (Date.now() - started > 15_000) throw new Error(`timed out waiting for ${what}:\n${frame}`)
        await Bun.sleep(10)
      }
    }
    await until((frame) => frame.includes("Model") && frame.includes("›"), "the prompt")
    if (requested) await until((frame) => frame.includes("⏵⏵ bypass permissions on"), "the bypass indicator")
    expect(server.sets()).toEqual(requested ? [{ mode: "bypass", allow_bypass: true }] : [])
    const question = { id: "per_auto", sessionID: "ses_root", action: "Bash", resources: ["echo hi"], save: ["echo *"] }
    pending.push(question)
    setup.events.emit({ id: "evt_asked", created: 3, type: "permission.asked", data: question } as never)
    await Bun.sleep(500)
    expect(replies).toEqual([])
    await until((frame) => frame.includes("Allow once"), "the question drawn as a prompt")
    expect(replies).toEqual([])
    expect(server.sets()).toHaveLength(requested ? 1 : 0)
  })
