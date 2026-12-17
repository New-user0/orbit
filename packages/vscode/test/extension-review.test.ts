import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test"
import { IdeLock } from "@orbit/util/ide-lock"
import { createTwoFilesPatch } from "diff"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import WebSocket from "ws"
import { formRequest, permissionItem } from "../src/controller"
import type { FormRequest, FromView, Item, ModeView, ToView } from "../src/protocol"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { formDescriptionRows } from "./fixture/form-description"

// The glue between the review (`src/review.ts`) and VS Code, which cannot run under Bun. As in `extension-trust.test.ts`
// the extension gets a stand-in `vscode` in which every call answers with another stand-in, except the calls the review
// makes: the file system and text provider it registers, its commands, the diff it opens, the tabs it closes and the
// messages it shows, which are written down. The chat's controller is a stand-in too, which records the replies the
// extension sends (class 12).
const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "orbit-vscode-glue-")))
const file = path.join(folder, "glue.txt")
const patch = createTwoFilesPatch("glue.txt", "glue.txt", "one\n", "two\n")

type Uri = { scheme: string; path: string; toString(): string }
type Tab = { label: string; input?: unknown }
const filesystems = new Map<string, Record<string, (...args: unknown[]) => unknown>>()
const contents = new Map<string, { provideTextDocumentContent(uri: Uri): string }>()
const commands = new Map<string, (...args: unknown[]) => unknown>()
const executed: unknown[][] = []
const warnings: unknown[][] = []
const informations: unknown[][] = []
const errors: unknown[][] = []
// What the person types when a command asks, and the problems VS Code reports for a file (clients-ux-21 part 2).
const typed: { question?: string; first?: boolean } = {}
const inputs: unknown[][] = []
const beside: unknown[] = []
const reported: { diagnostics: unknown[] } = { diagnostics: [] }
const closing: Tab[] = []
const tabs: Tab[] = []
// A second editor group, where a tab the person moves goes.
const moved: Tab[] = []
const documents: Array<{ uri: Uri; isDirty: boolean; save(): Promise<boolean> }> = []
const saved: string[] = []
// Tabs VS Code would not close without asking the person whether to save them first.
const prompts: string[] = []
const listeners: Array<(event: { opened: unknown[]; changed: unknown[]; closed: Tab[] }) => void> = []
const saving: Array<(event: { document: { uri: Uri }; reason: number }) => void> = []
const reasons = { Manual: 1, AfterDelay: 2, FocusOut: 3 }
const providers = new Map<string, unknown>()
// What the next modal question is answered with: the button the person picks, by its title.
const answer: { title?: string } = {}
const picks: unknown[][] = []
const program: {
  path?: string
  bridge?: boolean
  // What VS Code reports for `orbit.allowDangerouslySkipPermissions`, by settings level.
  allow?: { globalValue?: boolean; workspaceValue?: boolean; workspaceFolderValue?: boolean }
  // `orbit.placement`, once a test sets it.
  placement?: "editor" | "sidebar"
} = {}
const configured: Array<(event: { affectsConfiguration(key: string): boolean }) => void> = []
// The file editors the person switches to, which the chat reads its editor field from.
const switched: Array<(editor: unknown) => void> = []
// The terminals' environment the extension sets: the bridge's port.
const environment = new Map<string, string>()
const workspaceFolders = [
  { uri: { scheme: "file", fsPath: folder } },
  { uri: { scheme: "vscode-remote", fsPath: "/x" } },
]

const stub = (overrides: Record<string, unknown> = {}): unknown =>
  new Proxy(function () {}, {
    get: (_, key) => {
      if (typeof key === "symbol" || key === "then") return undefined
      return key in overrides ? overrides[key] : stub()
    },
    apply: () => stub(),
    construct: () => stub() as object,
  })

const uri = (parts: { scheme: string; path: string }): Uri => ({
  ...parts,
  toString: () => `${parts.scheme}:${parts.path}`,
})

// What the extension sets on VS Code's own objects, kept for the sink rows (clients-ux-21 part 2): the status bar items,
// the lines of the output channel, the Runs view's provider and its tree items, and the terminals it opens.
type StatusItem = { text?: string; tooltip?: string; show(): void; hide(): void; dispose(): void }
const statusItems: StatusItem[] = []
const logged: string[] = []
const terminals: unknown[] = []
class TreeItem {
  id?: string
  description?: string
  tooltip?: string
  contextValue?: string
  iconPath?: ThemeIcon
  constructor(
    readonly label: string,
    readonly collapsibleState?: number,
  ) {}
}
class ThemeIcon {
  constructor(readonly id: string) {}
}
type Tree = { getChildren(entry?: unknown): Promise<unknown[]>; getTreeItem(entry: unknown): TreeItem }
const trees = new Map<string, Tree>()
// The Runs views the extension made, what it hands VS Code to dispose with it, and the terminals' environment it
// describes.
const treeViews: unknown[] = []
const subscriptions: unknown[] = []
const variables = {
  replace: (key: string, value: string) => void environment.set(key, value),
  delete: (key: string) => void environment.delete(key),
  persistent: true,
  description: undefined as unknown,
}
// A webview keeps the page and the options the extension gives it.
const page = () => ({
  options: undefined as unknown,
  html: "",
  cspSource: "vscode-csp",
  asWebviewUri: () => "vscode-resource:/media",
  onDidReceiveMessage: () => stub(),
  postMessage: async () => true,
})
// The editor tabs the chat made, with what it made each with.
const panels: Array<{ made: unknown[]; title: string; webview: ReturnType<typeof page> }> = []

class TabInputTextDiff {
  constructor(
    readonly original: Uri,
    readonly modified: Uri,
  ) {}
}

const vscode = stub({
  Uri: stub({ from: uri }),
  TabInputTextDiff,
  TreeItem,
  ThemeIcon,
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  TextDocumentSaveReason: reasons,
  FileType: { File: 1, Directory: 2 },
  // VS Code makes a file system error's message of what it is given, a URI's text or the string itself.
  FileSystemError: {
    FileNotFound: (named: unknown) => new Error(String(named)),
    NoPermissions: (named: unknown) => new Error(String(named)),
  },
  DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
  languages: stub({ getDiagnostics: () => reported.diagnostics }),
  window: stub({
    activeTextEditor: undefined,
    onDidChangeActiveTextEditor: (listener: (typeof switched)[number]) => {
      switched.push(listener)
      return stub()
    },
    createStatusBarItem: () => {
      const item: StatusItem = { show() {}, hide() {}, dispose() {} }
      statusItems.push(item)
      return item
    },
    createOutputChannel: () => ({ appendLine: (line: string) => void logged.push(line), dispose() {} }),
    createTerminal: (options: unknown) => (terminals.push(options), { show() {} }),
    // The chat's editor tab, made when none is open.
    createWebviewPanel: (...made: unknown[]) => {
      const panel = {
        made,
        title: "",
        iconPath: undefined as unknown,
        webview: page(),
        reveal() {},
        onDidDispose: () => stub(),
      }
      panels.push(panel)
      return panel
    },
    registerTreeDataProvider: (id: string, provider: Tree) => {
      trees.set(id, provider)
      return stub()
    },
    // The Runs view registers its provider through the tree view it names its folder on.
    createTreeView: (id: string, options: { treeDataProvider: Tree }) => {
      trees.set(id, options.treeDataProvider)
      const view = stub()
      treeViews.push(view)
      return view
    },
    registerWebviewViewProvider: (id: string, provider: unknown) => {
      providers.set(id, provider)
      return stub()
    },
    showWarningMessage: async (...args: unknown[]) => {
      warnings.push(args)
      return args.slice(1).find((item) => (item as { title?: string })?.title === answer.title)
    },
    showInformationMessage: async (...args: unknown[]) => void informations.push(args),
    showErrorMessage: async (...args: unknown[]) => void errors.push(args),
    // The question Ask Orbit about the selection puts to the person, or a form's field asks.
    showInputBox: async (...args: unknown[]) => (inputs.push(args), typed.question),
    // A form's yes-or-no field is answered Yes; a list of items (the history list's sessions, the output styles) is
    // answered with its first item, as VS Code answers, with the item it was given; a form's options are answered with
    // their first item once a test asks for that.
    showQuickPick: async (...args: unknown[]) => {
      picks.push(args)
      const first = Array.isArray(args[0]) ? args[0][0] : undefined
      if (typed.first) return (args[1] as { canPickMany?: boolean }).canPickMany ? [first] : first
      return typeof first === "object" && first !== null ? first : "Yes"
    },
    tabGroups: stub({
      get all() {
        return [
          { tabs, viewColumn: 1 },
          { tabs: moved, viewColumn: 2 },
        ]
      },
      // As VS Code does, a tab with unsaved edits is not closed but asked about, and the tabs that close are reported.
      close: async (closed: Tab[]) => {
        const dirty = closed.filter((tab) =>
          documents.some(
            (document) =>
              document.isDirty &&
              tab.input instanceof TabInputTextDiff &&
              document.uri.toString() === tab.input.modified.toString(),
          ),
        )
        prompts.push(...dirty.map((tab) => tab.label))
        if (dirty.length > 0) return false
        closing.push(...closed)
        for (const tab of closed) tabs.splice(tabs.indexOf(tab), 1)
        for (const listener of listeners) listener({ opened: [], changed: [], closed })
        return true
      },
      onDidChangeTabs: (listener: (typeof listeners)[number]) => {
        listeners.push(listener)
        return stub()
      },
    }),
  }),
  commands: stub({
    registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => {
      commands.set(id, handler)
      return stub()
    },
    executeCommand: async (...args: unknown[]) => {
      executed.push(args)
      // As VS Code does, a diff whose tab is open already brings that tab forward and adds none.
      if (args[0] === "vscode.diff" && ![...tabs, ...moved].some((tab) => tab.label === String(args[3])))
        tabs.push({ label: String(args[3]), input: new TabInputTextDiff(args[1] as Uri, args[2] as Uri) })
    },
  }),
  workspace: stub({
    textDocuments: documents,
    // A form's long description, which opens beside the chat.
    openTextDocument: async (options: unknown) => (beside.push(options), stub()),
    workspaceFolders,
    // No file belongs to a folder of its own, so the chat's folder is the first one.
    getWorkspaceFolder: () => undefined,
    onWillSaveTextDocument: (listener: (typeof saving)[number]) => {
      saving.push(listener)
      return stub()
    },
    registerFileSystemProvider: (scheme: string, provider: Record<string, (...args: unknown[]) => unknown>) => {
      filesystems.set(scheme, provider)
      return stub()
    },
    registerTextDocumentContentProvider: (
      scheme: string,
      provider: { provideTextDocumentContent(uri: Uri): string },
    ) => {
      contents.set(scheme, provider)
      return stub()
    },
    // The person's own `orbit.executable`, once a test sets one, and the bridge once a test turns it on; every other
    // setting is off.
    getConfiguration: () =>
      stub({
        inspect: (key: string) =>
          key === "allowDangerouslySkipPermissions"
            ? program.allow
            : {
                globalValue: key === "executable" ? program.path : key === "ideBridge.enabled" ? program.bridge : false,
              },
        get: (key: string, fallback: unknown) => (key === "placement" ? program.placement : undefined) ?? fallback,
      }),
    onDidChangeConfiguration: (listener: (typeof configured)[number]) => {
      configured.push(listener)
      return stub()
    },
  }),
})

