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
      return <DialogPrompt title="Integration" value={input.value} onConfirm={() => {}} />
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
  guardRendererText(app.renderer)
  return {
    app,
    async cleanup() {
      app.renderer.destroy()
    },
  }
}


// sweep-m6-a-tui-frames, round 5 (class 9): an integration field's default is put into the prompt dialog's text area
// (`textAnswer` in dialog-integration.tsx, which draws `DialogPrompt` with `value={initial}`). It is drawn written out
// beside a plain default, with the renderer guarded as the product does.
const hostile = "a\u001b]0;pwn\u0007b\u202ec"

test.each([
  { value: hostile, shown: "a\\x1b]0;pwn\\x07b\\u{202e}c" },
  { value: "plaindefault", shown: "plaindefault" },
])("the prompt dialog draws the default $shown", async (row) => {
  await using tmp = await tmpdir()
  const prompt = await mountPrompt({ root: tmp.path, value: row.value })
  try {
    const frame = await prompt.app.waitForFrame((text) => text.includes(row.shown))
    expect(frame.split("\n").join("")).not.toMatch(/\p{C}/u)
  } finally {
    await prompt.cleanup()
  }
})
