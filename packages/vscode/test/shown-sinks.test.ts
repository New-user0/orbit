import { expect, mock, test } from "bun:test"
import path from "node:path"
import ts from "typescript"
import { noticeText, Posted, shown, shownMessage } from "../src/notify"
import type { ToView } from "../src/protocol"

// Class 9, by construction (clients-ux-21 part 5, coordinator decision of 12 December after review round 6). Every
// string the extension hands VS Code goes through one escape, `shown` (src/notify.ts), and `noticeText` and
// `shownMessage` built on it, which alone make the branded types `Shown` and `Notice` and an instance of the class
// `Posted` (review round 9: a class whose constructor is private and whose message is a `#` field, so a spread of one
// is a plain object, not a `Posted`, and the guard reads that field as its brand). One file, `src/ui.ts`,
// hands text to VS Code, and each of its functions takes only those types where VS Code shows the text, so the
// typecheck refuses a raw string there (the typecheck rows below). The guard here makes sure nothing goes around it. It
// reads the extension host's files with TypeScript's own type checker, by symbol and by type, never by a name, and in
// every file but `src/ui.ts` it fails on:
//   call       a call or `new` VS Code declares that is given a value where its parameter can carry text
//   reference  a VS Code function or method with such a parameter that is not called where it is named
//   write      a write (`=`, `+=`, `??=`, `++`, a destructuring target) of a VS Code property that can carry text, and a
//              VS Code object read or written through a key the checker cannot name
//   provider   a member of an object or class VS Code calls (a provider) whose answer can carry text
//   widen      a VS Code object that shows text, or a value that holds a brand, handed where its type is lost: to a
//              parameter its own signature types generically or without it, through an assertion, or into a slot typed
//              without it (`Reflect.set`, `Object.defineProperty`, `Object.assign`, a generic setter, `as any`)
//   brand      a type that names a brand outside notify.ts and ui.ts (`as Shown`, `ReturnType<typeof shown>`)
//   any        an `any` or `never` value where a brand, or a value closed to what is not text, is expected
//   forge      a call outside notify.ts and ui.ts that answers a brand none of its values carried in
//   detached   a function of ui.ts that is not called where it is named
//   directive  a comment that turns the typecheck off
//   untyped    a call of a value typed `any`, which no type says is not VS Code's
//   sent       a `Posted`'s `sent` named at all, read, changed through or replaced (review round 10)
//   narrow     an assertion that makes a value its type does not hold one closed to what is not text (a string
//              literal, a flag, a number, an enum), such as `text as "editor"` (review round 11)
// Only the text VS Code does not show is left out, in `hidden`, each with its reason. The webview's own code
// (src/webview) runs in the page and draws only what the posts give it, through `textContent`.
//
// Types stop a mistake, not code that casts, patches a prototype or changes an object after it was made (coordinator
// decision of 12 December, after review round 10). So the guarantee is the run-time check at the sink: each function of
// ui.ts hands VS Code a string only once the escape leaves it as it is, writing out any other and naming its field in
// the log, and `post` does the same for every string of a message, whatever the `Posted` answered. The run-time rows
// at the end of this file pin it, with the shapes of review round 10 run as they compile.
//
// In `src/ui.ts` itself (coordinator addendum of 12 December, after review round 8) the `whole` rule fails on a value
// whose type is not one ui.ts built (a caller's object, a generic value, `any`) that is handed to a function ui.ts does
// not declare (VS Code's above all), spread, asserted to a type ui.ts would build, or assigned or answered where its
// type becomes one. Such an object carries every property it has beyond its type, and VS Code reads the ones it shows
// (a quick pick item's `detail`, a terminal's `message`). So each function of ui.ts builds what VS Code gets, field by
// field, and a run-time row checks every value a stand-in VS Code is handed.

const root = path.join(import.meta.dir, "..").replaceAll("\\", "/")
const ui = `${root}/src/ui.ts`
const notify = `${root}/src/notify.ts`

// Text VS Code takes but does not show: names and IDs it looks up, the program and folder a terminal runs, the
// environment it gets, a path it joins, and the setting and section names it reads. Keyed by the member VS Code
// declares, and for a call by the parameter, or by a whole type.
const hidden = new Set([
  // IDs, schemes, MIME types and patterns VS Code looks up or matches.
  "window.createTreeView(viewId)",
  "window.createWebviewPanel(viewType)",
  "window.registerWebviewPanelSerializer(viewType)",
  "window.registerWebviewViewProvider(viewId)",
  "workspace.registerFileSystemProvider(scheme)",
  "workspace.registerTextDocumentContentProvider(scheme)",
  "workspace.createFileSystemWatcher(globPattern)",
  "TreeDragAndDropController.dropMimeTypes",
  "TreeDragAndDropController.dragMimeTypes",
  "WebviewOptions.enableCommandUris",
  "commands.registerCommand(command)",
  "workspace.getConfiguration(section)",
  "WorkspaceConfiguration.get(section)",
  "WorkspaceConfiguration.inspect(section)",
  "ConfigurationChangeEvent.affectsConfiguration(section)",
  "TreeItem.id",
  "TreeItem.contextValue",
  // A command a status bar item runs, by its ID or with its arguments: it runs and is not shown.
  "StatusBarItem.command",
  // What a terminal runs, where, and with what environment; its `name` and `message` are shown.
  "TerminalOptions.shellPath",
  "TerminalOptions.shellArgs",
  "TerminalOptions.cwd",
  "TerminalOptions.env",
  "EnvironmentVariableCollection.replace(variable)",
  "EnvironmentVariableCollection.replace(value)",
  "EnvironmentVariableCollection.delete(variable)",
  // A document's language, which picks its colouring.
  "openTextDocument.language",
  // Icons: a file of the extension's own, or a theme icon's ID.
  "TreeItem.iconPath",
  "WebviewPanel.iconPath",
  // What a disposable answers when it is disposed, which VS Code ignores.
  "ExtensionContext.dispose",
  "Disposable.dispose",
  // A document's own text, which a content provider answers and VS Code's editor draws with its control and bidi
  // characters made visible (the review's proposed side).
  "TextDocumentContentProvider.provideTextDocumentContent",
  // Types whose text VS Code uses to find or name a thing, not to show it: a resource's URI, and the documents, tabs,
  // icons and colours it made and Orbit hands back. Each of their members that takes text is in `exempt` below, with its
  // reason, and a row fails when VS Code declares another. A terminal is not one of them (review round 9): what
  // `sendText` types into it reaches the shell and the screen, so the guard finds it in every file, and ui.ts does not
  // call it either, since the extension types no command into a shell (class 10, manifest.test.ts).
  "Uri",
  "TextDocument",
  "Tab",
  "ThemeIcon",
  "ThemeColor",
])

// Every member of a type `hidden` leaves out whole that takes text, as VS Code declares it, and why VS Code does not
// show that text as given.
const exempt: Record<string, string> = {
  // A resource by its path or URI, which VS Code looks up: writing the text out would name another resource, and where
  // VS Code names the resource it names it as its own explorer does.
  "Uri.parse(value)": "a resource VS Code looks up",
  "Uri.file(path)": "a resource VS Code looks up",
  "Uri.joinPath(pathSegments)": "a resource VS Code looks up",
  "Uri.from(components)": "a resource VS Code looks up",
  "Uri.with(change)": "a resource VS Code looks up",
  // An icon or a colour by its ID in VS Code's theme, which draws nothing for an ID it does not know.
  "ThemeIcon.constructor(id)": "an icon VS Code looks up",
  "ThemeColor.constructor(id)": "a colour VS Code looks up",
}

// What a function of ui.ts takes that VS Code does not show: the same kinds as `hidden`, by the path to the value.
const uiHidden = new Set([
  "document(language)",
  "terminal(options).shellPath",
  "terminal(options).shellArgs[]",
  "terminal(options).cwd",
  "terminal(options).env",
  "statusItem(command)",
  // A quick pick button's icon, by a theme icon's ID.
  "pick(items)[].buttons[].icon",
  "pickMany(items)[].buttons[].icon",
  "reviewFiles(scheme)",
  "trees(ids)[]",
  "trees(source).item().id",
  "trees(source).item().context",
  "trees(source).item().icon",
])

// Each row is a file of its own beside the extension's, read with the same types.
const prelude = `import vscode from "vscode"
import { noticeText, shown, shownMessage } from "../src/notify.js"
import { changes, choose, diff, dialog, document, environment, fail, inform, input, keep, line, outputChannel, panel, panelTitle, pick, pickMany, post, run, setContext, statusItem, statusText, statusTooltip, terminal, trees, treeText, viewDescription, warn } from "../src/ui.js"
declare const text: string, a: string, id: string, program: string
declare const status: vscode.StatusBarItem
declare const item: vscode.TreeItem
declare const view: vscode.TreeView<unknown>
declare const panelled: vscode.WebviewPanel
declare const sidebar: vscode.WebviewView
declare const log: vscode.OutputChannel
declare const typing: vscode.Terminal
declare const uri: vscode.Uri
declare const context: vscode.ExtensionContext
declare const collection: vscode.EnvironmentVariableCollection
declare const watcher: vscode.FileSystemWatcher
declare const items: Array<{ label: string; id: string }>
`