// The chat's private parts that the glue goes through.
type Chat = {
  controller: Promise<unknown> | undefined
  panel: unknown
  items: Item[]
  receive(message: FromView): Promise<unknown>
  apply(update: { type: "item"; item: Item } | { type: "form"; form: FormRequest }): void
  send(text: string): Promise<void>
}
type Extension = typeof import("../src/extension")
let extension: Extension
const replies: unknown[][] = []
const sent: string[] = []
// Every argument the chat sends a prompt with: its text, the line drawn under it, and its editor field.
const sends: unknown[][] = []
const marked: string[] = []
const unmarked: string[] = []
const resets: string[] = []
const opened: string[] = []
const restored: Array<{ messageID: string; confirmed: boolean }> = []
const answered: unknown[][] = []
const listed: { files: unknown[] | undefined } = { files: [] }
let question = item("per_glue", patch)

function item(id: string, change: string) {
  return permissionItem({
    id,
    sessionID: "ses_glue",
    action: "Edit",
    resources: ["glue.txt"],
    revisable: true,
    metadata: { files: [{ file: "glue.txt", place: file, patch: change }] },
  })
}

beforeAll(async () => {
  await Bun.write(file, "one\n")
  mock.module("vscode", () => ({ default: vscode }))
  extension = await import("../src/extension")
  extension.activate(
    stub({ subscriptions, environmentVariableCollection: variables }) as Parameters<Extension["activate"]>[0],
  )
  // The chat tab is open already, and its controller is the stand-in.
  chat().panel = { reveal() {}, webview: { postMessage: async () => true } }
  chat().controller = Promise.resolve({
    permission: (id: string) => (id === question.id ? question : undefined),
    reply: async (...args: unknown[]) => {
      replies.push(args)
      return "sent"
    },
    folders: async () => ({ folders: [folder] }),
    reviewing: (id: string, open = true) => void (open ? marked : unmarked).push(id),
    reset: () => void resets.push(question.id),
    sessions: async () => [{ id: "ses_old", title: "Old", time: { updated: Date.now() } }],
    open: async (id: string) => (opened.push(id), "build"),
    note: () => {},
    send: async (text: string, ...rest: unknown[]) => void (sent.push(text), sends.push([text, ...rest])),
    answer: async (...args: unknown[]) => void answered.push(args),
    changes: async () => listed.files,
    restore: async (messageID: string, confirm: (dry: unknown) => Promise<boolean>) =>
      void restored.push({
        messageID,
        confirmed: await confirm({ canRewind: true, filesChanged: [file], insertions: 1, deletions: 2 }),
      }),
  })
})

beforeEach(() => {
  replies.length = 0
  documents.length = 0
  prompts.length = 0
})

// A review side with unsaved edits, saved as VS Code saves a document: the save is announced as the person's, the side is
// looked up (and when it is not there, the folders above it are made), written, and looked up again. Any step that throws
// fails the save, and the document stays unsaved.
function editing(target: Uri, text: string) {
  const attempt = (run: () => unknown) =>
    Promise.resolve()
      .then(run)
      .then(
        () => true,
        () => false,
      )
  const document = {
    uri: target,
    isDirty: true,
    save: async () => {
      saved.push(target.path)
      for (const listener of saving) listener({ document: { uri: target }, reason: reasons.Manual })
      if (!(await attempt(() => system().stat(target)))) {
        const parent = uri({ scheme: target.scheme, path: path.posix.dirname(target.path) })
        if (!(await attempt(() => system().stat(parent))) && !(await attempt(() => system().createDirectory(parent))))
          return false
      }
      const written = await attempt(() =>
        system().writeFile(target, new TextEncoder().encode(text), { create: true, overwrite: true }),
      )
      if (!written || !(await attempt(() => system().stat(target)))) return false
      document.isDirty = false
      return true
    },
  }
  documents.push(document)
  return document
}

afterAll(() => removeTree(folder))

const chat = () => providers.get("orbit.chat") as Chat
// The person closes a tab: it leaves its group, and VS Code reports it closed.
const fire = async (label: string) => {
  for (const group of [tabs, moved]) group.splice(0, group.length, ...group.filter((tab) => tab.label !== label))
  for (const listener of listeners) listener({ opened: [], changed: [], closed: [{ label }] })
  await Bun.sleep(50)
}
const lastDiff = () => executed.findLast((call) => call[0] === "vscode.diff") as [string, Uri, Uri, string]
const system = () => filesystems.get("orbit-review")!
const open = async (id: string, change = patch) => {
  question = item(id, change)
  await chat().receive({ type: "diff", id: question.id })
  return lastDiff()
}

test("the extension registers the review file system, opens the diff with the request's sides and title, and a tab the person closes replies once", async () => {
  expect([...filesystems.keys()]).toEqual(["orbit-review"])
  expect([...contents.keys()]).toEqual(["orbit-proposed"])
  const [, left, right, title] = await open("per_glue")
  expect(left.scheme).toBe("orbit-proposed")
  expect(right.scheme).toBe("orbit-review")
  expect(title).toMatch(/^Orbit: glue\.txt \([a-z0-9]{6}\)$/)
  expect(marked).toContain("per_glue")
  // The left side is the text that was read, and the writable side holds the proposal.
  expect(contents.get("orbit-proposed")!.provideTextDocumentContent(left)).toBe("one\n")
  expect(
    contents.get("orbit-proposed")!.provideTextDocumentContent(uri({ scheme: "orbit-proposed", path: "/x" })),
  ).toBe("")
  expect(new TextDecoder().decode(system().readFile(right) as Uint8Array)).toBe("two\n")
  expect(system().stat(right)).toMatchObject({ size: 4 })

  await fire(title)
  await fire(title)
  expect(replies).toEqual([["per_glue", "once", undefined]])
})

test("a review file system has only the review's sides, and saving one answers with its text", async () => {
  const gone = uri({ scheme: "orbit-review", path: "/nothing" })
  expect(() => system().stat(gone)).toThrow()
  expect(() => system().readFile(gone)).toThrow()
  expect(() => system().createDirectory(gone)).toThrow()
  expect(() => system().delete(gone)).toThrow()
  expect(() => system().rename(gone, gone)).toThrow()
  expect(system().readDirectory(gone)).toEqual([])
  const [, , right] = await open("per_saved")
  await system().writeFile(right, new TextEncoder().encode("mine\n"), { create: false, overwrite: true })
  expect(replies).toEqual([["per_saved", "once", "mine\n"]])
})

// Class 9 (clients-ux-21 part 5, round 7): the server's reason a save was refused is the error VS Code shows when the
// save fails, so it is written out on one line, as `ui.reviewFiles` writes it. Control: the reason's words stay. Mutation:
// let the save's error through as it came, and the row fails.
test("a refused save fails with the server's reason written out", async () => {
  const [, , right] = await open("per_refused_save")
  const reason = "a\x1b]0;x\x07 b\x1b[2K c\x9b d‮\nnext"
  const controller = (await chat().controller) as Record<string, unknown>
  const error = await standing({ ...controller, reply: async () => ({ refused: reason }) }, () =>
    Promise.resolve()
      .then(() => system().writeFile(right, new TextEncoder().encode("mine\n"), { create: false, overwrite: true }))
      .then(
        () => undefined,
        (thrown: unknown) => thrown,
      ),
  )
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).message).toBe("a\\x1b]0;x\\x07 b\\x1b[2K c\\x9b d\\u{202e}\\nnext")
})

test("the Accept and Reject title actions answer through the controller, and Accept saves unsaved edits", async () => {
  const [, , accepted] = await open("per_accept")
  // With unsaved edits, Accept saves them: the save is the answer.
  documents.push({ uri: accepted, isDirty: true, save: async () => (saved.push(accepted.path), true) })
  await commands.get("orbit.review.accept")!(accepted)
  expect(saved).toEqual([accepted.path])
  expect(replies).toEqual([])
  // With none, it accepts the proposal as it stands.
  documents.length = 0
  await commands.get("orbit.review.accept")!(accepted)
  expect(replies).toEqual([["per_accept", "once", undefined]])
  const [, , rejected] = await open("per_reject")
  // A document of another scheme at the review side's own path is not the review's.
  await commands.get("orbit.review.accept")!(uri({ scheme: "file", path: rejected.path }))
  await commands.get("orbit.review.reject")!(uri({ scheme: "file", path: rejected.path }))
  expect(replies).toHaveLength(1)
  await commands.get("orbit.review.reject")!(rejected)
  expect(replies.at(-1)).toEqual(["per_reject", "reject", undefined])
  // Only the review's own documents.
  await commands.get("orbit.review.accept")!(uri({ scheme: "file", path: file }))
  await commands.get("orbit.review.reject")!(uri({ scheme: "file", path: file }))
  expect(replies).toHaveLength(2)
})

test("a folder the window opens over another file system is not one the review reads from", async () => {
  // The only folder that holds the file is a remote one whose path on this machine happens to match.
  workspaceFolders.splice(0, workspaceFolders.length, { uri: { scheme: "vscode-remote", fsPath: folder } })
  try {
    const before = executed.length
    question = item("per_remote", patch)
    await chat().receive({ type: "diff", id: question.id })
    expect(executed.slice(before).filter((call) => call[0] === "vscode.diff")).toEqual([])
  } finally {
    workspaceFolders.splice(
      0,
      workspaceFolders.length,
      { uri: { scheme: "file", fsPath: folder } },
      { uri: { scheme: "vscode-remote", fsPath: "/x" } },
    )
  }
  // The control: the same question opens once the folder is a local one.
  await open("per_local")
  expect(marked).toContain("per_local")
})

