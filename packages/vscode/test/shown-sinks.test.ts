import { Glob } from "bun"
import { expect, test } from "bun:test"
import path from "node:path"
import ts from "typescript"

// Class 9, for every string the extension hands to VS Code's own UI or to the chat webview (clients-ux-21 part 2,
// coordinator decision of 10 December after review round 2). Each goes through the one escape, `shown`
// (src/notify.ts), where it is handed over: `noticeText`, which is `shown` and the escape of link syntax, for a
// notification, and `shownMessage`, which is `shown` on every string, for a webview post.
//
// The guard parses each file of the extension host with TypeScript's own parser and finds every call and assignment
// that hands VS Code text: notifications and dialogs, quick picks, input boxes, the status bar, tree items, editor tab
// and panel titles, the view's description, documents it opens, the output channel, terminals and the webview's posts.
// It reads the text each one is given (a literal, Orbit's own; a call of one of those three; a template, a condition or
// a list whose every written part is one of those), so a new sink or a raw value fails here, and so does a sink taken
// off its call, which it cannot read. The webview's own code (src/webview) runs in the page and draws only what these
// posts give it, through `textContent`.

const src = path.join(import.meta.dir, "..", "src")

// The keys of an object VS Code shows: an item's or a button's text, a picker's or a box's title and prompt, a terminal's
// name, a document's content. A quick pick item's `value` is Orbit's own answer, which VS Code does not show; nothing
// gives an input box a starting `value`.
const keys = new Set(["label", "description", "detail", "title", "placeHolder", "prompt", "name", "content"])
// The properties of a VS Code object that it shows.
const shownProperties = new Set(["text", "tooltip", "title", "description", "name", "label", "placeholder", "prompt"])
// Calls that take text, by the name of the method: which arguments are text, and whether a notification draws links.
const calls = new Map<string, "message" | "texts" | "first" | "second">(
  Object.entries({
    showInformationMessage: "message",
    showWarningMessage: "message",
    showErrorMessage: "message",
    showQuickPick: "texts",
    showInputBox: "texts",
    openTextDocument: "texts",
    createTerminal: "texts",
    createOutputChannel: "first",
    appendLine: "first",
    append: "first",
    setStatusBarMessage: "first",
    createWebviewPanel: "second",
    postMessage: "first",
  } as const),
)
// Ways to show text that the guard does not read; none is used.
const unread = new Set([
  "createQuickPick",
  "createInputBox",
  "withProgress",
  "showWorkspaceFolderPick",
  "MarkdownString",
])

type Sink = { readonly sink: string; readonly value: string; readonly ok: boolean }

