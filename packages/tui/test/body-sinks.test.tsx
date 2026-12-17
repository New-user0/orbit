import { expect, setDefaultTimeout, test } from "bun:test"
import { createTestRendererTimed } from "./fixture/render"
import { Effect, FileSystem } from "effect"
import { Global } from "@orbit/util/global"
import { createEventStream, createFetch, directory, json, type FetchHandler } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"
import { normalizePath } from "../src/util/path"
import { TUI_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

setDefaultTimeout(TUI_STALL_LIMIT)

// What a model, a tool or a stored prompt can put into a message body: a set-title sequence and a right-to-left override.
const hostile = "a\u001b]0;pwn\u0007b\u202ec"
const written = "a\\x1b]0;pwn\\x07b\\u{202e}c"

// An agent name is title-cased before it is written out, so the letters around the controls are fixed.
const agentHostile = "gen\u001b[2Kral"

// Program output goes through strip-ansi first, which removes whole sequences. What it leaves is a lone ESC, BEL and BS,
// which is what a hostile program can still put on the screen.
const leftover = "a\u0007b\u0008c\u001b\u202ed"
const leftoverWritten = "a\\x07b\\x08c\\x1b\\u{202e}d"

// A key of a tool's input is chosen by the model as freely as its values (FU-M2-117).
const keyHostile = "k\u001b[2Kx"
const keyWritten = "k\\x1b[2Kx"

const session = {
  id: "ses_sinks",
  title: "Body sinks",
  projectID: "project",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}

function tool(name: string, state: Record<string, unknown>) {
  return {
    id: `assistant-${name}`,
    type: "assistant",
    agent: "build",
    model: { providerID: "test", id: "test" },
    content: [
      {
        type: "tool",
        id: `call-${name}`,
        name,
        state: { status: "completed", input: {}, content: [], metadata: {}, ...state },
        time: { created: 1, completed: 2 },
      },
    ],
    time: { created: 1, completed: 2 },
  }
}

const user = { id: "user-0", type: "user", text: "Run it", time: { created: 0 } }

function assistant(content: unknown[], extra: Record<string, unknown> = {}) {
  return {
    id: "assistant-0",
    type: "assistant",
    agent: "build",
    model: { providerID: "test", id: "test" },
    content,
    time: { created: 1, completed: 2 },
    ...extra,
  }
}

type App = Awaited<ReturnType<typeof createTestRendererTimed>> & { events: ReturnType<typeof createEventStream> }

// Click the first place `needle` is drawn.
async function click(app: App, needle: string) {
  const lines = app.captureCharFrame().split("\n")
  const y = lines.findIndex((line) => line.includes(needle))
  if (y < 0) throw new Error(`${needle} is not on the screen`)
  await app.mockMouse.click(lines[y].indexOf(needle) + 1, y)
}

// Each row is one place a body is drawn. `show` is what the screen must contain; the raw ESC must never reach it.
const rows: {
  sink: string
  messages: unknown[]
  inbox?: unknown[]
  show: string[]
  act?: (app: App, text: string) => Promise<void>
}[] = [
  {
    sink: "question answers",
    messages: [
      user,
      tool("question", { input: { questions: [{ question: "Which?" }] }, metadata: { answers: [[hostile]] } }),
    ],
    show: [written],
  },
  {
    sink: "plan dock",
    messages: [
      user,
      tool("todo", { input: { todos: [{ content: hostile, status: "pending" }] } }),
    ],
    show: [written],
  },
  {
    sink: "shell completion notice",
    messages: [
      user,
      {
        id: "notice-0",
        type: "synthetic",
        text: "Shell finished",
        description: hostile,
        metadata: { source: "shell", state: "completed", shellID: "shell-1" },
        time: { created: 3 },
      },
    ],
    show: [written],
  },
  {
    sink: "subagent completion notice",
    messages: [
      user,
      {
        id: "notice-0",
        type: "synthetic",
        text: "Subagent result",
        description: hostile,
        metadata: { source: "subagent", childID: "ses_child", agent: agentHostile, state: "completed" },
        time: { created: 3 },
      },
    ],
    show: [written, "Gen\\x1b[2Kral"],
  },
  {
    sink: "skill message",
    messages: [user, { id: "skill-0", type: "skill", name: hostile, time: { created: 3 } }],
    show: [written],
  },
  {
    sink: "skill tool",
    messages: [user, tool("skill", { input: { id: hostile } })],
    show: [written],
  },
  {
    sink: "read loaded path",
    messages: [user, tool("read", { input: { path: "a.ts" }, metadata: { loaded: [hostile] } })],
    show: [written],
  },
  {
    sink: "inline tool name and expanded error",
    messages: [user, tool("mcp_x" + hostile, { status: "error", error: { type: "unknown", message: `err ${hostile}` } })],
    act: async (app) => {
      await click(app, "mcp_x")
      await app.waitForVisualIdle()
    },
    show: [written, `err ${written}`],
  },
  {
    sink: "workflow card phase and agent",
    messages: [
      user,
      tool("workflow", {
        input: { description: hostile },
        metadata: {
          agents: [
            { sessionID: "ses_a", description: hostile, agent: "build", status: "running", phase: hostile },
          ],
        },
      }),
    ],
    show: [written],
  },
  {
    sink: "execute call summary",
    messages: [
      user,
      tool("execute", {
        input: { code: "x" },
        metadata: {
          toolCalls: [
            { tool: "t" + hostile, status: "completed" },
            { tool: "tcall", status: "completed", input: { [keyHostile]: 1 } },
          ],
        },
      }),
    ],
    // An expanded call draws each key of its input.
    act: async (app) => {
      await click(app, "tcall")
      await app.waitForFrame((frame) => /x: ?1/.test(frame))
      await app.waitForVisualIdle()
    },
    show: [written, `${keyWritten}: 1`],
  },
  {
    sink: "queued prompt dock",
    messages: [user],
    inbox: [{ id: "queued-0", type: "user", delivery: "queue", payload: { text: hostile }, time: { created: 5 } }],
    show: [written],
  },
  {
    sink: "user message",
    messages: [{ ...user, text: `Run it ${hostile}` }],
    show: [`Run it ${written}`],
  },
  {
    sink: "assistant text",
    messages: [user, assistant([{ type: "text", text: hostile }])],
    show: [written],
  },
  {
    sink: "reasoning",
    messages: [user, assistant([{ type: "reasoning", text: hostile, time: { created: 1, completed: 2 } }])],
    act: async (app) => {
      await click(app, "Thought")
      await app.waitForFrame((frame) => /enign|pwn/.test(frame))
      await app.waitForVisualIdle()
    },
    show: [written],
  },
  {
    sink: "compaction summary",
    messages: [user, { id: "compaction-0", type: "compaction", status: "completed", summary: hostile, time: { created: 3 } }],
    show: [written],
  },
  {
    sink: "assistant error line",
    messages: [user, assistant([], { error: { type: "unknown", message: hostile } })],
    show: [`Error: ${written}`],
  },
  {
    sink: "assistant retry line",
    messages: [
      user,
      assistant([], { retry: { attempt: 2, at: 9_999_999_999_999, error: { type: "unknown", message: hostile } } }),
    ],
    show: [written],
  },
  {
    sink: "shell message command and output",
    messages: [
      user,
      {
        id: "shell-0",
        type: "shell",
        shellID: "shell-1",
        command: `echo ${hostile}`,
        status: "completed",
        exit: 0,
        output: { output: `out ${leftover}` },
        time: { created: 3 },
      },
    ],
    show: [`echo ${written}`, `out ${leftoverWritten}`],
  },
  {
    sink: "shell tool command and output",
    messages: [
      user,
      tool("shell", { input: { command: `echo ${hostile}` }, content: [{ type: "text", text: `out ${leftover}` }] }),
    ],
    show: [`echo ${written}`, `out ${leftoverWritten}`],
  },
  {
    sink: "execute output",
    messages: [
      user,
      tool("execute", {
        status: "error",
        input: { code: "x" },
        error: { type: "unknown", message: "failed" },
        content: [{ type: "text", text: leftover }],
        metadata: { error: true },
      }),
    ],
    show: [leftoverWritten],
  },
  {
    sink: "generic tool summary and expanded output",
    messages: [
      user,
      tool("mcp_x", {
        input: { q: "query", [keyHostile]: 1 },
        content: [{ type: "text", text: `out ${leftover}` }],
      }),
      tool("mcp_y" + hostile, { input: { q: hostile } }),
    ],
    act: async (app, text) => {
      await click(app, "mcp_x")
      await app.waitForVisualIdle()
    },
    show: [`out ${leftoverWritten}`, `mcp_y${written}`, `${keyWritten}: 1`],
  },
  // A completed Write is drawn from the diff it recorded (what ran), not from the model's `content`: a new file shows its
  // whole text, a file that was there shows the diff.
  {
    sink: "write content",
    messages: [
      user,
      tool("write", {
        input: { path: "a.ts", content: "const a = 1" },
        metadata: {
          files: [
            {
              file: "a.ts",
              status: "added",
              patch: `--- a.ts\n+++ a.ts\n@@ -0,0 +1,1 @@\n+const a = "${hostile}"\n`,
              additions: 1,
              deletions: 0,
            },
          ],
        },
      }),
    ],
    show: [written],
  },
  {
    sink: "write diff",
    messages: [
      user,
      tool("write", {
        input: { path: "a.ts", content: "const a = 1" },
        metadata: {
          files: [
            {
              file: "a.ts",
              status: "modified",
              patch: `--- a.ts\n+++ a.ts\n@@ -1,1 +1,1 @@\n-const a = 0\n+const a = "${hostile}"\n`,
              additions: 1,
              deletions: 1,
            },
          ],
        },
      }),
    ],
    show: [written],
  },
  {
    sink: "block tool error",
    messages: [
      user,
      tool("shell", { status: "error", input: { command: "x" }, error: { type: "unknown", message: `err ${hostile}` } }),
    ],
    show: [`err ${written}`],
  },
  {
    sink: "edit diff, path and diagnostic",
    messages: [
      user,
      tool("edit", {
        input: { path: `a${hostile}.ts` },
        metadata: {
          files: [
            {
              file: `a${hostile}.ts`,
              type: "update",
              patch: `@@ -1 +1 @@\n-old\n+${hostile}`,
              additions: 1,
              deletions: 1,
            },
          ],
          diagnostics: {
            [normalizePath(`a${hostile}.ts`, process.platform)]: [
              { severity: 1, range: { start: { line: 0, character: 0 } }, message: `bad ${hostile}` },
            ],
          },
        },
      }),
    ],
    show: [`+ ${written}`, `a${written}.ts`, `bad ${written}`],
  },
  {
    sink: "patch diff and path",
    messages: [
      user,
      tool("apply_patch", {
        input: { patchText: "*** Begin Patch" },
        metadata: {
          files: [
            {
              file: `b${hostile}.ts`,
              type: "update",
              patch: `@@ -1 +1 @@\n-old\n+${hostile}`,
              additions: 1,
              deletions: 1,
            },
          ],
        },
      }),
    ],
    show: [`+ ${written}`, `b${written}.ts`],
  },
  {
    sink: "question text",
    messages: [user, tool("question", { input: { questions: [{ question: hostile }] }, metadata: { answers: [["x"]] } })],
    show: [written],
  },
  {
    sink: "Session failed toast",
    messages: [user],
    act: async (app, text) => {
      app.events.emit({
        id: "evt_failed",
        created: 2,
        type: "session.execution.failed",
        durable: { aggregateID: session.id, seq: 1, version: 1 },
        data: { sessionID: session.id, error: { type: "unknown", message: text } },
      })
      await app.waitForFrame((frame) => frame.includes("Session failed"))
    },
    show: [written],
  },
  {
    sink: "queued prompts dialog",
    messages: [user],
    inbox: [{ id: "queued-0", type: "user", delivery: "queue", payload: { text: hostile }, time: { created: 5 } }],
    act: async (app, text) => {
      await click(app, "1 queued")
      await app.waitForFrame((frame) => frame.includes("Queued prompts"))
    },
    show: [written, "Queued prompts"],
  },
]

type Setup = {
  /** The session the screen opens, and the other sessions the server lists. */
  session?: typeof session
  others?: unknown[]
  config?: Record<string, unknown>
  fetch?: FetchHandler
  /**
   * Draw with the renderer's guard, as the product does. The rows of a sink's own escaping draw without it, since the
   * guard would write the same characters out in that escape's place.
   */
  guard?: true
}

async function screen(
  messages: unknown[],
  inbox: unknown[] = [],
  act?: (app: App, text: string) => Promise<void>,
  text = hostile,
  until?: string,
  options: Setup = {},
) {
  const opened = options.session ?? session
  await using state = await tmpdir()
  const setup = await createTestRendererTimed({ width: 110, height: 40, useThread: false, kittyKeyboard: true })
  setup.renderer.start()
  const events = createEventStream()
  const calls = createFetch(async (url, request) => {
    const answer = await options.fetch?.(url, request)
    if (answer) return answer
    if (url.pathname === "/api/session") return json({ data: [opened, ...(options.others ?? [])], cursor: {} })
    if (url.pathname === `/api/session/${session.id}`) return json({ data: opened })
    if (url.pathname === `/api/session/${session.id}/message`) return json({ data: messages.toReversed(), cursor: {} })
    if (url.pathname === `/api/session/${session.id}/inbox`) return json({ data: inbox })
    if (url.pathname === `/api/session/${session.id}/permission`) return json({ data: [] })
    // The other sessions have no history of their own.
    if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname)) return json({ data: [], cursor: {} })
    return undefined
  }, events)
  const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: (request) => calls.fetch(request) })
  const { run } = await import("../src/app")
  const task = Effect.runPromise(
    run({
      app: { name: "test", version: "test", channel: "test" },
      server: { endpoint: { url: server.url.toString() } },
      config: {
        get: async () => ({ animations: false, tabs: { mode: "off" }, session: { grouping: "none" }, ...options.config }),
        update: async () => ({}),
      },
      packages: { prepare: async () => ({ directory: "" }) },
      args: { sessionID: session.id },
      terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: () => {} }),
      log: () => {},
      ...(options.guard ? {} : { textGuard: false as const }),
    }).pipe(Effect.provide(Global.layerWith({ state: state.path })), Effect.provide(FileSystem.layerNoop({}))),
  )
  try {
    await setup.waitForFrame((frame) => frame.includes("Run it"))
    await setup.waitForVisualIdle()
    await act?.(Object.assign(setup, { events }), text)
    if (until) await setup.waitForFrame((frame) => frame.includes(until), { maxPasses: 100 })
    await setup.waitForVisualIdle()
    return setup.captureCharFrame()
  } finally {
    setup.renderer.destroy()
    await task
    await server.stop()
  }
}

