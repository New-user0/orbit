import { afterAll, beforeAll, expect, mock, test } from "bun:test"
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

type Uri = { scheme: string; fsPath: string; toString(): string }
type Folder = { uri: Uri; name: string; index: number }
const fileUri = (fsPath: string): Uri => ({ scheme: "file", fsPath, toString: () => `file://${fsPath}` })
const workspaceFolders: Folder[] = []
const documents: Array<{ uri: Uri }> = []
const switched: Array<(editor: unknown) => void> = []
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

const stub = (overrides: Record<string, unknown> = {}): unknown =>
  new Proxy(function () {}, {
    get: (_, key) => {
      if (typeof key === "symbol" || key === "then") return undefined
      return key in overrides ? overrides[key] : stub()
    },
    apply: () => stub(),
    construct: () => stub() as object,
  })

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

const vscode = stub({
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
    // The modal is the trust question, answered "Not now" by closing it; any other warning is a message.
    showWarningMessage: async (...args: unknown[]) => {
      if ((args[1] as { modal?: boolean } | undefined)?.modal === true) return void questions.push(args)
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
    workspaceFolders,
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

// The stand-in service: it answers the folder's trust, as the server names it, and the config the menu reads; it knows
// no other route. Every trust read is written down with the folder it asked about.
const service = { trusted: true, broken: false }
const reads: string[] = []
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request) => {
    const url = new URL(request.url)
    if (url.pathname === "/api/location/trust" && request.method === "GET") {
      const directory = url.searchParams.get("location[directory]") ?? ""
      reads.push(directory)
      // A service that cannot answer the read says nothing about trust.
      if (service.broken) return new Response("broken", { status: 500 })
      return Response.json({ directory, trusted: service.trusted, persistent: true, withheld: [] })
    }
    if (url.pathname === "/api/config/effective")
      return Response.json({ compatibility: true, permissions: { bypass: false, always: true, mode: "default" } })
    return new Response("Not Found", { status: 404 })
  },
})

// The chat's private parts the test goes through.
type Chat = { controller: Promise<unknown> | undefined; items: Item[]; connect(): Promise<unknown> }
const chat = () => providers.get("orbit.chat") as Chat
type Provider = { getChildren(entry?: unknown): Promise<unknown[]> }

beforeAll(async () => {
  await fs.mkdir(chatRoot, { recursive: true })
  await fs.mkdir(editorRoot, { recursive: true })
  await Bun.write(path.join(chatRoot, "a.ts"), "export const a = 1\n")
  await Bun.write(path.join(editorRoot, "b.ts"), "export const b = 2\n")
  await standInOrb()
  mock.module("vscode", () => ({ default: vscode }))
  const extension = await import("../src/extension")
  extension.activate(stub({ subscriptions: [] }) as Parameters<typeof extension.activate>[0])
}, 120_000)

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
  const previous = (await chat().controller) as { dispose(): void } | undefined
  previous?.dispose()
  chat().controller = undefined
  const painted = executed.length
  await chat().connect()
  await until(() => executed.slice(painted).some((call) => call[0] === "setContext" && call[1] === "orbit.untrusted"))
}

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
const runs = (id: string) => trees.get(id) as Provider
// Every text the extension set on the Runs views with this ID: their titles, descriptions and messages.
const titled = (id: string) =>
  views
    .filter((view) => view.id === id)
    .flatMap((view) => [view.shown.title, view.shown.description, view.shown.message])
    .filter((text): text is string => typeof text === "string")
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

  // The views name the folder they list, in either place the Runs view is shown.
  for (const id of ["orbit.runs", "orbit.runs.explorer"]) {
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
  workspace([chatRoot, editorRoot])
  edit(path.join(chatRoot, "a.ts"))
  await connect()
  edit(path.join(editorRoot, "b.ts"))
  const before = { terminals: terminals.length, flows: (await flows()).length, questions: questions.length }

  await runs("orbit.runs").getChildren({ kind: "run", run: "run_folders" })
  await command("orbit.runs.clean")
  await command("orbit.runs.approve", { kind: "node", run: "run_folders", node: "gate_one" })
  await command("orbit.runs.reject", { kind: "node", run: "run_folders", node: "gate_one" })
  await command("orbit.runs.watch", { kind: "run", run: "run_folders" })
  await until(() => terminals.length > before.terminals)

  expect((await flows()).slice(before.flows).map((entry) => [entry.args.slice(0, 2), same(entry.cwd)])).toEqual([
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
// answer for A; and when orb does not start, nothing is listed and the view says so.
// Mutation: treat a failed read as trusted, or list in the folder in view when the chat cannot connect, and a run is
// listed.
test("the Runs view lists nothing when the trust read fails or orb does not start", async () => {
  service.trusted = true
  service.broken = true
  workspace([chatRoot, editorRoot])
  edit(path.join(chatRoot, "a.ts"))
  const previous = (await chat().controller) as { dispose(): void } | undefined
  previous?.dispose()
  chat().controller = undefined
  await chat().connect()
  const before = (await flows()).length
  const message = () => views.filter((view) => view.id === "orbit.runs").at(-1)?.shown.message

  expect(await runs("orbit.runs").getChildren()).toEqual([])
  expect(message()).toContain(`could not say whether ${plain(chatRoot)} is trusted`)

  service.broken = false
  const working = (await chat().controller) as { dispose(): void } | undefined
  working?.dispose()
  chat().controller = undefined
  const chosen = program.path
  program.path = path.join(temporary, "missing", process.platform === "win32" ? "orb.exe" : "orb")
  const listed = await runs("orbit.runs").getChildren()
  program.path = chosen
  expect(listed).toEqual([])
  expect(message()).toContain("orb did not start")
  expect(await flows()).toHaveLength(before)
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
        `if (process.argv.includes("--version")) console.log("orb v0.0.0-folders")`,
        `else if (process.argv.includes("flow")) {`,
        `  fs.appendFileSync(${JSON.stringify(flowLog)}, JSON.stringify({ args, cwd: process.cwd(), pwd: process.env.PWD }) + "\\n")`,
        `  console.log(args[1] === "ls" ? "[]" : JSON.stringify({ nodes: [] }))`,
        `} else console.log(${JSON.stringify(JSON.stringify(endpoint))})`,
      ].join("\n"),
    },
    compile: { outfile: program.path, autoloadBunfig: false, autoloadDotenv: false },
  })
  expect(built.success).toBe(true)
}