// The guard's rows: what it finds in each file, by rule and name. A row with nothing found is a control.
const rows: ReadonlyArray<{ name: string; source: string; found: ReadonlyArray<string> }> = [
  // call
  { name: "a raw warning", source: "vscode.window.showWarningMessage(text)", found: ["call:showWarningMessage"] },
  {
    name: "a warning written out, but not through ui.ts",
    source: "vscode.window.showWarningMessage(noticeText(text))",
    found: ["call:showWarningMessage"],
  },
  {
    name: "a modal dialog",
    source: "vscode.window.showWarningMessage(shown(text), { modal: true, detail: text })",
    found: ["call:showWarningMessage"],
  },
  {
    name: "a quick pick",
    source: "vscode.window.showQuickPick(items.map((i) => ({ label: i.label })))",
    found: ["call:showQuickPick"],
  },
  { name: "an input box", source: "vscode.window.showInputBox({ prompt: shown(text) })", found: ["call:showInputBox"] },
  // No file types into a terminal, written out or not: ui.ts has no wrapper for it either (class 10, manifest.test.ts).
  { name: "text typed into a terminal", source: "typing.sendText(shown(text))", found: ["call:sendText"] },
  {
    name: "a terminal",
    source: "vscode.window.createTerminal({ name: shown(text), shellPath: program })",
    found: ["call:createTerminal"],
  },
  {
    name: "a document",
    source: 'vscode.workspace.openTextDocument({ content: text, language: "markdown" })',
    found: ["call:openTextDocument"],
  },
  { name: "a tree item", source: "new vscode.TreeItem(shown(text))", found: ["call:TreeItem"] },
  { name: "Markdown", source: "new vscode.MarkdownString(noticeText(text))", found: ["call:MarkdownString"] },
  {
    name: "a file system error",
    source: "throw vscode.FileSystemError.FileNotFound(shown(text))",
    found: ["call:FileNotFound"],
  },
  { name: "a log line", source: 'log.appendLine(shown(text, "lines"))', found: ["call:appendLine"] },
  { name: "an output channel", source: "vscode.window.createOutputChannel(text)", found: ["call:createOutputChannel"] },
  {
    name: "a post",
    source: 'panelled.webview.postMessage(shownMessage({ type: "reset" }))',
    found: ["call:postMessage"],
  },
  {
    name: "a diff's title",
    source: 'vscode.commands.executeCommand("vscode.diff", uri, uri, shown(text))',
    found: ["call:executeCommand"],
  },
  {
    name: "a command, which may show what it is given",
    source: 'vscode.commands.executeCommand("orbit.chat.focus")',
    found: ["call:executeCommand"],
  },
  {
    name: "a panel's title",
    source: 'vscode.window.createWebviewPanel("orbit.chat", text, 1)',
    found: ["call:createWebviewPanel"],
  },
  {
    name: "a tree view, whose provider answers tree items",
    source:
      'vscode.window.createTreeView("orbit.runs", { treeDataProvider: { getTreeItem: () => item, getChildren: () => [] } })',
    found: ["call:createTreeView"],
  },
  {
    name: "progress",
    source: "vscode.window.withProgress({ location: 15, title: text }, async () => {})",
    found: ["call:withProgress"],
  },
  {
    name: "a status bar item made with no text (control)",
    source: "const made = vscode.window.createStatusBarItem(2, 100)\nstatusText(made, shown(text))",
    found: [],
  },
  { name: "a setting read by its name (control)", source: 'vscode.workspace.getConfiguration("orbit")', found: [] },
  {
    name: "a command's callback, whose answer goes back to its caller (control)",
    source: 'vscode.commands.registerCommand("orbit.x", () => text)',
    found: [],
  },
  // reference
  {
    name: "a method taken off its call",
    source: "const show = a ? vscode.window.showWarningMessage : vscode.window.showInformationMessage",
    found: ["reference:showWarningMessage", "reference:showInformationMessage"],
  },
  {
    name: "a method taken off its name",
    source: "const { showWarningMessage } = vscode.window",
    found: ["reference:showWarningMessage"],
  },
  {
    name: "a method named by a string",
    source: 'const show = vscode.window["showErrorMessage"]',
    found: ["reference:showErrorMessage"],
  },
  { name: "an object's method taken off", source: "const append = log.appendLine", found: ["reference:appendLine"] },
  // write
  { name: "a raw Runs view message", source: "view.message = text", found: ["write:message"] },
  {
    name: "a Runs view message written out, but not through ui.ts",
    source: "view.message = shown(text)",
    found: ["write:message"],
  },
  { name: "a title set by its name", source: 'view["title"] = shown(text)', found: ["write:title"] },
  {
    name: "a key held in a constant",
    source: 'const key = "description" as const\nview[key] = text',
    found: ["write:description"],
  },
  {
    name: "a key that can be either of two",
    source: 'declare const key: "title" | "description"\nview[key] = text',
    found: ["write:title", "write:description"],
  },
  { name: "a view badge", source: "view.badge = { tooltip: text, value: 1 }", found: ["write:badge"] },
  { name: "the status bar's text", source: "status.text = shown(text)", found: ["write:text"] },
  { name: "the webview's page", source: "panelled.webview.html = text", found: ["write:html"] },
  { name: "a panel's title", source: "panelled.title = shown(text)", found: ["write:title"] },
  { name: "a tree item's ID (control)", source: "item.id = id", found: [] },
  { name: "a status bar item's command (control)", source: "status.command = id", found: [] },
  { name: "a message read (control)", source: "const said = view.message", found: [] },
  // provider
  {
    name: "a provider's arrow that answers a tree item",
    source:
      "export const provider: vscode.TreeDataProvider<string> = { getTreeItem: (label) => ({ label }), getChildren: () => [] }",
    found: ["provider:getTreeItem"],
  },
  {
    name: "a content provider, whose document VS Code's editor draws (control)",
    source: "export const proposed: vscode.TextDocumentContentProvider = { provideTextDocumentContent: () => text }",
    found: [],
  },
  {
    name: "a subscription's dispose (control)",
    source: "context.subscriptions.push({ dispose: () => text })",
    found: [],
  },
  // widen
  {
    name: "a namespace taken whole",
    source: 'Reflect.get(vscode.window, "showWarningMessage")',
    found: ["widen:vscode.window"],
  },
  {
    name: "a status bar item kept as a disposable",
    source: "context.subscriptions.push(status)",
    found: ["widen:status"],
  },
  { name: "a disposable that shows nothing (control)", source: "context.subscriptions.push(watcher)", found: [] },
  {
    name: "a view handed to a function typed with it (control)",
    source: "function hold(held: vscode.TreeView<unknown>) { return held }\nhold(view)",
    found: [],
  },
  { name: "a view as any", source: "Object(view as any).message = text", found: ["widen:view"] },
  {
    name: "a view as another type",
    source: "const loose = view as unknown as { message: string }",
    found: ["widen:view"],
  },
  { name: "a view written where an object is", source: "const loose: object = view", found: ["widen:view"] },
  {
    name: "options written out, then widened and changed",
    source: "const options = { title: shown(a) }\n;(options as { title: string }).title = text\ninput(options)",
    found: ["widen:options"],
  },
  {
    name: "a list written out, then widened and changed",
    source: "const labels = [shown(a)]\nconst loose: string[] = labels\nloose.push(text)\nchoose(labels, {})",
    found: ["widen:labels"],
  },
  {
    name: "options written out, then merged with raw text",
    source: "input(Object.assign({ title: shown(a) }, { title: text }))",
    found: ["widen:{ title: shown(a) }"],
  },
  // brand
  {
    name: "a cast to the notice type",
    source: "warn(text as Parameters<typeof warn>[0])",
    found: ["brand:Parameters<typeof warn>[0]"],
  },
  {
    name: "a type named after the escape",
    source: "const noted: ReturnType<typeof noticeText> = noticeText(text)\nwarn(noted)",
    found: ["brand:ReturnType<typeof noticeText>"],
  },
  {
    name: "a type predicate",
    source:
      "function written(value: string): value is ReturnType<typeof noticeText> { return true }\nif (written(text)) warn(text)",
    found: ["brand:value is ReturnType<typeof noticeText>"],
  },
  // any
  { name: "parsed JSON where a notice is expected", source: "warn(JSON.parse(text))", found: ["any:JSON.parse(text)"] },
  { name: "text as any", source: "warn(text as any)", found: ["any:text as any"] },
  { name: "text as never", source: "warn(text as never)", found: ["any:text as never"] },
  // forge
  {
    name: "a generic cast inferred from where it is used",
    source: "function cast<T>(value: unknown): T { return value as T }\nwarn(cast(text))",
    found: ["forge:cast(text)"],
  },
  {
    name: "a generic answer from any",
    source: "function cast<T>(value: any): T { return value }\nwarn(cast(text))",
    found: ["forge:cast(text)"],
  },
  // detached
  {
    name: "a function of ui.ts applied with Reflect",
    source: "Reflect.apply(warn, undefined, [text])",
    found: ["detached:warn"],
  },
  {
    name: "a function of ui.ts held",
    source: "const said = inform\nsaid(noticeText(text))",
    found: ["detached:inform"],
  },
  // directive
  {
    name: "a suppressed typecheck",
    source: "// @ts-ignore\nwarn(text)",
    found: ["directive:@ts-ignore"],
  },
  // untyped
  {
    name: "VS Code required without types",
    source: 'const loaded = require("vscode")\nloaded.window.showWarningMessage(text)',
    found: ["untyped:loaded.window.showWarningMessage"],
  },
  // sent (review round 10): a Posted's message read outside ui.ts, however it is named.
  {
    name: "a Posted's message read by its key",
    source: 'const posted = shownMessage({ type: "title", title: "x" })\nvoid posted["sent"]()',
    found: ['sent:posted["sent"]'],
  },
  {
    name: "a Posted's message read through a destructuring",
    source:
      'const posted = shownMessage({ type: "title", title: "x" })\nconst { sent: answer } = posted\nvoid answer.call(posted)',
    found: ["sent:sent: answer"],
  },
  // Every wrapper of ui.ts, used as it is meant to be.
  {
    name: "every wrapper with written-out text (control)",
    source: [
      'warn(noticeText(text), shown("Open"))',
      'inform(noticeText(text), shown("Open"))',
      "fail(noticeText(text))",
      'dialog(shown(text), shown(text, "lines"), { title: shown(a), isCloseAffordance: true })',
      "pick(items.map((i) => ({ label: shown(i.label), id: i.id })), { title: shown(text), placeHolder: shown(a) })",
      'pick([{ label: shown(a), detail: shown(text), buttons: [{ icon: "gear", tooltip: shown(text) }] }], {})',
      "pickMany(items.map((i) => ({ label: shown(i.label), description: shown(a), id: i.id })), {})",
      'choose([shown("Yes"), shown("No")], { title: shown(text) })',
      'input({ title: shown(text), prompt: shown(a), validateInput: (typed) => (typed ? undefined : shown("Enter a value")) })',
      "input({ value: shown(text) })",
      'document(shown(text, "lines"), "markdown")',
      "terminal({ name: shown(text), shellPath: program, cwd: a, env: { PWD: a } }).show()",
      "terminal({ name: shown(text), shellPath: program, cwd: a, env: {}, message: shown(text) })",
      "line(outputChannel(shown(text)), shown(text))",
      'const made = statusItem(100, shown("Orbit"), "orbit.open")',
      "statusText(made, shown(text))",
      "statusTooltip(made, shown(text))",
      "keep(context, made, log, view)",
      "panelTitle(panel(shown(text), uri), shown(text))",
      "viewDescription(sidebar, shown(text))",
      'post(panelled.webview, shownMessage({ type: "title", title: text }))',
      "diff(uri, uri, shown(text), 1)",
      "changes(shown(text), [[uri, uri, uri]])",
      'run("orbit.chat.focus")',
      'setContext("orbit.untrusted", true)',
      "environment(collection, shown(text))",
      "treeText(view, shown(text), undefined)",
      "trees(context, [id], { onDidChange: new vscode.EventEmitter<string | undefined>().event, item: (entry: string) => ({ label: shown(entry), expandable: false, id: entry }), children: async () => [] })",
    ].join("\n"),
    found: [],
  },
]

// Each function of ui.ts refuses raw text: the typecheck fails at each of these, and passes at the control.
const typecheck: ReadonlyArray<{ name: string; source: string; refused: boolean }> = [
  { name: "a raw warning", source: "warn(text)", refused: true },
  { name: "a warning only through shown, which draws links", source: "warn(shown(text))", refused: true },
  { name: "a raw information", source: "inform(text)", refused: true },
  { name: "a raw error", source: "fail(text)", refused: true },
  { name: "a notification's raw button", source: "warn(noticeText(text), text)", refused: true },
  { name: "a dialog's raw message", source: "dialog(text, shown(a))", refused: true },
  { name: "a dialog's raw detail", source: "dialog(shown(text), text)", refused: true },
  { name: "a dialog's raw button", source: "dialog(shown(text), shown(a), { title: text })", refused: true },
  { name: "a quick pick's raw label", source: "pick([{ label: text }], {})", refused: true },
  {
    name: "a quick pick's raw description",
    source: "pick([{ label: shown(text), description: text }], {})",
    refused: true,
  },
  { name: "a quick pick's raw title", source: "pick([], { title: text })", refused: true },
  { name: "a quick pick's raw placeholder", source: "pick([], { placeHolder: text })", refused: true },
  { name: "a raw word to choose", source: "choose([text], {})", refused: true },
  { name: "a raw label to pick many", source: "pickMany([{ label: text }], {})", refused: true },
  { name: "an input box's raw title", source: "input({ title: text })", refused: true },
  { name: "an input box's raw prompt", source: "input({ prompt: text })", refused: true },
  { name: "an input box's raw placeholder", source: "input({ placeHolder: text })", refused: true },
  { name: "an input box's raw validation", source: "input({ validateInput: () => text })", refused: true },
  { name: "a document's raw content", source: 'document(text, "markdown")', refused: true },
  {
    name: "a terminal's raw name",
    source: "terminal({ name: text, shellPath: program, cwd: a, env: {} })",
    refused: true,
  },
  { name: "an output channel's raw name", source: "outputChannel(text)", refused: true },
  { name: "a raw log line", source: "line(log, text)", refused: true },
  { name: "a status bar item's raw name", source: "statusItem(100, text, id)", refused: true },
  { name: "the status bar's raw text", source: "statusText(status, text)", refused: true },
  { name: "the status bar's raw tooltip", source: "statusTooltip(status, text)", refused: true },
  { name: "a panel's raw title", source: "panel(text, uri)", refused: true },
  { name: "a raw retitle", source: "panelTitle(panelled, text)", refused: true },
  { name: "a raw side bar description", source: "viewDescription(sidebar, text)", refused: true },
  { name: "a raw post", source: 'post(panelled.webview, { type: "reset" })', refused: true },
  {
    name: "a post spread with raw text",
    source: 'const said = shownMessage({ type: "title", title: a })\npost(panelled.webview, { ...said, title: text })',
    refused: true,
  },
  { name: "a diff's raw title", source: "diff(uri, uri, text, 1)", refused: true },
  { name: "a changes view's raw title", source: "changes(text, [])", refused: true },
  { name: "a command named by a value", source: "run(id)", refused: true },
  { name: "an environment's raw description", source: "environment(collection, text)", refused: true },
  { name: "a raw tree view description", source: "treeText(view, text, undefined)", refused: true },
  { name: "a raw tree view message", source: "treeText(view, undefined, text)", refused: true },
  {
    name: "a tree entry's raw label",
    source:
      "trees(context, [id], { onDidChange: new vscode.EventEmitter<string | undefined>().event, item: () => ({ label: text, expandable: false }), children: async () => [] })",
    refused: true,
  },
  {
    name: "a tree entry's raw tooltip",
    source:
      "trees(context, [id], { onDidChange: new vscode.EventEmitter<string | undefined>().event, item: () => ({ label: shown(text), tooltip: text, expandable: false }), children: async () => [] })",
    refused: true,
  },
  // The shapes the decision names: a compound assignment, a returned object and a reassigned variable.
  {
    name: "a compound assignment",
    source: "let said = shown(a)\nsaid += text\nstatusText(status, said)",
    refused: true,
  },
  {
    name: "a returned object",
    source: "function options() { return { title: text } }\ninput(options())",
    refused: true,
  },
  { name: "a reassigned variable", source: "let said = shown(a)\nsaid = text\nline(log, said)", refused: true },
  { name: "every wrapper with written-out text (control)", source: rows.at(-1)!.source, refused: false },
]

