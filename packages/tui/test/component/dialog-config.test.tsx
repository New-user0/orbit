/** @jsxImportSource @opentui/solid */
// clients-ux-20 T8 (§5.0 row 13, §2.6, D5, class 12): `/config` offers "Default permission mode", which writes
// `permission_mode` to the person's own (global) config through the server's `config.update` route, the one door the
// server owns. Its options are default, plan, accept-edits and don't-ask, in that order: bypass and auto are never
// offered, as the reference's default-mode picker leaves bypass out. The cli.json "Permissions" row is gone. The real
// dialog, the real client and a server that answers the route and reports what it wrote; what is asserted is the drawn
// frame and the requests. Mutation: offer bypass; write the cli.json key instead; keep the old row.
import { expect, test } from "bun:test"
import { CliRenderEvents, InputRenderable } from "@opentui/core"
import { once } from "node:events"
import { DialogConfig } from "../../src/component/dialog-config"
import { renderLocal } from "../fixture/local"
import { json } from "../fixture/tui-client"

test("the default mode row writes `permission_mode` globally", async () => {
  const writes: Array<{ method: string; search: string; body: Record<string, unknown> }> = []
  const configured = { mode: undefined as string | undefined }
  await using setup = await renderLocal({
    width: 100,
    height: 60,
    fetch: async (url, request) => {
      if (url.pathname === "/api/experimental/config") {
        const body = (await request.json()) as Record<string, unknown>
        writes.push({ method: request.method, search: url.search, body })
        if (typeof body.permission_mode === "string") configured.mode = body.permission_mode
        setup.events.emit({ id: `evt_config_${writes.length}`, created: writes.length, type: "config.updated", data: {} })
        return new Response(null, { status: 204 })
      }
      if (url.pathname === "/api/config/effective")
        return json({
          compatibility: true,
          plugins: {},
          hooks: { disabled: false, managed_only: false },
          permissions: { bypass: true, always: true },
          ...(configured.mode ? { permission_mode: configured.mode } : {}),
        })
    },
  })
  setup.dialog.replace(() => <DialogConfig />)
  const until = async (found: (frame: string) => boolean, what: string) => {
    const started = Date.now()
    while (true) {
      await setup.renderOnce()
      const frame = setup.captureCharFrame()
      if (found(frame)) return frame
      if (Date.now() - started > 10_000) throw new Error(`timed out waiting for ${what}:\n${frame}`)
      await Bun.sleep(10)
    }
  }
  const listed = await until((frame) => frame.includes("Settings") && frame.includes("Sidebar"), "the settings list")
  // The retired cli.json row is not listed.
  expect(listed).not.toMatch(/\bPermissions\b/)

  if (!(setup.renderer.currentFocusedRenderable instanceof InputRenderable))
    await once(setup.renderer, CliRenderEvents.FOCUSED_RENDERABLE)
  expect(setup.renderer.currentFocusedRenderable).toBeInstanceOf(InputRenderable)
  await setup.mockInput.typeText("Default permission mode")
  // The typed search text occupies its own line above the matching setting.
  const row = (frame: string) => frame.split("\n").findLast((line) => line.includes("Default permission mode")) ?? ""
  let line = row(await until((frame) => row(frame) !== "", "the default mode row"))
  for (let press = 1; press <= 4; press++) {
    setup.mockInput.pressEnter()
    await until(() => writes.length === press, `write ${press}`)
    const before = line
    line = row(await until((frame) => row(frame) !== before, `the row to show write ${press}`))
  }
  expect(writes.map((write) => write.method)).toEqual(["PATCH", "PATCH", "PATCH", "PATCH"])
  // The route has no location: the write goes to the person's own config, never a project's.
  expect(writes.map((write) => write.search)).toEqual(["", "", "", ""])
  expect(writes.map((write) => write.body)).toEqual([
    { permission_mode: "plan" },
    { permission_mode: "accept-edits" },
    { permission_mode: "dont-ask" },
    { permission_mode: "default" },
  ])
})

