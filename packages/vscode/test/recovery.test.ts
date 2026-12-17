import { afterEach, expect, test } from "bun:test"
import { Orbit } from "@orbit/client"
import type { OrbitEvent, PermissionMode } from "@orbit/client"
import { plain } from "@orbit/flow/plain"
import { Controller, heldEvents, limits, type Update } from "../src/controller"
import type { FormRequest, Item, ModeView, Todo } from "../src/protocol"
import { formDescriptionRows } from "./fixture/form-description"

// The controller folds events into chat items; these feed it the events of a run directly. The client points at a port
// nothing listens on, so no server is involved.
const session = "ses_recovery"
let count = 0

const opened: Controller[] = []

// The answer to the read of the mode a chat starts in (`config.effective`), as a current server gives it for a folder
// whose configured permission_mode is `mode`; without one, as a server gives it that predates the permission modes.
const startsIn = (mode?: PermissionMode) =>
  Response.json({ compatibility: true, permissions: { bypass: true, always: true, ...(mode && { mode }) } })

// A failed expect must not leave a reconnect loop running.
afterEach(() => {
  for (const controller of opened.splice(0)) controller.dispose()
})

function chat(baseUrl = "http://127.0.0.1:9") {
  const items = new Map<string, Item>()
  const plans: ReadonlyArray<Todo>[] = []
  const forms: FormRequest[] = []
  const controller = new Controller(
    Orbit.make({ baseUrl }),
    "/tmp/none",
    (update) => {
      if (update.type === "item") items.set(update.item.id, update.item)
      if (update.type === "remove") items.delete(update.id)
      if (update.type === "plan") plans.push(update.todos)
      if (update.type === "form") forms.push(update.form)
    },
    () => Promise.resolve("later"),
  )
  opened.push(controller)
  controller["session"] = session
  const send = (type: string, data: Record<string, unknown> = {}) =>
    controller.handle({
      id: `evt_${count++}`,
      type,
      created: Date.now(),
      data: { sessionID: session, ...data },
    } as unknown as OrbitEvent)
  const notes = () => [...items.values()].filter((item) => item.type === "note")
  const texts = () => [...items.values()].flatMap((item) => (item.type === "text" ? [item.text] : []))
  return { controller, send, notes, items, texts, plans, forms }
}

const failure = { error: { type: "unknown", message: "The provider response ended unexpectedly." } }
// What the server answers a prompt with: the admitted inbox item in full, as the chat draws its context line from its
// `editor` field.
const admitted = {
  data: { id: "msg_new", sessionID: "ses_new", time: { created: 0 }, type: "user", payload: { text: "" }, delivery: "steer" },
}

test("a step failure that a later step recovers from shows no error", () => {
  const { controller, send, notes } = chat()
  send("session.step.failed", failure)
  expect(notes()).toEqual([])
  send("session.step.started")
  send("session.execution.succeeded")
  expect(notes()).toEqual([])
  controller.dispose()
})

test("a step failure that ends the run shows once, and the run's own failure replaces it", () => {
  const ended = chat()
  ended.send("session.step.failed", failure)
  ended.send("session.execution.succeeded")
  expect(ended.notes()).toMatchObject([{ tone: "error", text: failure.error.message }])
  ended.controller.dispose()

  const failed = chat()
  failed.send("session.step.failed", failure)
  failed.send("session.execution.failed", { error: { type: "unknown", message: "Out of retries." } })
  expect(failed.notes()).toMatchObject([{ tone: "error", text: "Out of retries." }])
  failed.controller.dispose()
})

// clients-ux-21 part 2, FU-M2-083 (class 9): a provider's sentence about a step that failed is held until the run ends,
// and then drawn on one line, written out. Mutation: drop `plain` where the step's failure is held, and this row fails.
test("a held step failure is drawn written out", () => {
  const { controller, send, notes } = chat()
  send("session.step.failed", { error: { type: "unknown", message: "Cut ‮\x9b off" } })
  send("session.execution.succeeded")
  expect(notes()).toMatchObject([{ tone: "error", text: "Cut \\u{202e}\\x9b off" }])
  controller.dispose()
})

// FU-M2-083 (class 9): the model's text and thinking are drawn written out while they stream, before the end of the
// part replaces them; line breaks stay. Mutation: drop `body` from the delta, and the raw characters are drawn while
// the part streams.
test.each(["text", "reasoning"] as const)("streamed %s is written out as it arrives", (kind) => {
  const { controller, send, items } = chat()
  const part = { assistantMessageID: "msg_stream", ordinal: 0 }
  send(`session.${kind}.delta`, { ...part, delta: "one\nx‮" })
  send(`session.${kind}.delta`, { ...part, delta: "\x9by" })
  expect(items.get(`${kind}:msg_stream:0`)).toMatchObject({ type: kind, text: "one\nx\\u{202e}\\x9by" })
  controller.dispose()
})

// FU-M2-083 (class 9): a stream can split a CRLF across two deltas. While the part streams, the pair is one line break,
// as `body` draws it in the whole text, and only a carriage return that is alone is written out. Mutation: drop the
// held return from the next delta, and "a return alone" draws "onetwo"; keep the trailing return in the delta it ends,
// and "a CRLF split in two" draws "one\x0d" before the line break.
test.each([
  ["a CRLF split in two", ["one\r", "\ntwo"], "one\ntwo"],
  ["a CRLF in one delta", ["one\r\n", "two"], "one\ntwo"],
  ["a return alone", ["one\r", "two"], "one\\x0dtwo"],
  ["two returns before a line break", ["a\r", "\r", "\nb"], "a\\x0d\nb"],
  ["a return that ends what came so far", ["one\r"], "one"],
] as const)("a streamed part draws %s as the whole text does", (_, deltas, drawn) => {
  for (const kind of ["text", "reasoning"] as const) {
    const { controller, send, items } = chat()
    const part = { assistantMessageID: "msg_crlf", ordinal: 0 }
    deltas.forEach((delta) => send(`session.${kind}.delta`, { ...part, delta }))
    expect(items.get(`${kind}:msg_crlf:0`)).toMatchObject({ type: kind, text: drawn })
    controller.dispose()
  }
})

// A new chat forgets a return the last one held back. Mutation: keep `returns` across `clear`, and the delta after the
// reset starts with a written-out return.
test("a new chat does not draw a return the last chat held back", () => {
  const { controller, send, items } = chat()
  const part = { assistantMessageID: "msg_reset", ordinal: 0 }
  send("session.text.delta", { ...part, delta: "one\r" })
  controller.reset()
  controller["session"] = session
  send("session.text.delta", { ...part, delta: "two" })
  expect(items.get("text:msg_reset:0")).toMatchObject({ text: "two" })
  controller.dispose()
})

// FU-M2-083 (class 9): a workflow's agents are named by its script and a plan's entries by the model, and each is drawn
// on one line, written out: the description, agent, phase and model of every agent, and the text of every to-do. Control:
// plain text is drawn as it is. Mutation: drop `plain` from any of the five in `agents` or `todos`, and its expectation
// fails.
test("a workflow's agents and a plan's to-dos are drawn written out", () => {
  const { controller, send, items, plans } = chat()
  const hostile = "a‮b\x9bc"
  const written = "a\\u{202e}b\\x9bc"
  send("session.tool.input.started", { id: "wf", name: "Workflow" })
  send("session.tool.progress", {
    id: "wf",
    metadata: {
      agents: [
        { sessionID: "ses_a", description: hostile, agent: hostile, status: "running", phase: hostile, model: hostile },
        { sessionID: "ses_b", description: "Review", agent: "reviewer", status: "running", phase: "Check", model: "m" },
      ],
    },
  })
  expect(items.get("tool:wf")).toMatchObject({
    agents: [
      { sessionID: "ses_a", description: written, agent: written, phase: written, model: written },
      { sessionID: "ses_b", description: "Review", agent: "reviewer", phase: "Check", model: "m" },
    ],
  })
  send("session.tool.input.started", { id: "td", name: "TodoWrite" })
  send("session.tool.called", {
    id: "td",
    input: {
      todos: [
        { content: hostile, status: "pending" },
        { content: "Plain", status: "completed" },
      ],
    },
  })
  expect(plans.at(-1)).toEqual([
    { content: written, status: "pending" },
    { content: "Plain", status: "completed" },
  ])
  controller.dispose()
})

// clients-ux-21 part 2 round 2, FU-M2-083 (class 9): a form's text is the model's or a tool server's, and VS Code draws a
// picker's title, placeholder and items as they are given. The controller writes out the title, each field's title (or
// its key), each option's label and description, and a description on one line; a description long enough to open as a
// document keeps its lines. Keys and option values stay, as the answer names them. One row per producer: the question
// tool, the plan the model asks to approve, and an MCP server's elicitation; and a plain control, passed as it is.
// Mutation: pass the server's form on at `form.created` without `formRequest`, and every hostile row fails; drop `plain`
// from any one of the title, the field title, the option label, the option description or the short description, or
// `body` from the long one, and its row fails.
const injected = "a\x1b]0;x\x07‮b\x9bc"
const injectedShown = "a\\x1b]0;x\\x07\\u{202e}b\\x9bc"
test.each([
  [
    "the question tool",
    {
      title: "Questions",
      fields: [
        {
          key: "q0",
          type: "string",
          title: injected,
          description: injected,
          options: [{ value: injected, label: injected, description: injected }],
          custom: true,
        },
      ],
    },
    {
      title: "Questions",
      fields: [
        {
          key: "q0",
          title: injectedShown,
          description: injectedShown,
          options: [{ value: injected, label: injectedShown, description: injectedShown }],
          custom: true,
        },
      ],
    },
  ],
  [
    "a plan to approve",
    {
      title: `Review ${injected}`,
      fields: [
        {
          key: "decision",
          type: "string",
          title: "Plan",
          description: `Step one\r\n${"Delete ‮mr- fr\x1b[2J ".repeat(12)}\nStep two`,
          options: [{ value: "Approve", label: `Approve ${injected}` }],
        },
      ],
    },
    {
      title: `Review ${injectedShown}`,
      fields: [
        {
          key: "decision",
          title: "Plan",
          // Long enough to open beside the chat: its lines stay, and what acts on a terminal is written out.
          description: undefined,
          document: `Step one\n${"Delete \\u{202e}mr- fr\\x1b[2J ".repeat(12)}\nStep two`,
          options: [{ value: "Approve", label: `Approve ${injectedShown}`, description: undefined }],
        },
      ],
    },
  ],
  [
    "an MCP server's elicitation",
    {
      title: injected,
      fields: [
        { key: `name${injected}`, type: "string", description: `Your ${injected}\nname` },
        { key: "count", type: "integer", title: injected, minimum: 1 },
        { key: "tags", type: "multiselect", options: [{ value: "t", label: injected, description: injected }] },
      ],
    },
    {
      title: injectedShown,
      fields: [
        { key: `name${injected}`, title: `name${injectedShown}`, description: `Your ${injectedShown}\\nname` },
        { key: "count", title: injectedShown, minimum: 1 },
        { key: "tags", title: "tags", options: [{ value: "t", label: injectedShown, description: injectedShown }] },
      ],
    },
  ],
  [
    "plain text (control)",
    {
      title: "Questions",
      fields: [
        { key: "q0", type: "boolean", title: "Go on?", description: "Short and plain" },
        { key: "pick", type: "string", options: [{ value: "a", label: "A", description: "The first" }] },
      ],
    },
    {
      title: "Questions",
      fields: [
        { key: "q0", title: "Go on?", description: "Short and plain" },
        { key: "pick", title: "pick", options: [{ value: "a", label: "A", description: "The first" }] },
      ],
    },
  ],
] as const)("a form from %s is passed on written out", (_, form, shown) => {
  const { controller, send, forms } = chat()
  send("form.created", { form: { id: "frm_1", sessionID: session, ...form } })
  expect(forms).toMatchObject([{ id: "frm_1", sessionID: session, ...shown }])
  controller.dispose()
})

// clients-ux-21 part 2 round 5 (class 9): the controller decides once where a form's description goes, on the length of
// the one line the picker would show (the rows are in `fixture/form-description.ts`). A field carries that line or the
// document with its lines, never both and never the server's own text. Mutations: measure `body`'s form (round 4), and
// the plan, Windows line breaks, tabs, joiners, separators, one-past and spaces rows fail; open at 200 (`<`), and both
// at-the-limit rows fail; give the document `plain`'s form, and every document row whose two forms differ fails; set
// only the document, and the server's description passes on beside it.
test.each(formDescriptionRows)("a form's description goes in one place: $name", (row) => {
  const { controller, send, forms } = chat()
  send("form.created", {
    form: {
      id: "frm_2",
      sessionID: session,
      title: "T",
      fields: [{ key: "k", type: row.type, ...(row.description !== undefined && { description: row.description }) }],
    },
  })
  const field = forms[0]?.fields[0]
  expect({ description: field?.description, document: field?.document }).toEqual({
    description: row.line,
    document: row.document,
  })
  controller.dispose()
})

test("a loop notice with a description is one muted note, escaped", () => {
  const { controller, send, notes } = chat()
  send("session.synthetic", {
    text: "x",
    description: "Switched to \u001b]0;x\u0007 model‮",
    metadata: { notice: "fallback" },
  })
  const found = notes()
  expect(found).toHaveLength(1)
  expect(found[0]).toMatchObject({ tone: "muted", text: "Switched to \\x1b]0;x\\x07 model\\u{202e}" })
  controller.dispose()
})

test.each([
  ["a plan-exit notice", 1, { description: "Plan ready.", metadata: { notice: "plan-exit" } }],
  ["no description", 0, { metadata: { notice: "output-escalation" } }],
  ["a blank description", 0, { description: "  ", metadata: { notice: "fallback" } }],
  ["no notice kind", 0, { description: "Hello" }],
  ["a notice that is not text", 0, { description: "Hello", metadata: { notice: 3 } }],
])("a synthetic with %s renders %d notes", (_name, expected, data) => {
  const { controller, send, notes } = chat()
  send("session.synthetic", { text: "x", ...data })
  expect(notes()).toHaveLength(expected)
  controller.dispose()
})

test.each([
  ["user", false],
  ["shutdown", true],
  ["superseded", true],
  ["inactivity", true],
] as const)("a stop with reason %s shows the held failure: %p", (reason, shown) => {
  const { send, notes } = chat()
  send("session.step.failed", failure)
  send("session.execution.interrupted", { reason })
  expect(notes()).toMatchObject([
    ...(shown ? [{ tone: "error", text: failure.error.message }] : []),
    { tone: "muted", text: "Stopped." },
  ])
})

test("a failure that the run's own failure replaced does not come back at a later stop", () => {
  const { send, notes } = chat()
  send("session.step.failed", failure)
  send("session.execution.failed", { error: { type: "unknown", message: "Out of retries." } })
  send("session.execution.interrupted", { reason: "shutdown" })
  expect(notes()).toMatchObject([{ text: "Out of retries." }, { text: "Stopped." }])
})

test("starting over drops a held failure", () => {
  const { controller, send, notes } = chat()
  send("session.step.failed", failure)
  controller.reset()
  controller["session"] = session
  send("session.execution.succeeded")
  expect(notes()).toEqual([])
})

test("opening a session replays the notices that have a description and skips the rest", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/session/ses_old") return Response.json({ data: { id: "ses_old", title: "Earlier" } })
      if (url.pathname === "/api/session/ses_old/message")
        return Response.json({
          data: [
            {
              type: "synthetic",
              id: "msg_a",
              text: "x",
              description: "Switched model\u001b",
              metadata: { notice: "fallback" },
            },
            { type: "synthetic", id: "msg_b", text: "x", metadata: { notice: "fallback" } },
          ],
          cursor: {},
        })
      return new Response("not found", { status: 404 })
    },
  })
  try {
    const { controller, notes } = chat(`http://127.0.0.1:${server.port}`)
    await controller.open("ses_old")
    expect(notes()).toMatchObject([{ id: "notice:msg_a", tone: "muted", text: "Switched model\\x1b" }])
  } finally {
    await server.stop(true)
  }
})

test.each([
  ["a clean end", false],
  ["an errored end", true],
] as const)("a held failure does not outlive the event stream after %s", async (_name, errored) => {
  let connections = 0
  // The controller listens from construction; events are held back until the session is open so that belongs() accepts them.
  const opened = Promise.withResolvers<void>()
  const frame = (type: string, data: Record<string, unknown>) =>
    `data: ${JSON.stringify({ id: `evt_${type}_${connections}`, type, created: Date.now(), data: { sessionID: "ses_old", ...data } })}\n\n`
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/session/ses_old") return Response.json({ data: { id: "ses_old", title: "Earlier" } })
      if (url.pathname === "/api/session/ses_old/message") return Response.json({ data: [], cursor: {} })
      if (url.pathname !== "/api/event") return new Response("not found", { status: 404 })
      connections++
      const first = connections === 1
      return new Response(
        new ReadableStream({
          async start(stream) {
            await opened.promise
            stream.enqueue(
              new TextEncoder().encode(
                first
                  ? frame("session.step.failed", failure)
                  : frame("session.execution.interrupted", { reason: "shutdown" }),
              ),
            )
            if (!first) return
            await Bun.sleep(50)
            if (errored) stream.error(new Error("cut"))
            else stream.close()
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  try {
    const { controller, notes } = chat(`http://127.0.0.1:${server.port}`)
    await controller.open("ses_old")
    opened.resolve()
    const deadline = Date.now() + 8000
    while (notes().length === 0 && Date.now() < deadline) await Bun.sleep(50)
    expect(notes()).toMatchObject([{ tone: "muted", text: "Stopped." }])
  } finally {
    await server.stop(true)
  }
})

// clients-ux-21 T4, row 6 (class 7): a server older than the mode routes answers their read with 404, and its session's
// agent stands in for the mode, as the Build/Plan toggle had it: Ask first and Plan only, marked `older`. A read that fails
// or answers with something that is not a mode state says nothing about the mode: the view is `failed`, which the
// webview draws as an error with a retry, never a mode that reads as default, with one log line. Control: a server with
// the route gives the state it answers. Mutations: show `failed` for a 404, and the first row fails; take any answer as a
// state, and the malformed rows draw it.
test.each([
  [
    "without the route",
    // A real server answers a route it does not have with 404 and no body.
    () => new Response(null, { status: 404 }),
    { mode: "default", available: ["default", "plan"], allowBypass: false, older: true },
  ],
  // A 404 with a body is not a missing route: one that does not know the session, and one whose body is no error.
  [
    "that does not know the session",
    () =>
      Response.json(
        { _tag: "SessionNotFoundError", sessionID: "ses_old", message: "Session not found: ses_old" },
        { status: 404 },
      ),
    "failed",
  ],
  ["that answers 404 with text", () => new Response("not found", { status: 404 }), "failed"],
  ["that fails the read", () => new Response("broken", { status: 500 }), "failed"],
  ["that answers no state", () => Response.json({ data: { mode: "default" } }), "failed"],
  ["that answers nothing", () => Response.json({ data: null }), "failed"],
  ["that answers without data", () => Response.json({}), "failed"],
  [
    "that leaves out the modes on offer",
    () => Response.json({ data: { mode: "default", allow_bypass: false, unavailable: [] } }),
    "failed",
  ],
  [
    "that leaves out allow_bypass",
    () => Response.json({ data: { mode: "plan", available: ["default", "plan"], unavailable: [] } }),
    "failed",
  ],
  [
    "that names a mode the chat does not know",
    () => Response.json({ data: { mode: "sideways", allow_bypass: false, available: ["default"], unavailable: [] } }),
    "failed",
  ],
  [
    "that lists the modes out of order",
    () =>
      Response.json({
        data: {
          mode: "default",
          allow_bypass: true,
          available: ["dont-ask", "sideways", "bypass", "plan", "default"],
          unavailable: [],
        },
      }),
    { mode: "default", available: ["default", "plan", "bypass", "dont-ask"], allowBypass: true },
  ],
  [
    "with the route",
    () =>
      Response.json({
        data: {
          mode: "plan",
          root: "ses_old",
          allow_bypass: false,
          available: ["default", "accept-edits", "plan", "dont-ask"],
          unavailable: [],
        },
      }),
    { mode: "plan", available: ["default", "accept-edits", "plan", "dont-ask"], allowBypass: false },
  ],
] as const)("a server %s leaves the mode view as the server says", async (_name, answer, expected) => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      // The trust route answers its status bare, and the folder is trusted, so the mode is asked for.
      if (url.pathname === "/api/location/trust")
        return Response.json({ directory: "/tmp/none", trusted: true, persistent: true, withheld: [] })
      if (url.pathname === "/api/session/ses_old")
        return Response.json({ data: { id: "ses_old", title: "Earlier", agent: "build" } })
      if (url.pathname === "/api/session/ses_old/message") return Response.json({ data: [], cursor: {} })
      if (url.pathname === "/api/session/ses_old/permission-mode") return answer()
      return new Response("not found", { status: 404 })
    },
  })
  const views: ModeView[] = []
  const logs: string[] = []
  const controller = new Controller(
    Orbit.make({ baseUrl: `http://127.0.0.1:${server.port}` }),
    "/tmp/none",
    (update) => {
      if (update.type === "mode") views.push(update.view)
      if (update.type === "log") logs.push(update.text)
    },
    () => Promise.resolve("later"),
  )
  opened.push(controller)
  try {
    await controller.open("ses_old")
    const deadline = Date.now() + 5000
    while (views.length === 0 && Date.now() < deadline) await Bun.sleep(20)
    expect(views.at(-1)).toEqual(expected)
    // A read that says nothing costs one line in the log; the control costs none.
    expect(logs.filter((text) => text.startsWith("could not read the permission mode"))).toHaveLength(
      expected === "failed" ? 1 : 0,
    )
  } finally {
    await server.stop(true)
  }
})

