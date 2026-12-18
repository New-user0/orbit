/** @jsxImportSource @opentui/solid */
import { testRenderTimed } from "../../fixture/render"
import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { onCleanup } from "solid-js"
import { guardRendererText } from "../../../src/util/renderer"
import { emptyThemeSource, tmpdir } from "../../fixture/fixture"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"
import { TestTuiContexts } from "../../fixture/tui-environment"

async function mountPrompt(input: {
  root: string
  value: string
  onEditor: (value: string) => Promise<string | undefined>
  onConfirm: (value: string) => void
}) {
  const state = path.join(input.root, "state")
  await mkdir(state, { recursive: true })

  const [{ DialogProvider }, { DialogPrompt }, { ThemeProvider }, { ConfigProvider }, { ToastProvider }, { Keymap }] =
    await Promise.all([
      import("../../../src/ui/dialog"),
      import("../../../src/ui/dialog-prompt"),
      import("../../../src/context/theme"),
      import("../../../src/config"),
      import("../../../src/ui/toast"),
      import("../../../src/context/keymap"),
    ])

  function Harness() {
    const resolvedConfig = createTuiResolvedConfig({
      keybinds: {},
      leader: { timeout: 1000 },
    })

    function Prompt() {
      onCleanup(Keymap.use().mode.push("modal"))
      return <DialogPrompt title="Agent prompt" value={input.value} onEditor={input.onEditor} onConfirm={input.onConfirm} />
    }

    return (
      <TestTuiContexts
        directory={input.root}
        paths={{
          home: input.root,
          state,
          worktree: input.root,
        }}
      >
        <ConfigProvider config={resolvedConfig}>
          <Keymap.Provider>
            <ThemeProvider mode="dark" source={emptyThemeSource}>
              <ToastProvider>
                <DialogProvider>
                  <Prompt />
                </DialogProvider>
              </ToastProvider>
            </ThemeProvider>
          </Keymap.Provider>
        </ConfigProvider>
      </TestTuiContexts>
    )
  }

  const app = await testRenderTimed(() => <Harness />, { kittyKeyboard: true, width: 70, height: 16 })
  app.renderer.start()
  // The product guards the renderer before it draws; the text box takes its values after this.
  guardRendererText(app.renderer)
  return {
    app,
    async cleanup() {
      app.renderer.destroy()
    },
  }
}

// sweep-m6-a-tui-frames, round 6 (class 9): the prompt dialog keeps the text it is given and the text the person's editor
// gives back (`textarea.setText(next)`, ctrl+g) as they are, with the renderer guarded as the product has it, and sends
// that text. A caller whose value the person did not write (an integration's default, a plugin's value, an account
// label) writes it out before it passes it: dialog-integration.test.tsx and body-sinks.test.tsx draw those. Mutation:
// write out the value a text area is given (the round 5 guard on `EditBuffer.setText`) and this row fails.
const own = "shalom\u200fworld\u200bzero"

test("the prompt dialog keeps the person's own text from their editor and sends it unchanged", async () => {
  await using tmp = await tmpdir()
  const confirmed: string[] = []
  const prompt = await mountPrompt({
    root: tmp.path,
    value: "draft",
    onEditor: async () => own,
    onConfirm: (value) => confirmed.push(value),
  })
  try {
    await prompt.app.waitForFrame((text) => text.includes("draft"))
    prompt.app.mockInput.pressKey("g", { ctrl: true })
    await prompt.app.waitFor(() => prompt.app.renderer.currentFocusedEditor?.plainText.includes("zero") === true)
    expect(prompt.app.renderer.currentFocusedEditor?.plainText).toBe(own)
    prompt.app.mockInput.pressEnter()
    await prompt.app.waitFor(() => confirmed.length === 1)
    expect(confirmed).toEqual([own])
  } finally {
    await prompt.cleanup()
  }
})
