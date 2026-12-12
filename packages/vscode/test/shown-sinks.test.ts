import { expect, test } from "bun:test"
import path from "node:path"
import ts from "typescript"

// Class 9, for every string the extension hands to VS Code's own UI or to the chat webview (clients-ux-21 part 2,
// coordinator decision of 10 December after review round 2). Each goes through the one escape, `shown`
// (src/notify.ts), where it is handed over: `noticeText`, which is `shown` and the escape of link syntax, for a
// notification or Markdown, and `shownMessage`, which is `shown` on every string, for a webview post.
//
// The guard reads the extension host's files with TypeScript's own type checker, so what is a sink is decided by VS
// Code's types and not by a list of names (clients-ux-21 part 5, round 5): every call and constructor whose signature is
// VS Code's, every property of a VS Code object that is set, and every property of an object written where VS Code
// takes one, is a sink when its declared type can carry text (a string, `any`, or a VS Code object with such a
// property). Only the text VS Code does not show is left out, in `hidden`, each with its reason. A sink is read where
// it is handed over: a literal, Orbit's own; a call of one of those escapes; a template, a condition or a list whose
// every written part is one of those, or a constant of the same file made of them. Anything else fails, so a new sink,
// a raw value, a value the guard cannot read and a VS Code function taken off its call all fail here. The webview's own
// code (src/webview) runs in the page and draws only what the posts give it, through `textContent`.

const root = path.join(import.meta.dir, "..").replaceAll("\\", "/")

// Text VS Code takes but does not show: names and IDs it looks up, the program and folder a terminal runs, the
// environment it gets, a path it joins, and the setting and section names it reads. Keyed by the member VS Code
// declares, and for a call by the parameter.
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
  "StatusBarItem.command",
  // What a terminal runs, where, and with what environment; its `name` and `message` are shown.
  "TerminalOptions.shellPath",
  "TerminalOptions.shellArgs",
  "TerminalOptions.cwd",
  "TerminalOptions.env",
  "EnvironmentVariableCollection.replace(variable)",
  "EnvironmentVariableCollection.replace(value)",
  "EnvironmentVariableCollection.delete(variable)",
  // Paths joined into a URI of the extension's own files.
  "Uri.joinPath(pathSegments)",
  // A document's language, which picks its colouring.
  "openTextDocument.language",
  // Icons: a file of the extension's own, or a theme icon's ID.
  "TreeItem.iconPath",
  "WebviewPanel.iconPath",
  "ThemeIcon.constructor(id)",
  "ThemeColor.constructor(id)",
  // A URI built from a review's side, which names the document VS Code opens.
  "Uri.from(components)",
  // Types whose text VS Code uses to find or name a thing, not to show it: a resource's URI, and the documents, tabs,
  // terminals and icons it made and Orbit hands back. Where VS Code makes a message of a URI, the parameter also takes a
  // string, which is read (`FileSystemError.FileNotFound`).
  "Uri",
  "TextDocument",
  "Tab",
  "Terminal",
  "ThemeIcon",
])

// The escapes a sink accepts. A notification and Markdown draw links, so their text needs `noticeText`; a webview post
// needs `shownMessage`, which writes out the strings nested in it; the webview's page is Orbit's own, made by `page`
// from the extension's own files, and every text in it arrives by a post.
const any = new Set(["shown", "noticeText"])
const notice = new Set(["noticeText"])
const post = new Set(["shownMessage"])
const escapes = new Map<string, ReadonlySet<string>>([
  ["window.showInformationMessage(message)", notice],
  ["window.showWarningMessage(message)", notice],
  ["window.showErrorMessage(message)", notice],
  ["MarkdownString.constructor(value)", notice],
  ["MarkdownString.appendMarkdown(value)", notice],
  ["Webview.postMessage(message)", post],
  ["Webview.html", new Set(["page"])],
])