// Class 7: a server older than workspace trust (its trust route answers 404) has not said it is new enough, so the chat
// asks it nothing that names the session about the mode. Opening a session and choosing a mode send no mode request, the
// view is `unsupported`, and neither makes a note or a log line. Before the first session the chat does not ask the mode
// it starts in either, and the button claims none. Mutation: let an `unsupported` start fall through to the menu, and
// the button shows Ask first before the session. Control: the row "with the route" above reads the mode.
test("a server older than workspace trust is asked nothing about the mode", async () => {
  const asked: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/config/effective") asked.push("config")
      if (url.pathname === "/api/session/ses_old")
        return Response.json({ data: { id: "ses_old", title: "Earlier", agent: "build" } })
      if (url.pathname === "/api/session/ses_old/message") return Response.json({ data: [], cursor: {} })
      if (url.pathname === "/api/session/ses_old/permission-mode") {
        asked.push(request.method)
        return Response.json({ data: { mode: "plan", allow_bypass: false, available: ["default", "plan"] } })
      }
      return new Response("not found", { status: 404 })
    },
  })
  const views: ModeView[] = []
  const logs: string[] = []
  const notes: string[] = []
  const controller = new Controller(
    Orbit.make({ baseUrl: `http://127.0.0.1:${server.port}` }),
    "/tmp/none",
    (update) => {
      if (update.type === "mode") views.push(update.view)
      if (update.type === "log") logs.push(update.text)
      if (update.type === "item" && update.item.type === "note") notes.push(update.item.text)
    },
    () => Promise.resolve("later"),
  )
  opened.push(controller)
  try {
    const deadline = Date.now() + 5000
    while (views.at(-1) === "reading" && Date.now() < deadline) await Bun.sleep(20)
    expect(views).toEqual(["reading", "unsupported"])
    const start = views.length
    await controller.open("ses_old")
    expect(views.slice(start)).toEqual(["reading", "unsupported"])
    // The choice is answered with the view the server allows, once, and the retry reads nothing either.
    const before = views.length
    await controller.setMode("plan")
    await controller.retryMode()
    expect(views.slice(before)).toEqual(["unsupported", "reading", "unsupported"])
    expect(asked).toEqual([])
    expect(notes).toEqual([])
    expect(logs.filter((text) => text.includes("permission mode"))).toEqual([])
  } finally {
    await server.stop(true)
  }
})

// Class 7, a timeout: a mode read or change that the server never answers ends at the chat's time limit, and so does
// each request that stands in for one on a server older than the permission modes (matrix "waits that can hang"): the
// read of the session's agent and the switch of it. Every mode request waits in one queue, so one that never ended would
// hold every later one. A held read leaves the view `failed` with one log line; a held change is one error note, and
// the mode is read again. Each row holds one request until the test ends; the others are answered. The limits are
// generous until the folder's trust is answered, and then only the held request's limit is cut short, so a slow trust
// read or answered read never times out. Mutation: drop the limit of the agent read or the agent switch, and its row
// never ends.
test.each(["GET", "POST", "agent read", "agent switch"] as const)(
  "a mode %s the server holds ends at its time limit",
  async (held) => {
    const release = Promise.withResolvers<void>()
    const answered = Promise.withResolvers<void>()
    const wait = { ...limits, read: 10_000, trust: 10_000, grant: 10_000 }
    const older = held === "agent read" || held === "agent switch"
    const reads = { session: 0 }
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      async fetch(request) {
        const url = new URL(request.url)
        if (url.pathname === "/api/location/trust")
          return Response.json({ directory: "/tmp/none", trusted: true, persistent: true, withheld: [] })
        // The first read of the session is the history's; any later one is the read of its agent.
        if (url.pathname === "/api/session/ses_old") {
          if (reads.session++ > 0 && held === "agent read") await release.promise
          return Response.json({ data: { id: "ses_old", title: "Earlier", agent: "build" } })
        }
        if (url.pathname === "/api/session/ses_old/message") return Response.json({ data: [], cursor: {} })
        if (url.pathname === "/api/session/ses_old/agent") {
          await release.promise
          return new Response(null, { status: 204 })
        }
        if (url.pathname !== "/api/session/ses_old/permission-mode" || older) return new Response(null, { status: 404 })
        if (request.method === held) await release.promise
        return Response.json({ data: { mode: "default", allow_bypass: false, available: ["default", "plan"] } })
      },
    })
    const views: ModeView[] = []
    const logs: string[] = []
    const notes: string[] = []
    const controller = new Controller(
      Orbit.make({ baseUrl: `http://127.0.0.1:${server.port}` }),
      "/tmp/none",
      (update) => {
        if (update.type === "mode") views.push(update.view)
        if (update.type === "log") logs.push(update.text)
        if (update.type === "item" && update.item.type === "note") notes.push(update.item.text)
        if (update.type === "trust") answered.resolve()
      },
      () => Promise.resolve("later"),
      wait,
    )
    opened.push(controller)
    try {
      await answered.promise
      if (held === "GET" || held === "agent read") wait.read = 200
      if (held === "POST" || held === "agent switch") wait.grant = 200
      await controller.open("ses_old")
      if (held === "GET" || held === "agent read") {
        expect(views.at(-1)).toBe("failed")
        expect(logs.filter((text) => text.startsWith("could not read the permission mode"))).toHaveLength(1)
        return
      }
      await controller.setMode("plan")
      // Giving up does not stop the server, so the note does not say the mode was not changed (class 13). Mutation: drop
      // the `late` check in `setMode`, and the note says it was not changed.
      expect(notes).toEqual(["The Orbit service did not answer in time; the button shows the mode it reports."])
      expect(views.at(-1)).toMatchObject({ mode: "default", ...(older && { older: true }) })
    } finally {
      release.resolve()
      await server.stop(true)
    }
  },
)

// Class 8, before the first session: a reload of the config reads the mode the chat starts in again, and asks nothing
// that names a session. The stub server's stream says `config.updated` once; the folder's configured mode has moved on
// from Ask first to Accept edits by then. Mutation: read nothing on a reload before the first session, and the view
// stays on Ask first.
test("a reload of the config before the first session reads the mode the chat starts in again", async () => {
  const trustReads = { count: 0 }
  const asked: string[] = []
  const starts: PermissionMode[] = ["default", "accept-edits"]
  const ready = Promise.withResolvers<void>()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/location/trust") {
        trustReads.count++
        return Response.json({ directory: "/tmp/none", trusted: true, persistent: true, withheld: [] })
      }
      if (url.pathname.endsWith("/permission-mode")) asked.push(url.pathname)
      if (url.pathname === "/api/config/effective") return startsIn(starts.length > 1 ? starts.shift() : starts[0])
      if (url.pathname !== "/api/event") return new Response("not found", { status: 404 })
      return new Response(
        new ReadableStream({
          async start(stream) {
            await ready.promise
            stream.enqueue(
              new TextEncoder().encode(
                `data: ${JSON.stringify({ id: "evt_config", type: "config.updated", created: 0, data: {} })}\n\n`,
              ),
            )
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  const views: ModeView[] = []
  const controller = new Controller(
    Orbit.make({ baseUrl: `http://127.0.0.1:${server.port}` }),
    "/tmp/none",
    (update) => {
      if (update.type === "mode") views.push(update.view)
    },
    () => Promise.resolve("later"),
  )
  opened.push(controller)
  const menu: PermissionMode[] = ["default", "accept-edits", "plan", "dont-ask"]
  try {
    const deadline = Date.now() + 5000
    while (typeof views.at(-1) !== "object" && Date.now() < deadline) await Bun.sleep(20)
    expect(views).toEqual(["reading", { mode: "default", available: menu, allowBypass: false }])
    ready.resolve()
    const shown = () => {
      const view = views.at(-1)
      return typeof view === "object" ? view.mode : view
    }
    while ((trustReads.count < 2 || shown() !== "accept-edits") && Date.now() < deadline) await Bun.sleep(20)
    expect(trustReads.count).toBeGreaterThanOrEqual(2)
    expect(views.at(-1)).toEqual({ mode: "accept-edits", available: menu, allowBypass: false })
    expect(asked).toEqual([])
  } finally {
    await server.stop(true)
  }
})

// Class 8, before the first session: a mode the person chose stays on the button, marked as chosen, when a later read of
// the mode the chat starts in fails, since the create asks for the choice and not for the start. The stub server answers
// the first read with Accept edits and fails the one after the stream's `config.updated`. Mutation: let a failed (or
// reading) start replace a choice, and the button shows the error instead of Plan.
test("a choice made before the first session outlasts a failed read of the mode the chat starts in", async () => {
  const reads = { count: 0 }
  const ready = Promise.withResolvers<void>()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/location/trust")
        return Response.json({ directory: "/tmp/none", trusted: true, persistent: true, withheld: [] })
      if (url.pathname === "/api/config/effective")
        return reads.count++ === 0 ? startsIn("accept-edits") : new Response("boom", { status: 500 })
      if (url.pathname !== "/api/event") return new Response("not found", { status: 404 })
      return new Response(
        new ReadableStream({
          async start(stream) {
            await ready.promise
            stream.enqueue(
              new TextEncoder().encode(
                `data: ${JSON.stringify({ id: "evt_config", type: "config.updated", created: 0, data: {} })}\n\n`,
              ),
            )
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  const views: ModeView[] = []
  const logs: string[] = []
  const controller = new Controller(
    Orbit.make({ baseUrl: `http://127.0.0.1:${server.port}` }),
    "/tmp/none",
    (update) => {
      if (update.type === "mode") views.push(update.view)
      if (update.type === "log") logs.push(update.text)
    },
    () => Promise.resolve("later"),
  )
  opened.push(controller)
  const menu: PermissionMode[] = ["default", "accept-edits", "plan", "dont-ask"]
  try {
    const deadline = Date.now() + 5000
    while (typeof views.at(-1) !== "object" && Date.now() < deadline) await Bun.sleep(20)
    expect(views.at(-1)).toEqual({ mode: "accept-edits", available: menu, allowBypass: false })
    await controller.setMode("plan")
    expect(views.at(-1)).toEqual({ mode: "plan", available: menu, allowBypass: false, chosen: true })
    const before = views.length
    ready.resolve()
    const failed = () => logs.some((text) => text.startsWith("could not read the mode the chat starts in"))
    while ((!failed() || views.length === before) && Date.now() < deadline) await Bun.sleep(20)
    expect(failed()).toBe(true)
    expect(views.slice(before)).toEqual([{ mode: "plan", available: menu, allowBypass: false, chosen: true }])
  } finally {
    await server.stop(true)
  }
})

// Class 8, before the first session (forced): a read of the mode the chat starts in waits for the read before it, so a
// slow earlier answer never replaces a later one on the button, and an answer to a read made before starting over again
// is not shown at all. Starting over twice reads the mode twice; the stub server holds the first of those reads, which
// answers Accept edits, and answers the second with Don't ask. The second is not even asked for while the first is held:
// the half second the test gives it can only expose a read sent too early, and never fails a correct one. Mutations: send
// the read outside the mode queue, and the second read goes out while the first is held; show every answer, and Accept
// edits is drawn before Don't ask.
test("a read of the mode the chat starts in that answers late does not replace a later one", async () => {
  const reads = { count: 0 }
  const holding = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/location/trust")
        return Response.json({ directory: "/tmp/none", trusted: true, persistent: true, withheld: [] })
      if (url.pathname !== "/api/config/effective") return new Response("not found", { status: 404 })
      const read = reads.count++
      if (read === 0) return startsIn("default")
      if (read > 1) return startsIn("dont-ask")
      holding.resolve()
      await release.promise
      return startsIn("accept-edits")
    },
  })
  const views: ModeView[] = []
  const controller = new Controller(
    Orbit.make({ baseUrl: `http://127.0.0.1:${server.port}` }),
    "/tmp/none",
    (update) => {
      if (update.type === "mode") views.push(update.view)
    },
    () => Promise.resolve("later"),
  )
  opened.push(controller)
  const modes = () => views.flatMap((view) => (typeof view === "object" ? [view.mode] : []))
  try {
    const deadline = Date.now() + 5000
    while (modes().length === 0 && Date.now() < deadline) await Bun.sleep(20)
    expect(modes()).toEqual(["default"])
    controller.reset()
    await holding.promise
    controller.reset()
    const before = modes().length
    const early = Date.now() + 500
    while (reads.count < 3 && Date.now() < early) await Bun.sleep(20)
    expect(reads.count).toBe(2)
    release.resolve()
    while (modes().length < before + 1 && Date.now() < deadline) await Bun.sleep(20)
    expect(reads.count).toBe(3)
    expect(modes().slice(before)).toEqual(["dont-ask"])
  } finally {
    release.resolve()
    await server.stop(true)
  }
})

// clients-ux-21 §2a.1 step 7: a reload of the config and a reconnect each read the mode again, so the view follows a
// change that sent no mode event. The stub server's stream says `config.updated`, then the stream ends and the chat
// reconnects (`server.connected`); each time the mode it answers has moved on.
test("a reload of the config and a reconnect read the mode again", async () => {
  const answers = ["default", "accept-edits", "plan"]
  const reads: string[] = []
  const ready = Promise.withResolvers<void>()
  let connections = 0
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/location/trust")
        return Response.json({ directory: "/tmp/none", trusted: true, persistent: true, withheld: [] })
      if (url.pathname === "/api/session/ses_old") return Response.json({ data: { id: "ses_old", title: "Earlier" } })
      if (url.pathname === "/api/session/ses_old/message") return Response.json({ data: [], cursor: {} })
      if (url.pathname === "/api/session/ses_old/permission-mode") {
        const mode = answers[Math.min(reads.length, answers.length - 1)] ?? "default"
        reads.push(mode)
        return Response.json({ data: { mode, allow_bypass: false, available: ["default", "accept-edits", "plan"] } })
      }
      if (url.pathname !== "/api/event") return new Response("not found", { status: 404 })
      connections++
      const type = connections === 1 ? "config.updated" : "server.connected"
      return new Response(
        new ReadableStream({
          async start(stream) {
            await ready.promise
            stream.enqueue(
              new TextEncoder().encode(
                `data: ${JSON.stringify({ id: `evt_${connections}`, type, created: 0, data: {} })}\n\n`,
              ),
            )
            if (connections === 1) stream.close()
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  const views: ModeView[] = []
  const controller = new Controller(
    Orbit.make({ baseUrl: `http://127.0.0.1:${server.port}` }),
    "/tmp/none",
    (update) => {
      if (update.type === "mode") views.push(update.view)
    },
    () => Promise.resolve("later"),
  )
  opened.push(controller)
  try {
    await controller.open("ses_old")
    expect(views.at(-1)).toMatchObject({ mode: "default" })
    ready.resolve()
    const shown = () => {
      const view = views.at(-1)
      return typeof view === "object" ? view.mode : view
    }
    const deadline = Date.now() + 8000
    while ((reads.length < 3 || shown() !== "plan") && Date.now() < deadline) await Bun.sleep(20)
    expect(reads).toEqual(["default", "accept-edits", "plan"])
    expect(views.at(-1)).toMatchObject({ mode: "plan" })
  } finally {
    await server.stop(true)
  }
})

// An answer about a session the chat has left says nothing about the chat: the read of the opened session is held until
// the person starts a new session, and the view stays on the mode the new session starts in, which starting over reads
// again: the folder's configured mode has moved from Ask first to Accept edits since the chat opened. Mutation: draw the
// last answer on starting over without reading it again, and the view ends on Ask first.
test("a mode read for a session the chat has left is not shown", async () => {
  const asked = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const starts: PermissionMode[] = ["default", "accept-edits"]
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/location/trust")
        return Response.json({ directory: "/tmp/none", trusted: true, persistent: true, withheld: [] })
      if (url.pathname === "/api/session/ses_old") return Response.json({ data: { id: "ses_old", title: "Earlier" } })
      if (url.pathname === "/api/session/ses_old/message") return Response.json({ data: [], cursor: {} })
      if (url.pathname === "/api/session/ses_old/permission-mode") {
        asked.resolve()
        await release.promise
        return Response.json({ data: { mode: "plan", allow_bypass: false, available: ["default", "plan"] } })
      }
      if (url.pathname === "/api/config/effective") return startsIn(starts.length > 1 ? starts.shift() : starts[0])
      return new Response("not found", { status: 404 })
    },
  })
  const views: ModeView[] = []
  const controller = new Controller(
    Orbit.make({ baseUrl: `http://127.0.0.1:${server.port}` }),
    "/tmp/none",
    (update) => {
      if (update.type === "mode") views.push(update.view)
    },
    () => Promise.resolve("later"),
  )
  opened.push(controller)
  const shown = () => {
    const view = views.at(-1)
    return typeof view === "object" ? view.mode : view
  }
  try {
    const opening = controller.open("ses_old")
    await asked.promise
    controller.reset()
    release.resolve()
    await opening
    // Starting over reads the mode again, behind the held read of the session it left.
    const deadline = Date.now() + 5000
    while (starts.length > 1 && Date.now() < deadline) await Bun.sleep(20)
    while (shown() !== "accept-edits" && Date.now() < deadline) await Bun.sleep(20)
    expect(views.at(-1)).toEqual({
      mode: "accept-edits",
      available: ["default", "accept-edits", "plan", "dont-ask"],
      allowBypass: false,
    })
    expect(views.map((view) => (typeof view === "object" ? view.mode : view))).not.toContain("plan")
  } finally {
    await server.stop(true)
  }
})

// A read that begins while a change of mode is on its way waits for the change, so an answer older than the change is
// never drawn after it. The stub server holds the change; meanwhile a mode event asks for a read. The server answers a
// read with the mode it had when the read arrived, and holds a read that arrives during the change until after it.
test("a read asked for while a change is on its way does not undo the change", async () => {
  const state = { mode: "default", reads: 0 }
  const changing = Promise.withResolvers<void>()
  const change = Promise.withResolvers<void>()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/location/trust")
        return Response.json({ directory: "/tmp/none", trusted: true, persistent: true, withheld: [] })
      if (url.pathname === "/api/session/ses_old") return Response.json({ data: { id: "ses_old", title: "Earlier" } })
      if (url.pathname === "/api/session/ses_old/message") return Response.json({ data: [], cursor: {} })
      if (url.pathname !== "/api/session/ses_old/permission-mode") return new Response("not found", { status: 404 })
      const answer = () =>
        Response.json({ data: { mode: state.mode, allow_bypass: false, available: ["default", "accept-edits"] } })
      if (request.method === "GET") {
        state.reads++
        const seen = answer()
        if (state.mode === "default" && state.reads > 1) await change.promise.then(() => Bun.sleep(50))
        return seen
      }
      changing.resolve()
      await change.promise
      state.mode = "accept-edits"
      return answer()
    },
  })
  const views: ModeView[] = []
  const controller = new Controller(
    Orbit.make({ baseUrl: `http://127.0.0.1:${server.port}` }),
    "/tmp/none",
    (update) => {
      if (update.type === "mode") views.push(update.view)
    },
    () => Promise.resolve("later"),
  )
  opened.push(controller)
  try {
    await controller.open("ses_old")
    const setting = controller.setMode("accept-edits")
    await changing.promise
    controller.handle({
      id: "evt_mode",
      created: 0,
      type: "session.permission.mode.selected",
      data: { sessionID: "ses_old", mode: "default", source: "api" },
    } as unknown as OrbitEvent)
    await Bun.sleep(50)
    change.resolve()
    await setting
    // The change's answer and the read after it both say accept-edits; a stale read would draw default after them.
    const accepted = () => views.filter((view) => typeof view === "object" && view.mode === "accept-edits").length
    const deadline = Date.now() + 5000
    while ((state.reads < 2 || accepted() < 2) && Date.now() < deadline) await Bun.sleep(20)
    expect(state.reads).toBe(2)
    expect(views.at(-1)).toMatchObject({ mode: "accept-edits" })
  } finally {
    await server.stop(true)
  }
})

// Class 8, a choice against the create on its way (forced): the create leaves with the mode chosen before it, and the
// stub server holds it until the person has chosen again. A different mode is set once the session exists, and the view
// ends on it; the same mode sends no set. A create refused for its mode drops only the choice it carried, so one made
// while it was on its way stays the menu's. Mutations: drop the set after the create, and the first row ends on the
// create's mode with no set; clear the choice on every refusal, and the third row's menu falls back to Ask first; let
// `refresh` draw the chat's own menu over a session's, and the accepted rows draw once more.
test.each([
  ["a different mode", undefined, "plan", true, [{ mode: "plan" }], "plan"],
  ["the same mode", "accept-edits", "accept-edits", true, [], "accept-edits"],
  ["a different mode, the create refused", "accept-edits", "plan", false, [], "plan"],
  ["the same mode, the create refused", "accept-edits", "accept-edits", false, [], "default"],
] as const)(
  "a mode chosen while the create is on its way: %s",
  async (_name, before, during, accepted, sets, shown) => {
    const leaving = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const state = { mode: "default" }
    const created: unknown[] = []
    const posted: unknown[] = []
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      async fetch(request) {
        const url = new URL(request.url)
        if (url.pathname === "/api/location/trust")
          return Response.json({ directory: "/tmp/none", trusted: true, persistent: true, withheld: [] })
        if (url.pathname === "/api/session" && request.method === "POST") {
          const body = await request.json()
          created.push(body)
          leaving.resolve()
          await release.promise
          if (!accepted)
            return Response.json(
              {
                _tag: "PermissionModeForbiddenError",
                mode: body.permission_mode,
                reason: "policy",
                message: "The mode is turned off",
              },
              { status: 403 },
            )
          state.mode = body.permission_mode ?? "default"
          return Response.json({ data: { id: "ses_new", title: "" } })
        }
        if (url.pathname === "/api/session/ses_new/permission-mode") {
          if (request.method === "POST") {
            const body = await request.json()
            posted.push(body)
            state.mode = body.mode
          }
          return Response.json({
            data: { mode: state.mode, allow_bypass: false, available: ["default", "accept-edits", "plan", "dont-ask"] },
          })
        }
        if (url.pathname === "/api/session/ses_new/prompt") return Response.json(admitted)
        if (url.pathname === "/api/config/effective") return startsIn("default")
        return new Response("not found", { status: 404 })
      },
    })
    const views: ModeView[] = []
    const notes: string[] = []
    const controller = new Controller(
      Orbit.make({ baseUrl: `http://127.0.0.1:${server.port}` }),
      "/tmp/none",
      (update) => {
        if (update.type === "mode") views.push(update.view)
        if (update.type === "item" && update.item.type === "note") notes.push(update.item.text)
      },
      () => Promise.resolve("later"),
    )
    opened.push(controller)
    try {
      // A refused create falls back to the mode the chat starts in, so that read must have answered first: until it has,
      // the button rightly claims no mode and shows `reading`.
      const deadline = Date.now() + 5000
      while (typeof views.at(-1) !== "object" && Date.now() < deadline) await Bun.sleep(20)
      expect(views.at(-1)).toMatchObject({ mode: "default" })
      if (before) await controller.setMode(before)
      const sending = controller.send("Say hello while the create is on its way")
      await leaving.promise
      await controller.setMode(during)
      release.resolve()
      await sending
      expect(created).toEqual([expect.objectContaining(before ? { permission_mode: before } : {})])
      if (!before) expect(created[0]).not.toHaveProperty("permission_mode")
      expect(posted).toEqual([...sets])
      expect(views.at(-1)).toMatchObject({ mode: shown })
      expect(notes).toHaveLength(accepted ? 0 : 1)
      // Once the session exists its menu is the server's, which a change of the person's setting does not redraw.
      const drawn = views.length
      controller.refresh()
      expect(views).toHaveLength(accepted ? drawn : drawn + 1)
    } finally {
      release.resolve()
      await server.stop(true)
    }
  },
)

