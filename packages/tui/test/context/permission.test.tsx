import { expect, test } from "bun:test"
import { createAppFixture } from "../fixture/app"
import { modeServer, sessionRoutes } from "../fixture/permission-mode"
import { json } from "../fixture/tui-client"

for (const failure of ["invalid", "unreachable"]) {
  test(`a mode read that is ${failure} disables the ring until the next good answer`, async () => {
    const server = modeServer({ mode: "plan" })
    const routes = sessionRoutes({ server })
    let failed = true
    await using app = await createAppFixture({
      config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide" } },
      args: { sessionID: "ses_root" },
      fetch: (url, request) => {
        if (failed && url.pathname.endsWith("/permission-mode") && request.method === "GET")
          return failure === "invalid" ? json({ data: { mode: "plan", root: "ses_root" } }) : new Response(null, { status: 503 })
        return routes(url, request)
      },
    })
    const frame = await app.waitForFrame((frame) => frame.includes("cannot change permission modes") && frame.includes("Model"))
    expect(frame).not.toContain("plan mode on")
    app.mockInput.pressTab({ shift: true })
    await app.flush()
    expect(server.sets()).toEqual([])
    failed = false
    app.events.emit({ type: "config.updated", id: "evt_config", created: 1, data: {} })
    await app.waitForFrame((frame) => frame.includes("plan mode on"))
  })
}

for (const managed of [false, true]) {
  test(`an opened session keeps its current mode with the allow flag or tries the next candidate: managed=${managed}`, async () => {
    const server = modeServer({ mode: "accept-edits" })
    if (managed)
      server.refuseNextSet({
        status: 403,
        tag: "PermissionModeForbiddenError",
        reason: "managed",
        message: "marker-managed",
      })
    await using app = await createAppFixture({
      config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide" } },
      args: {
        sessionID: "ses_root",
        mode: { candidates: managed ? ["bypass", "plan"] : [], allowBypass: true, auto: false },
      },
      fetch: sessionRoutes({ server }),
    })
    await app.waitForFrame((frame) => frame.includes(managed ? "plan mode on" : "accept edits on"))
    if (managed) expect(app.captureCharFrame()).toContain("marker-managed")
    expect(server.sets()).toEqual(
      managed
        ? [{ mode: "bypass", allow_bypass: true }, { mode: "plan", allow_bypass: true }]
        : [{ mode: "accept-edits", allow_bypass: true }],
    )
  })
}

test("a permission mode refusal writes out line breaks in the toast", async () => {
  const server = modeServer({ mode: "accept-edits" })
  await using app = await createAppFixture({
    config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide" } },
    args: { sessionID: "ses_root" },
    fetch: sessionRoutes({ server }),
  })
  await app.waitForFrame((frame) => frame.includes("accept edits on"))
  server.refuseNextSet({
    status: 403,
    tag: "PermissionModeForbiddenError",
    reason: "not_allowed",
    message: "marker-refused\nnext line",
  })
  app.mockInput.pressTab({ shift: true })
  const frame = await app.waitForFrame((frame) => frame.includes("marker-refused"))
  expect(frame).toContain("marker-refused\\nnext line")
  expect(server.sets()).toEqual([{ mode: "plan" }])
})

test("each mode event during the first read queues its own refresh", async () => {
  const server = modeServer()
  const held = server.holdNextGet()
  await using app = await createAppFixture({
    width: 120,
    config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide" } },
    args: { sessionID: "ses_root" },
    fetch: sessionRoutes({ server }),
  })
  server.attach((event) => app.events.emit(event))
  await app.waitForFrame((frame) => server.gets() === 1 && frame.includes("Build ·"))
  // A single reconnect read could hide the loss of one event. The agent change follows both on the same stream.
  server.select("ses_root", "accept-edits")
  server.select("ses_root", "default")
  server.select("ses_root", "plan")
  const before = await app.waitForFrame((frame) => frame.includes("Plan ·"))
  expect(before).not.toContain("plan mode on")
  expect(server.gets()).toBe(1)
  held.release()
  await app.waitForFrame((frame) => frame.includes("plan mode on") && server.gets() >= 3, { timeout: 15_000 })
  expect(server.sets()).toEqual([])
})
