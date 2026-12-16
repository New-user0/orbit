import { expect, test } from "bun:test"
import { InputRenderable } from "@opentui/core"
import { readFile, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { canLinkFile } from "../../core/test/fixture/symlink"
import { editKeybindings } from "../src/component/keybindings-toast"
import { KeybindingsFile } from "../src/config/keybindings-file"
import { createAppFixture, promptReady } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { directory, json } from "./fixture/tui-client"

// The whole path from a keybindings file in the config folder to a key press in the running app.

test("a key from the keybindings file opens the command in its context", async () => {
  await using state = await tmpdir()
  await using config = await tmpdir()
  await writeFile(
    path.join(config.path, "keybindings.json"),
    '{ "contexts": { "global": { "help.show": "ctrl+alt+h" } } }',
  )
  await using setup = await createAppFixture({
    state: state.path,
    configPath: path.join(config.path, "cli.json"),
    config: { animations: false },
  })

  await setup.ready
  await setup.waitForFrame((frame) => promptReady(frame))
  setup.mockInput.pressKey("h", { ctrl: true, meta: true })
  await setup.waitForFrame((frame) => frame.includes("esc/enter"))
})

test("the same key does nothing without the file", async () => {
  await using state = await tmpdir()
  await using config = await tmpdir()
  await using setup = await createAppFixture({
    state: state.path,
    configPath: path.join(config.path, "cli.json"),
    config: { animations: false },
  })

  await setup.ready
  await setup.waitForFrame((frame) => promptReady(frame))
  setup.mockInput.pressKey("h", { ctrl: true, meta: true })
  await setup.renderOnce()
  await Bun.sleep(100)
  expect(setup.captureCharFrame()).not.toContain("esc/enter")
})

test("says once what it left out of the file, and uses the rest", async () => {
  await using state = await tmpdir()
  await using config = await tmpdir()
  await writeFile(
    path.join(config.path, "keybindings.json"),
    '{ "bindings": { "no.such.command": "ctrl+z", "help.show": "ctrl+alt+h" } }',
  )
  await using setup = await createAppFixture({
    state: state.path,
    configPath: path.join(config.path, "cli.json"),
    config: { animations: false },
  })

  await setup.ready
  const frame = await setup.waitForFrame((frame) => frame.includes("Keybindings file: 1 note"))
  expect(frame).toContain('"no.such.command" is not a command')
  expect(frame).toContain("Edit keybindings")
  setup.mockInput.pressKey("h", { ctrl: true, meta: true })
  await setup.waitForFrame((frame) => frame.includes("esc/enter"))
})

test.each([
  [true, "keeps the line"],
  [false, "deletes to the end of the line"],
])("with a chord on ctrl+k in the file: %s, ctrl+k in the prompt %s", async (chord) => {
  await using state = await tmpdir()
  await using config = await tmpdir()
  if (chord)
    await writeFile(path.join(config.path, "keybindings.json"), '{ "bindings": { "help.show": "ctrl+k ctrl+s" } }')
  await using setup = await createAppFixture({
    state: state.path,
    configPath: path.join(config.path, "cli.json"),
    config: { animations: false },
  })

  await setup.ready
  await setup.waitForFrame((frame) => promptReady(frame))
  await setup.mockInput.typeText("hello")
  await setup.waitForFrame((frame) => frame.includes("› hello"))
  setup.mockInput.pressKey("a", { ctrl: true })
  setup.mockInput.pressKey("k", { ctrl: true })
  await setup.renderOnce()
  await Bun.sleep(50)

  // A chord takes the first key of every other binding of that key, so ctrl+k waits for a second stroke instead of
  // deleting what follows the cursor.
  expect(setup.captureCharFrame().includes("› hello")).toBe(chord)
})

test.each([
  ["prompt", true],
  ["mini", false],
])(
  "a key given to prompt.clear in the %s context clears the prompt only if that is the prompt's: %s",
  async (context, clears) => {
    await using state = await tmpdir()
    await using config = await tmpdir()
    await writeFile(
      path.join(config.path, "keybindings.json"),
      JSON.stringify({ contexts: { [context]: { "prompt.clear": "ctrl+alt+x" } } }),
    )
    await using setup = await createAppFixture({
      state: state.path,
      configPath: path.join(config.path, "cli.json"),
      config: { animations: false },
    })

    await setup.ready
    await setup.waitForFrame((frame) => promptReady(frame))
    await setup.mockInput.typeText("hello")
    await setup.waitForFrame((frame) => frame.includes("› hello"))
    setup.mockInput.pressKey("x", { ctrl: true, meta: true })
    await setup.renderOnce()
    await Bun.sleep(100)

    expect(setup.captureCharFrame().includes("› hello")).toBe(!clears)
  },
)

const location = { directory, project: { id: "project", directory, canonical: directory } }
const session = {
  id: "ses_keys",
  title: "Session for keys",
  projectID: "project",
  location: { directory },
  agent: "build",
  model: { providerID: "provider", id: "model" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}

test.each([
  ["session", true],
  ["dialog", false],
])(
  "a key given to a session command in the %s context toggles the sidebar only if that is the session's: %s",
  async (context, toggles) => {
    await using state = await tmpdir()
    await using config = await tmpdir()
    await writeFile(
      path.join(config.path, "keybindings.json"),
      JSON.stringify({ contexts: { [context]: { "session.sidebar.toggle": "ctrl+y" } } }),
    )
    await using setup = await createAppFixture({
      state: state.path,
      configPath: path.join(config.path, "cli.json"),
      args: { sessionID: session.id },
      config: { animations: false },
      fetch: (url) => {
        if (url.pathname === "/api/fs/list") return json({ location, data: [] })
        if (url.pathname === "/api/location") return json(location)
        if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
        if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
        if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
          return json({ data: [], cursor: {} })
        if (url.pathname === "/api/agent")
          return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
        if (url.pathname === "/api/provider") return json({ location, data: [{ id: "provider", name: "Provider" }] })
        if (url.pathname === "/api/model")
          return json({ location, data: [{ id: "model", providerID: "provider", name: "Model", variants: [] }] })
      },
    })
    await setup.ready
    await setup.waitForFrame((frame) => promptReady(frame))

    // The command list names the command by what it would do and shows the key the keymap holds for it.
    const listed = async () => {
      setup.mockInput.pressKey("p", { ctrl: true })
      await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof InputRenderable)
      await setup.mockInput.typeText("sidebar")
      const frame = await setup.waitForFrame((frame) => /(Show|Hide) sidebar/.test(frame))
      setup.mockInput.pressEscape()
      await setup.waitForFrame((frame) => !frame.includes("Commands"))
      return frame.split("\n").find((line) => /(Show|Hide) sidebar/.test(line))
    }

    const before = await listed()
    expect(before).toContain("Show sidebar")
    expect(before?.includes("ctrl+y")).toBe(toggles)

    setup.mockInput.pressKey("y", { ctrl: true })
    await setup.renderOnce()
    await Bun.sleep(200)
    await setup.renderOnce()
    expect((await listed())?.includes("Hide sidebar")).toBe(toggles)
  },
)

test("a change to the file while the app runs reaches the keys of the text area too", async () => {
  await using state = await tmpdir()
  await using config = await tmpdir()
  await using setup = await createAppFixture({
    state: state.path,
    configPath: path.join(config.path, "cli.json"),
    config: { animations: false },
  })

  await setup.ready
  await setup.waitForFrame((frame) => promptReady(frame))
  await setup.mockInput.typeText("hello")
  await setup.waitForFrame((frame) => frame.includes("› hello"))
  setup.mockInput.pressKey("a", { ctrl: true })
  setup.mockInput.pressKey("g", { ctrl: true })
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain("› hello")

  // ctrl+k deletes to the end of the line, and the file gives that to ctrl+g.
  await writeFile(
    path.join(config.path, "keybindings.json"),
    '{ "bindings": { "input.delete.to.line.end": "ctrl+g" } }',
  )
  const deadline = Date.now() + 5000
  while (setup.captureCharFrame().includes("› hello")) {
    if (Date.now() > deadline) throw new Error("The text area never took the key from the file")
    setup.mockInput.pressKey("a", { ctrl: true })
    setup.mockInput.pressKey("g", { ctrl: true })
    await setup.renderOnce()
    await Bun.sleep(50)
  }

  // The text area's keys rank below the app's own, as they did before the reload: ctrl+d still exits from an empty
  // prompt and is not taken by the text area's ctrl+d, which deletes a character.
  setup.mockInput.pressKey("d", { ctrl: true })
  await setup.waitFor(() => setup.renderer.isDestroyed)
})

function recordedToasts() {
  const shown: { variant: string; title?: string; message: string }[] = []
  return { shown, toast: { show: (options: (typeof shown)[number]) => void shown.push(options) } as never }
}

// FU-M2-124, D2: opening the keybindings file says which file it opened, and whether Orbit wrote the template first. It
// opens what is at the path, a link included; `create` only refuses to write through one.
test("editing the keybindings says it created the file", async () => {
  await using config = await tmpdir()
  const file = path.join(config.path, "keybindings.json")

  const edited = await editFromPalette(config.path, "Created")

  expect(edited.opened).toEqual([file])
  expect(await readFile(file, "utf8")).toBe(KeybindingsFile.template())
  expect(edited.toast).toContain(squeezed(`Created ${file} with the template`))
})

test("editing the keybindings says it opened the file that was there", async () => {
  await using config = await tmpdir()
  const file = path.join(config.path, "keybindings.json")
  await writeFile(file, "{}")

  const edited = await editFromPalette(config.path, "Opened")

  expect(edited.opened).toEqual([file])
  expect(await readFile(file, "utf8")).toBe("{}")
  expect(edited.toast).toContain(squeezed(`Opened ${file}`))
  expect(edited.toast).not.toContain("Created")
})

// A Windows account can make a link to a file only with a privilege or in developer mode, so this skips on one that
// cannot; it runs on Linux CI.
;(canLinkFile ? test : test.skip)(
  "editing the keybindings says it opened the file that was there, when that is a link to nothing",
  async () => {
    await using config = await tmpdir()
    const file = path.join(config.path, "keybindings.json")
    const target = path.join(config.path, "elsewhere.json")
    await symlink(target, file)

    const edited = await editFromPalette(config.path, "Opened")

    expect(edited.opened).toEqual([file])
    expect(edited.toast).toContain(squeezed(`Opened ${file}`))
    expect(edited.toast).not.toContain("Created")
    // The template was not written through the link.
    expect(await Bun.file(target).exists()).toBe(false)
  },
)

// Runs "Edit keybindings" from the command palette of the real app, with an editor that only notes the files it was
// given, and returns those files and the text of the toast that starts with `word`.
async function editFromPalette(config: string, word: string) {
  await using state = await tmpdir()
  await using editor = await tmpdir()
  const script = path.join(editor.path, "editor.ts")
  const marker = path.join(editor.path, "started.json")
  await writeFile(
    script,
    [
      'import { writeFileSync } from "node:fs"',
      "writeFileSync(process.env.ORBIT_TEST_EDITOR_MARKER!, JSON.stringify(process.argv.slice(2)))",
    ].join("\n"),
  )
  const before = { visual: process.env.VISUAL, marker: process.env.ORBIT_TEST_EDITOR_MARKER }
  process.env.VISUAL = `"${process.execPath}" "${script}"`
  process.env.ORBIT_TEST_EDITOR_MARKER = marker
  try {
    await using setup = await createAppFixture({
      state: state.path,
      configPath: path.join(config, "cli.json"),
      config: { animations: false },
    })

    await setup.ready
    await setup.waitForFrame((frame) => promptReady(frame))
    setup.mockInput.pressKey("p", { ctrl: true })
    await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof InputRenderable)
    await setup.mockInput.typeText("Edit keybindings")
    await setup.waitForFrame((frame) => /Edit keybindings\s+System/.test(frame))
    setup.mockInput.pressEnter()
    await setup.waitFor(() => Bun.file(marker).exists())
    const frame = await setup.waitForFrame((frame) => frame.includes(word))
    return { opened: JSON.parse(await readFile(marker, "utf8")) as string[], toast: toastText(frame, word) }
  } finally {
    if (before.visual === undefined) delete process.env.VISUAL
    else process.env.VISUAL = before.visual
    if (before.marker === undefined) delete process.env.ORBIT_TEST_EDITOR_MARKER
    else process.env.ORBIT_TEST_EDITOR_MARKER = before.marker
  }
}