// Each row is a file of its own beside the extension's, read with the same types.
const prelude = `import vscode from "vscode"
declare function shown(text: string, shape?: "line" | "lines"): string
declare function noticeText(text: string): string
declare function shownMessage<T>(message: T): T
declare function tooltip(value: unknown): string
declare function page(): string
declare const text: string, a: string, b: string, m: string, t: string, p: string, title: string, label: string
declare const id: string, program: string, message: unknown, other: boolean, list: string[], args: string[]
declare const q: { message: string; detail: string; accept: string }
declare const items: Array<{ title: string; label: string; id: string; value: string }>
declare const field: { title: string; description: string }
declare const model: { name: string }
declare const status: vscode.StatusBarItem
declare const item: vscode.TreeItem
declare const view: vscode.TreeView<unknown>
declare const panel: vscode.WebviewPanel
declare const log: vscode.OutputChannel
declare const uri: vscode.Uri
declare const state: vscode.TreeItemCollapsibleState
declare const options: vscode.InputBoxOptions
declare const tab: { title: string }
declare const before: vscode.Uri, after: vscode.Uri
declare const changes: Array<[vscode.Uri, vscode.Uri, vscode.Uri]>
declare const update: { title: string }
`

const rows: ReadonlyArray<{ name: string; source: string; ok: ReadonlyArray<boolean> }> = [
  { name: "a raw warning", source: "vscode.window.showWarningMessage(text)", ok: [false] },
  { name: "a warning through noticeText", source: "vscode.window.showWarningMessage(noticeText(text))", ok: [true] },
  {
    name: "a warning through shown, which draws links",
    source: "vscode.window.showWarningMessage(shown(text))",
    ok: [false],
  },
  { name: "a fixed notification", source: 'vscode.window.showInformationMessage("Orbit: done")', ok: [true] },
  {
    name: "a notification with a raw part",
    source: "vscode.window.showInformationMessage(`Orbit: ${noticeText(a)} and ${b}`)",
    ok: [false],
  },
  {
    name: "a notification's button",
    source: 'vscode.window.showInformationMessage(noticeText(a), "Open", label)',
    ok: [true, true, false],
  },
  {
    name: "a modal dialog through shown",
    source:
      'vscode.window.showWarningMessage(shown(q.message), { modal: true, detail: shown(q.detail, "lines") }, restore)\nconst restore = { title: "Restore" }',
    ok: [true, true, true],
  },
  {
    name: "a modal dialog with a raw detail",
    source: "vscode.window.showWarningMessage(shown(q.message), { modal: true, detail: q.detail })",
    ok: [true, false],
  },
  {
    name: "a modal dialog's raw button",
    source: "const accept = { title: q.accept }\nvscode.window.showWarningMessage(shown(m), { modal: true }, accept)",
    ok: [true, true, false],
  },
  {
    name: "a quick pick of raw labels",
    source: "vscode.window.showQuickPick(items.map((item) => ({ label: item.title, id: item.id })), {})",
    ok: [false, true],
  },
  {
    name: "a quick pick through shown, with Orbit's own value beside the label",
    source:
      'vscode.window.showQuickPick([...items.map((i) => ({ label: shown(i.label), value: i.value })), ...(other ? [{ label: "Other" }] : [])], { title: shown(t), placeHolder: shown(p), ignoreFocusOut: true })',
    ok: [true, true],
  },
  { name: "a quick pick of items in a variable", source: "vscode.window.showQuickPick(items, {})", ok: [false, true] },
  {
    name: "a quick pick's raw title",
    source: "vscode.window.showQuickPick(list, { title })",
    ok: [false, false],
  },
  {
    name: "a quick pick's raw title, set on the object",
    source: "const pick = vscode.window.createQuickPick()\npick.title = t\npick.placeholder = shown(p)",
    ok: [false, true],
  },
  { name: "an input box's raw prompt", source: "vscode.window.showInputBox({ prompt: field.title })", ok: [false] },
  { name: "an input box's options in a variable", source: "vscode.window.showInputBox(options)", ok: [false] },
  { name: "a spread into an input box", source: "vscode.window.showInputBox({ ...options })", ok: [false] },
  { name: "the status bar's raw text", source: "status.text = `$(circle) Orbit · ${model.name}`", ok: [false] },
  {
    name: "the status bar through shown",
    source: "status.text = `$(circle) Orbit · ${shown(model.name)}`",
    ok: [true],
  },
  { name: "a status bar command, which is an ID", source: "status.command = id", ok: [] },
  { name: "a raw tooltip", source: "item.tooltip = tooltip(text)", ok: [false] },
  { name: "Orbit's own field", source: "class Chat { title = ''; set() { this.title = update.title } }", ok: [] },
  { name: "a panel title", source: "panel.title = title", ok: [false] },
  { name: "a raw Runs view message", source: "view.message = text", ok: [false] },
  { name: "a Runs view message through shown", source: "view.message = shown(text)", ok: [true] },
  { name: "a raw Runs view title", source: "view.title = text", ok: [false] },
  { name: "a Runs view description through shown", source: "view.description = shown(text)", ok: [true] },
  { name: "a raw view badge", source: "view.badge = { tooltip: text, value: 1 }", ok: [false] },
  { name: "a property set through its name", source: 'view["message"] = shown(text)', ok: [false] },
  { name: "a raw tree item", source: "new vscode.TreeItem(item.label as string, state)", ok: [false] },
  { name: "a tree item's ID", source: "item.id = id", ok: [] },
  { name: "Markdown through shown, which draws links", source: "new vscode.MarkdownString(shown(text))", ok: [false] },
  { name: "Markdown through noticeText", source: "new vscode.MarkdownString(noticeText(text))", ok: [true] },
  {
    name: "a file system error named by its URI",
    source: "throw vscode.FileSystemError.FileNotFound(uri)",
    ok: [false],
  },
  {
    name: "a file system error through shown",
    source: "throw vscode.FileSystemError.FileNotFound(shown(uri.toString(true)))",
    ok: [true],
  },
  {
    name: "a diff's raw title",
    source: 'vscode.commands.executeCommand("vscode.diff", before, after, tab.title, {})',
    ok: [false],
  },
  {
    name: "a changes view's title",
    source: 'vscode.commands.executeCommand("vscode.changes", shown(tab.title), changes)',
    ok: [true],
  },
  { name: "a command named by a value", source: "vscode.commands.executeCommand(id)", ok: [false] },
  { name: "a command that shows no text", source: 'vscode.commands.executeCommand("orbit.chat.focus")', ok: [] },
  { name: "a raw log line", source: "log.appendLine(`failed: ${text}`)", ok: [false] },
  { name: "a log line through shown", source: 'log.appendLine(shown(`failed: ${text}`, "lines"))', ok: [true] },
  { name: "a raw post", source: "panel.webview.postMessage(message)", ok: [false] },
  {
    name: "a post through shown, which keeps nesting raw",
    source: "panel.webview.postMessage(shown(String(message)))",
    ok: [false],
  },
  { name: "a post through shownMessage", source: "panel?.webview.postMessage(shownMessage(message))", ok: [true] },
  { name: "the webview's page, made by page", source: "panel.webview.html = page()", ok: [true] },
  { name: "the webview's page, made of text", source: "panel.webview.html = `<p>${text}</p>`", ok: [false] },
  {
    name: "a terminal's name",
    source: 'vscode.window.createTerminal({ name: `orb ${args.join(" ")}`, shellPath: program, cwd: text })',
    ok: [false],
  },
  {
    name: "a terminal's message",
    source: 'vscode.window.createTerminal({ name: "Orbit", message: text, shellPath: program })',
    ok: [false],
  },
  {
    name: "a document's content",
    source: 'vscode.workspace.openTextDocument({ content: field.description, language: "markdown" })',
    ok: [false],
  },
  {
    name: "a method taken off its call",
    source: "const show = a ? vscode.window.showWarningMessage : vscode.window.showInformationMessage",
    ok: [false, false],
  },
  {
    name: "a method taken off its name",
    source: "const { showWarningMessage } = vscode.window\nshowWarningMessage(text)",
    ok: [false],
  },
  {
    name: "progress reported raw",
    source: "vscode.window.withProgress({ location: 15, title: text }, async () => {})",
    ok: [false],
  },
]

