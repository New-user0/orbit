/** @jsxImportSource @opentui/solid */
import { InputRenderable } from "@opentui/core"
import { testRenderTimed } from "../../fixture/render"
import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { onMount } from "solid-js"
import { emptyThemeSource, tmpdir } from "../../fixture/fixture"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"

test("draws a category header and a footer of hostile text written out (class 9)", async () => {
  await using tmp = await tmpdir()
  const hostile = "a\u001b]0;pwn\u0007b‮c\u009bd​e"
  const state = path.join(tmp.path, "state")
  await mkdir(state, { recursive: true })
  const config = createTuiResolvedConfig()
  const [
    { ConfigProvider },
    { ThemeProvider },
    { Keymap },
    { DialogProvider, useDialog },
    { DialogSelect },
    { ToastProvider },
  ] = await Promise.all([
    import("../../../src/config"),
    import("../../../src/context/theme"),
    import("../../../src/context/keymap"),
    import("../../../src/ui/dialog"),
    import("../../../src/ui/dialog-select"),
    import("../../../src/ui/toast"),
  ])

  function Fixture() {
    const dialog = useDialog()
    onMount(() =>
      dialog.replace(() => (
        <DialogSelect
          title="Models"
          flat
          options={[
            { title: "Hostile Model", category: hostile, footer: hostile, value: "h" },
            { title: "Plain Model", category: "plainprovider", footer: "plainfooter", value: "p" },
          ]}
        />
      )),
    )
    return null
  }

  const app = await testRenderTimed(
    () => (
      <TestTuiContexts directory={tmp.path} paths={{ home: tmp.path, state, worktree: tmp.path }}>
        <ConfigProvider config={config}>
          <Keymap.Provider>
            <ThemeProvider mode="dark" source={emptyThemeSource}>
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
    { width: 80, height: 24, kittyKeyboard: true },
  )
  app.renderer.start()
  try {
    await app.waitFor(() => app.renderer.currentFocusedEditor instanceof InputRenderable)
    // The category heads its options' rows.
    const frame = await app.waitForFrame((text) => text.includes("plainprovider"))
    expect(frame.split("\n").join("")).not.toMatch(/\p{C}/u)
    for (const written of ["\\x1b", "\\x07", "\\u{202e}", "\\x9b", "\\u{200b}"]) expect(frame).toContain(written)
    expect(frame).toContain("plainfooter")

    // A search lists the options together, each with its category at the end of its row.
    await app.mockInput.typeText("Model")
    const searched = await app.waitForFrame((text) =>
      text.split("\n").some((row) => row.includes("Plain Model") && row.includes("plainprovider")),
    )
    expect(searched.split("\n").join("")).not.toMatch(/\p{C}/u)
    expect(searched).toContain("\\x1b")
  } finally {
    app.renderer.destroy()
  }
})

// FU-M4-120, class 9: the production picker (DialogModel) and the model text that the prompt and Home draw
// (`local.model.parsed()`) take provider and model names from the catalog; a hostile name is written out, and the same
// rows with plain names show them unchanged (the control).
test.each([
  ["hostile", "Hostile\u001b]0;pwn\u0007‮\u009b​", "Prov\u001b]0;pwn\u0007‮\u009b​"],
  ["plain", "Plain Model", "Plain Provider"],
])("model text of the %s catalog entry reaches the picker and parsed() written out (class 9)", async (kind, name, providerName) => {
  const { renderLocal, model } = await import("../../fixture/local")
  const { json } = await import("../../fixture/tui-client")
  const { DialogModel } = await import("../../../src/component/dialog-model")
  await using app = await renderLocal({
    models: [{ ...model("one"), name }],
    fetch: async (url) => {
      if (url.pathname === "/api/provider")
        return json({ location: { directory: url.searchParams.get("location[directory]") ?? "" }, data: [{ id: "provider", name: providerName }] })
    },
  })
  await app.data.location.sync()
  const parsed = app.local.model.parsed()
  app.dialog.replace(() => <DialogModel />)
  await app.waitForFrame((text) => text.includes("Select model"))
  await app.waitForVisualIdle()
  const drawn = app.captureCharFrame()
  expect(drawn.split("\n").join("")).not.toMatch(/\p{C}/u)
  if (kind === "plain") {
    expect(parsed).toMatchObject({ model: name, provider: providerName })
    expect(drawn).toContain(name)
    expect(drawn).not.toContain("\\x1b")
    return
  }
  expect(parsed.model).toBe("Hostile\\x1b]0;pwn\\x07\\u{202e}\\x9b\\u{200b}")
  expect(parsed.provider).not.toMatch(/\p{C}/u)
  for (const written of ["\\x1b", "\\x07", "\\u{202e}", "\\x9b", "\\u{200b}"]) expect(drawn).toContain(written)
})

// The same picker with a connected provider lists the Favorites and Recent sections, which build their rows apart from the
// main list; a hostile model or provider name is written out there too (class 9).
test("the Favorites and Recent sections of the model picker write out a hostile model and provider name (class 9)", async () => {
  const { renderLocal, model } = await import("../../fixture/local")
  const { json } = await import("../../fixture/tui-client")
  const { DialogModel } = await import("../../../src/component/dialog-model")
  await using app = await renderLocal({
    models: [
      { ...model("one"), name: "F\u001b" },
      { ...model("two"), name: "R\u0007\u202e\u009b\u200b" },
      // Its provider is not in the catalog, so its rows name the provider by id.
      { ...model("three"), providerID: "ghost", name: "G" },
    ],
    preferences: {
      // The second favorite is no model of the catalog and has no row.
      favorite: [
        { providerID: "provider", modelID: "one" },
        { providerID: "ghost", modelID: "three" },
        { providerID: "provider", modelID: "gone" },
      ],
      recent: [{ providerID: "provider", modelID: "two" }],
    },
    fetch: async (url) => {
      const location = { directory: url.searchParams.get("location[directory]") ?? "" }
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "provider", name: "P\u001b\u0007" }] })
      if (url.pathname === "/api/integration")
        return json({
          location,
          data: [
            {
              id: "provider",
              name: "Provider",
              methods: [{ type: "key" }],
              connections: [{ type: "credential", method: "key", id: "cred", label: "Provider" }],
            },
          ],
        })
    },
  })
  await app.data.location.sync()
  app.dialog.replace(() => <DialogModel />)
  await app.waitForFrame((text) => text.includes("Favorites"))
  await app.waitForVisualIdle()
  const drawn = app.captureCharFrame()
  expect(drawn).toContain("Recent")
  expect(drawn).toContain("G ghost")
  expect(drawn.split("\n").join("")).not.toMatch(/\p{C}/u)
  for (const written of ["F\\x1b", "R\\x07\\u{202e}\\x9b\\u{200b}", "P\\x1b\\x07"]) expect(drawn).toContain(written)
})

// parsed() names what the prompt and Home draw: a prompt before any model exists, and a model whose provider the catalog
// does not list, which is named by its id.
test("parsed() names the missing choice and the unlisted provider as plain text", async () => {
  const { renderLocal, model } = await import("../../fixture/local")
  await using empty = await renderLocal({ models: [] })
  expect(empty.local.model.parsed()).toEqual({
    provider: "Connect a provider",
    model: "No provider selected",
    reasoning: false,
  })
  await using unlisted = await renderLocal({ models: [{ ...model("three"), providerID: "ghost", name: "G" }] })
  await unlisted.data.location.sync()
  expect(unlisted.local.model.parsed()).toMatchObject({ provider: "ghost", model: "G" })
})