test.each(rows)("draws the control characters of $sink written out", async (row) => {
  const frame = await screen(row.messages, row.inbox, row.act, hostile, row.show[0])
  for (const text of row.show) expect(frame).toContain(text)
  expect(frame).not.toContain("\u001b")
  expect(frame).not.toContain("\u0007")
  expect(frame).not.toContain("\u202e")
})

// The trusted control: the same rows with ordinary text show it unchanged and write nothing out, so a row above cannot
// pass only because the screen holds a written-out sequence for another reason.
const benign = "abenignc"
test.each(rows)("draws ordinary text of $sink unchanged", async (row) => {
  const swap = (value: unknown) => JSON.parse(JSON.stringify(value).replaceAll(JSON.stringify(hostile).slice(1, -1), benign).replaceAll(JSON.stringify(leftover).slice(1, -1), benign).replaceAll(JSON.stringify(agentHostile).slice(1, -1), "gen").replaceAll(JSON.stringify(keyHostile).slice(1, -1), "kx"))
  const frame = await screen(swap(row.messages), swap(row.inbox ?? []), row.act, benign, benign)
  expect(frame).toContain(benign)
  expect(frame).not.toContain("\\x1b")
  expect(frame).not.toContain("\\x07")
  expect(frame).not.toContain("\\u{202e}")
})