const program = build()
const checker = program.getTypeChecker()

type Sink = { readonly sink: string; readonly value: string; readonly ok: boolean }

// The extension host's files, and each row as a file of its own beside them, in one program.
function build() {
  const config = ts.parseJsonConfigFileContent(
    ts.readConfigFile(`${root}/tsconfig.json`, ts.sys.readFile).config,
    ts.sys,
    root,
  )
  const options = { ...config.options, noEmit: true, skipLibCheck: true, types: [] }
  const virtual = new Map(rows.map((row, index) => [rowFile(index), prelude + row.source]))
  const host = ts.createCompilerHost(options)
  const read = host.getSourceFile
  host.getSourceFile = (name, version, ...rest) => {
    const source = virtual.get(name.replaceAll("\\", "/"))
    return source === undefined ? read(name, version, ...rest) : ts.createSourceFile(name, source, version, true)
  }
  const exists = host.fileExists
  host.fileExists = (name) => virtual.has(name.replaceAll("\\", "/")) || exists(name)
  return ts.createProgram([...extensionFiles(config.fileNames), ...virtual.keys()], options, host)
}

function rowFile(index: number) {
  return `${root}/test/shown-sinks-row-${index}.ts`
}

function extensionFiles(names: ReadonlyArray<string>) {
  return names
    .map((name) => name.replaceAll("\\", "/"))
    .filter((name) => name.startsWith(`${root}/src/`) && !name.startsWith(`${root}/src/webview/`))
}

