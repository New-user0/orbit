/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { InputRenderable } from "@opentui/core"
import type { ConfigUpdateInput } from "@orbit/client/promise"
import { DialogConfig } from "../../src/component/dialog-config"
import { Toast } from "../../src/ui/toast"
import { renderLocal } from "../fixture/local"
import { json } from "../fixture/tui-client"

// clients-ux-20 T8 (§5.0 row 13, §2.6). The row reads the last user document that sets the mode and writes globally.
// Reading the effective mode, taking the first user value or starting at default changes the first drawn value.
// Offering bypass or auto, writing cli.json or keeping the old Permissions row also breaks this test.
test("the default mode row writes `permission_mode` globally", async () => {
  const row = await openRow({
    read: (writes) =>
      json([
        { type: "document", scope: "user", info: { permission_mode: "default" } },
        {
          type: "document",
          scope: "user",
          info: { permission_mode: writes.at(-1)?.permission_mode ?? "accept-edits" },
        },
        { type: "document", scope: "user", info: {} },
        { type: "document", scope: "project", trusted: true, info: { permission_mode: "plan" } },
      ]),
  })
  await using _ = row.setup
  expect(row.listed).not.toMatch(/\bPermissions\b/)
  expect(await row.mode()).toBe("accept-edits")
  for (const next of ["dont-ask", "default", "plan", "accept-edits"]) {
    row.setup.mockInput.pressEnter()
    await row.until((frame) => value(frame) === next, `the row to show ${next}`)
  }
  expect(row.writes).toEqual([
    { permission_mode: "dont-ask" },
    { permission_mode: "default" },
    { permission_mode: "plan" },
    { permission_mode: "accept-edits" },
  ])
  expect(row.patches).toEqual(Array(4).fill({ method: "PATCH", search: "" }))
})

const user = (mode: string) => json([{ type: "document", scope: "user", info: { permission_mode: mode } }])

// The search input repeats the title without the setting's value.
const value = (frame: string) =>
  frame
    .split("\n")
    .findLast((line) => line.includes("Default permission mode"))
    ?.match(/Default permission mode\s+(\S+)/)?.[1]

async function openRow(input: {
  read: (writes: ConfigUpdateInput[]) => Response | Promise<Response>
  write?: (count: number) => Response | Promise<void> | undefined
}) {
  const writes: ConfigUpdateInput[] = []
  const patches: Array<{ method: string; search: string }> = []
  const setup = await renderLocal({
    width: 100,
    height: 60,
    fetch: async (url, request) => {
      // Let renderLocal answer its own location-specific startup read.
      if (url.pathname === "/api/config" && request.method === "GET" && !url.search) return input.read(writes)
      if (url.pathname === "/api/experimental/config") {
        patches.push({ method: request.method, search: url.search })
        writes.push((await request.json()) as ConfigUpdateInput)
        return (await input.write?.(writes.length)) ?? new Response(null, { status: 204 })
      }
      if (url.pathname === "/api/config/effective")
        return json({
          compatibility: true,
          plugins: {},
          hooks: { disabled: false, managed_only: false },
          permissions: { bypass: true, always: true, mode: "plan" },
        })
    },
  })
  setup.dialog.replace(() => (
    <>
      <DialogConfig />
      <Toast />
    </>
  ))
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
  await until(() => setup.renderer.currentFocusedRenderable instanceof InputRenderable, "the search input to focus")
  await setup.mockInput.typeText("Default permission mode")
  const mode = async () => value(await until((frame) => !!value(frame) && value(frame) !== "…", "the server's mode"))
  return { setup, writes, patches, listed, until, mode }
}

test("the default mode row starts from the server's mode and moves both ways", async () => {
  const answered = Promise.withResolvers<void>()
  const held = Promise.withResolvers<void>()
  const row = await openRow({
    read: async (writes) => {
      await answered.promise
      return user(writes.at(-1)?.permission_mode ?? "plan")
    },
    write: (count) => (count === 2 ? held.promise : undefined),
  })
  await using _ = row.setup
  expect(value(await row.until((frame) => !!value(frame), "the row"))).toBe("…")
  answered.resolve()
  expect(await row.mode()).toBe("plan")
  row.setup.mockInput.pressArrow("left")
  await row.until((frame) => value(frame) === "default", "default after ←")
  row.setup.mockInput.pressArrow("right")
  await row.until(() => row.writes.length === 2, "the write for →")
  row.setup.mockInput.pressArrow("right")
  await row.setup.renderOnce()
  held.resolve()
  await row.until((frame) => value(frame) === "plan", "plan after →")
  await Bun.sleep(100)
  expect(row.writes).toEqual([{ permission_mode: "default" }, { permission_mode: "plan" }])
})