// FU-M3-112 (a): a Write draws the diagnostics its result carries under the file, keyed by the path it was given, as
// an Edit does (the Edit row above is the control). Mutation: drop `<Diagnostics>` from `Write`.
test("write diagnostics are drawn under the file", async () => {
  const diagnostics = (message: string) => ({
    [normalizePath("w.ts", process.platform)]: [
      { severity: 1, range: { start: { line: 2, character: 4 } }, message },
    ],
  })
  const write = (message: string) =>
    tool("write", {
      input: { path: "w.ts", content: "const w = 1" },
      metadata: {
        files: [
          {
            file: "w.ts",
            status: "added",
            patch: `--- w.ts\n+++ w.ts\n@@ -0,0 +1,1 @@\n+const w = 1\n`,
            additions: 1,
            deletions: 0,
          },
        ],
        diagnostics: diagnostics(message),
      },
    })
  const frame = await screen([user, write(`bad ${hostile}`)], [], undefined, hostile, "const w = 1")
  expect(frame).toContain(`Error [3:5] bad ${written}`)
  expect(frame).not.toContain("\u001b")
  expect(frame).not.toContain("\u0007")
  expect(frame).not.toContain("‮")
  const plain = await screen([user, write(`bad ${benign}`)], [], undefined, benign, "const w = 1")
  expect(plain).toContain(`Error [3:5] bad ${benign}`)
})

