import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test"
import { plain } from "@orbit/util/plain"
import { shellArgument } from "@orbit/util/shell-argument"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { Item } from "../src/protocol"
import { removeTree } from "../../core/test/fixture/remove-tree"

// clients-ux-21 P5-T1, FU-M1-015 (class 3): in a multi-root workspace the Runs view and the terminal act in the folder
// the chat works in, which is the folder whose trust the chat asked about, not the root of the file in the editor. One
// folder is asked about, shown and acted on. The extension runs in the editor's host, which gives it the `vscode` module,
// so as in `extension-review.test.ts` it gets a stand-in in which every call answers with another stand-in, except the
// calls this row reads: the workspace's folders, the editor the person switches to, the terminals it opens, the Runs
// views it registers, the commands, and the messages and the modal trust question it shows. The chat's controller is the
// real one, connected to a stand-in service through a compiled stand-in `orb` the person's `orbit.executable` names.
// That `orb` writes down the folder each `orb flow` command runs in, so the Runs view's folder is read from the program
// it started.
const temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "orbit-vscode-folders-")))
// The chat's folder and another root of the same workspace, named apart so the test can tell them in any text.
const chatRoot = path.join(temporary, "chat-root-a")
const editorRoot = path.join(temporary, "editor-root-b")
const flowLog = path.join(temporary, "flow.log")
// Every command line the stand-in `orb` was started with.
const callLog = path.join(temporary, "calls.log")
// While this file is there, the stand-in `orb` holds `orb service start` until it is taken away, and then fails.
const stall = path.join(temporary, "stall")
// While this file is there, every `orb flow` command the stand-in `orb` runs fails, as a locked run store makes it.
const flowBroken = path.join(temporary, "flow-broken")
// While this file is there, `orb flow show`, which lists a run's nodes, fails the same way, and every other command works.
const showBroken = path.join(temporary, "show-broken")

type Uri = { scheme: string; fsPath: string; toString(): string }
type Folder = { uri: Uri; name: string; index: number }
const fileUri = (fsPath: string): Uri => ({ scheme: "file", fsPath, toString: () => `file://${fsPath}` })
const workspaceFolders: Folder[] = []
const documents: Array<{ uri: Uri }> = []
const switched: Array<(editor: unknown) => void> = []
// The extension's listeners for a change of the person's settings.
const configured: Array<(event: { affectsConfiguration(key: string): boolean }) => void> = []
// The extension's listeners for a change of the workspace's roots.
const rooted: Array<() => void> = []
const commands = new Map<string, (...args: unknown[]) => unknown>()
const executed: unknown[][] = []
const providers = new Map<string, unknown>()
const trees = new Map<string, unknown>()
// The Runs views made with `createTreeView`, and what the extension set on each: its title, description and message.
const views: Array<{ id: string; options: unknown; shown: Record<string, unknown> }> = []
const terminals: Array<{ cwd?: string; env?: Record<string, string> }> = []
// The trust question, asked as a modal, and every other message the extension shows.
const questions: unknown[][] = []
const messages: string[] = []
const program: { path?: string } = {}
// Whether the person trusts the folder when the trust question is asked; closing it is "Not now".
const answer = { trust: false }
// How many times the Runs view told VS Code to draw it again.
const repaint = { count: 0 }

const stub = (overrides: Record<string, unknown> = {}): unknown =>
  new Proxy(function () {}, {
    get: (_, key) => {
      if (typeof key === "symbol" || key === "then") return undefined
      return key in overrides ? overrides[key] : stub()
    },
    apply: () => stub(),
    construct: () => stub() as object,
  })

// VS Code's event emitter: the extension's events reach the listeners it adds.
class EventEmitter<T> {
  private listeners: Array<(value: T) => void> = []
  event = (listener: (value: T) => void) => {
    this.listeners.push(listener)
    return { dispose: () => (this.listeners = this.listeners.filter((item) => item !== listener)) }
  }
  fire(value: T) {
    for (const listener of this.listeners) listener(value)
  }
  dispose() {
    this.listeners = []
  }
}

// A tree view keeps what the extension sets on it, and answers anything else with a stand-in.
const treeView = (id: string, options: unknown) => {
  const shown: Record<string, unknown> = {}
  views.push({ id, options, shown })
  return new Proxy(function () {}, {
    get: (_, key) => {
      if (typeof key === "symbol" || key === "then") return undefined
      return key in shown ? shown[key] : stub()
    },
    set: (_, key, value) => {
      shown[String(key)] = value
      return true
    },
  })
}

// A tree item keeps what the extension draws on it.
class TreeItem {
  description?: string
  tooltip?: string
  constructor(
    readonly label: string,
    readonly collapsibleState: unknown,
  ) {}
}

const vscode = stub({
  EventEmitter,
  TreeItem,
  window: stub({
    activeTextEditor: undefined,
    onDidChangeActiveTextEditor: (listener: (typeof switched)[number]) => {
      switched.push(listener)
      return stub()
    },
    createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
    registerWebviewViewProvider: (id: string, provider: unknown) => {
      providers.set(id, provider)
      return stub()
    },
    registerTreeDataProvider: (id: string, provider: unknown) => {
      trees.set(id, provider)
      return stub()
    },
    createTreeView: (id: string, options: { treeDataProvider?: unknown }) => {
      if (options?.treeDataProvider) trees.set(id, options.treeDataProvider)
      return treeView(id, options)
    },
    createTerminal: (options: { cwd?: string; env?: Record<string, string> }) => {
      terminals.push(options)
      return { show() {}, dispose() {} }
    },
    // The modal is the trust question, answered with its first button or "Not now" by closing it; any other warning is
    // a message.
    showWarningMessage: async (...args: unknown[]) => {
      if ((args[1] as { modal?: boolean } | undefined)?.modal === true) {
        questions.push(args)
        return answer.trust ? args[2] : undefined
      }
      messages.push(String(args[0]))
    },
    // A gate's decision is made with no note.
    showInputBox: async () => "",
    showErrorMessage: async (...args: unknown[]) => void messages.push(String(args[0])),
    showInformationMessage: async (...args: unknown[]) => void messages.push(String(args[0])),
  }),
  commands: stub({
    registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => {
      commands.set(id, handler)
      return stub()
    },
    executeCommand: async (...args: unknown[]) => void executed.push(args),
  }),
  workspace: stub({
    textDocuments: documents,
    onDidChangeConfiguration: (listener: (typeof configured)[number]) => {
      configured.push(listener)
      return stub()
    },
    workspaceFolders,
    onDidChangeWorkspaceFolders: (listener: (typeof rooted)[number]) => {
      rooted.push(listener)
      return stub()
    },
    getWorkspaceFolder: (uri: Uri) =>
      workspaceFolders.find((folder) => uri.fsPath.startsWith(folder.uri.fsPath + path.sep)),
    // The person's own `orbit.executable` names the stand-in `orb`; every other setting is off, the IDE bridge too.
    getConfiguration: () =>
      stub({
        inspect: (key: string) => ({ globalValue: key === "executable" ? program.path : false }),
        get: (_: string, fallback: unknown) => fallback,
      }),
  }),
})

// The stand-in service: it answers the folder's trust, as the server names it, takes a grant, and answers the config the
// menu reads; it knows no other route. Every trust read is written down with the folder it asked about. An `old` service
// is older than workspace trust: it has no trust route. A `delay` holds the answer to a trust read after the read is
// written down, as a loaded machine does. Each of `holds` holds one trust read, the next to come, until it settles, and
// that read then fails.
const service = { trusted: true, broken: false, old: false, delay: 0, holds: [] as Array<Promise<unknown>> }
const reads: string[] = []
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request) => {
    const url = new URL(request.url)
    if (url.pathname === "/api/location/trust" && request.method === "GET") {
      const directory = url.searchParams.get("location[directory]") ?? ""
      reads.push(directory)
      const hold = service.holds.shift()
      return (hold ?? Bun.sleep(service.delay)).then(() => {
        // A service that cannot answer the read says nothing about trust.
        if (hold || service.broken) return new Response("broken", { status: 500 })
        if (service.old) return new Response("Not Found", { status: 404 })
        return Response.json({ directory, trusted: service.trusted, persistent: true, withheld: [] })
      })
    }
    if (url.pathname === "/api/location/trust" && request.method === "POST")
      return request.json().then((body: { trust: boolean }) => {
        service.trusted = body.trust
        const directory = url.searchParams.get("location[directory]") ?? ""
        return Response.json({ directory, trusted: service.trusted, persistent: true, withheld: [] })
      })
    if (url.pathname === "/api/config/effective")
      return Response.json({ compatibility: true, permissions: { bypass: false, always: true, mode: "default" } })
    return new Response("Not Found", { status: 404 })
  },
})