// A toast is 60 columns at most, so a long path wraps inside it. This reads the toast's text column from the line that
// holds `word` down to the toast's last text line, without the toast's border, its close mark or any space, so a
// wrapped path reads as one word.
function toastText(frame: string, word: string) {
  const lines = frame.split("\n")
  const first = lines.findIndex((line) => line.includes(word))
  const column = lines[first]?.indexOf(word) ?? 0
  const rows = lines
    .slice(first)
    .map((line) => (line.slice(column).split("┃")[0] ?? "").replace(/\s{2,}(x|› .*)\s*$/, "").trim())
  const end = rows.indexOf("")
  return squeezed((end < 0 ? rows : rows.slice(0, end)).join(""))
}

function squeezed(text: string) {
  return text.replace(/\s/g, "")
}

test("editing the keybindings opens a file that does not parse as it is", async () => {
  await using config = await tmpdir()
  const file = path.join(config.path, "keybindings.json")
  await writeFile(file, "{ broken")
  const opened: string[] = []

  await editKeybindings({
    file,
    renderer: {} as never,
    toast: recordedToasts().toast,
    open: async (input) => void opened.push(input.file) as never,
  })

  expect(await readFile(file, "utf8")).toBe("{ broken")
  expect(opened).toEqual([file])
})

// The notice that the file opened is information, not a warning: the warning variant is for the file that could not open.
test("editing the keybindings shows the opened and created notices as information", async () => {
  await using config = await tmpdir()
  const file = path.join(config.path, "keybindings.json")
  const toasts = recordedToasts()
  const open = async () => undefined as never

  await editKeybindings({ file, renderer: {} as never, toast: toasts.toast, open })
  await editKeybindings({ file, renderer: {} as never, toast: toasts.toast, open })

  expect(toasts.shown.map((toast) => toast.variant)).toEqual(["info", "info"])
  expect(toasts.shown.map((toast) => toast.message)).toEqual([`Created ${file} with the template`, `Opened ${file}`])
})