test("draws a lone carriage return in program output as a line break", async () => {
  const frame = await screen([
    user,
    tool("shell", {
      input: { command: "git clone x" },
      content: [{ type: "text", text: "Receiving objects: 33%\rReceiving objects: 66%\rdone" }],
      metadata: {},
    }),
  ])
  expect(frame).toContain("Receiving objects: 33%")
  expect(frame).toContain("Receiving objects: 66%")
  expect(frame).not.toContain("\\x0d")
  expect(frame.split("\n").filter((row) => row.includes("Receiving objects"))).toHaveLength(2)
})

test("still writes a carriage return out of a command", async () => {
  const frame = await screen([user, tool("shell", { input: { command: "echo a\rb" } })])
  expect(frame).toContain("echo a\\x0db")
})

// sweep-m6-a-tui-frames (class 9, FU-M2-002): the sinks that escape their text but had no drawn frame. Each row draws a
// hostile record beside a plain one, the control, from the place the product draws it. The hostile text adds a C1 CSI,
// which starts an escape sequence on a terminal that takes 8-bit controls, and a zero-width space to the set above.
const framed = "a\u001b]0;pwn\u0007b\u202ec\u009bd\u200be"
const framedWritten = ["\\x1b", "\\x07", "\\u{202e}", "\\x9b"]
// `plain` writes the zero-width space out too, where `bodyText` keeps it and the renderer draws nothing for it.
const zeroWidthWritten = "\\u{200b}"

function expectWrittenOut(frame: string, shown: string[]) {
  // No control or format character reaches a cell; only the line breaks between rows remain.
  expect(frame.split("\n").join("")).not.toMatch(/\p{C}/u)
  for (const text of [...framedWritten, ...shown]) expect(frame).toContain(text)
}

const child = (id: string, title: string, agent: string) => ({ ...session, id, title, agent, parentID: session.id })