test("the changed-since-read warning is shown without the file name", async () => {
  const before = executed.length
  question = item("per_changed", createTwoFilesPatch("glue.txt", "glue.txt", "else\n", "two\n"))
  await chat().receive({ type: "diff", id: question.id })
  expect(executed.slice(before).filter((call) => call[0] === "vscode.diff")).toEqual([])
  const warning = warnings.at(-1)!
  expect(String(warning[0])).not.toContain("glue")
  expect(String(warning[0])).toContain("changed since the agent read it")
})

test("a new question opens for review on its own, and a new prompt closes every Orbit tab without answering", async () => {
  const before = executed.length
  question = item("per_auto", patch)
  chat().apply({ type: "item", item: question })
  await Bun.sleep(50)
  const opened = executed.slice(before).filter((call) => call[0] === "vscode.diff")
  expect(opened).toHaveLength(1)
  const title = String(opened[0]?.[3])
  // An update of the same question opens nothing more.
  chat().apply({ type: "item", item: { ...question, reviewing: true } })
  await Bun.sleep(50)
  expect(executed.slice(before).filter((call) => call[0] === "vscode.diff")).toHaveLength(1)

  await chat().send("next")
  expect(sent).toEqual(["next"])
  expect(closing.map((tab) => tab.label)).toContain(title)
  // The question stays pending, and its card stops saying to answer in a tab that is gone.
  expect(unmarked).toContain("per_auto")
  await fire(title)
  expect(replies).toEqual([])
})

test("a prompt from the chat carries the open file's path on disk and its selection as the prompt's editor field", async () => {
  // VS Code reports a Windows drive in lower case; the editor field names it as the rest of Orbit does, `D:\…`.
  const fsPath = file.replace(/^[A-Z]:/, (drive) => drive.toLowerCase())
  const document = {
    uri: { scheme: "file", fsPath, toString: () => `file://${fsPath}` },
    languageId: "plaintext",
    getText: () => "one\n",
  }
  documents.push(document as unknown as (typeof documents)[number])
  for (const listener of switched)
    listener({ document, selection: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } } })

  await chat().receive({ type: "send", text: "explain this", file: true, problems: false })
  expect(sends.at(-1)).toEqual([
    "explain this",
    "1 line selected in glue.txt",
    { path: file, selection: { start: 1, end: 1, text: "one\n" } },
  ])
  // With the file chip off the prompt goes without one.
  await chat().receive({ type: "send", text: "just this", file: false, problems: false })
  expect(sends.at(-1)).toEqual(["just this", undefined, undefined])
})

test("New Session and a session picked from history close every Orbit tab without answering", async () => {
  for (const command of ["orbit.newSession", "orbit.history"]) {
    const [, , right, title] = await open(`per_${command}`)
    const before = resets.length
    await commands.get(command)!()
    expect(resets.length).toBe(before + 1)
    expect(closing.map((tab) => tab.label)).toContain(title)
    expect(unmarked).toContain(`per_${command}`)
    // VS Code reports the close; a save of the side it showed, arriving late, answers nothing either.
    await fire(title)
    await system().writeFile(right, new TextEncoder().encode("mine\n"), { create: false, overwrite: true })
    await commands.get("orbit.review.reject")!(right)
    await commands.get("orbit.review.accept")!(right)
    expect(replies).toEqual([])
  }
  expect(opened).toEqual(["ses_old"])
})

test("View changes opens one multi-file diff, and Restore files asks before it restores", async () => {
  listed.files = []
  await chat().receive({ type: "changes", messageID: "msg_1" })
  expect(String(informations.at(-1)?.[0])).toContain("changed no files")
  listed.files = undefined
  const before = executed.length
  await chat().receive({ type: "changes", messageID: "msg_1" })
  expect(executed.length).toBe(before)
  listed.files = [{ file: "glue.txt", status: "modified", patch, additions: 1, deletions: 1 }]
  await chat().receive({ type: "changes", messageID: "msg_1" })
  const view = executed.at(-1)!
  expect(view[0]).toBe("vscode.changes")
  expect(view[1]).toMatch(/^Orbit: changes in this prompt \(1 file\) \([a-z0-9]{6}\)$/)
  expect((view[2] as Uri[][])[0]?.map((side) => side.scheme)).toEqual([
    "orbit-proposed",
    "orbit-proposed",
    "orbit-proposed",
  ])

  answer.title = undefined
  await chat().receive({ type: "restore", messageID: "msg_1" })
  answer.title = "Restore"
  await chat().receive({ type: "restore", messageID: "msg_2" })
  expect(restored).toEqual([
    { messageID: "msg_1", confirmed: false },
    { messageID: "msg_2", confirmed: true },
  ])
  const modal = warnings.at(-1)!
  expect(modal[0]).toBe("Restore 1 file to how they were before this prompt? +1 / −2 lines. This cannot be undone.")
  expect(modal[1]).toEqual({ modal: true, detail: "glue.txt" })
})

test("a form the controller passes on is asked with VS Code's pickers, and the answer goes back through the controller", async () => {
  const form: FormRequest = {
    id: "frm_glue",
    sessionID: "ses_glue",
    title: "Go on?",
    fields: [{ key: "go", type: "boolean", title: "Go on?" }],
  }
  chat().apply({ type: "form", form })
  await Bun.sleep(50)
  expect(picks.at(-1)?.[0]).toEqual(["Yes", "No"])
  expect(answered).toEqual([[form, { go: true }]])
})

// clients-ux-21 part 2 round 2, FU-M2-083 (class 9): the form the controller builds (`formRequest`, what it passes on at
// `form.created`) reaches VS Code's own pickers, input boxes and the document beside the chat written out: the title,
// the placeholder or prompt, each item's label and description, and a long description. The answer still names the
// raw keys and option values. Rows: the question tool, the plan the model asks to approve, an MCP server's elicitation,
// and a plain control. Mutation: build the form without `plain` (pass the server's form on as it is), and every hostile
// row's title, placeholder and labels are raw; answer with the written-out value, and the answers differ.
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
          title: "Pick",
          description: injected,
          options: [{ value: injected, label: injected, description: injected }],
          custom: true,
        },
      ],
    },
    {
      picks: [
        [
          [
            { label: injectedShown, description: injectedShown },
            { label: "Type your own answer…", description: undefined },
          ],
          { title: "Questions", placeHolder: injectedShown, ignoreFocusOut: true },
        ],
      ],
      inputs: [],
      beside: [],
      answer: { q0: injected },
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
          title: `Plan ${injected}`,
          description: `Step one\r\n${"Delete ‮mr- fr\x1b[2J ".repeat(12)}`,
          options: [{ value: "Approve", label: `Approve ${injected}` }],
        },
      ],
    },
    {
      picks: [
        [
          [{ label: `Approve ${injectedShown}`, description: undefined }],
          {
            title: `Review ${injectedShown}`,
            placeHolder: `Plan ${injectedShown} (shown beside)`,
            ignoreFocusOut: true,
          },
        ],
      ],
      inputs: [],
      beside: [{ content: `Step one\n${"Delete \\u{202e}mr- fr\\x1b[2J ".repeat(12)}`, language: "markdown" }],
      answer: { decision: "Approve" },
    },
  ],
  [
    "an MCP server's elicitation",
    {
      title: injected,
      fields: [
        { key: `name${injected}`, type: "string" },
        { key: "count", type: "integer", description: injected },
        { key: "tags", type: "multiselect", title: injected, options: [{ value: "t", label: injected }] },
      ],
    },
    {
      picks: [
        [
          [{ label: injectedShown, description: undefined }],
          { title: injectedShown, placeHolder: injectedShown, canPickMany: true, ignoreFocusOut: true },
        ],
      ],
      inputs: [
        [{ title: injectedShown, prompt: `name${injectedShown}`, ignoreFocusOut: true }],
        [{ title: injectedShown, prompt: injectedShown, ignoreFocusOut: true }],
      ],
      beside: [],
      answer: { [`name${injected}`]: "7", count: 7, tags: ["t"] },
    },
  ],
  [
    "plain text (control)",
    {
      title: "Questions",
      fields: [
        { key: "q0", type: "string", title: "Pick", options: [{ value: "a", label: "A", description: "First" }] },
      ],
    },
    {
      picks: [
        [[{ label: "A", description: "First" }], { title: "Questions", placeHolder: "Pick", ignoreFocusOut: true }],
      ],
      inputs: [],
      beside: [],
      answer: { q0: "a" },
    },
  ],
])("a form from %s is asked written out and answered with its own values", async (_, sent, asked) => {
  const form = formRequest({ id: "frm_written", sessionID: "ses_glue", ...sent } as Parameters<typeof formRequest>[0])
  const before = { picks: picks.length, inputs: inputs.length, beside: beside.length, answered: answered.length }
  typed.first = true
  typed.question = "7"
  try {
    chat().apply({ type: "form", form })
    const end = Date.now() + 5_000
    while (answered.length === before.answered && Date.now() < end) await Bun.sleep(10)
  } finally {
    typed.first = undefined
    typed.question = undefined
  }
  expect(picks.slice(before.picks)).toEqual(asked.picks)
  // An input box's validator is a function; what it shows is the rest.
  expect(inputs.slice(before.inputs)).toMatchObject(asked.inputs)
  expect(inputs.slice(before.inputs)).toHaveLength(asked.inputs.length)
  expect(beside.slice(before.beside)).toEqual(asked.beside)
  expect(answered.slice(before.answered)).toEqual([[form, asked.answer]])
})

// clients-ux-21 part 2 round 5 (class 9): a form's description reaches VS Code in the one place the controller chose
// (`formRequest`, the rows are in `fixture/form-description.ts`): the one line it shows in the picker or the input box,
// or a document beside the chat that keeps its lines, with "(shown beside)" after the field's title where the line would
// be. `askForm` measures nothing. Mutations: measure `body`'s form in the controller (round 4), and the plan, Windows
// line breaks, tabs, joiners, separators, one-past and spaces rows fail; open at 200 (`<`), and both at-the-limit rows
// fail; open no document in `askForm`, or drop the "(shown beside)" placeholder, and every document row fails; keep a
// blank line as the placeholder (`??`), and the blank row fails.
test.each(formDescriptionRows)("a form's description reaches VS Code in one place: $name", async (row) => {
  const form = formRequest({
    id: "frm_place",
    sessionID: "ses_glue",
    title: "Review",
    fields: [
      {
        key: "decision",
        type: row.type,
        title: "Plan",
        ...(row.description !== undefined && { description: row.description }),
        ...(row.options && { options: [{ value: "Approve", label: "Approve" }] }),
        ...(row.type === "multiselect" && { options: [{ value: "t", label: "T" }] }),
      },
    ],
  } as Parameters<typeof formRequest>[0])
  const before = { picks: picks.length, inputs: inputs.length, beside: beside.length, answered: answered.length }
  typed.first = true
  typed.question = "7"
  try {
    chat().apply({ type: "form", form })
    const end = Date.now() + 5_000
    while (answered.length === before.answered && Date.now() < end) await Bun.sleep(10)
  } finally {
    typed.first = undefined
    typed.question = undefined
  }
  const placeholder = row.line || (row.document === undefined ? "Plan" : "Plan (shown beside)")
  expect(beside.slice(before.beside)).toEqual(
    row.document === undefined ? [] : [{ content: row.document, language: "markdown" }],
  )
  // The picker's placeholder or the input box's prompt, whichever the field asks with.
  expect([
    ...picks.slice(before.picks).map((pick) => (pick[1] as { placeHolder?: string }).placeHolder),
    ...inputs.slice(before.inputs).map((input) => (input[0] as { prompt?: string }).prompt),
  ]).toEqual([placeholder])
  expect(answered).toHaveLength(before.answered + 1)
})

