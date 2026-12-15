// permissions-3-p1 4.4, the VS Code card's rows (A4, A9): an ask that someone wrote offers no "Always allow". The rows
// are the requests the server really asked (`packages/core/test/fixture/always-requests.json`, pinned by
// `packages/core/test/permission/always.test.ts`): the built-in `.env` ask and a configured `Bash git push *` ask carry
// no `save`, and the default question for a folder outside the project does (the control). Mutation: keep `save` on an
// explicit ask (the core test then rewrites these rows with it, and the card offers Always allow).
import { expect, test } from "bun:test"
import path from "node:path"
import { Orbit } from "@orbit/client"
import type { OrbitEvent } from "@orbit/client"
import { Controller } from "../src/controller"
import type { Item } from "../src/protocol"

type Row = { id: string; request: { action: string; resources: string[]; save?: string[]; metadata?: unknown } }

const rows = (await Bun.file(
  path.join(import.meta.dir, "../../core/test/fixture/always-requests.json"),
).json()) as Row[]
const session = "ses_always"

for (const row of [
  { id: "the built-in .env ask", canSave: false },
  { id: "a configured Bash git push * ask", canSave: false },
  { id: "the default question for a folder outside (control)", canSave: true },
])
  test(`the card for ${row.id} ${row.canSave ? "offers" : "does not offer"} Always allow`, () => {
    const request = rows.find((item) => item.id === row.id)?.request
    if (!request) throw new Error(`no fixture row ${row.id}`)
    const items = new Map<string, Item>()
    const controller = new Controller(
      Orbit.make({ baseUrl: "http://127.0.0.1:9" }),
      "/tmp/none",
      (update) => {
        if (update.type === "item") items.set(update.item.id, update.item)
      },
      () => Promise.resolve("later"),
    )
    controller["session"] = session
    controller.handle({
      id: "evt_always",
      type: "permission.asked",
      created: Date.now(),
      data: { id: "per_always", sessionID: session, ...request },
    } as unknown as OrbitEvent)
    expect(items.get("per_always")).toMatchObject({ type: "permission", canSave: row.canSave })
    controller.dispose()
  })