const frames: {
  sink: string
  messages: unknown[]
  options?: Setup
  act?: (app: App) => Promise<void>
  /** What must be on the screen besides the written-out controls: the control row's text, unchanged. */
  show: string[]
  /** Texts that must sit on one row of the frame, in this order, separated only by spaces. */
  oneRow?: string[]
  skip?: boolean
}[] = [
  {
    sink: "token usage view writes out a hostile tool name and summary",
    messages: [
      user,
      assistant(
        [
          {
            type: "tool",
            id: "call-hostile",
            name: "tool" + framed,
            state: { status: "completed", input: { command: framed }, content: [], metadata: {} },
            time: { created: 1, completed: 2 },
          },
          {
            type: "tool",
            id: "call-plain",
            name: "plaintool",
            state: { status: "completed", input: { command: "plainsummary" }, content: [], metadata: {} },
            time: { created: 1, completed: 2 },
          },
        ],
        { finish: "tool-calls", tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } } },
      ),
      // The step that ends the turn, where its token view is drawn.
      assistant([{ type: "text", text: "done" }], {
        id: "assistant-1",
        finish: "stop",
        tokens: { input: 20, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: 3, completed: 4 },
      }),
    ],
    options: { config: { debug: { turn_tokens: "verbose" } } },
    act: async (app) => {
      await click(app, "Tokens")
      await app.waitForFrame((frame) => frame.includes("Step"))
    },
    show: ["plaintool", "plainsummary"],
    // The name column is as wide as the written-out name, so the name is not wrapped inside it.
    oneRow: ["toola\\x1b]0;pwn\\x07b\\u{202e}c\\x9bd\\u{200b}e", "a\\x1b]0;pwn\\x07b\\u{202e}c\\x9bd\\u{200b}e"],
  },
  {
    sink: "/btw answer writes out hostile model text",
    messages: [user],
    options: {
      fetch: (url, request) => {
        if (request.method === "POST" && url.pathname === `/api/session/${session.id}/generate`)
          return json({ data: { text: `${framed}\n\nplainanswer` } })
      },
    },
    act: async (app) => {
      await app.mockInput.typeText("/btw why")
      await Bun.sleep(50)
      app.mockInput.pressEnter()
      await app.waitForFrame((frame) => frame.includes("plainanswer"))
    },
    show: ["plainanswer"],
  },
  {
    sink: "attachment names of a user message are written out",
    messages: [
      {
        ...user,
        files: [
          { data: "aGk=", mime: "text/plain", name: framed, source: { type: "uri", uri: "file:///a.txt" } },
          { data: "aGk=", mime: "text/plain", name: "plainfile.txt", source: { type: "uri", uri: "file:///b.txt" } },
        ],
      },
    ],
    show: ["plainfile.txt"],
  },
  {
    sink: "composer subagent rows write out a hostile title and agent",
    messages: [user],
    options: { others: [child("ses_hostile", framed, "gen\u001b[2Kral"), child("ses_plain", "plainchild", "explore")] },
    act: async (app) => {
      app.mockInput.pressArrow("down")
      await app.waitForFrame((frame) => frame.includes("Subagents"))
      // The tab lists running subagents first; these two are idle.
      app.mockInput.pressKey("a", { ctrl: true })
      await app.waitForFrame((frame) => frame.includes("plainchild"))
    },
    show: ["Explore: plainchild", "Gen\\x1b[2Kral"],
  },
  {
    // Terminal panes need a daemon that has no Windows build, so the composer has no Terminals tab there.
    sink: "composer terminal rows write out a hostile title",
    skip: process.platform === "win32",
    messages: [user],
    options: {
      fetch: (url) => {
        if (url.pathname !== `/api/experimental/session/${session.id}/terminal`) return
        const terminal = (id: string, title: string) => ({
          id,
          sessionID: session.id,
          title,
          command: "/bin/sh",
          args: [],
          cwd: directory,
          status: "running",
          pid: 1,
          foregroundProcess: null,
          size: { cols: 80, rows: 24 },
          output: { head: 0, tail: 0 },
        })
        return json({ data: [terminal("pty_hostile", framed), terminal("pty_plain", "plainterm")] })
      },
    },
    act: async (app) => {
      app.mockInput.pressArrow("down")
      await app.waitForFrame((frame) => frame.includes("Terminals"))
      // The tabs are Subagents, Shell and Terminals.
      app.mockInput.pressArrow("right")
      await app.waitForVisualIdle()
      app.mockInput.pressArrow("right")
      await app.waitForFrame((frame) => frame.includes("plainterm"))
    },
    show: ["plainterm"],
  },
]

test.each(frames.filter((row) => !row.skip))("$sink", async (row) => {
  const frame = await screen(row.messages, [], row.act, framed, row.show[0], row.options)
  expectWrittenOut(frame, row.show)
  if (row.oneRow) {
    const pattern = new RegExp(row.oneRow.map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(" +"))
    expect(frame.split("\n").some((line) => pattern.test(line))).toBe(true)
  }
})