test("a review tab moved to another group or window answers nothing, and closing it there replies once", async () => {
  const [, , , title] = await open("per_moved")
  const tab = tabs.find((entry) => entry.label === title)!
  // VS Code moves a tab by opening it in the other group and then closing it in this one.
  const there = { ...tab }
  moved.push(there)
  for (const listener of listeners) listener({ opened: [there], changed: [], closed: [] })
  tabs.splice(tabs.indexOf(tab), 1)
  for (const listener of listeners) listener({ opened: [], changed: [], closed: [tab] })
  await Bun.sleep(50)
  // Should the close be reported before the tab shows in its new group, it still answers nothing.
  moved.splice(moved.indexOf(there), 1)
  for (const listener of listeners) listener({ opened: [], changed: [], closed: [there] })
  moved.push(there)
  for (const listener of listeners) listener({ opened: [there], changed: [], closed: [] })
  await Bun.sleep(50)
  expect(replies).toEqual([])
  // The person closes it in its new group: that answers, once.
  await fire(title)
  await fire(title)
  expect(replies).toEqual([["per_moved", "once", undefined]])
})

test("an auto save of a review answers nothing, and a save by the person replies once with its text", async () => {
  const [, , right] = await open("per_autosave")
  const willSave = (target: Uri, reason: number) =>
    saving.forEach((listener) => listener({ document: { uri: target }, reason }))
  // VS Code's own auto save, after a delay or when the editor loses focus, hands the review a draft.
  for (const reason of [reasons.AfterDelay, reasons.FocusOut]) {
    willSave(right, reason)
    await system().writeFile(right, new TextEncoder().encode("half\n"), { create: false, overwrite: true })
  }
  expect(replies).toEqual([])
  expect(new TextDecoder().decode(system().readFile(right) as Uint8Array)).toBe("half\n")
  // A manual save of another document, even one at the same path, says nothing about the review's.
  willSave(right, reasons.AfterDelay)
  willSave(uri({ scheme: "file", path: right.path }), reasons.Manual)
  await system().writeFile(right, new TextEncoder().encode("still\n"), { create: false, overwrite: true })
  expect(replies).toEqual([])
  willSave(right, reasons.Manual)
  await system().writeFile(right, new TextEncoder().encode("mine\n"), { create: false, overwrite: true })
  expect(replies).toEqual([["per_autosave", "once", "mine\n"]])

  // Accept saves unsaved edits as the person's own save, whatever VS Code last said about the document.
  const [, , accepted] = await open("per_autoaccept")
  willSave(accepted, reasons.AfterDelay)
  documents.push({
    uri: accepted,
    isDirty: true,
    save: async () => {
      await system().writeFile(accepted, new TextEncoder().encode("accepted\n"), { create: false, overwrite: true })
      return true
    },
  })
  await commands.get("orbit.review.accept")!(accepted)
  expect(replies.at(-1)).toEqual(["per_autoaccept", "once", "accepted\n"])
})

test("a save that answers succeeds and its tab closes without a prompt", async () => {
  const [, , right, title] = await open("per_save_closes")
  const document = editing(right, "mine\n")
  expect(await document.save()).toBe(true)
  await Bun.sleep(50)
  expect(replies).toEqual([["per_save_closes", "once", "mine\n"]])
  expect(document.isDirty).toBe(false)
  expect(prompts).toEqual([])
  expect(closing.map((tab) => tab.label)).toContain(title)
  expect(tabs.some((tab) => tab.label === title)).toBe(false)
  // Once VS Code reported the tab closed, its sides are gone, and so are the folders above them.
  expect(() => system().stat(right)).toThrow()
  expect(() => system().stat(uri({ scheme: "orbit-review", path: path.posix.dirname(right.path) }))).toThrow()
})

test("a question answered elsewhere while its tab has unsaved edits closes the tab without a prompt", async () => {
  const [, , right, title] = await open("per_edited_elsewhere")
  const document = editing(right, "edited\n")
  // While the tab is open, the folders above its side are folders.
  expect(system().stat(uri({ scheme: "orbit-review", path: path.posix.dirname(right.path) }))).toMatchObject({
    type: 2,
  })
  chat().apply({ type: "item", item: { ...question, status: "once" } })
  await Bun.sleep(50)
  expect(document.isDirty).toBe(false)
  expect(prompts).toEqual([])
  expect(closing.map((tab) => tab.label)).toContain(title)
  expect(replies).toEqual([])
})

test("Open diff on a question open for review brings its tab forward in its own group and opens no second one", async () => {
  const [, left, right, title] = await open("per_reveal")
  // The person moved the tab to the other group.
  const tab = tabs.find((entry) => entry.label === title)!
  tabs.splice(tabs.indexOf(tab), 1)
  moved.push(tab)
  const before = executed.length
  await chat().receive({ type: "diff", id: question.id })
  expect(executed.slice(before)).toEqual([["vscode.diff", left, right, title, { viewColumn: 2, preview: false }]])
  expect([...tabs, ...moved].filter((entry) => entry.label === title)).toHaveLength(1)
  // A tab VS Code no longer shows is not opened again.
  moved.splice(moved.indexOf(tab), 1)
  await chat().receive({ type: "diff", id: question.id })
  expect(executed.length).toBe(before + 1)
  await fire(title)
  expect(replies).toEqual([["per_reveal", "once", undefined]])
})

test("closing Orbit tabs saves the unsaved edits of a review's own side and of no other document", async () => {
  question = permissionItem({
    id: "per_preview_dirty",
    sessionID: "ses_glue",
    action: "Edit",
    resources: ["glue.txt"],
    revisable: false,
    metadata: { files: [{ file: "glue.txt", place: file, patch }] },
  })
  await chat().receive({ type: "diff", id: question.id })
  const [, , preview, title] = lastDiff()
  expect(preview.scheme).toBe("orbit-proposed")
  // VS Code keeps such a side read-only; were its document ever dirty, the extension still would not save it.
  const document = { uri: preview, isDirty: true, save: async () => (saved.push(preview.path), true) }
  documents.push(document)
  await chat().send("after the preview")
  await Bun.sleep(50)
  expect(saved).not.toContain(preview.path)
  document.isDirty = false
  await fire(title)
  expect(replies).toEqual([])
})

test("the bridge gets the review service, and a bridge review's tab opens with the request's sides", async () => {
  // The person turns the bridge on: it listens and hands the terminals its port.
  program.bridge = true
  for (const listener of configured) listener({ affectsConfiguration: (key) => key === "orbit.ideBridge.enabled" })
  const deadline = Date.now() + 5_000
  while (!environment.has("ORBIT_EDITOR_SSE_PORT") && Date.now() < deadline) await Bun.sleep(10)
  // VS Code says beside the terminals' environment what changed it, and a reloaded window's terminals get the new port.
  // Mutation: drop the description, and the row fails.
  expect(variables).toMatchObject({
    persistent: false,
    description: "Lets the Orbit terminal UI find this window's Orbit bridge.",
  })
  const port = Number(environment.get("ORBIT_EDITOR_SSE_PORT"))
  const lock = JSON.parse(await fs.readFile(IdeLock.file(IdeLock.directory(), port), "utf8")) as IdeLock.Lock
  const frames: Array<Record<string, unknown>> = []
  const socket = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { [IdeLock.header]: lock.authToken } })
  socket.on("message", (data) => frames.push(JSON.parse(data.toString())))
  await new Promise((resolve) => socket.once("open", resolve))
  const until = async (condition: () => boolean) => {
    const end = Date.now() + 5_000
    while (!condition() && Date.now() < end) await Bun.sleep(10)
  }
  try {
    socket.send(JSON.stringify({ type: "hello", version: 1, pid: 4242, features: ["diff"] }))
    await until(() => frames.length >= 1)
    expect(frames[0]).toMatchObject({ type: "hello", features: ["diff"] })
    const before = executed.length
    socket.send(
      JSON.stringify({ type: "diff.open", id: "per_bridge", place: file, patch, status: "modified", roots: [folder] }),
    )
    await until(() => executed.slice(before).some((call) => call[0] === "vscode.diff"))
    const [, left, right, title] = lastDiff()
    expect(left.scheme).toBe("orbit-proposed")
    expect(right.scheme).toBe("orbit-review")
    expect(title).toMatch(/^Orbit: glue\.txt \([a-z0-9]{6}\)$/)
    expect(contents.get("orbit-proposed")!.provideTextDocumentContent(left)).toBe("one\n")
    expect(new TextDecoder().decode(system().readFile(right) as Uint8Array)).toBe("two\n")
    // The person closes the tab: the answer goes to the terminal UI, and the chat's controller hears nothing.
    await fire(title)
    const answers = () => frames.filter((frame) => frame.type === "diff.answer")
    await until(() => answers().length === 1)
    expect(answers()).toEqual([{ type: "diff.answer", id: "per_bridge", answer: "closed" }])
    // A prompt from the chat closes the bridge's tabs too, and their owner is told.
    const second = executed.length
    socket.send(
      JSON.stringify({ type: "diff.open", id: "per_bridge2", place: file, patch, status: "modified", roots: [folder] }),
    )
    await until(() => executed.slice(second).some((call) => call[0] === "vscode.diff"))
    await chat().send("after the bridge")
    await until(() => answers().length === 2)
    expect(answers()[1]).toEqual({ type: "diff.answer", id: "per_bridge2", answer: "dismissed" })
    expect(replies).toEqual([])
  } finally {
    socket.close()
    program.bridge = false
    for (const listener of configured) listener({ affectsConfiguration: (key) => key === "orbit.ideBridge.enabled" })
  }
  expect(environment.has("ORBIT_EDITOR_SSE_PORT")).toBe(false)
})

