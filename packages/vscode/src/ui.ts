import vscode from "vscode"
import { shown, type Notice, type Posted, type Shown } from "./notify.js"

// The only file of the extension that hands text to VS Code (class 9). Every function here that VS Code shows text from
// takes it as `Shown`, `Notice` or `Posted`, which only the escapes in `notify.ts` make, so the typecheck refuses a raw
// string at each of them. A function that takes an object (an item, options, a button) builds the object VS Code gets
// itself, from the fields it names, and never hands VS Code the caller's object, a spread of it or a generic value: a
// property the caller's object carries beyond its type would otherwise reach VS Code unread, and VS Code shows some
// (a quick pick item's `detail`, a terminal's `message`). `packages/vscode/test/shown-sinks.test.ts` fails when any
// other file of the extension calls, sets, implements or widens a VS Code member that can carry text, when a function
// here takes text some other way, and when one hands VS Code an object it did not build here.

/** A notification. It draws links, so its message is `noticeText`'s; its buttons are drawn as buttons. */
export function inform(message: Notice, ...buttons: Shown[]): Thenable<string | undefined> {
  return vscode.window.showInformationMessage(message, ...buttons)
}

export function warn(message: Notice, ...buttons: Shown[]): Thenable<string | undefined> {
  return vscode.window.showWarningMessage(message, ...buttons)
}

export function fail(message: Notice, ...buttons: Shown[]): Thenable<string | undefined> {
  return vscode.window.showErrorMessage(message, ...buttons)
}

/**
 * A modal question. A dialog draws no link, so its text needs only `shown`; closing it answers undefined. VS Code gets
 * buttons made of each one's title and close affordance, and the answer is the caller's button.
 */
export async function dialog<T extends Button>(message: Shown, detail: Shown, ...buttons: T[]) {
  const made = buttons.map((button) => ({ title: button.title, isCloseAffordance: button.isCloseAffordance }))
  const picked = await vscode.window.showWarningMessage(message, { modal: true, detail }, ...made)
  return picked && buttons[made.indexOf(picked)]
}

type Button = { readonly title: Shown; readonly isCloseAffordance?: boolean }

/** What a quick pick shows of an item: its label, the text beside and under it, and buttons named by an icon. */
type Choice = {
  readonly label: Shown
  readonly description?: Shown
  readonly detail?: Shown
  readonly buttons?: ReadonlyArray<{ readonly icon: string; readonly tooltip: Shown }>
}
type Picking = { readonly title?: Shown; readonly placeHolder?: Shown; readonly ignoreFocusOut?: boolean }

/**
 * A quick pick of items. VS Code gets items made of the fields `Choice` names, and what the person picks comes back as
 * the caller's own item, with the values beside its label.
 */
export async function pick<T extends Choice>(items: readonly T[], options: Picking) {
  const made = items.map(choice)
  const picked = await vscode.window.showQuickPick(made, {
    title: options.title,
    placeHolder: options.placeHolder,
    ignoreFocusOut: options.ignoreFocusOut,
  })
  return picked && items[made.indexOf(picked)]
}

export async function pickMany<T extends Choice>(items: readonly T[], options: Picking) {
  const made = items.map(choice)
  const picked = await vscode.window.showQuickPick(made, {
    title: options.title,
    placeHolder: options.placeHolder,
    ignoreFocusOut: options.ignoreFocusOut,
    canPickMany: true,
  })
  return picked?.map((item) => items[made.indexOf(item)])
}

function choice(item: Choice) {
  return {
    label: item.label,
    description: item.description,
    detail: item.detail,
    buttons: item.buttons?.map((button) => ({ iconPath: new vscode.ThemeIcon(button.icon), tooltip: button.tooltip })),
  }
}

/** A quick pick of words, answered with the word picked. */
export function choose(items: readonly Shown[], options: Picking): Thenable<string | undefined> {
  return vscode.window.showQuickPick(items, {
    title: options.title,
    placeHolder: options.placeHolder,
    ignoreFocusOut: options.ignoreFocusOut,
  })
}