// The chat's private parts the test goes through, and the read the controller schedules after an event about trust.
type Chat = {
  controller: Promise<unknown> | undefined
  items: Item[]
  unanswered: boolean
  connect(): Promise<unknown>
}
type Controller = { schedule(): void }
const chat = () => providers.get("orbit.chat") as Chat
type Provider = {
  getChildren(entry?: unknown): Promise<unknown[]>
  getTreeItem(entry: unknown): TreeItem
  onDidChangeTreeData(listener: () => void): unknown
}

beforeAll(async () => {
  await fs.mkdir(chatRoot, { recursive: true })
  await fs.mkdir(editorRoot, { recursive: true })
  await Bun.write(path.join(chatRoot, "a.ts"), "export const a = 1\n")
  await Bun.write(path.join(editorRoot, "b.ts"), "export const b = 2\n")
  await standInOrb()
  mock.module("vscode", () => ({ default: vscode }))
  const extension = await import("../src/extension")
  extension.activate(stub({ subscriptions: [] }) as Parameters<typeof extension.activate>[0])
  runs("orbit.runs").onDidChangeTreeData(() => repaint.count++)
}, 120_000)

beforeEach(async () => {
  await fs.rm(stall, { force: true })
  await fs.rm(flowBroken, { force: true })
  await fs.rm(showBroken, { force: true })
  service.broken = false
  service.old = false
  service.delay = 0
  service.holds = []
  answer.trust = false
})

afterAll(async () => {
  await server.stop(true)
  await removeTree(temporary)
})

// The workspace's roots, and the file the person works in, as VS Code reports them.
function workspace(roots: ReadonlyArray<string>) {
  workspaceFolders.splice(
    0,
    workspaceFolders.length,
    ...roots.map((root, index) => ({ uri: fileUri(root), name: path.basename(root), index })),
  )
}
function edit(file: string) {
  const document = { uri: fileUri(file), languageId: "typescript", getText: () => "" }
  documents.splice(0, documents.length, document)
  const at = { line: 0, character: 0 }
  for (const listener of switched) listener({ document, selection: { start: at, end: at } })
}

// The chat connects as a first prompt connects it, in the folder of the file in the editor then, and the test waits for
// the trust answer to reach the window.
async function connect() {
  await disconnect()
  const painted = executed.length
  await chat().connect()
  await until(() => trustPainted(painted))
}

// The window painted a trust answer after the `from`th command the extension ran. `Chat.trusting` paints after it decides
// whether the views list again, so once this holds that decision has been made.
const trustPainted = (from: number) =>
  executed.slice(from).some((call) => call[0] === "setContext" && call[1] === "orbit.untrusted")

// The controller reads trust again, as after `server.connected` or `trust.updated`, and the test waits for the answer to
// reach the window, not only for the read to reach the service.
async function reread(controller: Controller) {
  const painted = executed.length
  controller.schedule()
  await until(() => trustPainted(painted))
  expect(trustPainted(painted)).toBe(true)
}

// The workspace's roots change, as VS Code reports when one is added, removed or moved.
function reroot(roots: ReadonlyArray<string>) {
  workspace(roots)
  for (const listener of rooted) listener()
}

// The person changes a setting, as VS Code reports it.
function configure(key: string) {
  for (const listener of configured) listener({ affectsConfiguration: (affected) => affected === key })
}

// The chat as it is before its first prompt: not connected.
async function disconnect() {
  const previous = (await chat().controller) as { dispose(): void } | undefined
  previous?.dispose()
  chat().controller = undefined
}

// The Runs view waits 300 ms before it asks to be drawn again, so once this has passed every repaint asked for before
// it has happened.
const settled = () => Bun.sleep(350)

async function until(done: () => boolean, deadline = Date.now() + 10_000) {
  while (!done() && Date.now() < deadline) await Bun.sleep(10)
}

async function command(id: string, ...args: unknown[]) {
  await commands.get(id)!(...args)
}

const flows = async () =>
  (await Bun.file(flowLog).exists())
    ? (await Bun.file(flowLog).text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { args: string[]; cwd: string; pwd: string })
    : []
// A folder as the host reports it; Windows compares names without case.
const same = (left: string | undefined) =>
  left === undefined ? undefined : process.platform === "win32" ? path.resolve(left).toLowerCase() : path.resolve(left)
const calls = async () =>
  (await Bun.file(callLog).exists())
    ? (await Bun.file(callLog).text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[])
    : []
const runs = (id: string) => trees.get(id) as Provider
// Every text the extension set on the Runs views with this ID: their titles, descriptions and messages.
const titled = (id: string) =>
  views
    .filter((view) => view.id === id)
    .flatMap((view) => [view.shown.title, view.shown.description, view.shown.message])
    .filter((text): text is string => typeof text === "string")
// What the last Runs view with this ID shows beside its title, and the message it shows instead of runs.
const shown = (id: string) => views.filter((view) => view.id === id).at(-1)?.shown ?? {}
const notes = () => [
  ...chat()
    .items.filter((item) => item.type === "note")
    .map((item) => (item as { text: string }).text),
  ...messages,
]

// Row 34, the control: with one root the Runs view and the terminal act in it, as before.
test("with one root the Runs view and the terminal use that root", async () => {
  service.trusted = true
  workspace([chatRoot])
  edit(path.join(chatRoot, "a.ts"))
  await connect()
  const before = { terminals: terminals.length, flows: (await flows()).length, questions: questions.length }

  await command("orbit.openTerminal")
  await until(() => terminals.length > before.terminals)
  expect(terminals.slice(before.terminals).map((terminal) => same(terminal.cwd))).toEqual([same(chatRoot)])

  await runs("orbit.runs").getChildren()
  expect((await flows()).slice(before.flows).map((entry) => [entry.args.slice(0, 2), same(entry.cwd)])).toEqual([
    [["flow", "ls"], same(chatRoot)],
  ])
  expect(questions.length).toBe(before.questions)
}, 60_000)