// Last of the review rows: the review is disposed from here on.
test("a tab closed while the extension closes it, or after deactivate, replies nothing", async () => {
  const [, , right, settled] = await open("per_settled")
  // Unsaved edits are handed to the review before the tab closes, so VS Code does not ask; the review answers nothing.
  editing(right, "edited\n")
  // The question is answered elsewhere: the extension closes its tab, and that close answers nothing.
  chat().apply({ type: "item", item: { ...question, status: "once" } })
  await Bun.sleep(50)
  expect(closing.map((tab) => tab.label)).toContain(settled)
  expect(saved).toContain(right.path)
  expect(prompts).toEqual([])
  await fire(settled)

  const [, , , last] = await open("per_deactivated")
  extension.deactivate()
  await fire(last)
  expect(replies).toEqual([])
})

test("the chat starts the orb the person configured, connects to the endpoint it prints, and draws what its controller says", async () => {
  // A stand-in service that knows no route, so the controller cannot read the folder's trust and sends nothing.
  const requests: Array<{ path: string; authorization: string | null }> = []
  const service = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      requests.push({ path: new URL(request.url).pathname, authorization: request.headers.get("authorization") })
      return new Response("Not Found", { status: 404 })
    },
  })
  await orb("bin", service.port)
  chat().controller = undefined
  try {
    await chat().send("hello")
    expect(await chat().controller).toBeDefined()
    expect(requests.length).toBeGreaterThan(0)
    expect(requests.every((request) => request.authorization === `Basic ${btoa("orbit:glue")}`)).toBe(true)
    // The controller's note reached the chat's own list, which is what the panel draws.
    expect(chat().items.some((entry) => entry.type === "note" && entry.text.includes("hello"))).toBe(true)
  } finally {
    const controller = (await chat().controller) as { dispose(): void } | undefined
    controller?.dispose()
    await service.stop(true)
  }
}, 60_000)

// A stand-in for a current service before the chat's first session: the folder is trusted and configures no starting
// mode, so the chat draws its own menu, and no other route is known.
function current() {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      const url = new URL(request.url)
      if (url.pathname === "/api/location/trust")
        return Response.json({
          directory: url.searchParams.get("location[directory]"),
          trusted: true,
          persistent: true,
          withheld: [],
        })
      if (url.pathname === "/api/config/effective")
        return Response.json({ compatibility: true, permissions: { bypass: true, always: true, mode: "default" } })
      return new Response("Not Found", { status: 404 })
    },
  })
}

// The chat's controller, started as a first prompt starts it, once it has drawn the menu before the first session.
async function menu() {
  await (chat() as unknown as { connect(): Promise<unknown> }).connect()
  const deadline = Date.now() + 10_000
  while (typeof (chat() as unknown as { mode: ModeView }).mode !== "object" && Date.now() < deadline)
    await Bun.sleep(10)
}

// Class 8: only the person's own settings make bypass available to the chat's sessions. A repository's workspace or
// folder settings that turn `orbit.allowDangerouslySkipPermissions` on are not read; the person's own value is (control).
test.each([
  ["a workspace's", { workspaceValue: true, workspaceFolderValue: true }, false],
  ["the person's", { globalValue: true }, true],
] as const)(
  "only the person's own setting offers bypass (%s)",
  async (name, setting, offered) => {
    const service = current()
    await orb(name === "a workspace's" ? "bin-workspace" : "bin-person", service.port)
    program.allow = setting
    chat().controller = undefined
    try {
      await menu()
      expect((chat() as unknown as { mode: ModeView }).mode).toEqual({
        mode: "default",
        available: ["default", "accept-edits", "plan", ...(offered ? ["bypass" as const] : []), "dont-ask"],
        allowBypass: offered,
      })
    } finally {
      program.allow = undefined
      const controller = (await chat().controller) as { dispose(): void } | undefined
      controller?.dispose()
      await service.stop(true)
    }
  },
  60_000,
)

// Class 8: the menu before the first session follows `orbit.allowDangerouslySkipPermissions` while the chat is open. The
// person turns it on, picks Skip all prompts from the menu, and turns it off: the menu loses bypass and goes back to Ask
// first, and turning it on again offers bypass without choosing it. Control: a change of another setting draws nothing.
// Mutation: drop the extension's listener for the setting, and the first row's menu keeps Skip all prompts.
test.each([
  ["the setting", "orbit.allowDangerouslySkipPermissions", true],
  ["another setting", "orbit.context.includeOpenFile", false],
] as const)(
  "a change of %s draws the menu before the first session again",
  async (name, key, follows) => {
    const service = current()
    await orb(name === "the setting" ? "bin-refresh" : "bin-refresh-other", service.port)
    program.allow = { globalValue: true }
    chat().controller = undefined
    const shown = () => (chat() as unknown as { mode: ModeView }).mode
    const change = async (allow: boolean) => {
      program.allow = { globalValue: allow }
      for (const listener of configured) listener({ affectsConfiguration: (changed) => changed === key })
      // The listener reaches the controller through its promise, whose callbacks run in the order they were added.
      await chat().controller
    }
    try {
      await menu()
      await chat().receive({ type: "mode", mode: "bypass" })
      expect(shown()).toMatchObject({ mode: "bypass", allowBypass: true })

      await change(false)
      expect(shown()).toEqual(
        follows
          ? { mode: "default", available: ["default", "accept-edits", "plan", "dont-ask"], allowBypass: false }
          : {
              mode: "bypass",
              available: ["default", "accept-edits", "plan", "bypass", "dont-ask"],
              allowBypass: true,
              chosen: true,
            },
      )
      await change(true)
      expect(shown()).toEqual({
        mode: follows ? "default" : "bypass",
        available: ["default", "accept-edits", "plan", "bypass", "dont-ask"],
        allowBypass: true,
        ...(!follows && { chosen: true }),
      })
    } finally {
      program.allow = undefined
      const controller = (await chat().controller) as { dispose(): void } | undefined
      controller?.dispose()
      await service.stop(true)
    }
  },
  60_000,
)

// Class 7: the setting changes while orb is still starting, and the start then fails. The chat's own catch reports the
// failure; the setting's listener leaves no unhandled rejection behind it. Control: with a started controller the same
// change refreshes its menu.
// Mutation: drop the listener's rejection handler, and the failed row records the start's error as unhandled.
test.each([
  ["a start that fails", false],
  ["a started chat", true],
] as const)("a change of the setting while orb starts (%s) leaves no unhandled rejection", async (_, started) => {
  const previous = chat().controller
  const start = Promise.withResolvers<{ refresh(): void }>()
  const refreshed: string[] = []
  const unhandled: unknown[] = []
  const record = (reason: unknown) => void unhandled.push(reason)
  process.on("unhandledRejection", record)
  // The chat's own `connect` handles its start's failure.
  start.promise.catch(() => undefined)
  chat().controller = start.promise
  try {
    for (const listener of configured)
      listener({ affectsConfiguration: (changed) => changed === "orbit.allowDangerouslySkipPermissions" })
    if (started) start.resolve({ refresh: () => void refreshed.push("refresh") })
    if (!started) start.reject(new Error("orb not found"))
    await Bun.sleep(50)
    expect(unhandled).toEqual([])
    expect(refreshed).toEqual(started ? ["refresh"] : [])
  } finally {
    process.off("unhandledRejection", record)
    chat().controller = previous
  }
})

// A compiled `orb`, so Windows can start it too: it prints a version, and the endpoint of the service on `port` as
// `orb service start --json` does. The person's `orbit.executable` names it.
async function orb(name: string, port: number | undefined) {
  const endpoint = { url: `http://127.0.0.1:${port}`, auth: { type: "basic", username: "orbit", password: "glue" } }
  const bin = path.join(folder, name)
  await fs.mkdir(bin, { recursive: true })
  program.path = path.join(bin, process.platform === "win32" ? "orb.exe" : "orb")
  const built = await Bun.build({
    entrypoints: ["/orb.ts"],
    files: {
      "/orb.ts": `console.log(process.argv.includes("--version") ? "orb v0.0.0-glue" : ${JSON.stringify(JSON.stringify(endpoint))})`,
    },
    compile: { outfile: program.path, autoloadBunfig: false, autoloadDotenv: false },
  })
  expect(built.success).toBe(true)
}

// clients-ux-21 part 2 (class 9): text from a server, a file or a language server, as the extension's commands, notices
// and pickers show it. Each row gives the chat a stand-in controller of its own and puts back the one before it.
async function standing<T>(controller: Record<string, unknown>, run: () => Promise<T>) {
  const previous = chat().controller
  chat().controller = Promise.resolve(controller)
  try {
    return await run()
  } finally {
    chat().controller = previous
  }
}

// The person works in `file`, with its first line selected.
function focus(file: string) {
  const document = {
    uri: { scheme: "file", fsPath: file, toString: () => `file://${file}` },
    languageId: "typescript",
    getText: () => "const a = 1\n",
  }
  documents.push(document as unknown as (typeof documents)[number])
  for (const listener of switched)
    listener({ document, selection: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } } })
}

const link = "[x](command:workbench.action.quit)"
const escapedLink = "\\[x\\]\\(command:workbench.action.quit\\)"
// A stand-in controller for the Runs view's actions: the test's folder, which it says is trusted.
const trustedFolder = { workFolder: async () => ({ directory: folder }) }

// P2-T1, matrix row 15, FU-M2-023: the history picker lists each session by its title written out. Control: a plain title
// is listed as it is, and a session with no title, or a title of spaces alone, is listed as untitled. Mutation: label
// the entry with the raw title, and the first entry fails; drop the untitled label, and the last two fail.
test("the history picker writes out a session's title", async () => {
  const listed = await standing(
    {
      sessions: async () => [
        { id: "ses_evil", title: "Evil \x1b]0;x\x07 ‮title", time: { updated: Date.now() } },
        { id: "ses_plain", title: "Plain title", time: { updated: Date.now() } },
        { id: "ses_none", time: { updated: Date.now() } },
        { id: "ses_blank", title: "   ", time: { updated: Date.now() } },
      ],
      reset: () => {},
      open: async () => {},
    },
    async () => {
      await commands.get("orbit.history")!()
      return picks.at(-1)?.[0] as Array<{ label: string }>
    },
  )
  expect(listed.map((entry) => entry.label)).toEqual([
    "Evil \\x1b]0;x\\x07 \\u{202e}title",
    "Plain title",
    "Untitled session",
    "Untitled session",
  ])
})