export function input(options: {
  readonly title?: Shown
  readonly prompt?: Shown
  readonly placeHolder?: Shown
  readonly value?: Shown
  readonly ignoreFocusOut?: boolean
  readonly validateInput?: (text: string) => Shown | undefined
}) {
  return vscode.window.showInputBox({
    title: options.title,
    prompt: options.prompt,
    placeHolder: options.placeHolder,
    value: options.value,
    ignoreFocusOut: options.ignoreFocusOut,
    validateInput: options.validateInput,
  })
}

/** An untitled document VS Code opens to show text, such as a form's long description. */
export function document(content: Shown, language: string) {
  return vscode.workspace.openTextDocument({ content, language })
}

/**
 * A terminal named by `name`, which runs `shellPath` itself in `cwd`. A `message` is written to the terminal before it
 * starts, where an escape sequence would act, so it is `shown`'s, which writes ESC out.
 */
export function terminal(options: {
  readonly name: Shown
  readonly shellPath: string
  readonly shellArgs?: string[]
  readonly cwd: string
  readonly env: Record<string, string>
  readonly location?: vscode.TerminalLocation
  readonly message?: Shown
}) {
  return vscode.window.createTerminal({
    name: options.name,
    shellPath: options.shellPath,
    shellArgs: options.shellArgs,
    cwd: options.cwd,
    env: options.env,
    location: options.location,
    message: options.message,
  })
}

/**
 * Text typed into a terminal, as if the person typed it and pressed Enter. The shell and the terminal's screen read it,
 * where an escape sequence would act, so it is `shown`'s, which writes ESC out and puts it on one line.
 */
export function send(terminal: vscode.Terminal, text: Shown) {
  terminal.sendText(text)
}

export function outputChannel(name: Shown) {
  return vscode.window.createOutputChannel(name)
}

export function line(log: vscode.OutputChannel, text: Shown) {
  log.appendLine(text)
}

/** A status bar item on the right, named in the status bar's menu, that runs `command` when clicked. */
export function statusItem(priority: number, name: Shown, command: string) {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, priority)
  item.name = name
  item.command = command
  return item
}

export function statusText(item: vscode.StatusBarItem, text: Shown) {
  item.text = text
}

export function statusTooltip(item: vscode.StatusBarItem, tooltip: Shown) {
  item.tooltip = tooltip
}

/** Disposes what VS Code shows with the extension. */
export function keep(
  context: vscode.ExtensionContext,
  ...items: Array<vscode.StatusBarItem | vscode.OutputChannel | vscode.TreeView<unknown>>
) {
  context.subscriptions.push(...items)
}

/** The chat's editor tab. */
export function panel(title: Shown, media: vscode.Uri) {
  return vscode.window.createWebviewPanel("orbit.chat", title, vscode.ViewColumn.Active, {
    enableScripts: true,
    retainContextWhenHidden: true,
    localResourceRoots: [media],
  })
}

export function panelTitle(panel: vscode.WebviewPanel, title: Shown) {
  panel.title = title
}

export function viewDescription(view: vscode.WebviewView, description: Shown) {
  view.description = description
}

