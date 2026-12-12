import { expect, test } from "bun:test"
import path from "node:path"
import ts from "typescript"

// Class 9, by construction (clients-ux-21 part 5, coordinator decision of 12 December after review round 6). Every
// string the extension hands VS Code goes through one escape, `shown` (src/notify.ts), and `noticeText` and
// `shownMessage` built on it, which alone make the branded types `Shown`, `Notice` and `Posted`. One file, `src/ui.ts`,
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
//   any        an `any` or `never` value where a brand is expected
//   forge      a call outside notify.ts and ui.ts that answers a brand none of its values carried in
//   detached   a function of ui.ts that is not called where it is named
//   directive  a comment that turns the typecheck off
//   untyped    a call of a value typed `any`, which no type says is not VS Code's
// Only the text VS Code does not show is left out, in `hidden`, each with its reason. The webview's own code
// (src/webview) runs in the page and draws only what the posts give it, through `textContent`.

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
  // terminals, icons and colours it made and Orbit hands back.
  "Uri",
  "TextDocument",
  "Tab",
  "Terminal",
  "ThemeIcon",
  "ThemeColor",
])

// What a function of ui.ts takes that VS Code does not show: the same kinds as `hidden`, by the path to the value.
const uiHidden = new Set([
  "document(language)",
  "terminal(options).shellPath",
  "terminal(options).shellArgs[]",
  "terminal(options).cwd",
  "terminal(options).env",
  "statusItem(command)",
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
  // Every wrapper of ui.ts, used as it is meant to be.
  {
    name: "every wrapper with written-out text (control)",
    source: [
      'warn(noticeText(text), shown("Open"))',
      'inform(noticeText(text), shown("Open"))',
      "fail(noticeText(text))",
      'dialog(shown(text), shown(text, "lines"), { title: shown(a), isCloseAffordance: true })',
      "pick(items.map((i) => ({ label: shown(i.label), id: i.id })), { title: shown(text), placeHolder: shown(a) })",
      "pickMany(items.map((i) => ({ label: shown(i.label), description: shown(a), id: i.id })), {})",
      'choose([shown("Yes"), shown("No")], { title: shown(text) })',
      'input({ title: shown(text), prompt: shown(a), validateInput: (typed) => (typed ? undefined : shown("Enter a value")) })',
      'document(shown(text, "lines"), "markdown")',
      "terminal({ name: shown(text), shellPath: program, cwd: a, env: { PWD: a } }).show()",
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
    [...extensionFiles(config.fileNames), ...virtual.keys(), ...fixtures.map((fixture) => fixtureFile(fixture.file))],
    options,
    host,
  )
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

// A brand's key is a symbol notify.ts declares, written as a computed key of its type.
const brandedHere = (type: ts.Type) =>
  type
    .getProperties()
    .some((property) =>
      property.declarations?.some(
        (declaration) =>
          fileOf(declaration) === notify &&
          ts.isPropertySignature(declaration) &&
          ts.isComputedPropertyName(declaration.name),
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
      if (ts.isPropertyAccessExpression(node)) named(node, checker.getSymbolAtLocation(node.name))
      // A key the checker knows, as a literal or a union of them, names each member it can be. A VS Code object has no
      // index signature, so any other key does not compile, or reaches it only through `any` (widen).
      if (ts.isElementAccessExpression(node)) {
        const key = checker.getTypeAtLocation(node.argumentExpression)
        for (const literal of (key.isUnion() ? key.types : [key]).filter((part) => part.isStringLiteral()))
          named(node, checker.getTypeAtLocation(node.expression).getProperty((literal as ts.StringLiteralType).value))
      }
      if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
        const name = (node.propertyName ?? node.name).getText(file)
        named(node, checker.getTypeAtLocation(node.parent).getProperty(name))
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
      // any: an `any` or `never` value where a brand is expected.
      const type = checker.getTypeAtLocation(node)
      if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Never) && !ts.isParenthesizedExpression(node.parent)) {
        const contextual = checker.getContextualType(node)
        if (contextual && carries(contextual, false)) found.push(`any:${text(node)}`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  // directive: a comment that turns the typecheck off.
  for (const match of file.text.matchAll(/@ts-(?:ignore|expect-error|nocheck)/g)) found.push(`directive:${match[0]}`)
  return found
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
// as targets, not text.
function raw(type: ts.Type | undefined, at: string, seen = new Set<ts.Type>()): string[] {
  if (type === undefined || brandedHere(type)) return []
  if (type.isUnion()) return type.types.flatMap((part) => raw(part, at, seen))
  if (
    type.isStringLiteral() ||
    type.flags &
      (ts.TypeFlags.BooleanLike |
        ts.TypeFlags.NumberLike |
        ts.TypeFlags.Undefined |
        ts.TypeFlags.Void |
        ts.TypeFlags.Null |
        ts.TypeFlags.EnumLike)
  )
    return []
  if (type.flags & (ts.TypeFlags.String | ts.TypeFlags.TemplateLiteral | ts.TypeFlags.Any | ts.TypeFlags.Unknown))
    return [at]
  // An object is read once on each path, so a type that holds itself ends.
  if (seen.has(type)) return []
  seen = new Set([...seen, type])
  if (type.flags & ts.TypeFlags.TypeParameter) return raw(type.getConstraint(), at, seen)
  if (checker.isArrayType(type) || checker.isTupleType(type))
    return checker.getTypeArguments(type as ts.TypeReference).flatMap((part) => raw(part, `${at}[]`, seen))
  const calls = type.getCallSignatures()
  if (calls.length > 0) return calls.flatMap((signature) => raw(signature.getReturnType(), `${at}()`, seen))
  const symbol = type.getSymbol()
  if (symbol?.name === "Promise" || symbol?.name === "Thenable")
    return checker.getTypeArguments(type as ts.TypeReference).flatMap((part) => raw(part, at, seen))
  // A record of text, such as a terminal's environment.
  const index = type.getStringIndexType()
  if (index) return raw(index, at, seen).length > 0 ? [at] : []
  if ((symbol?.declarations ?? []).some(fromLibrary)) return []
  return [
    ...type.getProperties().flatMap((property) => {
      const declaration = property.declarations?.[0]
      const value = checker.getTypeOfSymbol(property)
      if (declaration && (ts.isMethodSignature(declaration) || ts.isMethodDeclaration(declaration)))
        return value
          .getCallSignatures()
          .flatMap((signature) => raw(signature.getReturnType(), `${at}.${property.name}()`, seen))
      return raw(value, `${at}.${property.name}`, seen)
    }),
  ]
}

function surface() {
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
        return raw(declared, `${exported.name}(${parameter.name})`).map((at) => (rest ? at.replace(/\[\]$/, "") : at))
      }),
    )
  })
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