// Row 32 (class 3): the chat works in root A, and the person then opens a file of root B. The Runs view lists A's runs
// and names A, and the terminals open in A, which is the one folder whose trust was read.
// Mutation: the Runs view's and `orbit.openTerminal`'s folder back to `directory(editor)`, and every check of A fails.
test("Runs view and terminal use the chat's folder in a multi-root workspace", async () => {
  service.trusted = true
  workspace([chatRoot, editorRoot])
  edit(path.join(chatRoot, "a.ts"))
  const read = reads.length
  await connect()
  edit(path.join(editorRoot, "b.ts"))
  const before = { terminals: terminals.length, flows: (await flows()).length, questions: questions.length }

  await command("orbit.openTerminal")
  await until(() => terminals.length > before.terminals)
  const opened = terminals.slice(before.terminals)
  expect(opened.map((terminal) => same(terminal.cwd))).toEqual([same(chatRoot)])
  // An older orb took its working folder from PWD.
  expect(opened.map((terminal) => same(terminal.env?.PWD))).toEqual([same(chatRoot)])

  await runs("orbit.runs").getChildren()
  await runs("orbit.runs.explorer").getChildren()
  const listed = (await flows()).slice(before.flows)
  expect(listed.map((entry) => [entry.args.slice(0, 2), same(entry.cwd), same(entry.pwd)])).toEqual([
    [["flow", "ls"], same(chatRoot), same(chatRoot)],
    [["flow", "ls"], same(chatRoot), same(chatRoot)],
  ])

  // A run's own terminal opens in the folder the view lists.
  await command("orbit.runs.resume", { kind: "run", run: "run_folders" })
  await until(() => terminals.length > before.terminals + 1)
  expect(terminals.slice(before.terminals + 1).map((terminal) => same(terminal.cwd))).toEqual([same(chatRoot)])

  // The views name the folder they list, in either place the Runs view is shown, by its name alone while no other root
  // has that name.
  for (const id of ["orbit.runs", "orbit.runs.explorer"]) {
    expect({ id, description: shown(id).description }).toEqual({ id, description: path.basename(chatRoot) })
    expect({ id, names: titled(id).some((text) => text.includes(path.basename(chatRoot))) }).toEqual({
      id,
      names: true,
    })
    expect({ id, other: titled(id).some((text) => text.includes(path.basename(editorRoot))) }).toEqual({
      id,
      other: false,
    })
  }

  // One folder's trust was read, A's, and nothing was asked.
  expect(reads.length).toBeGreaterThan(read)
  expect(new Set(reads.slice(read).map(same))).toEqual(new Set([same(chatRoot)]))
  expect(questions.length).toBe(before.questions)
}, 60_000)

// Row 33 (class 3, class 13): the chat's folder A is not trusted. Before the terminal or the Runs view acts in it, the
// controller's trust gate asks about A once; the person answers "Not now". A note names A with the advice to trust it
// (`orb trust <A>`, sweep-m6-a-session-p1's form), and nothing opens: no terminal, and no `orb flow` in either root.
// Mutation: skip the gate in `orbit.openTerminal`, and the question is never asked and a terminal opens.
test("the chat's untrusted folder is asked about once, and a refusal names it in the advice form", async () => {
  service.trusted = false
  workspace([chatRoot, editorRoot])
  edit(path.join(chatRoot, "a.ts"))
  const read = reads.length
  await connect()
  edit(path.join(editorRoot, "b.ts"))
  const before = { terminals: terminals.length, flows: (await flows()).length, questions: questions.length }
  const advice = `orb trust ${shellArgument(chatRoot)}`

  await command("orbit.openTerminal")
  await until(() => notes().some((text) => text.includes(advice)) || terminals.length > before.terminals)
  // The gate asked about A, once.
  expect(questions.slice(before.questions).map((question) => String(question[0]))).toEqual([
    `Trust ${plain(chatRoot)}?`,
  ])
  const refusal = notes().find((text) => text.includes(advice))
  expect(refusal).toContain(plain(chatRoot))
  expect(refusal).not.toContain(path.basename(editorRoot))
  expect(terminals.length).toBe(before.terminals)

  // The Runs view lists nothing in an untrusted folder, and the question is not asked again.
  expect(await runs("orbit.runs").getChildren()).toEqual([])
  await command("orbit.runs.resume", { kind: "run", run: "run_folders" })
  await command("orbit.openTerminal")
  await Bun.sleep(100)
  expect(await flows()).toHaveLength(before.flows)
  expect(terminals.length).toBe(before.terminals)
  expect(questions.length).toBe(before.questions + 1)
  // Only A's trust was read.
  expect(new Set(reads.slice(read).map(same))).toEqual(new Set([same(chatRoot)]))
}, 60_000)

// Every other Runs view action takes the same folder: a run's nodes, the watch terminal, clean, and a gate's approve and
// reject all act in the chat's root A while the editor is in B.
// Mutation: any of them back to the editor's root, and its row names B.
test("every Runs view action acts in the chat's folder in a multi-root workspace", async () => {
  service.trusted = true
  // B comes first, so an action that took the first root instead of the chat's would act in B.
  workspace([editorRoot, chatRoot])
  edit(path.join(chatRoot, "a.ts"))
  await connect()
  edit(path.join(editorRoot, "b.ts"))
  const before = { terminals: terminals.length, flows: (await flows()).length, questions: questions.length }

  await runs("orbit.runs").getChildren()
  await runs("orbit.runs").getChildren({ kind: "run", run: "run_folders" })
  await command("orbit.runs.clean")
  await command("orbit.runs.approve", { kind: "node", run: "run_folders", node: "gate_one" })
  await command("orbit.runs.reject", { kind: "node", run: "run_folders", node: "gate_one" })
  await command("orbit.runs.watch", { kind: "run", run: "run_folders" })
  await until(() => terminals.length > before.terminals)

  expect((await flows()).slice(before.flows).map((entry) => [entry.args.slice(0, 2), same(entry.cwd)])).toEqual([
    [["flow", "ls"], same(chatRoot)],
    [["flow", "show"], same(chatRoot)],
    [["flow", "clean"], same(chatRoot)],
    [["flow", "approve"], same(chatRoot)],
    [["flow", "approve"], same(chatRoot)],
  ])
  expect(terminals.slice(before.terminals).map((terminal) => [same(terminal.cwd), same(terminal.env?.PWD)])).toEqual([
    [same(chatRoot), same(chatRoot)],
  ])
  expect(questions.length).toBe(before.questions)
}, 60_000)

// A listing asks nothing: with A untrusted and not yet asked about, the views list nothing and say why, naming A in the
// advice form. Each action, in a chat that has not asked yet, asks about A once and then starts nothing, with a message
// that names A in the advice form.
// Mutation: ask before a listing too, and the listing's check of the questions fails; take the question or the gate from
// clean, approve, reject or watch, and its row asks nothing or starts a run or a terminal.
test("in an untrusted chat folder the Runs view says why it lists nothing, and each action asks and starts nothing", async () => {
  service.trusted = false
  workspace([chatRoot, editorRoot])
  edit(path.join(chatRoot, "a.ts"))
  await connect()
  edit(path.join(editorRoot, "b.ts"))
  const advice = `orb trust ${shellArgument(chatRoot)}`
  const asked = questions.length

  expect(await runs("orbit.runs.explorer").getChildren()).toEqual([])
  expect(questions.length).toBe(asked)
  for (const id of ["orbit.runs", "orbit.runs.explorer"]) {
    const shown = views.filter((view) => view.id === id).map((view) => view.shown.message)
    expect({ id, message: shown.at(-1) }).toEqual({ id, message: expect.stringContaining(advice) })
    expect(shown.at(-1)).toContain(plain(chatRoot))
  }

  const actions: Array<[string, unknown?]> = [
    ["orbit.runs.clean"],
    ["orbit.runs.approve", { kind: "node", run: "run_folders", node: "gate_one" }],
    ["orbit.runs.reject", { kind: "node", run: "run_folders", node: "gate_one" }],
    ["orbit.runs.watch", { kind: "run", run: "run_folders" }],
  ]
  for (const [id, entry] of actions) {
    edit(path.join(chatRoot, "a.ts"))
    await connect()
    edit(path.join(editorRoot, "b.ts"))
    const before = {
      terminals: terminals.length,
      flows: (await flows()).length,
      questions: questions.length,
      messages: messages.length,
    }
    await command(id, entry)
    await Bun.sleep(50)
    expect({ id, asked: questions.slice(before.questions).map((question) => String(question[0])) }).toEqual({
      id,
      asked: [`Trust ${plain(chatRoot)}?`],
    })
    expect({ id, refused: messages.slice(before.messages).map((text) => text.includes(advice)) }).toEqual({
      id,
      refused: [true],
    })
    expect({ id, flows: (await flows()).length, terminals: terminals.length }).toEqual({
      id,
      flows: before.flows,
      terminals: before.terminals,
    })
  }
}, 60_000)