// A toast holds one message, so its control is the same toast raised with plain text, drawn on its own.
const plainTitle = "plaintitle"
const toastPlugin = async (folder: string, title: string, message: string) => {
  await Bun.write(
    `${folder}/tui.ts`,
    [
      "export default {",
      '  id: "test.toasts",',
      "  setup(context) {",
      "    context.ui.slot({",
      '      append: "app",',
      "      render() {",
      "        context.keymap.layer(() => ({",
      "          commands: [",
      // A toast about a session outside the open one's family takes that session's title as its title.
      `            { bind: "f6", title: "Session toast", run: () => context.ui.toast.show({ sessionID: "ses_other", message: "plainmessage" }) },`,
      `            { bind: "f7", title: "Titled toast", run: () => context.ui.toast.show({ title: ${JSON.stringify(title)}, message: "plainmessage" }) },`,
      // A plugin's message is the one text no producer escapes before the toast draws it (FU-M2-002).
      `            { bind: "f8", title: "Message toast", run: () => context.ui.toast.show({ message: ${JSON.stringify(message)} }) },`,
      "          ],",
      "        }))",
      "        return null",
      "      },",
      "    })",
      "  },",
      "}",
      "",
    ].join("\n"),
  )
}

async function toast(raise: "deleted" | "f6" | "f7" | "f8", title: string, message = "plainmessage") {
  await using folder = await tmpdir()
  const plugin = `${folder.path.replaceAll("\\", "/")}/toasts`
  await toastPlugin(plugin, title, message)
  return await screen(
    [user],
    [],
    async (app) => {
      if (raise === "deleted") {
        app.events.emit({
          id: "evt_deleted",
          created: 2,
          type: "session.deleted",
          durable: { aggregateID: session.id, seq: 1, version: 2 },
          data: { sessionID: session.id },
        })
        await app.waitForFrame((frame) => frame.includes("was deleted"))
        return
      }
      // The plugin loads after the session is drawn, so its key is pressed until the toast shows.
      const shown = "plainmessage"
      const key = { f6: "F6", f7: "F7", f8: "F8" }[raise]
      const deadline = Date.now() + TUI_STALL_LIMIT / 2
      while (!app.captureCharFrame().includes(shown) && Date.now() < deadline) {
        app.mockInput.pressKey(key)
        await Bun.sleep(100)
      }
      await app.waitForFrame((frame) => frame.includes(shown))
    },
    title,
    undefined,
    {
      session: { ...session, title: raise === "deleted" ? title : session.title },
      others: [{ ...session, id: "ses_other", title }],
      config: { plugins: [plugin] },
    },
  )
}

test("session-deleted, plugin and titled toasts write out hostile text", async () => {
  // The session-deleted toast and a plugin's toast about another session name it through `plain`, which keeps a
  // session title on one line and writes out the zero-width space; the toast draws its text through `bodyText`, which
  // keeps a line break. A plugin's own title reaches the toast through `bodyText` alone.
  const lines = `${framed}\nx`
  const oneLine = `a\\x1b]0;pwn\\x07b\\u{202e}c\\x9bd${zeroWidthWritten}e\\nx`
  const deleted = await toast("deleted", lines)
  // The Home screen it returns to lists the title too, so the toast's is known by its end: the toast wraps the title
  // inside its written-out line break, and a real one would start the row with `x"`.
  expectWrittenOut(deleted, ["was deleted", zeroWidthWritten, 'nx" was deleted'])
  const other = await toast("f6", lines)
  expectWrittenOut(other, ["plainmessage", oneLine])
  const titled = await toast("f7", framed)
  expectWrittenOut(titled, ["plainmessage"])

  // The control: the same toasts with a plain title show it unchanged.
  expect(await toast("deleted", plainTitle)).toContain(`Session "${plainTitle}" was deleted`)
  expect(await toast("f6", plainTitle)).toContain(plainTitle)
  expect(await toast("f7", plainTitle)).toContain(plainTitle)
})

// A plugin's own toast message reaches the toast through `bodyText` in ui/toast.tsx alone. Mutation: drawing
// `props.toast.message` there fails the hostile row, and the plain row below still passes.
test("a plugin's toast message is written out, and a plain one is shown unchanged", async () => {
  expectWrittenOut(await toast("f8", plainTitle, `${framed} plainmessage`), ["plainmessage"])
  expect(await toast("f8", plainTitle, "plainmessage")).toContain("plainmessage")
})

// The server's catalog of one provider and one model, which the build agent picks with `variant` when one is given.
function catalog(input: { name: string; provider: string; variants?: string[]; variant?: string }): FetchHandler {
  return async (url) => {
    const location = { directory: url.searchParams.get("location[directory]") ?? directory }
    if (url.pathname === "/api/provider") return json({ location, data: [{ id: "test", name: input.provider }] })
    if (url.pathname === "/api/agent")
      return json({
        location,
        data: [
          {
            id: "build",
            name: "build",
            mode: "primary",
            hidden: false,
            permissions: [],
            request: { settings: {}, headers: {}, body: {} },
            ...(input.variant ? { model: { providerID: "test", id: "test", variant: input.variant } } : {}),
          },
        ],
      })
    if (url.pathname === "/api/model")
      return json({
        location,
        data: [
          {
            id: "test",
            modelID: "test",
            providerID: "test",
            name: input.name,
            status: "active",
            enabled: true,
            capabilities: { input: ["text"], output: ["text"], tools: true },
            cost: [],
            limit: { context: 10000, output: 1000 },
            time: { released: 0 },
            variants: (input.variants ?? []).map((id) => ({ id })),
          },
        ],
      })
  }
}