function fromVscode(declaration: ts.Node) {
  return declaration.getSourceFile().fileName.replaceAll("\\", "/").includes("/@types/vscode/")
}

// The member VS Code declares, by the name of what holds it: `window.showWarningMessage`, `TreeView.message`,
// `TreeItem.constructor`, `openTextDocument.content` for a property of an option it takes inline.
function member(declaration: ts.Declaration) {
  const name = ts.isConstructorDeclaration(declaration)
    ? "constructor"
    : ((declaration as ts.NamedDeclaration).name?.getText() ?? "?")
  const owner = ancestor(declaration.parent)
  return `${owner}.${name}`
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

// Whether a type VS Code declares can carry text that it shows: a string or anything, a list or a promise of one, or a
// VS Code object with such a property. A function hands nothing over, and a type parameter with no bound is Orbit's own
// value, which VS Code hands back (`EventEmitter.fire`).
function textual(type: ts.Type | undefined, seen = new Set<ts.Type>()): boolean {
  if (type === undefined || seen.has(type)) return false
  seen.add(type)
  if (type.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return true
  if (type.isUnionOrIntersection()) return type.types.some((part) => textual(part, seen))
  if (type.flags & ts.TypeFlags.TypeParameter) return textual(type.getConstraint(), seen)
  if (type.getCallSignatures().length > 0) return false
  if (checker.isArrayType(type) || checker.isTupleType(type))
    return checker.getTypeArguments(type as ts.TypeReference).some((part) => textual(part, seen))
  const symbol = type.getSymbol()
  if (!symbol?.declarations?.some(fromVscode) || hidden.has(symbol.name)) return false
  // A promise of text, whose `then` hides it.
  if (symbol.name === "Thenable")
    return checker.getTypeArguments(type as ts.TypeReference).some((part) => textual(part, seen))
  return type.getProperties().some((property) => {
    const declaration = property.declarations?.[0]
    return (
      declaration !== undefined && !hidden.has(member(declaration)) && textual(checker.getTypeOfSymbol(property), seen)
    )
  })
}

// The property of that name of a type, through a bound and a union.
function propertyOf(type: ts.Type | undefined, name: string): ts.Symbol | undefined {
  if (type === undefined) return undefined
  if (type.flags & ts.TypeFlags.TypeParameter) return propertyOf(type.getConstraint(), name)
  if (type.isUnionOrIntersection()) return type.types.map((part) => propertyOf(part, name)).find(Boolean)
  return type.getProperty(name)
}

// What a list of that type holds.
function elementOf(type: ts.Type | undefined): ts.Type | undefined {
  if (type === undefined) return undefined
  if (type.flags & ts.TypeFlags.TypeParameter) return elementOf(type.getConstraint())
  if (type.isUnionOrIntersection()) return type.types.map(elementOf).find(Boolean)
  if (checker.isArrayType(type)) return checker.getTypeArguments(type as ts.TypeReference)[0]
  return undefined
}

function sinks(file: ts.SourceFile): Sink[] {
  const found: Sink[] = []
  const constants = new Map<string, ts.Expression>()
  const collect = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer)
      constants.set(node.name.text, node.initializer)
    ts.forEachChild(node, collect)
  }
  collect(file)
  const text = (node: ts.Node) => node.getText(file).replace(/\s+/g, " ")
  const add = (sink: string, node: ts.Node | undefined, ok: boolean) =>
    found.push({ sink, value: node === undefined ? "" : text(node), ok })

  // Whether every part of `node` that VS Code shows reached the escape. `expected` is the type VS Code declares for it,
  // which says which properties of an object it shows.
  const written = (
    node: ts.Expression,
    escapes: ReadonlySet<string>,
    expected: ts.Type | undefined,
    seen = new Set<string>(),
  ): boolean => {
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node))
      return written(node.expression, escapes, expected, seen)
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isNumericLiteral(node)) return true
    if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) return true
    if (ts.isIdentifier(node) && node.text === "undefined") return true
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) return escapes.has(node.expression.text)
    if (ts.isTemplateExpression(node))
      return node.templateSpans.every((span) => written(span.expression, escapes, undefined, seen))
    if (ts.isConditionalExpression(node))
      return written(node.whenTrue, escapes, expected, seen) && written(node.whenFalse, escapes, expected, seen)
    if (ts.isBinaryExpression(node))
      return written(node.left, escapes, expected, seen) && written(node.right, escapes, expected, seen)
    if (ts.isArrayLiteralExpression(node))
      return node.elements.every((element) =>
        ts.isSpreadElement(element)
          ? written(element.expression, escapes, expected, seen)
          : written(element, escapes, elementOf(expected), seen),
      )
    if (ts.isObjectLiteralExpression(node))
      return node.properties.every((property) => {
        if (ts.isSpreadAssignment(property)) return false
        const target = property.name && propertyOf(expected, property.name.getText(file))
        const declaration = target?.declarations?.[0]
        if (!target || !declaration || hidden.has(member(declaration))) return true
        const type = checker.getTypeOfSymbol(target)
        if (!textual(type)) return true
        if (ts.isShorthandPropertyAssignment(property)) return written(property.name, escapes, type, seen)
        if (ts.isPropertyAssignment(property)) return written(property.initializer, escapes, type, seen)
        return false
      })
    // A list made by `map`: what its callback returns is what is written.
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "map" &&
      node.arguments.length === 1
    ) {
      const callback = node.arguments[0]
      if (!ts.isArrowFunction(callback) || ts.isBlock(callback.body)) return false
      return written(callback.body, escapes, elementOf(expected), seen)
    }
    // A constant of the same file, read where it is made.
    if (ts.isIdentifier(node) && !seen.has(node.text)) {
      const initializer = constants.get(node.text)
      return initializer !== undefined && written(initializer, escapes, expected, new Set([...seen, node.text]))
    }
    return false
  }

  // The name a sink is reported by: a call by its method, a constructor by its class, a property by `.name`.
  const name = (declaration: ts.Declaration) =>
    ts.isConstructorDeclaration(declaration) ? ancestor(declaration.parent) : member(declaration).split(".").at(-1)!

  const call = (node: ts.CallExpression | ts.NewExpression, declaration: ts.SignatureDeclaration) => {
    const key = member(declaration)
    const args = node.arguments ?? []
    // A command that opens an editor tab takes its title as an argument; any other command takes no text.
    if (key === "commands.executeCommand") {
      const command = args[0]
      if (command === undefined || !ts.isStringLiteral(command)) return add("executeCommand", command, false)
      if (command.text === "vscode.diff")
        add("vscode.diff", args[3], args[3] !== undefined && written(args[3], any, undefined))
      if (command.text === "vscode.changes")
        add("vscode.changes", args[1], args[1] !== undefined && written(args[1], any, undefined))
      return
    }
    // A modal dialog draws no link, so its message needs only `shown`.
    const modal = args.some(
      (arg) =>
        ts.isObjectLiteralExpression(arg) &&
        arg.properties.some((property) => property.name?.getText(file) === "modal"),
    )
    args.forEach((arg, index) => {
      const parameter = declaration.parameters[Math.min(index, declaration.parameters.length - 1)]
      if (parameter === undefined) return add(name(declaration), arg, false)
      const at = `${key}(${parameter.name.getText()})`
      if (hidden.has(at)) return
      const declared = checker.getTypeAtLocation(parameter)
      const type = parameter.dotDotDotToken ? elementOf(declared) : declared
      if (!textual(type)) return
      add(name(declaration), arg, written(arg, modal ? any : (escapes.get(at) ?? any), type))
    })
  }

  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const declaration = checker.getResolvedSignature(node)?.declaration
      if (declaration && !ts.isJSDocSignature(declaration) && fromVscode(declaration)) call(node, declaration)
    }
    // A VS Code function taken off its call, which the guard cannot follow.
    if (ts.isPropertyAccessExpression(node)) {
      const declaration = checker.getSymbolAtLocation(node.name)?.declarations?.[0]
      const called = ts.isCallExpression(node.parent) && node.parent.expression === node
      if (
        declaration &&
        fromVscode(declaration) &&
        (ts.isFunctionDeclaration(declaration) ||
          ts.isMethodSignature(declaration) ||
          ts.isMethodDeclaration(declaration)) &&
        !called &&
        declaration.parameters.some(
          (parameter) =>
            !hidden.has(`${member(declaration)}(${parameter.name.getText()})`) &&
            textual(checker.getTypeAtLocation(parameter)),
        )
      )
        add(name(declaration), node, false)
    }
    // A VS Code object's property, set.
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const left = node.left
      if (ts.isPropertyAccessExpression(left)) {
        const declaration = checker.getSymbolAtLocation(left.name)?.declarations?.[0]
        if (declaration && fromVscode(declaration) && !hidden.has(member(declaration))) {
          const type = checker.getTypeAtLocation(declaration)
          if (textual(type))
            add(`.${left.name.text}`, node.right, written(node.right, escapes.get(member(declaration)) ?? any, type))
        }
      }
      // A VS Code object's property set through its name, which the guard does not read.
      if (
        ts.isElementAccessExpression(left) &&
        checker.getTypeAtLocation(left.expression).getSymbol()?.declarations?.some(fromVscode)
      )
        add(`[${left.argumentExpression.getText(file)}]`, node.right, false)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