// Class 7: a trust read that fails says nothing about trust, so nothing is listed and the view says the service could not
// answer for A.
// Mutation: treat a failed read as trusted, and a run is listed.
test("the Runs view lists nothing when the trust read fails", async () => {
  service.trusted = true
  service.broken = true
  workspace([chatRoot, editorRoot])
  edit(path.join(chatRoot, "a.ts"))
  await disconnect()
  await chat().connect()
  const before = (await flows()).length

  expect(await runs("orbit.runs").getChildren()).toEqual([])
  expect(shown("orbit.runs").message).toContain(`could not say whether ${plain(chatRoot)} is trusted`)
  expect(await flows()).toHaveLength(before)
}, 60_000)

// Class 7: an earlier answer is not this one. A was trusted when the chat connected; then a read fails, and the view
// lists nothing and the terminal does not open, as when the first read failed. The view no longer names A either, so it
// does not read as listing A with nothing in it.
// Mutation: let `Controller.workFolder` fall back to the answer it read before, and A is listed and the terminal opens;
// keep the view's description on a refusal, and it still names A.
test("a trust read that fails after an earlier answer lists and starts nothing", async () => {
  service.trusted = true
  workspace([chatRoot, editorRoot])
  edit(path.join(chatRoot, "a.ts"))
  await connect()
  await runs("orbit.runs").getChildren()
  expect(shown("orbit.runs").description).toBe(path.basename(chatRoot))
  const before = { flows: (await flows()).length, terminals: terminals.length, messages: messages.length }

  service.broken = true
  expect(await runs("orbit.runs").getChildren()).toEqual([])
  expect(shown("orbit.runs").message).toContain(`could not say whether ${plain(chatRoot)} is trusted`)
  expect(shown("orbit.runs").description).toBeUndefined()
  await command("orbit.openTerminal")
  expect(messages.slice(before.messages)).toEqual([
    expect.stringContaining(`could not say whether ${plain(chatRoot)} is trusted`),
  ])
  expect({ flows: (await flows()).length, terminals: terminals.length }).toEqual({
    flows: before.flows,
    terminals: before.terminals,
  })
}, 60_000)

// Class 3, one trust read per refresh: a refresh lists the root, which reads A's trust once and names A, and then the
// runs the person expanded, whose nodes are listed in A with no trust read of their own. A read that would fail by then
// is not made, so the views keep naming A with no message, the chat does not take the views to list a refusal, and
// nothing says the service could not answer. Once a later root listing is refused, an expanded run lists no nodes in A.
// Mutation: read the folder for a node listing again, and the reads count 3, the views lose A's name and say the service
// could not answer; keep the root's folder after a refusal, and the last node listing runs `orb flow show` in A.
test("a refresh of the Runs view reads trust once, and its expanded runs list their nodes in the folder it names", async () => {
  service.trusted = true
  workspace([chatRoot, editorRoot])
  edit(path.join(chatRoot, "a.ts"))
  await connect()
  edit(path.join(editorRoot, "b.ts"))
  const before = { reads: reads.length, flows: (await flows()).length, messages: messages.length }

  await runs("orbit.runs").getChildren()
  service.broken = true
  await runs("orbit.runs").getChildren({ kind: "run", run: "run_folders" })
  await runs("orbit.runs").getChildren({ kind: "run", run: "run_other" })
  // A node has no children, so it starts no `orb flow`.
  expect(await runs("orbit.runs").getChildren({ kind: "node", run: "run_folders", node: "gate_one" })).toEqual([])

  expect(reads.length - before.reads).toBe(1)
  for (const id of ["orbit.runs", "orbit.runs.explorer"])
    expect({ id, description: shown(id).description, message: shown(id).message }).toEqual({
      id,
      description: path.basename(chatRoot),
      message: undefined,
    })
  expect(chat().unanswered).toBe(false)
  expect(messages.slice(before.messages)).toEqual([])
  expect((await flows()).slice(before.flows).map((entry) => [entry.args.slice(0, 3), same(entry.cwd)])).toEqual([
    [["flow", "ls", "--format"], same(chatRoot)],
    [["flow", "show", "run_folders"], same(chatRoot)],
    [["flow", "show", "run_other"], same(chatRoot)],
  ])

  const refused = (await flows()).length
  expect(await runs("orbit.runs").getChildren()).toEqual([])
  expect(shown("orbit.runs").message).toContain(`could not say whether ${plain(chatRoot)} is trusted`)
  expect(await runs("orbit.runs").getChildren({ kind: "run", run: "run_folders" })).toEqual([])
  expect(await flows()).toHaveLength(refused)
}, 60_000)

// Class 3, a node listing that fails (coordinator decision of 12 December, after review round 6): its error shows on that
// run alone, as the run's one child, with the whole error in its tooltip. The views keep naming the folder the refresh
// read, with no message, no window notice speaks for one run, and the run beside it still lists its nodes in that
// folder, with no trust read of its own.
// Mutation: on a failed node listing, set every view's description to undefined and its message to "Could not list
// runs", and the views row fails; show the failure as a window error again (`this.fail`), and the notices row fails;
// return no children, and the child row fails.
test("a node listing that fails shows its error on that run only, and the views still name the folder", async () => {
  service.trusted = true
  workspace([chatRoot, editorRoot])
  edit(path.join(chatRoot, "a.ts"))
  await connect()
  const before = { reads: reads.length, messages: messages.length, flows: (await flows()).length }

  await runs("orbit.runs").getChildren()
  await Bun.write(showBroken, "")
  const failed = await runs("orbit.runs").getChildren({ kind: "run", run: "run_folders" })
  await fs.rm(showBroken, { force: true })
  const listed = await runs("orbit.runs").getChildren({ kind: "run", run: "run_other" })

  expect(failed).toHaveLength(1)
  const child = runs("orbit.runs").getTreeItem(failed[0])
  expect({ label: child.label, tooltip: child.tooltip }).toEqual({
    label: "Could not read run_folders: the run store is locked",
    tooltip: "the run store is locked",
  })
  // The failure is an entry of its own, so it has no children and no actions.
  expect(await runs("orbit.runs").getChildren(failed[0])).toEqual([])
  expect(listed).toEqual([])
  for (const id of ["orbit.runs", "orbit.runs.explorer"])
    expect({ id, description: shown(id).description, message: shown(id).message }).toEqual({
      id,
      description: path.basename(chatRoot),
      message: undefined,
    })
  expect(messages.slice(before.messages)).toEqual([])
  expect(reads.length - before.reads).toBe(1)
  expect((await flows()).slice(before.flows).map((entry) => [entry.args.slice(0, 3), same(entry.cwd)])).toEqual([
    [["flow", "ls", "--format"], same(chatRoot)],
    [["flow", "show", "run_folders"], same(chatRoot)],
    [["flow", "show", "run_other"], same(chatRoot)],
  ])
}, 60_000)

// A root listing that fails is an error of that listing alone: the views list nothing and show the error, and they still
// name the folder whose trust the refresh read, which the listing ran in (class 3).
// Mutation: drop the catch on the root listing in `RunsView.getChildren`, and the refresh rejects with no error shown.
test("a root listing that fails shows its error, lists nothing, and still names the chat's folder", async () => {
  service.trusted = true
  workspace([chatRoot, editorRoot])
  edit(path.join(chatRoot, "a.ts"))
  await connect()
  const before = { messages: messages.length, flows: (await flows()).length }
  await Bun.write(flowBroken, "")

  expect(await runs("orbit.runs").getChildren()).toEqual([])
  expect(messages.slice(before.messages)).toEqual(["Could not list runs: the run store is locked"])
  expect((await flows()).slice(before.flows).map((entry) => [entry.args.slice(0, 2), same(entry.cwd)])).toEqual([
    [["flow", "ls"], same(chatRoot)],
  ])
  for (const id of ["orbit.runs", "orbit.runs.explorer"])
    expect({ id, description: shown(id).description, message: shown(id).message }).toEqual({
      id,
      description: path.basename(chatRoot),
      message: undefined,
    })
}, 60_000)