// FU-M4-120: the prompt's model line and the Home welcome line draw the names `local.model.parsed()` returns.
test("the prompt's model and provider text is written out and a plain name is shown unchanged", async () => {
  const draw = (name: string, provider: string) =>
    screen([user], [], undefined, hostile, undefined, { fetch: catalog({ name, provider }) })
  expectWrittenOut(await draw(`Model${framed}`, `Prov${framed}`), ["Model"])
  expect(await draw("Plainmodelname", "Plainprovidername")).toContain("Plainmodelname")
})

// sweep-m6-a-tui-frames, round 4 (class 9): the TUI guards its renderer as `run` starts (`guardRendererText`), so the
// sinks that draw a variant or a catalog model name with no escape of their own still write its control characters out.
// Each row draws the screen as the product does, with the guard, from a hostile catalog and again from a plain one, its
// control. Dropping the guard from `run` puts the raw characters of each hostile row on the frame.
const framedVariant = "v\u001b]0;pwn\u0007x\u202ey\u009bz\u200bw\u2028u"
const framedVariantWritten = "v\\x1b]0;pwn\\x07x\\u{202e}y\\x9bz\\u{200b}w\\u{2028}u"
const framedModel = `Model${framed}`
const framedModelWritten = `Modela\\x1b]0;pwn\\x07b\\u{202e}c\\x9bd\\u{200b}e`
const openVariants = async (app: App) => {
  await app.mockInput.typeText("/variants")
  await app.waitForFrame((frame) => frame.includes("/variants"))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Select variant"))
}
const guardRows: {
  sink: string
  messages: unknown[]
  act?: (app: App) => Promise<void>
  /** The catalog's model name and the agent's variant, written out on the sink's row. */
  name: string
  variant: string
  shown: string
  /** Which row of the frame is the sink's: the prompt's model line names the provider, the variant picker's rows do not. */
  row: (line: string) => boolean
}[] = [
  {
    sink: "the prompt's variant (metadata.tsx)",
    messages: [user],
    name: "Plainmodelname",
    variant: framedVariant,
    shown: framedVariantWritten,
    row: (line) => line.includes("Plainprovider"),
  },
  {
    sink: "the variant picker's titles (DialogVariant, opened by /variants)",
    messages: [user],
    act: openVariants,
    name: "Plainmodelname",
    variant: framedVariant,
    shown: framedVariantWritten,
    row: (line) => !line.includes("Plainprovider"),
  },
  {
    sink: "the subagent row's catalog model name",
    messages: [user, tool("task", { input: { description: "delegated", subagent_type: "general", model: "test/test" } })],
    name: framedModel,
    variant: "plainvariant",
    shown: framedModelWritten,
    row: (line) => line.includes("Subagent — delegated"),
  },
]

const guardDraw = (row: (typeof guardRows)[number], name: string, variant: string, options: Setup = { guard: true }) =>
  screen(row.messages, [], row.act, name, undefined, {
    ...options,
    fetch: catalog({ name, provider: "Plainprovider", variants: [variant, "othervariant"], variant }),
  })

test.each(guardRows)("the renderer's guard writes out $sink", async (row) => {
  const frame = await guardDraw(row, row.name, row.variant)
  const lines = frame.split("\n")
  expect(lines.join("")).not.toMatch(/\p{C}/u)
  expect(lines.some((line) => line.includes(row.shown) && row.row(line))).toBe(true)
  // The control: a plain catalog shows the same row unchanged and writes nothing out.
  const plainName = row.name === framedModel ? "Plainmodelname" : row.name
  const plainVariant = row.variant === framedVariant ? "plainvariant" : row.variant
  const plain = (await guardDraw(row, plainName, plainVariant)).split("\n")
  const plainShown = row.shown === framedModelWritten ? plainName : plainVariant
  expect(plain.some((line) => line.includes(plainShown) && row.row(line))).toBe(true)
  expect(plain.join("\n")).not.toContain("\\x1b")
})

// Without the guard the prompt's variant reaches the frame as the catalog gave it: the rows above pass only because of the
// guard, and a test that turns it off (`textGuard: false`) sees each sink's own escaping alone.
test("without the renderer's guard the prompt's variant is drawn as given", async () => {
  const frame = await guardDraw(guardRows[0], "Plainmodelname", framedVariant, {})
  expect(frame).toContain("\u001b]0;pwn")
})