test("editing the keybindings says where the file is when nothing can open it", async () => {
  await using config = await tmpdir()
  const file = path.join(config.path, "keybindings.json")
  const toasts = recordedToasts()

  await editKeybindings({
    file,
    renderer: {} as never,
    toast: toasts.toast,
    open: () => Promise.reject(new Error("no editor\u001b]0;pwned\u0007")),
  })

  expect(toasts.shown).toHaveLength(1)
  expect(toasts.shown[0]?.variant).toBe("warning")
  expect(toasts.shown[0]?.message).toContain(file)
  expect(toasts.shown[0]?.message).toContain("no editor\\x1b]0;pwned\\x07")
  // One line for the path and one for the reason, and nothing in either that acts on a terminal.
  for (const line of toasts.shown[0]?.message.split("\n") ?? []) expect(line).not.toMatch(/\p{C}/u)
  // The template was written all the same, for the person to open by hand.
  expect(await Bun.file(file).exists()).toBe(true)
})

test("editing the keybindings says so when the template cannot be written", async () => {
  await using config = await tmpdir()
  // A file where the folder should be.
  await writeFile(path.join(config.path, "blocked"), "")
  const opened: string[] = []
  const toasts = recordedToasts()

  await editKeybindings({
    file: path.join(config.path, "blocked", "keybindings.json"),
    renderer: {} as never,
    toast: toasts.toast,
    open: async (input) => void opened.push(input.file) as never,
  })

  expect(opened).toEqual([])
  expect(toasts.shown).toHaveLength(1)
  expect(toasts.shown[0]?.message).toContain("blocked")
})