// Class 8, the bypass door: a create that names bypass starts the session in it even without `allow_bypass`, so a bypass
// chosen before the first session goes with the create only while the person's own setting allows it, whenever the
// setting changed. Each row flips the setting between steps (`on`, `off`), chooses (`bypass`), or draws the menu again as
// the extension does when the setting changes (`refresh`); the menu is as the last step drew it, and then a prompt makes
// the create. The first row is the control.
// Mutations: let `setMode` keep bypass with the setting off (row 4 sends it), drop the create's check (row 2 sends it),
// keep the choice in `refresh` (row 3's menu shows bypass again once the setting is back on), draw the choice whatever the
// setting (row 2's menu shows bypass after the refused create).
test.each([
  ["the setting stays on", ["on", "bypass"], ["bypass", true], "bypass", true],
  ["the setting turned off, not yet drawn", ["on", "bypass", "off"], [undefined, undefined], "bypass", true],
  [
    "the setting turned off and on, each drawn",
    ["on", "bypass", "off", "refresh", "on", "refresh"],
    [undefined, true],
    "default",
    true,
  ],
  [
    "bypass from a menu drawn before the setting went off",
    ["off", "bypass", "on"],
    [undefined, true],
    "default",
    false,
  ],
] as const)("a bypass chosen before the first session: %s", async (_name, steps, create, shown, offered) => {
  const created: Array<Record<string, unknown>> = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/location/trust")
        return Response.json({ directory: "/tmp/none", trusted: true, persistent: true, withheld: [] })
      // Each create is refused, so the chat stays before its first session and draws its own menu.
      if (url.pathname === "/api/session" && request.method === "POST") {
        created.push(await request.json())
        return Response.json(
          { _tag: "PermissionModeUnavailableError", mode: "auto", reason: "test", message: "Not this time" },
          { status: 400 },
        )
      }
      if (url.pathname === "/api/config/effective") return startsIn("default")
      return new Response("not found", { status: 404 })
    },
  })
  const setting = { allow: false }
  const views: ModeView[] = []
  const controller = new Controller(
    Orbit.make({ baseUrl: `http://127.0.0.1:${server.port}` }),
    "/tmp/none",
    (update) => {
      if (update.type === "mode") views.push(update.view)
    },
    () => Promise.resolve("later"),
    undefined,
    { allowBypass: () => setting.allow },
  )
  opened.push(controller)
  try {
    // The steps begin once the server has said which mode the chat starts in.
    const deadline = Date.now() + 5000
    while (typeof views.at(-1) !== "object" && Date.now() < deadline) await Bun.sleep(5)
    for (const step of steps) {
      if (step === "on" || step === "off") setting.allow = step === "on"
      if (step === "bypass") await controller.setMode("bypass")
      if (step === "refresh") controller.refresh()
    }
    const view = views.at(-1)
    if (typeof view !== "object") throw new Error("Expected the chat's own menu")
    expect(view.mode).toBe(shown)
    expect(view.available.includes("bypass")).toBe(offered)
    await controller.send("Say hello in the mode chosen")
    expect(created).toHaveLength(1)
    expect([created[0]?.permission_mode, created[0]?.allow_bypass]).toEqual([...create])
    // The refused create draws the menu again: Ask first, and bypass only while the setting is on.
    expect(views.at(-1)).toMatchObject({ mode: "default", allowBypass: setting.allow })
  } finally {
    await server.stop(true)
  }
})

// Classes 7 and 9: the state's notice is checked where it enters. A string is one muted note after the create, written
// out by `plain` (the notice carries an ESC and a U+202E); a notice that is no string, or none, is no note, and the mode
// is shown all the same. Mutations: take any notice, and the second row notes `42`; drop `plain`, and the first row's
// note carries the raw characters.
test.each([
  ["a notice", "Auto is off\u001b[31m‮, so the session started in default.", ["Auto is off"]],
  ["a notice that is no string", 42, []],
  ["no notice", undefined, []],
] as const)("a created session's state with %s", async (_name, notice, starts) => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/location/trust")
        return Response.json({ directory: "/tmp/none", trusted: true, persistent: true, withheld: [] })
      if (url.pathname === "/api/session" && request.method === "POST")
        return Response.json({ data: { id: "ses_new", title: "" } })
      if (url.pathname === "/api/session/ses_new/permission-mode")
        return Response.json({ data: { mode: "default", allow_bypass: false, available: ["default", "plan"], notice } })
      if (url.pathname === "/api/session/ses_new/prompt") return Response.json(admitted)
      return new Response("not found", { status: 404 })
    },
  })
  const views: ModeView[] = []
  const notes: Array<{ text: string; tone: string }> = []
  const controller = new Controller(
    Orbit.make({ baseUrl: `http://127.0.0.1:${server.port}` }),
    "/tmp/none",
    (update) => {
      if (update.type === "mode") views.push(update.view)
      if (update.type === "item" && update.item.type === "note")
        notes.push({ text: update.item.text, tone: update.item.tone })
    },
    () => Promise.resolve("later"),
  )
  opened.push(controller)
  try {
    await controller.send("Say hello to the new session")
    expect(views.at(-1)).toMatchObject({ mode: "default", available: ["default", "plan"] })
    expect(notes.map((note) => note.tone)).toEqual(starts.map(() => "muted"))
    expect(notes.map((note) => note.text.slice(0, 11))).toEqual([...starts])
    if (typeof notice === "string") expect(notes[0]?.text).toBe(plain(notice))
    expect(notes.some((note) => /[\u001b‮]/.test(note.text))).toBe(false)
  } finally {
    await server.stop(true)
  }
})

// Class 8, opening a session (forced): the button makes no claim until the server names the opened session's mode. It
// shows `reading`, never the chat's own Ask first, while the read is on its way, and the server's state once it answers.
// It shows `failed` when the read fails, the history fails, a later read fails, or the folder's trust never answers.
// The button's retry reads the mode again, and opens again a session whose history did not load. The stub server
// answers each read and each history from its row's list in turn. It holds a read marked `held` until the test releases
// it, after the history has answered. Opening ends only once the read has answered. Matrix rows 8.1-8.3 and 8.6-8.8 of
// the PR. Mutations:
// - draw nothing as opening begins, and every row loses its first `reading`;
// - let opening end without the read, and the held row has ended before the read answers;
// - drop the error drawn when the history fails, and the history row ends on the state;
// - show a later read's state over a history that failed, and the history-then-event row ends on the state;
// - make the retry only read the mode, and the history row's retry loads no history;
// - show `unsupported` when trust never answers, and the last row draws it.
const planned: ModeView = { mode: "plan", available: ["default", "accept-edits", "plan"], allowBypass: false }
test.each([
  ["the read is held, then answers", ["held"], ["ok"], "ok", undefined, ["reading", planned], "opened"],
  [
    "the read fails, then the retry answers",
    ["fail", "ok"],
    ["ok"],
    "ok",
    "retry",
    ["reading", "failed", "reading", planned],
    "opened",
  ],
  [
    "the history fails, then the retry loads it",
    ["ok", "ok"],
    ["fail", "ok"],
    "ok",
    "retry",
    ["reading", planned, "failed", "reading", planned],
    "failed",
  ],
  ["a later read fails", ["ok", "fail"], ["ok"], "ok", "event", ["reading", planned, "failed"], "opened"],
  // A read that answers after the history failed keeps the error, whose retry is the one that loads the history.
  [
    "the history fails, then a mode event",
    ["ok", "ok"],
    ["fail"],
    "ok",
    "event",
    ["reading", planned, "failed", "failed"],
    "failed",
  ],
  [
    "the folder's trust never answers",
    [],
    ["ok"],
    "fail",
    "retry",
    ["reading", "failed", "reading", "failed"],
    "opened",
  ],
] as const)("opening a session: %s", async (_name, reads, histories, trust, after, expected, outcome) => {
  const answers = { reads: [...reads], histories: [...histories] }
  const count = { reads: 0, histories: 0 }
  const reading = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const loaded = Promise.withResolvers<void>()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/location/trust") {
        if (trust === "fail") return Response.json({ message: "The trust could not be read" }, { status: 500 })
        return Response.json({ directory: "/tmp/none", trusted: true, persistent: true, withheld: [] })
      }
      if (url.pathname === "/api/session/ses_old") return Response.json({ data: { id: "ses_old", title: "Earlier" } })
      if (url.pathname === "/api/session/ses_old/message") {
        count.histories++
        loaded.resolve()
        if (answers.histories.shift() === "fail")
          return Response.json({ message: "The history could not be read" }, { status: 500 })
        return Response.json({ data: [], cursor: {} })
      }
      if (url.pathname === "/api/session/ses_old/permission-mode") {
        count.reads++
        const answer = answers.reads.shift()
        if (answer === "held") {
          reading.resolve()
          await release.promise
        }
        if (answer === "fail") return Response.json({ message: "The mode could not be read" }, { status: 500 })
        return Response.json({
          data: { mode: "plan", allow_bypass: false, available: ["default", "accept-edits", "plan"] },
        })
      }
      return new Response("not found", { status: 404 })
    },
  })
  const views: ModeView[] = []
  const controller = new Controller(
    Orbit.make({ baseUrl: `http://127.0.0.1:${server.port}` }),
    "/tmp/none",
    (update) => {
      if (update.type === "mode") views.push(update.view)
    },
    () => Promise.resolve("later"),
  )
  opened.push(controller)
  try {
    // The extension's history picker starts over before it opens, which draws the chat's own Ask first.
    controller.reset()
    const start = views.length
    const state = { ended: false }
    const opening = controller
      .open("ses_old")
      .then(
        () => "opened",
        () => "failed",
      )
      .finally(() => (state.ended = true))
    if (reads[0] === "held") {
      await Promise.all([reading.promise, loaded.promise])
      await Bun.sleep(100)
      expect(state.ended).toBe(false)
      expect(views.slice(start)).toEqual(["reading"])
      release.resolve()
    }
    expect(await opening).toBe(outcome)
    if (after === "retry") await controller.retryMode()
    if (after === "event")
      controller.handle({
        id: "evt_mode",
        created: 0,
        type: "session.permission.mode.selected",
        data: { sessionID: "ses_old", mode: "plan", source: "api" },
      } as unknown as OrbitEvent)
    const deadline = Date.now() + 5000
    while (views.length - start < expected.length && Date.now() < deadline) await Bun.sleep(20)
    expect(views.slice(start)).toEqual([...expected])
    expect(count).toEqual({ reads: reads.length, histories: histories.length })
  } finally {
    release.resolve()
    await server.stop(true)
  }
})

// Class 7, a server older than the permission modes, whose mode routes answer 404. Plan maps to the plan agent, as the
// Build/Plan toggle did, and Ask first maps to build. That holds when the mode is chosen before the first session (the
// create names the agent), while the create is on its way, or with a session (the agent is switched). Any other mode is
// one note saying the server does not support permission modes, and nothing is sent as if it applied: no agent
// switch, and a first message waits, with what sending it again runs it in. The view is the session's agent, with Ask
// first and Plan only. It follows an agent switch made elsewhere. A fallback switch that fails is a note, and a
// fallback read that fails is `failed`. Controls: a current server, and one whose first read fails, whose note says the
// mode could not be confirmed rather than that the server is old. Matrix rows 7.1-7.13 and 8.9 of the PR. Mutations:
// - name build whatever the mode on create, and the first row's create names build;
// - switch the agent for every mode, and the accept-edits rows switch;
// - drop the agent switch, and the plan rows during the create and with a session do not switch;
// - send a first message whatever the view, and the accept-edits rows before the session send it;
// - say "older" whatever the cause, and the read-fails row's note says older;
// - show `failed` for a 404, and every older-server row draws it;
// - hold Ask first when it is not confirmed, and the Ask first row on a failed read sends nothing;
// - drop the note of a change that failed when the message is sent, and the last row has no note.
test.each([
  [
    "plan before the session",
    "older",
    "before",
    "build",
    "plan",
    { agent: "plan", permission_mode: "plan" },
    [],
    true,
    "plan",
    undefined,
  ],
  [
    "Ask first before the session",
    "older",
    "before",
    "build",
    "default",
    { agent: "build", permission_mode: "default" },
    [],
    true,
    "default",
    undefined,
  ],
  [
    "accept edits before the session",
    "older",
    "before",
    "build",
    "accept-edits",
    { agent: "build", permission_mode: "accept-edits" },
    [],
    false,
    "default",
    "older",
  ],
  [
    "don't ask before the session",
    "older",
    "before",
    "build",
    "dont-ask",
    { agent: "build", permission_mode: "dont-ask" },
    [],
    false,
    "default",
    "older",
  ],
  [
    "plan while the create is on its way",
    "older",
    "during",
    "build",
    "plan",
    { agent: "build" },
    ["plan"],
    true,
    "plan",
    undefined,
  ],
  [
    "accept edits while the create is on its way",
    "older",
    "during",
    "build",
    "accept-edits",
    { agent: "build" },
    [],
    false,
    "default",
    "older",
  ],
  ["plan with a session", "older", "session", "build", "plan", undefined, ["plan"], undefined, "plan", undefined],
  [
    "Ask first with a session in plan",
    "older",
    "session",
    "plan",
    "default",
    undefined,
    ["build"],
    undefined,
    "default",
    undefined,
  ],
  [
    "accept edits with a session",
    "older",
    "session",
    "build",
    "accept-edits",
    undefined,
    [],
    undefined,
    "default",
    "unchanged",
  ],
  [
    "plan with a session whose agent switch fails",
    "older, switch fails",
    "session",
    "build",
    "plan",
    undefined,
    ["plan"],
    undefined,
    "default",
    "refused",
  ],
  ["an agent switch made elsewhere", "older", "event", "build", undefined, undefined, [], undefined, "plan", undefined],
  [
    "an agent switch elsewhere, whose session cannot be read",
    "older, get fails",
    "event",
    "build",
    undefined,
    undefined,
    [],
    undefined,
    "failed",
    undefined,
  ],
  [
    "plan before the session, on a current server",
    "current",
    "before",
    "build",
    "plan",
    { agent: "plan", permission_mode: "plan" },
    [],
    true,
    "plan",
    undefined,
  ],
  [
    "plan before the session, on a current server whose read fails",
    "current, read fails",
    "before",
    "build",
    "plan",
    { agent: "plan", permission_mode: "plan" },
    [],
    false,
    "failed",
    "unconfirmed",
  ],
  // Ask first is never held: an unconfirmed Ask first sends, and a change to it that fails is its own note.
  [
    "Ask first before the session, on a current server whose read fails",
    "current, read fails",
    "before",
    "build",
    "default",
    { agent: "build", permission_mode: "default" },
    [],
    true,
    "failed",
    undefined,
  ],
  [
    "Ask first while the create is on its way, whose agent switch fails",
    "older, switch fails",
    "during",
    "build",
    "default",
    { agent: "build" },
    ["build"],
    true,
    "default",
    "refused",
  ],
] as const)(
  "an older server and the mode: %s",
  async (_name, kind, when, start, mode, create, switches, sent, shown, note) => {
    const leaving = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const state = { agent: start as string, mode: "default", fail: false }
    const created: Array<Record<string, unknown>> = []
    const switched: string[] = []
    const prompts: string[] = []
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      async fetch(request) {
        const url = new URL(request.url)
        if (url.pathname === "/api/location/trust")
          return Response.json({ directory: "/tmp/none", trusted: true, persistent: true, withheld: [] })
        if (url.pathname === "/api/session" && request.method === "POST") {
          const body = (await request.json()) as { agent: string; permission_mode?: string }
          created.push(body)
          state.agent = body.agent
          state.mode = body.permission_mode ?? "default"
          leaving.resolve()
          if (when === "during") await release.promise
          return Response.json({ data: { id: "ses_new", title: "", agent: state.agent } })
        }
        if (url.pathname === "/api/session/ses_new") {
          if (state.fail) return Response.json({ message: "The session could not be read" }, { status: 500 })
          return Response.json({ data: { id: "ses_new", title: "", agent: state.agent } })
        }
        if (url.pathname === "/api/session/ses_new/message") return Response.json({ data: [], cursor: {} })
        if (url.pathname === "/api/session/ses_new/agent") {
          const body = (await request.json()) as { agent: string }
          switched.push(body.agent)
          if (kind === "older, switch fails")
            return Response.json({ message: "The agent could not be switched" }, { status: 500 })
          state.agent = body.agent
          return new Response(null, { status: 204 })
        }
        if (url.pathname === "/api/session/ses_new/permission-mode" && kind === "current, read fails")
          return Response.json({ message: "The mode could not be read" }, { status: 500 })
        if (url.pathname === "/api/session/ses_new/permission-mode" && kind === "current")
          return Response.json({
            data: { mode: state.mode, allow_bypass: false, available: ["default", "accept-edits", "plan"] },
          })
        if (url.pathname === "/api/session/ses_new/prompt") {
          prompts.push(((await request.json()) as { text: string }).text)
          return Response.json(admitted)
        }
        if (url.pathname === "/api/config/effective")
          return startsIn(kind.startsWith("current") ? "default" : undefined)
        // A route the server does not have: 404 with no body, as a real server answers it.
        return new Response(null, { status: 404 })
      },
    })
    const views: ModeView[] = []
    const notes: string[] = []
    const controller = new Controller(
      Orbit.make({ baseUrl: `http://127.0.0.1:${server.port}` }),
      "/tmp/none",
      (update) => {
        if (update.type === "mode") views.push(update.view)
        if (update.type === "item" && update.item.type === "note") notes.push(update.item.text)
      },
      () => Promise.resolve("later"),
    )
    opened.push(controller)
    const older = (agent: string): ModeView => ({
      mode: agent === "plan" ? "plan" : "default",
      available: ["default", "plan"],
      allowBypass: false,
      older: true,
    })
    try {
      if (when === "before" || when === "during") {
        if (when === "before" && mode) await controller.setMode(mode)
        const sending = controller.send("Edit the file")
        await leaving.promise
        if (when === "during" && mode) await controller.setMode(mode)
        release.resolve()
        await sending
        expect(created).toHaveLength(1)
        expect(created[0]).toMatchObject(create ?? {})
        if (!create || !("permission_mode" in create)) expect(created[0]).not.toHaveProperty("permission_mode")
        expect(prompts).toEqual(sent ? ["Edit the file"] : [])
      }
      if (when === "session" || when === "event") {
        await controller.open("ses_new")
        // Opening reads the session's agent, which stands in for its mode.
        expect(views.at(-1)).toEqual(older(start))
        if (mode) await controller.setMode(mode)
      }
      if (when === "event") {
        const before = views.length
        if (kind === "older, get fails") state.fail = true
        else state.agent = "plan"
        controller.handle({
          id: "evt_agent",
          created: 0,
          type: "session.agent.selected",
          data: { sessionID: "ses_new", agent: "plan" },
        } as unknown as OrbitEvent)
        const deadline = Date.now() + 5000
        while (views.length === before && Date.now() < deadline) await Bun.sleep(20)
      }
      expect(switched).toEqual([...switches])
      const view = views.at(-1)
      if (shown === "failed") expect(view).toBe("failed")
      else if (kind === "current") expect(view).toMatchObject({ mode: shown })
      else expect(view).toEqual(older(shown))
      const expectedNote = {
        older: `The message was not sent: This Orbit service does not support permission modes. Send it again to run it in Ask first: "Edit the file"`,
        unconfirmed: `The message was not sent: The Orbit service did not confirm Plan, the permission mode you chose. Send it again to run it all the same: "Edit the file"`,
        unchanged: "This Orbit service does not support permission modes, so the mode was not changed.",
        refused: expect.stringMatching(/^The permission mode was not changed: /),
      }
      expect(notes).toEqual(note ? [expectedNote[note]] : [])
      if (sent !== false) return
      // The session exists, so the message sent again goes to it, as the note says.
      await controller.send("Edit the file")
      expect(created).toHaveLength(1)
      expect(prompts).toEqual(["Edit the file"])
    } finally {
      release.resolve()
      await server.stop(true)
    }
  },
)