function sinks(source: string, file: string): Sink[] {
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const found: Sink[] = []
  const constants = new Map<string, ts.Expression>()
  const collect = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer)
      constants.set(node.name.text, node.initializer)
    ts.forEachChild(node, collect)
  }
  collect(sourceFile)
  const text = (node: ts.Node) => node.getText(sourceFile).replace(/\s+/g, " ")
  const add = (sink: string, node: ts.Node | undefined, ok: boolean) =>
    found.push({ sink, value: node === undefined ? "" : text(node), ok })

  // Whether every part of `node` that is written reached the escape: `notice` asks for `noticeText`, which a
  // notification needs, `post` for `shownMessage`.
  const written = (node: ts.Expression, escapes: ReadonlySet<string>, seen = new Set<string>()): boolean => {
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node))
      return written(node.expression, escapes, seen)
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isNumericLiteral(node)) return true
    if (ts.isIdentifier(node) && node.text === "undefined") return true
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) return escapes.has(node.expression.text)
    if (ts.isTemplateExpression(node))
      return node.templateSpans.every((span) => written(span.expression, escapes, seen))
    if (ts.isConditionalExpression(node))
      return written(node.whenTrue, escapes, seen) && written(node.whenFalse, escapes, seen)
    if (ts.isBinaryExpression(node)) return written(node.left, escapes, seen) && written(node.right, escapes, seen)
    if (ts.isArrayLiteralExpression(node))
      return node.elements.every((element) =>
        ts.isSpreadElement(element) ? written(element.expression, escapes, seen) : written(element, escapes, seen),
      )
    if (ts.isObjectLiteralExpression(node))
      return node.properties.every((property) => {
        if (ts.isSpreadAssignment(property)) return false
        if (ts.isShorthandPropertyAssignment(property)) return !keys.has(property.name.text)
        if (!ts.isPropertyAssignment(property) || !keys.has(property.name.getText(sourceFile))) return true
        return written(property.initializer, escapes, seen)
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
      return written(callback.body, escapes, seen)
    }
    // A constant of the same file, read where it is made.
    if (ts.isIdentifier(node) && !seen.has(node.text)) {
      const initializer = constants.get(node.text)
      return initializer !== undefined && written(initializer, escapes, new Set([...seen, node.text]))
    }
    return false
  }
  const any = new Set(["shown", "noticeText"])
  const notice = new Set(["noticeText"])
  const post = new Set(["shownMessage"])

  const visit = (node: ts.Node) => {
    if (ts.isPropertyAccessExpression(node)) {
      const name = node.name.text
      if (unread.has(name)) add(name, node, false)
      // A method that shows text, taken off its call, cannot be read.
      if (calls.has(name) && !(ts.isCallExpression(node.parent) && node.parent.expression === node))
        add(name, node, false)
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const name = node.expression.name.text
      const shape = calls.get(name)
      const args = node.arguments
      if (shape === "message") {
        const has = (arg: ts.Expression, key: string) =>
          ts.isObjectLiteralExpression(arg) &&
          arg.properties.some((property) => property.name?.getText(sourceFile) === key)
        // The options, which say whether it is modal and hold a dialog's detail; the rest are buttons.
        const options = args.slice(1).find((arg) => has(arg, "modal") || has(arg, "detail"))
        // A modal dialog draws no link; a notification does, so its message needs the escape of link syntax too.
        add(name, args[0], args[0] !== undefined && written(args[0], options && has(options, "modal") ? any : notice))
        for (const item of args.slice(1))
          if (item !== options || has(item, "detail")) add(name, item, written(item, any))
      }
      if (shape === "texts") args.forEach((arg) => add(name, arg, written(arg, any)))
      if (shape === "first")
        add(name, args[0], args[0] !== undefined && written(args[0], name === "postMessage" ? post : any))
      if (shape === "second") add(name, args[1], args[1] !== undefined && written(args[1], any))
      // A command that opens an editor tab takes its title as an argument; any other command takes no text.
      if (name === "executeCommand") {
        const command = args[0]
        if (command === undefined || !ts.isStringLiteral(command)) add(name, command, false)
        if (command && ts.isStringLiteral(command) && command.text === "vscode.diff")
          add("vscode.diff", args[3], args[3] !== undefined && written(args[3], any))
        if (command && ts.isStringLiteral(command) && command.text === "vscode.changes")
          add("vscode.changes", args[1], args[1] !== undefined && written(args[1], any))
      }
    }
    if (ts.isNewExpression(node) && /(?:^|\.)TreeItem$/.test(text(node.expression)))
      add("TreeItem", node.arguments?.[0], node.arguments?.[0] !== undefined && written(node.arguments[0], any))
    // A VS Code object's shown property, set. A field of Orbit's own (`this.title`) is not one.
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      shownProperties.has(node.left.name.text) &&
      node.left.expression.kind !== ts.SyntaxKind.ThisKeyword
    )
      add(`.${node.left.name.text}`, node.right, written(node.right, any))
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return found
}