// The reviewers' probe shapes, as files compiled with the extension's types. Rounds 6 and 7 of clients-ux-21 part 5,
// and this redesign's own forging shapes. Each is found, and each control beside it is not.
const fixtures: ReadonlyArray<{ file: string; found: ReadonlyArray<string> }> = [
  // A literal `label` of another function does not vouch for a parameter `label`.
  { file: "scope.ts", found: ["call:showInformationMessage"] },
  // `const s = text` in one function and `const s = noticeText(text)` in another: both call VS Code outside ui.ts.
  { file: "overwritten.ts", found: ["call:showInformationMessage", "call:showInformationMessage"] },
  { file: "reassigned.ts", found: ["call:showInformationMessage"] },
  { file: "compound.ts", found: ["write:text", "write:tooltip", "write:name"] },
  { file: "object-assign.ts", found: ["widen:status"] },
  // A method annotated with VS Code's type, a class that implements VS Code's provider, and one that writes its text
  // out; the control is a tree source of ui.ts.
  {
    file: "provider.ts",
    found: ["provider:getTreeItem", "provider:getTreeItem", "provider:getTreeItem", "call:TreeItem"],
  },
  {
    file: "modal-false.ts",
    found: ["call:showWarningMessage", "call:showWarningMessage", "call:showWarningMessage"],
  },
  // Round 7: an escape of its own name, a parameter that shadows the escape, `Reflect.set`, `Object.defineProperty`, a
  // generic setter and an untyped one, and a destructuring assignment.
  { file: "probe-1-own-shown.ts", found: ["write:message"] },
  { file: "probe-2-shadowed.ts", found: ["write:message"] },
  { file: "probe-3-reflect.ts", found: ["widen:view"] },
  { file: "probe-4-define.ts", found: ["widen:view"] },
  { file: "probe-5-put.ts", found: ["widen:view", "widen:view", "widen:view"] },
  { file: "probe-6-destructuring.ts", found: ["write:message"] },
  // This redesign's forging shapes: a cast, an `any`, a generic answer, a wrapper applied with Reflect and VS Code
  // required without its types.
  { file: "forge-cast.ts", found: ["brand:Parameters<typeof treeText>[1]"] },
  { file: "forge-any.ts", found: ["any:text as any"] },
  { file: "forge-generic.ts", found: ["forge:cast(text)"] },
  { file: "forge-apply.ts", found: ["detached:inform"] },
  { file: "forge-require.ts", found: ["untyped:loaded.window.showWarningMessage"] },
  // Round 9: a message merged with raw text, assigned onto, cast and parsed, and text typed into a terminal.
  {
    file: "probe-9-assign.ts",
    found: ["widen:posted", "widen:posted", "brand:Parameters<typeof post>[1]", "any:JSON.parse(text)"],
  },
  {
    file: "probe-9-terminal.ts",
    found: ["call:sendText", "call:sendText", "call:sendText", "reference:sendText"],
  },
  // Round 10: a message changed through what `sent()` answers, and `sent` replaced on the prototype (each function
  // also names the type, for its parameter). The run-time rows below run the same file.
  {
    file: "probe-10-sent.ts",
    found: [
      "brand:Posted",
      "sent:posted.sent",
      "brand:Posted",
      "sent:posted.sent",
      "brand:Posted",
      "sent:Posted.prototype.sent",
    ],
  },
  // Round 11: raw text cast, as `never` or as `any`, to a value of ui.ts whose type is not text (the page's layout, a
  // command, a context key, a flag, a number); the controls hold the type already. The run-time rows below check each
  // such value where ui.ts hands it over.
  {
    file: "probe-11-layout.ts",
    found: [
      'narrow:text as "editor"',
      'narrow:<"orbit.chat.focus">text',
      'narrow:text as "orbit.untrusted"',
      "narrow:text as unknown as boolean",
      "narrow:text as unknown as number",
      "any:text as never",
      "any:JSON.parse(text)",
    ],
  },
  // Round 12: a list that brings its own iteration (its own `map`, a Proxy, a subclass of `Array`) handed to a
  // function of ui.ts that reads a list. The types cannot see a method a list brings: the guard finds the shapes that
  // hand a list holding brands to a generic maker (`widen`), but not the raw models of a message, which hold no brand.
  // The run-time rows below show that no shape gets raw text to VS Code.
  {
    file: "probe-12-map.ts",
    found: [
      'widen:[shown("one")]',
      'widen:[{ label: shown("one") }]',
      'widen:[{ label: shown("one") }]',
      'widen:[{ icon: "gear", tooltip: shown("tip") }]',
    ],
  },
]

// Compiled files whose every line after a `@ts-expect-error` must fail the typecheck: review round 8's probe of the
// properties VS Code shows that a function of ui.ts did not name (a quick pick item's `detail` and its button's
// `tooltip`, a terminal's `message`, an input box's `value`). Each file compiles clean, which TypeScript allows only
// while every directive in it holds an error, and the same file without its directives fails at each of those lines.
const refused: ReadonlyArray<{ file: string; lines: number }> = [
  { file: "probe-8-extra.ts", lines: 5 },
  // Review round 9: a Posted spread with raw text over a field, flat or nested, a spread alone, a look-alike, and a
  // Posted made or extended outside notify.ts.
  { file: "probe-9-spread.ts", lines: 6 },
]

// The `whole` rule's rows: a file of its own, read as ui.ts is, and what the rule finds in it.
const wholes: ReadonlyArray<{ file: string; found: ReadonlyArray<string> }> = [
  {
    file: "whole.ts",
    found: [
      "whole:items",
      "whole:options",
      "whole:[...items]",
      "whole:...items",
      "whole:...one",
      "whole:Promise.resolve(items)",
      "whole:items",
      "whole:pending",
      "whole:one as vscode.QuickPickItem",
      "whole:items",
      "whole:items",
      "whole:one",
      "whole:entry",
      "whole:structuredClone(items)",
    ],
  },
]

const program = build()
const checker = program.getTypeChecker()

// The extension host's files, each row as a file of its own beside them, and the fixtures, in one program.
function build() {
  const config = ts.parseJsonConfigFileContent(
    ts.readConfigFile(`${root}/tsconfig.json`, ts.sys.readFile).config,
    ts.sys,
    root,
  )
  const options = { ...config.options, noEmit: true, skipLibCheck: true, types: ["bun"] }
  const virtual = new Map([
    ...rows.map((row, index) => [rowFile(index), prelude + row.source] as const),
    ...typecheck.map((row, index) => [typecheckFile(index), prelude + row.source] as const),
    // Each directive written as a plain comment, so the lines keep their numbers.
    ...refused.map(
      (row) =>
        [
          strippedFile(row.file),
          ts.sys.readFile(fixtureFile(row.file))!.replaceAll("@ts-expect-error", "expected error:"),
        ] as const,
    ),
  ])
  const host = ts.createCompilerHost(options)
  const read = host.getSourceFile
  host.getSourceFile = (name, version, ...rest) => {
    const source = virtual.get(name.replaceAll("\\", "/"))
    return source === undefined ? read(name, version, ...rest) : ts.createSourceFile(name, source, version, true)
  }
  const exists = host.fileExists
  host.fileExists = (name) => virtual.has(name.replaceAll("\\", "/")) || exists(name)
  return ts.createProgram(
    [
      ...extensionFiles(config.fileNames),
      ...virtual.keys(),
      ...[...fixtures, ...refused, ...wholes].map((fixture) => fixtureFile(fixture.file)),
    ],
    options,
    host,
  )
}

function strippedFile(name: string) {
  return fixtureFile(name).replace(/\.ts$/, ".stripped.ts")
}

function rowFile(index: number) {
  return `${root}/test/shown-sinks-row-${index}.ts`
}

function typecheckFile(index: number) {
  return `${root}/test/shown-sinks-typecheck-${index}.ts`
}

function fixtureFile(name: string) {
  return `${root}/test/fixture/shown-sinks/${name}`
}

function extensionFiles(names: ReadonlyArray<string>) {
  return names
    .map((name) => name.replaceAll("\\", "/"))
    .filter((name) => name.startsWith(`${root}/src/`) && !name.startsWith(`${root}/src/webview/`))
}

const fileOf = (node: ts.Node) => node.getSourceFile().fileName.replaceAll("\\", "/")
const fromVscode = (declaration: ts.Node) => fileOf(declaration).includes("/@types/vscode/")
const fromLibrary = (declaration: ts.Node) => fileOf(declaration).includes("/node_modules/")

// The member VS Code declares, by the name of what holds it: `window.showWarningMessage`, `TreeView.message`,
// `TreeItem.constructor`, `openTextDocument.content` for a property of an option it takes inline.
function member(declaration: ts.Declaration) {
  const name = ts.isConstructorDeclaration(declaration)
    ? "constructor"
    : ((declaration as ts.NamedDeclaration).name?.getText() ?? "?")
  return `${ancestor(declaration.parent)}.${name}`
}

