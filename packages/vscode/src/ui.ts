import vscode from "vscode"
import { checkedMessage, noticeText, shown, type Notice, type Posted, type Shown } from "./notify.js"

// The only file of the extension that hands text to VS Code (class 9). Every function here that VS Code shows text from
// takes it as `Shown`, `Notice` or `Posted`, which only the escapes in `notify.ts` make, so the typecheck refuses a raw
// string at each of them. A function that takes an object (an item, options, a button) builds the object VS Code gets
// itself, from the fields it names, and never hands VS Code the caller's object, a spread of it or a generic value: a
// property the caller's object carries beyond its type would otherwise reach VS Code unread, and VS Code shows some
// (a quick pick item's `detail`, a terminal's `message`). `packages/vscode/test/shown-sinks.test.ts` fails when any
// other file of the extension calls, sets, implements or widens a VS Code member that can carry text, when a function
// here takes text some other way, and when one hands VS Code an object it did not build here.
//
// The types stop a mistake in Orbit's own code. Untrusted text arrives as data (a server's answer, a decoded protocol
// message, a file, a model's output, a stored title), and the check here, at run time, where the text is handed over,
// stops any data that reaches VS Code: each function passes every text VS Code shows through `out` (`outNotice` for a
// notification, and `checkedMessage` for a post), which hands on text the escape leaves as it is, and writes out any
// other, naming the field in one line of the log. A value whose type is not text (the page's layout, a command, a flag,
// a number) is checked there too, by `known` or `number`, which hand it on only when it is one its type allows and
// otherwise drop it, naming the field: a cast to `"editor"` would otherwise carry text into the page's HTML (review
// round 11). The check calls no method of what it was handed (coordinator decision of 12 December, after review round
// 12): a list the caller hands over (a quick pick's items) is first copied by `copied`, a structured clone, which has no
// method, getter, Proxy or class of its own, and is refused, with one line of the log and nothing shown, when it cannot
// be cloned; every list is read by `each`, by its length and indexes; and a promise the caller answers is awaited, not
// asked to `catch`. So a list with its own `map`, a Proxy or a subclass of `Array` is either cloned and written out or
// refused. Data carries no method, getter or Proxy, so that is all class 9 asks; code inside the extension that sets
// out to defeat the check is out of scope, since it could as well delete the check.

// Where the check names a field it wrote out: the output channel the extension made last.
let report: vscode.OutputChannel | undefined

function wrote(field: string) {
  report?.appendLine(shown(`wrote out text in ${field} that was handed over unescaped`))
}

// Where the check names a value it dropped, because it is not one its type allows.
function dropped(field: string) {
  report?.appendLine(shown(`dropped the value in ${field}, which is not one its type allows`))
}

// Where the check names a value it showed nothing of, because it is not plain data.
function refused(field: string) {
  report?.appendLine(shown(`refused the value in ${field}, which is not plain data`))
  return undefined
}

/** A structured clone of `value`, which has no method, getter, Proxy or class of its own; refused when there is none. */
function copied<T>(value: T, field: string) {
  try {
    return structuredClone(value)
  } catch {
    return refused(field)
  }
}

/** What `read` makes of each entry of `list`, read by its length and indexes, so no method of the list is called. */
function each<T, R>(list: ArrayLike<T>, read: (entry: T, index: number) => R) {
  return Array.from({ length: list.length }, (_, index) => read(list[index], index))
}

/** The value, when it is one of `allowed` or absent; any other value is dropped. */
function known<T>(value: T, allowed: readonly T[], field: string): T | undefined {
  if (value === undefined || allowed.some((one) => one === value)) return value
  dropped(field)
  return undefined
}

const flags = [true, false]

/** A number VS Code orders or places by (a priority, a column, a terminal's place); any other value is dropped. */
function number(value: number | undefined, field: string) {
  if (value === undefined || Number.isFinite(value)) return value
  dropped(field)
  return undefined
}

