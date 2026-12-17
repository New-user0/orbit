import { afterAll, beforeAll, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Controller, limits } from "../src/controller"
import type { Item } from "../src/protocol"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { VSCODE_STALL_LIMIT } from "../../core/test/fixture/runner-stall"
import { serve, until } from "./fixture/serve"

// clients-ux-21-p3, coordinator decision of 17 Dec (classes 7, 13 and 14): admission does not depend on the client
// staying connected. A real `orb serve` runs a UserPromptSubmit hook that writes a line to `runs` each time it runs and,
// for a prompt that says SLOW, takes `hookMs` more. The chat's prompt wait is a third of that, so every SLOW prompt
// outlasts it: scaled down from the default 10 s wait against a hook's default 60 s timeout. Before the decision the
// chat gave up and sent the prompt once more, the server interrupted the first admission when the request was aborted,
// the hook ran twice, nothing was admitted and the chat said the message "may or may not have been sent".
const hookMs = 3_000
const wait = { ...limits, read: 5_000, trust: 10_000, prompt: hookMs / 3 }
const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-vscode-admission-"))
const workspace = path.join(root, "workspace")
const runs = path.join(root, "hook-runs.txt")
const llm = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => sse("Done."),
})
const server: { current?: Awaited<ReturnType<typeof serve>> } = {}

beforeAll(async () => {
  await fs.mkdir(workspace, { recursive: true })
  await fs.mkdir(path.join(root, "config"), { recursive: true })
  const hook = path.join(root, "hook.js")
  await Bun.write(
    hook,
    [
      'const fs = require("fs")',
      'const input = fs.readFileSync(0, "utf8")',
      `fs.appendFileSync(${JSON.stringify(runs)}, "run\\n")`,
      `if (input.includes("SLOW")) setTimeout(() => {}, ${hookMs})`,
    ].join("\n"),
  )
  await Bun.write(
    path.join(root, "config", "orbit.json"),
    JSON.stringify({
      model: "test/test-model",
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: "command", command: `"${forward(process.execPath)}" "${forward(hook)}"` }] },
        ],
      },
      providers: {
        test: {
          name: "Test",
          package: "aisdk:@ai-sdk/openai-compatible",
          settings: { apiKey: "test", baseURL: `http://127.0.0.1:${llm.port}/v1` },
          models: {
            "test-model": {
              name: "Test Model",
              capabilities: { tools: true, input: ["text"], output: ["text"] },
              cost: { input: 0, output: 0 },
              limit: { context: 100_000, output: 10_000 },
            },
          },
        },
      },
    }),
  )
  server.current = await serve(root, { ORBIT_TRUST_PROJECT: "1" })
  // The first trust read boots the workspace's location; the rows start once the server has answered it.
  await server.current.client.location.trust.get({ location: { directory: workspace } })
}, VSCODE_STALL_LIMIT)

afterAll(async () => {
  await server.current?.stop()
  await llm.stop(true)
  await removeTree(root)
}, VSCODE_STALL_LIMIT)

// A chat on the server with the scaled wait. `prompts` counts the prompt requests it makes; `change` alters one first.
function chat(change: (request: PromptRequest) => PromptRequest = (request) => request) {
  const real = connected()
  const prompts: PromptRequest[] = []
  const client: typeof real = {
    ...real,
    session: {
      ...real.session,
      prompt: (request, options) => {
        prompts.push(request)
        return real.session.prompt(change(request), options)
      },
    },
  }
  const items = new Map<string, Item>()
  const removed: string[] = []
  // Every item as it was drawn, including the ones taken away since.
  const drawn: Item[] = []
  const busy: boolean[] = []
  const controller = new Controller(
    client,
    workspace,
    (update) => {
      if (update.type === "busy") return void busy.push(update.busy)
      if (update.type === "remove") {
        removed.push(update.id)
        return void items.delete(update.id)
      }
      if (update.type !== "item") return
      items.set(update.item.id, update.item)
      drawn.push(update.item)
    },
    () => {
      throw new Error("A trusted folder was asked about trust")
    },
    wait,
  )
  const notes = () => [...items.values()].flatMap((item) => (item.type === "note" ? [item] : []))
  return { client: real, controller, prompts, items, removed, drawn, busy, notes }
}

