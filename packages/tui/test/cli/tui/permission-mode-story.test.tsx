/** @jsxImportSource @opentui/solid */
// clients-ux-20 T13 (§5.0 row 15, §2.11): the permission mode story, opened as `ORBIT_STORY=permission-mode` opens it (the
// storybook plugin's route with that story asked for), draws the real prompt metadata row against a fixture mode state.
// `m` steps the mode through all six, so each label is drawn; `x` resets to the first state; the footer lists the keys.
// Mutation: draw a copy of the row (a label the real row does not use fails); drop the reset.
import type { Context, Page } from "@orbit/plugin/tui/context"
import { testRenderTimed } from "../../fixture/render"
import { expect, test } from "bun:test"
import { ConfigProvider } from "../../../src/config"
import { Keymap } from "../../../src/context/keymap"
import { ThemeProvider, useThemes } from "../../../src/context/theme"
import Storybook from "../../../src/feature-plugins/system/storybook"
import { createDialogApi } from "../../../src/plugin/api"
import { DialogProvider, useDialog } from "../../../src/ui/dialog"
import { ToastProvider } from "../../../src/ui/toast"
import { emptyThemeSource } from "../../fixture/fixture"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"

const LABELS = ["accept edits", "plan mode", "bypass permissions", "don't ask", "auto mode"]
const SHORT = ["accept", "plan", "bypass", "don't ask", "auto"]

async function render() {
  function Story() {
    const themes = useThemes()
    const pages: Page[] = []
    const context = {
      get theme() {
        return themes.currentTokens()
      },
      keymap: { layer: Keymap.createLayer },
      ui: {
        dialog: createDialogApi(useDialog(), (draw) => draw()),
        router: {
          navigate: () => {},
          register: (page: Page) => {
            pages.push(page)
            return () => {}
          },
        },
        slot: () => () => {},
      },
    } as unknown as Context
    void Storybook.setup(context)
    return pages.find((page) => page.name === "storybook")?.render({ data: { story: "permission-mode" } })
  }
  const app = await testRenderTimed(
    () => (
      <TestTuiContexts>
        <ConfigProvider config={createTuiResolvedConfig()}>
          <Keymap.Provider>
            <ToastProvider>
              <ThemeProvider mode="dark" source={emptyThemeSource}>
                <DialogProvider>
                  <Story />
                </DialogProvider>
              </ThemeProvider>
            </ToastProvider>
          </Keymap.Provider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 120, height: 30, kittyKeyboard: true },
  )
  app.renderer.start()
  return app
}

const settled = async (app: Awaited<ReturnType<typeof render>>) => {
  const seen: string[] = []
  while (seen.length < 4 || seen.at(-1) !== seen.at(-2) || seen.at(-2) !== seen.at(-3)) {
    if (seen.length > 200) throw new Error(`the frame does not settle:\n${seen.at(-1)}`)
    await app.renderOnce()
    await Bun.sleep(1)
    seen.push(app.captureCharFrame())
  }
  return seen.at(-1)!
}

test("the story renders the real row", async () => {
  const app = await render()
  try {
    const first = await app.waitForFrame((frame) => frame.includes("storybook / permission mode"), { timeout: 10_000 })
    // The footer lists every key of the story.
    for (const key of [/(^|\s)m\s/, /(^|\s)b\s/, /(^|\s)n\s/, /shift\+tab\s/, /(^|\s)w\s/, /(^|\s)x\s/, /(^|\s)esc\s/])
      expect([String(key), key.test(first)]).toEqual([String(key), true])

    // `m` steps through all six modes: each label is drawn once on the way, and the sixth press is back at the start.
    const start = await settled(app)
    const seen = new Set<string>()
    for (let press = 1; press <= 6; press++) {
      app.mockInput.pressKey("m")
      const frame = await settled(app)
      LABELS.forEach((label, index) => {
        if (frame.includes(`${label} on`) || frame.includes(`${SHORT[index]} on`)) seen.add(label)
      })
    }
    expect([...seen].sort()).toEqual([...LABELS].sort())
    expect(await settled(app)).toBe(start)

    // `x` resets whatever was changed.
    app.mockInput.pressKey("m")
    app.mockInput.pressKey("w")
    app.mockInput.pressKey("b")
    await settled(app)
    app.mockInput.pressKey("x")
    expect(await settled(app)).toBe(start)

    // Rows the test gate added (clients-ux-20-p1). Shift+Tab runs the real ring against the fixture, and the row shows
    // what the fixture answered; `w` narrows the row to 40 columns, where the label is the short one; `n` makes the
    // fixture refuse the next selection, whose message becomes the status while the mode stays; `b` puts bypass in the
    // fixture's available modes. Mutations: draw the row at the terminal's width; drop any of these keys.
    app.mockInput.pressTab({ shift: true })
    expect(await settled(app)).toContain("accept edits on")
    app.mockInput.pressKey("w")
    const narrow = await settled(app)
    expect(narrow).toContain("accept on")
    // At 40 columns the row has no room for the agent, as a 40-column terminal has none.
    expect(narrow).not.toContain("Build")
    app.mockInput.pressKey("n")
    expect(await settled(app)).toContain("Next selection will be refused")
    app.mockInput.pressTab({ shift: true })
    const refused = await settled(app)
    expect(refused).toContain("Selection refused")
    expect(refused).toContain("accept on")
    app.mockInput.pressKey("b")
    expect(await settled(app)).toContain("plan, bypass")
  } finally {
    app.renderer.destroy()
  }
})
