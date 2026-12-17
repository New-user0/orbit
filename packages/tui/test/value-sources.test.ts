import { expect, test } from "bun:test"
import { Glob } from "bun"
import path from "node:path"
import ts from "typescript"

// sweep-m6-a-tui-frames, rounds 6 and 7 (class 9): every place the terminal UI and Mini put a value into an input or a
// text area, with where that value comes from and what is done to it. An editable value is what Enter sends, so the
// renderer's guard leaves it alone (util/renderer.ts):
//
// - own: the person wrote it (typed, pasted, history, the stash, a draft, a failed send, their editor, a queued prompt, a
//   message they sent). Put back byte for byte.
// - foreign: a folder, a server, a plugin, a model or another client chose it. Written out with `plain` or `bodyText`
//   before it is put there, so the field never holds a control or format character the person did not put there.
// - orbit: Orbit's own text (a constant, an empty field, a label it makes), no value at all, or a mention that puts
//   nothing in a field (a definition, a type, a signal of the same name).
// - via a forwarder: the value is the caller's, handed on. Every caller of a forwarder is found by its name, so each has a
//   row of its own here.
//
// The census reads names, not spellings. TypeScript's own parser reads each file, so a comment cannot hide code from it,
// and it finds every mention of a name below however it is written: `a.x(`, `a?.x(`, `a!.x(`, `a["x"](`, `const { x } =`,
// `{ x: y }`, `.then(x)`, `x.call(`, an import or export under another name. A name that reaches an editable under a new
// name is mentioned where it gets that name, and that row names the new one as a forwarder, so the chain is followed to
// its end. A new mention fails this test until it is listed here with its source; a foreign one also needs a drawn row
// (the test named in its entry) that fails when its escape is dropped.

// The names that put a value in an input or a text area: OpenTUI's own, and Orbit's functions, methods and fields that
// hand a value on to them. A forwarder whose name is common elsewhere has a name of its own (`replacePrompt`,
// `initialPrompt`), so that every mention is one of it.
const names = {
  // OpenTUI's edit buffer and text area.
  insertText: "src",
  setText: "src",
  setTextOwned: "src",
  replaceText: "src",
  replaceTextOwned: "src",
  initialValue: "src",
  // The full-screen prompt's ref (component/prompt/index.tsx) and Mini's prompt (mini/footer.prompt.tsx).
  replacePrompt: "src",
  // A route's prompt, put in the prompt when the route draws it (routes/home.tsx, routes/session/index.tsx).
  initialPrompt: "src",
  // A select's filter (ui/dialog-select.tsx).
  setFilter: "src",
  // Functions of one file: not exported, so every caller is in that file.
  restore: "mini/footer.prompt.tsx",
  fill: "mini/footer.prompt.tsx",
  textAnswer: "component/dialog-integration.tsx",
} as const

// Components that hand one of their props to a text box, by that prop. An element of one is a row where it is given that
// prop or a spread; the component's name anywhere else (a call, an alias) is a row too.
const components = {
  DialogPrompt: "value",
  NameStep: "value",
  TextStep: "value",
  RejectField: "text",
  DialogSessionList: "initialSearch",
  DialogSelect: "initialFilter",
} as const

type Forwarder = keyof typeof names | keyof typeof components
type Source = "own" | "foreign" | "orbit" | `via ${Forwarder}`