// Rows the test gate added (clients-ux-20-p1). The row starts from the mode the server reports (`config.effective`'s
// `permissions.mode`), shows "…" until the server has answered, moves back with ←, and takes one change at a time; a read
// that fails leaves it unknown, and a press then writes nothing. Mutations: start from default; show default before the
// answer; move forward on ←; take a second change while one is in flight; write while the mode is unknown.
async function openRow(input: { effective: () => Promise<Response>; write?: () => Promise<void> }) {
  const writes: Array<Record<string, unknown>> = []
  const setup = await renderLocal({
    width: 100,
    height: 60,
    fetch: async (url, request) => {
      if (url.pathname === "/api/experimental/config") {
        writes.push((await request.json()) as Record<string, unknown>)
        await input.write?.()
        return new Response(null, { status: 204 })
      }
      if (url.pathname === "/api/config/effective") return input.effective()
    },
  })
  setup.dialog.replace(() => <DialogConfig />)
  const until = async (found: (frame: string) => boolean, what: string) => {
    const started = Date.now()
    while (true) {
      await setup.renderOnce()
      const frame = setup.captureCharFrame()
      if (found(frame)) return frame
      if (Date.now() - started > 10_000) throw new Error(`timed out waiting for ${what}:\n${frame}`)
      await Bun.sleep(10)
    }
  }
  await until((frame) => frame.includes("Settings") && frame.includes("Sidebar"), "the settings list")
  if (!(setup.renderer.currentFocusedRenderable instanceof InputRenderable))
    await once(setup.renderer, CliRenderEvents.FOCUSED_RENDERABLE)
  await setup.mockInput.typeText("Default permission mode")
  const row = (frame: string) => frame.split("\n").findLast((line) => line.includes("Default permission mode")) ?? ""
  return { setup, writes, until, row: async (found: (line: string) => boolean, what: string) => row(await until((frame) => found(row(frame)), what)) }
}

const effective = (mode?: string) =>
  json({
    compatibility: true,
    plugins: {},
    hooks: { disabled: false, managed_only: false },
    permissions: { bypass: true, always: true, ...(mode ? { mode } : {}) },
  })

test("the default mode row starts from the server's mode and moves both ways", async () => {
  const answered = Promise.withResolvers<void>()
  const held = Promise.withResolvers<void>()
  let hold = false
  const row = await openRow({
    effective: async () => {
      await answered.promise
      return effective("plan")
    },
    write: () => (hold ? held.promise : Promise.resolve()),
  })
  await using _ = row.setup
  expect(await row.row((line) => line.trim() !== "", "the row")).toContain("…")
  answered.resolve()
  expect(await row.row((line) => /\bplan\b/.test(line), "the server's mode")).not.toContain("…")
  row.setup.mockInput.pressArrow("left")
  await row.until(() => row.writes.length === 1, "the write for ←")
  await row.row((line) => /\bdefault\b/.test(line), "default after ←")
  hold = true
  row.setup.mockInput.pressArrow("right")
  await row.until(() => row.writes.length === 2, "the write for →")
  row.setup.mockInput.pressArrow("right")
  await row.setup.renderOnce()
  held.resolve()
  await row.row((line) => /\bplan\b/.test(line), "plan after →")
  await Bun.sleep(100)
  expect(row.writes).toEqual([{ permission_mode: "default" }, { permission_mode: "plan" }])
})

test("the default mode row writes nothing while the server's mode is unknown", async () => {
  const row = await openRow({ effective: async () => new Response(null, { status: 500 }) })
  await using _ = row.setup
  await row.row((line) => line.includes("…"), "the unknown mode")
  row.setup.mockInput.pressEnter()
  row.setup.mockInput.pressArrow("right")
  await row.setup.renderOnce()
  await Bun.sleep(100)
  expect(row.writes).toEqual([])
})