// Class 7, an old server: a service older than workspace trust never answers the read, so trying again does not help.
// The view and an action say so and give the advice to restart it, naming A, and nothing is listed, asked or opened.
// Mutation: drop the `unchecked` refusal from `Controller.workFolder`, and both say to try again in a moment.
test("a service older than workspace trust is refused with the advice to restart it", async () => {
  service.trusted = true
  service.old = true
  workspace([chatRoot, editorRoot])
  edit(path.join(chatRoot, "a.ts"))
  await connect()
  edit(path.join(editorRoot, "b.ts"))
  const before = {
    flows: (await flows()).length,
    terminals: terminals.length,
    messages: messages.length,
    questions: questions.length,
  }
  const advice = `older than workspace trust and cannot say whether ${plain(chatRoot)} is trusted`

  expect(await runs("orbit.runs").getChildren()).toEqual([])
  expect(shown("orbit.runs").message).toContain(advice)
  expect(shown("orbit.runs").message).toContain("Run `orb service restart`")

  // A notification draws a code span and a link from its markup, so the terminal's and a Runs view action's message
  // carry the advice with its backticks escaped (class 9, `noticeText`); the view's own message is plain text and keeps
  // them.
  // Mutation: hand either refusal to `showWarningMessage` without `noticeText`, and its backticks are bare.
  await command("orbit.openTerminal")
  await command("orbit.runs.clean")
  expect(messages.slice(before.messages)).toEqual([expect.stringContaining(advice), expect.stringContaining(advice)])
  expect(messages.slice(before.messages)).toEqual([
    expect.stringContaining("Run \\`orb service restart\\`."),
    expect.stringContaining("Run \\`orb service restart\\`."),
  ])
  expect({ flows: (await flows()).length, terminals: terminals.length, questions: questions.length }).toEqual({
    flows: before.flows,
    terminals: before.terminals,
    questions: before.questions,
  })
}, 60_000)

// Class 7, an old server restarted: once the service answers the read, the views are drawn again and list A, though
// neither answer held anything back. A service that cannot say is a change from one that says A is trusted.
// Mutation: count "cannot say" as "trusted" in `Chat.trusting`, and the views keep the advice to restart.
test("the Runs view lists again once a service older than workspace trust answers", async () => {
  service.trusted = true
  service.old = true
  workspace([chatRoot, editorRoot])
  edit(path.join(chatRoot, "a.ts"))
  await connect()
  expect(await runs("orbit.runs").getChildren()).toEqual([])
  expect(shown("orbit.runs").message).toContain("Run `orb service restart`")
  await settled()
  const before = { repaints: repaint.count, flows: (await flows()).length, terminals: terminals.length }

  service.old = false
  await command("orbit.openTerminal")
  expect(terminals.slice(before.terminals).map((terminal) => same(terminal.cwd))).toEqual([same(chatRoot)])
  await until(() => repaint.count > before.repaints)
  expect(repaint.count).toBeGreaterThan(before.repaints)
  await runs("orbit.runs").getChildren()
  expect(shown("orbit.runs").message).toBeUndefined()
  expect((await flows()).slice(before.flows).map((entry) => [entry.args.slice(0, 2), same(entry.cwd)])).toEqual([
    [["flow", "ls"], same(chatRoot)],
  ])
}, 60_000)

// Class 3, what is shown follows the trust answer: A is not trusted and the views say so. The person then trusts A
// through the question an action asks, the terminal opens in A, and the views are drawn again: they list A's runs and
// show no message, without a manual refresh or a write to the run store.
// Mutation: drop the refresh from `Chat.trusting`, and the views are never drawn again; refresh on every trust read, and
// a listing draws them again.
test("the Runs view lists again once the chat's folder is trusted", async () => {
  service.trusted = false
  workspace([chatRoot, editorRoot])
  edit(path.join(chatRoot, "a.ts"))
  await connect()
  edit(path.join(editorRoot, "b.ts"))
  expect(await runs("orbit.runs").getChildren()).toEqual([])
  expect(shown("orbit.runs").message).toContain(`orb trust ${shellArgument(chatRoot)}`)
  await settled()
  const before = { repaints: repaint.count, flows: (await flows()).length, terminals: terminals.length }

  answer.trust = true
  await command("orbit.openTerminal")
  expect(terminals.slice(before.terminals).map((terminal) => same(terminal.cwd))).toEqual([same(chatRoot)])
  await until(() => repaint.count > before.repaints)
  expect(repaint.count).toBeGreaterThan(before.repaints)
  await settled()

  // A listing reads trust too, and an answer that did not change does not draw the views again, or they would list
  // forever.
  const repaints = repaint.count
  await runs("orbit.runs").getChildren()
  expect(shown("orbit.runs").message).toBeUndefined()
  expect(shown("orbit.runs").description).toBe(path.basename(chatRoot))
  expect((await flows()).slice(before.flows).map((entry) => [entry.args.slice(0, 2), same(entry.cwd)])).toEqual([
    [["flow", "ls"], same(chatRoot)],
  ])
  await settled()
  expect(repaint.count).toBe(repaints)
}, 60_000)

// Class 3: when orb does not start, the view and an action say so and nothing is listed. Once the chat connects, the
// views are drawn again, though the trust answer is the one they had before, and list A's runs.
// Mutation: drop both redraws this connection makes, the one when the chat connects and the one `Chat.trusting` makes
// for a view that showed no trust answer, and the views keep saying that orb did not start. The next test pins the
// first alone.
test("the Runs view says orb did not start, and lists again once the chat connects", async () => {
  service.trusted = true
  workspace([chatRoot, editorRoot])
  edit(path.join(chatRoot, "a.ts"))
  await connect()
  await disconnect()
  const before = { flows: (await flows()).length, messages: messages.length }
  const chosen = program.path
  program.path = path.join(temporary, "missing", process.platform === "win32" ? "orb.exe" : "orb")
  // The chat is connecting when the view lists, and the connection fails.
  const failing = chat().connect()
  const listed = await runs("orbit.runs").getChildren()
  await failing
  await command("orbit.runs.clean")
  program.path = chosen
  expect(listed).toEqual([])
  expect(shown("orbit.runs").message).toContain("orb did not start")
  expect(messages.slice(before.messages)).toEqual([expect.stringContaining("orb did not start")])
  expect(await flows()).toHaveLength(before.flows)
  await settled()

  const repaints = repaint.count
  await connect()
  await until(() => repaint.count > repaints)
  expect(repaint.count).toBeGreaterThan(repaints)
  await runs("orbit.runs").getChildren()
  expect(shown("orbit.runs").message).toBeUndefined()
  expect((await flows()).slice(before.flows).map((entry) => [entry.args.slice(0, 2), same(entry.cwd)])).toEqual([
    [["flow", "ls"], same(chatRoot)],
  ])
}, 60_000)

// Class 7: orb did not start, and then the chat connects but its trust read fails, so no trust answer is published that
// would draw the views again. They are drawn again because the chat connected, and say that the server could not say
// whether A is trusted, not that orb did not start; nothing is listed.
// Mutation: drop the refresh when the chat connects, and the views keep saying that orb did not start.
test("the Runs view stops saying orb did not start once the chat connects, though its trust read fails", async () => {
  service.trusted = true
  workspace([chatRoot, editorRoot])
  edit(path.join(chatRoot, "a.ts"))
  await disconnect()
  const chosen = program.path
  program.path = path.join(temporary, "missing", process.platform === "win32" ? "orb.exe" : "orb")
  const failing = chat().connect()
  expect(await runs("orbit.runs").getChildren()).toEqual([])
  await failing
  program.path = chosen
  expect(shown("orbit.runs").message).toContain("orb did not start")
  await settled()
  const before = { repaints: repaint.count, flows: (await flows()).length }

  service.broken = true
  await chat().connect()
  await until(() => repaint.count > before.repaints)
  expect(repaint.count).toBeGreaterThan(before.repaints)
  expect(await runs("orbit.runs").getChildren()).toEqual([])
  expect(shown("orbit.runs").message).toContain(`could not say whether ${plain(chatRoot)} is trusted`)
  expect(await flows()).toHaveLength(before.flows)
}, 60_000)