test("the default mode row writes nothing while the server's mode is unknown", async () => {
  const row = await openRow({ read: () => new Response(null, { status: 500 }) })
  await using _ = row.setup
  expect(value(await row.until((frame) => frame.includes("500"), "the read error"))).toBe("…")
  row.setup.mockInput.pressEnter()
  row.setup.mockInput.pressArrow("right")
  await row.setup.renderOnce()
  await Bun.sleep(100)
  expect(row.writes).toEqual([])
})

test("the default mode row shows the user scope's value read back after a write", async () => {
  const held = Promise.withResolvers<void>()
  const reads: number[] = []
  const row = await openRow({
    read: async (writes) => {
      reads.push(writes.length)
      if (!writes.length) return user("plan")
      await held.promise
      return user("dont-ask")
    },
  })
  await using _ = row.setup
  expect(await row.mode()).toBe("plan")
  row.setup.mockInput.pressEnter()
  await row.until(() => reads.includes(1), "GET /api/config after PATCH")
  expect(row.writes).toEqual([{ permission_mode: "accept-edits" }])
  row.setup.mockInput.pressEnter()
  await row.setup.renderOnce()
  held.resolve()
  await row.until((frame) => value(frame) === "dont-ask", "the user mode read back")
  await Bun.sleep(100)
  expect(row.writes).toHaveLength(1)
  expect(reads).toEqual([0, 1])
})

test("the default mode row draws default for an unknown user mode and ignores other scopes", async () => {
  for (const info of [{ permission_mode: "turbo\u001b[31m" }, {}]) {
    const answered = Promise.withResolvers<Response>()
    const row = await openRow({ read: () => answered.promise })
    await using _ = row.setup
    answered.resolve(
      json([
        { type: "document", scope: "remote", info: { permission_mode: "plan" } },
        ...("permission_mode" in info ? [{ type: "document", scope: "user", info: { permission_mode: "plan" } }] : []),
        { type: "document", scope: "user", info },
        ...["project", "local", "flag", "managed"].map((scope) => ({
          type: "document",
          scope,
          trusted: true,
          info: { permission_mode: "plan" },
        })),
      ]),
    )
    const frame = await row.until((frame) => {
      expect(frame).not.toContain("turbo")
      return !!value(frame) && value(frame) !== "…"
    }, "the fallback mode")
    expect(value(frame)).toBe("default")
  }
})

test("the default mode row reads unscoped bypass and auto but cycles to default", async () => {
  for (const mode of ["bypass", "auto"]) {
    const row = await openRow({
      read: (writes) =>
        json([
          { type: "document", info: { permission_mode: writes.at(-1)?.permission_mode ?? mode } },
          { type: "directory", scope: "user", path: "/config" },
        ]),
    })
    await using _ = row.setup
    expect(await row.mode()).toBe(mode)
    row.setup.mockInput.pressEnter()
    await row.until((frame) => value(frame) === "default", "default after Enter")
    expect(row.writes).toEqual([{ permission_mode: "default" }])
  }
})

test("the default mode row clears the mode and writes nothing more after a failed read-back", async () => {
  const row = await openRow({ read: (writes) => (writes.length ? new Response(null, { status: 500 }) : user("plan")) })
  await using _ = row.setup
  expect(await row.mode()).toBe("plan")
  row.setup.mockInput.pressEnter()
  expect(value(await row.until((frame) => frame.includes("500"), "the read-back error"))).toBe("…")
  row.setup.mockInput.pressEnter()
  await row.setup.renderOnce()
  await Bun.sleep(100)
  expect(row.writes).toEqual([{ permission_mode: "accept-edits" }])
})

test("the default mode row keeps the last read mode after a failed write", async () => {
  const row = await openRow({ read: () => user("plan"), write: () => new Response(null, { status: 500 }) })
  await using _ = row.setup
  expect(await row.mode()).toBe("plan")
  row.setup.mockInput.pressEnter()
  expect(value(await row.until((frame) => frame.includes("500"), "the write error"))).toBe("plan")
  expect(row.writes).toEqual([{ permission_mode: "accept-edits" }])
})