function ancestor(node: ts.Node | undefined): string {
  if (node === undefined) return "?"
  if (
    (ts.isClassDeclaration(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isModuleDeclaration(node) ||
      ts.isFunctionDeclaration(node) ||
      ts.isMethodSignature(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isTypeAliasDeclaration(node)) &&
    node.name
  )
    return node.name.getText()
  return ancestor(node.parent)
}

// The name a finding is reported by: a call by its method, a constructor by its class, a property by its name.
function shortName(declaration: ts.Declaration) {
  return ts.isConstructorDeclaration(declaration)
    ? ancestor(declaration.parent)
    : member(declaration).split(".").at(-1)!
}

// A VS Code member Orbit's text can reach, unless `hidden` leaves it or the type that holds it out.
function counted(declaration: ts.Declaration) {
  return fromVscode(declaration) && !hidden.has(member(declaration)) && !hidden.has(ancestor(declaration.parent))
}

function isCallable(declaration: ts.Declaration): declaration is ts.SignatureDeclaration {
  return (
    ts.isFunctionDeclaration(declaration) ||
    ts.isMethodSignature(declaration) ||
    ts.isMethodDeclaration(declaration) ||
    ts.isConstructorDeclaration(declaration) ||
    ts.isCallSignatureDeclaration(declaration) ||
    ts.isConstructSignatureDeclaration(declaration)
  )
}

const unwrapped = (type: ts.Type) => (checker.isArrayType(type) || checker.isTupleType(type) ? true : false)

// Whether a value of this type, handed to VS Code, can carry text VS Code shows: a string or anything, a list or a
// promise of one, or a VS Code object with such a property, or with a member VS Code calls whose answer can. A
// callback handed directly is VS Code's to call, so a function type alone carries nothing.
const takesMemo = new Map<ts.Type, boolean>()
function takes(type: ts.Type | undefined): boolean {
  if (type === undefined) return false
  const known = takesMemo.get(type)
  if (known !== undefined) return known
  takesMemo.set(type, false)
  const result = computeTakes(type)
  takesMemo.set(type, result)
  return result
}

function computeTakes(type: ts.Type): boolean {
  if (type.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return true
  if (type.isUnionOrIntersection()) return type.types.some(takes)
  if (type.flags & ts.TypeFlags.TypeParameter) return takes(type.getConstraint())
  if (type.getCallSignatures().length > 0) return false
  if (unwrapped(type)) return checker.getTypeArguments(type as ts.TypeReference).some(takes)
  const symbol = type.getSymbol()
  const declarations = symbol?.declarations ?? []
  if (!declarations.some(fromVscode) || hidden.has(symbol!.name)) return false
  if (symbol!.name === "Thenable") return checker.getTypeArguments(type as ts.TypeReference).some(takes)
  return type.getProperties().some((property) => {
    const declaration = property.declarations?.[0]
    if (declaration === undefined || !counted(declaration)) return false
    const value = checker.getTypeOfSymbol(property)
    const calls = value.getNonNullableType().getCallSignatures()
    return calls.length > 0 ? calls.some((signature) => takes(signature.getReturnType())) : takes(value)
  })
}

// Whether a VS Code function, method or constructor can be given text it shows, through one of its parameters.
function textual(declaration: ts.SignatureDeclaration) {
  return declaration.parameters.some((parameter) => {
    if (hidden.has(`${member(declaration)}(${parameter.name.getText()})`)) return false
    const declared = checker.getTypeAtLocation(parameter)
    return takes(parameter.dotDotDotToken ? elementOf(declared) : declared)
  })
}

// Whether a property VS Code declares can be written.
function writable(declaration: ts.Declaration) {
  if (ts.isSetAccessorDeclaration(declaration)) return true
  if (!ts.isPropertySignature(declaration) && !ts.isPropertyDeclaration(declaration)) return false
  return !(ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Readonly)
}

// A VS Code object (or namespace) that shows text Orbit writes into it or gives one of its methods, or holds one that
// does: a status bar item, a tree view, a webview, an output channel, the `window` namespace.
const displayMemo = new Map<ts.Type, boolean>()
function display(type: ts.Type | undefined): boolean {
  if (type === undefined) return false
  const known = displayMemo.get(type)
  if (known !== undefined) return known
  displayMemo.set(type, false)
  const result = computeDisplay(type)
  displayMemo.set(type, result)
  return result
}

function computeDisplay(type: ts.Type): boolean {
  if (type.isUnionOrIntersection()) return type.types.some(display)
  if (unwrapped(type)) return checker.getTypeArguments(type as ts.TypeReference).some(display)
  const symbol = type.getSymbol()
  if (!symbol?.declarations?.some(fromVscode) || hidden.has(symbol.name)) return false
  // A shape VS Code declares inline is data it answers or takes (a setting's `inspect`), never an object it shows.
  if (symbol.flags & ts.SymbolFlags.TypeLiteral) return false
  if (symbol.name === "Thenable") return checker.getTypeArguments(type as ts.TypeReference).some(display)
  return type.getProperties().some((property) => {
    const declaration = property.declarations?.[0]
    if (declaration === undefined || !counted(declaration)) return false
    if (isCallable(declaration)) return textual(declaration)
    const value = checker.getTypeOfSymbol(property)
    return (writable(declaration) && takes(value)) || display(value)
  })
}

// A brand's key is a symbol notify.ts declares, written as a computed key of its type, or the `#` field of a class
// notify.ts declares (`Posted`), which only an instance that class made holds.
const brandedHere = (type: ts.Type) =>
  type
    .getProperties()
    .some((property) =>
      property.declarations?.some(
        (declaration) =>
          fileOf(declaration) === notify &&
          ((ts.isPropertySignature(declaration) && ts.isComputedPropertyName(declaration.name)) ||
            (ts.isPropertyDeclaration(declaration) && ts.isPrivateIdentifier(declaration.name))),
      ),
    )

// Whether a type is a brand, or holds one: in a union, a list, a promise, an object's property, or what a function
// answers. VS Code's and the library's own objects are not read into, only what they are made of.
function carries(type: ts.Type | undefined, deep: boolean, seen = new Set<ts.Type>()): boolean {
  if (type === undefined || seen.has(type)) return false
  seen.add(type)
  if (type.isUnionOrIntersection()) return type.types.some((part) => carries(part, deep, seen))
  if (brandedHere(type)) return true
  if (!deep || type.flags & ts.TypeFlags.StringLike) return false
  const calls = type.getCallSignatures()
  if (calls.length > 0) return calls.some((signature) => carries(signature.getReturnType(), deep, seen))
  if (type.flags & ts.TypeFlags.Object && (type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference)
    if (checker.getTypeArguments(type as ts.TypeReference).some((part) => carries(part, deep, seen))) return true
  const declarations = type.getSymbol()?.declarations ?? []
  if (declarations.some(fromLibrary)) return false
  return type.getProperties().some((property) => carries(checker.getTypeOfSymbol(property), deep, seen))
}

// A type that names a brand directly: as itself, in a union, a list or an object's property, but not what a function
// answers (a value's type, such as a ui.ts tree source, may hold such a function and be named freely).
function names(type: ts.Type | undefined, seen = new Set<ts.Type>()): boolean {
  if (type === undefined || seen.has(type)) return false
  seen.add(type)
  if (type.isUnionOrIntersection()) return type.types.some((part) => names(part, seen))
  if (brandedHere(type)) return true
  if (type.flags & ts.TypeFlags.StringLike || type.getCallSignatures().length > 0) return false
  if (type.flags & ts.TypeFlags.Object && (type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference)
    if (checker.getTypeArguments(type as ts.TypeReference).some((part) => names(part, seen))) return true
  if ((type.getSymbol()?.declarations ?? []).some(fromLibrary)) return false
  return type.getProperties().some((property) => names(checker.getTypeOfSymbol(property), seen))
}

// A value whose type the guard keeps track of: a VS Code object that shows text, or an object or list that holds a
// brand, which an alias of a wider type could change. A string cannot be changed, and a function holds no text.
function kept(type: ts.Type) {
  if (display(type)) return "display"
  if (!(type.flags & ts.TypeFlags.StringLike) && !isBrandedString(type) && names(type)) return "brand"
  return undefined
}

function keeps(type: ts.Type | undefined, kind: "display" | "brand") {
  if (type === undefined) return false
  return kind === "display" ? display(type) : names(type)
}

function isBrandedString(type: ts.Type): boolean {
  if (type.isUnion()) return type.types.every((part) => isBrandedString(part) || part.flags & ts.TypeFlags.Undefined)
  return type.isIntersection() && type.types.some((part) => part.flags & ts.TypeFlags.StringLike)
}

// What a list of that type holds.
function elementOf(type: ts.Type | undefined): ts.Type | undefined {
  if (type === undefined) return undefined
  if (type.flags & ts.TypeFlags.TypeParameter) return elementOf(type.getConstraint())
  if (type.isUnionOrIntersection()) return type.types.map(elementOf).find(Boolean)
  if (checker.isArrayType(type)) return checker.getTypeArguments(type as ts.TypeReference)[0]
  return undefined
}

// The property of that name of a type, through a bound and a union.
function propertyOf(type: ts.Type | undefined, name: string): ts.Symbol | undefined {
  if (type === undefined) return undefined
  if (type.flags & ts.TypeFlags.TypeParameter) return propertyOf(type.getConstraint(), name)
  if (type.isUnionOrIntersection()) return type.types.map((part) => propertyOf(part, name)).find(Boolean)
  return type.getProperty(name)
}

// The symbol a name stands for, through an import.
function resolved(symbol: ts.Symbol | undefined) {
  if (symbol === undefined) return undefined
  return symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol
}

// Whether a type mentions a type parameter its own signature declares, which the call infers from what it is given.
function ownParameter(
  type: ts.Type | undefined,
  signature: ts.SignatureDeclaration,
  seen = new Set<ts.Type>(),
): boolean {
  if (type === undefined || seen.has(type)) return false
  seen.add(type)
  if (type.flags & ts.TypeFlags.TypeParameter)
    return type.getSymbol()?.declarations?.some((declaration) => declaration.parent === signature) ?? false
  if (type.isUnionOrIntersection()) return type.types.some((part) => ownParameter(part, signature, seen))
  if (type.flags & ts.TypeFlags.Object && (type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference)
    return checker.getTypeArguments(type as ts.TypeReference).some((part) => ownParameter(part, signature, seen))
  return false
}

// Whether `node` is written: the target of an assignment, of `++` or `--`, or of a destructuring assignment.
function isWritten(node: ts.Node): boolean {
  const parent = node.parent
  if (ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent)) return isWritten(parent)
  if (ts.isArrayLiteralExpression(parent)) return isWritten(parent)
  if (
    (ts.isPropertyAssignment(parent) && parent.initializer === node) ||
    ts.isShorthandPropertyAssignment(parent) ||
    ts.isSpreadElement(parent) ||
    ts.isSpreadAssignment(parent)
  )
    return isWritten(parent.parent)
  if (ts.isBinaryExpression(parent))
    return (
      parent.left === node &&
      parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    )
  if (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent))
    return parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken
  if (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) return parent.initializer === node
  return false
}

// Whether `node` is an argument, or inside one, of a call VS Code declares, which `call` reads whole.
function insideVscodeCall(node: ts.Node): boolean {
  const parent = node.parent
  if (parent === undefined || ts.isBlock(parent) || ts.isSourceFile(parent)) return false
  if ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression !== node) {
    const declaration = checker.getResolvedSignature(parent)?.declaration
    if (declaration && !ts.isJSDocSignature(declaration) && fromVscode(declaration)) return true
  }
  return insideVscodeCall(parent)
}

function inTypePosition(node: ts.Node): boolean {
  return ts.findAncestor(node.parent, (parent) => ts.isTypeNode(parent) || ts.isTypeQueryNode(parent)) !== undefined
}

function guard(file: ts.SourceFile): string[] {
  const found: string[] = []
  const text = (node: ts.Node) => node.getText(file).replace(/\s+/g, " ")
  const here = fileOf(file)
  const escapes = here === notify || here === ui

  // call: a VS Code call given a value where its parameter can carry text.
  const call = (node: ts.CallExpression | ts.NewExpression) => {
    const declaration = checker.getResolvedSignature(node)?.declaration
    if (!declaration || ts.isJSDocSignature(declaration) || !fromVscode(declaration)) return
    const key = member(declaration)
    if (hidden.has(ancestor(declaration.parent))) return
    const given = (node.arguments ?? []).some((_, index) => {
      const parameter = declaration.parameters[Math.min(index, declaration.parameters.length - 1)]
      if (parameter === undefined) return true
      if (hidden.has(`${key}(${parameter.name.getText()})`)) return false
      const declared = checker.getTypeAtLocation(parameter)
      return takes(parameter.dotDotDotToken ? elementOf(declared) : declared)
    })
    if (given) found.push(`call:${shortName(declaration)}`)
  }

  // reference and write: a VS Code member named where it is not called, or written.
  const named = (node: ts.Node, symbol: ts.Symbol | undefined) => {
    const declaration = resolved(symbol)?.declarations?.[0]
    if (declaration === undefined || !counted(declaration)) return
    if (isCallable(declaration)) {
      const called =
        (ts.isCallExpression(node.parent) || ts.isNewExpression(node.parent)) && node.parent.expression === node
      if (!called && textual(declaration)) found.push(`reference:${shortName(declaration)}`)
      return
    }
    if (isWritten(node) && takes(checker.getTypeOfSymbol(resolved(symbol)!)))
      found.push(`write:${shortName(declaration)}`)
  }

  // sent: a `Posted`'s `sent` named outside notify.ts and ui.ts, where only `post` hands its answer on (review round
  // 10): read, changed after it was made, or replaced on the prototype.
  const sent = (node: ts.Node, symbol: ts.Symbol | undefined) => {
    const declaration = resolved(symbol)?.declarations?.[0]
    if (
      !escapes &&
      declaration &&
      fileOf(declaration) === notify &&
      ts.isMethodDeclaration(declaration) &&
      ts.isClassDeclaration(declaration.parent) &&
      declaration.parent.name?.text === "Posted" &&
      declaration.name.getText() === "sent"
    )
      found.push(`sent:${text(node)}`)
  }

  // provider: a member VS Code calls whose answer can carry text, in an object or a class that implements VS Code's.
  // The member's type is read as VS Code declares it, so a tree's own entries (`getChildren`, of Orbit's type) are not.
  const provider = (name: string, contextual: ts.Type | undefined) => {
    const declaration = propertyOf(contextual, name)?.declarations?.[0]
    if (!declaration || !counted(declaration)) return
    const calls = checker.getTypeAtLocation(declaration).getNonNullableType().getCallSignatures()
    if (calls.some((signature) => takes(signature.getReturnType()))) found.push(`provider:${name}`)
  }

  // widen: a kept value handed where its type is lost.
  const widen = (node: ts.Expression) => {
    const parent = node.parent
    if (ts.isSpreadElement(node) || ts.isParenthesizedExpression(parent)) return
    if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === node)
      return
    if ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression === node) return
    // A list spread into a call hands over each of its values.
    const spread = ts.isSpreadElement(parent)
    const type = checker.getTypeAtLocation(node)
    const kind = kept(spread ? (elementOf(type) ?? type) : type)
    if (kind === undefined) return
    const at = spread ? parent : node
    const holder = at.parent
    const lost = () => found.push(`widen:${text(node)}`)
    if ((ts.isCallExpression(holder) || ts.isNewExpression(holder)) && holder.arguments?.includes(at)) {
      const signature = checker.getResolvedSignature(holder)
      const declaration = signature?.declaration
      if (!signature || !declaration || ts.isJSDocSignature(declaration)) return lost()
      if (fromVscode(declaration) || fileOf(declaration) === ui) return
      const index = holder.arguments.indexOf(at)
      const parameter = declaration.parameters[Math.min(index, declaration.parameters.length - 1)]
      if (parameter === undefined) return lost()
      if (ownParameter(checker.getTypeAtLocation(parameter), declaration)) return lost()
      const symbol = signature.getParameters()[Math.min(index, signature.getParameters().length - 1)]
      const instantiated = checker.getTypeOfSymbol(symbol)
      if (!keeps(parameter.dotDotDotToken ? elementOf(instantiated) : instantiated, kind)) lost()
      return
    }
    // A spread into a list or an object copies the values into a new one, which is read where it goes.
    if (spread) return
    // A destructuring reads members, each of which is read by its name.
    if (ts.isVariableDeclaration(holder) && holder.initializer === node && !ts.isIdentifier(holder.name)) return
    if (
      ts.isBinaryExpression(holder) &&
      holder.right === node &&
      holder.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      (ts.isObjectLiteralExpression(holder.left) || ts.isArrayLiteralExpression(holder.left))
    )
      return
    if (
      (ts.isAsExpression(parent) || ts.isTypeAssertionExpression(parent) || ts.isSatisfiesExpression(parent)) &&
      parent.expression === node
    ) {
      if (!keeps(checker.getTypeFromTypeNode(parent.type), kind)) lost()
      return
    }
    const contextual = checker.getContextualType(node)
    if (contextual === undefined || contextual.flags & ts.TypeFlags.TypeParameter) return
    if (!keeps(contextual, kind)) lost()
  }

  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      call(node)
      const callee = checker.getTypeAtLocation(node.expression)
      if (callee.flags & ts.TypeFlags.Any) found.push(`untyped:${text(node.expression)}`)
      // forge: a brand that comes out of a call none of whose values carried one in.
      const declaration = checker.getResolvedSignature(node)?.declaration
      const from = declaration && !ts.isJSDocSignature(declaration) ? fileOf(declaration) : undefined
      if (!escapes && from !== notify && from !== ui && names(checker.getTypeAtLocation(node))) {
        const receiver =
          ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
            ? [node.expression.expression]
            : []
        const given = [...receiver, ...(node.arguments ?? [])]
        if (!given.some((value) => carries(checker.getTypeAtLocation(value), true))) found.push(`forge:${text(node)}`)
      }
    }
    if (!inTypePosition(node)) {
      if (ts.isPropertyAccessExpression(node)) {
        named(node, checker.getSymbolAtLocation(node.name))
        sent(node, checker.getSymbolAtLocation(node.name))
      }
      // A key the checker knows, as a literal or a union of them, names each member it can be. A VS Code object has no
      // index signature, so any other key does not compile, or reaches it only through `any` (widen).
      if (ts.isElementAccessExpression(node)) {
        const key = checker.getTypeAtLocation(node.argumentExpression)
        for (const literal of (key.isUnion() ? key.types : [key]).filter((part) => part.isStringLiteral())) {
          const property = checker
            .getTypeAtLocation(node.expression)
            .getProperty((literal as ts.StringLiteralType).value)
          named(node, property)
          sent(node, property)
        }
      }
      if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
        const property = checker
          .getTypeAtLocation(node.parent)
          .getProperty((node.propertyName ?? node.name).getText(file))
        named(node, property)
        sent(node, property)
      }
      // detached: a function of ui.ts named where it is not called.
      if (ts.isIdentifier(node) && !escapes && !ts.isImportSpecifier(node.parent)) {
        const declaration = resolved(checker.getSymbolAtLocation(node))?.declarations?.[0]
        const called = ts.isCallExpression(node.parent) && node.parent.expression === node
        if (declaration && fileOf(declaration) === ui && ts.isFunctionDeclaration(declaration) && !called)
          found.push(`detached:${node.text}`)
      }
    }
    if (ts.isObjectLiteralExpression(node) && !insideVscodeCall(node)) {
      const contextual = checker.getContextualType(node)
      for (const property of node.properties)
        if (property.name && !ts.isSpreadAssignment(property)) provider(property.name.getText(file), contextual)
    }
    if (ts.isClassLike(node))
      for (const clause of node.heritageClauses ?? [])
        if (clause.token === ts.SyntaxKind.ImplementsKeyword)
          for (const implemented of clause.types)
            for (const element of node.members)
              if (element.name) provider(element.name.getText(file), checker.getTypeAtLocation(implemented))
    // brand: a type outside notify.ts and ui.ts that names a brand.
    if (!escapes && ts.isTypeNode(node) && !ts.isTypeNode(node.parent) && !ts.isTypePredicateNode(node.parent)) {
      const type = ts.isTypePredicateNode(node)
        ? node.type && checker.getTypeFromTypeNode(node.type)
        : checker.getTypeFromTypeNode(node)
      if (names(type)) found.push(`brand:${text(node)}`)
    }
    if (ts.isExpression(node) && !inTypePosition(node) && !isDeclarationName(node)) {
      if (!escapes) widen(node)
      // any: an `any` or `never` value where a brand, or a value closed to what is not text, is expected.
      const type = checker.getTypeAtLocation(node)
      if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Never) && !ts.isParenthesizedExpression(node.parent)) {
        const contextual = checker.getContextualType(node)
        if (contextual && (carries(contextual, false) || closedType(contextual))) found.push(`any:${text(node)}`)
      }
      // narrow: an assertion to a type closed to what is not text, of a value its own type does not hold to it. A key
      // asserted where it indexes an object (`current[name as keyof typeof current]`) only reads a member.
      if (
        !escapes &&
        (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) &&
        !ts.isConstTypeReference(node.type) &&
        !(ts.isElementAccessExpression(node.parent) && node.parent.argumentExpression === node)
      ) {
        const target = checker.getTypeFromTypeNode(node.type)
        if (closedType(target) && !checker.isTypeAssignableTo(checker.getTypeAtLocation(node.expression), target))
          found.push(`narrow:${text(node)}`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  // directive: a comment that turns the typecheck off.
  for (const match of file.text.matchAll(/@ts-(?:ignore|expect-error|nocheck)/g)) found.push(`directive:${match[0]}`)
  return found
}

// Whether a type holds only values that are not text: string literals, flags, numbers, enums, and absence.
function closedType(type: ts.Type): boolean {
  if (type.isUnion()) return type.types.every(closedType)
  return (
    type.isStringLiteral() ||
    (type.flags &
      (ts.TypeFlags.BooleanLike |
        ts.TypeFlags.NumberLike |
        ts.TypeFlags.EnumLike |
        ts.TypeFlags.BigIntLike |
        ts.TypeFlags.Undefined |
        ts.TypeFlags.Null)) !==
      0
  )
}

function isDeclarationName(node: ts.Node) {
  const parent = node.parent
  return (
    ts.isIdentifier(node) &&
    (((ts.isVariableDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isBindingElement(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isImportSpecifier(parent) ||
      ts.isImportClause(parent) ||
      ts.isTypeParameterDeclaration(parent)) &&
      parent.name === node) ||
      (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
      (ts.isBindingElement(parent) && parent.propertyName === node) ||
      ts.isShorthandPropertyAssignment(parent) ||
      ts.isTypeReferenceNode(parent) ||
      ts.isQualifiedName(parent) ||
      ts.isLabeledStatement(parent))
  )
}

// What a function of ui.ts takes that VS Code would show, by the path to it, when it is not a brand: a parameter, a
// property of an object it takes, what a callback it takes answers. VS Code's own objects and the library's are taken
// as targets, not text. With `want` "shown", the paths where it takes a brand instead; with "closed", the paths where it
// takes a value its type closes to what is not text (a string literal, a flag, a number, an enum), which a cast past
// the type can still make text (review round 11), each once.
function raw(type: ts.Type | undefined, at: string, seen = new Set<ts.Type>(), want: Want = "raw"): string[] {
  if (type === undefined) return []
  if (brandedHere(type)) return want === "shown" ? [at] : []
  if (type.isUnion()) return [...new Set(type.types.flatMap((part) => raw(part, at, seen, want)))]
  if (
    type.isStringLiteral() ||
    type.flags & (ts.TypeFlags.BooleanLike | ts.TypeFlags.NumberLike | ts.TypeFlags.EnumLike | ts.TypeFlags.BigIntLike)
  )
    return want === "closed" ? [at] : []
  if (type.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void | ts.TypeFlags.Null)) return []
  if (type.flags & (ts.TypeFlags.String | ts.TypeFlags.TemplateLiteral | ts.TypeFlags.Any | ts.TypeFlags.Unknown))
    return want === "raw" ? [at] : []
  // An object is read once on each path, so a type that holds itself ends.
  if (seen.has(type)) return []
  seen = new Set([...seen, type])
  if (type.flags & ts.TypeFlags.TypeParameter) return raw(type.getConstraint(), at, seen, want)
  if (checker.isArrayType(type) || checker.isTupleType(type))
    return checker.getTypeArguments(type as ts.TypeReference).flatMap((part) => raw(part, `${at}[]`, seen, want))
  const calls = type.getCallSignatures()
  if (calls.length > 0) return calls.flatMap((signature) => raw(signature.getReturnType(), `${at}()`, seen, want))
  const symbol = type.getSymbol()
  if (symbol?.name === "Promise" || symbol?.name === "Thenable")
    return checker.getTypeArguments(type as ts.TypeReference).flatMap((part) => raw(part, at, seen, want))
  // A record of text, such as a terminal's environment.
  const index = type.getStringIndexType()
  if (index) return raw(index, at, seen, want).length > 0 ? [at] : []
  if ((symbol?.declarations ?? []).some(fromLibrary)) return []
  return [
    ...type.getProperties().flatMap((property) => {
      const declaration = property.declarations?.[0]
      const value = checker.getTypeOfSymbol(property)
      if (declaration && (ts.isMethodSignature(declaration) || ts.isMethodDeclaration(declaration)))
        return value
          .getCallSignatures()
          .flatMap((signature) => raw(signature.getReturnType(), `${at}.${property.name}()`, seen, want))
      return raw(value, `${at}.${property.name}`, seen, want)
    }),
  ]
}

type Want = "raw" | "shown" | "closed"

function surface(want: Want = "raw") {
  const module = checker.getSymbolAtLocation(program.getSourceFile(ui)!)!
  return checker.getExportsOfModule(module).flatMap((exported) => {
    const type = checker.getTypeOfSymbol(exported)
    return type.getCallSignatures().flatMap((signature) =>
      signature.getParameters().flatMap((parameter) => {
        const declared = checker.getTypeOfSymbol(parameter)
        const rest =
          parameter.valueDeclaration &&
          ts.isParameter(parameter.valueDeclaration) &&
          parameter.valueDeclaration.dotDotDotToken
        return raw(declared, `${exported.name}(${parameter.name})`, undefined, want).map((at) =>
          rest ? at.replace(/\[\]$/, "") : at,
        )
      }),
    )
  })
}

// whole (ui.ts): a value whose type is not one ui.ts built, handed where the properties it carries beyond its type
// would go on: to a function the file does not declare (VS Code's, the library's), in a spread, through an assertion to
// a type the file would build, or into a variable, a property or an answer of such a type.
function whole(file: ts.SourceFile): string[] {
  const found: string[] = []
  const here = fileOf(file)
  const loose = (node: ts.Expression) => !built(checker.getTypeAtLocation(node))
  const note = (node: ts.Node) => found.push(`whole:${node.getText(file).replace(/\s+/g, " ")}`)
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const declaration = checker.getResolvedSignature(node)?.declaration
      const own = declaration !== undefined && !ts.isJSDocSignature(declaration) && fileOf(declaration) === here
      if (!own && !(declaration !== undefined && cloning.includes(declaration)))
        for (const argument of node.arguments ?? [])
          if (loose(ts.isSpreadElement(argument) ? argument.expression : argument)) note(argument)
    }
    if (
      (ts.isSpreadAssignment(node) || (ts.isSpreadElement(node) && ts.isArrayLiteralExpression(node.parent))) &&
      loose(node.expression)
    )
      note(node)
    if (
      (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) &&
      built(checker.getTypeFromTypeNode(node.type)) &&
      loose(node.expression)
    )
      note(node)
    if (
      ts.isVariableDeclaration(node) &&
      node.type &&
      node.initializer &&
      built(checker.getTypeFromTypeNode(node.type)) &&
      loose(node.initializer)
    )
      note(node.initializer)
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      built(checker.getTypeAtLocation(node.left)) &&
      loose(node.right)
    )
      note(node.right)
    if (ts.isReturnStatement(node) && node.expression) {
      const container = ts.findAncestor(node.parent, ts.isFunctionLike)
      const signature = container && checker.getSignatureFromDeclaration(container)
      if (signature && built(signature.getReturnType()) && loose(node.expression)) note(node.expression)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

// The library's `structuredClone`, by its symbol: the one function ui.ts does not declare that a caller's value may be
// handed to. It answers a new copy made of plain data and hands what it was given to nothing, and `copied` in ui.ts
// clones a caller's list with it before reading the list (coordinator decision of 12 December, after review round 12).
// A clone handed on to VS Code is still a caller's value by its type, so the rule finds it there.
const cloning = checker.resolveName("structuredClone", undefined, ts.SymbolFlags.Value, false)?.declarations ?? []

// Whether a value of this type carries only what it was built of: text and other values, a brand, a function, VS Code's
// own objects (a tree's entries are VS Code's to hand back, not to show), and lists, promises, library objects and
// object literals made of such values. A type of the extension's own, a generic one and `any` are a caller's.
function built(type: ts.Type, seen = new Set<ts.Type>()): boolean {
  if (seen.has(type)) return true
  seen.add(type)
  if (brandedHere(type)) return true
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Instantiable)) return false
  if (type.isUnionOrIntersection()) return type.types.every((part) => built(part, seen))
  if (!(type.flags & ts.TypeFlags.Object)) return true
  if (checker.isArrayType(type) || checker.isTupleType(type))
    return checker.getTypeArguments(type as ts.TypeReference).every((part) => built(part, seen))
  if (type.getCallSignatures().length > 0) return true
  const symbol = type.getSymbol()
  const declarations = symbol?.declarations ?? []
  // VS Code's own promise holds what it is given.
  if (declarations.some(fromVscode) && symbol?.name === "Thenable")
    return checker.getTypeArguments(type as ts.TypeReference).every((part) => built(part, seen))
  if (declarations.some(fromVscode)) return true
  if (declarations.some(fromLibrary)) {
    const parts =
      (type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference
        ? checker.getTypeArguments(type as ts.TypeReference)
        : []
    const index = type.getStringIndexType()
    return parts.every((part) => built(part, seen)) && (index === undefined || built(index, seen))
  }
  if (!symbol || !(symbol.flags & ts.SymbolFlags.ObjectLiteral)) return false
  return type.getProperties().every((property) => built(checker.getTypeOfSymbol(property), seen))
}

function diagnostics(file: string) {
  return program
    .getSemanticDiagnostics(program.getSourceFile(file)!)
    .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"))
}

test.each(rows.map((row, index) => ({ ...row, index })))("the guard finds $name", (row) => {
  const file = rowFile(row.index)
  // A row that no longer compiles is not read as finding what it should; a suppressed one is its own row.
  if (!row.found.some((found) => found.startsWith("directive:"))) expect(diagnostics(file)).toEqual([])
  expect(guard(program.getSourceFile(file)!)).toEqual([...row.found])
})

test.each(typecheck.map((row, index) => ({ ...row, index })))("the typecheck refuses $name", (row) => {
  const said = diagnostics(typecheckFile(row.index))
  if (!row.refused) return expect(said).toEqual([])
  expect(said.length).toBeGreaterThan(0)
  // The refusal is the brand's: raw text is not a `Shown`, a `Notice` or a `Posted`.
  expect(said.join("\n")).toMatch(/Shown|Notice|Posted|"orbit\.chat\.focus"/)
})

test.each(fixtures)("the guard finds the probe file $file", (fixture) => {
  const file = fixtureFile(fixture.file)
  // Each is a file the extension's own typecheck compiles, so a shape that stops compiling is not read as found.
  expect(diagnostics(file)).toEqual([])
  expect(guard(program.getSourceFile(file)!)).toEqual([...fixture.found])
})

test.each(refused)("the typecheck refuses each shape of the probe file $file", (row) => {
  // The file compiles clean only while each of its directives holds an error.
  expect(diagnostics(fixtureFile(row.file))).toEqual([])
  const source = program.getSourceFile(strippedFile(row.file))!
  const failed = program.getSemanticDiagnostics(source).map((diagnostic) => ({
    line: source.getLineAndCharacterOfPosition(diagnostic.start!).line,
    said: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
  }))
  const expected = source.text.split("\n").flatMap((text, line) => (text.includes("expected error:") ? [line + 1] : []))
  expect(expected).toHaveLength(row.lines)
  expect([...new Set(failed.map((item) => item.line))]).toEqual(expected)
  // Each is refused for the brand: raw text is not a `Shown`, and nothing but `shownMessage`'s answer is a `Posted`.
  for (const line of expected)
    expect(
      failed
        .filter((item) => item.line === line)
        .map((item) => item.said)
        .join("\n"),
    ).toMatch(/Shown|Posted/)
})

// Addendum mutation: spread the caller's item into the quick pick (`choice` answers `{ ...item, label: item.label, … }`),
// or hand VS Code the caller's items or options again (`showQuickPick(items, options)`), and this row names it.
test("ui.ts hands VS Code no object but those it builds", () => {
  expect(whole(program.getSourceFile(ui)!)).toEqual([])
})

test.each(wholes)("the whole rule finds the shapes of $file", (row) => {
  const file = fixtureFile(row.file)
  expect(diagnostics(file)).toEqual([])
  expect(whole(program.getSourceFile(file)!)).toEqual([...row.found])
})

// Decision mutation: export a raw-string overload from ui.ts (`export function warn(message: string)` before the
// branded one), and this row names `warn(message)`, and the typecheck rows of `warn` compile.
test("ui.ts takes text only as Shown, Notice or Posted, but for the values VS Code does not show", () => {
  const found = surface()
  expect(found.filter((at) => !uiHidden.has(at))).toEqual([])
  // Every value listed as not shown is one ui.ts takes, so the list cannot go stale.
  expect([...uiHidden].filter((at) => !found.includes(at))).toEqual([])
})

test("no file of the extension but ui.ts hands text to VS Code", () => {
  const found = extensionFiles(program.getRootFileNames())
    .filter((name) => name !== ui)
    .flatMap((name) =>
      guard(program.getSourceFile(name)!).map((finding) => `${name.slice(root.length + 5)}: ${finding}`),
    )
  expect(found).toEqual([])
})

// The guard reads ui.ts too, and finds there every kind of sink the decision lists, so a guard that stops finding one
// fails here.
test("the guard finds every sink ui.ts wraps", () => {
  expect([...new Set(guard(program.getSourceFile(ui)!))].sort()).toEqual(
    [
      "call:FileNotFound",
      "call:NoPermissions",
      "call:TreeItem",
      "call:appendLine",
      "call:createOutputChannel",
      "call:createTerminal",
      "call:createTreeView",
      "call:createWebviewPanel",
      "call:executeCommand",
      "call:openTextDocument",
      "call:postMessage",
      "call:registerFileSystemProvider",
      "call:showErrorMessage",
      "call:showInformationMessage",
      "call:showInputBox",
      "call:showQuickPick",
      "call:showWarningMessage",
      "provider:getTreeItem",
      "provider:readDirectory",
      "write:description",
      "write:html",
      "write:message",
      "write:name",
      "write:text",
      "write:title",
      "write:tooltip",
    ].sort(),
  )
})

// The sweep of review round 9: every member of a type `hidden` leaves out whole that takes text, read from VS Code's own
// declarations, is one `exempt` gives a reason for. Mutation: put `Terminal` back in `hidden`, and this row names
// `Terminal.sendText(text)`; a VS Code update that adds such a member fails it too.
test("each type the guard leaves out whole takes text only where it names a thing VS Code looks up", () => {
  const entire = new Set([...hidden].filter((entry) => /^\w+$/.test(entry)))
  const declared: Array<ts.ClassDeclaration | ts.InterfaceDeclaration> = []
  const visit = (node: ts.Node) => {
    if ((ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node)) && node.name && entire.has(node.name.text))
      declared.push(node)
    ts.forEachChild(node, visit)
  }
  program.getSourceFiles().filter(fromVscode).forEach(visit)
  // Each whole type is one VS Code declares, so the list cannot go stale.
  expect(new Set(declared.map((declaration) => declaration.name!.text))).toEqual(entire)
  const found = declared.flatMap((declaration) =>
    declaration.members
      .filter(
        (entry) => !(ts.getCombinedModifierFlags(entry) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)),
      )
      .flatMap((entry) => {
        const name = `${declaration.name!.text}.${ts.isConstructorDeclaration(entry) ? "constructor" : entry.name?.getText()}`
        if (isCallable(entry))
          return entry.parameters
            .filter((parameter) => {
              const type = checker.getTypeAtLocation(parameter)
              return takes(parameter.dotDotDotToken ? elementOf(type) : type)
            })
            .map((parameter) => `${name}(${parameter.name.getText()})`)
        return writable(entry) && takes(checker.getTypeAtLocation(entry)) ? [name] : []
      }),
  )
  expect([...new Set(found)].sort()).toEqual(Object.keys(exempt).sort())
})