// Class 3, what is shown goes stale: A was trusted, then a read fails and the views say the server could not say, though
// the last answer published was "trusted". When the service answers again, as after `server.connected` or
// `trust.updated`, the controller reads trust through its own event path, the answer is "trusted" once more, and the
// views are drawn again without a manual refresh or a write to the run store. They list A with no message, and a read
// with the same answer after that does not draw them again.
// Mutation: drop `this.unanswered` from `Chat.answered`'s condition, or the marker from `Controller.workFolder`'s refusal,
// and the views keep saying the server could not say; draw the views on every trust answer in `Chat.trusting`, and the
// read with the same answer, held 150 ms by the service, draws them again.
test("the Runs view lists again once the service answers after a failed trust read", async () => {
  service.trusted = true
  workspace([chatRoot, editorRoot])
  edit(path.join(chatRoot, "a.ts"))
  await connect()
  await runs("orbit.runs").getChildren()
  expect(shown("orbit.runs").message).toBeUndefined()
  service.broken = true
  expect(await runs("orbit.runs").getChildren()).toEqual([])
  expect(shown("orbit.runs").message).toContain(`could not say whether ${plain(chatRoot)} is trusted`)
  await settled()
  const before = { repaints: repaint.count, flows: (await flows()).length, reads: reads.length }

  service.broken = false
  const controller = (await chat().controller) as Controller
  controller.schedule()
  await until(() => reads.length > before.reads)
  await until(() => repaint.count > before.repaints)
  expect(repaint.count).toBeGreaterThan(before.repaints)
  await settled()

  await runs("orbit.runs").getChildren()
  expect(shown("orbit.runs").message).toBeUndefined()
  expect(shown("orbit.runs").description).toBe(path.basename(chatRoot))
  expect((await flows()).slice(before.flows).map((entry) => [entry.args.slice(0, 2), same(entry.cwd)])).toEqual([
    [["flow", "ls"], same(chatRoot)],
  ])
  await settled()
  const repaints = repaint.count
  service.delay = 150
  await reread(controller)
  await settled()
  expect(repaint.count).toBe(repaints)
}, 60_000)

// Class 3, what is shown goes stale while a listing waits. Each row forces the moment: the listing's own trust read is
// held until something else has come, and then fails, or `orb service start` is held while the listing waits for it and
// the person changes orbit.executable, and then fails. A listing counts the trust answers and changes of
// orbit.executable from its start (`Chat.workFolder`), so an answer that came while it waited draws the views again
// once the listing ends in a refusal no answer decided, and they then list what stands. With nothing come meanwhile the
// refusal stays and the views are not drawn again.
// Mutation: drop the count check in `Chat.workFolder`, and the rows "the same answer" and "orbit.executable changes"
// keep the refusal; draw the views on every such refusal instead, and the row "nothing comes" is drawn again.
const raced = [
  {
    name: "the same answer comes while the listing's read is held, then that read fails",
    come: "trusted",
    drawn: true,
  },
  {
    name: "another answer comes while the listing's read is held, then that read fails",
    come: "untrusted",
    drawn: true,
  },
  { name: "nothing comes while the listing's read is held, then that read fails", come: "nothing", drawn: false },
  { name: "orbit.executable changes while the listing waits for orb to start", come: "setting", drawn: true },
] as const
test.each(raced)(
  "the Runs view lists again when $name",
  async (row) => {
    service.trusted = true
    workspace([chatRoot, editorRoot])
    edit(path.join(chatRoot, "a.ts"))
    const setting = row.come === "setting"
    // The views list A, with the chat connected, or for the setting before it connects.
    if (setting) await disconnect()
    if (!setting) await connect()
    await runs("orbit.runs").getChildren()
    expect(shown("orbit.runs").description).toBe(path.basename(chatRoot))
    await settled()
    const before = { repaints: repaint.count, reads: reads.length, calls: (await calls()).length }
    const release = Promise.withResolvers<void>()
    if (!setting) service.holds.push(release.promise)
    if (setting) await Bun.write(stall, "")
    const failing = setting ? chat().connect() : undefined
    const listing = runs("orbit.runs").getChildren()
    if (!setting) await until(() => reads.length > before.reads)
    // `orb service start` is held; the person changes the setting meanwhile, and then the start fails.
    if (setting) {
      const deadline = Date.now() + 10_000
      const started = async () => (await calls()).slice(before.calls).some((call) => call.includes("start"))
      while (!(await started()) && Date.now() < deadline) await Bun.sleep(10)
      expect(await started()).toBe(true)
      configure("orbit.executable")
      await fs.rm(stall)
    }
    if (row.come === "trusted" || row.come === "untrusted") {
      service.trusted = row.come === "trusted"
      await reread((await chat().controller) as Controller)
    }
    release.resolve()
    expect(await listing).toEqual([])
    await failing
    expect(shown("orbit.runs").message).toEqual(
      expect.stringContaining(setting ? "orb did not start" : `could not say whether ${plain(chatRoot)} is trusted`),
    )
    // A row that is drawn waits for it; the row that is not then waits as long as a redraw takes.
    if (row.drawn) await until(() => repaint.count > before.repaints)
    await settled()
    expect({ row: row.come, drawn: repaint.count > before.repaints }).toEqual({ row: row.come, drawn: row.drawn })

    const flowed = (await flows()).length
    await runs("orbit.runs").getChildren()
    if (row.come === "untrusted") {
      expect(shown("orbit.runs").message).toEqual(expect.stringContaining(`${plain(chatRoot)} is not trusted`))
      expect(await flows()).toHaveLength(flowed)
    }
    if (row.come !== "untrusted") {
      expect(shown("orbit.runs").message).toBeUndefined()
      expect(shown("orbit.runs").description).toBe(path.basename(chatRoot))
      expect((await flows()).slice(flowed).map((entry) => [entry.args.slice(0, 2), same(entry.cwd)])).toEqual([
        [["flow", "ls"], same(chatRoot)],
      ])
    }
    service.trusted = true
  },
  60_000,
)

// Class 3, an action's refusal is a message, not what the views show: A is trusted and listed, then an action is refused
// because the read failed, and the service answers again. The views showed nothing stale, so they are not drawn again.
// Mutation: record an action's refusal as the views' state too, or draw the views on every trust answer in
// `Chat.trusting`, and the answer, held 150 ms by the service, draws them again.
test("an action refused by a failed trust read does not draw the Runs view again", async () => {
  service.trusted = true
  workspace([chatRoot, editorRoot])
  edit(path.join(chatRoot, "a.ts"))
  await connect()
  await runs("orbit.runs").getChildren()
  expect(shown("orbit.runs").message).toBeUndefined()
  const before = { messages: messages.length, reads: reads.length }
  service.broken = true
  await command("orbit.openTerminal")
  expect(messages.slice(before.messages)).toEqual([
    expect.stringContaining(`could not say whether ${plain(chatRoot)} is trusted`),
  ])
  await settled()
  const repaints = repaint.count

  service.broken = false
  service.delay = 150
  await reread((await chat().controller) as Controller)
  await settled()
  expect(repaint.count).toBe(repaints)
}, 60_000)

