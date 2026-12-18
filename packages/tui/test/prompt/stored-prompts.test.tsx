import { expect, test } from "bun:test"
import { DateTime } from "effect"
import { Shell } from "@orbit/schema/shell"
import { SessionMessage } from "@orbit/core/session/message"
import { SessionTransfer } from "@orbit/core/session/transfer"
import { tmpdir } from "../fixture/fixture"
import { conversation, listHeading, rewindApp, session, sessionID, type Recorded } from "../fixture/rewind"
import { json } from "../fixture/tui-client"

// sweep-m6-a-tui-frames, re-plan round 9 (class 9). `/rewind`, `/undo` and `/fork` put a stored prompt or a `!` command
// back in the input with `putOwn`, byte for byte, as the person's own. Two kinds of stored prompt are not the person's:
//
// - an imported session's (`orb session import`): the file chose it, so the import stores its text, its slash command
//   and a shell row's command written out with `bodyText` (SessionTransfer.escapeImported, which builds each imported
//   row here, so dropping that escape fails these rows);
// - a child session's (`origin: "agent"`), which a model or a command's subtask wrote: a fork of the child is a session
//   of its own, so `projectedPromptInput` writes it out where it becomes input again.
//
// The person's own prompt, with a right-to-left mark and a zero-width space, is the control and comes back byte for byte.
// Each row draws the real app with the renderer's guard on, puts the prompt back through the production command, checks
// the input holds the written-out text and its row draws no control or format character, then sends it and checks the
// server got what was held. Mutations: drop `bodyText` at the import (transfer.ts) and the imported rows fail; drop it in
// `projectedPromptInput` (prompt/codec.ts) and the child's rows fail; put either back with `putForeign` for the person's
// own and the control rows fail.

const hostile = "Add\u001b]0;pwn\u0007 the‮ par\u009bser​"
const written = "Add\\x1b]0;pwn\\x07 the\\u{202e} par\\x9bser\\u{200b}"
// The person's own: what a right-to-left page pastes.
const own = "shalom‏world​zero"

const created = Date.now() - 5 * 60_000
const time = { created: DateTime.makeUnsafe(created) }
const here = { location: { directory: "/" }, projectID: "project", subpath: "" } as unknown as Parameters<
  typeof SessionTransfer.escapeImported
>[1]

/** A prompt as the import stores it, from the text a file holds. */
function imported(text: string, command?: { name: string; arguments: string }) {
  const stored = SessionTransfer.escapeImported(
    { id: SessionMessage.ID.create(), type: "user", text, command, time },
    here,
  )
  if (stored.type !== "user") throw new Error("not a prompt")
  return { type: "user", text: stored.text, command: stored.command }
}

/** A `!` row as the import stores it. */
function importedShell(command: string) {
  const stored = SessionTransfer.escapeImported(
    {
      id: SessionMessage.ID.create(),
      type: "shell",
      shellID: Shell.ID.create(),
      command,
      status: "exited",
      exit: 0,
      time,
    },
    here,
  )
  if (stored.type !== "shell") throw new Error("not a shell row")
  return stored.command
}

// What a stored prompt holds: [name, the stored row's fields, what the input holds once it is put back].
const sources = [
  ["an imported prompt", imported(hostile), written],
  ["an imported slash command", imported("EXPANDED", { name: "review", arguments: hostile }), `/review ${written}`],
  ["a subagent's prompt", { type: "user", text: hostile, metadata: { origin: "agent" } }, written],
  ["the person's own prompt (control)", { type: "user", text: own }, own],
] as const

const reply = {
  id: "msg_0006",
  type: "assistant",
  agent: "build",
  model: session.model,
  time: { created: created + 1000, completed: created + 1500 },
  finish: "stop",
  cost: 0,
  tokens: session.tokens,
  content: [{ type: "text", text: "Done." }],
}

/** The conversation with the stored row as its newest prompt (`msg_0005s`). */
const withStored = (stored: object) => [
  ...conversation.slice(0, 4),
  { id: "msg_0005s", ...stored, time: { created } },
  reply,
]

/** The conversation with an imported `!` row (`msg_0004a`) before its newest prompt. */
const withShell = (command: string) => [
  ...conversation.slice(0, 4),
  {
    id: "msg_0004a",
    type: "shell",
    shellID: "sh_stored",
    command,
    status: "exited",
    exit: 0,
    output: { output: "done\n", cursor: 5, size: 5, truncated: false },
    time: { created: created - 1000, completed: created - 900 },
  },
  ...conversation.slice(4),
]

// The forked session and what each session's prompt route was sent.
const forked = { ...session, id: "ses_forked", title: "Forked" }
function answers(sent: Recorded[]) {
  return (request: Recorded) => {
    if (request.method === "POST" && request.path.endsWith("/shell")) {
      sent.push(request)
      return new Response(null, { status: 204 })
    }
    if (request.method === "POST" && request.path.endsWith("/prompt")) {
      sent.push(request)
      return json({
        data: {
          id: request.body?.id ?? "msg_sent",
          sessionID,
          type: "user",
          time: { created: 10 },
          payload: { text: request.body?.text ?? "" },
          delivery: "steer",
        },
      })
    }
    if (request.path === `/api/session/${sessionID}/fork`) return json({ data: forked })
    if (request.path === "/api/session/ses_forked") return json({ data: forked })
    if (/^\/api\/session\/ses_forked\/(message|inbox|permission)$/.test(request.path))
      return json({ data: [], cursor: {} })
    return undefined
  }
}