// Every value ui.ts hands VS Code, at run time (coordinator addendum of 12 December, after review round 8). Each function
// of ui.ts is given written-out text where its type names a field, in objects made before the call that also carry, as
// raw text, properties VS Code reads that the type does not name (a quick pick item's `iconPath`, `kind`, `picked` and
// `alwaysShow`, a quick pick's `matchOnDetail`, an input box's `password`, a terminal's `color`, `iconPath` and
// `hideFromUser`, a button's own key). A stand-in VS Code records every value it is called with or has written into
// it, and every string in them must be one the escape leaves as it is. Mutations: spread the caller's item into the
// quick pick, or hand VS Code the caller's items, options, buttons or terminal options as they are, and the raw text
// reaches it; drop a named field (`detail`, a button's `tooltip`, `value`, `message`), and it is missing; give a button
// another icon, or answer `pickMany` with only the first item picked, and the items differ.
test("ui.ts hands VS Code only the fields its types name, each written out", async () => {
  const handed: unknown[] = []
  const stand = (named: Record<string, unknown> = {}): unknown =>
    new Proxy(function () {}, {
      get: (_, key) => {
        if (typeof key === "symbol" || key === "then") return undefined
        return Object.hasOwn(named, key) ? named[key] : stand()
      },
      set: (_, __, value) => (handed.push(value), true),
      apply: (_, __, args) => (handed.push(args), stand()),
      construct: (_, args) => (handed.push(args), stand() as object),
    })
  const providers: Array<{ getTreeItem?(entry: string): unknown; stat?(uri: unknown): unknown }> = []
  // What the quick picks, input boxes and terminals were made with.
  const made: unknown[] = []
  // VS Code answers a quick pick and a dialog with items it was given: the second item (the second and the first when
  // many are picked, so each answer maps back by its own place), and the last button.
  const window = stand({
    showQuickPick: async (items: unknown[], options: { canPickMany?: boolean }) => {
      handed.push(items, options)
      made.push(items, options)
      return options.canPickMany ? [items[1], items[0]] : items[1]
    },
    showInputBox: async (options: unknown) => (handed.push(options), made.push(options), undefined),
    createTerminal: (options: unknown) => (handed.push(options), made.push(options), stand()),
    showWarningMessage: async (...args: unknown[]) => (handed.push(args), args.at(-1)),
    createTreeView: (id: string, options: { treeDataProvider: (typeof providers)[number] }) => {
      handed.push(id, options)
      providers.push(options.treeDataProvider)
      return stand()
    },
  })
  const workspace = stand({
    registerFileSystemProvider: (scheme: string, provider: (typeof providers)[number]) => {
      handed.push(scheme)
      providers.push(provider)
      return stand()
    },
  })
  // A real icon, so the row can read which one a quick pick item's button names.
  class Icon {
    constructor(readonly id: string) {}
  }
  mock.module("vscode", () => ({ default: stand({ window, workspace, ThemeIcon: Icon }) }))
  const wrappers = await import("../src/ui")
  const raw = "raw\u001b]0;x\u0007‮"
  const said = (text: string) => shown(`${text}\u001b[2K\u009b`)
  const some = () => stand() as never

  const item = (label: string) => ({
    label: said(label),
    description: said("description"),
    detail: said("detail"),
    buttons: [{ icon: "gear", tooltip: said("button tooltip") }],
    id: label,
    iconPath: raw,
    kind: raw,
    picked: raw,
    alwaysShow: raw,
  })
  const items = [item("one"), item("two")]
  const picking = { title: said("title"), placeHolder: said("placeholder"), ignoreFocusOut: true, matchOnDetail: raw }
  expect(await wrappers.pick(items, picking)).toBe(items[1])
  const many = await wrappers.pickMany(items, picking)
  expect(many).toHaveLength(2)
  expect(many?.[0]).toBe(items[1])
  expect(many?.[1]).toBe(items[0])
  expect(await wrappers.choose([said("Yes"), said("No")], picking)).toBe(said("No"))
  const restore = { title: said("Restore"), isCloseAffordance: false, own: raw }
  const later = { title: said("Not now"), isCloseAffordance: true, own: raw }
  expect(await wrappers.dialog(said("question"), shown(`detail\n${raw}`, "lines"), restore, later)).toBe(later)
  await wrappers.warn(noticeText(raw), said("Open"))
  await wrappers.inform(noticeText(raw), said("Open"))
  await wrappers.fail(noticeText(raw))
  const box = {
    title: said("title"),
    prompt: said("prompt"),
    placeHolder: said("placeholder"),
    value: said("value"),
    ignoreFocusOut: true,
    validateInput: () => said("invalid"),
    password: raw,
    valueSelection: raw,
  }
  await wrappers.input(box)
  const opening = {
    name: said("name"),
    shellPath: "/bin/orb",
    shellArgs: ["flow", "watch"],
    cwd: "/folder",
    env: { PWD: "/folder" },
    location: 2,
    message: said("terminal message"),
    color: raw,
    iconPath: raw,
    hideFromUser: raw,
  }
  wrappers.terminal(opening)
  await wrappers.document(shown(`document\n${raw}`, "lines"), "markdown")
  wrappers.line(wrappers.outputChannel(said("channel")), shown(`line\n${raw}`, "lines"))
  const status = wrappers.statusItem(100, said("status"), "orbit.open")
  wrappers.statusText(status, said("text"))
  wrappers.statusTooltip(status, said("tooltip"))
  wrappers.keep(some(), status)
  wrappers.panelTitle(wrappers.panel(said("panel"), some()), said("retitled"))
  wrappers.viewDescription(some(), said("view"))
  wrappers.attach(stand({ cspSource: "csp", asWebviewUri: () => "resource" }) as never, some(), "editor")
  wrappers.blank(some())
  await wrappers.post(some(), shownMessage({ type: "title", title: raw }))
  await wrappers.diff(some(), some(), said("diff"), 1)
  await wrappers.changes(said("changes"), [])
  await wrappers.run("orbit.chat.focus")
  await wrappers.setContext("orbit.untrusted", true)
  wrappers.environment(some(), said("environment"))
  const entry = {
    label: said("entry"),
    expandable: true,
    id: "run",
    description: said("description"),
    tooltip: said("tooltip"),
    context: "run-waiting",
    icon: "gear",
    own: raw,
  }
  wrappers.trees(some(), ["orbit.runs"], { onDidChange: some(), item: () => entry, children: async () => [] })
  providers[0].getTreeItem!("run")
  wrappers.treeText(some(), said("description"), said("message"))
  wrappers.reviewFiles("orbit-review", { readFile: () => undefined, folder: () => false, writeFile: async () => {} })
  expect(() => providers[1].stat!({ path: "/missing", toString: () => raw })).toThrow()

  const strings: string[] = []
  const walk = (value: unknown): void => {
    if (typeof value === "string") return void strings.push(value)
    if (Array.isArray(value)) return value.forEach(walk)
    if (typeof value === "object" && value !== null) Object.values(value).forEach(walk)
  }
  handed.forEach(walk)
  // Every string VS Code got is one the escape leaves as it is, so nothing raw got through.
  expect(strings.filter((text) => shown(text, "lines") !== text)).toEqual([])
  // The quick picks, the input box and the terminal got each field their types name, and nothing more.
  const asked = { title: said("title"), placeHolder: said("placeholder"), ignoreFocusOut: true }
  const choices = items.map((entry) => ({
    label: entry.label,
    description: said("description"),
    detail: said("detail"),
    buttons: [{ iconPath: new Icon("gear"), tooltip: said("button tooltip") }],
  }))
  expect(made).toEqual([
    choices,
    asked,
    choices,
    { ...asked, canPickMany: true },
    [said("Yes"), said("No")],
    asked,
    {
      title: said("title"),
      prompt: said("prompt"),
      placeHolder: said("placeholder"),
      value: said("value"),
      ignoreFocusOut: true,
      validateInput: expect.any(Function),
    },
    {
      name: said("name"),
      shellPath: "/bin/orb",
      shellArgs: ["flow", "watch"],
      cwd: "/folder",
      env: { PWD: "/folder" },
      location: 2,
      message: said("terminal message"),
    },
  ])
  // The input box's validation answers what the caller's does, through the check.
  expect((made[6] as { validateInput(text: string): unknown }).validateInput("typed")).toBe(said("invalid"))
})