// Class 8, a choice against the create's first read (forced): a mode chosen while the create is on its way is set once
// the session exists, and a mode chosen while the first read of that session is on its way queues behind that set, so the
// person's last choice is the one that stays. The stub server holds the create until the first choice, and the first read
// until the second. Mutation: wait for the first read before the create sets its choice, and the server receives the two
// sets in the other order and ends on the first choice. The setting is on, and a set asks for bypass to be available only
// when it chooses bypass (step 3 of the rule). Mutation: send `allow_bypass` on every set while the setting is on, and the
// plan, accept-edits and Ask first sets carry it.
test.each([
  ["plan, then accept edits", "plan", "accept-edits", ["plan", "accept-edits"]],
  ["bypass, then Ask first", "bypass", "default", ["bypass allow_bypass", "default"]],
] as const)("a choice made while the create's first read is on its way: %s", async (_name, first, second, sets) => {
  const leaving = Promise.withResolvers<void>()
  const releaseCreate = Promise.withResolvers<void>()
  const reading = Promise.withResolvers<void>()
  const releaseRead = Promise.withResolvers<void>()
  const state = { mode: "default", reads: 0 }
  const posted: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/location/trust")
        return Response.json({ directory: "/tmp/none", trusted: true, persistent: true, withheld: [] })
      if (url.pathname === "/api/config/effective") return startsIn("default")
      if (url.pathname === "/api/session" && request.method === "POST") {
        leaving.resolve()
        await releaseCreate.promise
        return Response.json({ data: { id: "ses_new", title: "" } })
      }
      if (url.pathname === "/api/session/ses_new/permission-mode") {
        if (request.method === "POST") {
          const body = (await request.json()) as { mode: string; allow_bypass?: boolean }
          posted.push("allow_bypass" in body ? `${body.mode} allow_bypass` : body.mode)
          state.mode = body.mode
        }
        if (request.method === "GET" && state.reads++ === 0) {
          reading.resolve()
          await releaseRead.promise
        }
        return Response.json({
          data: { mode: state.mode, allow_bypass: true, available: ["default", "accept-edits", "plan", "bypass"] },
        })
      }
      if (url.pathname === "/api/session/ses_new/prompt") return Response.json(admitted)
      return new Response("not found", { status: 404 })
    },
  })
  const views: ModeView[] = []
  const controller = new Controller(
    Orbit.make({ baseUrl: `http://127.0.0.1:${server.port}` }),
    "/tmp/none",
    (update) => {
      if (update.type === "mode") views.push(update.view)
    },
    () => Promise.resolve("later"),
    undefined,
    { allowBypass: () => true },
  )
  opened.push(controller)
  try {
    // The server has said bypass is available here before the person chooses it.
    const deadline = Date.now() + 5000
    while (typeof views.at(-1) !== "object" && Date.now() < deadline) await Bun.sleep(5)
    const sending = controller.send("Say hello while the modes change")
    await leaving.promise
    await controller.setMode(first)
    releaseCreate.resolve()
    await reading.promise
    const later = controller.setMode(second)
    releaseRead.resolve()
    await Promise.all([sending, later])
    expect(posted).toEqual([...sets])
    expect(state.mode).toBe(second)
    expect(views.at(-1)).toMatchObject({ mode: second })
  } finally {
    releaseCreate.resolve()
    releaseRead.resolve()
    await server.stop(true)
  }
})

// Classes 7 and 13, a first message whose mode was chosen while the create was on its way, on a current server whose
// change of that mode does not take: the server refuses it, or does not answer it in time. The message is not sent, and
// its one note says why and what sending it again runs it in: the mode the server reads afterwards. A late answer is not
// said to have left the mode unchanged, since giving up on it does not stop the server. The stub server holds the
// create until the choice is made, then refuses the set with a sentence that has no full stop and carries an ESC and a
// U+202E (class 9), or holds it past the chat's limit. Mutations: drop the `late` sentence of `unsent`, and the late row
// says the server's refusal; drop the full stop `unsent` adds to the server's sentence, and the refused row runs it into
// the next one; drop `plain` from it, and the refused row carries the raw characters. A create that asked for Ask first
// runs its message in Ask first only while Ask first is still the choice: once Plan replaces it, the message waits for
// Plan like any other. Mutation: run the message whenever the create asked for Ask first, and the row that chose Ask first
// before the message sends it.
const refusal = "Plan is not available here\u001b[31m\u202e"
test.each([
  [
    "refused",
    "refused",
    undefined,
    `The message was not sent: The permission mode was not changed: ${plain(refusal)}. Send it again to run it in Ask first: "Edit the file"`,
  ],
  [
    "late",
    "late",
    undefined,
    `The message was not sent: The Orbit service did not answer the change of mode in time. Send it again to run it in Ask first: "Edit the file"`,
  ],
  [
    "refused, after Ask first was chosen before the message",
    "refused",
    "default",
    `The message was not sent: The permission mode was not changed: ${plain(refusal)}. Send it again to run it in Ask first: "Edit the file"`,
  ],
] as const)("a first message whose chosen mode the server did not set: %s", async (_name, answer, before, note) => {
  const leaving = Promise.withResolvers<void>()
  const releaseCreate = Promise.withResolvers<void>()
  const releaseSet = Promise.withResolvers<void>()
  const answered = Promise.withResolvers<void>()
  const wait = { ...limits, read: 10_000, trust: 10_000, grant: 10_000 }
  const posted: string[] = []
  const prompts: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/location/trust")
        return Response.json({ directory: "/tmp/none", trusted: true, persistent: true, withheld: [] })
      if (url.pathname === "/api/session" && request.method === "POST") {
        leaving.resolve()
        await releaseCreate.promise
        return Response.json({ data: { id: "ses_new", title: "" } })
      }
      if (url.pathname === "/api/session/ses_new/permission-mode") {
        if (request.method === "POST") {
          posted.push(((await request.json()) as { mode: string }).mode)
          if (answer === "late") await releaseSet.promise
          if (answer === "refused") return Response.json({ message: refusal }, { status: 409 })
        }
        return Response.json({
          data: { mode: "default", allow_bypass: false, available: ["default", "accept-edits", "plan"] },
        })
      }
      if (url.pathname === "/api/session/ses_new/prompt") {
        prompts.push(((await request.json()) as { text: string }).text)
        return Response.json(admitted)
      }
      return new Response("not found", { status: 404 })
    },
  })
  const views: ModeView[] = []
  const notes: string[] = []
  const controller = new Controller(
    Orbit.make({ baseUrl: `http://127.0.0.1:${server.port}` }),
    "/tmp/none",
    (update) => {
      if (update.type === "mode") views.push(update.view)
      if (update.type === "item" && update.item.type === "note") notes.push(update.item.text)
      if (update.type === "trust") answered.resolve()
    },
    () => Promise.resolve("later"),
    wait,
  )
  opened.push(controller)
  try {
    await answered.promise
    // Only the held set's limit is cut short, once the trust read has answered, so no other request times out.
    if (answer === "late") wait.grant = 200
    if (before) await controller.setMode(before)
    const sending = controller.send("Edit the file")
    await leaving.promise
    await controller.setMode("plan")
    releaseCreate.resolve()
    await sending
    expect(posted).toEqual(["plan"])
    expect(prompts).toEqual([])
    expect(notes).toEqual([note])
    expect(notes.some((text) => /[\u001b\u202e]/.test(text))).toBe(false)
    expect(views.at(-1)).toMatchObject({ mode: "default" })
  } finally {
    releaseCreate.resolve()
    releaseSet.resolve()
    await server.stop(true)
  }
})

// Class 7, a retry that cannot open the session again: the button's retry of a session whose history did not load opens
// it again, and when the history fails again the retry ends with one log line and the button keeps the error; it never
// rejects into the webview's message handler. Mutation: drop the catch of the retry's open, and the retry rejects.
test("the retry of a session whose history fails again ends with a log line", async () => {
  const histories = { count: 0 }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/location/trust")
        return Response.json({ directory: "/tmp/none", trusted: true, persistent: true, withheld: [] })
      if (url.pathname === "/api/session/ses_old") return Response.json({ data: { id: "ses_old", title: "Earlier" } })
      if (url.pathname === "/api/session/ses_old/message") {
        histories.count++
        return Response.json({ message: "The history could not be read" }, { status: 500 })
      }
      if (url.pathname === "/api/session/ses_old/permission-mode")
        return Response.json({ data: { mode: "plan", allow_bypass: false, available: ["default", "plan"] } })
      return new Response("not found", { status: 404 })
    },
  })
  const views: ModeView[] = []
  const logs: string[] = []
  const controller = new Controller(
    Orbit.make({ baseUrl: `http://127.0.0.1:${server.port}` }),
    "/tmp/none",
    (update) => {
      if (update.type === "mode") views.push(update.view)
      if (update.type === "log") logs.push(update.text)
    },
    () => Promise.resolve("later"),
  )
  opened.push(controller)
  try {
    const first = await controller.open("ses_old").then(
      () => "opened",
      () => "failed",
    )
    expect(first).toBe("failed")
    const start = views.length
    await controller.retryMode()
    expect(histories.count).toBe(2)
    expect(views.slice(start)).toEqual([
      "reading",
      { mode: "plan", available: ["default", "plan"], allowBypass: false },
      "failed",
    ])
    expect(logs.filter((text) => text.startsWith("could not open the session: "))).toHaveLength(1)
  } finally {
    await server.stop(true)
  }
})

// Class 8 and class 7, before the first session: the button shows the mode the server says a chat started here starts in,
// and claims none until it has said. Current servers name it; one that does not predates the permission modes, and its
// menu offers Ask first and Plan, as it does for its sessions. An answer that names no known mode, a read that fails and
// one that does not answer in time are each `failed` with one log line, and the button's retry, with no session, reads
// it again. Mutations: draw Ask first whatever the server says, and the first two rows draw it; take a mode the chat does
// not know as no mode, and that row draws the older menu; make the retry do nothing before the first session, and the
// failed rows keep their error.
const ring: PermissionMode[] = ["default", "accept-edits", "plan", "dont-ask"]
test.each([
  [
    "accept-edits",
    () => startsIn("accept-edits"),
    false,
    { mode: "accept-edits", available: ring, allowBypass: false },
  ],
  // A create that names no mode starts in the configured bypass, and the server offers bypass to that session.
  [
    "bypass, with the person's setting off",
    () => startsIn("bypass"),
    false,
    { mode: "bypass", available: ["default", "accept-edits", "plan", "bypass", "dont-ask"], allowBypass: true },
  ],
  [
    "none named, from a server older than the permission modes",
    () => startsIn(),
    false,
    { mode: "default", available: ["default", "plan"], allowBypass: false, older: true },
  ],
  // Such a server offers no bypass, whatever the person's setting.
  [
    "none named, with the person's setting on",
    () => startsIn(),
    true,
    { mode: "default", available: ["default", "plan"], allowBypass: false, older: true },
  ],
  [
    "a mode the chat does not know",
    () => Response.json({ compatibility: true, permissions: { bypass: true, always: true, mode: "sideways" } }),
    false,
    "failed",
  ],
  ["a failed read", () => Response.json({ message: "The config could not be read" }, { status: 500 }), false, "failed"],
  ["no answer in time", "held", false, "failed"],
] as const)(
  "before the first session the button shows the mode a chat starts in: %s",
  async (_name, answer, allow, shown) => {
    const reads = { count: 0 }
    const release = Promise.withResolvers<void>()
    const wait = { ...limits, read: 10_000, trust: 10_000, grant: 10_000 }
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      async fetch(request) {
        const url = new URL(request.url)
        if (url.pathname === "/api/location/trust")
          return Response.json({ directory: "/tmp/none", trusted: true, persistent: true, withheld: [] })
        if (url.pathname === "/api/config/effective") {
          // Every read after the first answers Plan, which the retry shows.
          if (reads.count++ > 0) return startsIn("plan")
          if (answer !== "held") return answer()
          await release.promise
          return startsIn("default")
        }
        return new Response("not found", { status: 404 })
      },
    })
    const views: ModeView[] = []
    const logs: string[] = []
    const controller = new Controller(
      Orbit.make({ baseUrl: `http://127.0.0.1:${server.port}` }),
      "/tmp/none",
      (update) => {
        if (update.type === "mode") views.push(update.view)
        if (update.type === "log") logs.push(update.text)
        // Only the held read's limit is cut short, once the trust read has answered, so no other request times out.
        if (update.type === "trust" && answer === "held") wait.read = 200
      },
      () => Promise.resolve("later"),
      wait,
      { allowBypass: () => allow },
    )
    opened.push(controller)
    try {
      const deadline = Date.now() + 5000
      while (views.at(-1) === "reading" && Date.now() < deadline) await Bun.sleep(20)
      expect(views).toEqual(["reading", shown])
      expect(logs.filter((text) => text.startsWith("could not read the mode the chat starts in: "))).toHaveLength(
        shown === "failed" ? 1 : 0,
      )
      if (shown !== "failed") return
      wait.read = 10_000
      await controller.retryMode()
      expect(reads.count).toBe(2)
      expect(views.slice(2)).toEqual(["reading", { mode: "plan", available: ring, allowBypass: false }])
    } finally {
      release.resolve()
      await server.stop(true)
    }
  },
)

// Class 8, a first message when nothing was chosen: it runs only in the mode the button showed, as the server confirms it
// once the session exists, or in Ask first when the button showed none. Otherwise it waits for the person with one note
// that says so and what sending it again runs it in, and sent again it goes to the session. The stub server answers the
// read of the mode a chat starts in with the row's mode, or fails it, and starts the session in the row's mode, or fails
// its read. Mutations: send a first message whatever its mode when nothing was chosen, as before, and the held rows send
// it; hold Ask first when the button showed none, and the third row sends nothing.
test.each([
  ["the mode the button showed", "accept-edits", "accept-edits", undefined],
  [
    "a mode the button did not show",
    "default",
    "accept-edits",
    "The session did not start in Ask first, the permission mode the button showed. Send it again to run it in Accept edits",
  ],
  ["Ask first, when the button showed none", "fails", "default", undefined],
  [
    "another mode, when the button showed none",
    "fails",
    "bypass",
    "The permission mode the chat starts in could not be read before the message was sent. Send it again to run it in Skip all prompts",
  ],
  [
    "a session whose mode cannot be read",
    "default",
    "fails",
    "The Orbit service did not confirm the permission mode the session started in. Send it again to run it all the same",
  ],
] as const)("a first message when nothing was chosen: %s", async (_name, start, session, note) => {
  const prompts: string[] = []
  const created: unknown[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/location/trust")
        return Response.json({ directory: "/tmp/none", trusted: true, persistent: true, withheld: [] })
      if (url.pathname === "/api/config/effective")
        return start === "fails" ? Response.json({ message: "No config" }, { status: 500 }) : startsIn(start)
      if (url.pathname === "/api/session" && request.method === "POST") {
        created.push(await request.json())
        return Response.json({ data: { id: "ses_new", title: "" } })
      }
      if (url.pathname === "/api/session/ses_new/permission-mode") {
        if (session === "fails") return Response.json({ message: "The mode could not be read" }, { status: 500 })
        return Response.json({
          data: { mode: session, allow_bypass: session === "bypass", available: ["default", "accept-edits", session] },
        })
      }
      if (url.pathname === "/api/session/ses_new/prompt") {
        prompts.push(((await request.json()) as { text: string }).text)
        return Response.json(admitted)
      }
      return new Response("not found", { status: 404 })
    },
  })
  const views: ModeView[] = []
  const notes: string[] = []
  const controller = new Controller(
    Orbit.make({ baseUrl: `http://127.0.0.1:${server.port}` }),
    "/tmp/none",
    (update) => {
      if (update.type === "mode") views.push(update.view)
      if (update.type === "item" && update.item.type === "note") notes.push(update.item.text)
    },
    () => Promise.resolve("later"),
  )
  opened.push(controller)
  try {
    const deadline = Date.now() + 5000
    while (views.at(-1) === "reading" && Date.now() < deadline) await Bun.sleep(20)
    expect(views.at(-1)).toEqual(start === "fails" ? "failed" : expect.objectContaining({ mode: start }))
    await controller.send("Edit the file")
    expect(created).toHaveLength(1)
    expect(created[0]).not.toHaveProperty("permission_mode")
    expect(notes).toEqual(note ? [`The message was not sent: ${note}: "Edit the file"`] : [])
    expect(prompts).toEqual(note ? [] : ["Edit the file"])
    if (!note) return
    await controller.send("Edit the file")
    expect(created).toHaveLength(1)
    expect(prompts).toEqual(["Edit the file"])
  } finally {
    await server.stop(true)
  }
})

// Class 8, a read of the mode a chat starts in that answers once a session is open says nothing about that session: the
// stub server holds the read until the person has opened a session from history, and the button goes from reading
// straight to the session's mode. Mutation: draw the chat's own menu whether or not a session is open, and Ask first is
// drawn between them.
test("a starting mode that answers after a session opened is not shown", async () => {
  const asked = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/location/trust")
        return Response.json({ directory: "/tmp/none", trusted: true, persistent: true, withheld: [] })
      if (url.pathname === "/api/config/effective") {
        asked.resolve()
        await release.promise
        return startsIn("default")
      }
      if (url.pathname === "/api/session/ses_old") return Response.json({ data: { id: "ses_old", title: "Earlier" } })
      if (url.pathname === "/api/session/ses_old/message") return Response.json({ data: [], cursor: {} })
      if (url.pathname === "/api/session/ses_old/permission-mode")
        return Response.json({ data: { mode: "plan", allow_bypass: false, available: ["default", "plan"] } })
      return new Response("not found", { status: 404 })
    },
  })
  const views: ModeView[] = []
  const controller = new Controller(
    Orbit.make({ baseUrl: `http://127.0.0.1:${server.port}` }),
    "/tmp/none",
    (update) => {
      if (update.type === "mode") views.push(update.view)
    },
    () => Promise.resolve("later"),
  )
  opened.push(controller)
  try {
    await asked.promise
    const opening = controller.open("ses_old")
    release.resolve()
    await opening
    expect(views).toEqual(["reading", "reading", { mode: "plan", available: ["default", "plan"], allowBypass: false }])
  } finally {
    release.resolve()
    await server.stop(true)
  }
})

// Class 8, the bypass door before the first session (coordinator decision of 10 Dec, after review round 5): the menu
// offers exactly what the server says is available here. `permissions.bypass` of `config.effective` decides whether bypass
// can be offered at all; the person's `orbit.allowDangerouslySkipPermissions` only hides it, and the create asks for bypass
// to be available (`allow_bypass`) only when both say yes. A chat that starts in bypass offers it whatever the setting,
// since the server starts the session in it. Anything but a true `bypass` is no bypass. Each row answers the reads of the
// mode a chat starts in in turn (`fail` is a 500, `held` holds the read until the create has gone), flips nothing, takes
// its steps (`bypass` and `accept-edits` choose from the menu, `read` reads the starting mode again), and checks the menu
// the steps leave and what the first message's create asks for. The third row is the control.
// Mutations: offer bypass from the setting alone (the first row, both malformed answers and the rows where the server
// takes bypass back offer it), send `allow_bypass` from the setting alone (every row with the setting on and no bypass
// from the server sends it), take a bypass the menu does not offer as the choice (the second row loses Accept edits),
// leave a bypass choice the server took back (the server offering it again shows it chosen), drop the start's own bypass
// (the bypass-start rows offer none), report `allowBypass` from the offer alone (Accept edits chosen after a bypass start
// claims it), read a bypass that is no boolean as bypass (both malformed rows offer it), let `pending` drop a bypass
// choice whenever the setting is off (the row that chooses Skip all prompts back after a bypass start names none).
const said = (bypass: unknown, mode?: PermissionMode) =>
  Response.json({ compatibility: true, permissions: { bypass, always: true, ...(mode && { mode }) } })
