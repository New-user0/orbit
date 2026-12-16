import { beforeAll, expect, mock, test } from "bun:test"
import type { Update } from "../src/controller"
import type { FromView, Item, ToView } from "../src/protocol"

// clients-ux-21 part 4: what the extension does with the controller's updates about replaced attempts and a dropped
// stream. As in `extension-mode.test.ts`, the extension gets a stand-in `vscode` module in which every call answers with
// another stand-in, except what the test reads: the notices shown, the lines of the output channel, and the messages
// posted to the webview. The chat's panel is hidden and the window is in the background, so every notice that is earned
// is shown.
const providers = new Map<string, unknown>()
const shown: string[] = []
const logged: string[] = []
const posted: ToView[] = []

const stub = (overrides: Record<string, unknown> = {}): unknown =>
  new Proxy(function () {}, {
    get: (_, key) => {
      if (typeof key === "symbol" || key === "then") return undefined
      return key in overrides ? overrides[key] : stub()
    },
    apply: () => stub(),
    construct: () => stub() as object,
  })

const vscode = stub({
  window: stub({
    activeTextEditor: undefined,
    state: { focused: false },
    showInformationMessage: async (text: string) => void shown.push(text),
    showWarningMessage: async (text: string) => void shown.push(text),
    createOutputChannel: () => stub({ appendLine: (line: string) => void logged.push(line) }),
    createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
    registerWebviewViewProvider: (id: string, provider: unknown) => {
      providers.set(id, provider)
      return stub()
    },
  }),
  workspace: stub({
    textDocuments: [],
    workspaceFolders: [],
    getConfiguration: () =>
      stub({ inspect: () => ({ globalValue: false }), get: (_: string, fallback: unknown) => fallback }),
  }),
})

// The chat's private parts the test goes through: the webview's messages in, and the controller's updates.
type Chat = {
  controller: Promise<unknown> | undefined
  panel: unknown
  receive(message: FromView): Promise<unknown>
  apply(update: Update): void
}
const chat = () => providers.get("orbit.chat") as Chat

beforeAll(async () => {
  mock.module("vscode", () => ({ default: vscode }))
  const extension = await import("../src/extension")
  extension.activate(stub({ subscriptions: [] }) as Parameters<typeof extension.activate>[0])
  chat().panel = {
    visible: false,
    reveal() {},
    webview: {
      postMessage: async (message: ToView) => {
        posted.push(message)
        return true
      },
    },
  }
  chat().controller = Promise.resolve({ models: async () => [{ providerID: "test", id: "model", name: "Model" }] })
})

// FU-M3-086: the state read after a reconnect is not the end of a run, so it shows no "Orbit finished"; the event that
// ends the run does, once. Mutation: leave `read` out of what the tracker is told, and the read shows the notice.
test("a reconnect read shows no notice, and the end of the run shows one", () => {
  chat().apply({ type: "busy", busy: true })
  chat().apply({ type: "connection", state: "lost" })
  chat().apply({ type: "busy", busy: false, read: true })
  expect(shown).toEqual([])
  chat().apply({ type: "busy", busy: true, read: true })
  chat().apply({ type: "busy", busy: false })
  expect(shown).toEqual(["Orbit finished"])
})

// FU-M3-086: a dropped stream is one line in the output channel, and the chat is told, also a chat that loads while the
// stream is still down, until the stream connects again. Mutations: log only, and the webview is told nothing; leave the
// state out of a webview that loads, and the reloaded chat does not say the connection is lost.
test("a dropped stream is a line in the log and a state in the chat", async () => {
  logged.length = 0
  posted.length = 0
  chat().apply({ type: "connection", state: "lost" })
  expect(logged).toEqual(["lost the connection to the server; reconnecting"])
  expect(posted).toEqual([{ type: "connection", state: "lost" }])

  posted.length = 0
  await chat().receive({ type: "ready" })
  expect(posted.filter((message) => message.type === "connection")).toEqual([{ type: "connection", state: "lost" }])

  logged.length = 0
  posted.length = 0
  chat().apply({ type: "connection", state: "open" })
  expect(logged).toEqual([])
  expect(posted).toEqual([{ type: "connection", state: "open" }])
  await chat().receive({ type: "ready" })
  expect(posted.filter((message) => message.type === "connection")).toEqual([{ type: "connection", state: "open" }])
})

// FU-M2-024: a removed item is taken out of the webview, and a webview that loads again is not given it. Mutation: keep
// the item in the extension's list, and the reload draws it again.
test("a removed item is gone from the webview and from a reload", async () => {
  const draft: Item = { type: "text", id: "text:msg_1:0", text: "A draft" }
  const whole: Item = { type: "text", id: "text:msg_2:0", text: "The whole reply." }
  chat().apply({ type: "item", item: draft })
  chat().apply({ type: "item", item: whole })
  posted.length = 0
  chat().apply({ type: "remove", id: draft.id })
  expect(posted).toEqual([{ type: "remove", id: draft.id }])
  // A removal of an item the extension no longer has takes nothing else away. Mutation: drop the `index !== -1` guard,
  // and the second removal takes the last item, the whole reply.
  chat().apply({ type: "remove", id: draft.id })

  posted.length = 0
  await chat().receive({ type: "ready" })
  const drawn = posted.flatMap((message) => (message.type === "item" ? [message.item.id] : []))
  expect(drawn).toContain(whole.id)
  expect(drawn).not.toContain(draft.id)
})

// Round 6: a session whose history did not load is told to the webview, also to one that loads while it is so, and the
// load that follows tells it again. Mutations: keep the state from the webview, and the composer still sends; leave it
// out of a webview that loads, and the reloaded composer sends to the session that did not load.
test("a history that did not load is a state in the composer, also after a reload", async () => {
  posted.length = 0
  chat().apply({ type: "history", failed: true })
  expect(posted).toEqual([{ type: "history", failed: true }])

  posted.length = 0
  await chat().receive({ type: "ready" })
  expect(posted.filter((message) => message.type === "history")).toEqual([{ type: "history", failed: true }])

  posted.length = 0
  chat().apply({ type: "history", failed: false })
  expect(posted).toEqual([{ type: "history", failed: false }])
  posted.length = 0
  await chat().receive({ type: "ready" })
  expect(posted.filter((message) => message.type === "history")).toEqual([])
})