test.each([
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
    ok: [true, false],
  },
  {
    name: "a quick pick of raw labels",
    source: "vscode.window.showQuickPick(items.map((item) => ({ label: item.title, id: item.id })), {})",
    ok: [false, true],
  },
  {
    name: "a quick pick through shown",
    source:
      'vscode.window.showQuickPick([...items.map((i) => ({ label: shown(i.label), value: i.value })), ...(other ? [{ label: "Other" }] : [])], { title: shown(t), placeHolder: shown(p), ignoreFocusOut: true })',
    ok: [true, true],
  },
  { name: "a quick pick of items in a variable", source: "vscode.window.showQuickPick(items, {})", ok: [false, true] },
  { name: "a quick pick's raw title", source: "vscode.window.showQuickPick(list, { title })", ok: [false, false] },
  { name: "an input box's raw prompt", source: "vscode.window.showInputBox({ prompt: field.title })", ok: [false] },
  { name: "a spread into an input box", source: "vscode.window.showInputBox({ ...options })", ok: [false] },
  { name: "the status bar's raw text", source: "status.text = `$(circle) Orbit · ${model.name}`", ok: [false] },
  {
    name: "the status bar through shown",
    source: "status.text = `$(circle) Orbit · ${shown(model.name)}`",
    ok: [true],
  },
  { name: "a raw tooltip", source: "item.tooltip = tooltip(trust)", ok: [false] },
  { name: "Orbit's own field", source: "this.title = update.title", ok: [] },
  { name: "a panel title", source: "this.panel.title = title", ok: [false] },
  { name: "a raw tree item", source: "new vscode.TreeItem(item.label, state)", ok: [false] },
  {
    name: "a diff's raw title",
    source: 'vscode.commands.executeCommand("vscode.diff", a, b, tab.title, {})',
    ok: [false],
  },
  {
    name: "a changes view's title",
    source: 'vscode.commands.executeCommand("vscode.changes", shown(v.title), e)',
    ok: [true],
  },
  { name: "a command named by a value", source: "vscode.commands.executeCommand(id)", ok: [false] },
  { name: "a command that shows no text", source: 'vscode.commands.executeCommand("orbit.chat.focus")', ok: [] },
  { name: "a raw log line", source: "log.appendLine(`failed: ${text}`)", ok: [false] },
  { name: "a log line through shown", source: 'log.appendLine(shown(`failed: ${text}`, "lines"))', ok: [true] },
  { name: "a raw post", source: "panel.webview.postMessage(message)", ok: [false] },
  {
    name: "a post through shown, which keeps nesting raw",
    source: "view.webview.postMessage(shown(message))",
    ok: [false],
  },
  { name: "a post through shownMessage", source: "panel?.webview.postMessage(shownMessage(message))", ok: [true] },
  {
    name: "a terminal's name",
    source: 'vscode.window.createTerminal({ name: `orb ${args.join(" ")}`, shellPath: program })',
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
  { name: "a quick pick the guard cannot read", source: "vscode.window.createQuickPick()", ok: [false] },
])("the guard reads $name", (row) => {
  expect(sinks(row.source, "row.ts").map((sink) => sink.ok)).toEqual([...row.ok])
})

test("every string the extension hands to VS Code or the webview goes through shown", async () => {
  const found: Array<Sink & { readonly file: string }> = []
  for await (const file of new Glob("**/*.ts").scan({ cwd: src })) {
    if (file.replaceAll("\\", "/").startsWith("webview/")) continue
    const source = await Bun.file(path.join(src, file)).text()
    found.push(...sinks(source, file).map((sink) => ({ ...sink, file: file.replaceAll("\\", "/") })))
  }
  expect(found.filter((sink) => !sink.ok)).toEqual([])
  // Every kind of sink the extension uses, so a guard that stops finding one fails too.
  expect([...new Set(found.map((sink) => sink.sink))].sort()).toEqual(
    [
      ".description",
      ".name",
      ".text",
      ".title",
      ".tooltip",
      "TreeItem",
      "appendLine",
      "createOutputChannel",
      "createTerminal",
      "createWebviewPanel",
      "openTextDocument",
      "postMessage",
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