// P2-T2, matrix row 16, FU-M2-065: a notification that names what the server said never renders it as a link, which VS
// Code would run as a command on a click. The server's refusal of a trust grant and the folder a grant names both go
// through `noticeText`. Control: a plain folder is named as it is. Mutation: interpolate the server's text raw, and that
// row's notice forms the link.
test.each([
  ["the server's refusal", "error", `could not ${link}`, `Orbit: could not trust the folder: could not ${escapedLink}`],
  ["the folder a grant names", "information", `/w/${link}`, `Orbit: Trusted /w/${escapedLink}.`],
  ["a plain folder (control)", "information", "/w/plain", "Orbit: Trusted /w/plain."],
] as const)("a notice from the server never renders a link (%s)", async (_, level, text, shown) => {
  const notices = level === "error" ? errors : informations
  const before = notices.length
  await standing(
    {
      review: async () => {
        if (level === "error") throw new Error(text)
        return { directory: text, persistent: true }
      },
    },
    () => chat().receive({ type: "trust" }),
  )
  expect(notices.slice(before).map((notice) => notice[0])).toEqual([shown])
})

// P2-T4, matrix row 18, FU-M4-082: Ask, Explain and Fix write the repository's file name, and the diagnostic a language
// server reports, into the prompt the person sees and the model reads. Each is written out on one line: the escape, the
// bell and the right-to-left override of the file's name, and the C1 control and override of the message and its source.
// Control: a plain file and message are written as they are. Mutation: drop `plain` for the file in `reference` or `fix`,
// or for the message or the source in `fix`, and its row fails.
test.each([
  ["orbit.askSelection", "evil"],
  ["orbit.explainSelection", "evil"],
  ["orbit.fixDiagnostics", "evil"],
  ["orbit.askSelection", "plain"],
  ["orbit.fixDiagnostics", "plain"],
] as const)("ask, explain and fix escape the file name and the diagnostic (%s, %s)", async (command, kind) => {
  const name = kind === "evil" ? "evil‮\x1b]0;x\x07.ts" : "plain.ts"
  focus(path.join(folder, name))
  typed.question = "Why?"
  reported.diagnostics = [
    {
      range: { start: { line: 0, character: 0 } },
      severity: 0,
      message: kind === "evil" ? "bad ‮\x9b thing\nmore" : "Type error\nmore",
      source: kind === "evil" ? "lint‮" : "ts",
    },
  ]
  const prompts: string[] = []
  await standing({ send: async (text: string) => void prompts.push(text) }, async () => commands.get(command)!())
  expect(prompts).toHaveLength(1)
  const text = prompts[0] ?? ""
  if (kind === "plain") {
    expect(text).toContain(command === "orbit.fixDiagnostics" ? "in plain.ts." : "plain.ts (line 1)")
    if (command === "orbit.fixDiagnostics") expect(text).toContain("- line 1, error (ts): Type error")
    return
  }
  for (const raw of ["‮", "\x1b", "\x07", "\x9b"]) expect(text).not.toContain(raw)
  expect(text).toContain("evil\\u{202e}\\x1b]0;x\\x07.ts")
  if (command === "orbit.fixDiagnostics") {
    expect(text).toContain("bad \\u{202e}\\x9b thing")
    expect(text).toContain("lint\\u{202e}")
  }
})

// P2-T5, matrix row 19, FU-M4-249, as clients-ux-21 part 3 (FU-M4-35) moved it: with the problems chip on and the file
// chip off, the chat's `send` case hands the controller the problems as rows of the prompt's editor field, under the open
// file's path and without its selection, and nothing as text the extension wrote. The server renders them with the
// envelope holding only its sentence and the count, and the file and rows in a labelled block after it
// (core's session-runner-context-notes.test.ts). Mutation: leave the problems out of the field, or send the selection.
test("the problems go as rows of the editor field, for the server to put outside the envelope", async () => {
  const glue = path.join(folder, "glue.txt")
  focus(glue)
  reported.diagnostics = [
    { range: { start: { line: 1, character: 2 } }, severity: 0, message: "Type mismatch here", source: "ts" },
    { range: { start: { line: 4, character: 0 } }, severity: 1, message: "Unused name", source: "ts" },
  ]
  const calls: unknown[][] = []
  await standing({ send: async (...args: unknown[]) => void calls.push(args) }, () =>
    chat().receive({ type: "send", text: "look", file: false, problems: true }),
  )
  expect(calls).toEqual([
    [
      "look",
      "2 problems in glue.txt",
      {
        path: glue,
        problems: [
          { line: 2, column: 3, severity: "error", message: "Type mismatch here", source: "ts" },
          { line: 5, column: 1, severity: "warning", message: "Unused name", source: "ts" },
        ],
      },
    ],
  ])
})

// FU-M2-065 (class 9): the Runs view's notices name a run and a node from the run store, which a clone ships, and
// repeat what `orb` wrote when it failed; neither renders a link. The `orb` here takes a decision, or refuses one for
// the node named `refused` with a link in its error. Control: a plain name is shown as it is. Mutation: show the
// decision or the failure without `noticeText`, and its notice forms the link.
test("the Runs view's notices never render a link", async () => {
  const previous = program.path
  const bin = path.join(folder, "runs-orb")
  await fs.mkdir(bin, { recursive: true })
  program.path = path.join(bin, process.platform === "win32" ? "orb.exe" : "orb")
  const refusal = JSON.stringify(`orb says ${link}\n`)
  const built = await Bun.build({
    entrypoints: ["/orb.ts"],
    files: {
      "/orb.ts": `if (process.argv.includes("refused")) { process.stderr.write(${refusal}); process.exit(1) }`,
    },
    compile: { outfile: program.path, autoloadBunfig: false, autoloadDotenv: false },
  })
  expect(built.success).toBe(true)
  typed.question = ""
  const before = { informations: informations.length, errors: errors.length }
  try {
    // A Runs view action acts only in a folder the chat's controller says is trusted; this one says the test's is.
    await standing(trustedFolder, async () => {
      await commands.get("orbit.runs.approve")!({ kind: "node", run: `run-${link}`, node: `gate-${link}` })
      await commands.get("orbit.runs.reject")!({ kind: "node", run: "run-plain", node: "gate-plain" })
      await commands.get("orbit.runs.approve")!({ kind: "node", run: "run-plain", node: "refused" })
    })
  } finally {
    program.path = previous
    typed.question = undefined
  }
  expect(informations.slice(before.informations).map((notice) => notice[0])).toEqual([
    `Approved gate-${escapedLink}. Resume run-${escapedLink} now?`,
    "Rejected gate-plain. Resume run-plain now?",
  ])
  // Each decision's notice offers to resume the run. Mutation: drop the button, and the row fails.
  expect(informations.slice(before.informations).map((notice) => notice.slice(1))).toEqual([["Resume"], ["Resume"]])
  expect(errors.slice(before.errors).map((notice) => notice[0])).toEqual([
    `Could not decide refused: orb says ${escapedLink}`,
  ])
})
// clients-ux-21 part 2, coordinator decision of 10 December (class 9): every place the extension hands VS Code or the
// chat webview text goes through `shown` (src/notify.ts), and `shown-sinks.test.ts` finds each one. A row per sink
// hands it, from the extension's entry point for it, a text with ESC ] 0 BEL, CSI 2 K, U+009B, U+202E and a command
// link, and reads what VS Code was given: each control is written out, a one-line sink holds no line break, a sink that
// keeps lines keeps them, and a notification holds no link. The values are raw where they enter, as a server older than
// this extension, a run store or a file would send them, so the row pins the sink and not the code before it. Mutation:
// hand any one sink its text without `shown` (or `noticeText`, or `shownMessage`), and its row fails.
const hostile = `a\x1b]0;x\x07 b\x1b[2K c\x9b d‮ ${link}`
// Control characters but the line break and the tab, which `lines` keeps, and the bidi controls.
const controls = /[^\P{Cc}\n\t]|\p{Bidi_Control}/u
function writtenOut(value: unknown, shape: "line" | "lines" | "notice") {
  const text = String(value)
  expect(text).not.toMatch(controls)
  for (const part of ["\\x1b]0;x\\x07", "\\x1b[2K", "\\x9b", "\\u{202e}"])
    expect(text.replaceAll("\\[", "[").replaceAll("\\]", "]")).toContain(part)
  if (shape !== "lines") expect(text).not.toContain("\n")
  if (shape === "notice") expect(text).not.toMatch(/\]\(/)
}
type Host = {
  warn(text: string): void
  show(tab: { title: string; left: { scheme: string; path: string }; right: { scheme: string; path: string } }): unknown
  changes(view: { title: string; entries: unknown[] }): unknown
}
type Window = Chat & {
  diffs: { host: Host }
  view: unknown
  apply(update: unknown): void
  askTrust(trust: unknown): Promise<unknown>
  review(): Promise<void>
}
const window = () => chat() as unknown as Window