type App = Awaited<ReturnType<typeof rewindApp>>

const held = (app: App) => app.renderer.currentFocusedEditor?.plainText
// The input's own row: the composer draws the text after `›` (or `!` in shell mode) below the transcript.
const inputRow = (frame: string, mark: string) => frame.split("\n").findLast((row) => row.includes(`${mark} `)) ?? ""

async function palette(app: App, title: string) {
  app.mockInput.pressKey("p", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("Commands"))
  await Bun.sleep(50)
  await app.mockInput.typeText(title)
  await app.waitForFrame((frame) => frame.includes(title))
  app.mockInput.pressEnter()
}

// The paths that put a stored prompt back: each takes the app to where the prompt is in the input.
const paths: { name: string; put: (app: App) => Promise<void> }[] = [
  {
    name: "/rewind, Conversation only",
    put: async (app) => {
      await app.mockInput.typeText("/rewind")
      app.mockInput.pressEnter()
      await app.waitForFrame((frame) => frame.includes(listHeading) && frame.includes("(current)"))
      // Up from "(current)": the newest prompt, the stored one.
      app.mockInput.pressArrow("up")
      app.mockInput.pressEnter()
      await app.waitForFrame((frame) => frame.includes("Conversation only"))
      app.mockInput.pressEnter()
    },
  },
  {
    name: "/undo",
    put: async (app) => {
      await palette(app, "Undo previous message")
    },
  },
  {
    name: "/fork from the prompt",
    put: async (app) => {
      await app.mockInput.typeText("/fork")
      app.mockInput.pressEnter()
      await app.waitForFrame((frame) => frame.includes("Fork session") && frame.includes("Full session"))
      // Down from "Full session": the newest prompt, the stored one.
      app.mockInput.pressArrow("down")
      app.mockInput.pressEnter()
    },
  },
]

const rows = paths.flatMap((path) =>
  sources.map(([source, stored, holds]) => ({ path: path.name, put: path.put, source, stored, holds })),
)

test.each(rows)("$path puts $source back as it should hold it, and Enter sends that", async (row) => {
  await using state = await tmpdir()
  const sent: Recorded[] = []
  await using app = await rewindApp({
    state: state.path,
    messages: withStored(row.stored),
    guard: true,
    answer: answers(sent),
  })
  await app.waitForFrame((frame) => frame.includes("Done."))
  await row.put(app)
  // A part of the text that is held whether or not it was written out, then the whole of it.
  await app.waitFor(() => /pwn|zero/.test(held(app) ?? ""))
  expect(held(app)).toBe(row.holds)
  const frame = await app.waitForFrame((frame) => !frame.includes(listHeading) && /par|zero/.test(inputRow(frame, "›")))
  // No control or format character that a file or a model chose reaches a cell of the input's row; the person's own
  // marks are drawn as they typed them, never written out.
  if (row.holds === own) expect(inputRow(frame, "›")).not.toContain("\\u{")
  else expect(inputRow(frame, "›")).not.toMatch(/\p{C}/u)
  app.mockInput.pressEnter()
  await app.waitFor(() => sent.length > 0)
  expect(sent.map((request) => request.body?.text)).toEqual([row.holds])
})

// A `!` row the import stored goes back in shell mode, written out; a command the person ran here comes back as it was.
test.each([
  ["an imported command", importedShell(`echo ${hostile}`), `echo ${written}`],
  ["the person's own command (control)", `echo ${own}`, `echo ${own}`],
])(
  "/rewind to a `!` row puts %s back in shell mode as it should hold it, and Enter runs that",
  async (_, command, holds) => {
    await using state = await tmpdir()
    const sent: Recorded[] = []
    await using app = await rewindApp({
      state: state.path,
      messages: withShell(command),
      guard: true,
      answer: answers(sent),
    })
    await app.waitForFrame((frame) => frame.includes("Renamed it."))
    await app.mockInput.typeText("/rewind")
    app.mockInput.pressEnter()
    await app.waitForFrame((frame) => frame.includes(listHeading) && frame.includes("(current)"))
    // Up from "(current)": the newest prompt, then the `!` row.
    app.mockInput.pressArrow("up")
    app.mockInput.pressArrow("up")
    app.mockInput.pressEnter()
    await app.waitForFrame((frame) => frame.includes("Conversation only"))
    app.mockInput.pressEnter()
    await app.waitFor(() => /pwn|zero/.test(held(app) ?? ""))
    expect(held(app)).toBe(holds)
    const frame = await app.waitForFrame(
      (frame) => !frame.includes(listHeading) && inputRow(frame, "!").includes("echo"),
    )
    if (holds.includes(own)) expect(inputRow(frame, "!")).not.toContain("\\u{")
    else expect(inputRow(frame, "!")).not.toMatch(/\p{C}/u)
    app.mockInput.pressEnter()
    await app.waitFor(() => sent.length > 0)
    expect(sent.map((request) => request.body?.command)).toEqual([holds])
  },
)