// A plugin's value for its prompt dialog (`context.ui.dialog.prompt({ value })`, plugin/api.tsx) is the plugin's text, not
// the person's, so the dialog's text box holds it written out, beside a plain value, the control; what the plugin gets back
// is what the box held. Mutation: pass `options.value` to `DialogPrompt` as it is, and the hostile row fails. The person's
// own text that the prompt puts back (history, the stash, a queued prompt) is kept as it was: prompt/prompt-values.test.tsx.
test.each([
  [framed, "a\\x1b]0;pwn\\x07b\\u{202e}c\\x9bd\\u{200b}e"],
  ["plainvalue", "plainvalue"],
])("a plugin's prompt value %j is held written out, and given back as held", async (value, shown) => {
  await using folder = await tmpdir()
  const plugin = `${folder.path.replaceAll("\\", "/")}/prompts`
  await Bun.write(
    `${plugin}/tui.ts`,
    [
      "export default {",
      '  id: "test.prompts",',
      "  setup(context) {",
      "    context.ui.slot({",
      '      append: "app",',
      "      render() {",
      "        context.keymap.layer(() => ({",
      "          commands: [",
      `            { bind: "f9", title: "Plugin prompt", run: () => void context.ui.dialog.prompt({ title: "Pluginprompt", value: ${JSON.stringify(value)} }).then((text) => require("fs").writeFileSync(${JSON.stringify(`${plugin}/given.txt`)}, text ?? "none")) },`,
      "          ],",
      "        }))",
      "        return null",
      "      },",
      "    })",
      "  },",
      "}",
      "",
    ].join("\n"),
  )
  let held: string | undefined
  const frame = await screen(
    [user],
    [],
    async (app) => {
      const deadline = Date.now() + TUI_STALL_LIMIT / 2
      while (!app.captureCharFrame().includes("Pluginprompt") && Date.now() < deadline) {
        app.mockInput.pressKey("F9")
        await Bun.sleep(100)
      }
      const dialog = await app.waitForFrame((frame) => frame.includes("Pluginprompt"))
      held = app.renderer.currentFocusedEditor?.plainText
      expect(dialog.split("\n").join("")).not.toMatch(/\p{C}/u)
      app.mockInput.pressEnter()
      await app.waitForFrame((frame) => !frame.includes("Pluginprompt"))
      await app.waitFor(() => Bun.file(`${plugin}/given.txt`).exists())
    },
    value,
    undefined,
    { guard: true, config: { plugins: [plugin] } },
  )
  expect(frame).not.toContain("Pluginprompt")
  expect(held).toBe(shown)
  expect(await Bun.file(`${plugin}/given.txt`).text()).toBe(shown)
})

// sweep-m6-a-tui-frames, round 7 (class 9): a route's prompt is put in the prompt as it is, so only Orbit makes one (the
// person's --prompt, a fork, an investigated error written out). A plugin's route is the plugin's object, and the plugin
// API has no prompt field, so a prompt a plugin adds to its route is dropped, hostile or plain: the prompt on Home stays
// empty. The plugin names the field both ways it has been spelled (`prompt` before round 7, `initialPrompt` since).
// Mutation: hand a plugin's route on as it is (plugin/api.tsx navigate) and both rows fail.
test.each([framed, "plainroute"])("a plugin's route to Home with a prompt %j leaves the prompt empty", async (value) => {
  await using folder = await tmpdir()
  const plugin = `${folder.path.replaceAll("\\", "/")}/routes`
  const prompt = JSON.stringify({ text: value, files: [], agents: [], pasted: [] })
  await Bun.write(
    `${plugin}/tui.ts`,
    [
      "export default {",
      '  id: "test.routes",',
      "  setup(context) {",
      "    context.ui.slot({",
      '      append: "app",',
      "      render() {",
      "        context.keymap.layer(() => ({",
      "          commands: [",
      `            { bind: "f9", title: "Plugin route", run: () => context.ui.router.navigate({ type: "home", prompt: ${prompt}, initialPrompt: ${prompt} }) },`,
      "          ],",
      "        }))",
      "        return null",
      "      },",
      "    })",
      "  },",
      "}",
      "",
    ].join("\n"),
  )
  let held: string | undefined
  const frame = await screen(
    [user],
    [],
    async (app) => {
      // The plugin loads after the session is drawn, so its key is pressed until Home is drawn in its place.
      const deadline = Date.now() + TUI_STALL_LIMIT / 2
      while (app.captureCharFrame().includes("Run it") && Date.now() < deadline) {
        app.mockInput.pressKey("F9")
        await Bun.sleep(100)
      }
      await app.waitForFrame((frame) => !frame.includes("Run it"))
      await app.waitForVisualIdle()
      held = app.renderer.currentFocusedEditor?.plainText
    },
    value,
    undefined,
    { guard: true, config: { plugins: [plugin] } },
  )
  expect(frame).not.toContain("Run it")
  expect(held).toBe("")
  expect(frame).not.toContain("plainroute")
  expect(frame).not.toContain("pwn")
})