// [file, the line, its source, what is done to it and the row that pins it]
const sites: [string, string, Source, string][] = [
  // OpenTUI's editables: each `<input>` and `<textarea>` in the app. A value reaches one only through the names above, an
  // assignment to its `value` or a `value` it is drawn with.
  ["component/dialog-worktree-name.tsx", "<input", "orbit", "an editable: its value is the `.value` row below"],
  ["component/prompt/index.tsx", "<textarea", "orbit", "an editable: the full-screen prompt"],
  ["mini/footer.command.tsx", "<input", "orbit", "an editable: Mini's command filter"],
  ["mini/footer.form.tsx", "<textarea", "orbit", "an editable: Mini's form field"],
  ["mini/footer.permission.tsx", "<textarea", "orbit", "an editable: Mini's reject reason"],
  ["mini/footer.prompt.tsx", "<textarea", "orbit", "an editable: Mini's prompt"],
  ["routes/session/form.tsx", "<textarea", "orbit", "an editable: a form's custom answer"],
  ["routes/session/form.tsx", "<textarea", "orbit", "an editable: a form's text field"],
  ["routes/session/permission.tsx", "<textarea", "orbit", "an editable: the reject reason"],
  ["ui/dialog-prompt.tsx", "<textarea", "orbit", "an editable: DialogPrompt's text box"],
  ["ui/dialog-select.tsx", "<input", "orbit", "an editable: a select's filter"],
  // The full-screen prompt (component/prompt/index.tsx).
  ["component/prompt/index.tsx", "replacePrompt(prompt: PromptInfo): void", "orbit", "PromptRef's type"],
  ["component/prompt/index.tsx", "input.insertText(bodyText(evt.data.text))", "foreign", "another client's text (tui.prompt.append): bodyText; prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "input.setText(normalized)", "own", "the person's editor (/editor); prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "input.insertText(text + \" \")", "foreign", "a skill's name from /skills, `@${plain(skill)}`; prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "replacePrompt(prompt) {", "orbit", "PromptRef.replacePrompt: its callers are its rows"],
  ["component/prompt/index.tsx", "input.setText(prompt.text)", "via replacePrompt", "PromptRef.replacePrompt"],
  ["component/prompt/index.tsx", "input.setText(saved.prompt.text)", "own", "the tab's draft; prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "input.setText(entry.prompt.text)", "own", "Stash pop; prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "input.setText(entry.prompt.text)", "own", "Stash list; prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "input.setText(item.text)", "own", "history, up arrow; prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "input.setText(item.text)", "own", "history, down arrow; prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "input.setText(item.text)", "own", "history search; prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "input.setText(entry.text)", "own", "a refused send put back; prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "input.insertText(virtualText + \" \")", "orbit", "the `[Pasted ~N lines]` label"],
  ["component/prompt/index.tsx", "input.insertText(part.text)", "own", "the person's paste, expanded"],
  ["component/prompt/index.tsx", "if (attachments.rest) input.insertText(attachments.rest)", "own", "the person's paste"],
  ["component/prompt/index.tsx", "input.insertText(normalizedText)", "own", "the person's paste"],
  ["component/prompt/index.tsx", "input.insertText(textToInsert)", "orbit", "the `[Image N]` label"],
  ["component/prompt/index.tsx", "input.setText(text)", "foreign", "a next-prompt suggestion (fillPrompt), plain in `ghost`; prompt-suggestion.test.tsx"],
  // The prompt's text area wraps its own setText and insertText to end a Vim selection; the wrapper passes the value on.
  ["component/prompt/index.tsx", "const setText = r.setText.bind(r)", "orbit", "keeps OpenTUI's setText for the wrapper"],
  ["component/prompt/index.tsx", "const insertText = r.insertText.bind(r)", "orbit", "keeps OpenTUI's insertText for the wrapper"],
  ["component/prompt/index.tsx", "setText: (text: string) => {", "orbit", "the wrapper: its callers are the `input.setText` rows"],
  ["component/prompt/index.tsx", "setText(text)", "orbit", "the wrapper, handing its caller's text on"],
  ["component/prompt/index.tsx", "insertText: (text: string) => {", "orbit", "the wrapper: its callers are the `input.insertText` rows"],
  ["component/prompt/index.tsx", "insertText(text)", "orbit", "the wrapper, handing its caller's text on"],
  ["component/prompt/vim-adapter.ts", "| \"insertText\"", "orbit", "a type: the methods the Vim adapter uses"],
  ["component/prompt/vim-adapter.ts", "input.insertText(edit.insert)", "own", "a Vim edit of the person's text"],
  // The @ and / lists (component/prompt/autocomplete.tsx).
  ["component/prompt/autocomplete.tsx", "input.insertText(append)", "foreign", "a file, folder, agent, skill or reference name: plain; prompt-values.test.tsx"],
  ["component/prompt/autocomplete.tsx", "input.insertText(plain(directory))", "foreign", "a folder for /cd: plain; prompt-values.test.tsx"],
  ["component/prompt/autocomplete.tsx", "initialValue: {", "orbit", "a resource's first value, not a field"],
  ["component/prompt/autocomplete.tsx", "props.input().insertText(newText)", "foreign", "a command's name: plain; prompt-values.test.tsx"],
  ["component/prompt/autocomplete.tsx", "input.insertText(\"@\" + plain(selectedPath) + \"/\")", "foreign", "a folder opened with Tab: plain; prompt-values.test.tsx"],
  // PromptRef.replacePrompt's callers.
  ["routes/home.tsx", "if (startup) r.replacePrompt({ text: startup, files: [], agents: [], pasted: [] })", "own", "--prompt"],
  ["routes/home.tsx", "untrack(() => composer.replacePrompt(prompt))", "via initialPrompt", "a route's prompt"],
  ["routes/session/index.tsx", "r.replacePrompt(route.initialPrompt)", "via initialPrompt", "a route's prompt"],
  ["routes/session/index.tsx", "target.replacePrompt(appendPrompt(target.current, { ...projectedPromptInput(queued.payload), pasted: [] }))", "own", "the person's queued prompt, undone; prompt-values.test.tsx"],
  ["routes/session/index.tsx", "prompt()?.replacePrompt({ text: message.command, pasted: [] })", "own", "a shell command the person ran, rewound"],
  ["routes/session/index.tsx", "prompt()?.replacePrompt({ text: `/${plain(message.name)} `, pasted: [] })", "foreign", "a skill's name, rewound: plain; rewind-command.test.tsx"],
  ["routes/session/index.tsx", "prompt()?.replacePrompt({ ...projectedPromptInput(message), pasted: [] })", "own", "a prompt the person sent, rewound"],
  ["routes/session/index.tsx", "target?.replacePrompt({", "own", "a prompt the person sent, taken back by /undo; prompt-values.test.tsx"],
  // A route's prompt: where one is made, and where it is read.
  ["context/route.tsx", "initialPrompt?: PromptInfo", "orbit", "HomeRoute's type"],
  ["context/route.tsx", "initialPrompt?: PromptInfo", "orbit", "SessionRoute's type"],
  ["app.tsx", "initialPrompt: startupPrompt,", "own", "--prompt"],
  ["app.tsx", "route.navigate({ type: \"session\", sessionID: match, initialPrompt: startupPrompt })", "own", "--prompt"],
  ["app.tsx", ".then((result) => route.navigate({ type: \"session\", sessionID: result.id, initialPrompt: startupPrompt }))", "own", "--prompt"],
  ["app.tsx", ".then((result) => route.navigate({ type: \"session\", sessionID: result.id, initialPrompt: startupPrompt }))", "own", "--prompt"],
  ["routes/session/dialog-fork.tsx", "initialPrompt: prompt", "own", "a prompt the person sent, forked"],
  ["component/dialog-error-details.tsx", "initialPrompt: {", "foreign", "a server's error, investigated: bodyText; prompt-values.test.tsx"],
  ["plugin/api.tsx", "host.route.navigate({ ...destination, initialPrompt: undefined })", "orbit", "a plugin's route carries no prompt; body-sinks.test.tsx"],
  ["routes/home.tsx", "if (r && !route.initialPrompt && !startup) {", "orbit", "reads whether there is one"],
  ["routes/home.tsx", "const prompt = route.initialPrompt", "via initialPrompt", "handed to replacePrompt below"],
  ["routes/session/index.tsx", "if (!args.prompt || route.initialPrompt?.text !== args.prompt || current.current.text !== args.prompt) return", "orbit", "compares it"],
  ["routes/session/index.tsx", "if (seeded || !route.initialPrompt || !r) return", "orbit", "reads whether there is one"],
  // DialogPrompt (ui/dialog-prompt.tsx) and the values it is given.
  ["ui/dialog-prompt.tsx", "export function DialogPrompt(props: DialogPromptProps) {", "orbit", "its definition"],
  ["ui/dialog-prompt.tsx", "textarea.setText(next)", "own", "the person's editor (ctrl+g)"],
  ["ui/dialog-prompt.tsx", "initialValue={props.value}", "via DialogPrompt", "`value`: each `value=` row of a DialogPrompt"],
  ["component/dialog-agent-create.tsx", "<NameStep value={draft.name} taken={props.taken} onSubmit={(value) => (setDraft(\"name\", value), move(1))} onBack={() => move(-1)} />", "own", "the agent's name, as the person typed it"],
  ["component/dialog-agent-create.tsx", "value={draft.prompt}", "own", "the agent's prompt, as the person wrote it"],
  ["component/dialog-agent-create.tsx", "value={draft.description}", "own", "the agent's description, as the person wrote it"],
  ["component/dialog-agent-create.tsx", "function NameStep(props: {", "orbit", "its definition"],
  ["component/dialog-agent-create.tsx", "value={props.value}", "via NameStep", "NameStep's `value`"],
  ["component/dialog-agent-create.tsx", "function TextStep(props: {", "orbit", "its definition"],
  ["component/dialog-agent-create.tsx", "value={props.value}", "via TextStep", "TextStep's `value`"],
  ["component/dialog-integration.tsx", "value={plain(", "foreign", "an account's label: plain; dialog-integration.test.tsx"],
  ["component/dialog-integration.tsx", "return textAnswer(dialog, title, field)", "foreign", "a field's default, written out by textAnswer's `initial`"],
  ["component/dialog-integration.tsx", "return textAnswer(dialog, title, field, \"\")", "orbit", "empty (a custom answer)"],
  ["component/dialog-integration.tsx", "function textAnswer(", "orbit", "its definition: `initial` is the default written out with bodyText"],
  ["component/dialog-integration.tsx", "value={initial}", "via textAnswer", "`initial`; dialog-integration.test.tsx"],
  ["component/dialog-session-rename.tsx", "value={props.currentTitle && plain(props.currentTitle)}", "foreign", "a session's title: plain"],
  ["plugin/api.tsx", "value={options.value === undefined ? undefined : bodyText(options.value)}", "foreign", "a plugin's value: bodyText; body-sinks.test.tsx"],
  ["feature-plugins/system/storybook/session-tabs.tsx", "value={tabs().find((tab) => tab.sessionID === sessionID)?.title}", "orbit", "a story fixture's own tab title"],
  // A select's filter (ui/dialog-select.tsx).
  ["ui/dialog-select.tsx", "export function DialogSelect<T>(props: DialogSelectProps<T>) {", "orbit", "its definition"],
  ["ui/dialog-select.tsx", "setFilter(value: string): void", "orbit", "DialogSelectRef's type"],
  ["ui/dialog-select.tsx", "setFilter(value) {", "orbit", "DialogSelectRef.setFilter: its callers are its rows"],
  ["ui/dialog-select.tsx", "input.value = value", "via setFilter", "DialogSelectRef.setFilter"],
  ["ui/dialog-select.tsx", "if (props.initialFilter) input.value = props.initialFilter", "via DialogSelect", "`initialFilter`"],
  ["component/dialog-open.tsx", "select?.setFilter(next.filter)", "own", "the person's filter, put back when they go back a step"],
  ["component/dialog-open.tsx", "const [filter, setFilter] = createSignal(\"\")", "orbit", "a signal of the same name"],
  ["component/dialog-open.tsx", "onFilter={setFilter}", "orbit", "the signal, given what the person types"],
  ["component/dialog-session-list.tsx", "export function DialogSessionList(props: { initialSearch?: string } = {}) {", "orbit", "its definition"],
  ["component/dialog-session-list.tsx", "const [filter, setFilter] = createSignal(props.initialSearch ?? \"\")", "orbit", "a signal of the same name"],
  ["component/dialog-session-list.tsx", "initialFilter={props.initialSearch}", "via DialogSessionList", "`initialSearch`"],
  ["component/dialog-session-list.tsx", "setFilter(query)", "orbit", "the signal, given what the person types"],
  ["app.tsx", "if (args.resume !== undefined) dialog.replace(() => <DialogSessionList initialSearch={args.resume} />)", "own", "--resume"],
  // Forms: a field's default enters through formInitialValues (util/form.ts), which writes it out.
  ["routes/session/form.tsx", "textarea.insertText(value)", "own", "the person's paste"],
  ["routes/session/form.tsx", "textarea?.insertText(value)", "own", "the person's paste"],
  ["routes/session/form.tsx", "textarea?.setText(\"\")", "orbit", "empty"],
  ["routes/session/form.tsx", "initialValue={", "foreign", "a field's default, written out by formInitialValues; form.test.tsx"],
  ["routes/session/form.tsx", "val.setText(input())", "own", "the person's custom answer, put back; form.test.tsx"],
  ["routes/session/form.tsx", "initialValue={input()}", "own", "the person's custom answer, or a default written out by formInitialValues"],
  ["mini/footer.form.tsx", "area.setText(value)", "own", "the person's answer, or a default written out by formInitialValues"],
  ["mini/footer.form.tsx", "initialValue={formInput(state(), current())}", "foreign", "a field's default, written out by formInitialValues; mini/footer.values.test.tsx"],
  // Mini's prompt (mini/footer.prompt.tsx).
  ["mini/footer.prompt.tsx", "replacePrompt: (prompt: RunPrompt, cursor?: number) => void", "orbit", "the composer's type"],
  ["mini/footer.prompt.tsx", "replacePrompt: restore,", "via restore", "the composer's replacePrompt is restore: its callers are its rows"],
  ["mini/footer.prompt.tsx", "const [text, setText] = createSignal(\"\")", "orbit", "a signal of the same name"],
  ["mini/footer.prompt.tsx", "setText(area?.plainText ?? \"\")", "orbit", "the signal, given the field's text"],
  ["mini/footer.prompt.tsx", "setText(area?.plainText ?? \"\")", "orbit", "the signal, given the field's text"],
  ["mini/footer.prompt.tsx", "{ initialValue: [] as Auto[] },", "orbit", "a resource's first value, not a field"],
  ["mini/footer.prompt.tsx", "copy.source.text.value = text", "own", "a mention's text, read from the prompt"],
  ["mini/footer.prompt.tsx", "const restore = (value: RunPrompt, cursor = stringWidth(value.text)) => {", "orbit", "restore: its callers are its rows"],
  ["mini/footer.prompt.tsx", "area.setText(value.text)", "via restore", "restore"],
  ["mini/footer.prompt.tsx", "const fill = (value: string, edit: boolean) => {", "orbit", "fill: its callers are its rows"],
  ["mini/footer.prompt.tsx", "fill(shown.value, true)", "foreign", "a next-prompt suggestion, plain in `ghost`; mini/prompt-suggestion.test.tsx"],
  ["mini/footer.prompt.tsx", "fill(shown.value, false)", "foreign", "a next-prompt suggestion, plain in `ghost`; mini/prompt-suggestion.test.tsx"],
  ["mini/footer.prompt.tsx", "restore(shellMode ? { text: value.slice(1), parts: [], mode: \"shell\" } : { text: value, parts: [] })", "via fill", "fill"],
  ["mini/footer.prompt.tsx", "restore(draft)", "own", "the person's draft"],
  ["mini/footer.prompt.tsx", "restore(draft)", "own", "the person's draft"],
  ["mini/footer.prompt.tsx", "restore(value, next.cursor)", "own", "history; mini/footer.values.test.tsx"],
  ["mini/footer.prompt.tsx", "restore({", "own", "the person's editor; mini/footer.values.test.tsx"],
  ["mini/footer.prompt.tsx", "restore(current)", "own", "the person's draft, after the editor failed"],
  ["mini/footer.prompt.tsx", "restore(next)", "own", "a refused send put back; mini/footer.values.test.tsx"],
  ["mini/footer.view.tsx", "composer.replacePrompt(next, promptOffsetWidth(next.text))", "own", "the person's queued prompt, undone; mini/footer.values.test.tsx"],
  ["mini/footer.prompt.tsx", "area.setText(\"\")", "orbit", "empty"],
  ["mini/footer.prompt.tsx", "area.insertText(value + \" \")", "orbit", "the `[Image N]` label"],
  ["mini/footer.prompt.tsx", "if (resolved?.rest) target.insertText(resolved.rest)", "own", "the person's paste"],
  ["mini/footer.prompt.tsx", "if (!resolved) target.insertText(normalized)", "own", "the person's paste"],
  ["mini/footer.prompt.tsx", "area.insertText(text)", "foreign", "a command's name: plain; mini/footer.values.test.tsx"],
  ["mini/footer.prompt.tsx", "area.insertText(append)", "foreign", "a file, folder or agent name: plain; mini/footer.values.test.tsx"],
  ["mini/footer.prompt.tsx", "part.source.text.value = text", "foreign", "the mention's text, as inserted"],
  ["mini/footer.prompt.tsx", "area.insertText(\"@\" + plain(next.value))", "foreign", "a folder opened: plain; mini/footer.values.test.tsx"],
  ["mini/footer.permission.tsx", "export function RejectField(props: {", "orbit", "its definition"],
  ["mini/footer.permission.tsx", "area.setText(props.text)", "via RejectField", "`text`"],
  ["mini/footer.permission.tsx", "text={state().message}", "own", "the person's reject reason; mini/footer.values.test.tsx"],
  ["mini/footer.command.tsx", "field?.setText(\"\")", "orbit", "empty"],
  // Other inputs.
  ["component/dialog-worktree-name.tsx", "input.value = Slug.create()", "orbit", "a name Orbit makes"],
  ["ui/dialog.tsx", "if (editor instanceof InputRenderable) editor.value = \"\"", "orbit", "empty"],
  ["ui/dialog.tsx", "else editor.setText(\"\")", "orbit", "empty"],
  ["routes/session/permission.tsx", "input.setText(\"\")", "orbit", "empty"],
  ["component/retry-provider.tsx", "if (options.value) this.value = options.value", "orbit", "not text"],
  ["component/retry-provider.tsx", "node.value = props.value", "orbit", "not text"],
  ["simulation/semantics.ts", "Object.defineProperty(renderable, key, { value: definition, configurable: true })", "orbit", "a property's definition, not a field's value"],
  // Buffers that measure or draw and are never a field.
  ["prompt/display.ts", "probe.setText(grapheme)", "orbit", "measures a grapheme's width"],
  ["mini/footer.view.tsx", "buffer.setText(text)", "orbit", "measures the status line, a drawn text the guard covers"],
  ["util/renderer.ts", "setText: TextBuffer.prototype.setText,", "orbit", "the guard of drawn text, not an editable"],
  ["util/renderer.ts", "setText(this: TextBuffer, text: string) {", "orbit", "the guard of drawn text, not an editable"],
  ["util/renderer.ts", "drawn.setText.call(this, bodyText(text))", "orbit", "the guard of drawn text, not an editable"],
  ["util/renderer.ts", "TextBuffer.prototype.setText = primitives.setText", "orbit", "the guard of drawn text, not an editable"],
]

/**
 * The lines of one file that mention a name above, or write a value to an editable some other way: an assignment to
 * `value`, an `Object.assign`, `Object.defineProperty` or `Reflect.set` that names `value`, a `value` or a spread an
 * `<input>` or `<textarea>` is drawn with. Each editable element is a line too. A plain import is not a mention.
 */
function census(file: string, text: string) {
  const source = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const tracked = new Set(
    Object.entries(names).flatMap(([name, scope]) => (scope === "src" || scope === file ? [name] : [])),
  )
  const lines = new Set<number>()
  const at = (node: ts.Node) => lines.add(source.getLineAndCharacterOfPosition(node.getStart(source)).line)
  const named = (node: ts.Node, name: string) =>
    (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === name
  const visit = (node: ts.Node): void => {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && ts.isIdentifier(node.tagName)) {
      const tag = node.tagName.text
      const prop =
        tag === "input" || tag === "textarea"
          ? "value"
          : Object.hasOwn(components, tag)
            ? components[tag as keyof typeof components]
            : undefined
      if (tag === "input" || tag === "textarea") at(node)
      for (const attribute of node.attributes.properties)
        if (prop && (ts.isJsxSpreadAttribute(attribute) || attribute.name.getText(source) === prop)) at(attribute)
      // The tag names the component; what it is given is read above.
      node.attributes.forEachChild(visit)
      return
    }
    if (ts.isJsxClosingElement(node)) return
    if (ts.isImportSpecifier(node) && !node.propertyName) return
    if (ts.isIdentifier(node) || ts.isStringLiteralLike(node))
      if (tracked.has(node.text) || Object.hasOwn(components, node.text)) at(node)
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
      ((ts.isPropertyAccessExpression(node.left) && node.left.name.text === "value") ||
        (ts.isElementAccessExpression(node.left) && named(node.left.argumentExpression, "value")))
    )
      at(node)
    if (
      ts.isCallExpression(node) &&
      /^(Object\.(assign|defineProperty|defineProperties)|Reflect\.(set|defineProperty))$/.test(
        node.expression.getText(source),
      ) &&
      node.arguments.some(
        (argument) =>
          named(argument, "value") ||
          (ts.isObjectLiteralExpression(argument) &&
            argument.properties.some((property) => !!property.name && named(property.name, "value"))),
      )
    )
      at(node)
    ts.forEachChild(node, visit)
  }
  visit(source)
  const all = text.split("\n")
  return [...lines].toSorted((a, b) => a - b).map((line) => all[line].trim())
}