test("the keybindings command writes the template where none exists and opens the file in the editor", async () => {
  await using state = await tmpdir()
  await using config = await tmpdir()
  await using editor = await tmpdir()
  const script = path.join(editor.path, "editor.ts")
  const marker = path.join(editor.path, "started.json")
  await writeFile(
    script,
    [
      'import { writeFileSync } from "node:fs"',
      "writeFileSync(process.env.ORBIT_TEST_EDITOR_MARKER!, JSON.stringify(process.argv.slice(2)))",
    ].join("\n"),
  )
  const before = { visual: process.env.VISUAL, marker: process.env.ORBIT_TEST_EDITOR_MARKER }
  process.env.VISUAL = `"${process.execPath}" "${script}"`
  process.env.ORBIT_TEST_EDITOR_MARKER = marker
  const file = path.join(config.path, "keybindings.json")
  try {
    await using setup = await createAppFixture({
      state: state.path,
      configPath: path.join(config.path, "cli.json"),
      config: { animations: false },
    })

    await setup.ready
    await setup.waitForFrame((frame) => promptReady(frame))
    expect(await Bun.file(file).exists()).toBe(false)
    setup.mockInput.pressKey("p", { ctrl: true })
    await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof InputRenderable)
    await setup.mockInput.typeText("Edit keybindings")
    await setup.waitForFrame((frame) => /Edit keybindings\s+System/.test(frame))
    setup.mockInput.pressEnter()
    await setup.waitFor(() => Bun.file(marker).exists())

    expect(JSON.parse(await readFile(marker, "utf8"))).toEqual([file])
    expect(await readFile(file, "utf8")).toBe(KeybindingsFile.template())
    // The terminal is the app's again.
    await setup.waitForFrame((frame) => promptReady(frame))
  } finally {
    if (before.visual === undefined) delete process.env.VISUAL
    else process.env.VISUAL = before.visual
    if (before.marker === undefined) delete process.env.ORBIT_TEST_EDITOR_MARKER
    else process.env.ORBIT_TEST_EDITOR_MARKER = before.marker
  }
})