const offered: PermissionMode[] = ["default", "accept-edits", "plan", "bypass", "dont-ask"]
test.each([
  [
    "the server says no, the setting says yes",
    [() => said(false, "default")],
    true,
    ["bypass"],
    { mode: "default", available: ring, allowBypass: false },
    [undefined, undefined],
  ],
  // Bypass from a menu drawn before the server's answer leaves the last choice standing.
  [
    "the server says no, the setting says yes, a choice before",
    [() => said(false, "default")],
    true,
    ["accept-edits", "bypass"],
    { mode: "accept-edits", available: ring, allowBypass: false, chosen: true },
    ["accept-edits", undefined],
  ],
  [
    "the server says yes, the setting says no",
    [() => said(true, "default")],
    false,
    ["bypass"],
    { mode: "default", available: ring, allowBypass: false },
    [undefined, undefined],
  ],
  [
    "both say yes",
    [() => said(true, "default")],
    true,
    ["bypass"],
    { mode: "bypass", available: offered, allowBypass: true, chosen: true },
    ["bypass", true],
  ],
  [
    "the chat starts in bypass, the setting off",
    [() => said(true, "bypass")],
    false,
    [],
    { mode: "bypass", available: offered, allowBypass: true },
    [undefined, undefined],
  ],
  // The person may go back to the mode the chat starts in, and the session the choice starts is offered no bypass.
  [
    "the chat starts in bypass, the setting off, Accept edits chosen",
    [() => said(true, "bypass")],
    false,
    ["accept-edits"],
    { mode: "accept-edits", available: offered, allowBypass: false, chosen: true },
    ["accept-edits", undefined],
  ],
  // Without the setting the chat names bypass only when it starts in it: choosing it back is the configured start, and
  // the create names it with no `allow_bypass`, as the server starts that session in bypass either way.
  [
    "the chat starts in bypass, the setting off, Accept edits then Skip all prompts chosen",
    [() => said(true, "bypass")],
    false,
    ["accept-edits", "bypass"],
    { mode: "bypass", available: offered, allowBypass: true, chosen: true },
    ["bypass", undefined],
  ],
  [
    "a bypass that is no boolean",
    [() => said("yes", "default")],
    true,
    ["bypass"],
    { mode: "default", available: ring, allowBypass: false },
    [undefined, undefined],
  ],
  [
    "no bypass in the answer",
    [() => Response.json({ compatibility: true, permissions: { always: true, mode: "default" } })],
    true,
    ["bypass"],
    { mode: "default", available: ring, allowBypass: false },
    [undefined, undefined],
  ],
  [
    "a failed read",
    [() => Response.json({ message: "The config could not be read" }, { status: 500 })],
    true,
    ["bypass"],
    "failed",
    [undefined, undefined],
  ],
  [
    "a server older than the permission modes",
    [() => said(true)],
    true,
    ["bypass"],
    { mode: "default", available: ["default", "plan"], allowBypass: false, older: true },
    [undefined, undefined],
  ],
  [
    "the server takes bypass back",
    [() => said(true, "default"), () => said(false, "default")],
    true,
    ["bypass", "read"],
    { mode: "default", available: ring, allowBypass: false },
    [undefined, undefined],
  ],
  [
    "the server takes bypass back and offers it again",
    [() => said(true, "default"), () => said(false, "default"), () => said(true, "default")],
    true,
    ["bypass", "read", "read"],
    { mode: "default", available: offered, allowBypass: true },
    [undefined, true],
  ],
  ["a message sent while the read is on its way", ["held"], true, [], "reading", [undefined, undefined]],
] as const)("the bypass door before the first session: %s", async (_name, answers, allow, steps, menu, create) => {
  const created: Array<Record<string, unknown>> = []
  const sent = Promise.withResolvers<void>()
  const queue = [...answers]
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/location/trust")
        return Response.json({ directory: "/tmp/none", trusted: true, persistent: true, withheld: [] })
      if (url.pathname === "/api/config/effective") {
        const answer = queue.length > 1 ? queue.shift() : queue[0]
        if (answer !== "held") return answer?.() ?? new Response("not found", { status: 404 })
        await sent.promise
        return said(true, "default")
      }
      if (url.pathname === "/api/session" && request.method === "POST") {
        created.push(await request.json())
        sent.resolve()
        return Response.json({ data: { id: "ses_new", title: "" } })
      }
      if (url.pathname === "/api/session/ses_new/permission-mode")
        return Response.json({ data: { mode: "default", allow_bypass: false, available: ring } })
      if (url.pathname === "/api/session/ses_new/prompt") return Response.json(admitted)
      return new Response("not found", { status: 404 })
    },
  })
  const views: ModeView[] = []
  const controller = new Controller(
    Orbit.make({ baseUrl: `http://127.0.0.1:${server.port}` }),
    "/tmp/none",
    (update) => {
      if (update.type === "mode") views.push(update.view)
    },
    () => Promise.resolve("later"),
    undefined,
    { allowBypass: () => allow },
  )
  opened.push(controller)
  try {
    const deadline = Date.now() + 5000
    while (menu !== "reading" && views.at(-1) === "reading" && Date.now() < deadline) await Bun.sleep(5)
    for (const step of steps) {
      if (step === "read") await controller.retryMode()
      if (step !== "read") await controller.setMode(step)
    }
    expect(views.at(-1)).toEqual(menu)
    await controller.send("Say hello")
    expect(created).toHaveLength(1)
    expect([created[0]?.permission_mode, created[0]?.allow_bypass]).toEqual([...create])
  } finally {
    sent.resolve()
    await server.stop(true)
  }
})

// Class 8, starting over (coordinator decision of 10 Dec, after review round 5): the button shows the reading state until
// the read of the mode the new chat starts in answers, and never the last start, and an answer to a read made before
// starting over is never shown. The first read answers Ask first. In the first row the person starts over at once; in
// the second, a read made again before starting over (`retryMode`) is still on its way, and it answers Plan after the
// person started over. The read starting over makes answers Accept edits. Mutations: keep the last start on `reset`
// (the first row draws Ask first after starting over); show every answer (the second row draws Plan).
test.each([
  ["after an answered read", false],
  ["while an older read is on its way", true],
] as const)("starting over shows the reading state until the new read answers: %s", async (_name, older) => {
  const holding = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const reads = { count: 0 }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/location/trust")
        return Response.json({ directory: "/tmp/none", trusted: true, persistent: true, withheld: [] })
      if (url.pathname !== "/api/config/effective") return new Response("not found", { status: 404 })
      reads.count++
      if (reads.count === 1) return startsIn("default")
      if (older && reads.count === 2) {
        holding.resolve()
        await release.promise
        return startsIn("plan")
      }
      holding.resolve()
      await release.promise
      return startsIn("accept-edits")
    },
  })
  const views: ModeView[] = []
  const controller = new Controller(
    Orbit.make({ baseUrl: `http://127.0.0.1:${server.port}` }),
    "/tmp/none",
    (update) => {
      if (update.type === "mode") views.push(update.view)
    },
    () => Promise.resolve("later"),
  )
  opened.push(controller)
  const modeOf = (view: ModeView | undefined) => (typeof view === "object" ? view.mode : view)
  try {
    const deadline = Date.now() + 5000
    while (views.at(-1) === "reading" && Date.now() < deadline) await Bun.sleep(5)
    expect(modeOf(views.at(-1))).toBe("default")
    const retried = older ? controller.retryMode() : undefined
    if (older) await holding.promise
    const from = views.length
    controller.reset()
    expect(views.slice(from)).toEqual(["reading"])
    if (!older) await holding.promise
    release.resolve()
    await retried
    while (modeOf(views.at(-1)) !== "accept-edits" && Date.now() < deadline) await Bun.sleep(5)
    expect(views.slice(from).map(modeOf)).toEqual(["reading", "accept-edits"])
  } finally {
    release.resolve()
    await server.stop(true)
  }
})

// clients-ux-21 part 4 (FU-M2-025): the runner continues a stream that was cut off after some text with a notice that has
// no metadata, and the next reply carries that text on. The chat draws the two as one reply, across its deltas and its
// end, and again when the continued reply is cut off in turn. Mutation: draw each attempt in its own item, and the reply
// is in three.
test("a continued stream is drawn as one reply", () => {
  const { send, texts } = chat()
  send("session.step.started")
  send("session.text.delta", { assistantMessageID: "msg_1", ordinal: 0, delta: "Hel" })
  send("session.text.delta", { assistantMessageID: "msg_1", ordinal: 0, delta: "lo " })
  send("session.step.failed", { assistantMessageID: "msg_1", ...failure })
  send("session.synthetic", { text: "Continue." })
  send("session.step.started")
  send("session.text.delta", { assistantMessageID: "msg_2", ordinal: 0, delta: "wor" })
  expect(texts()).toEqual(["Hello wor"])
  send("session.text.ended", { assistantMessageID: "msg_2", ordinal: 0, text: "world." })
  send("session.step.failed", { assistantMessageID: "msg_2", ...failure })
  send("session.synthetic", { text: "Continue." })
  send("session.step.started")
  send("session.text.ended", { assistantMessageID: "msg_3", ordinal: 0, text: " Bye." })
  // Only the first text carries the cut text on; the reply's next text is its own.
  send("session.text.ended", { assistantMessageID: "msg_3", ordinal: 1, text: "A second part." })
  send("session.execution.succeeded")
  expect(texts()).toEqual(["Hello world. Bye.", "A second part."])
})

// clients-ux-21 parts 2 and 4 together (class 9): the reply that continues a cut-off stream is drawn on in the item of the
// text it continues, written out as that text is, while it streams, when its text ends and when the session is opened. A
// return held at the end of the cut part is that part's, as one that ends what came so far is, so the continuation does
// not draw it. Mutations: drop `body` from the ended text of a continuation, or from the first text of a continuing reply
// in `open`, and the raw characters are drawn; hold the return by the drawn item instead of the streamed part, and the
// continuation opens with a written-out return.
test("a continued reply is written out as the text it continues, live and on open", async () => {
  const { send, texts } = chat()
  send("session.step.started")
  send("session.text.delta", { assistantMessageID: "msg_1", ordinal: 0, delta: "Hel‮" })
  send("session.text.delta", { assistantMessageID: "msg_1", ordinal: 0, delta: "\r" })
  send("session.step.failed", { assistantMessageID: "msg_1", ...failure })
  send("session.synthetic", { text: "Continue." })
  send("session.step.started")
  send("session.text.delta", { assistantMessageID: "msg_2", ordinal: 0, delta: "lo\x9b" })
  expect(texts()).toEqual(["Hel\\u{202e}lo\\x9b"])
  send("session.text.ended", { assistantMessageID: "msg_2", ordinal: 0, text: "lo\x9b world" })
  expect(texts()).toEqual(["Hel\\u{202e}lo\\x9b world"])

  const history = [
    { type: "assistant", id: "msg_1", content: [{ type: "text", text: "Hel‮" }], finish: "error", ...failure },
    { type: "synthetic", id: "msg_s", text: "Continue." },
    { type: "assistant", id: "msg_2", content: [{ type: "text", text: "lo\x9b world" }], finish: "stop" },
  ]
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/session/ses_old") return Response.json({ data: { id: "ses_old", title: "Earlier" } })
      if (url.pathname === "/api/session/ses_old/message") return Response.json({ data: history, cursor: {} })
      return new Response("not found", { status: 404 })
    },
  })
  try {
    const reopened = chat(`http://127.0.0.1:${server.port}`)
    await reopened.controller.open("ses_old")
    expect(reopened.texts()).toEqual(["Hel\\u{202e}lo\\x9b world"])
  } finally {
    await server.stop(true)
  }
})

// What does not continue the cut text keeps an item of its own. Mutations: drop the check for metadata, for the failed
// step, for its message, or the reset when something else is drawn, and that row joins the two.
test.each<[string, ReadonlyArray<readonly [string, Record<string, unknown>]>]>([
  [
    "a notice with metadata",
    [
      ["session.step.failed", { assistantMessageID: "msg_1", ...failure }],
      ["session.synthetic", { text: "Resume.", metadata: { notice: "output-limit" } }],
    ],
  ],
  ["no failed step", [["session.synthetic", { text: "Continue." }]]],
  [
    "the failure of another message",
    [
      ["session.step.failed", { assistantMessageID: "msg_9", ...failure }],
      ["session.synthetic", { text: "Continue." }],
    ],
  ],
  [
    "a tool drawn after the text",
    [
      ["session.tool.input.started", { id: "call_1", name: "read" }],
      ["session.step.failed", { assistantMessageID: "msg_1", ...failure }],
      ["session.synthetic", { text: "Continue." }],
    ],
  ],
  [
    "a continuation that opens with reasoning",
    [
      ["session.step.failed", { assistantMessageID: "msg_1", ...failure }],
      ["session.synthetic", { text: "Continue." }],
      ["session.reasoning.started", { assistantMessageID: "msg_2", ordinal: 0 }],
      ["session.reasoning.delta", { assistantMessageID: "msg_2", ordinal: 0, delta: "Thinking" }],
    ],
  ],
])("a reply after %s is drawn on its own", (_name, between) => {
  const { send, texts } = chat()
  send("session.text.delta", { assistantMessageID: "msg_1", ordinal: 0, delta: "Hello " })
  for (const [type, data] of between) send(type, data)
  send("session.text.delta", { assistantMessageID: "msg_2", ordinal: 0, delta: "world." })
  expect(texts()).toEqual(["Hello ", "world."])
})

// clients-ux-21 part 4 (FU-M2-024): an output-escalation notice names the attempt it replaces, and what was drawn of that
// attempt, its text and its reasoning, is taken away; other messages stay. Only that notice replaces anything, as the
// model's history and the terminal UI read it: the synthetic route and plugins take any metadata, so a `replaces` beside
// another notice, or beside none, hides nothing. Mutations: forget only the text, and the reasoning stays; take
// `replaces` from any metadata, and the control rows lose the reply.
test.each([
  ["an output-escalation notice", { notice: "output-escalation", replaces: "msg_1" }, ["text:msg_0:0", "text:msg_2:0"]],
  [
    "a notice of another kind",
    { notice: "fallback", replaces: "msg_1" },
    ["text:msg_0:0", "reasoning:msg_1:0", "text:msg_1:0", "text:msg_2:0"],
  ],
  ["no notice", { replaces: "msg_1" }, ["text:msg_0:0", "reasoning:msg_1:0", "text:msg_1:0", "text:msg_2:0"]],
  // A `replaces` that is not a message ID names nothing, even where it would read as one in an item ID. Mutation: drop
  // the check that it is a string, and the list's one ID takes the attempt away.
  [
    "an output-escalation notice whose replaces is a list",
    { notice: "output-escalation", replaces: ["msg_1"] },
    ["text:msg_0:0", "reasoning:msg_1:0", "text:msg_1:0", "text:msg_2:0"],
  ],
])("a synthetic naming an attempt with %s takes away what it names", (_name, metadata, kept) => {
  const { send, items } = chat()
  send("session.text.ended", { assistantMessageID: "msg_0", ordinal: 0, text: "Earlier." })
  send("session.reasoning.delta", { assistantMessageID: "msg_1", ordinal: 0, delta: "Thinking" })
  send("session.text.delta", { assistantMessageID: "msg_1", ordinal: 0, delta: "A draft" })
  send("session.synthetic", { text: "Again.", metadata })
  send("session.text.delta", { assistantMessageID: "msg_2", ordinal: 0, delta: "The whole reply." })
  expect([...items.keys()]).toEqual(kept)
})

// clients-ux-21 part 4 (FU-M2-024), round 2: the attempt a notice replaces may hold tool cards, such as a call whose
// input the output limit cut off, which the runner fails without running. Their item IDs name only the call, so the
// chat writes down which message each card came from, by every event that draws one, and the notice takes them away
// with the attempt; a card of another message stays. Mutations: leave cards out of the removal, write down the message
// only when the input starts or only in the other events, or take away every card that has a message, and a row keeps
// or loses a card.
const cutCall = { type: "unknown", message: "The response hit its output limit before this tool call was complete." }
const agent = { sessionID: "ses_a", description: "Look", agent: "explore", status: "running" }
test.each<[string, ReadonlyArray<readonly [string, Record<string, unknown>]>]>([
  ["its input starting", [["session.tool.input.started", { id: "call_1", name: "write" }]]],
  ["its call", [["session.tool.called", { id: "call_1", input: {}, executed: false }]]],
  ["its progress", [["session.tool.progress", { id: "call_1", metadata: { agents: [agent] } }]]],
  [
    "its success",
    [["session.tool.success", { id: "call_1", content: [{ type: "text", text: "done" }], executed: true }]],
  ],
  ["its failure", [["session.tool.failed", { id: "call_1", error: cutCall, executed: false }]]],
  [
    "its input starting and failure",
    [
      ["session.tool.input.started", { id: "call_1", name: "write" }],
      ["session.tool.failed", { id: "call_1", error: cutCall, executed: false }],
    ],
  ],
])("a replaced attempt's tool card drawn by %s is taken away", (_name, drawn) => {
  const { controller, send, items } = chat()
  send("session.tool.input.started", { assistantMessageID: "msg_0", id: "call_0", name: "read" })
  send("session.text.delta", { assistantMessageID: "msg_1", ordinal: 0, delta: "Let me write it." })
  for (const [type, data] of drawn) send(type, { assistantMessageID: "msg_1", ...data })
  expect([...items.keys()]).toEqual(["tool:call_0", "text:msg_1:0", "tool:call_1"])
  send("session.synthetic", { text: "Again.", metadata: { notice: "output-escalation", replaces: "msg_1" } })
  send("session.text.delta", { assistantMessageID: "msg_2", ordinal: 0, delta: "The whole reply." })
  expect([...items.keys()]).toEqual(["tool:call_0", "text:msg_2:0"])
  // What the chat wrote down of a card goes with it, and all of it when the chat starts over. Mutations: keep the entry
  // of a removed card, or keep the entries when starting over, and the controller still holds them.
  expect([...controller["calls"].keys()]).toEqual(["tool:call_0"])
  controller.reset()
  expect([...controller["calls"].keys()]).toEqual([])
})

// The same attempt, with its text and a tool call cut off at the output limit, drawn live, opened from its history, and
// opened while the run goes on, before the notice arrives: each chat ends with only the reply that replaced it.
// Mutations: leave cards out of the removal, and the live chat keeps the failed card; leave out the message the history
// gives a card, and the chat opened mid-run keeps it.
test("a replaced attempt's cut-off tool call is gone live and on open", async () => {
  const escalation = { notice: "output-escalation", replaces: "msg_1" }
  const live = chat()
  live.send("session.step.started")
  live.send("session.text.delta", { assistantMessageID: "msg_1", ordinal: 0, delta: "Let me write it." })
  live.send("session.tool.input.started", { assistantMessageID: "msg_1", id: "call_1", name: "write" })
  live.send("session.tool.failed", { assistantMessageID: "msg_1", id: "call_1", error: cutCall, executed: false })
  live.send("session.synthetic", { text: "Again.", metadata: escalation })
  live.send("session.step.started")
  live.send("session.text.ended", { assistantMessageID: "msg_2", ordinal: 0, text: "The whole reply." })
  live.send("session.execution.succeeded")
  expect([...live.items.keys()]).toEqual(["text:msg_2:0"])

  const attempt = {
    type: "assistant",
    id: "msg_1",
    content: [
      { type: "text", text: "Let me write it." },
      { type: "tool", id: "call_1", name: "write", state: { status: "error", input: '{"file_path":', error: cutCall } },
    ],
    finish: "length",
  }
  const notice = { type: "synthetic", id: "msg_s1", text: "Again.", metadata: escalation }
  const reply = {
    type: "assistant",
    id: "msg_2",
    content: [{ type: "text", text: "The whole reply." }],
    finish: "stop",
  }
  const histories: Record<string, ReadonlyArray<unknown>> = {
    ses_done: [attempt, notice, reply],
    ses_running: [attempt],
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const parts = new URL(request.url).pathname.split("/")
      const id = parts[3] ?? ""
      if (parts[4] === "message") return Response.json({ data: histories[id], cursor: {} })
      if (parts[2] === "session" && id in histories) return Response.json({ data: { id, title: "Earlier" } })
      return new Response("not found", { status: 404 })
    },
  })
  try {
    const opened = chat(`http://127.0.0.1:${server.port}`)
    await opened.controller.open("ses_done")
    expect([...opened.items.keys()]).toEqual(["text:msg_2:0"])

    const running = chat(`http://127.0.0.1:${server.port}`)
    await running.controller.open("ses_running")
    expect([...running.items.keys()]).toEqual(["text:msg_1:0", "tool:call_1"])
    running.controller["session"] = session
    running.send("session.synthetic", { text: "Again.", metadata: escalation })
    running.send("session.step.started")
    running.send("session.text.ended", { assistantMessageID: "msg_2", ordinal: 0, text: "The whole reply." })
    expect([...running.items.keys()]).toEqual(["text:msg_2:0"])
  } finally {
    await server.stop(true)
  }
})

// clients-ux-21 part 4 (FU-M2-024 with FU-M2-025): a continuation of a cut-off stream is drawn on in the item of the text
// it continues. When that continuation stops at the output cap and the runner escalates, the notice names the
// continuation's message: the draft it drew goes, the item is back to the text it continued, and the escalated reply
// carries that text on, live and when the session is opened, with or without a description on the notice (drawn as a
// note). The continuation's second text has an item of its own, which goes too. Mutations: forget only the items whose
// IDs name the message, and the live chat keeps the draft; keep the continuation's entry of what it drew on, and the
// controller still holds it; leave the carried text unset after the removal, or take the
// replaced attempt away before the notice's note is drawn, and the escalated reply is drawn on its own; leave the
// escalation notice out of what keeps the carried text on open, and the opened session draws it on its own.
test.each([
  ["without a description", undefined, []],
  ["with a description", "Asked again with more room.", ["Asked again with more room."]],
])("an escalation that replaces a continuation, %s, is drawn alike live and on open", async (_, description, notes) => {
  const escalation = { notice: "output-escalation", replaces: "msg_2" }
  const live = chat()
  live.send("session.step.started")
  live.send("session.text.delta", { assistantMessageID: "msg_1", ordinal: 0, delta: "Hello " })
  live.send("session.step.failed", { assistantMessageID: "msg_1", ...failure })
  live.send("session.synthetic", { text: "Continue." })
  live.send("session.step.started")
  live.send("session.text.delta", { assistantMessageID: "msg_2", ordinal: 0, delta: "DRAFT" })
  live.send("session.text.ended", { assistantMessageID: "msg_2", ordinal: 0, text: "DRAFT-AT-CAP" })
  live.send("session.text.ended", { assistantMessageID: "msg_2", ordinal: 1, text: "More draft." })
  expect(live.texts()).toEqual(["Hello DRAFT-AT-CAP", "More draft."])
  live.send("session.synthetic", { text: "Again.", description, metadata: escalation })
  expect(live.texts()).toEqual(["Hello "])
  // Nothing of the replaced continuation is kept to draw on.
  expect([...live.controller["joined"].keys()]).toEqual([])
  live.send("session.step.started")
  live.send("session.text.delta", { assistantMessageID: "msg_3", ordinal: 0, delta: "wor" })
  expect(live.texts()).toEqual(["Hello wor"])
  live.send("session.text.ended", { assistantMessageID: "msg_3", ordinal: 0, text: "world." })
  live.send("session.execution.succeeded")
  expect(live.texts()).toEqual(["Hello world."])
  expect(live.notes().map((note) => note.text)).toEqual(notes)

  const history = [
    { type: "assistant", id: "msg_1", content: [{ type: "text", text: "Hello " }], error: failure.error },
    { type: "synthetic", id: "msg_s1", text: "Continue." },
    {
      type: "assistant",
      id: "msg_2",
      content: [
        { type: "text", text: "DRAFT-AT-CAP" },
        { type: "text", text: "More draft." },
      ],
      finish: "length",
    },
    { type: "synthetic", id: "msg_s2", text: "Again.", description, metadata: escalation },
    { type: "assistant", id: "msg_3", content: [{ type: "text", text: "world." }], finish: "stop" },
  ]
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/session/ses_old") return Response.json({ data: { id: "ses_old", title: "Earlier" } })
      if (url.pathname === "/api/session/ses_old/message") return Response.json({ data: history, cursor: {} })
      return new Response("not found", { status: 404 })
    },
  })
  try {
    const opened = chat(`http://127.0.0.1:${server.port}`)
    await opened.controller.open("ses_old")
    expect(opened.texts()).toEqual(["Hello world."])
    expect(opened.notes().map((note) => note.text)).toEqual(notes)
  } finally {
    await server.stop(true)
  }
})

