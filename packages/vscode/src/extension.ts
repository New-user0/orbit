import { Orbit, type PromptEditorContext } from "@orbit/client"
import { IdeLock } from "@orbit/util/ide-lock"
import path from "node:path"
import vscode from "vscode"
import {
  ask,
  explain,
  fix,
  lines,
  outgoing,
  place,
  review,
  workspaceView,
  type Diagnostic,
  type EditorFile,
  type Selection,
} from "./context.js"
import { Controller, limits, type TrustAnswer, type Update } from "./controller.js"
import { askForm } from "./forms.js"
import { headers, start, version } from "./endpoint.js"
import { startBridge, type Bridge } from "./ide-bridge.js"
import { createNoticeTracker, notice, noticeText, shown, shownMessage } from "./notify.js"
import { configured, find, missing } from "./program.js"
import type { Check, FromView, Item, ModeView, Model, ToView, TrustView, Workspace } from "./protocol.js"
import { restoreQuestion, Review, type Side } from "./review.js"
import { RunsView, type Folder } from "./runs-view.js"
import { prompt, tooltip, trusted } from "./trust.js"

// The review that is open in this window, so that `deactivate` disposes it before VS Code closes its tabs.
let active: Review | undefined

export function activate(context: vscode.ExtensionContext) {
  const editor = new EditorState()
  const chat = new Chat(context, editor)
  active = chat.diffs
  const runs = new RunsView(executable, (ask) => chat.workFolder(ask), chat.log)
  runs.register(context)
  context.subscriptions.push(chat.onDidChangeFolder(() => runs.refresh()))
  const review = chat.diffs
  // The terminal UIs linked through the bridge review in the same tabs, so a prompt from the chat closes theirs too.
  ideBridge(context, editor, chat.log, review)
  // The editable side of a review. Saving it hands the text to the review, which answers the question through the
  // server; nothing is written to disk here. An error names the review's file, whose path the repository chose, and
  // VS Code shows that name as given, so it is written out (class 9).
  const changed = new vscode.EventEmitter<vscode.FileChangeEvent[]>()
  const reviewFiles: vscode.FileSystemProvider = {
    onDidChangeFile: changed.event,
    watch: () => new vscode.Disposable(() => {}),
    stat: (uri) => {
      const text = review.provider.readFile(uri.path)
      if (text) return { type: vscode.FileType.File, ctime: 0, mtime: 0, size: text.length }
      if (review.provider.folder(uri.path)) return { type: vscode.FileType.Directory, ctime: 0, mtime: 0, size: 0 }
      throw vscode.FileSystemError.FileNotFound(shown(uri.toString(true)))
    },
    readFile: (uri) => {
      const text = review.provider.readFile(uri.path)
      if (!text) throw vscode.FileSystemError.FileNotFound(shown(uri.toString(true)))
      return text
    },
    writeFile: (uri, content) => review.provider.writeFile(uri.path, content),
    readDirectory: () => [],
    createDirectory: (uri) => {
      throw vscode.FileSystemError.NoPermissions(shown(uri.toString(true)))
    },
    delete: (uri) => {
      throw vscode.FileSystemError.NoPermissions(shown(uri.toString(true)))
    },
    rename: (uri) => {
      throw vscode.FileSystemError.NoPermissions(shown(uri.toString(true)))
    },
  }
  context.subscriptions.push(
    { dispose: () => review.dispose() },
    changed,
    vscode.workspace.registerFileSystemProvider(REVIEW, reviewFiles, { isCaseSensitive: true }),
    vscode.workspace.registerTextDocumentContentProvider(PROPOSED, {
      provideTextDocumentContent: (uri) => review.text(uri.path) ?? "",
    }),
    // Only a tab the person closes answers; the review forgets a tab before it closes one itself.
    vscode.window.tabGroups.onDidChangeTabs((event) => event.closed.forEach((tab) => void closedByPerson(review, tab.label))),
    // Only a save by the person answers: VS Code's auto save, after a delay or on a change of focus, does not.
    vscode.workspace.onWillSaveTextDocument((event) => {
      if (event.document.uri.scheme === REVIEW)
        review.willSave(event.document.uri.path, event.reason === vscode.TextDocumentSaveReason.Manual)
    }),
    vscode.commands.registerCommand("orbit.review.accept", async (uri?: vscode.Uri) => {
      if (uri?.scheme !== REVIEW) return
      const document = vscode.workspace.textDocuments.find((item) => item.uri.toString() === uri.toString())
      // A save answers with the person's version; with nothing to save it is the text the tab holds.
      if (document?.isDirty) {
        review.willSave(uri.path, true)
        return void (await document.save())
      }
      await review.accept(uri.path)
    }),
    vscode.commands.registerCommand("orbit.review.reject", async (uri?: vscode.Uri) => {
      if (uri?.scheme === REVIEW) await review.reject(uri.path)
    }),
  )
  context.subscriptions.push(
    editor,
    vscode.window.registerWebviewViewProvider("orbit.chat", chat, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    // The Orbit activity bar icon opens the chat tab and leaves the Explorer beside it, as the side bar holds no chat.
    vscode.window.registerWebviewViewProvider("orbit.start", {
      resolveWebviewView: (view) => {
        view.webview.html = "<!doctype html><html><body></body></html>"
        const open = () => {
          if (!view.visible) return
          void chat.reveal()
          void vscode.commands.executeCommand("workbench.view.explorer")
        }
        open()
        view.onDidChangeVisibility(open)
      },
    }),
    vscode.window.registerWebviewPanelSerializer("orbit.chat", {
      deserializeWebviewPanel: async (panel) => chat.adopt(panel),
    }),
    vscode.commands.registerCommand("orbit.open", () => chat.reveal()),
    vscode.commands.registerCommand("orbit.newSession", () => chat.reset()),
    vscode.commands.registerCommand("orbit.history", () => chat.history()),
    vscode.commands.registerCommand("orbit.outputStyle", () => chat.outputStyle()),
    vscode.commands.registerCommand("orbit.askSelection", async () => {
      const selection = editor.selection()
      if (!selection) return
      const question = await vscode.window.showInputBox({ prompt: "Ask Orbit about the selection" })
      if (question) await chat.send(ask(selection, question))
    }),
    vscode.commands.registerCommand("orbit.explainSelection", async () => {
      const selection = editor.selection()
      if (selection) await chat.send(explain(selection))
    }),
    vscode.commands.registerCommand("orbit.fixDiagnostics", async () => {
      const problems = editor.problems()
      if (!problems) return void vscode.window.showInformationMessage("Orbit: no problems in this file")
      await chat.send(fix(problems.file, problems.diagnostics))
    }),
    vscode.commands.registerCommand("orbit.trust", async () => {
      await chat.reveal()
      await chat.review()
    }),
    // orb is the terminal's own program and not text typed into a shell: `cmd.exe` would look in this folder first for
    // `orb`, and the folder is the workspace. The terminal opens in the chat's folder, and only once it is trusted.
    vscode.commands.registerCommand("orbit.openTerminal", async () => {
      const program = find(executable())
      if (!program) return void vscode.window.showErrorMessage(noticeText(`Orbit: ${missing(executable())}`))
      const folder = await chat.workFolder(true)
      if ("refusal" in folder) return void vscode.window.showWarningMessage(noticeText(`Orbit: ${folder.refusal}`))
      vscode.window
        .createTerminal({
          name: "Orbit",
          shellPath: program,
          cwd: folder.directory,
          // An older orb took its working directory from PWD, which VS Code's own environment would otherwise supply.
          env: { PWD: folder.directory },
          location: vscode.TerminalLocation.Editor,
        })
        .show()
    }),
  )
}

export function deactivate() {
  active?.dispose()
}

const REVIEW = "orbit-review"
const PROPOSED = "orbit-proposed"

function uri(side: Side) {
  return vscode.Uri.from({ scheme: side.scheme, path: side.path })
}

// VS Code moves a tab to another group or window by opening it there and then closing it here, and reports that close
// like any other, in either order. A close is the person's only when no tab with that title is open once the current task
// ends.
async function closedByPerson(review: Review, label: string) {
  await new Promise((resolve) => setTimeout(resolve, 0))
  if (vscode.window.tabGroups.all.some((group) => group.tabs.some((tab) => tab.label === label))) return
  await review.closed(label)
}

// Closes the review's tabs by their titles. A review side with unsaved edits is saved first, so VS Code does not ask
// whether to save: the review keeps the side readable until the close is reported, and the save answers nothing.
async function closeTabs(titles: ReadonlyArray<string>) {
  const wanted = new Set(titles)
  const tabs = vscode.window.tabGroups.all.flatMap((group) => group.tabs).filter((tab) => wanted.has(tab.label))
  for (const tab of tabs) {
    const input = tab.input
    if (!(input instanceof vscode.TabInputTextDiff) || input.modified.scheme !== REVIEW) continue
    const document = vscode.workspace.textDocuments.find((item) => item.uri.toString() === input.modified.toString())
    if (document?.isDirty) await document.save()
  }
  if (tabs.length > 0) await vscode.window.tabGroups.close(tabs, true)
}

/**
 * Orbit's bridge to the terminal UI that runs in this window (ide-bridge.ts), kept on while the person's own setting says
 * so. It starts no program, makes no outbound connection and does not wait for the service: it listens on the loopback
 * interface, writes a private lock file and hands the terminals of this window the port, and nothing else.
 */
function ideBridge(context: vscode.ExtensionContext, editor: EditorState, log: vscode.OutputChannel, review: Review) {
  let bridge: Bridge | undefined
  let starting = false
  const folders = () =>
    (vscode.workspace.workspaceFolders ?? [])
      .filter((folder) => folder.uri.scheme === "file")
      .map((folder) => upperDrive(folder.uri.fsPath))
  const apply = async () => {
    const wanted = ideBridgeEnabled()
    if (!wanted && bridge) {
      bridge.dispose()
      bridge = undefined
    }
    if (!wanted || bridge || starting) return
    starting = true
    const started = await startBridge({
      directory: IdeLock.directory(),
      folders: folders(),
      ideName: vscode.env.appName,
      log: (line) => log.appendLine(shown(line, "lines")),
      diff: review.bridge,
      // Not persistent: a terminal of a reloaded window gets the new port and never a stale one.
      environment: (port) => {
        const variables = context.environmentVariableCollection
        variables.persistent = false
        variables.description = "Lets the Orbit terminal UI find this window's Orbit bridge."
        if (port === undefined) variables.delete("ORBIT_EDITOR_SSE_PORT")
        else variables.replace("ORBIT_EDITOR_SSE_PORT", String(port))
      },
    }).then(
      (next) => next,
      (error: unknown) => {
        log.appendLine(
          shown(`IDE bridge: could not start: ${error instanceof Error ? error.message : "error"}`, "lines"),
        )
        return undefined
      },
    )
    starting = false
    // The setting may have been turned off while the server was starting.
    if (started && !ideBridgeEnabled()) return started.dispose()
    bridge = started
    bridge?.select(editor.raw())
  }
  void apply()
  context.subscriptions.push(
    { dispose: () => bridge?.dispose() },
    editor.onDidChange(() => bridge?.select(editor.raw())),
    vscode.workspace.onDidChangeWorkspaceFolders(() => void bridge?.folders(folders())),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("orbit.ideBridge.enabled")) void apply()
    }),
    vscode.commands.registerCommand("orbit.mentionSelection", async () => {
      const current = editor.editor()
      if (!current) return void vscode.window.showInformationMessage("Orbit: open a file to mention first")
      const range = lines(current.selection.start, current.selection.end)
      const sent = bridge?.mention(
        { filePath: upperDrive(current.document.uri.fsPath), ...(range && { lineStart: range.startLine, lineEnd: range.endLine }) },
        await vscode.window.activeTerminal?.processId,
      )
      if (!sent) void vscode.window.showInformationMessage("Orbit: no Orbit terminal UI is connected to this window")
    }),
  )
}