test.each<[string, () => Promise<void>]>([
  [
    "a notification of the review (showWarningMessage)",
    async () => {
      window().diffs.host.warn(hostile)
      writtenOut(warnings.at(-1)![0], "notice")
    },
  ],
  [
    "a review tab's title (vscode.diff)",
    async () => {
      const sides = { left: { scheme: "orbit-proposed", path: "/a" }, right: { scheme: "orbit-review", path: "/b" } }
      await window().diffs.host.show({ title: hostile, ...sides })
      writtenOut(lastDiff()[3], "line")
    },
  ],
  [
    "the changes view's title (vscode.changes)",
    async () => {
      await window().diffs.host.changes({ title: hostile, entries: [] })
      writtenOut(executed.findLast((call) => call[0] === "vscode.changes")![1], "line")
    },
  ],
  [
    "the history picker (showQuickPick)",
    async () => {
      const sessions = async () => [{ id: "ses_hostile", title: hostile, time: { updated: Date.now() } }]
      await standing({ sessions, reset() {}, open: async () => "build" }, async () => {
        await commands.get("orbit.history")!()
      })
      writtenOut((picks.at(-1)![0] as Array<{ label: string }>)[0].label, "line")
    },
  ],
  [
    "the status bar's model (StatusBarItem.text)",
    async () => {
      const models = [{ providerID: "p", id: "hostile", name: hostile }]
      await standing({ models: async () => models, select: async () => undefined }, async () => {
        await chat().receive({ type: "ready" })
        await chat().receive({ type: "model", model: "p/hostile" })
      })
      writtenOut(statusItems[0].text, "line")
    },
  ],
  [
    "the untrusted indicator's tooltip (StatusBarItem.tooltip)",
    async () => {
      window().apply({
        type: "trust",
        trust: { directory: hostile, persistent: true, summary: "", held: [] },
        unchecked: false,
      })
      writtenOut(statusItems[1].tooltip, "line")
      window().apply({ type: "trust", trust: undefined, unchecked: false })
    },
  ],
  [
    "the chat tab's title and the side bar view's description (WebviewPanel.title, WebviewView.description)",
    async () => {
      const view = { description: "", webview: { postMessage: async () => true } }
      window().view = view
      try {
        window().apply({ type: "title", title: hostile })
        writtenOut((chat().panel as { title: string }).title, "line")
        writtenOut(view.description, "line")
      } finally {
        window().view = undefined
        window().apply({ type: "title", title: "" })
      }
    },
  ],
  [
    "the chat webview (postMessage)",
    async () => {
      const posted: ToView[] = []
      const panel = chat().panel
      chat().panel = { reveal() {}, webview: { postMessage: async (message: ToView) => void posted.push(message) } }
      try {
        chat().apply({ type: "item", item: { type: "text", id: "text_hostile", text: `${hostile}\nnext` } })
        // A list in a message too: the to-dos of a plan.
        window().apply({ type: "plan", todos: [{ content: hostile, status: "pending" }] })
      } finally {
        chat().panel = panel
      }
      const item = posted.flatMap((message) => (message.type === "item" ? [message.item] : []))[0]
      const text = item && "text" in item ? item.text : ""
      writtenOut(text, "lines")
      expect(text.endsWith("\nnext")).toBe(true)
      const plan = posted.flatMap((message) => (message.type === "plan" ? [message] : []))[0]
      writtenOut(plan?.todos[0]?.content, "lines")
    },
  ],
  [
    "the output channel (appendLine)",
    async () => {
      window().apply({ type: "log", text: `${hostile}\nnext` })
      writtenOut(logged.at(-1), "lines")
      expect(logged.at(-1)!.endsWith("\nnext")).toBe(true)
    },
  ],
  [
    "the trust question (a modal showWarningMessage)",
    async () => {
      answer.title = "Not now"
      await window().askTrust({ directory: hostile, opened: hostile, persistent: true, summary: "", held: [] })
      answer.title = undefined
      const [message, options, , later] = warnings.at(-1)! as [string, { detail: string }, unknown, unknown]
      writtenOut(message, "line")
      writtenOut(options.detail, "lines")
      // The question's paragraphs keep their line breaks.
      expect(options.detail).toContain("\n")
      // Esc and the dialog's close button answer "Not now". Mutation: make it no close affordance, and the row fails.
      expect(later).toEqual({ title: "Not now", isCloseAffordance: true })
    },
  ],
  [
    "the trusted notice and the failed trust (showInformationMessage, showErrorMessage)",
    async () => {
      await standing({ review: async () => ({ directory: hostile, persistent: true }) }, () => window().review())
      writtenOut(informations.at(-1)![0], "notice")
      await standing({ review: async () => Promise.reject(new Error(hostile)) }, () => window().review())
      writtenOut(errors.at(-1)![0], "notice")
    },
  ],
  [
    "the restore question (a modal showWarningMessage)",
    async () => {
      const restore = async (_: string, confirm: (dry: unknown) => Promise<boolean>) =>
        confirm({
          canRewind: true,
          filesChanged: [path.join(folder, hostile), path.join(folder, "next.txt")],
          insertions: 1,
          deletions: 1,
        })
      await standing({ restore }, () => chat().receive({ type: "restore", messageID: "msg_hostile" }))
      const [, options] = warnings.at(-1)! as [string, { detail: string }]
      writtenOut(options.detail, "lines")
      // One file on each line.
      expect(options.detail.endsWith("\nnext.txt")).toBe(true)
    },
  ],
  [
    "a form's pickers, input boxes and document (showQuickPick, showInputBox, openTextDocument)",
    async () => {
      const before = { picks: picks.length, inputs: inputs.length, beside: beside.length }
      typed.first = true
      typed.question = "1"
      const option = { value: "v", label: hostile, description: hostile }
      const form: FormRequest = {
        id: "frm_hostile",
        sessionID: "ses_glue",
        title: hostile,
        fields: [
          { key: "yes", type: "boolean", title: hostile, description: hostile },
          { key: "many", type: "multiselect", title: hostile, options: [option] },
          { key: "n", type: "number", title: hostile },
          { key: "one", type: "string", title: hostile, options: [option] },
          { key: "text", type: "string", title: hostile, document: `${hostile}\n${"long ".repeat(50)}` },
        ],
      }
      try {
        chat().apply({ type: "form", form })
        await Bun.sleep(100)
      } finally {
        typed.first = false
        typed.question = undefined
      }
      const asked = picks.slice(before.picks) as Array<[unknown[], { title: string; placeHolder: string }]>
      expect(asked).toHaveLength(3)
      for (const [items, options] of asked) {
        writtenOut(options.title, "line")
        writtenOut(options.placeHolder, "line")
        for (const item of items.filter(
          (entry): entry is { label: string; description: string } => typeof entry === "object",
        )) {
          writtenOut(item.label, "line")
          writtenOut(item.description, "line")
        }
      }
      const boxes = inputs.slice(before.inputs) as Array<
        [{ title: string; prompt: string; validateInput?: (text: string) => string | undefined }]
      >
      expect(boxes).toHaveLength(2)
      for (const [options] of boxes) {
        writtenOut(options.title, "line")
        writtenOut(options.prompt, "line")
      }
      // The number field's box takes only a number. Mutation: accept any text, and the row fails.
      const number = boxes[0][0].validateInput!
      expect([number("12.5"), number("twelve")]).toEqual([undefined, "Enter a number"])
      writtenOut((beside.slice(before.beside)[0] as { content: string }).content, "lines")
    },
  ],
  [
    "the terminal command's missing program (showErrorMessage)",
    async () => {
      const previous = program.path
      program.path = path.join(folder, hostile)
      try {
        await commands.get("orbit.openTerminal")!()
      } finally {
        program.path = previous
      }
      writtenOut(errors.at(-1)![0], "notice")
    },
  ],
  [
    "a review file's errors (FileSystemError.FileNotFound, FileSystemError.NoPermissions)",
    async () => {
      const named = uri({ scheme: "orbit-review", path: `/${hostile}` })
      const calls = [
        () => system().stat(named),
        () => system().readFile(named),
        () => system().createDirectory(named),
        () => system().delete(named),
        () => system().rename(named, named),
      ]
      for (const call of calls) {
        const error = (() => {
          try {
            call()
          } catch (thrown) {
            return thrown
          }
        })()
        expect(error).toBeInstanceOf(Error)
        writtenOut((error as Error).message, "line")
      }
    },
  ],
])("the sink of %s writes its text out", async (_, row) => {
  await row()
})

// The Runs view's sinks: its tree items (their descriptions hold only Orbit's words and counts), the notices of a
// clean and of a refused decision, the decision's input box, the failure's log line, and a terminal's name. The `orb`
// here lists a run and a node whose names and texts hold the hostile text, prints it when it cleans, and refuses a
// decision with it.
test("the Runs view's sinks write their text out", async () => {
  const previous = program.path
  const bin = path.join(folder, "sink-orb")
  await fs.mkdir(bin, { recursive: true })
  program.path = path.join(bin, process.platform === "win32" ? "orb.exe" : "orb")
  const listed = JSON.stringify([{ id: `run-${hostile}`, workflow: hostile, status: "waiting", updated: 1 }])
  const node = { id: `gate-${hostile}`, status: "waiting", attempts: 1, message: `${hostile}\nnext`, started: 1 }
  const built = await Bun.build({
    entrypoints: ["/orb.ts"],
    files: {
      "/orb.ts": [
        "const args = process.argv.slice(2)",
        `if (args[1] === "ls") process.stdout.write(${JSON.stringify(listed)})`,
        `if (args[1] === "show") process.stdout.write(${JSON.stringify(JSON.stringify({ nodes: [node] }))})`,
        `if (args[1] === "clean") process.stdout.write(${JSON.stringify(hostile)})`,
        `if (args[1] === "approve") { process.stderr.write(${JSON.stringify(`${hostile}\nnext\n`)}); process.exit(1) }`,
      ].join("\n"),
    },
    compile: { outfile: program.path, autoloadBunfig: false, autoloadDotenv: false },
  })
  expect(built.success).toBe(true)
  const before = {
    informations: informations.length,
    errors: errors.length,
    inputs: inputs.length,
    logged: logged.length,
  }
  typed.question = ""
  try {
    // The Runs view lists and acts only in a folder the chat's controller says is trusted; this one says the test's is.
    await standing(trustedFolder, async () => {
      const tree = trees.get("orbit.runs")!
      const [run] = await tree.getChildren()
      const [gate] = await tree.getChildren(run)
      for (const entry of [run, gate]) {
        const item = tree.getTreeItem(entry)
        writtenOut(item.label, "line")
        writtenOut(item.tooltip, "lines")
      }
      // The tooltip keeps the line breaks between the node's name and its message.
      expect(tree.getTreeItem(gate).tooltip).toContain("\n\n")
      // A run expands to its nodes; each keeps its ID, the actions its state offers (a waiting run resumes, a waiting
      // gate is approved or rejected) and its state's icon. Mutation: drop any of them in `ui.trees` or `RunsView.item`,
      // or make every entry expandable, and the row fails.
      expect(tree.getTreeItem(run)).toMatchObject({
        id: `run-${hostile}`,
        collapsibleState: 1,
        contextValue: "run-waiting",
        iconPath: { id: "question" },
      })
      expect(tree.getTreeItem(gate)).toMatchObject({
        id: `run-${hostile}\u0000gate-${hostile}`,
        collapsibleState: 0,
        contextValue: "gate",
        iconPath: { id: "question" },
      })
      await commands.get("orbit.runs.clean")!()
      await commands.get("orbit.runs.approve")!(gate)
      await commands.get("orbit.runs.watch")!(run)
    })
  } finally {
    program.path = previous
    typed.question = undefined
  }
  writtenOut(informations[before.informations][0], "notice")
  writtenOut((inputs[before.inputs][0] as { title: string }).title, "line")
  writtenOut(errors[before.errors][0], "notice")
  writtenOut(logged.slice(before.logged).at(-1), "lines")
  // The log keeps every line of what `orb` wrote; the notice takes its first.
  expect(logged.slice(before.logged).at(-1)!.endsWith("\nnext")).toBe(true)
  expect((terminals.at(-1) as { name: string }).name).toBe("orb flow watch")
})

