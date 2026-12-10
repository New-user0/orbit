/** @jsxImportSource @opentui/solid */
import type { Context, Page } from "@orbit/plugin/tui/context"
import { testRenderTimed } from "../../fixture/render"
import { expect, test, setDefaultTimeout } from "bun:test"
import { ConfigProvider } from "../../../src/config"
import { Keymap } from "../../../src/context/keymap"
import { ThemeProvider, useThemes } from "../../../src/context/theme"
import Storybook from "../../../src/feature-plugins/system/storybook"
import { createDialogApi } from "../../../src/plugin/api"
import { DialogProvider, useDialog } from "../../../src/ui/dialog"
import { ToastProvider } from "../../../src/ui/toast"
import { emptyThemeSource } from "../../fixture/fixture"
import { controlFree, listHeading } from "../../fixture/rewind"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"
import { TUI_STALL_LIMIT } from "../../../../core/test/fixture/runner-stall"

setDefaultTimeout(TUI_STALL_LIMIT)

// clients-ux-5 part 2: the rewind picker's story draws the real picker from fixtures, with every request answered and
// every option acted on inside the story, so exploring it changes nothing. Its fixtures cover a session with edits, one
// with nothing to rewind, one whose code cannot be rewound, and hostile names. It is drawn as `ORBIT_STORY=rewind`
// draws it: the storybook plugin's route, asked for the story with the id `rewind`, with the parts of the plugin
// context the stories use. (The storybook draws its index for an id it does not know.)
async function render(width: number) {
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
    return pages.find((page) => page.name === "storybook")?.render({ data: { story: "rewind" } })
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
    { width, height: 34, kittyKeyboard: true },
  )
  app.renderer.start()
  await app.waitForFrame((frame) => frame.includes("storybook / rewind"))
  return app
}

test.each([64, 120])("the story draws the real picker for each fixture and resets, at %i columns", async (width) => {
  const app = await render(width)
  try {
    const first = await app.waitForFrame((frame) => frame.includes(listHeading) && frame.includes("(current)"))
    for (const control of ["ctrl+g", "ctrl+r"]) expect(first).toContain(control)

    // Each fixture is reached with the next-fixture key; the hostile one draws its names written out (class 9).
    // The label is read from each frame, and each press waits for a frame whose label changed: the frame before the
    // press already names a fixture.
    const fixture = (frame: string) => frame.match(/fixture: ([a-z ]+?)(?: ·|\s{2}|$)/m)?.[1]?.trim()
    const seen = new Set<string>()
    let last = fixture(first)
    for (let press = 0; press < 8 && !seen.has("hostile names"); press++) {
      app.mockInput.pressKey("g", { ctrl: true })
      const frame = await app.waitForFrame((frame) => fixture(frame) !== undefined && fixture(frame) !== last)
      const label = fixture(frame)
      last = label
      if (label) seen.add(label)
      if (label === "hostile names") {
        expect(controlFree(frame)).toBe(true)
        expect(frame).toContain("\\x1b")
      }
      if (label === "nothing to rewind") expect(frame).toContain("This conversation has no prompt to return to.")
    }
    expect(seen).toContain("hostile names")
    expect(seen).toContain("nothing to rewind")

    app.mockInput.pressKey("r", { ctrl: true })
    await app.waitForFrame((frame) => frame.includes(listHeading) && frame.includes("(current)"))
  } finally {
    app.renderer.destroy()
  }
})

// An option chosen in the story acts on the fixture only: the footer names what was chosen and the picker closes.
test("an option chosen in the story is named in its footer", async () => {
  const app = await render(120)
  try {
    await app.waitForFrame((frame) => frame.includes(listHeading) && frame.includes("(current)"))
    app.mockInput.pressArrow("up")
    app.mockInput.pressEnter()
    await app.waitForFrame((frame) => frame.includes("Conversation only"))
    app.mockInput.pressEnter()
    const frame = await app.waitForFrame((frame) => frame.includes("conversation chosen for p3"))
    expect(frame).not.toContain("Do nothing")
  } finally {
    app.renderer.destroy()
  }
})