function upperDrive(file: string) {
  return file.replace(/^[a-z]:/, (drive) => drive.toUpperCase())
}

/**
 * The file editor the user last worked in. While the chat tab is focused VS Code reports no active text editor, and a
 * chat that opens over the editor hides it, so the file, selection, problems and folder the chat offers come from
 * here. It keeps that editor while its document is open, visible or not. Only documents of the `file` scheme count:
 * not an untitled buffer, an output pane, a `git:` view or the chat's own proposal diffs.
 */
class EditorState implements vscode.Disposable {
  private last: vscode.TextEditor | undefined = counts(vscode.window.activeTextEditor)
  private readonly changed = new vscode.EventEmitter<void>()
  readonly onDidChange = this.changed.event
  private readonly subscriptions = [
    this.changed,
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      const next = counts(editor)
      if (!next) return
      this.last = next
      this.changed.fire()
    }),
    vscode.window.onDidChangeTextEditorSelection((event) => {
      if (event.textEditor !== this.last) return
      this.changed.fire()
    }),
    vscode.workspace.onDidCloseTextDocument((document) => {
      if (this.last?.document !== document) return
      this.last = undefined
      this.changed.fire()
    }),
    vscode.languages.onDidChangeDiagnostics((event) => {
      if (this.last && event.uris.some((uri) => uri.toString() === this.last?.document.uri.toString()))
        this.changed.fire()
    }),
  ]

  editor() {
    if (this.last && vscode.workspace.textDocuments.includes(this.last.document)) return this.last
    return undefined
  }

  /**
   * The folder the chat's agent runs in, once the chat has connected. In a multi-root workspace the file being edited
   * can belong to another root, and a path is only meaningful against the folder the agent works in.
   */
  root: string | undefined

  /** The file as the agent resolves it from the chat's folder. */
  private place(editor: vscode.TextEditor) {
    return place(this.root ?? directory(this), editor.document.uri.fsPath)
  }

  /** The file and selection as the bridge sends them: the editor's own 0-based positions and the path on disk. */
  raw() {
    const editor = this.editor()
    if (!editor) return undefined
    return {
      filePath: upperDrive(editor.document.uri.fsPath),
      text: editor.document.getText(editor.selection),
      start: editor.selection.start,
      end: editor.selection.end,
    }
  }

  selection(): Selection | undefined {
    const editor = this.editor()
    if (!editor) return undefined
    const range = lines(editor.selection.start, editor.selection.end)
    if (!range) return undefined
    return {
      file: this.place(editor),
      language: editor.document.languageId,
      ...range,
      text: editor.document.getText(editor.selection),
    }
  }

  /** The open file for the model: its path, and the selection when there is one. */
  file(): EditorFile | undefined {
    const editor = this.editor()
    if (!editor) return undefined
    const selection = this.selection()
    return {
      file: this.place(editor),
      path: upperDrive(editor.document.uri.fsPath),
      language: editor.document.languageId,
      selection: selection && { startLine: selection.startLine, endLine: selection.endLine, text: selection.text },
    }
  }

  problems() {
    const editor = this.editor()
    if (!editor) return undefined
    const diagnostics = vscode.languages
      .getDiagnostics(editor.document.uri)
      .filter((item) => item.severity <= vscode.DiagnosticSeverity.Warning)
      .map(
        (item): Diagnostic => ({
          line: item.range.start.line + 1,
          column: item.range.start.character + 1,
          code: code(item.code),
          severity: (["error", "warning", "information", "hint"] as const)[item.severity],
          message: item.message,
          source: item.source,
        }),
      )
    if (diagnostics.length === 0) return undefined
    return { file: this.place(editor), diagnostics }
  }

  /**
   * What the chat draws. Every string came from the repository, so each is written on one line by `plain` before the
   * webview gets it.
   */
  workspace(): Workspace {
    const editor = this.editor()
    const selection = this.selection()
    const problems = this.problems()
    return workspaceView({
      folder: path.basename(this.root ?? directory(this)),
      file: editor && this.place(editor),
      selection: selection && editor && {
        file: selection.file,
        startLine: selection.startLine,
        endLine: selection.endLine,
        startColumn: editor.selection.start.character + 1,
        endColumn: editor.selection.end.character + 1,
      },
      problems: problems && { file: problems.file, count: problems.diagnostics.length },
      includeFile: includeOpenFile(),
    })
  }

  dispose() {
    this.subscriptions.forEach((item) => item.dispose())
  }
}

