import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { saveDraft } from "../../src/component/prompt/draft-stash"
import { promptOffsetWidth } from "../../src/prompt/display"
import { createAppFixture, promptReady } from "../fixture/app"
import { tmpdir } from "../fixture/fixture"
import { directory, json, type FetchHandler } from "../fixture/tui-client"

// What the full-screen prompt holds is what Enter sends (class 9, sweep-m6-a-tui-frames round 6). Text the person wrote is
// put back byte for byte, whatever it holds; text code puts there from a source the person did not write is written out
// before it is put there. Every row draws the real app with the renderer's guard on, as the product does.

// The person's own text: a right-to-left mark and a zero-width space, as text pasted from a right-to-left page holds.
const own = "shalom‏world​zero"
// A mention of a file after it, whose offsets are the prompt's display offsets.
const mention = "@src/main.ts"
const ownWithMention = `${own} ${mention} now`
const ownMention = {
  uri: "file:///src/main.ts",
  mention: {
    start: promptOffsetWidth(`${own} `),
    end: promptOffsetWidth(`${own} ${mention}`),
    text: mention,
  },
}

// What a folder, a server or a plugin can choose: a set-title sequence, a bell, a right-to-left override and a zero-width
// space.
const hostile = "a\u001b]0;pwn\u0007b‮c​d"

const location = { directory, project: { id: "project", directory, canonical: directory } }

type Mention = { start: number; end: number; text: string }
type Sent = {
  text: string
  files?: Array<{ uri: string; mention?: Mention }>
  skills?: Array<{ id: string; mention?: Mention }>
}

// A session that takes prompts, so a send reaches the server and its body can be read. `refuse` answers that many sends
// with a server error first.
function sessionServer(
  sessionID: string,
  sent: Sent[],
  options: { refuse?: number; inbox?: unknown[]; fetch?: FetchHandler } = {},
) {
  let refuse = options.refuse ?? 0
  const handler: FetchHandler = async (url, request) => {
    const answer = await options.fetch?.(url, request)
    if (answer) return answer
    if (url.pathname === `/api/session/${sessionID}`)
      return json({
        data: {
          id: sessionID,
          projectID: "project",
          title: "Values",
          agent: "build",
          model: { providerID: "demo", id: "model" },
          location: { directory },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 0, updated: 0 },
        },
      })
    if (url.pathname === `/api/session/${sessionID}/message`) return json({ data: [], cursor: {} })
    if (url.pathname === `/api/session/${sessionID}/inbox`) return json({ data: options.inbox ?? [] })
    if (url.pathname.startsWith(`/api/session/${sessionID}/inbox/`)) return new Response(null, { status: 204 })
    if (url.pathname === `/api/session/${sessionID}/permission`) return json({ data: [] })
    if (url.pathname === "/api/agent")
      return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
    if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
    if (url.pathname === "/api/model")
      return json({ location, data: [{ id: "model", providerID: "demo", name: "Demo Model", variants: [] }] })
    if (url.pathname === `/api/session/${sessionID}/prompt`) {
      const body = await request.json()
      sent.push(body)
      if (refuse > 0) {
        refuse -= 1
        return json({ message: "The server is busy" }, { status: 500 })
      }
      return json({
        data: {
          id: body.id,
          sessionID,
          type: "user",
          time: { created: 10 },
          payload: { text: body.text },
          delivery: "steer",
        },
      })
    }
    return undefined
  }
  return handler
}

const line = (value: Record<string, unknown>) =>
  JSON.stringify({ files: [], agents: [], skills: [], pasted: [], ...value }) + "\n"

async function mount(
  name: string,
  input: {
    history?: string[]
    stash?: string[]
    refuse?: number
    inbox?: unknown[]
    fetch?: FetchHandler
    before?: (sessionID: string) => void
  } = {},
) {
  const sessionID = `ses_values_${name}`
  const state = await tmpdir()
  await mkdir(state.path, { recursive: true })
  if (input.history) await writeFile(path.join(state.path, "prompt-history.jsonl"), input.history.join(""))
  if (input.stash) await writeFile(path.join(state.path, "prompt-stash.jsonl"), input.stash.join(""))
  input.before?.(sessionID)
  const sent: Sent[] = []
  const setup = await createAppFixture({
    state: state.path,
    guard: true,
    args: { sessionID },
    config: { animations: false },
    fetch: sessionServer(sessionID, sent, { refuse: input.refuse, inbox: input.inbox, fetch: input.fetch }),
  })
  await setup.ready
  await setup.waitForFrame((frame) => promptReady(frame) && frame.includes("Demo Model"))
  return {
    setup,
    sent,
    sessionID,
    async [Symbol.asyncDispose]() {
      await setup[Symbol.asyncDispose]()
      await state[Symbol.asyncDispose]()
    },
  }
}