test.each(rows.map((row, index) => ({ ...row, index })))("the guard reads $name", (row) => {
  expect(sinks(program.getSourceFile(rowFile(row.index))!).map((sink) => sink.ok)).toEqual([...row.ok])
})

test("every string the extension hands to VS Code or the webview goes through shown", () => {
  const found = extensionFiles(program.getRootFileNames()).flatMap((name) =>
    sinks(program.getSourceFile(name)!).map((sink) => ({ ...sink, file: name.slice(`${root}/src/`.length) })),
  )
  expect(found.filter((sink) => !sink.ok)).toEqual([])
  // Every kind of sink the extension uses, so a guard that stops finding one fails too.
  expect([...new Set(found.map((sink) => sink.sink))].sort()).toEqual(
    [
      ".description",
      ".html",
      ".message",
      ".name",
      ".text",
      ".title",
      ".tooltip",
      "FileNotFound",
      "NoPermissions",
      "TreeItem",
      "appendLine",
      "createOutputChannel",
      "createTerminal",
      "createWebviewPanel",
      "openTextDocument",
      "postMessage",
      "registerFileSystemProvider",
      "showErrorMessage",
      "showInformationMessage",
      "showInputBox",
      "showQuickPick",
      "showWarningMessage",
      "vscode.changes",
      "vscode.diff",
    ].sort(),
  )
})