// An escalation that replaces an attempt which continued nothing leaves alone the text an earlier continuation drew on:
// only the replaced message's own continuation goes back to the text it continued. Mutation: take back every
// continuation's text on any escalation, and the earlier reply loses its end while the new answer is drawn on in it.
test("an escalation after a finished continuation leaves that continuation's text as it was", () => {
  const live = chat()
  live.send("session.step.started")
  live.send("session.text.delta", { assistantMessageID: "msg_1", ordinal: 0, delta: "Hello " })
  live.send("session.step.failed", { assistantMessageID: "msg_1", ...failure })
  live.send("session.synthetic", { text: "Continue." })
  live.send("session.step.started")
  live.send("session.text.ended", { assistantMessageID: "msg_2", ordinal: 0, text: "world." })
  expect(live.texts()).toEqual(["Hello world."])
  live.send("session.step.started")
  live.send("session.text.ended", { assistantMessageID: "msg_3", ordinal: 0, text: "Draft" })
  live.send("session.synthetic", { text: "Again.", metadata: { notice: "output-escalation", replaces: "msg_3" } })
  live.send("session.step.started")
  live.send("session.text.ended", { assistantMessageID: "msg_4", ordinal: 0, text: "Whole." })
  expect(live.texts()).toEqual(["Hello world.", "Whole."])
})

// Opening a session draws its history as the live chat drew it: an attempt a notice replaced is left out, and a reply
// that continues a cut-off stream carries on the last text before it, also when that reply is cut off in turn. Only a
// notice without metadata straight after the text of a reply whose step failed continues it (live, the failure the chat
// holds), and only a reply that opens with text carries it on. A notice without metadata after a reply that ended comes
// from another sender (the synthetic route, a plugin, a background task) and continues nothing. Only an output-escalation
// notice replaces an attempt. Mutations: draw the replaced attempt, take `replaces` from a prompt or from any synthetic,
// drop the check for metadata or for the failed step, keep the carried text past the reply that took it or past a
// prompt, or keep the last text past a reasoning part or past a message after it, and the texts change.
test("opening a session draws replaced and continued attempts as the live chat does", async () => {
  const text = (value: string) => ({ type: "text", text: value })
  const reasoning = (value: string) => ({ type: "reasoning", text: value })
  const assistant = (id: string, ...content: ReadonlyArray<ReturnType<typeof text>>) => ({
    type: "assistant",
    id,
    content,
    finish: "stop",
  })
  // A reply whose step failed, as the step of a cut-off stream does.
  const cut = (id: string, ...content: ReadonlyArray<ReturnType<typeof text>>) => ({
    ...assistant(id, ...content),
    finish: "error",
    error: failure.error,
  })
  const synthetic = (id: string, metadata?: Record<string, unknown>) => ({ type: "synthetic", id, text: "x", metadata })
  const history = [
    cut("msg_a1", reasoning("Thinking"), text("Hello ")),
    synthetic("msg_s1"),
    cut("msg_a2", text("world.")),
    synthetic("msg_s2"),
    assistant("msg_a3", text(" Again.")),
    assistant("msg_a4", text("Next.")),
    assistant("msg_d1", text("A draft")),
    synthetic("msg_s3", { notice: "output-escalation", replaces: "msg_d1" }),
    assistant("msg_w1", text("Whole.")),
    synthetic("msg_s4", { notice: "fallback" }),
    cut("msg_f1", text("Fresh.")),
    synthetic("msg_s5"),
    assistant("msg_r1", reasoning("Thinking"), text("Opens with reasoning.")),
    cut("msg_t1", text("Then"), reasoning("a thought")),
    synthetic("msg_s6"),
    assistant("msg_t2", text("After a thought.")),
    cut("msg_m1", text("Before a reminder.")),
    synthetic("msg_s7", { reminder: { kind: "todo" } }),
    synthetic("msg_s8"),
    assistant("msg_m2", text("After a reminder.")),
    cut("msg_u1", text("Before a prompt.")),
    synthetic("msg_s9"),
    // A prompt's metadata is its client's to choose, so only a notice names a replaced attempt, even when the prompt's
    // metadata copies the notice's.
    { type: "user", id: "msg_u", text: "A prompt", metadata: { notice: "output-escalation", replaces: "msg_u2" } },
    assistant("msg_u2", text("After a prompt.")),
    // A reply that ended, then a notice without metadata from the synthetic route or a plugin.
    assistant("msg_n1", text("Done.")),
    synthetic("msg_s10"),
    assistant("msg_n2", text("Checked.")),
    // `replaces` without the output-escalation notice, beside none and beside another kind.
    assistant("msg_k1", text("Kept.")),
    synthetic("msg_s11", { replaces: "msg_k1" }),
    assistant("msg_k2", text("Also kept.")),
    synthetic("msg_s12", { notice: "fallback", replaces: "msg_k2" }),
  ]
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/session/ses_old") return Response.json({ data: { id: "ses_old", title: "Earlier" } })
      if (url.pathname === "/api/session/ses_old/message") return Response.json({ data: history, cursor: {} })
      return new Response("not found", { status: 404 })
    },
  })
  try {
    const { controller, texts } = chat(`http://127.0.0.1:${server.port}`)
    await controller.open("ses_old")
    expect(texts()).toEqual([
      "Hello world. Again.",
      "Next.",
      "Whole.",
      "Fresh.",
      "Opens with reasoning.",
      "Then",
      "After a thought.",
      "Before a reminder.",
      "After a reminder.",
      "Before a prompt.",
      "After a prompt.",
      "Done.",
      "Checked.",
      "Kept.",
      "Also kept.",
    ])
  } finally {
    await server.stop(true)
  }
})

// FU-M4-201, the runner-notice delivery rule: a client can POST a synthetic message whose metadata copies the runner's
// output-escalation notice, or that has no metadata, and it reaches the history steered or queued, with a delivery. The
// model still reads the reply the copy names, and live the chat never draws a client's message as a runner's notice, so
// opening the session keeps that reply, and a client's message without metadata continues no cut-off reply. The runner's
// notices, recorded with no delivery, still replace and continue. Mutations: drop the delivery check in `replacedBy`, and
// the steer and queue escalation rows lose the draft; drop it where a notice without metadata carries the text on, and
// the steer and queue continuation rows join the two replies.
test.each([
  ["the runner's output-escalation notice", "escalation", undefined, ["Whole."]],
  ["a client's steered output-escalation notice", "escalation", "steer", ["A draft", "Whole."]],
  ["a client's queued output-escalation notice", "escalation", "queue", ["A draft", "Whole."]],
  ["the runner's continuation notice", "continuation", undefined, ["A draftWhole."]],
  ["a client's steered message without metadata", "continuation", "steer", ["A draft", "Whole."]],
  ["a client's queued message without metadata", "continuation", "queue", ["A draft", "Whole."]],
] as const)("opening a session after %s draws what the model reads", async (_name, kind, delivery, shown) => {
  const history = [
    {
      type: "assistant",
      id: "msg_d1",
      content: [{ type: "text", text: "A draft" }],
      ...(kind === "continuation" ? { finish: "error", error: failure.error } : { finish: "length" }),
    },
    {
      type: "synthetic",
      id: "msg_s1",
      text: "x",
      ...(kind === "escalation" ? { metadata: { notice: "output-escalation", replaces: "msg_d1" } } : {}),
      ...(delivery ? { delivery } : {}),
    },
    { type: "assistant", id: "msg_w1", content: [{ type: "text", text: "Whole." }], finish: "stop" },
  ]
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/session/ses_old") return Response.json({ data: { id: "ses_old", title: "Earlier" } })
      if (url.pathname === "/api/session/ses_old/message") return Response.json({ data: history, cursor: {} })
      return new Response("not found", { status: 404 })
    },
  })
  try {
    const { controller, texts } = chat(`http://127.0.0.1:${server.port}`)
    await controller.open("ses_old")
    expect(texts()).toEqual([...shown])
  } finally {
    await server.stop(true)
  }
})

// FU-M4-201, the same rule where a continued reply's text is carried on: the runner's output-escalation notice after a
// continuation keeps the cut-off text going to the next reply, and a client's steered or queued copy of that notice ends
// it, as any other client message does. Mutation: let a client's copy carry the text on (the replies join).
test.each([
  ["the runner's output-escalation notice", undefined, ["A draftWhole."]],
  ["a client's steered output-escalation notice", "steer", ["A draft", "Whole."]],
  ["a client's queued output-escalation notice", "queue", ["A draft", "Whole."]],
] as const)("after a continuation, %s carries the cut-off text on as the runner's alone", async (_name, delivery, shown) => {
  const history = [
    { type: "assistant", id: "msg_d1", content: [{ type: "text", text: "A draft" }], finish: "error", error: failure.error },
    { type: "synthetic", id: "msg_s0", text: "x" },
    {
      type: "synthetic",
      id: "msg_s1",
      text: "x",
      metadata: { notice: "output-escalation", replaces: "msg_gone" },
      ...(delivery ? { delivery } : {}),
    },
    { type: "assistant", id: "msg_w1", content: [{ type: "text", text: "Whole." }], finish: "stop" },
  ]
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/session/ses_old") return Response.json({ data: { id: "ses_old", title: "Earlier" } })
      if (url.pathname === "/api/session/ses_old/message") return Response.json({ data: history, cursor: {} })
      return new Response("not found", { status: 404 })
    },
  })
  try {
    const { controller, texts } = chat(`http://127.0.0.1:${server.port}`)
    await controller.open("ses_old")
    expect(texts()).toEqual([...shown])
  } finally {
    await server.stop(true)
  }
})

// clients-ux-21 part 4 (FU-M3-086): what the chat does when its event stream drops and connects again, on the test's own
// server. Its first event stream says it connected and ends when the test says so; the next says it connected and stays
// open. The test answers the read of whether the session runs, and a prompt.
async function reconnecting(
  answer: () => Response | Promise<Response>,
  session = true,
  prompt: () => Response | Promise<Response> = () => Response.json(admitted),
) {
  // The first stream says it connected only once the session is open, so a read made at a first connect would be seen.
  const ready = Promise.withResolvers<void>()
  const drop = Promise.withResolvers<void>()
  const asked: string[] = []
  const counts = { connections: 0 }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/location/trust")
        return Response.json({ directory: "/tmp/none", trusted: true, persistent: true, withheld: [] })
      if (url.pathname === "/api/session/ses_old") return Response.json({ data: { id: "ses_old", title: "Earlier" } })
      if (url.pathname === "/api/session/ses_old/message") return Response.json({ data: [], cursor: {} })
      if (url.pathname === "/api/session/ses_old/prompt") return prompt()
      if (url.pathname === "/api/session/active") {
        asked.push(url.pathname)
        return answer()
      }
      if (url.pathname !== "/api/event") return new Response("not found", { status: 404 })
      const connection = ++counts.connections
      return new Response(
        new ReadableStream({
          async start(stream) {
            await ready.promise
            stream.enqueue(
              new TextEncoder().encode(
                `data: ${JSON.stringify({ id: `evt_${connection}`, type: "server.connected", created: 0, data: {} })}\n\n`,
              ),
            )
            if (connection > 1) return
            await drop.promise
            stream.close()
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  const updates: Update[] = []
  const controller = new Controller(
    Orbit.make({ baseUrl: `http://127.0.0.1:${server.port}` }),
    "/tmp/none",
    (update) => void updates.push(update),
    () => Promise.resolve("later"),
  )
  opened.push(controller)
  const wait = async (done: () => boolean) => {
    const deadline = Date.now() + 8000
    while (!done() && Date.now() < deadline) await Bun.sleep(10)
    expect(done()).toBe(true)
  }
  if (session) await controller.open("ses_old")
  ready.resolve()
  await wait(() => controller["stream"] === "open")
  return {
    controller,
    updates,
    asked,
    wait,
    drop: () => drop.resolve(),
    // The stream dropped and connected again.
    reconnected: () => wait(() => counts.connections > 1 && controller["stream"] === "open"),
    busy: () => updates.flatMap((update) => (update.type === "busy" ? [update] : [])),
    [Symbol.asyncDispose]: async () => {
      controller.dispose()
      await server.stop(true)
    },
  }
}

const running = () => Response.json({ data: { ses_old: { type: "running" } } })

// A read of whether the session runs is answered after something newer changed busy: the run ended, failed or was
// stopped, the person sent a prompt, or started over. The answer is older than that change and is dropped. Mutations:
// apply the answer whenever it comes, or let one of these changes leave the count of changes as it was, and the chat
// shows the older answer.
test.each([
  ["the run ended", (controller: Controller) => controller.handle(event("session.execution.succeeded"))],
  [
    "the run failed",
    (controller: Controller) =>
      controller.handle(event("session.execution.failed", { error: { type: "unknown", message: "Out of retries." } })),
  ],
  [
    "the run was stopped",
    (controller: Controller) => controller.handle(event("session.execution.interrupted", { reason: "user" })),
  ],
  ["a prompt was sent", (controller: Controller) => controller.send("Again")],
  ["the chat started over", (controller: Controller) => controller.reset()],
])("a reconnect read answered after %s is dropped", async (_name, change) => {
  const asked = Promise.withResolvers<void>()
  const held = Promise.withResolvers<void>()
  await using chat = await reconnecting(async () => {
    asked.resolve()
    await held.promise
    return running()
  })
  chat.drop()
  await asked.promise
  await change(chat.controller)
  const from = chat.updates.length
  held.resolve()
  await chat.reconnected()
  // The answer is on its way back; a log line or a busy update would follow it within this pause.
  await Bun.sleep(200)
  expect(chat.busy().filter((update) => update.read)).toEqual([])
  expect(
    chat.updates
      .slice(from)
      .filter((update) => update.type === "busy" || (update.type === "log" && update.text.includes("running"))),
  ).toEqual([])
})

// A read that fails, or answers with something that is not a map of the running sessions, says nothing about the run:
// one log line, and busy stays as it was (class 7). Control: a read that answers is applied, marked as a read. Whatever
// the read answers, the chat is told the connection was lost when the stream dropped, and open again when it connected
// again. Mutations: take a failed read as idle, and the chat says the run stopped; take any answer as running, and an
// idle session is busy; drop the check of the answer's shape, and the read of `null` rejects with no log line; drop
// only the check that it is an object, and the read of a string rejects with no log line; say
// nothing when the stream connects again, and the chat stays lost.
test.each([
  ["fails", () => new Response("down", { status: 500 }), [], 1],
  ["answers", running, [{ type: "busy", busy: true, read: true }], 0],
  ["answers that it is idle", () => Response.json({ data: {} }), [{ type: "busy", busy: false, read: true }], 0],
  ["answers with no map of sessions", () => Response.json({ data: null }), [], 1],
  ["answers with a list", () => Response.json({ data: ["ses_old"] }), [], 1],
  ["answers with a string", () => Response.json({ data: "ses_old" }), [], 1],
] as const)("a reconnect read that %s", async (_name, answer, shown, logged) => {
  await using chat = await reconnecting(answer)
  chat.drop()
  await chat.wait(() =>
    chat.updates.some((update) => update.type === "busy" || (update.type === "log" && update.text.includes("running"))),
  )
  expect(chat.asked).toHaveLength(1)
  expect(chat.updates.filter((update) => update.type === "connection")).toEqual([
    { type: "connection", state: "lost" },
    { type: "connection", state: "open" },
  ])
  expect(chat.busy()).toEqual([...shown])
  const logs = chat.updates.filter((update) => update.type === "log" && update.text.includes("running"))
  expect(logs).toHaveLength(logged)
})

// Without a session there is no run to ask about, so a reconnect reads nothing. Mutation: read anyway, and the server is
// asked.
test("a reconnect without a session reads nothing", async () => {
  await using chat = await reconnecting(running, false)
  chat.drop()
  await chat.reconnected()
  await Bun.sleep(200)
  expect(chat.updates.filter((update) => update.type === "connection")).toEqual([
    { type: "connection", state: "lost" },
    { type: "connection", state: "open" },
  ])
  expect(chat.asked).toEqual([])
  expect(chat.busy()).toEqual([])
})

// A stream that never connected did not drop a connection, so a chat whose server cannot be reached is not told so at
// every attempt. Mutation: say the connection was lost at every failed attempt, and this chat says it.
test("a stream that never connected says nothing about the connection", async () => {
  const updates: Update[] = []
  const controller = new Controller(
    Orbit.make({ baseUrl: "http://127.0.0.1:9" }),
    "/tmp/none",
    (update) => void updates.push(update),
    () => Promise.resolve("later"),
  )
  opened.push(controller)
  // Two failed attempts, a second apart.
  await Bun.sleep(1_500)
  expect(updates.filter((update) => update.type === "connection" || update.type === "busy")).toEqual([])
})

// A prompt that fails after the read of whether the session runs was asked is newer than the answer, which is dropped.
// Mutation: let the failed prompt leave the count of changes as it was, and the chat is busy after the prompt failed.
test("a reconnect read asked before a prompt failed is dropped", async () => {
  const asked = Promise.withResolvers<void>()
  const held = Promise.withResolvers<void>()
  const prompted = Promise.withResolvers<void>()
  const refused = Promise.withResolvers<void>()
  await using chat = await reconnecting(
    async () => {
      asked.resolve()
      await held.promise
      return running()
    },
    true,
    async () => {
      prompted.resolve()
      await refused.promise
      return new Response("down", { status: 500 })
    },
  )
  const sending = chat.controller.send("Again")
  await prompted.promise
  chat.drop()
  await asked.promise
  refused.resolve()
  await sending
  expect(chat.busy().at(-1)).toEqual({ type: "busy", busy: false })
  const from = chat.updates.length
  held.resolve()
  await chat.reconnected()
  // The answer is on its way back; a busy update would follow it within this pause.
  await Bun.sleep(200)
  expect(chat.updates.slice(from).filter((update) => update.type === "busy")).toEqual([])
})

// Reasoning is drawn as it streams, each delta after the ones before it. Mutation: draw only the latest delta.
test("reasoning deltas are drawn as one text", () => {
  const { send, items } = chat()
  send("session.reasoning.delta", { assistantMessageID: "msg_1", ordinal: 0, delta: "Think" })
  send("session.reasoning.delta", { assistantMessageID: "msg_1", ordinal: 0, delta: "ing" })
  expect(items.get("reasoning:msg_1:0")).toMatchObject({ type: "reasoning", text: "Thinking" })
})

// Starting over forgets a cut-off text that a continuation would have carried on, so the next session's reply is its own.
// Mutation: keep the carried text, and the new reply is drawn in the old session's item.
test("starting over forgets the text a continuation would carry on", () => {
  const { controller, send, items } = chat()
  send("session.text.delta", { assistantMessageID: "msg_1", ordinal: 0, delta: "Hello " })
  send("session.step.failed", { assistantMessageID: "msg_1", ...failure })
  send("session.synthetic", { text: "Continue." })
  controller.reset()
  send("session.text.delta", { assistantMessageID: "msg_2", ordinal: 0, delta: "world." })
  expect(items.get("text:msg_1:0")).toMatchObject({ text: "Hello " })
  expect(items.get("text:msg_2:0")).toMatchObject({ text: "world." })
})

// Starting over also forgets which reply carried text on: what a reply draws afterwards is its own. Mutation: keep the
// joined replies when starting over, and the reply's end is drawn in the item of the text it once continued.
test("starting over forgets the reply that carried text on", () => {
  const { controller, send, items } = chat()
  send("session.text.delta", { assistantMessageID: "msg_1", ordinal: 0, delta: "Hello " })
  send("session.step.failed", { assistantMessageID: "msg_1", ...failure })
  send("session.synthetic", { text: "Continue." })
  send("session.text.delta", { assistantMessageID: "msg_2", ordinal: 0, delta: "world." })
  expect(items.get("text:msg_1:0")).toMatchObject({ text: "Hello world." })
  controller.reset()
  send("session.text.ended", { assistantMessageID: "msg_2", ordinal: 0, text: "world." })
  expect([...items.values()]).toEqual([
    { type: "text", id: "text:msg_1:0", text: "Hello world." },
    { type: "text", id: "text:msg_2:0", text: "world." },
  ])
})

// A replaced attempt is gone from the chat for good: a notice that continues a cut-off stream afterwards finds nothing of
// it to carry on. Mutation: take the attempt away from the view only, and the next reply brings its text back.
test("a replaced attempt is not carried on", () => {
  const { send, items } = chat()
  send("session.text.delta", { assistantMessageID: "msg_1", ordinal: 0, delta: "A draft" })
  send("session.step.failed", { assistantMessageID: "msg_1", ...failure })
  send("session.synthetic", { text: "Again.", metadata: { notice: "output-escalation", replaces: "msg_1" } })
  send("session.synthetic", { text: "Continue." })
  send("session.text.delta", { assistantMessageID: "msg_2", ordinal: 0, delta: "Whole." })
  expect([...items.values()]).toEqual([{ type: "text", id: "text:msg_2:0", text: "Whole." }])
})

// A session opened while its run goes on is drawn on as the live chat would have drawn it: a step that fails after the
// history's last text, a notice that continues it, live or in the history after the failed reply, and a reply that is
// still streaming, empty or begun, carry that text on. Mutations: leave out the last text, the carried text or the
// reply's joined text that the history drew, let an empty reply take the carried text, or let only a failure held live
// carry the text on, and the reply is drawn on its own.
test.each<[string, ReadonlyArray<Record<string, unknown>>, ReadonlyArray<readonly [string, Record<string, unknown>]>]>([
  [
    "its last text",
    [{ type: "assistant", id: "msg_1", content: [{ type: "text", text: "Hello " }] }],
    [
      ["session.step.failed", { assistantMessageID: "msg_1", ...failure }],
      ["session.synthetic", { text: "Continue." }],
      ["session.step.started", {}],
    ],
  ],
  [
    "its failed reply, before the notice that continues it",
    [{ type: "assistant", id: "msg_1", content: [{ type: "text", text: "Hello " }], error: failure.error }],
    [
      ["session.synthetic", { text: "Continue." }],
      ["session.step.started", {}],
    ],
  ],
  [
    "a notice that continues it",
    [
      { type: "assistant", id: "msg_1", content: [{ type: "text", text: "Hello " }], error: failure.error },
      { type: "synthetic", id: "msg_s", text: "Continue." },
    ],
    [],
  ],
  [
    "a reply that has not begun",
    [
      { type: "assistant", id: "msg_1", content: [{ type: "text", text: "Hello " }], error: failure.error },
      { type: "synthetic", id: "msg_s", text: "Continue." },
      { type: "assistant", id: "msg_2", content: [] },
    ],
    [],
  ],
  [
    "a reply that has begun",
    [
      { type: "assistant", id: "msg_1", content: [{ type: "text", text: "Hello " }], error: failure.error },
      { type: "synthetic", id: "msg_s", text: "Continue." },
      { type: "assistant", id: "msg_2", content: [{ type: "text", text: "" }] },
    ],
    [],
  ],
])("a session opened after %s draws the continued reply as one", async (_name, history, live) => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === `/api/session/${session}`) return Response.json({ data: { id: session, title: "Running" } })
      if (url.pathname === `/api/session/${session}/message`) return Response.json({ data: history, cursor: {} })
      return new Response("not found", { status: 404 })
    },
  })
  try {
    const { controller, send, texts } = chat(`http://127.0.0.1:${server.port}`)
    await controller.open(session)
    for (const [type, data] of live) send(type, data)
    send("session.text.delta", { assistantMessageID: "msg_2", ordinal: 0, delta: "wor" })
    expect(texts()).toEqual(["Hello wor"])
    send("session.text.ended", { assistantMessageID: "msg_2", ordinal: 0, text: "world." })
    expect(texts()).toEqual(["Hello world."])
  } finally {
    await server.stop(true)
  }
})