/** The chat's page, made of the extension's own files; every text it shows arrives by a post. */
export function attach(webview: vscode.Webview, media: vscode.Uri, layout: "sidebar" | "editor") {
  webview.options = { enableScripts: true, localResourceRoots: [media] }
  const nonce = crypto.randomUUID().replaceAll("-", "")
  const script = webview.asWebviewUri(vscode.Uri.joinPath(media, "webview.js"))
  const style = webview.asWebviewUri(vscode.Uri.joinPath(media, "webview.css"))
  webview.html = `<!doctype html>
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

/** An empty page, for the side bar's view that only opens the chat tab. */
export function blank(webview: vscode.Webview) {
  webview.html = "<!doctype html><html><body></body></html>"
}

/** A message for the chat webview: the one `Posted` holds, which `shownMessage` wrote out and nothing else can change. */
export function post(webview: vscode.Webview | undefined, message: Posted) {
  return webview?.postMessage(message.sent())
}

/** A diff in an editor tab named `title`. Opening the same two sides again brings that tab forward. */
export function diff(left: vscode.Uri, right: vscode.Uri, title: Shown, column: vscode.ViewColumn) {
  return vscode.commands.executeCommand("vscode.diff", left, right, title, { viewColumn: column, preview: false })
}

/** The changes view named `title`, with a file, its left and its right side per entry. */
export function changes(title: Shown, entries: ReadonlyArray<[vscode.Uri, vscode.Uri, vscode.Uri]>) {
  return vscode.commands.executeCommand("vscode.changes", title, entries)
}

/** A command that takes no text. */
export function run(
  command: "workbench.view.explorer" | "orbit.chat.focus" | "orbit.explainSelection" | "orbit.fixDiagnostics",
) {
  return vscode.commands.executeCommand(command)
}

export function setContext(key: "orbit.untrusted", value: boolean) {
  return vscode.commands.executeCommand("setContext", key, value)
}

/** What VS Code says, beside the terminal's environment, that the extension changed in it. */
export function environment(collection: vscode.EnvironmentVariableCollection, description: Shown) {
  collection.description = description
}

/**
 * The editable side of a review (`orbit-review:`). An error names the review's file, whose path the repository chose,
 * and VS Code shows that name as given, so it is written out; so is the reason a save was refused, which VS Code shows
 * when the save fails.
 */
export function reviewFiles(
  scheme: string,
  source: {
    readFile(file: string): Uint8Array | undefined
    folder(file: string): boolean
    writeFile(file: string, content: Uint8Array): Promise<void>
  },
) {
  const changed = new vscode.EventEmitter<vscode.FileChangeEvent[]>()
  const named = (uri: vscode.Uri) => shown(uri.toString(true))
  const provider: vscode.FileSystemProvider = {
    onDidChangeFile: changed.event,
    watch: () => new vscode.Disposable(() => {}),
    stat: (uri) => {
      const text = source.readFile(uri.path)
      if (text) return { type: vscode.FileType.File, ctime: 0, mtime: 0, size: text.length }
      if (source.folder(uri.path)) return { type: vscode.FileType.Directory, ctime: 0, mtime: 0, size: 0 }
      throw vscode.FileSystemError.FileNotFound(named(uri))
    },
    readFile: (uri) => {
      const text = source.readFile(uri.path)
      if (!text) throw vscode.FileSystemError.FileNotFound(named(uri))
      return text
    },
    writeFile: (uri, content) =>
      source.writeFile(uri.path, content).catch((error: Error) => {
        throw new Error(shown(error.message))
      }),
    readDirectory: () => [],
    createDirectory: (uri) => {
      throw vscode.FileSystemError.NoPermissions(named(uri))
    },
    delete: (uri) => {
      throw vscode.FileSystemError.NoPermissions(named(uri))
    },
    rename: (uri) => {
      throw vscode.FileSystemError.NoPermissions(named(uri))
    },
  }
  return [changed, vscode.workspace.registerFileSystemProvider(scheme, provider, { isCaseSensitive: true })]
}

/** What a tree view draws for an entry. The ID, context value and icon name are looked up, not shown. */
export type TreeEntry = {
  readonly label: Shown
  readonly expandable: boolean
  readonly id?: string
  readonly description?: Shown
  readonly tooltip?: Shown
  readonly context?: string
  readonly icon?: string
}

/** The entries of a tree, which VS Code asks for as the person expands them. */
export type TreeSource<T> = {
  readonly onDidChange: vscode.Event<T | undefined>
  item(entry: T): TreeEntry
  children(entry?: T): Promise<T[]>
}

/** One tree view per ID, all drawing the same entries. */
export function trees<T>(context: vscode.ExtensionContext, ids: readonly string[], source: TreeSource<T>) {
  const provider: vscode.TreeDataProvider<T> = {
    onDidChangeTreeData: source.onDidChange,
    getTreeItem: (entry) => {
      const item = source.item(entry)
      const tree = new vscode.TreeItem(
        item.label,
        item.expandable ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
      )
      tree.id = item.id
      tree.description = item.description
      tree.tooltip = item.tooltip
      tree.contextValue = item.context
      if (item.icon) tree.iconPath = new vscode.ThemeIcon(item.icon)
      return tree
    },
    getChildren: (entry) => source.children(entry),
  }
  const views = ids.map((id) => vscode.window.createTreeView(id, { treeDataProvider: provider }))
  context.subscriptions.push(...views)
  return views
}

/** What a tree view says beside its title, and the message it shows instead of entries. */
export function treeText<T>(view: vscode.TreeView<T>, description: Shown | undefined, message: Shown | undefined) {
  view.description = description
  view.message = message
}
