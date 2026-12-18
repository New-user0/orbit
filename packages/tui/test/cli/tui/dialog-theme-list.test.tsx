/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { createEffect, on } from "solid-js"
import { testRenderTimed } from "../../fixture/render"
import { tmpdir } from "../../fixture/fixture"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"
import orbitSource from "../../../src/theme/assets/orbit.json" with { type: "json" }

// Class 9 (sweep-m6-a-tui-pickers): a theme's name is the basename of a file in a folder a clone supplies, and the picker
// lists it. A hostile name is written out and a plain one is shown as it is (the control).
// Mutation: put `title: value` back in `DialogThemeList`.
test("the theme picker draws a theme file's name written out", async () => {
  await using tmp = await tmpdir()
  const state = path.join(tmp.path, "state")
  await mkdir(state, { recursive: true })
  const hostile = "a\u001b]0;pwn\u0007b\u202ec\u009bdtheme"
  const [{ ConfigProvider }, { ThemeProvider, useThemes }, { Keymap }, { DialogProvider, useDialog }, { ToastProvider }, { DialogThemeList }] =
    await Promise.all([
      import("../../../src/config"),
      import("../../../src/context/theme"),
      import("../../../src/context/keymap"),
      import("../../../src/ui/dialog"),
      import("../../../src/ui/toast"),
      import("../../../src/component/dialog-theme-list"),
    ])
  const source = { discover: () => Promise.resolve({ [hostile]: structuredClone(orbitSource), plaintheme: structuredClone(orbitSource) }) }

  // The picker lists the themes it finds when it opens, so it opens once discovery has finished.
  function Fixture() {
    const dialog = useDialog()
    const themes = useThemes()
    createEffect(on(() => themes.ready, (ready) => ready && dialog.replace(() => <DialogThemeList />)))
    return null
  }

  const app = await testRenderTimed(
    () => (
      <TestTuiContexts directory={tmp.path} paths={{ home: tmp.path, state, worktree: tmp.path }}>
        <ConfigProvider config={createTuiResolvedConfig()}>
          <Keymap.Provider>
            <ThemeProvider mode="dark" source={source}>
              <ToastProvider>
                <DialogProvider>
                  <Fixture />
                </DialogProvider>
              </ToastProvider>
            </ThemeProvider>
          </Keymap.Provider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 80, height: 30, kittyKeyboard: true },
  )
  app.renderer.start()
  try {
    // The list scrolls to the current theme, so a search brings both rows into view.
    await app.waitForFrame((text) => text.includes("plaintheme"))
    await app.mockInput.typeText("theme")
    const frame = await app.waitForFrame((text) => text.includes("plaintheme") && text.includes("pwn"))
    expect(frame.split("\n").join("")).not.toMatch(/\p{C}/u)
    for (const written of ["\\x1b", "\\x07", "\\u{202e}", "\\x9b"]) expect(frame).toContain(written)
  } finally {
    app.renderer.destroy()
  }
})