// The same for orb that did not start: a listing while the chat connects says so when the connection fails. Until the
// chat connects, a listing lists the root of the file in view, so the views are drawn again when the person fixes
// orbit.executable, and when a later connection fails too, and then list A with no message and without connecting.
// The failed connection the views waited on leaves them saying so, and another setting, or the fix again after the views
// listed, does not draw them.
// Mutation: drop the redraw on a change of orbit.executable, or on a failed connection, and its row keeps saying that
// orb did not start; drop the `this.unanswered` check from `Chat.answered`, or its reset from a listing before the chat
// connects, and the fix after the views listed draws them again; drop the check from the failed connection, and the
// connection the views waited on draws them at once.
test("the Runs view lists again after orb did not start, once the setting is fixed or a connection fails", async () => {
  service.trusted = true
  workspace([chatRoot, editorRoot])
  edit(path.join(chatRoot, "a.ts"))
  const chosen = program.path
  const missing = path.join(temporary, "missing", process.platform === "win32" ? "orb.exe" : "orb")
  const change = (key: string) => {
    for (const listener of configured) listener({ affectsConfiguration: (affected) => affected === key })
  }
  const rows: Array<[string, () => Promise<unknown>]> = [
    [
      "the setting is fixed",
      async () => {
        program.path = chosen
        change("orbit.executable")
      },
    ],
    [
      "a later connection fails",
      async () => {
        await chat().connect()
        program.path = chosen
      },
    ],
  ]
  for (const [row, fix] of rows) {
    await disconnect()
    await settled()
    const start = repaint.count
    program.path = missing
    const failing = chat().connect()
    expect({ row, listed: await runs("orbit.runs").getChildren() }).toEqual({ row, listed: [] })
    await failing
    expect({ row, message: shown("orbit.runs").message }).toEqual({
      row,
      message: expect.stringContaining("orb did not start"),
    })
    // The failed connection the views waited on leaves them saying so.
    await settled()
    expect({ row, repaints: repaint.count }).toEqual({ row, repaints: start })
    const before = { repaints: repaint.count, flows: (await flows()).length }

    change("orbit.context.includeOpenFile")
    await settled()
    expect({ row, repaints: repaint.count }).toEqual({ row, repaints: before.repaints })

    await fix()
    await until(() => repaint.count > before.repaints)
    expect({ row, drawn: repaint.count > before.repaints }).toEqual({ row, drawn: true })
    await settled()
    await runs("orbit.runs").getChildren()
    expect({ row, message: shown("orbit.runs").message }).toEqual({ row, message: undefined })
    expect({
      row,
      listed: (await flows()).slice(before.flows).map((entry) => [entry.args.slice(0, 2), same(entry.cwd)]),
    }).toEqual({ row, listed: [[["flow", "ls"], same(chatRoot)]] })
    expect({ row, controller: chat().controller }).toEqual({ row, controller: undefined })

    await settled()
    const repaints = repaint.count
    change("orbit.executable")
    await settled()
    expect({ row, repaints: repaint.count }).toEqual({ row, repaints })
  }
}, 60_000)

// Spec 2a.4 step 1: a listing never starts the chat's connection. With two roots, the editor in B and the chat not
// opened, the views list B through `orb flow ls`, whose own gate checks B, and name B; nothing starts the service, reads
// trust or builds the chat's controller. When the person moves to a file of A, the views are drawn again and list A,
// the folder an action would connect in. The chat then opens with A in view and works in A.
// Mutation: connect from a listing, and `orb service start` runs and the chat is bound to B; drop the refresh on an
// editor change, and the views are not drawn again; drop any of its three conditions (the chat connected, the views
// already asked to list again, the same root), and they are drawn again when they should not be.
test("a listing before the chat connects starts nothing and follows the file in view", async () => {
  service.trusted = true
  workspace([chatRoot, editorRoot])
  edit(path.join(editorRoot, "b.ts"))
  await disconnect()
  await settled()
  const before = { calls: (await calls()).length, flows: (await flows()).length, reads: reads.length }

  await runs("orbit.runs").getChildren()
  await runs("orbit.runs.explorer").getChildren()
  expect((await flows()).slice(before.flows).map((entry) => [entry.args.slice(0, 2), same(entry.cwd)])).toEqual([
    [["flow", "ls"], same(editorRoot)],
    [["flow", "ls"], same(editorRoot)],
  ])
  for (const id of ["orbit.runs", "orbit.runs.explorer"])
    expect({ id, description: shown(id).description, message: shown(id).message }).toEqual({
      id,
      description: path.basename(editorRoot),
      message: undefined,
    })
  expect(chat().controller).toBeUndefined()
  expect((await calls()).slice(before.calls).filter((args) => args.includes("service"))).toEqual([])
  expect(reads.length).toBe(before.reads)

  // Another file of the same root, or the same one again, does not draw the views again; a file of another root does,
  // once until they list again.
  const repaints = repaint.count
  edit(path.join(editorRoot, "b.ts"))
  await settled()
  expect(repaint.count).toBe(repaints)
  edit(path.join(chatRoot, "a.ts"))
  await until(() => repaint.count > repaints)
  edit(path.join(chatRoot, "a.ts"))
  await settled()
  expect(repaint.count).toBe(repaints + 1)
  await runs("orbit.runs").getChildren()
  expect((await flows()).slice(before.flows + 2).map((entry) => [entry.args.slice(0, 2), same(entry.cwd)])).toEqual([
    [["flow", "ls"], same(chatRoot)],
  ])
  expect(shown("orbit.runs").description).toBe(path.basename(chatRoot))
  expect(chat().controller).toBeUndefined()

  // Once the chat has connected, its folder no longer follows the editor, and neither do the views.
  await connect()
  await settled()
  const connected = repaint.count
  edit(path.join(editorRoot, "b.ts"))
  await settled()
  expect(repaint.count).toBe(connected)
  const terminal = terminals.length
  await command("orbit.openTerminal")
  expect(terminals.slice(terminal).map((entry) => same(entry.cwd))).toEqual([same(chatRoot)])
  expect(new Set(reads.slice(before.reads).map(same))).toEqual(new Set([same(chatRoot)]))
}, 60_000)

// Class 3, what is shown goes stale: the workspace's roots change. Before the chat connects, with no file in view, the
// views list the first root, which an action connects in; after it connects, whether another root has the same name
// decides how they name the chat's folder. Each change draws the views again, they list and name the new folder, and
// the terminal opens in the folder they name.
// Mutation: drop the subscription to `onDidChangeWorkspaceFolders` in `Chat`, and no row draws the views again.
test("a change of the workspace's roots draws the Runs view again, naming the folder an action acts in", async () => {
  service.trusted = true
  const ours = path.join(temporary, "roots-ours", "app")
  const theirs = path.join(temporary, "roots-theirs", "app")
  for (const folder of [ours, theirs]) {
    await fs.mkdir(folder, { recursive: true })
    await Bun.write(path.join(folder, "a.ts"), "export const a = 1\n")
  }
  const rows: Array<{
    row: string
    connected: boolean
    from: ReadonlyArray<string>
    to: ReadonlyArray<string>
    before: [string, string]
    after: [string, string]
  }> = [
    {
      row: "a root removed before the chat connects",
      connected: false,
      from: [chatRoot, editorRoot],
      to: [editorRoot],
      before: [chatRoot, path.basename(chatRoot)],
      after: [editorRoot, path.basename(editorRoot)],
    },
    {
      row: "the roots reordered before the chat connects",
      connected: false,
      from: [chatRoot, editorRoot],
      to: [editorRoot, chatRoot],
      before: [chatRoot, path.basename(chatRoot)],
      after: [editorRoot, path.basename(editorRoot)],
    },
    {
      row: "a root with the same name added after the chat connects",
      connected: true,
      from: [ours],
      to: [ours, theirs],
      before: [ours, "app"],
      after: [ours, plain(ours)],
    },
    {
      row: "the root with the same name removed after the chat connects",
      connected: true,
      from: [theirs, ours],
      to: [ours],
      before: [ours, plain(ours)],
      after: [ours, "app"],
    },
  ]
  for (const entry of rows) {
    await disconnect()
    workspace(entry.from)
    documents.splice(0)
    if (entry.connected) {
      edit(path.join(ours, "a.ts"))
      await connect()
      documents.splice(0)
    }
    const listing = async () => {
      const from = (await flows()).length
      await runs("orbit.runs").getChildren()
      return {
        row: entry.row,
        listed: (await flows()).slice(from).map((item) => same(item.cwd)),
        description: same(shown("orbit.runs").description as string),
      }
    }
    expect(await listing()).toEqual({
      row: entry.row,
      listed: [same(entry.before[0])],
      description: same(entry.before[1]),
    })
    await settled()
    const repaints = repaint.count

    reroot(entry.to)
    await until(() => repaint.count > repaints)
    expect({ row: entry.row, drawn: repaint.count > repaints }).toEqual({ row: entry.row, drawn: true })
    expect(await listing()).toEqual({
      row: entry.row,
      listed: [same(entry.after[0])],
      description: same(entry.after[1]),
    })
    const terminal = terminals.length
    await command("orbit.openTerminal")
    expect({ row: entry.row, opened: terminals.slice(terminal).map((item) => same(item.cwd)) }).toEqual({
      row: entry.row,
      opened: [same(entry.after[0])],
    })
  }
}, 120_000)