type App = Awaited<ReturnType<typeof mount>>

// What the prompt holds now: the text Enter sends.
const held = (app: App) => app.setup.renderer.currentFocusedEditor?.plainText

// The prompt's own row: the composer draws the text after `›`, below any message of the person's, which draws one too.
const promptRow = (frame: string) => frame.split("\n").findLast((row) => row.includes("› ")) ?? ""

async function send(app: App) {
  const count = app.sent.length
  app.setup.mockInput.pressEnter()
  await app.setup.waitFor(() => app.sent.length > count)
  return app.sent[count]
}

async function palette(app: App, title: string) {
  app.setup.mockInput.pressKey("p", { ctrl: true })
  await app.setup.waitForFrame((frame) => frame.includes("Commands"))
  await Bun.sleep(50)
  await app.setup.mockInput.typeText(title)
  await app.setup.waitForFrame((frame) => frame.includes(title))
  app.setup.mockInput.pressEnter()
}

// The person's own text, put back by each path that puts it back, then sent. Mutation: write out the value a text area
// is given (the renderer's guard on `EditBuffer.setText`, round 5) and every row fails.
const ownRows: {
  path: string
  history?: string[]
  stash?: string[]
  refuse?: number
  inbox?: unknown[]
  fetch?: FetchHandler
  before?: (sessionID: string) => void
  put: (app: App) => Promise<void>
  /** The text the row puts back, and its mention when it has one. */
  text: string
  files?: Sent["files"]
}[] = [
  {
    path: "the up arrow (prompt.history.previous)",
    history: [line({ text: ownWithMention, files: [ownMention], time: 1_000 })],
    put: async (app) => {
      app.setup.mockInput.pressArrow("up")
      await app.setup.waitForFrame((frame) => promptRow(frame).includes("zero @src/main.ts now"))
    },
    text: ownWithMention,
    files: [ownMention],
  },
  {
    path: "the down arrow (prompt.history.next)",
    history: [
      line({ text: "oldest entry", time: 1_000 }),
      line({ text: own, time: 2_000 }),
      line({ text: "newest entry", time: 3_000 }),
    ],
    put: async (app) => {
      app.setup.mockInput.pressArrow("up")
      await app.setup.waitForFrame((frame) => promptRow(frame).includes("newest entry"))
      app.setup.mockInput.pressArrow("up")
      await app.setup.waitForFrame((frame) => promptRow(frame).includes("zero"))
      // The history moves on only from text it put there unchanged, so the row checks each step.
      expect(held(app)).toBe(own)
      app.setup.mockInput.pressArrow("up")
      await app.setup.waitForFrame((frame) => promptRow(frame).includes("oldest entry"))
      // The first down arrow takes the cursor to the end of the line, the second moves to the newer entry.
      app.setup.mockInput.pressArrow("down")
      await app.setup.renderOnce()
      app.setup.mockInput.pressArrow("down")
      await app.setup.waitForFrame((frame) => promptRow(frame).includes("zero"))
    },
    text: own,
  },
  {
    path: "the history search (ctrl+r)",
    history: [line({ text: ownWithMention, files: [ownMention], time: 1_000 })],
    put: async (app) => {
      app.setup.mockInput.pressKey("r", { ctrl: true })
      await app.setup.waitForFrame((frame) => frame.includes("Search prompt history"))
      await Bun.sleep(50)
      await app.setup.mockInput.typeText("shalom")
      await app.setup.waitForFrame((frame) => frame.includes("src/main.ts"))
      app.setup.mockInput.pressEnter()
      await app.setup.waitForFrame(
        (frame) => !frame.includes("Search prompt history") && promptRow(frame).includes("zero @src/main.ts now"),
      )
    },
    text: ownWithMention,
    files: [ownMention],
  },
  {
    path: "Stash pop",
    stash: [
      JSON.stringify({ prompt: JSON.parse(line({ text: ownWithMention, files: [ownMention] })), timestamp: 1 }) + "\n",
    ],
    put: async (app) => {
      await palette(app, "Stash pop")
      await app.setup.waitForFrame((frame) => promptRow(frame).includes("zero @src/main.ts now"))
    },
    text: ownWithMention,
    files: [ownMention],
  },
  {
    path: "Stash list",
    stash: [JSON.stringify({ prompt: JSON.parse(line({ text: own })), timestamp: 1 }) + "\n"],
    put: async (app) => {
      await palette(app, "Stash list")
      await app.setup.waitForFrame((frame) => frame.includes("Stash") && frame.includes("zero"))
      await Bun.sleep(50)
      app.setup.mockInput.pressEnter()
      await app.setup.waitForFrame((frame) => promptRow(frame).includes("zero"))
    },
    text: own,
  },
  {
    path: "the tab's draft, restored when its prompt mounts",
    before: (sessionID) =>
      saveDraft(sessionID, {
        prompt: { text: ownWithMention, files: [ownMention], agents: [], skills: [], pasted: [] },
        cursor: ownWithMention.length,
      }),
    put: async (app) => {
      await app.setup.waitForFrame((frame) => promptRow(frame).includes("zero @src/main.ts now"))
    },
    text: ownWithMention,
    files: [ownMention],
  },
  {
    path: "a send the server refused, put back",
    refuse: 1,
    put: async (app) => {
      await app.setup.mockInput.pasteBracketedText(own)
      await app.setup.waitForFrame((frame) => promptRow(frame).includes("zero"))
      const first = await send(app)
      expect(first.text).toBe(own)
      // Sending empties the prompt at once; the refusal puts the text back.
      await app.setup.waitFor(() => held(app)?.includes("zero") === true)
    },
    text: own,
  },
  {
    // The person's own queued prompt, taken back out of the queue (`Prompt.set`). Each row opens its own session, so no
    // draft of another row is put back on mount.
    path: "undoing a queued prompt",
    inbox: [{ id: "queued-0", type: "user", delivery: "queue", payload: { text: own }, time: { created: 5 } }],
    put: async (app) => {
      await app.setup.waitForFrame((frame) => frame.includes("1 queued"))
      const lines = app.setup.captureCharFrame().split("\n")
      const y = lines.findIndex((row) => row.includes("1 queued"))
      await app.setup.mockMouse.click(lines[y].indexOf("1 queued") + 1, y)
      await app.setup.waitForFrame((frame) => frame.includes("Queued prompts"))
      app.setup.mockInput.pressKey("u", { ctrl: true })
      await app.setup.waitForFrame((frame) => !frame.includes("Queued prompts") && promptRow(frame).includes("zero"))
    },
    text: own,
  },
  {
    // A prompt the person sent, taken back by /undo once the server has staged the revert (`target?.replacePrompt`,
    // routes/session/index.tsx). Round 7: the census had missed this call.
    path: "undoing the last message (/undo)",
    fetch: async (url) => {
      if (url.pathname.endsWith("/message"))
        return json({ data: [{ id: "msg_undo", type: "user", text: own, time: { created: 5 } }], cursor: {} })
      if (url.pathname.endsWith("/interrupt")) return json({ interrupted: false })
      if (url.pathname.endsWith("/wait")) return new Response(null, { status: 204 })
      if (url.pathname.endsWith("/revert/stage")) return json({ data: { messageID: "msg_undo", files: [] } })
      return undefined
    },
    put: async (app) => {
      // The message is drawn in the transcript first, written out; the prompt below it is empty.
      await app.setup.waitForFrame(
        (frame) => frame.includes("world\\u{200b}zero") && !promptRow(frame).includes("zero"),
      )
      await palette(app, "Undo previous message")
      await app.setup.waitForFrame((frame) => !frame.includes("Commands") && promptRow(frame).includes("zero"))
    },
    text: own,
  },
  {
    // What the person saved in their editor ($VISUAL), read back into the prompt.
    path: "the external editor's result (/editor)",
    put: async (app) => {
      await using folder = await tmpdir()
      const script = path.join(folder.path, "editor.ts").replaceAll("\\", "/")
      await writeFile(script, `require("fs").writeFileSync(process.argv.at(-1), ${JSON.stringify(own + "\n")})`)
      const saved = { VISUAL: process.env.VISUAL, EDITOR: process.env.EDITOR }
      process.env.VISUAL = `bun ${script}`
      delete process.env.EDITOR
      try {
        await palette(app, "Open editor")
        await app.setup.waitForFrame((frame) => promptRow(frame).includes("zero"))
      } finally {
        for (const [name, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[name]
          else process.env[name] = value
        }
      }
    },
    text: own,
  },
]

test.each(ownRows)("$path puts the person's own text back as it was, and Enter sends it unchanged", async (row) => {
  await using app = await mount(row.path.replace(/\W+/g, "_").slice(0, 24), row)
  await row.put(app)
  await app.setup.waitFor(() => held(app)?.includes("zero") === true)
  expect(held(app)).toBe(row.text)
  // The prompt's row draws no control or format character: the right-to-left mark and the zero-width space draw nothing.
  expect(promptRow(app.setup.captureCharFrame())).not.toContain("\\u{")
  const sent = await send(app)
  expect(sent.text).toBe(row.text)
  const files = (list: Sent["files"]) => list?.map((file) => ({ uri: file.uri, mention: file.mention }))
  if (row.files) expect(files(sent.files)).toEqual(files(row.files))
})

// Text code puts into the prompt from a source the person did not write: a file or folder name a clone chose, a command or
// skill name, another client's text, a server's error. Each row puts one hostile name and, as its control, one plain name
// through the production path. The prompt holds the hostile one written out, its row draws no control or format
// character, and what Enter sends is what was drawn. Mutation: drop the escape at the row's call site and its row fails.
const foreign = `zz${hostile}`
const written = "zza\\x1b]0;pwn\\x07b\\u{202e}c\\u{200b}d"
const plainName = "zzplainname"
// A part of each name that is on the prompt's row whether or not the name was written out.
const marker = (name: string) => (name === foreign ? "pwn" : "plainname")

const foreignRows: {
  site: string
  /** The answers the row's server gives, for the name the row puts in. */
  fetch: (name: string) => FetchHandler
  put: (app: App, name: string) => Promise<void>
  /** The prompt's whole text once the name is in, from the name as drawn. */
  holds: (shown: string) => string
  /** Whether Enter sends the text as a prompt; a slash command runs instead. */
  sends?: true
  /** The file the prompt names, which keeps its real name. */
  uri?: (name: string) => string
  /** The text the sent skill's mention covers, from the name as drawn: the range counts the prompt as it was drawn. */
  skillMention?: (shown: string) => string
}[] = [
  {
    site: "an @-mention of a file (autocomplete.tsx insertPart)",
    fetch: (name) => (url) =>
      url.pathname === "/api/fs/find" ? json({ location, data: [{ path: `${name}.ts`, type: "file" }] }) : undefined,
    put: async (app, name) => {
      await app.setup.mockInput.typeText("@zz")
      await app.setup.waitForFrame((frame) => frame.includes(marker(name)))
      await Bun.sleep(50)
      app.setup.mockInput.pressEnter()
    },
    holds: (shown) => `@${shown}.ts `,
    sends: true,
    uri: (name) => `${name}.ts`,
  },
  {
    site: "a folder's @-mention opened with Tab (autocomplete.tsx expandDirectory)",
    fetch: (name) => (url) =>
      url.pathname === "/api/fs/find" ? json({ location, data: [{ path: name, type: "directory" }] }) : undefined,
    put: async (app, name) => {
      await app.setup.mockInput.typeText("@zz")
      await app.setup.waitForFrame((frame) => frame.includes(marker(name)))
      await Bun.sleep(50)
      app.setup.mockInput.pressTab()
    },
    holds: (shown) => `@${shown}/`,
  },
  {
    site: "a folder picked for /cd (autocomplete.tsx insertDirectory)",
    fetch: (name) => (url) =>
      url.pathname === "/api/fs/list" ? json({ location, data: [{ path: name, type: "directory" }] }) : undefined,
    put: async (app, name) => {
      await app.setup.mockInput.typeText("/cd zz")
      await app.setup.waitForFrame((frame) => frame.includes(marker(name)))
      await Bun.sleep(50)
      app.setup.mockInput.pressEnter()
    },
    holds: (shown) => `/cd ${shown}/`,
  },
  {
    site: "a server command picked from the / list (autocomplete.tsx insertSlash)",
    fetch: (name) => (url) =>
      url.pathname === "/api/command" ? json({ location, data: [{ name, description: "a command" }] }) : undefined,
    put: async (app, name) => {
      await app.setup.mockInput.typeText("/zz")
      await app.setup.waitForFrame((frame) => frame.includes(marker(name)))
      await Bun.sleep(50)
      app.setup.mockInput.pressEnter()
    },
    holds: (shown) => `/${shown} `,
  },
  {
    site: "a skill picked from /skills (prompt/index.tsx DialogSkill)",
    fetch: (name) => (url) =>
      url.pathname === "/api/skill"
        ? json({ location, data: [{ id: name, name: "x", description: "a skill", path: "/x", content: "" }] })
        : undefined,
    put: async (app) => {
      await palette(app, "Skills")
      // The list draws a skill's title; the name it puts in the prompt is its ID.
      await app.setup.waitForFrame((frame) => frame.includes("a skill"))
      await Bun.sleep(50)
      app.setup.mockInput.pressEnter()
    },
    holds: (shown) => `@${shown} `,
    sends: true,
    skillMention: (shown) => `@${shown}`,
  },
  {
    site: "another client's text (prompt/index.tsx tui.prompt.append)",
    fetch: () => () => undefined,
    put: async (app, name) => {
      app.setup.events.emit({
        id: "evt_append",
        created: 2,
        type: "tui.prompt.append",
        location: { directory },
        data: { text: name },
      } as Parameters<App["setup"]["events"]["emit"]>[0])
    },
    holds: (shown) => shown,
    sends: true,
  },
]

test.each(foreignRows)("$site is put in the prompt written out, and Enter sends what is drawn", async (row) => {
  for (const [name, shown] of [
    [foreign, written],
    [plainName, plainName],
  ] as const) {
    await using app = await mount(`foreign_${foreignRows.indexOf(row)}_${name === foreign}`, { fetch: row.fetch(name) })
    await row.put(app, name)
    await app.setup.waitFor(() => held(app)?.includes(marker(name)) === true)
    await app.setup.waitForFrame((frame) => promptRow(frame).includes(marker(name)))
    const holds = row.holds(shown)
    expect(held(app)).toBe(holds)
    // No control or format character reaches a cell of the prompt's row.
    expect(promptRow(app.setup.captureCharFrame())).not.toMatch(/\p{C}/u)
    if (!row.sends) continue
    const sent = await send(app)
    expect(sent.text.trimEnd()).toBe(holds.trimEnd())
    if (row.uri) expect(decodeURIComponent(sent.files?.[0]?.uri ?? "")).toEndWith(row.uri(name))
    if (row.skillMention) expect(sent.skills?.[0]?.mention?.text).toBe(row.skillMention(shown))
  }
})

// A server's error, put in a new prompt by "investigate" in its error details (dialog-error-details.tsx): the draft
// holds it written out. Mutation: put `errorDetails(props).prompt` in the draft as it is, and the hostile row fails.
test.each([
  [foreign, written],
  [plainName, plainName],
])("an MCP server's error %#, put in a prompt by investigate, is held written out", async (error, shown) => {
  await using app = await mount(`mcp_${error === foreign}`, {
    fetch: (url) =>
      url.pathname === "/api/mcp"
        ? json({ location, data: [{ name: "linear", status: { status: "failed", error } }] })
        : undefined,
  })
  await app.setup.mockInput.typeText("/mcp")
  app.setup.mockInput.pressEnter()
  await app.setup.waitForFrame((frame) => frame.includes("enter to view error"))
  app.setup.mockInput.pressEnter()
  await app.setup.waitForFrame((frame) => frame.includes("i investigate"))
  app.setup.mockInput.pressKey("i")
  await app.setup.waitFor(() => held(app)?.includes(marker(error)) === true)
  const frame = await app.setup.waitForFrame((frame) => frame.includes("Investigate why"))
  expect(held(app)).toContain(`Error: ${shown}\n`)
  expect(frame.split("\n").join("")).not.toMatch(/\p{C}/u)
})

// A paste of three lines or more is held as a placeholder (prompt/index.tsx pasteText), and pasting the same text again
// with the cursor after the placeholder puts the text itself back as it was (expandPastedText). Mutation: drop either
// putOwn call and the placeholder is not drawn, or the text does not come back.
test("a long paste is held as a placeholder, and pasting it again puts the text back", async () => {
  await using app = await mount("long_paste")
  const pasted = `first ${own}\nsecond\nthird`
  await app.setup.mockInput.pasteBracketedText(pasted)
  await app.setup.waitFor(() => held(app) === "[Pasted ~3 lines] ")
  await app.setup.waitForFrame((frame) => promptRow(frame).includes("[Pasted ~3 lines]"))

  await app.setup.mockInput.pasteBracketedText(pasted)
  await app.setup.waitFor(() => held(app)?.includes("[Pasted") === false)
  expect(held(app)).toBe(pasted + " ")
  expect((await send(app)).text).toBe(pasted + " ")
})