// The run-time half of every function of ui.ts (coordinator decision of 12 December, after review round 10). The types
// stop a mistake, but not code that casts, patches or changes an object after it was made, so each function checks the
// text it hands VS Code itself. The same calls run twice against a stand-in VS Code: once with text the escapes wrote
// out, and once with the same text raw, past the types (`as never`), as such code would hand it over. VS Code must get
// the same strings both times, and the log must name, in the raw run only, every field the types of ui.ts brand (read
// from ui.ts by the surface walker, so a function added without the check fails here). Mutations: hand VS Code one
// field without `out` (`title: options.title` in `picking`), and the raw run sends raw text and the log misses that
// field; check a field with the wrong shape (`"lines"` for a quick pick's label), and the two runs differ; make
// `outNotice` the identity, and a notification's raw link reaches VS Code; compare `noticeText(text)` with the text
// itself, which is not idempotent, and the written-out run logs every notification; send what the check made of a
// raw notification with its backslashes taken out, and a backslash the text held before a bracket is lost.
test("each function of ui.ts writes out raw text that gets past its types, and names the field in the log", async () => {
  const raw = (text: string) => `${text} \\[x](command:y) [y](command:z)\u001b]0;x\u0007\u009b‮\nsecond`
  const run = async (say: (text: string, shape?: "lines" | "notice") => never) => {
    const handed: unknown[] = []
    const logged: string[] = []
    const providers: Array<{ getTreeItem(entry: string): unknown }> = []
    const stand = (named: Record<string, unknown> = {}): unknown =>
      new Proxy(function () {}, {
        get: (_, key) => {
          if (typeof key === "symbol" || key === "then") return undefined
          return Object.hasOwn(named, key) ? named[key] : stand()
        },
        set: (_, __, value) => (handed.push(value), true),
        apply: (_, __, args) => (handed.push(args), stand()),
        construct: (_, args) => (handed.push(args), stand() as object),
      })
    const window = stand({
      showQuickPick: async (items: unknown[], options: { canPickMany?: boolean }) => {
        handed.push(items, options)
        return options.canPickMany ? [items[1]] : items[1]
      },
      showInputBox: async (options: { validateInput(text: string): unknown }) => {
        handed.push(options, options.validateInput("typed"))
        return undefined
      },
      showWarningMessage: async (...args: unknown[]) => (handed.push(args), args.at(-1)),
      createOutputChannel: (name: unknown) => {
        handed.push(name)
        return { appendLine: (text: string) => logged.push(text) }
      },
      createTreeView: (_: string, options: { treeDataProvider: (typeof providers)[number] }) => {
        providers.push(options.treeDataProvider)
        return stand()
      },
    })
    class Icon {
      constructor(readonly id: string) {}
    }
    mock.module("vscode", () => ({ default: stand({ window, ThemeIcon: Icon }) }))
    const ui = await import("../src/ui")
    const some = () => stand() as never
    // The log the check reports to, made first.
    ui.outputChannel(shown("Orbit"))
    const item = (label: string) => ({
      label: say(label),
      description: say("description"),
      detail: say("detail"),
      buttons: [{ icon: "gear", tooltip: say("button tooltip") }],
    })
    const picking = { title: say("title"), placeHolder: say("placeholder") }
    await ui.pick([item("one"), item("two")], picking)
    await ui.pickMany([item("one"), item("two")], picking)
    await ui.choose([say("Yes"), say("No")], picking)
    await ui.dialog(say("question"), say("detail", "lines"), { title: say("Restore") }, { title: say("Not now") })
    await ui.inform(say("inform", "notice"), say("Open"))
    await ui.warn(say("warn", "notice"), say("Open"))
    await ui.fail(say("fail", "notice"), say("Open"))
    await ui.input({
      title: say("title"),
      prompt: say("prompt"),
      placeHolder: say("placeholder"),
      value: say("value"),
      validateInput: () => say("invalid"),
    })
    await ui.document(say("document", "lines"), "markdown")
    ui.terminal({ name: say("name"), shellPath: "/bin/orb", cwd: "/folder", env: {}, message: say("message") })
    ui.line(some(), say("line", "lines"))
    const status = ui.statusItem(100, say("status"), "orbit.open")
    ui.statusText(status, say("text"))
    ui.statusTooltip(status, say("tooltip"))
    ui.panelTitle(ui.panel(say("panel"), some()), say("retitled"))
    ui.viewDescription(some(), say("view"))
    await ui.diff(some(), some(), say("diff"), 1)
    await ui.changes(say("changes"), [])
    ui.environment(some(), say("environment"))
    const entry = { label: say("entry"), expandable: true, description: say("about"), tooltip: say("tip", "lines") }
    ui.trees(some(), ["orbit.runs"], { onDidChange: some(), item: () => entry, children: async () => [] })
    providers[0].getTreeItem("run")
    ui.treeText(some(), say("description"), say("message"))
    // Made last, so the check of its own name reports to the log made first.
    ui.outputChannel(say("channel"))
    const strings: string[] = []
    const walk = (value: unknown): void => {
      if (typeof value === "string") return void strings.push(value)
      if (Array.isArray(value)) return value.forEach(walk)
      if (typeof value === "object" && value !== null) Object.values(value).forEach(walk)
    }
    handed.forEach(walk)
    return { strings, logged }
  }

  const clean = await run((text, shape) =>
    shape === "notice" ? (noticeText(raw(text)) as never) : (shown(raw(text), shape) as never),
  )
  const forged = await run((text) => raw(text) as never)
  expect(clean.strings.length).toBeGreaterThan(30)
  expect(forged.strings).toEqual(clean.strings)
  // Text the escapes wrote out passes untouched, so nothing is logged.
  expect(clean.logged).toEqual([])
  const named = forged.logged.map((text) => /^wrote out text in (.+) that was handed over unescaped$/.exec(text)?.[1])
  expect([...new Set(named)].sort()).toEqual(
    surface("shown")
      .filter((at) => at !== "post(message)")
      .sort(),
  )
})