type PromptRequest = Parameters<ReturnType<typeof connected>["session"]["prompt"]>[0]

function connected() {
  if (!server.current) throw new Error("The server has not started")
  return server.current.client
}

async function hookRuns() {
  return (await fs.readFile(runs, "utf8").catch(() => "")).split("\n").filter(Boolean).length
}

async function users(client: ReturnType<typeof connected>, sessionID: string) {
  const history = (await client.message.list({ sessionID, limit: 50, order: "asc" })).data
  const pending = await client.session.inbox.list({ sessionID })
  return [...history.filter((message) => message.type === "user"), ...pending.filter((item) => item.type === "user")]
}

// The coordinator's first row. The server finishes the admission the first request started, each request sent again
// with the same ID waits for it, and the chat shows the prompt as sent, with its message ID. While it waits it says
// the message is still being admitted, and takes that line away once it is. Mutations: prepare in the request's fiber
// again (Session.prompt), so that an aborted request interrupts the hook (two runs, or none admitted); give up after
// one retry with the "may or may not" line (controller.ts).
test(
  "a hook slower than the prompt wait admits the prompt once, with one hook run, and the chat shows it sent",
  async () => {
    const before = await hookRuns()
    const { client, controller, prompts, items, removed, drawn, busy, notes } = chat()

    await controller.send("SLOW hook FIRST-ROW")

    const sessionID = (await controller.sessions())[0]?.id ?? ""
    const id = prompts[0]?.id
    expect(prompts.length).toBeGreaterThan(1)
    expect(new Set(prompts.map((prompt) => prompt.id))).toEqual(new Set([id]))
    expect((await users(client, sessionID)).map((message) => [message.id, text(message)])).toEqual([
      [String(id), "SLOW hook FIRST-ROW"],
    ])
    expect((await hookRuns()) - before).toBe(1)
    const user = [...items.values()].find((item) => item.type === "user")
    expect(user).toMatchObject({ text: "SLOW hook FIRST-ROW", messageID: id })
    expect(drawn).toContainEqual(
      expect.objectContaining({
        id: `admitting:${id}`,
        tone: "muted",
        text: expect.stringContaining("still admitting"),
      }),
    )
    expect(removed).toContain(`admitting:${id}`)
    expect(notes().filter((note) => note.tone === "error")).toEqual([])
    expect(notes().map((note) => note.id)).not.toContain(`admitting:${id}`)
    expect(busy).toContain(true)
    await until(() => (busy.at(-1) === false ? true : undefined))
    controller.dispose()
  },
  VSCODE_STALL_LIMIT,
)

// The second row. A prompt that the server refuses only after its slow hook gets the server's typed refusal, through
// the request that waited for that admission, not "may or may not". The stand-in adds an attachment whose data URL the
// server refuses (400) once the hook has run. Mutation: no retry on a late answer (the chat reports the late answer).
test(
  "a prompt refused after a slow hook gets the server's refusal once the chat has asked again",
  async () => {
    const before = await hookRuns()
    const { client, controller, prompts, busy, notes } = chat((request) => ({
      ...request,
      files: [{ uri: "data:not-a-data-url" }],
    }))

    await controller.send("SLOW hook REFUSED-ROW")

    const sessionID = (await controller.sessions())[0]?.id ?? ""
    expect(prompts.length).toBeGreaterThan(1)
    expect(await users(client, sessionID)).toEqual([])
    expect((await hookRuns()) - before).toBe(1)
    expect(
      notes()
        .filter((note) => note.tone === "error")
        .map((note) => note.text),
    ).toEqual([expect.stringContaining("Invalid attachment data URL")])
    expect(busy.at(-1)).toBe(false)
    controller.dispose()
  },
  VSCODE_STALL_LIMIT,
)

