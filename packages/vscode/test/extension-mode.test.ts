import { beforeAll, expect, mock, test } from "bun:test"
import type { PermissionMode } from "@orbit/client"
import type { FromView, ToView } from "../src/protocol"
import type { ModeView } from "../src/protocol"

// clients-ux-21 T2, row 4 (class 8): the mode button shows only a mode the server confirmed. The extension runs in the
// editor's host, which gives it the `vscode` module, so as in `extension-trust.test.ts` it gets a stand-in in which every
// call answers with another stand-in. The chat's controller is a stand-in too, whose `setMode` waits on the test, so the
// moment between the person's choice and the server's answer is held open every time.
const providers = new Map<string, unknown>()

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
  receive(message: FromView | { type: "mode"; mode: PermissionMode }): Promise<unknown>
  apply(update: { type: "mode"; view: ModeView }): void
}
const chat = () => providers.get("orbit.chat") as Chat
const posted: ToView[] = []
const chosen: unknown[] = []
const retries = { count: 0 }
const held = Promise.withResolvers<void>()

const available = ["default", "accept-edits", "plan", "dont-ask"] as const
const view = (mode: (typeof available)[number]): ModeView => ({ mode, available: [...available], allowBypass: false })
// The mode each `mode` message drew, whichever shape it has.
const drawn = () =>
  posted.flatMap((message) => {
    if (message.type !== "mode") return []
    const shown = message as { view?: ModeView; mode?: string }
    if (typeof shown.view === "string") return [shown.view]
    return [shown.view?.mode ?? shown.mode]
  })

beforeAll(async () => {
  mock.module("vscode", () => ({ default: vscode }))
  const extension = await import("../src/extension")
  extension.activate(stub({ subscriptions: [] }) as Parameters<typeof extension.activate>[0])
  chat().panel = {
    reveal() {},
    webview: {
      postMessage: async (message: ToView) => {
        posted.push(message)
        return true
      },
    },
  }
  chat().controller = Promise.resolve({
    setMode: async (mode: string) => {
      chosen.push(mode)
      await held.promise
    },
    retryMode: async () => void retries.count++,
    models: async () => [{ providerID: "test", id: "model", name: "Model" }],
  })
})

// Mutation: restore the optimistic post in the extension's `mode` handler, and the first check fails.
test("the button shows only confirmed modes", async () => {
  const choosing = chat()
    .receive({ type: "mode", mode: "accept-edits" })
    .then(
      () => undefined,
      (error: unknown) => error,
    )
  await Bun.sleep(50)
  // Nothing about the new mode is drawn while the server has not answered.
  expect(drawn()).not.toContain("accept-edits")
  expect(chosen).toEqual(["accept-edits"])

  // The server's state arrives meanwhile, and a webview that loads is given the mode the server last confirmed.
  chat().apply({ type: "mode", view: view("default") })
  expect(drawn().at(-1)).toBe("default")
  expect(drawn()).not.toContain("accept-edits")
  posted.length = 0
  await chat().receive({ type: "ready" })
  // A webview that loads is given that mode, once.
  expect(drawn()).toEqual(["default"])
  expect(drawn()).not.toContain("accept-edits")

  held.resolve()
  expect(await choosing).toBeUndefined()
  expect(drawn()).not.toContain("accept-edits")
  // The server's answer is what the controller reports, and that is drawn.
  chat().apply({ type: "mode", view: view("accept-edits") })
  expect(drawn().at(-1)).toBe("accept-edits")
})

// Matrix row 8.17: the button's error state posts `modeRetry`, and the extension asks the controller to read the mode
// again; it draws nothing itself. Mutation: drop the extension's `modeRetry` case, and no read is asked for.
test("a retry from the button reads the mode again", async () => {
  posted.length = 0
  await chat().receive({ type: "modeRetry" })
  expect(retries.count).toBe(1)
  expect(drawn()).toEqual([])
})