// A value that is not a string at all past the types, such as a tree item's label object (`{ label, highlights }`, which
// VS Code would draw from its own `label`), reaches VS Code as the string it reads as, written out. Mutation: hand the
// escape the value itself (`shown(text, shape)` in `out`), and it throws on an object.
test("ui.ts hands VS Code a string even for a value past the types that is not one", async () => {
  const logged: string[] = []
  const set: unknown[] = []
  mock.module("vscode", () => ({
    default: { window: { createOutputChannel: () => ({ appendLine: (text: string) => logged.push(text) }) } },
  }))
  const ui = await import("../src/ui")
  ui.outputChannel(shown("Orbit"))
  const item = new Proxy({}, { set: (_, __, value) => (set.push(value), true) })
  ui.statusText(item as never, { label: "raw\u001b]0;x\u0007‮", highlights: [] } as never)
  expect(set).toEqual(["[object Object]"])
  expect(logged).toEqual(["wrote out text in statusText(text) that was handed over unescaped"])
})

// The run-time half for the values of ui.ts whose type is not text (review round 11): the page's layout, a command, a
// context key, a flag, a number, an enum. Their types close them to a few values, so neither the brand nor the surface
// row counted them as text, and a cast (`text as "editor"`) carried raw text past `out` into the page's HTML. Each is now
// checked where it is handed over, by `known` or `number`, which hand it on only when it is one its type allows. One row
// per such value, by the path the surface walker reads it at (the row below fails when ui.ts takes one this table has
// no row for, or the table names one it no longer takes): called once with an allowed value, which nothing logs, and
// once with markup, ESC, BEL and U+202E past the type, which VS Code never gets and the log names. Mutations:
// interpolate `layout` into the page again, hand `executeCommand` the command as given, or drop the check of one flag,
// and that row fails.
const hostile = '"><img src=x onerror=alert(1)>\u001b]0;x\u0007‮'
const load = () => import("../src/ui")
type Wrappers = Awaited<ReturnType<typeof load>>
type Providers = Array<{ getTreeItem?(entry: string): unknown; stat?(uri: unknown): unknown }>
const closed: ReadonlyArray<{
  at: string
  allowed: unknown
  // Whether VS Code gets the allowed value as it is, or only in what it decides (a tree item's state, a file's type)
  // or makes (the page, which `page` reads).
  reaches: boolean
  call(ui: Wrappers, value: never, providers: Providers): unknown
  page?: string
}> = [
  {
    at: "dialog(buttons)[].isCloseAffordance",
    allowed: true,
    reaches: true,
    call: (ui, value) =>
      ui.dialog(shown("question"), shown("detail"), { title: shown("Not now"), isCloseAffordance: value }),
  },
  {
    at: "pick(options).ignoreFocusOut",
    allowed: true,
    reaches: true,
    call: (ui, value) => ui.pick([{ label: shown("one") }], { ignoreFocusOut: value }),
  },
  {
    at: "pickMany(options).ignoreFocusOut",
    allowed: true,
    reaches: true,
    call: (ui, value) => ui.pickMany([{ label: shown("one") }], { ignoreFocusOut: value }),
  },
  {
    at: "choose(options).ignoreFocusOut",
    allowed: true,
    reaches: true,
    call: (ui, value) => ui.choose([shown("one")], { ignoreFocusOut: value }),
  },
  {
    at: "input(options).ignoreFocusOut",
    allowed: true,
    reaches: true,
    call: (ui, value) => ui.input({ ignoreFocusOut: value }),
  },
  {
    at: "terminal(options).location",
    allowed: 2,
    reaches: true,
    call: (ui, value) =>
      ui.terminal({ name: shown("Orbit"), shellPath: "/bin/orb", cwd: "/folder", env: {}, location: value }),
  },
  {
    at: "statusItem(priority)",
    allowed: 100,
    reaches: true,
    call: (ui, value) => ui.statusItem(value, shown("Orbit"), "orbit.open"),
  },
  {
    at: "attach(layout)",
    allowed: "editor",
    reaches: false,
    call: (ui, value) =>
      ui.attach(stub({ cspSource: "csp", asWebviewUri: () => "resource" }) as never, stub() as never, value),
    // The page names only a layout it knows: the side bar's in place of anything else.
    page: '<body class="sidebar">',
  },
  {
    at: "diff(column)",
    allowed: 1,
    reaches: true,
    call: (ui, value) => ui.diff(stub() as never, stub() as never, shown("diff"), value),
  },
  { at: "run(command)", allowed: "orbit.chat.focus", reaches: true, call: (ui, value) => ui.run(value) },
  { at: "setContext(key)", allowed: "orbit.untrusted", reaches: true, call: (ui, value) => ui.setContext(value, true) },
  {
    at: "setContext(value)",
    allowed: false,
    reaches: true,
    call: (ui, value) => ui.setContext("orbit.untrusted", value),
  },
  {
    at: "trees(source).item().expandable",
    allowed: true,
    reaches: false,
    call: (ui, value, providers) => {
      const entry = { label: shown("run"), expandable: value }
      ui.trees(stub() as never, ["orbit.runs"], {
        onDidChange: stub() as never,
        item: () => entry,
        children: async () => [],
      })
      return providers[0].getTreeItem!("run")
    },
  },
  {
    at: "reviewFiles(source).folder()",
    allowed: true,
    reaches: false,
    call: (ui, value, providers) => {
      ui.reviewFiles("orbit-review", { readFile: () => undefined, folder: () => value, writeFile: async () => {} })
      const stat = () => providers[0].stat!({ path: "/folder", toString: () => "orbit-review:/folder" })
      // A folder answer that is not a flag is not a folder: the file is not found.
      if (value === true) return stat()
      expect(stat).toThrow()
    },
  },
]

// A stand-in VS Code: every value it is called with, constructed with or has written into it is recorded in `given`.
let given: unknown[] = []
function stub(named: Record<string, unknown> = {}): unknown {
  return new Proxy(function () {}, {
    get: (_, key) => {
      if (typeof key === "symbol" || key === "then") return undefined
      return Object.hasOwn(named, key) ? named[key] : stub()
    },
    set: (_, __, value) => (given.push(value), true),
    apply: (_, __, args) => (given.push(args), stub()),
    construct: (_, args) => (given.push(args), stub() as object),
  })
}

test("each value of ui.ts whose type is not text has a row of its own", () => {
  expect(closed.map((row) => row.at).sort()).toEqual([...new Set(surface("closed"))].sort())
})

test.each(closed)("ui.ts hands VS Code $at only as a value its type allows", async (row) => {
  const run = async (value: unknown) => {
    given = []
    const logged: string[] = []
    const providers: Providers = []
    const window = stub({
      createOutputChannel: () => ({ appendLine: (text: string) => logged.push(text) }),
      createTreeView: (_: string, options: { treeDataProvider: Providers[number] }) => {
        providers.push(options.treeDataProvider)
        return stub()
      },
    })
    const workspace = stub({
      registerFileSystemProvider: (_: string, provider: Providers[number]) => (providers.push(provider), stub()),
    })
    mock.module("vscode", () => ({ default: stub({ window, workspace }) }))
    const ui = await load()
    ui.outputChannel(shown("Orbit"))
    await row.call(ui, value as never, providers)
    const leaves: unknown[] = []
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) return value.forEach(walk)
      if (typeof value === "object" && value !== null) return Object.values(value).forEach(walk)
      leaves.push(value)
    }
    given.forEach(walk)
    return { leaves, logged }
  }

  const allowed = await run(row.allowed)
  expect(allowed.logged).toEqual([])
  if (row.reaches) expect(allowed.leaves).toContain(row.allowed)
  const forged = await run(hostile)
  // Nothing VS Code got holds the value given, or any part of it.
  expect(forged.leaves.filter((leaf) => typeof leaf === "string" && /onerror|\u001b|‮/.test(leaf))).toEqual([])
  expect(forged.logged).toEqual([`dropped the value in ${row.at}, which is not one its type allows`])
  if (row.page) {
    expect(allowed.leaves.filter((leaf) => typeof leaf === "string" && leaf.includes("<body"))).toEqual([
      expect.stringContaining(`<body class="${row.allowed}">`),
    ])
    expect(forged.leaves.filter((leaf) => typeof leaf === "string" && leaf.includes("<body"))).toEqual([
      expect.stringContaining(row.page),
    ])
  }
})

// Every kind of message the chat webview gets, at run time (coordinator addendum of 12 December, after review round 9).
// `post` hands VS Code what `checkedMessage` makes of the `Posted`'s own `sent()`: for a message `shownMessage` wrote,
// that message as it is, with nothing logged. The table has one message of each kind, with raw text in every string it
// holds, and the typecheck fails when a kind is added without one. Mutations: post the instance itself
// (`postMessage(message)`), and VS Code gets an object without the message; let `shownMessage` keep a string as it is,
// and raw text reaches it; drop `Object.freeze(this)` from the constructor, and an assignment onto a `Posted` passes;
// let `sent()` answer the message it holds, and one made past the private constructor sends raw text.
test("post hands the webview every kind of message as Posted wrote it out", async () => {
  const logged: string[] = []
  mock.module("vscode", () => ({
    default: { window: { createOutputChannel: () => ({ appendLine: (text: string) => logged.push(text) }) } },
  }))
  const wrappers = await import("../src/ui")
  wrappers.outputChannel(shown("Orbit"))
  const raw = "raw\u001b]0;x\u0007\u009b‮"
  const messages: { [K in ToView["type"]]: Extract<ToView, { type: K }> } = {
    item: {
      type: "item",
      item: { type: "tool", id: raw, name: raw, status: "error", input: { command: raw, list: [raw] }, error: raw },
    },
    remove: { type: "remove", id: raw },
    busy: { type: "busy", busy: true },
    connection: { type: "connection", state: "lost" },
    history: { type: "history", failed: true },
    reset: { type: "reset" },
    models: { type: "models", models: [{ providerID: raw, id: raw, name: raw }], selected: raw },
    status: { type: "status", text: raw },
    setup: { type: "setup", checks: [{ ok: false, text: raw }] },
    workspace: { type: "workspace", workspace: { folder: raw, file: raw, problems: { file: raw, count: 1 } } },
    mode: { type: "mode", view: { mode: "plan", available: ["default", "plan"], allowBypass: false } },
    title: { type: "title", title: raw },
    plan: { type: "plan", todos: [{ content: raw, status: "pending" }] },
    trust: {
      type: "trust",
      trust: { directory: raw, opened: raw, persistent: false, summary: raw, held: [{ name: raw, kinds: raw }] },
    },
  }
  const sent: unknown[] = []
  const webview = { postMessage: async (message: unknown) => (sent.push(message), true) } as never
  const posted = Object.values(messages).map((message) => shownMessage(message))
  await Promise.all(posted.map((message) => wrappers.post(webview, message)))
  expect(sent).toStrictEqual(posted.map((message) => message.sent()))
  expect(sent.map((message) => (message as { type: string }).type)).toEqual(Object.keys(messages))
  const strings: string[] = []
  const walk = (value: unknown): void => {
    if (typeof value === "string") return void strings.push(value)
    if (Array.isArray(value)) return value.forEach(walk)
    if (typeof value === "object" && value !== null) Object.values(value).forEach(walk)
  }
  sent.forEach(walk)
  expect(strings.filter((text) => text.includes("raw"))).toHaveLength(22)
  expect(strings.filter((text) => shown(text, "lines") !== text || /[\u001b\u009b‮]/.test(text))).toEqual([])
  // The check is the identity on what shownMessage wrote: it changes nothing and logs nothing.
  expect(logged).toEqual([])

  // Past the typecheck: a field or a `sent` assigned onto a Posted throws, as the instance is frozen, and a spread of
  // one has no `sent` to call.
  const title = posted[Object.keys(messages).indexOf("title")]
  expect(() => Object.assign(title, { title: raw })).toThrow(TypeError)
  expect(() => Object.assign(title, { sent: () => ({ type: "title", title: raw }) })).toThrow(TypeError)
  expect(() => wrappers.post(webview, { ...title } as never)).toThrow(TypeError)
  // Nor can the class take a member of its own, such as a static that would stand in for shownMessage.
  expect(() => Object.defineProperty(Posted, "made", { value: () => title })).toThrow(TypeError)
  // A Posted made past its private constructor, with raw text: `sent()` answers a frozen copy, written out.
  const made = new (Posted as unknown as new (message: ToView) => Posted)({ type: "title", title: raw })
  expect<unknown>(made.sent()).toStrictEqual({ type: "title", title: shown(raw, "lines") })
  expect(Object.isFrozen(made.sent())).toBe(true)
  await wrappers.post(webview, made)
  expect(sent.at(-1)).toStrictEqual({ type: "title", title: shown(raw, "lines") })
  expect(logged).toEqual([])
  // What a Posted answers past the types that is not plain data is not sent: VS Code serialises a post, and a `toJSON`
  // would answer raw text there. A function fails the structured clone the check walks, so the post is refused and the
  // log says so. Mutation: walk the message itself, not its clone, and the `toJSON` reaches VS Code.
  const answered = { type: "title", title: "fine", toJSON: () => ({ type: "title", title: raw }) }
  expect(wrappers.post(webview, { sent: () => answered } as never)).toBeUndefined()
  expect(sent).toHaveLength(Object.keys(messages).length + 1)
  expect(logged).toEqual(["refused the value in post(message), which is not plain data"])
})

