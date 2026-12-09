import { afterEach, expect, test } from "bun:test"
import { Orbit } from "@orbit/client"
import type { OrbitEvent } from "@orbit/client"
import { Controller } from "../src/controller"
import type { Item, ModeView } from "../src/protocol"

// The controller folds events into chat items; these feed it the events of a run directly. The client points at a port
// nothing listens on, so no server is involved.
const session = "ses_recovery"
let count = 0

const opened: Controller[] = []

// A failed expect must not leave a reconnect loop running.
afterEach(() => {
  for (const controller of opened.splice(0)) controller.dispose()
})

function chat(baseUrl = "http://127.0.0.1:9") {
  const items = new Map<string, Item>()
  const controller = new Controller(
    Orbit.make({ baseUrl }),
    "/tmp/none",
    (update) => {
      if (update.type === "item") items.set(update.item.id, update.item)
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
  return { controller, send, notes }
}

const failure = { error: { type: "unknown", message: "The provider response ended unexpectedly." } }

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

// clients-ux-21 T4, row 6 (class 7): a server older than the mode routes answers their read with 404, and one that fails
// or answers with something that is not a mode state says nothing about the mode either. Each leaves the view `unknown`,
// which the webview draws as a disabled button, and never a mode that reads as default. Control: a server with the route
// gives the state it answers.
test.each([
  ["without the route", () => new Response("not found", { status: 404 }), "unknown"],
  ["that fails the read", () => new Response("broken", { status: 500 }), "unknown"],
  ["that answers no state", () => Response.json({ data: { mode: "default" } }), "unknown"],
  ["that answers nothing", () => Response.json({ data: null }), "unknown"],
  [
    "that leaves out the modes on offer",
    () => Response.json({ data: { mode: "default", allow_bypass: false, unavailable: [] } }),
    "unknown",
  ],
  [
    "that leaves out allow_bypass",
    () => Response.json({ data: { mode: "plan", available: ["default", "plan"], unavailable: [] } }),
    "unknown",
  ],
  [
    "that names a mode the chat does not know",
    () => Response.json({ data: { mode: "sideways", allow_bypass: false, available: ["default"], unavailable: [] } }),
    "unknown",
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
      expected === "unknown" ? 1 : 0,
    )
  } finally {
    await server.stop(true)
  }
})

// Class 7: a server older than workspace trust (its trust route answers 404) has not said it is new enough, so the chat
// asks it nothing that names the session about the mode. Opening a session and choosing a mode send no mode request, the
// view is `unknown`, and neither makes a note or a log line. Control: the row "with the route" above reads the mode.
test("a server older than workspace trust is asked nothing about the mode", async () => {
  const asked: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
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
    await controller.open("ses_old")
    expect(views.at(-1)).toBe("unknown")
    await controller.setMode("plan")
    expect(views.at(-1)).toBe("unknown")
    expect(asked).toEqual([])
    expect(notes).toEqual([])
    expect(logs.filter((text) => text.includes("permission mode"))).toEqual([])
  } finally {
    await server.stop(true)
  }
})

// Class 7, a timeout: a mode read or change that the server never answers ends at the chat's time limit. A held read
// leaves the view `unknown` with one log line; a held change is one error note, and the mode is read again. Each row holds
// one request until the test ends; the other is answered. The limits are generous until the folder's trust is answered,
// and then only the held request's limit is cut short, so a slow trust read or answered read never times out.
test.each(["GET", "POST"] as const)("a mode %s the server holds ends at its time limit", async (held) => {
  const release = Promise.withResolvers<void>()
  const answered = Promise.withResolvers<void>()
  const wait = { read: 10_000, grant: 10_000 }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/location/trust")
        return Response.json({ directory: "/tmp/none", trusted: true, persistent: true, withheld: [] })
      if (url.pathname === "/api/session/ses_old") return Response.json({ data: { id: "ses_old", title: "Earlier" } })
      if (url.pathname === "/api/session/ses_old/message") return Response.json({ data: [], cursor: {} })
      if (url.pathname !== "/api/session/ses_old/permission-mode") return new Response("not found", { status: 404 })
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
    if (held === "GET") wait.read = 200
    if (held === "POST") wait.grant = 200
    await controller.open("ses_old")
    if (held === "GET") {
      expect(views.at(-1)).toBe("unknown")
      expect(logs.filter((text) => text.startsWith("could not read the permission mode"))).toHaveLength(1)
      return
    }
    await controller.setMode("plan")
    expect(notes).toEqual([expect.stringMatching(/^The permission mode was not changed: /)])
    expect(views.at(-1)).toMatchObject({ mode: "default" })
  } finally {
    release.resolve()
    await server.stop(true)
  }
})

// A reload of the config before the chat has a session reads no mode: there is no session to ask about, and the view
// stays on the mode the create will ask for. The trust read that the same reload makes is the control that it happened.
test("a reload of the config before the first session asks nothing about the mode", async () => {
  const trustReads = { count: 0 }
  const asked: string[] = []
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
      if (url.pathname !== "/api/event") return new Response("not found", { status: 404 })
      return new Response(
        new ReadableStream({
          start(stream) {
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
  try {
    const deadline = Date.now() + 5000
    while (trustReads.count < 2 && Date.now() < deadline) await Bun.sleep(20)
    expect(trustReads.count).toBeGreaterThanOrEqual(2)
    await Bun.sleep(300)
    expect(asked).toEqual([])
    expect(views).toEqual([
      { mode: "default", available: ["default", "accept-edits", "plan", "dont-ask"], allowBypass: false },
    ])
  } finally {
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
      return view === "unknown" ? view : view?.mode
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
// the person starts a new session, and the view stays on the new session's mode.
test("a mode read for a session the chat has left is not shown", async () => {
  const asked = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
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
    const opening = controller.open("ses_old")
    await asked.promise
    controller.reset()
    release.resolve()
    await opening
    expect(views.at(-1)).toEqual({
      mode: "default",
      available: ["default", "accept-edits", "plan", "dont-ask"],
      allowBypass: false,
    })
    expect(views.map((view) => (view === "unknown" ? view : view.mode))).not.toContain("plan")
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
    const accepted = () => views.filter((view) => view !== "unknown" && view.mode === "accept-edits").length
    const deadline = Date.now() + 5000
    while ((state.reads < 2 || accepted() < 2) && Date.now() < deadline) await Bun.sleep(20)
    expect(state.reads).toBe(2)
    expect(views.at(-1)).toMatchObject({ mode: "accept-edits" })
  } finally {
    await server.stop(true)
  }
})