function counts(editor: vscode.TextEditor | undefined) {
  return editor?.document.uri.scheme === "file" ? editor : undefined
}

// VS Code gives a diagnostic's code as a string, a number, or an object that holds the value.
function code(value: vscode.Diagnostic["code"]) {
  const inner = typeof value === "object" ? value.value : value
  return inner === undefined || inner === "" ? undefined : String(inner)
}

/**
 * The chat: owns the connection, the controller and everything the webview shows. It opens as an editor tab by
 * default (`orbit.placement`), or lives in the Orbit side bar.
 */
class Chat implements vscode.WebviewViewProvider {
  /** The diffs this chat opens in the editor; every answer from them goes through the controller to the server. */
  readonly diffs = new Review({
    reply: async (id, decision, content) => (await this.controller)?.reply(id, decision, content) ?? "gone",
    folders: async (sessionID) => (await this.controller)?.folders(sessionID) ?? { refused: "unavailable" },
    workspace: () =>
      (vscode.workspace.workspaceFolders ?? [])
        .filter((folder) => folder.uri.scheme === "file")
        .map((folder) => folder.uri.fsPath),
    // Next to the chat, so the conversation and the proposal are side by side.
    show: (tab) =>
      vscode.commands.executeCommand("vscode.diff", uri(tab.left), uri(tab.right), shown(tab.title), {
        viewColumn: vscode.ViewColumn.Beside,
        preview: false,
      }),
    changes: (view) =>
      vscode.commands.executeCommand(
        "vscode.changes",
        shown(view.title),
        view.entries.map((entry) => [uri(entry.label), uri(entry.left), uri(entry.right)]),
      ),
    close: closeTabs,
    // Opening the same two sides again in the tab's own group brings that tab forward instead of adding another.
    reveal: async (title) => {
      const group = vscode.window.tabGroups.all.find((entry) => entry.tabs.some((tab) => tab.label === title))
      const input = group?.tabs.find((tab) => tab.label === title)?.input
      if (!group || !(input instanceof vscode.TabInputTextDiff)) return
      await vscode.commands.executeCommand("vscode.diff", input.original, input.modified, shown(title), {
        viewColumn: group.viewColumn,
        preview: false,
      })
    },
    note: (text, tone) => void this.controller?.then((controller) => controller?.note(text, tone)),
    warn: (text) => void vscode.window.showWarningMessage(noticeText(text)),
    unmark: (id) => void this.controller?.then((controller) => controller?.reviewing(id, false)),
  })
  private view: vscode.WebviewView | undefined
  private panel: vscode.WebviewPanel | undefined
  private controller: Promise<Controller> | undefined
  private readonly items: Item[] = []
  private busy = false
  // Whether the controller's event stream is connected, which a webview that loads is told while it is not.
  private connection: "open" | "lost" = "open"
  // Whether the session's history failed to load, which a webview that loads is told while it has.
  private unloaded = false
  private readonly notices = createNoticeTracker()
  private models: ReadonlyArray<Model> = []
  private selected: string | undefined
  // The permission mode the controller last reported, which a webview that loads is given.
  private mode: ModeView | undefined
  private title = ""
  private plan: ToView | undefined
  private checks: ReadonlyArray<Check> = []
  // The folder is untrusted and holds something back, or undefined. The indicator beside the status item and the banner in
  // the chat show it, and the commands and the status item open the question.
  private trust: TrustView | undefined
  private uncheckedShown = false
  // The Runs view lists again whenever the folder it lists, or that folder's trust, may have changed.
  private readonly folderChanged = new vscode.EventEmitter<void>()
  readonly onDidChangeFolder = this.folderChanged.event
  // The trust answer the Runs view was last refreshed for, and the folder it last listed before the chat connected.
  private trustShown: string | undefined
  private listed: string | undefined
  // The Runs view last listed a refusal that is no trust answer (the server could not say, or orb did not start), so the
  // next trust answer, failed connection or change of orbit.executable draws it again even when the answer is the same.
  // Every listing sets it anew, so only the refusal the view shows now counts.
  private unanswered = false
  // How many trust answers and changes of orbit.executable have come. A listing counts them from its start, so one that
  // came while it waited, before it set `unanswered`, still draws the views again (class 3).
  private answers = 0
  private readonly status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100)
  private readonly untrusted = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 101)

  readonly log = vscode.window.createOutputChannel("Orbit")

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly editor: EditorState,
  ) {
    this.status.command = "orbit.open"
    this.status.name = "Orbit"
    this.untrusted.command = "orbit.trust"
    this.untrusted.name = "Orbit trust"
    this.untrusted.text = "$(workspace-untrusted) Orbit · untrusted"
    this.paint()
    this.status.show()
    context.subscriptions.push(
      this.log,
      this.status,
      this.untrusted,
      this.folderChanged,
      editor.onDidChange(() => this.post({ type: "workspace", workspace: editor.workspace() })),
      // Until the chat connects, the Runs view lists the root of the file in view, which an action would connect in, so
      // it follows the editor to another root.
      editor.onDidChange(() => {
        if (this.controller || this.listed === undefined || directory(editor) === this.listed) return
        this.listed = undefined
        this.folderChanged.fire()
      }),
      // The workspace's roots decide the folder the views list before the chat connects (the first root when no file is
      // in view), and whether another root shares its name, which decides how the views name it.
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.folderChanged.fire()),
      // The file chip's default follows the setting without waiting for the next editor change.
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("orbit.context.includeOpenFile"))
          this.post({ type: "workspace", workspace: editor.workspace() })
        // The menu before the first session offers bypass only while the person's own setting allows it.
        if (event.affectsConfiguration("orbit.allowDangerouslySkipPermissions"))
          void this.controller?.then(
            (controller) => controller.refresh(),
            () => undefined,
          )
        if (event.affectsConfiguration("orbit.executable")) this.answered()
      }),
    )
  }

  /** Sidebar placement. */
  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view
    this.attach(view.webview)
    view.onDidDispose(() => (this.view = undefined))
  }

  /** Editor placement, including a tab VS Code restores after a reload. */
  adopt(panel: vscode.WebviewPanel) {
    this.panel = panel
    panel.iconPath = {
      light: vscode.Uri.joinPath(this.context.extensionUri, "images", "orbit-light.svg"),
      dark: vscode.Uri.joinPath(this.context.extensionUri, "images", "orbit-dark.svg"),
    }
    this.retitle()
    this.attach(panel.webview)
    panel.onDidDispose(() => (this.panel = undefined))
  }

  async reveal() {
    if (placement() === "sidebar") return void (await vscode.commands.executeCommand("orbit.chat.focus"))
    if (this.panel) return this.panel.reveal()
    this.adopt(
      vscode.window.createWebviewPanel("orbit.chat", "Orbit", vscode.ViewColumn.Active, {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "dist")],
      }),
    )
  }

  async send(text: string, context?: string, shown?: string, editor?: PromptEditorContext) {
    // A new prompt closes every Orbit tab; questions still pending stay on their cards.
    this.diffs.closeAll()
    await this.reveal()
    const controller = await this.connect()
    if (controller) await controller.send(text, context, shown, editor)
  }

  async reset() {
    // New Session and a session picked from history close every Orbit tab first, unanswered, as a new prompt does: no
    // review outlives its card, and the old session's questions stay pending on the server.
    this.diffs.closeAll()
    const controller = await this.controller
    controller?.reset()
    this.items.length = 0
    this.title = ""
    this.plan = undefined
    this.retitle()
    this.post({ type: "reset" })
  }

  /** Lets the user pick how the agent communicates; saved to the global Orbit config like the TUI's /output-style. */
  async outputStyle() {
    const controller = await this.connect()
    if (!controller) return
    const picked = await vscode.window.showQuickPick(
      [
        { label: "Default", description: "Concise answers focused on the task", value: "default" },
        {
          label: "Explanatory",
          description: "Adds short design notes about the codebase and choices",
          value: "explanatory",
        },
        { label: "Learning", description: "Leaves small ORBIT:YOURS pieces for you to write", value: "learning" },
      ],
      { title: "Orbit output style" },
    )
    if (!picked) return
    const done = await controller.outputStyle(picked.value === "default" ? null : picked.value)
    if (!done)
      void vscode.window.showWarningMessage(
        "Orbit: the output style was not changed, because the server cannot say whether the folder is trusted. Run orb service restart if it is old, or try again.",
      )
  }

  async history() {
    const controller = await this.connect()
    if (!controller) return
    const sessions = await controller.sessions()
    if (sessions.length === 0) return void vscode.window.showInformationMessage("Orbit: no sessions in this folder yet")
    const picked = await vscode.window.showQuickPick(
      sessions.map((session) => ({
        label: shown(session.title ?? "") || "Untitled session",
        description: shown(ago(session.time.updated)),
        id: session.id,
      })),
      { placeHolder: "Continue a session from this folder" },
    )
    if (!picked) return
    await this.reset()
    await this.reveal()
    await controller.open(picked.id)
  }

  private attach(webview: vscode.Webview) {
    const media = vscode.Uri.joinPath(this.context.extensionUri, "dist")
    webview.options = { enableScripts: true, localResourceRoots: [media] }
    webview.html = page(webview, media)
    webview.onDidReceiveMessage((message: FromView) => void this.receive(message))
  }

  private async receive(message: FromView) {
    switch (message.type) {
      case "ready": {
        this.post({ type: "reset" })
        this.post({ type: "workspace", workspace: this.editor.workspace() })
        this.post({ type: "trust", trust: this.trust })
        if (this.mode) this.post({ type: "mode", view: this.mode })
        if (this.title) this.post({ type: "title", title: this.title })
        if (this.plan) this.post(this.plan)
        this.items.forEach((item) => this.post({ type: "item", item }))
        this.post({ type: "busy", busy: this.busy })
        if (this.connection === "lost") this.post({ type: "connection", state: "lost" })
        if (this.unloaded) this.post({ type: "history", failed: true })
        if (this.checks.length > 0) this.post({ type: "setup", checks: this.checks })
        if (this.models.length > 0) this.post({ type: "models", models: this.models, selected: this.selected })
        const controller = await this.connect()
        if (!controller || this.models.length > 0) return
        return this.loadModels(controller)
      }
      case "send": {
        // The editor is read now, as the message goes, and the person's words stay exactly as typed.
        const sent = outgoing(message, { file: this.editor.file(), problems: this.editor.problems() })
        return this.send(message.text, sent.context, sent.shown, sent.editor)
      }
      case "starter": {
        if (message.starter === "explain") return vscode.commands.executeCommand("orbit.explainSelection")
        if (message.starter === "fix") return vscode.commands.executeCommand("orbit.fixDiagnostics")
        return this.send(review())
      }
      case "stop":
        return (await this.controller)?.stop()
      case "permission":
        return (await this.controller)?.reply(message.id, message.decision)
      case "diff": {
        const controller = await this.controller
        const item = controller?.permission(message.id)
        if (item && (await this.diffs.open(item, true))) controller?.reviewing(item.id)
        return
      }
      case "changes": {
        const files = await (await this.controller)?.changes(message.messageID)
        if (!files) return
        if (files.length === 0)
          return void vscode.window.showInformationMessage("Orbit: this prompt changed no files with the file tools.")
        return this.diffs.changes(files)
      }
      case "restore":
        return (await this.controller)?.restore(message.messageID, async (dry) => {
          const question = restoreQuestion(dry, this.editor.root ?? directory(this.editor))
          const restore: vscode.MessageItem = { title: "Restore" }
          const choice = await vscode.window.showWarningMessage(
            shown(question.message),
            { modal: true, detail: shown(question.detail, "lines") },
            restore,
          )
          return choice === restore
        })
      case "model": {
        const model = this.models.find((item) => `${item.providerID}/${item.id}` === message.model)
        if (!model) return
        this.selected = message.model
        this.paint()
        await (await this.controller)?.select(model)
        return
      }
      // Nothing is drawn here: the button changes when the controller reports what the server answered (class 8).
      case "mode":
        return (await this.controller)?.setMode(message.mode)
      case "modeRetry":
        return (await this.controller)?.retryMode()
      case "trust":
        return this.review()
    }
  }

  /**
   * Asks whether to trust the folder, from the banner, the status bar or the command. A click on the banner only opens
   * the question: trusting a folder is decided in the dialog, which lists what the folder holds back.
   */
  async review() {
    const controller = await this.connect()
    if (!controller) return
    const grant = await controller.review().catch((error: unknown) => {
      void vscode.window.showErrorMessage(
        noticeText(`Orbit: could not trust the folder: ${error instanceof Error ? error.message : String(error)}`),
      )
      return undefined
    })
    if (grant) return void vscode.window.showInformationMessage(noticeText(`Orbit: ${trusted(grant)}`))
    if (!this.trust) void vscode.window.showInformationMessage("Orbit: nothing in this folder needs a decision.")
  }

  /**
   * The folder the terminal and the Runs view act in: the chat's (`EditorState.root`), and not the root of the file in
   * the editor, which in a workspace of several folders can be another one. The chat connects first, so the folder is
   * read for trust before anything acts in it (`Controller.workFolder`). A listing never connects: until the chat has,
   * it lists the root of the file in view through `orb flow ls`, whose own gate refuses a folder that is not trusted.
   */
  async workFolder(ask: boolean): Promise<Folder> {
    if (!ask && !this.controller) {
      this.listed = directory(this.editor)
      this.unanswered = false
      return { directory: this.listed }
    }
    const answers = this.answers
    const controller = await this.connect()
    const folder = controller
      ? await controller.workFolder(ask)
      : { refusal: "orb did not start, so nothing was started. Check the orbit.executable setting.", unanswered: true }
    // Only a listing draws the Runs view; an action shows its refusal as a message.
    if (ask) return folder
    this.unanswered = "unanswered" in folder
    // An answer that came while the listing waited is one its refusal did not see, so the views are drawn again for it.
    if (this.unanswered && this.answers !== answers) this.folderChanged.fire()
    return folder
  }

  // A trust answer or a change of orbit.executable came, which may end a refusal the views list.
  private answered() {
    this.answers++
    if (this.unanswered) this.folderChanged.fire()
  }

  // The question before the first message in a folder that holds something back, and every other time the person opens
  // it. Closing the dialog, with Esc or the button, is "Not now".
  private async askTrust(trust: TrustView): Promise<TrustAnswer> {
    const question = prompt(trust)
    const accept: vscode.MessageItem = { title: shown(question.accept) }
    const later: vscode.MessageItem = { title: "Not now", isCloseAffordance: true }
    const choice = await vscode.window.showWarningMessage(
      shown(question.message),
      { modal: true, detail: shown(question.detail, "lines") },
      accept,
      later,
    )
    return choice?.title === accept.title ? "trust" : "later"
  }

  private trusting(update: Extract<Update, { type: "trust" }>) {
    this.trust = update.trust
    // Every read reports again, so the view lists again only when the answer changes: a listing reads trust too.
    const shown = update.trust ? "untrusted" : update.unchecked ? "unchecked" : "trusted"
    if (shown !== this.trustShown) this.folderChanged.fire()
    this.trustShown = shown
    this.answered()
    this.paintTrust()
    this.post({ type: "trust", trust: update.trust })
    if (update.unchecked)
      this.check({
        ok: false,
        text: "Trust not checked: this Orbit service is older than workspace trust, so it applies a folder's project config without asking. Run orb service restart.",
      })
    else if (this.uncheckedShown) {
      this.check({ ok: true, text: "Trust checked" })
      // No models were asked for while the server could not say; now they are, without a reload of the chat.
      if (this.models.length === 0 && this.controller)
        void this.controller.then((controller) => controller && this.loadModels(controller))
    }
    this.uncheckedShown = update.unchecked
  }

  private async loadModels(controller: Controller) {
    this.models = await settledModels(controller)
    this.post({ type: "models", models: this.models, selected: this.selected })
    // On a server that cannot say whether the folder is trusted, no models are asked for, and the setup line
    // about trust already says why.
    if (this.uncheckedShown) return
    this.check({
      ok: this.models.length > 0,
      text:
        this.models.length > 0
          ? `${this.models.length} model${this.models.length === 1 ? "" : "s"} available`
          : "No models available: run orb doctor in a terminal",
    })
  }

  // One background service per machine, shared with the terminal UI; started on first use.
  private connect() {
    this.controller ??= (async () => {
      this.post({ type: "status", text: "Starting Orbit…" })
      this.log.appendLine(shown(`starting: ${find(executable()) ?? executable()} service start --json`, "lines"))
      const found = await version(executable()).then(
        (value) => ({ ok: true, text: `orb ${value} found` }),
        (error: unknown) => ({ ok: false, text: `orb not found: ${error instanceof Error ? error.message : error}` }),
      )
      this.check(found)
      const endpoint = await start(executable())
      this.log.appendLine(shown(`connected: ${endpoint.url}`, "lines"))
      this.check({ ok: true, text: `Background service · ${new URL(endpoint.url).host}` })
      const client = Orbit.make({ baseUrl: endpoint.url, headers: headers(endpoint) })
      this.post({ type: "status", text: "" })
      this.editor.root = directory(this.editor)
      const controller = new Controller(
        client,
        this.editor.root,
        (update) => this.apply(update),
        (trust) => this.askTrust(trust),
        limits,
        { allowBypass },
      )
      // The Runs view now lists the chat's folder, and no longer says that orb did not start.
      this.folderChanged.fire()
      return controller
    })()
    return this.controller.catch((error: unknown) => {
      this.controller = undefined
      const text = error instanceof Error ? error.message : String(error)
      this.log.appendLine(shown(`failed: ${text}`, "lines"))
      this.check({ ok: false, text: `Could not start orb: ${text}` })
      this.post({ type: "status", text: `Could not start orb: ${text}. Check the orbit.executable setting.` })
      // Until the chat connects, a listing lists the root of the file in view, not that orb did not start.
      if (this.unanswered) this.folderChanged.fire()
      return undefined
    })
  }

  // What the controller tells the window.
  private apply(update: Update) {
    if (update.type === "log") return this.log.appendLine(shown(update.text, "lines"))
    if (update.type === "trust") return this.trusting(update)
    if (update.type === "mode") {
      this.mode = update.view
      return this.post(update)
    }
    if (update.type === "busy") {
      const done = this.notices.busy(update.busy, update.read)
      if (done) this.notice(done)
      this.busy = update.busy
      this.paint()
      return this.post(update)
    }
    if (update.type === "connection") {
      if (update.state === "lost") this.log.appendLine("lost the connection to the server; reconnecting")
      this.connection = update.state
      return this.post(update)
    }
    if (update.type === "history") {
      this.unloaded = update.failed
      return this.post(update)
    }
    if (update.type === "remove") {
      const index = this.items.findIndex((item) => item.id === update.id)
      if (index !== -1) this.items.splice(index, 1)
      return this.post(update)
    }
    if (update.type === "title") {
      this.title = update.title
      this.retitle()
      return this.post(update)
    }
    if (update.type === "plan") {
      this.plan = update
      return this.post(update)
    }
    if (update.type === "form") {
      const form = update.form
      void Promise.all([this.controller, askForm(form)]).then(([controller, answer]) =>
        controller?.answer(form, answer),
      )
      return
    }
    const item = update.item
    if (item.type === "permission") {
      const asked = this.notices.permission(item)
      if (asked) this.notice(asked)
    }
    const index = this.items.findIndex((entry) => entry.id === item.id)
    if (index === -1) this.items.push(item)
    else this.items[index] = item
    this.paint()
    this.post(update)
    if (item.type !== "permission") return
    // Answered, here or anywhere else: its tabs close without answering again.
    if (item.status !== "pending") return this.diffs.settled(item.id)
    // A new Edit or Write question opens for review on its own.
    if (index === -1)
      void this.diffs.open(item, false).then(async (opened) => {
        if (opened) (await this.controller)?.reviewing(item.id)
      })
  }

  private notice(event: "permission" | "done") {
    const next = notice({
      event,
      enabled: vscode.workspace.getConfiguration("orbit").get<boolean>("notifications") ?? true,
      panelVisible: (placement() === "sidebar" ? this.view?.visible : this.panel?.visible) ?? false,
      windowFocused: vscode.window.state.focused,
    })
    if (!next) return
    const choice =
      next.level === "warning"
        ? vscode.window.showWarningMessage(noticeText(next.text), "Open")
        : vscode.window.showInformationMessage(noticeText(next.text), "Open")
    void choice.then((picked) => (picked === "Open" ? this.reveal() : undefined))
  }

  private check(next: Check) {
    // One line per subject: a later result replaces an earlier one about the same thing.
    const subject = next.text.split(/[ :·]/)[0]
    this.checks = [...this.checks.filter((item) => item.text.split(/[ :·]/)[0] !== subject), next]
    this.post({ type: "setup", checks: this.checks })
  }

  private retitle() {
    const title = this.title ? `Orbit · ${this.title}` : "Orbit · New session"
    if (this.panel) this.panel.title = shown(title)
    if (this.view) this.view.description = shown(this.title)
  }

  // The status bar mirrors the chat: what needs the user first, then whether Orbit is working.
  private paint() {
    const waiting = this.items.some((item) => item.type === "permission" && item.status === "pending")
    const model = this.models.find((item) => `${item.providerID}/${item.id}` === this.selected)
    this.status.text = waiting
      ? "$(warning) Orbit · needs review"
      : this.busy
        ? "$(loading~spin) Orbit · working"
        : `$(circle-filled) Orbit${model ? ` · ${shown(model.name)}` : ""}`
    this.status.backgroundColor = waiting ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined
    this.status.tooltip = waiting ? "Orbit is waiting for your review" : "Open Orbit"
  }

  // The indicator shows while the folder is untrusted, and the command is offered then only.
  private paintTrust() {
    void vscode.commands.executeCommand("setContext", "orbit.untrusted", this.trust !== undefined)
    if (!this.trust) return this.untrusted.hide()
    this.untrusted.tooltip = shown(tooltip(this.trust))
    this.untrusted.show()
  }

  private post(message: ToView) {
    void this.panel?.webview.postMessage(shownMessage(message))
    void this.view?.webview.postMessage(shownMessage(message))
  }
}