// Class 3, display: two roots have the same name, `app`. The views name the chat's by its whole path, so it cannot be
// taken for the other one.
// Mutation: name the folder by its last part alone, and both roots read `app`.
test("the Runs view names the chat's folder by its path when another root has the same name", async () => {
  service.trusted = true
  const ours = path.join(temporary, "fork", "app")
  const theirs = path.join(temporary, "work", "app")
  await fs.mkdir(ours, { recursive: true })
  await fs.mkdir(theirs, { recursive: true })
  await Bun.write(path.join(ours, "a.ts"), "export const a = 1\n")
  await Bun.write(path.join(theirs, "b.ts"), "export const b = 2\n")
  workspace([theirs, ours])
  edit(path.join(ours, "a.ts"))
  await connect()
  edit(path.join(theirs, "b.ts"))

  await runs("orbit.runs").getChildren()
  await runs("orbit.runs.explorer").getChildren()
  for (const id of ["orbit.runs", "orbit.runs.explorer"])
    expect({ id, description: same(shown(id).description as string) }).toEqual({ id, description: same(plain(ours)) })
}, 60_000)

// Class 3 and class 4, Windows case: VS Code reports a Windows root with its drive letter in lower case, and the chat's
// folder has it in upper case. That is the same folder, so it is not another root with the same name, and the views
// name it by its last part alone.
// Mutation: compare the roots with case on Windows, and the chat's own root reads as another `chat-root-a`, so the
// views name it by its whole path.
test("the Runs view names the chat's folder by its name when VS Code spells its root in another case", async () => {
  service.trusted = true
  const reported = (folder: string) => folder.replace(/^[A-Z]:/, (drive) => drive.toLowerCase())
  workspace([reported(chatRoot), reported(editorRoot)])
  edit(reported(path.join(chatRoot, "a.ts")))
  await connect()

  await runs("orbit.runs").getChildren()
  await runs("orbit.runs.explorer").getChildren()
  for (const id of ["orbit.runs", "orbit.runs.explorer"])
    expect({ id, description: shown(id).description }).toEqual({ id, description: path.basename(chatRoot) })
}, 60_000)

// Class 9: a clone can name its folder as it likes, with a right-to-left override that reorders what the view shows
// beside its title. The views write it out as `plain` does, by the name alone and by the whole path when another root
// has the same name.
// Mutation: drop `plain` from the folder's name, and the override reaches the view.
test("the Runs view writes out the characters in the folder's name that act on the text around them", async () => {
  service.trusted = true
  // Built from its code point, as a formatter writes the character itself into the source.
  const override = String.fromCharCode(0x202e)
  const name = `app${override}txt.exe`
  const ours = path.join(temporary, "rtl", name)
  const theirs = path.join(temporary, "rtl-other", name)
  for (const folder of [ours, theirs]) {
    await fs.mkdir(folder, { recursive: true })
    await Bun.write(path.join(folder, "a.ts"), "export const a = 1\n")
  }
  const rows: Array<[ReadonlyArray<string>, string]> = [
    [[ours, editorRoot], plain(name)],
    [[theirs, ours], plain(ours)],
  ]
  for (const [roots, description] of rows) {
    workspace(roots)
    edit(path.join(ours, "a.ts"))
    await connect()
    await runs("orbit.runs").getChildren()
    await runs("orbit.runs.explorer").getChildren()
    for (const id of ["orbit.runs", "orbit.runs.explorer"]) {
      expect({ id, description: shown(id).description }).toEqual({ id, description })
      expect(shown(id).description).not.toContain(override)
    }
  }
}, 60_000)

// Class 9 and class 7: when the service cannot say whether the chat's folder is trusted, because a read failed or the
// service is older than workspace trust, the refusal names the folder. The views and the terminal's message write its
// characters out as `plain` does, so a folder named with a right-to-left override cannot reorder the advice.
// Mutation: drop `plain` from either refusal in `Controller.workFolder`, and the override reaches the view and the message.
test("a refusal for a folder the service cannot answer for writes out the folder's characters", async () => {
  service.trusted = true
  const override = String.fromCharCode(0x202e)
  const ours = path.join(temporary, "rtl-refusal", `app${override}txt.exe`)
  await fs.mkdir(ours, { recursive: true })
  await Bun.write(path.join(ours, "a.ts"), "export const a = 1\n")
  const rows: Array<["broken" | "old", string]> = [
    ["broken", `could not say whether ${plain(ours)} is trusted`],
    ["old", `older than workspace trust and cannot say whether ${plain(ours)} is trusted`],
  ]
  for (const [failure, refusal] of rows) {
    service.broken = false
    service.old = false
    workspace([ours, editorRoot])
    edit(path.join(ours, "a.ts"))
    await connect()
    service[failure] = true
    const before = { messages: messages.length, terminals: terminals.length }

    expect(await runs("orbit.runs").getChildren()).toEqual([])
    expect({ failure, message: shown("orbit.runs").message }).toEqual({
      failure,
      message: expect.stringContaining(refusal),
    })
    expect(shown("orbit.runs").message).not.toContain(override)
    await command("orbit.openTerminal")
    expect({ failure, messages: messages.slice(before.messages) }).toEqual({
      failure,
      messages: [expect.stringContaining(refusal)],
    })
    expect(messages.slice(before.messages).join("")).not.toContain(override)
    expect(terminals).toHaveLength(before.terminals)
  }
}, 60_000)

// A compiled `orb`, so Windows can start it too: it prints a version, the endpoint of the stand-in service as
// `orb service start --json` does, and for an `orb flow` command an empty answer, after writing down the folder it ran in.
async function standInOrb() {
  const endpoint = {
    url: `http://127.0.0.1:${server.port}`,
    auth: { type: "basic", username: "orbit", password: "folders" },
  }
  const bin = path.join(temporary, "bin")
  await fs.mkdir(bin, { recursive: true })
  program.path = path.join(bin, process.platform === "win32" ? "orb.exe" : "orb")
  const built = await Bun.build({
    entrypoints: ["/orb.ts"],
    files: {
      "/orb.ts": [
        `import fs from "node:fs"`,
        `const args = process.argv.slice(process.argv.indexOf("flow"))`,
        `fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(process.argv.slice(2)) + "\\n")`,
        `if (process.argv.includes("--version")) console.log("orb v0.0.0-folders")`,
        `else if (process.argv.includes("flow")) {`,
        `  fs.appendFileSync(${JSON.stringify(flowLog)}, JSON.stringify({ args, cwd: process.cwd(), pwd: process.env.PWD }) + "\\n")`,
        `  if (fs.existsSync(${JSON.stringify(flowBroken)}) || (args[1] === "show" && fs.existsSync(${JSON.stringify(showBroken)}))) {`,
        `    console.error("the run store is locked")`,
        `    process.exit(1)`,
        `  }`,
        `  console.log(args[1] === "ls" ? "[]" : JSON.stringify({ nodes: [] }))`,
        `} else if (fs.existsSync(${JSON.stringify(stall)})) {`,
        `  while (fs.existsSync(${JSON.stringify(stall)})) Bun.sleepSync(20)`,
        `  process.exit(1)`,
        `} else console.log(${JSON.stringify(JSON.stringify(endpoint))})`,
      ].join("\n"),
    },
    compile: { outfile: program.path, autoloadBunfig: false, autoloadDotenv: false },
  })
  expect(built.success).toBe(true)
}
