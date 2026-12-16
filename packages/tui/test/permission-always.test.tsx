/** @jsxImportSource @opentui/solid */
// permissions-3-p1 4.4, the terminal UI's and Mini's rows (A1, A2, A6, A7): an ask that someone wrote offers no
// "Always allow". The rows are the requests the server really asked (`packages/core/test/fixture/always-requests.json`,
// pinned by `packages/core/test/permission/always.test.ts`): the built-in `.env` ask and a configured `Bash git push *`
// ask carry no `save`, and the default question for a folder outside the project does (the control). Both prompts are
// drawn as the real components and read from the screen. Mutation: keep `save` on an explicit ask (the core test then
// rewrites these rows with it, and they draw "Always allow").
import os from "node:os"
import path from "node:path"
import { expect, test } from "bun:test"
import type { PermissionRequest } from "@orbit/client"
import { testRenderTimed } from "./fixture/render"
import { ConfigProvider } from "../src/config"
import { ClientProvider } from "../src/context/client"
import { DataProvider } from "../src/context/data"
import { Keymap } from "../src/context/keymap"
import { InteractivityProvider } from "../src/context/interactivity"
import { LocationProvider } from "../src/context/location"
import { ThemeProvider } from "../src/context/theme"
import { RunPermissionBody } from "../src/mini/footer.permission"
import { RUN_THEME_FALLBACK } from "../src/mini/theme"
import { PermissionPrompt } from "../src/routes/session/permission"
import { ToastProvider } from "../src/ui/toast"
import { emptyThemeSource, tmpdir } from "./fixture/fixture"
import { createApi, createEventStream, createFetch, json } from "./fixture/tui-client"
import { TestTuiContexts } from "./fixture/tui-environment"
import { createTuiResolvedConfig } from "./fixture/tui-runtime"

type Row = { id: string; request: Omit<PermissionRequest, "id" | "sessionID"> }

const root = `${os.tmpdir().replaceAll("\\", "/")}/always-root`
const rows = (
  (await Bun.file(path.join(import.meta.dir, "../../core/test/fixture/always-requests.json")).json()) as Row[]
).map((row): Row => JSON.parse(JSON.stringify(row).replaceAll("{root}", root)))
const row = (id: string) => {
  const found = rows.find((item) => item.id === id)
  if (!found) throw new Error(`no fixture row ${id}`)
  return found
}
const explicit = ["the built-in .env ask", "a configured Bash git push * ask"]
const control = "the default question for a folder outside (control)"

// A wrapped frame is compared without its line breaks and padding.
const squash = (value: string) => value.replace(/\s+/g, "")

async function drawPrompt(request: Row["request"]) {
  await using tmp = await tmpdir()
  const transport = createFetch((url) => {
    if (url.pathname === "/api/session/ses_always")
      return json({
        data: {
          id: "ses_always",
          title: "Always session",
          projectID: "proj_test",
          location: { directory: tmp.path },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 0, updated: 0 },
        },
      })
  }, createEventStream())
  const app = await testRenderTimed(
    () => (
      <TestTuiContexts directory={tmp.path} paths={{ home: tmp.path, state: tmp.path, worktree: tmp.path }}>
        <ConfigProvider config={createTuiResolvedConfig({ animations: false })}>
          <Keymap.Provider>
            <ClientProvider api={createApi(transport.fetch)}>
              <DataProvider directory={tmp.path}>
                <LocationProvider>
                  <ThemeProvider mode="dark" source={emptyThemeSource}>
                    <ToastProvider>
                      <InteractivityProvider enabled>
                        <PermissionPrompt request={{ id: "per_always", sessionID: "ses_always", ...request }} />
                      </InteractivityProvider>
                    </ToastProvider>
                  </ThemeProvider>
                </LocationProvider>
              </DataProvider>
            </ClientProvider>
          </Keymap.Provider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 160, height: 40, kittyKeyboard: true },
  )
  try {
    app.renderer.start()
    await app.renderOnce()
    await Bun.sleep(0)
    await app.renderOnce()
    return squash(app.captureCharFrame())
  } finally {
    app.renderer.destroy()
  }
}

async function drawMini(request: Row["request"]) {
  const app = await testRenderTimed(
    () => (
      <RunPermissionBody
        request={{ id: "per_always", sessionID: "ses_always", ...request }}
        theme={RUN_THEME_FALLBACK.footer}
        block={RUN_THEME_FALLBACK.block}
        onReply={() => {}}
      />
    ),
    { width: 160, height: 40 },
  )
  try {
    await app.renderOnce()
    await Bun.sleep(0)
    await app.renderOnce()
    return squash(app.captureCharFrame())
  } finally {
    app.renderer.destroy()
  }
}

const clients = [
  { name: "the session prompt", draw: drawPrompt },
  { name: "Mini's footer", draw: drawMini },
]

for (const client of clients) {
  for (const id of explicit)
    test(`${client.name} offers no Always allow for ${id}`, async () => {
      const frame = await client.draw(row(id).request)
      expect(frame).toContain("Allowonce")
      expect(frame).not.toContain("Alwaysallow")
    })

  test(`${client.name} offers Always allow for ${control}`, async () => {
    const frame = await client.draw(row(control).request)
    expect(frame).toContain("Allowonce")
    expect(frame).toContain("Alwaysallow")
  })
}