function page(webview: vscode.Webview, media: vscode.Uri) {
  const nonce = crypto.randomUUID().replaceAll("-", "")
  const script = webview.asWebviewUri(vscode.Uri.joinPath(media, "webview.js"))
  const style = webview.asWebviewUri(vscode.Uri.joinPath(media, "webview.css"))
  const layout = placement() === "sidebar" ? "sidebar" : "editor"
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${style}">
<title>Orbit</title>
</head>
<body class="${layout}">
<div id="app"></div>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`
}

// Right after the service starts, the model list can precede provider discovery (Ollama, Tachyon): retry briefly.
async function settledModels(controller: Controller, attempts = 15): Promise<ReadonlyArray<Model>> {
  const models = await controller.models().catch(() => [])
  if (models.length > 0 || attempts <= 1) return models
  await new Promise((resolve) => setTimeout(resolve, 1000))
  return settledModels(controller, attempts - 1)
}

function directory(editor: EditorState) {
  const current = editor.editor()
  const folder =
    (current && vscode.workspace.getWorkspaceFolder(current.document.uri)) ?? vscode.workspace.workspaceFolders?.[0]
  // VS Code reports Windows drive letters in lower case; the terminal and the rest of Orbit see `D:\…`.
  return (folder?.uri.fsPath ?? process.cwd()).replace(/^[a-z]:/, (drive) => drive.toUpperCase())
}

// The person's own setting. A workspace's value is never read: it would choose the program the extension runs.
function executable() {
  return configured(vscode.workspace.getConfiguration("orbit").inspect<string>("executable"))
}

// The person's own setting, like `executable`: a repository must not be able to open a listener the person turned off.
function ideBridgeEnabled() {
  const setting = vscode.workspace.getConfiguration("orbit").inspect<boolean>("ideBridge.enabled")
  return setting?.globalValue ?? setting?.defaultValue ?? true
}

// The person's own setting, like `executable`: a repository's .vscode/settings.json must not decide how much of the
// person's editor goes to the model.
function includeOpenFile() {
  const setting = vscode.workspace.getConfiguration("orbit").inspect<boolean>("context.includeOpenFile")
  return setting?.globalValue ?? setting?.defaultValue ?? true
}

// The person's own setting, like `executable`: a repository's settings must not let a session skip every permission
// prompt (class 8). It is the only door in VS Code that makes bypass available to a session.
function allowBypass() {
  const setting = vscode.workspace.getConfiguration("orbit").inspect<boolean>("allowDangerouslySkipPermissions")
  return setting?.globalValue ?? setting?.defaultValue ?? false
}

function placement() {
  return vscode.workspace.getConfiguration("orbit").get<"editor" | "sidebar">("placement") ?? "editor"
}

function ago(time: number) {
  const minutes = Math.round((Date.now() - time) / 60_000)
  if (minutes < 1) return "just now"
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.round(hours / 24)}d ago`
}
