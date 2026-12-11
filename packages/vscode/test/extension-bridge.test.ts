import { afterAll, expect, mock, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { removeTree } from "../../core/test/fixture/remove-tree"

// What the IDE bridge logs goes to the output channel through `shown`, which keeps its lines (clients-ux-21 part 2,
// class 9; `shown-sinks.test.ts` pins that each line is handed over through it): the failure to start, and a line the
// running bridge logs, here its failure to update the lock. The lock folder is this file's own: XDG_STATE_HOME names a
// temporary folder before the roots the lock folder comes from are read, which happens when the extension loads, and a
// file stands where the lock folder goes, so the bridge cannot use it. Where the file system allows it (not Windows),
// that folder's name holds CSI 2 K and a line break, which each error names, so the log line shows the control written
// out and the line break kept. As in `extension-trust.test.ts` the extension gets a stand-in `vscode` in which every call
// answers with another stand-in, except the output channel, the terminals' environment, the settings, where the bridge
// is on, and the two listeners the bridge follows.
const hostile = process.platform !== "win32"
const state = await fs.realpath(
  await fs.mkdtemp(path.join(os.tmpdir(), hostile ? "orbit-vscode-bridge-\x1b[2K\nnext-" : "orbit-vscode-bridge-")),
)
process.env.XDG_STATE_HOME = state

const logged: string[] = []
const environment = new Map<string, string>()
const listeners = { configuration: [] as Array<(event: unknown) => void>, folders: [] as Array<() => void> }
const setting = { enabled: false }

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
    createOutputChannel: () => ({ appendLine: (line: string) => void logged.push(line), dispose() {} }),
  }),
  workspace: stub({
    textDocuments: [],
    workspaceFolders: [],
    getConfiguration: () =>
      stub({
        inspect: (key: string) => ({ globalValue: key === "ideBridge.enabled" && setting.enabled }),
        get: (_: string, fallback: unknown) => fallback,
      }),
    onDidChangeConfiguration: (listener: (event: unknown) => void) => {
      listeners.configuration.push(listener)
      return stub()
    },
    onDidChangeWorkspaceFolders: (listener: () => void) => {
      listeners.folders.push(listener)
      return stub()
    },
  }),
})

afterAll(() => removeTree(state))

// Each line the bridge logged that starts with `start`, once one is there.
async function logs(start: string) {
  const found = () => logged.filter((line) => line.startsWith(start))
  const deadline = Date.now() + 5_000
  while (found().length === 0 && Date.now() < deadline) await Bun.sleep(10)
  return found()
}

function writtenOut(line: string) {
  if (!hostile) return
  expect(line).not.toContain("\x1b")
  expect(line).toContain("\\x1b[2K\nnext-")
}

test("the bridge logs its failure to start and to update the lock written out, with their lines kept", async () => {
  const { IdeLock } = await import("@orbit/util/ide-lock")
  // Never a file where a lock folder outside this test's own folder goes.
  expect(IdeLock.directory()).toBe(path.join(state, "orbit", "ide"))
  await fs.mkdir(path.dirname(IdeLock.directory()), { recursive: true })
  await Bun.write(IdeLock.directory(), "not a folder")
  setting.enabled = true
  mock.module("vscode", () => ({ default: vscode }))
  const extension = await import("../src/extension")
  extension.activate(
    stub({
      subscriptions: [],
      environmentVariableCollection: {
        replace: (key: string, value: string) => void environment.set(key, value),
        delete: (key: string) => void environment.delete(key),
      },
    }) as Parameters<typeof extension.activate>[0],
  )
  try {
    const failed = await logs("IDE bridge: could not start: ")
    expect(failed).toHaveLength(1)
    writtenOut(failed[0])
    expect(environment.size).toBe(0)

    // The lock folder can be used again, and the person turns the bridge off and on: it starts.
    await fs.rm(IdeLock.directory())
    for (const enabled of [false, true]) {
      setting.enabled = enabled
      for (const listener of listeners.configuration)
        listener({ affectsConfiguration: (key: string) => key === "orbit.ideBridge.enabled" })
    }
    const deadline = Date.now() + 5_000
    while (!environment.has("ORBIT_EDITOR_SSE_PORT") && Date.now() < deadline) await Bun.sleep(10)
    expect(environment.has("ORBIT_EDITOR_SSE_PORT")).toBe(true)

    // A file takes the lock folder's place, and the window's folders change: the lock cannot be updated.
    await removeTree(IdeLock.directory())
    await Bun.write(IdeLock.directory(), "not a folder")
    for (const listener of listeners.folders) listener()
    const update = await logs("IDE bridge: could not update the lock: ")
    expect(update).toHaveLength(1)
    writtenOut(update[0])
    // The lock folder again, so the bridge that is turned off below can remove its lock.
    await fs.rm(IdeLock.directory())
    await fs.mkdir(IdeLock.directory())
  } finally {
    // Turned off, the bridge stops listening and takes its port back from the terminals.
    setting.enabled = false
    for (const listener of listeners.configuration)
      listener({ affectsConfiguration: (key: string) => key === "orbit.ideBridge.enabled" })
    extension.deactivate()
  }
  expect(environment.has("ORBIT_EDITOR_SSE_PORT")).toBe(false)
})