function out(text: Shown, field: string, shape?: "line" | "lines"): Shown
function out(text: Shown | undefined, field: string, shape?: "line" | "lines"): Shown | undefined
function out(text: Shown | undefined, field: string, shape: "line" | "lines" = "line") {
  if (text === undefined) return undefined
  // A value that is not a string past its type (a label object, a number) is shown as the string it reads as.
  const written = shown(`${text}`, shape)
  if (written !== text) wrote(field)
  return written
}

// A notification's text is `noticeText`'s exactly when it is `noticeText` of itself with that escape's backslashes
// taken back out; `noticeText` is not idempotent, as it puts a backslash before every bracket each time.
// Text that is not is written out as it was given.
function outNotice(text: Notice, field: string) {
  if (noticeText(`${text}`.replace(/\\([[\]()`])/g, "$1")) === text) return text
  wrote(field)
  return noticeText(`${text}`)
}

/** A notification. It draws links, so its message is `noticeText`'s; its buttons are drawn as buttons. */
export function inform(message: Notice, ...buttons: Shown[]): Thenable<string | undefined> {
  return vscode.window.showInformationMessage(
    outNotice(message, "inform(message)"),
    ...each(buttons, (button) => out(button, "inform(buttons)")),
  )
}

export function warn(message: Notice, ...buttons: Shown[]): Thenable<string | undefined> {
  return vscode.window.showWarningMessage(
    outNotice(message, "warn(message)"),
    ...each(buttons, (button) => out(button, "warn(buttons)")),
  )
}

export function fail(message: Notice, ...buttons: Shown[]): Thenable<string | undefined> {
  return vscode.window.showErrorMessage(
    outNotice(message, "fail(message)"),
    ...each(buttons, (button) => out(button, "fail(buttons)")),
  )
}

/**
 * A modal question. A dialog draws no link, so its text needs only `shown`; closing it answers undefined. VS Code gets
 * buttons made of each one's title and close affordance, and the answer is the caller's button.
 */
export async function dialog<T extends Button>(message: Shown, detail: Shown, ...buttons: T[]) {
  const made = each(buttons, (button) => ({
    title: out(button.title, "dialog(buttons)[].title"),
    isCloseAffordance: known(button.isCloseAffordance, flags, "dialog(buttons)[].isCloseAffordance"),
  }))
  const picked = await vscode.window.showWarningMessage(
    out(message, "dialog(message)"),
    { modal: true, detail: out(detail, "dialog(detail)", "lines") },
    ...made,
  )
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
 * A quick pick of items. VS Code gets items made of the fields `Choice` names, from a clone of the caller's list, and
 * what the person picks comes back, by its place, as the caller's own item, with the values beside its label.
 */
export async function pick<T extends Choice>(items: readonly T[], options: Picking) {
  const copy = copied(items, "pick(items)")
  if (!copy) return undefined
  const made = each(copy, (item) => choice(item, "pick"))
  const picked = await vscode.window.showQuickPick(made, picking(options, "pick"))
  return picked && items[made.indexOf(picked)]
}

export async function pickMany<T extends Choice>(items: readonly T[], options: Picking) {
  const copy = copied(items, "pickMany(items)")
  if (!copy) return undefined
  const made = each(copy, (item) => choice(item, "pickMany"))
  const picked = await vscode.window.showQuickPick(made, { ...picking(options, "pickMany"), canPickMany: true })
  return picked?.map((item) => items[made.indexOf(item)])
}

function choice(item: Choice, at: string) {
  return {
    label: out(item.label, `${at}(items)[].label`),
    description: out(item.description, `${at}(items)[].description`),
    detail: out(item.detail, `${at}(items)[].detail`),
    buttons:
      item.buttons &&
      each(item.buttons, (button) => ({
        iconPath: new vscode.ThemeIcon(button.icon),
        tooltip: out(button.tooltip, `${at}(items)[].buttons[].tooltip`),
      })),
  }
}

function picking(options: Picking, at: string) {
  return {
    title: out(options.title, `${at}(options).title`),
    placeHolder: out(options.placeHolder, `${at}(options).placeHolder`),
    ignoreFocusOut: known(options.ignoreFocusOut, flags, `${at}(options).ignoreFocusOut`),
  }
}

/** A quick pick of words, from a clone of the caller's list, answered with the word picked. */
export async function choose(items: readonly Shown[], options: Picking) {
  const copy = copied(items, "choose(items)")
  if (!copy) return undefined
  return vscode.window.showQuickPick(
    each(copy, (item) => out(item, "choose(items)[]")),
    picking(options, "choose"),
  )
}

export function input(options: {
  readonly title?: Shown
  readonly prompt?: Shown
  readonly placeHolder?: Shown
  readonly value?: Shown
  readonly ignoreFocusOut?: boolean
  readonly validateInput?: (text: string) => Shown | undefined
}) {
  const validate = options.validateInput
  return vscode.window.showInputBox({
    title: out(options.title, "input(options).title"),
    prompt: out(options.prompt, "input(options).prompt"),
    placeHolder: out(options.placeHolder, "input(options).placeHolder"),
    value: out(options.value, "input(options).value"),
    ignoreFocusOut: known(options.ignoreFocusOut, flags, "input(options).ignoreFocusOut"),
    validateInput: validate && ((text: string) => out(validate(text), "input(options).validateInput()")),
  })
}

/** An untitled document VS Code opens to show text, such as a form's long description. */
export function document(content: Shown, language: string) {
  return vscode.workspace.openTextDocument({ content: out(content, "document(content)", "lines"), language })
}

/**
 * A terminal named by `name`, which runs `shellPath` itself in `cwd`. A `message` is written to the terminal before it
 * starts, where an escape sequence would act, so it is `shown`'s, which writes ESC out. Nothing is typed into a terminal
 * (`sendText`), here or anywhere: a shell would run it, and `cmd.exe` looks for a program in the folder first (class 10).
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
    name: out(options.name, "terminal(options).name"),
    shellPath: options.shellPath,
    shellArgs: options.shellArgs,
    cwd: options.cwd,
    env: options.env,
    location: number(options.location, "terminal(options).location"),
    message: out(options.message, "terminal(options).message"),
  })
}

/** An output channel, which also becomes the log where the check above names a field it wrote out. */
export function outputChannel(name: Shown) {
  const channel = vscode.window.createOutputChannel(out(name, "outputChannel(name)"))
  report = channel
  return channel
}

export function line(log: vscode.OutputChannel, text: Shown) {
  log.appendLine(out(text, "line(text)", "lines"))
}

/** A status bar item on the right, named in the status bar's menu, that runs `command` when clicked. */
export function statusItem(priority: number, name: Shown, command: string) {
  const item = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    number(priority, "statusItem(priority)"),
  )
  item.name = out(name, "statusItem(name)")
  item.command = command
  return item
}

export function statusText(item: vscode.StatusBarItem, text: Shown) {
  item.text = out(text, "statusText(text)")
}

export function statusTooltip(item: vscode.StatusBarItem, tooltip: Shown) {
  item.tooltip = out(tooltip, "statusTooltip(tooltip)")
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
  return vscode.window.createWebviewPanel("orbit.chat", out(title, "panel(title)"), vscode.ViewColumn.Active, {
    enableScripts: true,
    retainContextWhenHidden: true,
    localResourceRoots: [media],
  })
}

export function panelTitle(panel: vscode.WebviewPanel, title: Shown) {
  panel.title = out(title, "panelTitle(title)")
}

export function viewDescription(view: vscode.WebviewView, description: Shown) {
  view.description = out(description, "viewDescription(description)")
}

const layouts = ["sidebar", "editor"] as const

/**
 * The chat's page, made of the extension's own files; every text it shows arrives by a post. Its layout is a class of
 * the page's body, so only one of `layouts` is written there: the side bar's when the value given is not one.
 */
export function attach(webview: vscode.Webview, media: vscode.Uri, layout: (typeof layouts)[number]) {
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
<body class="${known(layout, layouts, "attach(layout)") ?? "sidebar"}">
<div id="app"></div>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`
}

/** An empty page, for the side bar's view that only opens the chat tab. */
export function blank(webview: vscode.Webview) {
  webview.html = "<!doctype html><html><body></body></html>"
}

/**
 * A message for the chat webview, as `checkedMessage` copies what the `Posted`'s `sent()` answers: a message
 * `shownMessage` wrote goes as it is, a string anything changed or forged past the types is written out and named in
 * the log, and a message that is not plain data is not sent.
 */
export function post(webview: vscode.Webview | undefined, message: Posted) {
  const checked = checkedMessage(message.sent(), (field) => wrote(`post(message)${field}`))
  if (!checked) return refused("post(message)")
  return webview?.postMessage(checked)
}

/** A diff in an editor tab named `title`. Opening the same two sides again brings that tab forward. */
export function diff(left: vscode.Uri, right: vscode.Uri, title: Shown, column: vscode.ViewColumn) {
  return vscode.commands.executeCommand("vscode.diff", left, right, out(title, "diff(title)"), {
    viewColumn: number(column, "diff(column)"),
    preview: false,
  })
}

/** The changes view named `title`, with a file, its left and its right side per entry. */
export function changes(title: Shown, entries: ReadonlyArray<[vscode.Uri, vscode.Uri, vscode.Uri]>) {
  return vscode.commands.executeCommand("vscode.changes", out(title, "changes(title)"), entries)
}

const commands = [
  "workbench.view.explorer",
  "orbit.chat.focus",
  "orbit.explainSelection",
  "orbit.fixDiagnostics",
] as const

/** A command that takes no text, one of `commands`; any other value runs nothing. */
export async function run(command: (typeof commands)[number]) {
  const named = known(command, commands, "run(command)")
  if (named) await vscode.commands.executeCommand(named)
}

/** A context key `when` clauses read, set only when the key and the value are both ones their types allow. */
export async function setContext(key: "orbit.untrusted", value: boolean) {
  const named = known(key, ["orbit.untrusted"] as const, "setContext(key)")
  const set = known(value, flags, "setContext(value)")
  if (named && set !== undefined) await vscode.commands.executeCommand("setContext", named, set)
}

/** What VS Code says, beside the terminal's environment, that the extension changed in it. */
export function environment(collection: vscode.EnvironmentVariableCollection, description: Shown) {
  collection.description = out(description, "environment(description)")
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
      if (known(source.folder(uri.path), flags, "reviewFiles(source).folder()"))
        return { type: vscode.FileType.Directory, ctime: 0, mtime: 0, size: 0 }
      throw vscode.FileSystemError.FileNotFound(named(uri))
    },
    readFile: (uri) => {
      const text = source.readFile(uri.path)
      if (!text) throw vscode.FileSystemError.FileNotFound(named(uri))
      return text
    },
    // The source's answer is awaited by a promise of ui.ts's own, so a `catch` of the answer's own is never asked.
    writeFile: (uri, content) =>
      Promise.resolve()
        .then(() => source.writeFile(uri.path, content))
        .catch((error: Error) => {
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
        out(item.label, "trees(source).item().label"),
        known(item.expandable, flags, "trees(source).item().expandable")
          ? vscode.TreeItemCollapsibleState.Collapsed
          : vscode.TreeItemCollapsibleState.None,
      )
      tree.id = item.id
      tree.description = out(item.description, "trees(source).item().description")
      tree.tooltip = out(item.tooltip, "trees(source).item().tooltip", "lines")
      tree.contextValue = item.context
      if (item.icon) tree.iconPath = new vscode.ThemeIcon(item.icon)
      return tree
    },
    getChildren: (entry) => source.children(entry),
  }
  const views = each(ids, (id) => vscode.window.createTreeView(id, { treeDataProvider: provider }))
  context.subscriptions.push(...views)
  return views
}

/** What a tree view says beside its title, and the message it shows instead of entries. */
export function treeText<T>(view: vscode.TreeView<T>, description: Shown | undefined, message: Shown | undefined) {
  view.description = out(description, "treeText(description)")
  view.message = out(message, "treeText(message)")
}