// The third row. Stop while the hook runs interrupts the session, which ends the admission: nothing is admitted, the
// chat does not send the prompt again (which would admit it anew), and it says the message was not sent. Mutations:
// `Session.interrupt` leaves admissions alone (the prompt is admitted after the stop); Stop does not mark the prompt
// as stopped (the chat shows the server's interruption as a refusal, or sends the prompt again).
test(
  "Stop during a slow admission admits nothing and says the message was not sent",
  async () => {
    const before = await hookRuns()
    const { client, controller, prompts, busy, notes } = chat()

    const sent = controller.send("SLOW hook STOPPED-ROW")
    for (const deadline = Date.now() + 30_000; (await hookRuns()) === before && Date.now() < deadline; )
      await Bun.sleep(50)
    await until(() => (notes().some((note) => note.tone === "muted") ? true : undefined))
    await controller.stop()
    await sent
    // Past the hook's own time, a prompt the stop missed would have been admitted.
    await Bun.sleep(hookMs)

    const sessionID = (await controller.sessions())[0]?.id ?? ""
    expect(prompts.length).toBeGreaterThan(0)
    expect(await users(client, sessionID)).toEqual([])
    expect((await hookRuns()) - before).toBe(1)
    expect(
      notes()
        .filter((note) => note.tone === "error")
        .map((note) => note.text),
    ).toEqual(["Stopped before the message was admitted, so it was not sent."])
    expect(busy.at(-1)).toBe(false)
    controller.dispose()
  },
  VSCODE_STALL_LIMIT,
)

// Review round 3 (class 13). Another client (the TUI's Esc, a second chat, an SDK caller) interrupts the session while
// the hook runs, so the admission ends with nothing admitted. The chat, which did not stop it, gets the server's typed
// interruption and says so, where before it read "UnexpectedStatus: 503", the answer for a server going away. The same
// ID sent again gets the same typed answer, and the hook ran once. Mutation: drop the prompt route's mapping of
// `Session.PromptInterruptedError`, or the mark `Session.interrupt` sets (the note is not the sentence).
test(
  "an interrupt from another client during a slow admission gives the chat the typed interruption",
  async () => {
    const before = await hookRuns()
    const { client, controller, prompts, busy, notes } = chat()

    const sent = controller.send("SLOW hook PROBE-ROW")
    for (const deadline = Date.now() + 30_000; (await hookRuns()) === before && Date.now() < deadline; )
      await Bun.sleep(50)
    await until(() => (notes().some((note) => note.tone === "muted") ? true : undefined))
    const sessionID = (await controller.sessions())[0]?.id ?? ""
    await client.session.interrupt({ sessionID })
    await sent

    const sentence = "The session was interrupted before the message was admitted, so it was not sent."
    expect(
      notes()
        .filter((note) => note.tone === "error")
        .map((note) => note.text),
    ).toEqual([sentence])
    const again = await client.session.prompt({ sessionID, id: prompts[0]?.id, text: "SLOW hook PROBE-ROW" }).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(again).toMatchObject({ name: "PromptInterruptedError", _tag: "PromptInterruptedError", message: sentence })
    expect(await users(client, sessionID)).toEqual([])
    expect((await hookRuns()) - before).toBe(1)
    expect(busy.at(-1)).toBe(false)
    controller.dispose()
  },
  VSCODE_STALL_LIMIT,
)

function text(message: { readonly type: string } & ({ readonly text: string } | { readonly payload: unknown })) {
  if ("text" in message) return message.text
  const payload = message.payload
  return typeof payload === "object" && payload !== null && "text" in payload ? payload.text : undefined
}

function forward(file: string) {
  return file.replaceAll("\\", "/")
}

function sse(content: string) {
  const chunks = [
    { choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
  ]
  return new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  })
}