function event(type: string, data: Record<string, unknown> = {}) {
  return {
    id: `evt_${count++}`,
    type,
    created: Date.now(),
    data: { sessionID: "ses_old", ...data },
  } as unknown as OrbitEvent
}

// clients-ux-21 part 4, round 5: the events that arrive while `open` loads a running session's history. The test's
// server holds the history's answer until the events sent meanwhile have reached the chat through its event stream, then
// answers with the history as it was read, `snapshot`. Each row ends with the same items as opening the session after
// the run, whose history is `final`. Mutations: fold the events as they arrive instead of holding them; fold the held
// events that came before the history was read after its state is handed on; draw the held message events the history
// already shows; name a history part by its place among all parts, not among those of its kind; look a streamed part up
// among all parts of its message or in the first reply of the history, and a delta still streaming is taken as drawn;
// seed a thought's start only while it streams, and an end that comes after the history loses its seconds; drop every
// event of a session whose load failed, and a question asked of it is not shown.
type Sent = readonly [type: string, data: Record<string, unknown>, id?: string, created?: number]
const begun = 1_000_000
const cutText = (id: string, text: string) => ({
  type: "assistant",
  id,
  content: [{ type: "text", text }],
  finish: "error",
  error: failure.error,
})
const reply = (id: string, ...content: ReadonlyArray<Record<string, unknown>>) => ({
  type: "assistant",
  id,
  content,
  finish: "stop",
})
const spoken = (text: string) => ({ type: "text", text })
const thought = (text: string, time: Record<string, number>) => ({ type: "reasoning", text, time })
const go = { type: "synthetic", id: "msg_go", text: "Continue." }
const going: Sent = ["session.synthetic", { text: "Continue." }, "evt_go"]
const fallback = { text: "x", description: "Switched model.", metadata: { notice: "fallback" } }
const escalation = { text: "Again.", metadata: { notice: "output-escalation", replaces: "msg_1" } }
const step = (id: string): Sent => ["session.step.started", { assistantMessageID: id }]
const starts = (id: string): Sent => ["session.text.started", { assistantMessageID: id, ordinal: 0 }]
const piece = (id: string, delta: string): Sent => ["session.text.delta", { assistantMessageID: id, ordinal: 0, delta }]
const ends = (id: string, text: string): Sent => ["session.text.ended", { assistantMessageID: id, ordinal: 0, text }]
const fails = (id: string): Sent => ["session.step.failed", { assistantMessageID: id, error: failure.error }]
const continued = [cutText("msg_1", "Hello "), go, reply("msg_2", spoken("world."))]
const draft = { ...reply("msg_1", spoken("Draft")), finish: "length" }
const loadRows: ReadonlyArray<{
  readonly name: string
  // The history as `open` reads it, or a failed read.
  readonly snapshot: ReadonlyArray<unknown> | "fails"
  readonly during: ReadonlyArray<Sent>
  readonly after: ReadonlyArray<Sent>
  readonly final: ReadonlyArray<unknown>
  readonly expected: ReadonlyArray<string>
  // The chat leaves the session while its history loads: it opens another, or starts over.
  readonly left?: "open" | "reset"
}> = [
  {
    name: "a continuation streams during the load, after a history that holds only the failed reply",
    snapshot: [cutText("msg_1", "Hello ")],
    during: [going, step("msg_2"), starts("msg_2"), piece("msg_2", "wor")],
    after: [piece("msg_2", "ld."), ends("msg_2", "world.")],
    final: continued,
    expected: ["text:Hello world."],
  },
  {
    name: "a continuation streams during the load, after a history in which it has begun",
    snapshot: [cutText("msg_1", "Hello "), go, reply("msg_2", spoken(""))],
    during: [starts("msg_2"), piece("msg_2", "wor")],
    after: [piece("msg_2", "ld."), ends("msg_2", "world.")],
    final: continued,
    expected: ["text:Hello world."],
  },
  {
    name: "a continuation streams during the load, after a history in which it has not begun",
    snapshot: [cutText("msg_1", "Hello "), go, reply("msg_2")],
    during: [starts("msg_2"), piece("msg_2", "wor")],
    after: [piece("msg_2", "ld."), ends("msg_2", "world.")],
    final: continued,
    expected: ["text:Hello world."],
  },
  {
    name: "an escalation arrives during the load and replaces the draft the history holds",
    snapshot: [draft],
    during: [["session.synthetic", escalation, "evt_up"], step("msg_2"), starts("msg_2"), ends("msg_2", "Whole.")],
    after: [],
    final: [draft, { type: "synthetic", id: "msg_up", ...escalation }, reply("msg_2", spoken("Whole."))],
    expected: ["text:Whole."],
  },
  {
    name: "a failure arrives during the load and the continuation carries the text on",
    snapshot: [reply("msg_1", spoken("Hello "))],
    during: [fails("msg_1"), going, step("msg_2"), starts("msg_2"), piece("msg_2", "wor")],
    after: [piece("msg_2", "ld."), ends("msg_2", "world.")],
    final: continued,
    expected: ["text:Hello world."],
  },
  {
    name: "the events the history already holds are drawn once",
    snapshot: [
      reply("msg_0", spoken("Hi.")),
      { type: "synthetic", id: "msg_fb", ...fallback },
      cutText("msg_1", "Hello "),
      go,
      reply("msg_2", spoken("")),
    ],
    during: [
      ["session.synthetic", fallback, "evt_fb"],
      step("msg_1"),
      starts("msg_1"),
      piece("msg_1", "Hello "),
      ends("msg_1", "Hello "),
      fails("msg_1"),
      going,
      step("msg_2"),
      starts("msg_2"),
      piece("msg_2", "wor"),
    ],
    after: [piece("msg_2", "ld."), ends("msg_2", "world.")],
    final: [reply("msg_0", spoken("Hi.")), { type: "synthetic", id: "msg_fb", ...fallback }, ...continued],
    expected: ["text:Hi.", "note:Switched model.", "text:Hello world."],
  },
  {
    name: "a question asked before the history was read keeps the continuation it came before",
    snapshot: [cutText("msg_1", "Hello "), go],
    during: [["permission.asked", { id: "per_1", action: "edit", resources: ["a.ts"] }], fails("msg_1"), going],
    after: [step("msg_2"), starts("msg_2"), ends("msg_2", "world.")],
    final: continued,
    expected: ["text:Hello world."],
  },
  {
    name: "a reply that opens with a thought streams its text during the load",
    snapshot: [reply("msg_1", thought("Hmm", { created: begun, completed: begun }), spoken(""))],
    during: [piece("msg_1", "Hel")],
    after: [piece("msg_1", "lo."), ends("msg_1", "Hello.")],
    final: [reply("msg_1", thought("Hmm", { created: begun, completed: begun }), spoken("Hello."))],
    expected: ["reasoning:Hmm:0s", "text:Hello."],
  },
  {
    name: "a thought that streams during the load counts its seconds from when the history says it began",
    snapshot: [reply("msg_1", spoken("Intro."), thought("", { created: begun }))],
    during: [["session.reasoning.delta", { assistantMessageID: "msg_1", ordinal: 0, delta: "Thi" }]],
    after: [
      ["session.reasoning.delta", { assistantMessageID: "msg_1", ordinal: 0, delta: "nking" }],
      [
        "session.reasoning.ended",
        { assistantMessageID: "msg_1", ordinal: 0, text: "Thinking" },
        undefined,
        begun + 2000,
      ],
    ],
    final: [reply("msg_1", spoken("Intro."), thought("Thinking", { created: begun, completed: begun + 2000 }))],
    expected: ["text:Intro.", "reasoning:Thinking:2s"],
  },
  {
    name: "a streamed reply and a notice the history holds are drawn once",
    snapshot: [reply("msg_0", spoken("Hi.")), { type: "synthetic", id: "msg_fb", ...fallback }],
    during: [piece("msg_0", "Hi."), ends("msg_0", "Hi."), ["session.synthetic", fallback, "evt_fb"]],
    after: [],
    final: [reply("msg_0", spoken("Hi.")), { type: "synthetic", id: "msg_fb", ...fallback }],
    expected: ["text:Hi.", "note:Switched model."],
  },
  {
    name: "a failure the history holds keeps a question asked before it from ending the text a continuation carries on",
    snapshot: [cutText("msg_1", "Hello ")],
    during: [["permission.asked", { id: "per_1", action: "edit", resources: ["a.ts"] }], fails("msg_1")],
    after: [going, step("msg_2"), starts("msg_2"), ends("msg_2", "world.")],
    final: continued,
    expected: ["text:Hello world."],
  },
  {
    name: "a thought the history holds whole is drawn once, with its seconds",
    snapshot: [reply("msg_1", thought("Thinking", { created: begun, completed: begun + 2000 }))],
    during: [
      ["session.reasoning.delta", { assistantMessageID: "msg_1", ordinal: 0, delta: "Thi" }],
      [
        "session.reasoning.ended",
        { assistantMessageID: "msg_1", ordinal: 0, text: "Thinking" },
        undefined,
        begun + 2000,
      ],
    ],
    after: [],
    final: [reply("msg_1", thought("Thinking", { created: begun, completed: begun + 2000 }))],
    expected: ["reasoning:Thinking:2s"],
  },
  {
    name: "a thought's end that the stream brings after the history showed it whole keeps its seconds",
    snapshot: [reply("msg_1", thought("Thinking", { created: begun, completed: begun + 2000 }))],
    during: [],
    after: [
      [
        "session.reasoning.ended",
        { assistantMessageID: "msg_1", ordinal: 0, text: "Thinking" },
        undefined,
        begun + 2000,
      ],
    ],
    final: [reply("msg_1", thought("Thinking", { created: begun, completed: begun + 2000 }))],
    expected: ["reasoning:Thinking:2s"],
  },
  {
    name: "a reply that opens with a thought is still streaming its text after the load",
    snapshot: [reply("msg_1", thought("Hmm", { created: begun, completed: begun }), spoken(""))],
    during: [piece("msg_1", "Hel")],
    after: [piece("msg_1", "lo.")],
    final: [reply("msg_1", thought("Hmm", { created: begun, completed: begun }), spoken("Hello."))],
    expected: ["reasoning:Hmm:0s", "text:Hello."],
  },
  {
    name: "a second reply is still streaming its text after the load",
    snapshot: [reply("msg_0", spoken("Hi.")), reply("msg_1", spoken(""))],
    during: [piece("msg_1", "Hel")],
    after: [piece("msg_1", "lo.")],
    final: [reply("msg_0", spoken("Hi.")), reply("msg_1", spoken("Hello."))],
    expected: ["text:Hi.", "text:Hello."],
  },
  {
    name: "a load that fails still shows a question asked after it, and its retry draws the session",
    snapshot: "fails",
    during: [],
    after: [["permission.asked", { id: "per_1", action: "edit", resources: ["a.ts"] }]],
    final: continued,
    expected: ["text:Hello world."],
  },
  {
    name: "a load that fails draws none of the events, and its retry draws the session",
    snapshot: "fails",
    during: [going, step("msg_2"), starts("msg_2"), piece("msg_2", "wor")],
    after: [piece("msg_2", "ld.")],
    final: continued,
    expected: ["text:Hello world."],
  },
  {
    name: "a load that another session's opening replaced draws nothing",
    snapshot: [cutText("msg_1", "Hello ")],
    during: [going, piece("msg_2", "wor")],
    after: [],
    final: [reply("msg_9", spoken("Elsewhere."))],
    expected: ["text:Elsewhere."],
    left: "open",
  },
  {
    name: "a load that the chat started over during draws nothing",
    snapshot: [cutText("msg_1", "Hello ")],
    during: [going, piece("msg_2", "wor")],
    after: [],
    final: [],
    expected: [],
    left: "reset",
  },
]
test.each(loadRows)("events during a history load: $name", async (row) => {
  const asked = Promise.withResolvers<void>()
  const held = Promise.withResolvers<void>()
  const connected = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
  const probes = new Map<string, () => void>()
  const loads = { count: 0 }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/event")
        return new Response(new ReadableStream<Uint8Array>({ start: (stream) => connected.resolve(stream) }), {
          headers: { "content-type": "text/event-stream" },
        })
      const probe = probes.get(url.pathname)
      if (probe) {
        probe()
        return new Response("not found", { status: 404 })
      }
      const id = url.pathname.split("/")[3]
      if (url.pathname === `/api/session/${id}`) return Response.json({ data: { id, title: "Running" } })
      if (url.pathname !== `/api/session/${id}/message`) return new Response("not found", { status: 404 })
      if (id !== "ses_old" || loads.count++ > 0) return Response.json({ data: row.final, cursor: {} })
      asked.resolve()
      await held.promise
      if (row.snapshot === "fails") return new Response("no", { status: 500 })
      return Response.json({ data: row.snapshot, cursor: {} })
    },
  })
  const watch = () => {
    const items = new Map<string, Item>()
    const controller = new Controller(
      Orbit.make({ baseUrl: `http://127.0.0.1:${server.port}` }),
      "/tmp/none",
      (update) => {
        if (update.type === "item") items.set(update.item.id, update.item)
        if (update.type === "remove") items.delete(update.id)
      },
      () => Promise.resolve("later"),
      // The history read is held while the row's events reach the chat, which its read limit must outlast.
      { ...limits, read: 30_000, trust: 30_000, grant: 30_000 },
    )
    opened.push(controller)
    const drawn = () =>
      [...items.values()].flatMap((item) => {
        if (item.type === "text" || item.type === "note") return [`${item.type}:${item.text}`]
        if (item.type === "reasoning") return [`reasoning:${item.text}:${item.seconds}s`]
        return []
      })
    return { controller, items, drawn }
  }
  try {
    const chat = watch()
    const stream = await connected.promise
    const send = (sent: Sent) => {
      const payload = { id: sent[2] ?? `evt_${count++}`, type: sent[0], created: sent[3] ?? begun }
      const data = { sessionID: "ses_old", ...sent[1] }
      stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ ...payload, data })}\n\n`))
    }
    // The chat asks about a session it does not know only once it has taken every event sent before that session's, so
    // the server's seeing that question marks that the events sent so far have reached the chat.
    const settle = async () => {
      const id = `ses_probe${count++}`
      const reached = Promise.withResolvers<void>()
      probes.set(`/api/session/${id}`, reached.resolve)
      send(["session.renamed", { sessionID: id, title: "probe" }])
      await reached.promise
    }
    const opening = chat.controller.open("ses_old").then(
      () => "opened",
      () => "failed",
    )
    await asked.promise
    row.during.forEach(send)
    await settle()
    if (row.left === "open") await chat.controller.open("ses_new")
    if (row.left === "reset") chat.controller.reset()
    held.resolve()
    expect(await opening).toBe(row.snapshot === "fails" ? "failed" : "opened")
    row.after.forEach(send)
    // A chat that started over has no session, so it asks about none.
    if (row.left !== "reset") await settle()
    if (row.snapshot === "fails") {
      expect(chat.drawn()).toEqual([])
      await chat.controller.retryMode()
    }
    const reopen = watch()
    await reopen.controller.open(row.left === "open" ? "ses_new" : "ses_done")
    expect(chat.drawn()).toEqual([...row.expected])
    expect(reopen.drawn()).toEqual([...row.expected])
    if ([...row.during, ...row.after].some((sent) => sent[0] === "permission.asked"))
      expect(chat.items.get("per_1")?.type).toBe("permission")
  } finally {
    await server.stop(true)
  }
})

// clients-ux-21 part 4, round 6 (coordinator decision of 12 Dec): questions come from the server's pending lists and the
// live stream whatever a history load does, a session whose history did not load is sent nothing, and the load has a
// time limit. The test's server holds the first history read until the events sent meanwhile have reached the chat,
// answers it as the row says, and answers every later read with `final`. `ses_child` is a subagent of the opened session
// and `ses_other` belongs to no session of this chat. The pending lists answer as the row says.
const none = () => Response.json({ location: { directory: "/tmp/none" }, data: [] })
const listing =
  (...data: ReadonlyArray<unknown>) =>
  () =>
    Response.json({ location: { directory: "/tmp/none" }, data })
const broken = () => Response.json({ message: "The list could not be read" }, { status: 500 })
const ask = (id: string, sessionID = "ses_old") => ({ id, sessionID, action: "edit", resources: ["a.ts"] })
const form = (id: string, sessionID = "ses_old") => ({ id, sessionID, title: "Pick one", fields: [] })
const asked = (id: string, sessionID = "ses_old"): Sent => ["permission.asked", ask(id, sessionID)]
const posed = (id: string, sessionID = "ses_old"): Sent => ["form.created", { sessionID, form: form(id, sessionID) }]

async function asking(options: {
  // The first history read: answered with these messages, failed, or never answered.
  readonly history: ReadonlyArray<unknown> | "fails" | "stalls"
  // The first read of the session itself is never answered, and the first history read is answered at once.
  readonly session?: "stalls"
  readonly final?: ReadonlyArray<unknown>
  readonly requests?: () => Response | Promise<Response>
  readonly forms?: () => Response | Promise<Response>
  readonly wait?: typeof limits
  // A server older than workspace trust: its trust route answers 404.
  readonly trust?: "old"
  // The read of `ses_child` waits until `child.release` is resolved, and `child.reached` says it came.
  readonly child?: "held"
}) {
  const reached = Promise.withResolvers<void>()
  const held = Promise.withResolvers<void>()
  const child = { reached: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }
  const streams: ReadableStreamDefaultController<Uint8Array>[] = []
  const probes = new Map<string, () => void>()
  const loads = { count: 0, sessions: 0 }
  const posts: string[] = []
  // The pending lists the chat read, in order.
  const listed: string[] = []
  const lists = { requests: options.requests ?? none, forms: options.forms ?? none }
  // Resolved on dispose, so that no list read is left waiting.
  const holds: Array<() => void> = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/event")
        return new Response(new ReadableStream<Uint8Array>({ start: (stream) => void streams.push(stream) }), {
          headers: { "content-type": "text/event-stream" },
        })
      const probe = probes.get(url.pathname)
      if (probe) {
        probe()
        return new Response("not found", { status: 404 })
      }
      if (url.pathname === "/api/location/trust")
        return options.trust === "old"
          ? new Response("not found", { status: 404 })
          : Response.json({ directory: "/tmp/none", trusted: true, persistent: true, withheld: [] })
      if (url.pathname === "/api/permission/request" || url.pathname === "/api/form") listed.push(url.pathname)
      if (url.pathname === "/api/permission/request") return lists.requests()
      if (url.pathname === "/api/form") return lists.forms()
      if (request.method === "POST") {
        posts.push(url.pathname)
        if (url.pathname.endsWith("/prompt")) return Response.json(admitted)
        return new Response(null, { status: 204 })
      }
      const id = url.pathname.split("/")[3]
      if (url.pathname === `/api/session/${id}`) {
        if (id === "ses_old" && options.session === "stalls" && loads.sessions++ === 0) await held.promise
        if (id === "ses_child" && options.child === "held") {
          child.reached.resolve()
          await child.release.promise
        }
        return Response.json({ data: { id, title: "Running", ...(id === "ses_child" && { parentID: "ses_old" }) } })
      }
      if (url.pathname === `/api/session/${id}/permission-mode`)
        return Response.json({ data: { mode: "default", allow_bypass: false, available: ["default", "plan"] } })
      if (url.pathname !== `/api/session/${id}/message`) return new Response("not found", { status: 404 })
      if (loads.count++ > 0) return Response.json({ data: options.final ?? [], cursor: {} })
      reached.resolve()
      if (options.session !== "stalls") await held.promise
      if (options.history === "fails") return new Response("no", { status: 500 })
      return Response.json({ data: options.history, cursor: {} })
    },
  })
  const items = new Map<string, Item>()
  const forms: string[] = []
  const logs: string[] = []
  const history: boolean[] = []
  const views: ModeView[] = []
  const controller = new Controller(
    Orbit.make({ baseUrl: `http://127.0.0.1:${server.port}` }),
    "/tmp/none",
    (update) => {
      if (update.type === "item") items.set(update.item.id, update.item)
      if (update.type === "remove") items.delete(update.id)
      if (update.type === "form") forms.push(update.form.id)
      if (update.type === "log") logs.push(update.text)
      if (update.type === "history") history.push(update.failed)
      if (update.type === "mode") views.push(update.view)
    },
    () => Promise.resolve("later"),
    options.wait ?? { ...limits, read: 30_000, trust: 30_000, grant: 30_000 },
  )
  opened.push(controller)
  const until = async (done: () => boolean) => {
    const deadline = Date.now() + 8000
    while (!done() && Date.now() < deadline) await Bun.sleep(10)
    expect(done()).toBe(true)
  }
  await until(() => streams.length > 0)
  const send = (sent: Sent) => {
    const payload = { id: sent[2] ?? `evt_${count++}`, type: sent[0], created: sent[3] ?? begun }
    const data = { sessionID: "ses_old", ...sent[1] }
    streams.at(-1)?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ ...payload, data })}\n\n`))
  }
  // As in the table above: the chat's question about a session it does not know marks that it took every event before.
  const settle = async () => {
    const id = `ses_probe${count++}`
    const probed = Promise.withResolvers<void>()
    probes.set(`/api/session/${id}`, probed.resolve)
    send(["session.renamed", { sessionID: id, title: "probe" }])
    await probed.promise
  }
  return {
    controller,
    forms,
    logs,
    history,
    views,
    posts,
    lists,
    listed,
    child,
    streams,
    send,
    settle,
    until,
    drawn: () =>
      [...items.values()].flatMap((item) =>
        item.type === "text" || item.type === "note" ? [`${item.type}:${item.text}`] : [],
      ),
    cards: () =>
      Object.fromEntries(
        [...items.values()].flatMap((item) => (item.type === "permission" ? [[item.id, item.status] as const] : [])),
      ),
    // Opens `ses_old`, sends `during` while its first history read is held, then lets that read answer.
    async open(during: ReadonlyArray<Sent> = []) {
      const opening = controller.open("ses_old").then(
        () => "opened",
        () => "failed",
      )
      await reached.promise
      during.forEach(send)
      await settle()
      held.resolve()
      return opening
    },
    // Holds the answers of the next reads of both pending lists until `release` is resolved; `reached` says both were
    // asked for.
    holdLists() {
      const gate = { reached: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }
      const asked = { count: 0 }
      holds.push(gate.release.resolve)
      const hold = (answer: () => Response | Promise<Response>) => async () => {
        if (++asked.count === 2) gate.reached.resolve()
        await gate.release.promise
        return answer()
      }
      lists.requests = hold(lists.requests)
      lists.forms = hold(lists.forms)
      return gate
    },
    [Symbol.asyncDispose]: async () => {
      controller.dispose()
      held.resolve()
      child.release.resolve()
      holds.forEach((release) => release())
      await server.stop(true)
    },
  }
}

// Mutations: hold a question while the history loads, as the session's other events are, and rows 1 and 2 draw nothing;
// read no pending list after a load that fails, or after one that loads, and rows 3 and 4 draw nothing; drop the check
// that a listed question belongs to this chat, and rows 3 and 4 draw `per_3`; draw a listed question over the card drawn
// already, and row 5 shows it pending again; ask a listed form again, or one that settled, and rows 6 and 7 ask it; draw
// a listed ask that settled, and rows 8 and 9 draw it pending; take a list's entries unchecked, and row 10 fails the
// open; drop any one check of `isRequest` or `isForm` (each entry of row 10 that is not a question fails exactly one),
// and row 10 draws or asks that entry, or fails the open; refuse a field without options or an option without a
// description, and row 10 does not ask `form_2`; leave out the log line of a list that is not one, and row 11 logs
// nothing.
const questionRows: ReadonlyArray<{
  readonly name: string
  readonly history: ReadonlyArray<unknown> | "fails"
  readonly during: ReadonlyArray<Sent>
  readonly requests?: () => Response
  readonly forms?: () => Response
  readonly cards: Record<string, string>
  readonly asked: ReadonlyArray<string>
  readonly logs: number
}> = [
  {
    name: "an ask of the session and one of a subagent during a load that fails are drawn, though both lists fail",
    history: "fails",
    during: [asked("per_1"), asked("per_2", "ses_child")],
    requests: broken,
    forms: broken,
    cards: { per_1: "pending", per_2: "pending" },
    asked: [],
    logs: 2,
  },
  {
    name: "a subagent's form during a load that fails is asked",
    history: "fails",
    during: [posed("form_1", "ses_child")],
    cards: {},
    asked: ["form_1"],
    logs: 0,
  },
  {
    name: "the questions asked before the chat opened are read from the lists after a load that fails",
    history: "fails",
    during: [],
    requests: listing(ask("per_1"), ask("per_2", "ses_child"), ask("per_3", "ses_other")),
    forms: listing(form("form_1", "ses_child"), form("form_2", "ses_other")),
    cards: { per_1: "pending", per_2: "pending" },
    asked: ["form_1"],
    logs: 0,
  },
  {
    name: "the questions asked before the chat opened are read from the lists after a load",
    history: [],
    during: [],
    requests: listing(ask("per_1"), ask("per_2", "ses_child"), ask("per_3", "ses_other")),
    forms: listing(form("form_1", "ses_child"), form("form_2", "ses_other")),
    cards: { per_1: "pending", per_2: "pending" },
    asked: ["form_1"],
    logs: 0,
  },
  {
    name: "an ask answered during the load stays answered when a list read before the answer still names it",
    history: [],
    during: [asked("per_1"), ["permission.replied", { requestID: "per_1", reply: "once" }]],
    requests: listing(ask("per_1")),
    cards: { per_1: "once" },
    asked: [],
    logs: 0,
  },
  {
    name: "a form asked live is not asked again when the list names it",
    history: "fails",
    during: [posed("form_1")],
    forms: listing(form("form_1")),
    cards: {},
    asked: ["form_1"],
    logs: 0,
  },
  {
    name: "a form answered elsewhere is not asked when a list read before the answer still names it",
    history: [],
    during: [["form.replied", { id: "form_1", answer: {} }]],
    forms: listing(form("form_1")),
    cards: {},
    asked: [],
    logs: 0,
  },
  {
    name: "an ask answered elsewhere is not drawn when a list read before the answer still names it",
    history: [],
    during: [["permission.replied", { requestID: "per_1", reply: "once" }]],
    requests: listing(ask("per_1")),
    cards: {},
    asked: [],
    logs: 0,
  },
  {
    name: "a subagent's ask closed elsewhere is not drawn when a list read before that still names it",
    history: [],
    during: [["permission.replied", { sessionID: "ses_child", requestID: "per_2", reply: "reject" }]],
    requests: listing(ask("per_2", "ses_child")),
    cards: {},
    asked: [],
    logs: 0,
  },
  {
    name: "an entry of a list that is not a question costs only itself",
    history: [],
    during: [],
    requests: listing(
      null,
      "per_10",
      { id: 7 },
      { ...ask("per_11"), id: 11 },
      { ...ask("per_12"), sessionID: ["ses_child"] },
      { ...ask("per_13"), action: 13 },
      { ...ask("per_9"), resources: "a.ts" },
      { ...ask("per_7"), resources: [3] },
      { ...ask("per_14"), save: "always" },
      { ...ask("per_8"), metadata: null },
      { ...ask("per_15"), metadata: "files" },
      ask("per_1"),
      { ...ask("per_2"), save: [{ action: "edit" }], metadata: {} },
    ),
    forms: listing(
      null,
      "form_10",
      { ...form("form_11"), id: 11 },
      { ...form("form_12"), sessionID: ["ses_child"] },
      { ...form("form_7"), title: undefined },
      { ...form("form_13"), fields: "pick" },
      { ...form("form_14"), fields: [null] },
      { ...form("form_9"), fields: [{ key: 1 }] },
      { ...form("form_15"), fields: [{ key: "pick", title: 15 }] },
      { ...form("form_16"), fields: [{ key: "pick", description: 16 }] },
      { ...form("form_17"), fields: [{ key: "pick", options: "a" }] },
      { ...form("form_6"), fields: [{ key: "pick", options: [null] }] },
      { ...form("form_8"), fields: [{ key: "pick", options: [{ value: "a" }] }] },
      { ...form("form_18"), fields: [{ key: "pick", options: [{ value: "a", label: "A", description: 18 }] }] },
      form("form_1"),
      {
        ...form("form_2"),
        fields: [
          { key: "note", title: "Note", description: "Anything else" },
          {
            key: "pick",
            options: [
              { value: "a", label: "A", description: "The first" },
              { value: "b", label: "B" },
            ],
          },
        ],
      },
    ),
    cards: { per_1: "pending", per_2: "pending" },
    asked: ["form_1", "form_2"],
    logs: 0,
  },
  {
    name: "a list that is not a list costs one log line",
    history: [],
    during: [],
    requests: () => Response.json({ data: "per_1" }),
    forms: () => Response.json({}),
    cards: {},
    asked: [],
    logs: 2,
  },
]
test.each(questionRows)("questions around a history load: $name", async (row) => {
  await using chat = await asking({ history: row.history, requests: row.requests, forms: row.forms })
  expect(await chat.open(row.during)).toBe(row.history === "fails" ? "failed" : "opened")
  expect(chat.cards() as Record<string, string>).toEqual(row.cards)
  expect(chat.forms).toEqual([...row.asked])
  expect(chat.logs.filter((line) => line.startsWith("could not read the pending "))).toHaveLength(row.logs)
})

// clients-ux-21 part 4, round 7 (coordinator addendum of 12 Dec): a question that settles anywhere, asks and forms alike,
// is not drawn or asked from a pending list that still names it, whichever read hands the list on and wherever the
// settle lands in that read. The settle comes while the history read is held, before the lists are read (`load`); while
// both list reads are held (`read`); after they answered, while their entries are matched to the chat, which holds the
// lookup of `ses_child` (`match`, for the session's own questions: a subagent's settle waits on that same lookup); or
// after they were drawn (`after`, for asks, whose card the settle then marks). Each list also names a question that did
// not settle, which is drawn or asked. Mutations: draw a listed ask that settled, and every ask row but the `after` ones
// draws it pending; the same for forms, and every form row asks it; record a reply only for a card drawn, and every ask
// row but the `after` ones fails; check what settled before the lookups, and every `match` row draws or asks it.
const settledKinds: ReadonlyArray<{
  readonly kind: string
  readonly question: ReturnType<typeof ask> | ReturnType<typeof form>
  readonly control: ReturnType<typeof ask> | ReturnType<typeof form>
  readonly settles: ReadonlyArray<Sent>
}> = [
  {
    kind: "an ask of the session",
    question: ask("per_1"),
    control: ask("per_9"),
    settles: (["once", "always", "reject"] as const).map(
      (reply): Sent => ["permission.replied", { requestID: "per_1", reply }],
    ),
  },
  {
    kind: "an ask of a subagent",
    question: ask("per_1", "ses_child"),
    control: ask("per_9", "ses_child"),
    settles: (["reject", "once", "always"] as const).map(
      (reply): Sent => ["permission.replied", { sessionID: "ses_child", requestID: "per_1", reply }],
    ),
  },
  {
    kind: "a form of the session",
    question: form("form_1"),
    control: form("form_9"),
    settles: [
      ["form.replied", { id: "form_1", answer: {} }],
      ["form.cancelled", { id: "form_1" }],
    ],
  },
  {
    kind: "a form of a subagent",
    question: form("form_1", "ses_child"),
    control: form("form_9", "ses_child"),
    settles: [
      ["form.cancelled", { sessionID: "ses_child", id: "form_1" }],
      ["form.replied", { sessionID: "ses_child", id: "form_1", answer: {} }],
    ],
  },
]
const settledRows = (["open", "failed", "retry", "reconnect"] as const).flatMap((entry) =>
  settledKinds.flatMap((kind) =>
    (["load", "read", "match", "after"] as const)
      .filter(
        (when) =>
          (when !== "load" || entry === "open" || entry === "failed") &&
          (when !== "match" || kind.question.sessionID === "ses_old") &&
          (when !== "after" || kind.question.id.startsWith("per_")),
      )
      .map((when, index) => {
        const settle = kind.settles[index % kind.settles.length]!
        const asks = kind.question.id.startsWith("per_")
        // A `match` row's other question is a subagent's, whose lookup the row holds.
        const control = when === "match" ? { ...kind.control, sessionID: "ses_child" } : kind.control
        return {
          name: `${kind.kind}, ${settle[0]} ${String(settle[1].reply ?? "")}`.trimEnd(),
          entry,
          when,
          settle,
          requests: asks ? [kind.question, control] : [],
          forms: asks ? [] : [kind.question, control],
          cards: asks
            ? { ...(when === "after" && { per_1: String(settle[1].reply) }), per_9: "pending" }
            : ({} as Record<string, string>),
          asked: asks ? [] : ["form_9"],
        }
      }),
  ),
)
test.each(settledRows)("a question settled at $when of the $entry list read is left out: $name", async (row) => {
  await using chat = await asking({
    history: row.entry === "failed" || row.entry === "retry" ? "fails" : [],
    child: row.when === "match" ? "held" : undefined,
  })
  const lists = () => {
    chat.lists.requests = listing(...row.requests)
    chat.lists.forms = listing(...row.forms)
    return row.when === "read" ? chat.holdLists() : undefined
  }
  const drawn = () => chat.cards().per_9 === "pending" || chat.forms.includes("form_9")
  // Lands the settle at the row's point of the list read that `reading` makes, and waits until that read drew its lists.
  const land = async (reading: Promise<unknown>, gate: ReturnType<typeof lists>) => {
    if (gate) await gate.reached.promise
    if (row.when === "match") await chat.child.reached.promise
    if (row.when === "after") await chat.until(drawn)
    chat.send(row.settle)
    await chat.settle()
    gate?.release.resolve()
    chat.child.release.resolve()
    await reading
    await chat.until(drawn)
    await chat.settle()
  }
  if (row.entry === "open" || row.entry === "failed") {
    const gate = lists()
    const outcome = row.entry === "open" ? "opened" : "failed"
    if (row.when === "load") expect(await chat.open([row.settle])).toBe(outcome)
    if (row.when !== "load") await land(chat.open(), gate)
  }
  if (row.entry === "retry") {
    expect(await chat.open()).toBe("failed")
    const gate = lists()
    await land(chat.controller.retryMode(), gate)
    expect(chat.history).toEqual([true, false])
  }
  if (row.entry === "reconnect") {
    expect(await chat.open()).toBe("opened")
    chat.send(["server.connected", {}])
    await chat.until(() => chat.controller["stream"] === "open")
    const gate = lists()
    chat.streams[0]?.close()
    await chat.until(() => chat.streams.length > 1)
    chat.send(["server.connected", {}])
    await land(Promise.resolve(), gate)
  }
  expect(chat.cards() as Record<string, string>).toEqual(row.cards)
  expect(chat.forms).toEqual([...row.asked])
})

// Class 7: a server older than workspace trust has not said it is new enough, so the chat reads no pending list of the
// folder, as for every call that boots the folder's location, and draws nothing from one. Mutation: read the lists all
// the same, and `per_1` and `form_1` are drawn.
test("a server older than workspace trust is read no pending list", async () => {
  await using chat = await asking({
    history: [],
    trust: "old",
    requests: listing(ask("per_1")),
    forms: listing(form("form_1")),
  })
  expect(await chat.open()).toBe("opened")
  expect(chat.listed).toEqual([])
  expect(chat.cards()).toEqual({})
  expect(chat.forms).toEqual([])
})

// The lists answer while the chat looks up whether their questions belong to it, and the chat starts over before that
// answer comes: the questions were the earlier chat's, so none is drawn or asked. Forced: the read of the subagent's
// session is held until the chat has started over, while the opened session's own ask was already known to be its.
// Mutation: drop the check that the chat still shows the session, and `per_1` is drawn in the new chat.
test("pending lists that answer after the chat started over draw nothing", async () => {
  await using chat = await asking({
    history: [],
    child: "held",
    requests: listing(ask("per_1")),
    forms: listing(form("form_1", "ses_child")),
  })
  const opening = chat.open()
  await chat.child.reached.promise
  chat.controller.reset()
  chat.child.release.resolve()
  expect(await opening).toBe("opened")
  expect(chat.listed.toSorted()).toEqual(["/api/form", "/api/permission/request"])
  expect(chat.cards()).toEqual({})
  expect(chat.forms).toEqual([])
})

// The ask a subagent sent during a load that failed is answered from its card, for the subagent's session, and the
// server's answer marks the card answered. Mutation: hold the ask with the session's other events, and there is no card
// to answer.
test("an ask drawn during a load that fails is answered from its card", async () => {
  await using chat = await asking({ history: "fails" })
  expect(await chat.open([asked("per_2", "ses_child")])).toBe("failed")
  expect(await chat.controller.reply("per_2", "once")).toBe("sent")
  expect(chat.posts).toEqual(["/api/session/ses_child/permission/per_2/reply"])
  chat.send(["permission.replied", { sessionID: "ses_child", requestID: "per_2", reply: "once" }])
  await chat.settle()
  expect(chat.cards()).toEqual({ per_2: "once" })
})

// Nothing is sent to a session whose history did not load, since its reply could not be drawn: the composer is told,
// and a message sent all the same is one note with its text, and no prompt goes out. Once the retry loads the session
// the composer is told again, the message goes, and its reply is drawn. Mutation: drop the check in `send`, and the
// prompt goes to the session that did not load.
test("a session whose history did not load is sent nothing until its retry loads it", async () => {
  await using chat = await asking({ history: "fails", final: [reply("msg_0", spoken("Earlier."))] })
  expect(await chat.open()).toBe("failed")
  expect(chat.history).toEqual([true])
  await chat.controller.send("hello")
  expect(chat.posts).toEqual([])
  expect(chat.drawn()).toEqual([
    `note:This session's history did not load, so the message was not sent: its reply could not be shown. Click “Mode not read ↻” to load the session again, then send it again: "hello"`,
  ])
  await chat.controller.retryMode()
  expect(chat.history).toEqual([true, false])
  await chat.controller.send("hello")
  expect(chat.posts).toEqual(["/api/session/ses_old/prompt"])
  chat.send(["session.text.started", { assistantMessageID: "msg_a", ordinal: 0 }])
  chat.send(["session.text.ended", { assistantMessageID: "msg_a", ordinal: 0, text: "The reply." }])
  await chat.settle()
  expect(chat.drawn().slice(1)).toEqual(["text:Earlier.", "text:The reply."])
})