// What the copy keeps as it is, and when it is made. The row above compares what `post` sends with what `sent()`
// answers, both made by the same copy, so it cannot see a value the copy loses. A tool's input is the model's JSON, so it
// holds numbers, booleans and null, and each reaches the webview as it is. A `Posted` holds the message as
// `shownMessage` wrote it, so a change the caller makes to its own object afterwards reaches nothing. Mutations: drop
// `typeof value === "number"` from `deep`, and the numbers are lost; drop `value === null`, and the null throws; let
// the static block hand the constructor the message itself (`new Posted(message)`), and the later change is sent.
test("a Posted keeps numbers, booleans and null, and sends the message as shownMessage wrote it", async () => {
  mock.module("vscode", () => ({ default: { window: {} } }))
  const ui = await import("../src/ui")
  const sent: unknown[] = []
  const webview = { postMessage: async (message: unknown) => (sent.push(message), true) } as never
  const input = { offset: 0, limit: 2.5, all: false, filter: null, list: [1, true, null] }
  const tool = { type: "tool", id: "t", name: "read", status: "completed", input, exit: 0 } as const
  await ui.post(webview, shownMessage({ type: "item", item: tool }))
  expect(sent).toStrictEqual([{ type: "item", item: tool }])

  const title = { type: "title" as const, title: "first" }
  const posted = shownMessage(title)
  title.title = "second"
  await ui.post(webview, posted)
  expect(sent.at(-1)).toStrictEqual({ type: "title", title: "first" })
})

// Review round 10's three shapes (fixture/shown-sinks/probe-10-sent.ts), which compile clean and which the round-9 guard
// read as clean (its `sent` rule finds them now), at run time (coordinator decision of 12 December, after review round
// 10). Each throws, since `sent()` answers a frozen copy and its prototype is frozen, and the post after it sends what
// shownMessage wrote.
// Then what the shape would have made, had it got past the freeze, reaches `post` as what a `Posted` answers (any code
// that gets past the types can hand it one): VS Code gets it written out, and the log names each field written out.
// Mutations: hand VS Code `message.sent()` without `checkedMessage`, and the raw text reaches it in every row; drop
// `Object.freeze` from `deep` or `Object.freeze(this.prototype)` from the static block, and the matching shape no
// longer throws (and `Object.freeze(this)` there, and the class takes a member, in the row above).
const tricks = [
  {
    name: "Object.assign onto the item sent() answers",
    trick: "assignItem",
    message: { type: "item", item: { type: "note", id: "n", text: "fine", tone: "muted" } },
    made: { type: "item", item: { type: "note", id: "n", text: "raw\u001b]0;x\u0007‮", tone: "muted" } },
    fields: [".item.text"],
  },
  {
    name: "a push onto the models sent() answers",
    trick: "pushModel",
    message: { type: "models", models: [{ providerID: "p", id: "m", name: "Model" }] },
    made: {
      type: "models",
      models: [
        { providerID: "p", id: "m", name: "Model" },
        { providerID: "raw\u001b]0;x\u0007‮", id: "raw\u001b]0;x\u0007‮", name: "raw\u001b]0;x\u0007‮" },
      ],
    },
    fields: [".models[1].providerID", ".models[1].id", ".models[1].name"],
  },
  {
    name: "a patch of Posted.prototype.sent",
    trick: "patchSent",
    message: { type: "title", title: "fine" },
    made: { type: "title", title: "raw\u001b]0;x\u0007‮" },
    fields: [".title"],
  },
] satisfies ReadonlyArray<{
  name: string
  trick: "assignItem" | "pushModel" | "patchSent"
  message: ToView
  made: ToView
  fields: string[]
}>

test.each(tricks)("post writes out what $name would send, and the shape throws", async (row) => {
  const logged: string[] = []
  mock.module("vscode", () => ({
    default: { window: { createOutputChannel: () => ({ appendLine: (text: string) => logged.push(text) }) } },
  }))
  const ui = await import("../src/ui")
  const probe = await import("./fixture/shown-sinks/probe-10-sent")
  ui.outputChannel(shown("Orbit"))
  const sent: unknown[] = []
  const webview = { postMessage: async (message: unknown) => (sent.push(message), true) } as never
  const posted = shownMessage(row.message)
  expect(() => probe[row.trick](posted, "raw\u001b]0;x\u0007‮")).toThrow(TypeError)
  await ui.post(webview, posted)
  expect(sent).toStrictEqual([shownMessage(row.message).sent()])
  expect(logged).toEqual([])
  await ui.post(webview, { sent: () => row.made } as never)
  expect(sent.at(-1)).toStrictEqual(shownMessage(row.made).sent())
  expect(sent.at(-1)).not.toStrictEqual(row.made)
  expect(logged).toEqual(
    row.fields.map((field) => `wrote out text in post(message)${field} that was handed over unescaped`),
  )
})

// Review round 12's shapes (fixture/shown-sinks/probe-12-map.ts): a list that brings its own iteration, by an own `map`
// set with `Object.assign`, a Proxy's `get` trap or a subclass of `Array`, handed to each function of ui.ts that reads a
// list. Each compiles clean, and the round-11 check read the list through its own `map`, so VS Code got what that `map`
// answered (raw text, or the raw list itself), and nothing was logged. The check now walks a structured clone of the
// list by its length and indexes (coordinator decision of 12 December, after review round 12): a list with a function
// of its own, or a Proxy, cannot be cloned, so VS Code is shown nothing of it and the log names the field; a subclass is
// cloned into a plain list of its entries, which VS Code gets written out. A list of IDs VS Code only looks up is read
// by its indexes as well. Mutations: walk the value itself through its own `map` (`value.map` in `deep`, `items.map` in
// `pick`, `pickMany` or `choose`, `item.buttons?.map` in `choice`, `ids.map` in `trees`), and that sink's rows hand VS
// Code raw text; walk it by its indexes but without the clone, and the own-`map` and Proxy rows show it instead of
// refusing it.
const mapped = (["ownMap", "trapped", "listed"] as const).flatMap((shape) =>
  (["posted", "chosen", "picked", "pickedMany", "buttoned", "viewed"] as const).map((sink) => ({ shape, sink })),
)
const mappedField = {
  posted: "post(message)",
  chosen: "choose(items)",
  picked: "pick(items)",
  pickedMany: "pickMany(items)",
  buttoned: "pick(items)",
  viewed: "",
}

test.each(mapped)("a list that brings its own iteration ($shape) gets no raw text through $sink", async (row) => {
  const raw = "raw\u001b]0;x\u0007‮"
  const logged: string[] = []
  const got: unknown[] = []
  class Icon {
    constructor(readonly id: string) {}
  }
  mock.module("vscode", () => ({
    default: {
      window: {
        createOutputChannel: () => ({ appendLine: (text: string) => logged.push(text) }),
        showQuickPick: async (items: unknown) => void got.push(items),
        createTreeView: (id: string) => (got.push(id), { view: id }),
      },
      ThemeIcon: Icon,
      Disposable: class {},
    },
  }))
  const ui = await import("../src/ui")
  const probe = await import("./fixture/shown-sinks/probe-12-map")
  ui.outputChannel(shown("Orbit"))
  const shape = probe[row.shape]
  const webview = { postMessage: async (message: unknown) => (got.push(message), true) } as never
  const answered = await {
    posted: () => probe.posted(webview, shape, raw),
    chosen: () => probe.chosen(shape, raw),
    picked: () => probe.picked(shape, raw),
    pickedMany: () => probe.pickedMany(shape, raw),
    buttoned: () => probe.buttoned(shape, raw),
    viewed: () => probe.viewed({ subscriptions: [] } as never, shape, raw),
  }[row.sink]()

  // Nothing VS Code got, or the caller got back, holds the raw text.
  expect(JSON.stringify([got, answered ?? null])).not.toMatch(/raw\\u001b|‮/)
  // A list with a function of its own or a Proxy is refused, and the log names it; a subclass is cloned.
  const refused = row.shape !== "listed" && row.sink !== "viewed"
  expect(logged).toEqual(refused ? [`refused the value in ${mappedField[row.sink]}, which is not plain data`] : [])
  const written = shown(raw, "lines")
  const one = { label: "one", description: undefined, detail: undefined, buttons: undefined }
  const expected = {
    posted: [{ type: "models", models: [{ providerID: written, id: written, name: written }] }],
    chosen: [["one"]],
    picked: [[one]],
    pickedMany: [[one]],
    buttoned: [[{ ...one, buttons: [{ iconPath: new Icon("gear"), tooltip: "tip" }] }]],
    viewed: ["orbit.runs"],
  }[row.sink]
  expect(got).toEqual(refused ? [] : expected)
  if (row.sink === "viewed") expect<unknown>(answered).toEqual([{ view: "orbit.runs" }])
})

// The review's file system answers a refused save with the reason written out, whatever the source's promise does: it
// is awaited by a promise of ui.ts's own, so a `catch` of the promise's own, which would answer the raw reason, is never
// asked (review round 12: a method of a value ui.ts was handed). Mutation: call `.catch` on the source's answer again,
// and VS Code gets the raw reason.
test("a refused save fails with its reason written out, whatever the source's promise answers to catch", async () => {
  const raw = "raw\u001b]0;x\u0007‮"
  const providers: Array<{ writeFile(uri: unknown, content: Uint8Array): Promise<void> }> = []
  mock.module("vscode", () => ({
    default: {
      EventEmitter: class {},
      workspace: {
        registerFileSystemProvider: (_: string, provider: (typeof providers)[number]) => providers.push(provider),
      },
    },
  }))
  const ui = await import("../src/ui")
  const answer = Object.assign(Promise.reject(new Error(`refused ${raw}`)), {
    catch: () => Promise.reject(new Error(`own ${raw}`)),
  })
  ui.reviewFiles("orbit-review", { readFile: () => undefined, folder: () => false, writeFile: () => answer })
  const failed = await providers[0].writeFile({ path: "/file" }, new Uint8Array()).then(
    () => undefined,
    (error: Error) => error.message,
  )
  expect(failed).toBe(shown(`refused ${raw}`))
})

// The check reads what it was handed once, by cloning it, and then reads only the clone (coordinator decision of 12
// December, after review round 12): a list whose entry is a getter that answers safe text the first time and raw text
// after reaches VS Code as the clone took it, and nothing is logged. Mutations: walk the message itself instead of its
// clone in `checked` (notify.ts), or read the caller's list instead of the clone in `pick`, `pickMany` or `choose`
// (ui.ts), and the entry is read twice, so VS Code gets the second answer written out and the log names it.
test.each(["posted", "chosen", "picked", "pickedMany"] as const)(
  "the check reads a list handed to %s once, from its clone",
  async (sink) => {
    const raw = "raw\u001b]0;x\u0007‮"
    const logged: string[] = []
    const got: unknown[] = []
    mock.module("vscode", () => ({
      default: {
        window: {
          createOutputChannel: () => ({ appendLine: (text: string) => logged.push(text) }),
          showQuickPick: async (items: unknown) => void got.push(items),
        },
      },
    }))
    const ui = await import("../src/ui")
    ui.outputChannel(shown("Orbit"))
    const reads = { count: 0 }
    // A list whose one entry answers `first` when it is read the first time, and `then` after.
    const once = <T>(first: T, then: unknown) =>
      Object.defineProperty([] as T[], 0, {
        enumerable: true,
        get: () => (reads.count++ === 0 ? first : then),
      })
    const model = { providerID: "a", id: "a", name: "a" }
    const one = { label: "one", description: undefined, detail: undefined, buttons: undefined }
    const webview = { postMessage: async (message: unknown) => (got.push(message), true) } as never
    const expected = await {
      posted: async () => {
        await ui.post(
          webview,
          shownMessage({ type: "models", models: once(model, { providerID: raw, id: raw, name: raw }) }),
        )
        return [{ type: "models", models: [model] }]
      },
      chosen: async () => {
        await ui.choose(once(shown("one"), raw), {})
        return [["one"]]
      },
      picked: async () => {
        await ui.pick(once({ label: shown("one") }, { label: raw }), {})
        return [[one]]
      },
      pickedMany: async () => {
        await ui.pickMany(once({ label: shown("one") }, { label: raw }), {})
        return [[one]]
      },
    }[sink]()

    expect(got).toEqual(expected)
    expect(logged).toEqual([])
    expect(reads.count).toBe(1)
  },
)