// An `orb` for the rows below, built into its own folder under the test's: it prints a version, and for each subcommand
// that `fails` names it writes `text` to stderr and exits 1.
async function failing(name: string, fails: ReadonlyArray<string>, text: string) {
  const bin = path.join(folder, name)
  await fs.mkdir(bin, { recursive: true })
  program.path = path.join(bin, process.platform === "win32" ? "orb.exe" : "orb")
  const built = await Bun.build({
    entrypoints: ["/orb.ts"],
    files: {
      "/orb.ts": [
        `if (process.argv.includes("--version")) { console.log("orb v0.0.0-glue"); process.exit(0) }`,
        `if (${JSON.stringify(fails)}.some((name) => process.argv.includes(name))) { process.stderr.write(${JSON.stringify(text)}); process.exit(1) }`,
      ].join("\n"),
    },
    compile: { outfile: program.path, autoloadBunfig: false, autoloadDotenv: false },
  })
  expect(built.success).toBe(true)
}

// clients-ux-21 part 2 (class 9), the sinks no row above reaches: what `orb` wrote when the background service could not
// start goes to the output channel written out with its lines kept, and the Runs view's failure to read a run names the
// run, from the run store a clone ships, written out on that run's only child, with the whole error in its tooltip and
// the log. Mutation: drop the run's name from the failure, or log the failed start on one line, and the row fails
// (dropping `shown` does not compile).
test("the failed start's log line and the Runs view's failure to read a run write their text out", async () => {
  const previous = { path: program.path, controller: chat().controller }
  const before = logged.length
  const tree = trees.get("orbit.runs")!
  const read = { errors: 0, logged: 0, children: [] as unknown[] }
  try {
    await failing("start-orb", ["service"], `${hostile}\nnext\n`)
    chat().controller = undefined
    expect(await (chat() as unknown as { connect(): Promise<unknown> }).connect()).toBeUndefined()
    const failed = logged.slice(before).filter((line) => line.startsWith("failed: "))
    expect(failed).toHaveLength(1)
    writtenOut(failed[0], "lines")
    expect(failed[0].endsWith("\nnext")).toBe(true)

    // A root listing names the folder the run's nodes are listed in; this `orb` lists no runs.
    await failing("show-orb", ["show"], `${hostile}\nnext\n`)
    await standing(trustedFolder, () => tree.getChildren())
    read.errors = errors.length
    read.logged = logged.length
    read.children = await tree.getChildren({ kind: "run", run: `run-${hostile}` })
  } finally {
    program.path = previous.path
    chat().controller = previous.controller
  }
  expect(read.children).toHaveLength(1)
  const failure = tree.getTreeItem(read.children[0])
  writtenOut(failure.label, "line")
  expect(failure.label).toStartWith("Could not read run-a\\x1b]0;x\\x07")
  writtenOut(failure.tooltip, "lines")
  expect(failure.tooltip!.endsWith("\nnext")).toBe(true)
  // The failure shows the error icon and neither expands nor offers a run's or a node's actions. Mutation: drop its icon,
  // and the row fails.
  expect(failure).toMatchObject({ collapsibleState: 0, iconPath: { id: "error" } })
  expect(failure.contextValue).toBeUndefined()
  // The log keeps the whole error, and no notification speaks for one run.
  const line = logged.slice(read.logged)
  expect(line).toHaveLength(1)
  writtenOut(line[0], "lines")
  expect(line[0]).toStartWith("Could not read run-a\\x1b]0;x\\x07")
  expect(errors.length).toBe(read.errors)
})

// clients-ux-21 part 2 (class 9): the line that says how the background service is started names `orbit.executable` as
// the person set it when no program is there, written out with its lines kept. A path holds no line break on Windows, so
// a missing one carries it on every platform. Mutation: log the start on one line, and the row fails (dropping `shown`
// fails `shown-sinks.test.ts`).
test("the start's log line names a missing program written out, with its lines kept", async () => {
  const previous = { path: program.path, controller: chat().controller }
  const before = logged.length
  try {
    program.path = path.join(folder, `missing-${hostile}\nnext`, "orb")
    chat().controller = undefined
    expect(await (chat() as unknown as { connect(): Promise<unknown> }).connect()).toBeUndefined()
  } finally {
    program.path = previous.path
    chat().controller = previous.controller
  }
  const starting = logged.slice(before).filter((line) => line.startsWith("starting: "))
  expect(starting).toHaveLength(1)
  writtenOut(starting[0], "lines")
  expect(starting[0]).toContain("\nnext")
})

// The output style the server could not change is told in Orbit's own words, with no code span, link or other markup
// VS Code would draw in a notification. Mutation: put the command back in backticks, and the row fails.
test("the output style that was not changed is a notice without markup", async () => {
  const before = warnings.length
  await standing({ outputStyle: async () => false }, () => commands.get("orbit.outputStyle")!() as Promise<void>)
  const shownWarnings = warnings.slice(before).map((warning) => String(warning[0]))
  expect(shownWarnings).toHaveLength(1)
  expect(shownWarnings[0]).toContain("Run orb service restart if it is old")
  expect(shownWarnings[0]).not.toMatch(/[[\]()`]/)
})

// The end of a busy period, with the chat out of sight, is VS Code's information message in Orbit's own words, with the
// Open button; a new question waiting for review is the warning. Mutation: show either as the other kind, and the row
// fails.
test("the end of a busy period is an information notice, and a new question a warning", async () => {
  const before = { informations: informations.length, warnings: warnings.length }
  window().apply({ type: "busy", busy: true })
  window().apply({ type: "busy", busy: false })
  expect(informations.slice(before.informations)).toEqual([["Orbit finished", "Open"]])
  expect(warnings.slice(before.warnings)).toEqual([])
  // A new question waiting for the person is the warning, once.
  const asked = permissionItem({ id: "per_notice", sessionID: "ses_glue", action: "bash", resources: ["ls"] })
  window().apply({ type: "item", item: asked })
  window().apply({ type: "item", item: asked })
  expect(warnings.slice(before.warnings)).toEqual([["Orbit needs your review", "Open"]])
  expect(informations.slice(before.informations)).toHaveLength(1)
})

// clients-ux-21 part 5, round 7: the webview's page is made in ui.ts of the extension's own files, and every text it
// shows arrives by a post. The chat's own tab, made when none is open, is titled and gets that page, and so does the side
// bar's chat view. Mutation: give the page another layout, or a script without the page's nonce, and the row fails.
test("the chat's tab and side bar view get the page made of the extension's own files", async () => {
  const previous = { panel: chat().panel, view: window().view }
  const view = { description: "", webview: page(), onDidDispose: () => stub() }
  try {
    chat().panel = undefined
    await (chat() as unknown as { reveal(): Promise<void> }).reveal()
    ;(chat() as unknown as { resolveWebviewView(view: unknown): void }).resolveWebviewView(view)
  } finally {
    chat().panel = previous.panel
    window().view = previous.view
  }
  const made = panels.at(-1)!
  expect(made.made.slice(0, 2)).toEqual(["orbit.chat", "Orbit"])
  // The tab keeps its conversation while another tab is in front. Mutation: let it go, and the row fails.
  expect(made.made[3]).toMatchObject({ enableScripts: true, retainContextWhenHidden: true })
  expect(made.title).toStartWith("Orbit · ")
  for (const webview of [made.webview, view.webview]) {
    expect(webview.options).toMatchObject({ enableScripts: true })
    expect(webview.html).toContain('<body class="editor">')
    expect(webview.html).toMatch(
      /script-src 'nonce-([0-9a-f]{32})';.*<script nonce="\1" src="vscode-resource:\/media">/s,
    )
    expect(webview.html).toContain("style-src vscode-csp;")
  }
})

// In the side bar placement the chat's view lays its page out for the side bar. Mutation: lay every page out for the
// editor, and the row fails.
test("the chat's side bar view, in the side bar placement, gets the side bar's page", () => {
  const previous = window().view
  const view = { description: "", webview: page(), onDidDispose: () => stub() }
  program.placement = "sidebar"
  try {
    ;(chat() as unknown as { resolveWebviewView(view: unknown): void }).resolveWebviewView(view)
  } finally {
    program.placement = undefined
    window().view = previous
  }
  expect(view.webview.html).toContain('<body class="sidebar">')
})

// The side bar's Orbit view, in the editor placement, holds an empty page and opens the chat's tab and the Explorer; a
// starter in the chat runs Explain or Fix. Mutation: drop either command, and the row fails.
test("the side bar's Orbit view opens the Explorer, and the chat's starters run Explain and Fix", async () => {
  const before = executed.length
  const start = providers.get("orbit.start") as { resolveWebviewView(view: unknown): void }
  const view = { visible: true, webview: page(), onDidChangeVisibility: () => stub() }
  start.resolveWebviewView(view)
  await chat().receive({ type: "starter", starter: "explain" })
  await chat().receive({ type: "starter", starter: "fix" })
  expect(view.webview.html).toBe("<!doctype html><html><body></body></html>")
  expect(executed.slice(before)).toEqual([
    ["workbench.view.explorer"],
    ["orbit.explainSelection"],
    ["orbit.fixDiagnostics"],
  ])
})

// Mention Selection in Terminal says what is missing: a file to mention, or a terminal UI to mention it to. Mutation:
// drop either notice, and the row fails.
test("mentioning the selection says when there is no file or no terminal UI", async () => {
  const before = informations.length
  const open = documents.splice(0)
  try {
    await commands.get("orbit.mentionSelection")!()
  } finally {
    documents.push(...open)
  }
  focus(path.join(folder, "glue.txt"))
  await commands.get("orbit.mentionSelection")!()
  expect(informations.slice(before)).toEqual([
    ["Orbit: open a file to mention first"],
    ["Orbit: no Orbit terminal UI is connected to this window"],
  ])
})

// The two status bar items open the chat and the trust question, each named in the status bar's menu, and the
// indicator says the folder is untrusted. The extension hands VS Code the output channel, both items and both Runs views
// to dispose with it. Mutation: drop an item's command or the indicator's text, or keep none of them, and the row fails.
test("the status bar items open the chat and the trust question, and the extension disposes what it shows", () => {
  const [status, untrusted] = statusItems as Array<StatusItem & { name?: string; command?: string }>
  expect(status).toMatchObject({ name: "Orbit", command: "orbit.open" })
  expect(untrusted).toMatchObject({
    name: "Orbit trust",
    command: "orbit.trust",
    text: "$(workspace-untrusted) Orbit · untrusted",
  })
  expect(treeViews).toHaveLength(2)
  for (const kept of [status, untrusted, (chat() as unknown as { log: unknown }).log, ...treeViews])
    expect(subscriptions).toContain(kept)
})