const root = path.join(import.meta.dir, "..", "src")

test("every place that puts a value in an input or a text area is listed with its source", async () => {
  const found: string[] = []
  for await (const file of new Glob("**/*.{ts,tsx}").scan({ cwd: root })) {
    const name = file.replaceAll("\\", "/")
    for (const line of census(name, await Bun.file(path.join(root, file)).text())) found.push(`${name} | ${line}`)
  }
  expect(found.toSorted()).toEqual(sites.map(([file, line]) => `${file} | ${line}`).toSorted())
})

test("every forwarder a row hands its value to is followed, and each has a caller", () => {
  const via = new Set(sites.flatMap(([, , source]) => (source.startsWith("via ") ? [source.slice(4)] : [])))
  const forwarders = [...Object.keys(names), ...Object.keys(components)].filter(
    (name) => !["insertText", "setText", "setTextOwned", "replaceText", "replaceTextOwned", "initialValue"].includes(name),
  )
  expect([...via].toSorted()).toEqual(forwarders.toSorted())
})

// Round 7: the census read call spellings (`r.set(`, `restore(`), so `target?.set({` (/undo) and
// `composer.replacePrompt(` (Mini's undo of a queued prompt, which is `restore`) were missed. Each spelling a caller can
// write is found, and none of the controls is. Mutation: go back to round 6's pattern and the spelling rows fail.
test.each([
  ["a call", "ref.replacePrompt(value)"],
  ["an optional call", "ref?.replacePrompt(value)"],
  ["a non-null call", "ref!.replacePrompt(value)"],
  ["a call of a call", "prompt()?.replacePrompt(value)"],
  ["a bracket", 'ref["replacePrompt"](value)'],
  ["a template bracket", "ref[`replacePrompt`](value)"],
  ["a destructure", "const { replacePrompt } = ref"],
  ["a destructure under another name", "const { replacePrompt: put } = ref"],
  ["an alias", "const api = { put: ref.replacePrompt }"],
  ["a function handed on", "load().then(ref.replacePrompt)"],
  ["a call through call", "ref.replacePrompt.call(ref, value)"],
  ["an import under another name", 'import { replacePrompt as put } from "./x"'],
  ["an export under another name", "export { replacePrompt as put }"],
  ["a field", "navigate({ type: 'home', initialPrompt: value })"],
  ["a shorthand field", "navigate({ type: 'home', initialPrompt })"],
  ["a primitive, optional", "area?.insertText(value)"],
  ["a primitive, bound", "const put = area.setText.bind(area)"],
  ["a value assigned", "input.value = value"],
  ["a value assigned with ??=", "input.value ??= value"],
  ["a value assigned through a bracket", 'input["value"] = value'],
  ["a value given by Object.assign", "Object.assign(input, { value })"],
  ["a value given by Reflect.set", 'Reflect.set(input, "value", value)'],
  ["a value an input is drawn with", "const x = <input value={value} />"],
  ["a spread an input is drawn with", "const x = <textarea {...props} />"],
  ["a DialogPrompt value", "const x = <DialogPrompt title='t' value={value} />"],
  ["a DialogPrompt spread", "const x = <DialogPrompt {...props} />"],
  ["a DialogPrompt called", "const x = DialogPrompt({ value })"],
  ["a DialogPrompt under another name", "const Ask = DialogPrompt"],
])("the census finds %s", (_, line) => {
  expect(census("spelling.tsx", `const a = 1\n${line}\nconst b = 2\n`)).toContain(line)
})

test.each([
  ["a comment", "// ref.replacePrompt(value)"],
  ["a longer name", "ref.replacePromptLater(value)"],
  ["a plain import", 'import { DialogPrompt } from "./x"'],
  ["a DialogPrompt with no value", "const x = <DialogPrompt title='t' />"],
  ["another file's restore", "restore(value)"],
  ["a value read", "const v = input.value"],
  ["a map's set", "map.set(key, value)"],
])("the census passes over %s", (_, line) => {
  expect(census("spelling.tsx", `const a = 1\n${line}\nconst b = 2\n`)).toEqual([])
})