// Starting over after a load that failed tells the composer it sends again, to the new session it starts. Mutation: tell
// the composer only when a load succeeds, and it stays shut.
test("starting over after a load that failed lets the composer send again", async () => {
  await using chat = await asking({ history: "fails" })
  expect(await chat.open()).toBe("failed")
  chat.controller.reset()
  expect(chat.history).toEqual([true, false])
})

// A load whose history, or whose session, does not come in time is a load that failed: the button shows the error and
// the composer is told. The events that arrived meanwhile wait, and the retry folds them on top of the history it loads.
// The read limit is short for the held read and long for the retry. Mutations: read either without the limit, and the
// open does not end; drop the events that waited, and the retry draws only the text that came after it.
test.each([
  { name: "history", history: "stalls" as const },
  { name: "session", history: [reply("msg_1", spoken(""))], session: "stalls" as const },
])("a $name read that stalls times out to the error, and the retry folds the events that waited", async (row) => {
  const wait = { ...limits, read: 300, trust: 300, grant: 30_000 }
  await using chat = await asking({ ...row, final: [reply("msg_1", spoken(""))], wait })
  const opening = chat.controller.open("ses_old").then(
    () => "opened",
    () => "failed",
  )
  expect(await Promise.race([opening, Bun.sleep(8000).then(() => "still loading")])).toBe("failed")
  expect(chat.history).toEqual([true])
  expect(chat.views.at(-1)).toBe("failed")
  chat.send(piece("msg_1", "Hel"))
  await chat.settle()
  expect(chat.drawn()).toEqual([])
  wait.read = 30_000
  await chat.controller.retryMode()
  chat.send(piece("msg_1", "lo."))
  await chat.settle()
  expect(chat.drawn()).toEqual(["text:Hello."])
})

// The events that wait for a session's history are kept up to `heldEvents`, the oldest going first, and the next load
// draws the session from its history, which shows the events that went. Mutation: keep every event, and more than
// `heldEvents` wait.
test("past the bound the oldest held events go, and the next load draws the session from its history", async () => {
  const words = Array.from({ length: heldEvents + 5 }, (_, index) => `w${index} `)
  await using chat = await asking({ history: "fails", final: [reply("msg_1", spoken(words.join("")))] })
  expect(await chat.open([step("msg_1"), starts("msg_1")])).toBe("failed")
  words.forEach((word) => chat.send(piece("msg_1", word)))
  chat.send(ends("msg_1", words.join("")))
  await chat.settle()
  expect(chat.controller["loading"]?.events).toHaveLength(heldEvents)
  expect(chat.controller["loading"]?.events[0]?.type).toBe("session.text.delta")
  await chat.controller.retryMode()
  expect(chat.drawn()).toEqual([`text:${words.join("")}`])
})

// A question asked while the stream was down is read from the pending lists once it connects again. Mutation: read no
// list on reconnect, and there is no card and no form.
test("a question asked while the stream was down is drawn once it connects again", async () => {
  await using chat = await asking({ history: [] })
  expect(await chat.open()).toBe("opened")
  chat.send(["server.connected", {}])
  await chat.until(() => chat.controller["stream"] === "open")
  chat.lists.requests = listing(ask("per_1", "ses_child"))
  chat.lists.forms = listing(form("form_1", "ses_child"))
  chat.streams[0]?.close()
  await chat.until(() => chat.streams.length > 1)
  chat.send(["server.connected", {}])
  await chat.until(() => chat.cards().per_1 === "pending" && chat.forms.length === 1)
  expect(chat.forms).toEqual(["form_1"])
})
