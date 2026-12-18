import { expect, test } from "bun:test"
import { Glob } from "bun"
import path from "node:path"
import ts from "typescript"

// sweep-m6-a-tui-frames, rounds 6 to 8 (class 9): every place the terminal UI and Mini put a value into an input or a text
// area, with where that value comes from and what is done to it. An editable value is what Enter sends, so the renderer's
// guard leaves it alone (util/renderer.ts). Every change to one goes through `putOwn` or `putForeign` (util/put.ts), and the
// caller chooses which:
//
// - own: the person wrote it (typed, pasted, history, the stash, a draft, a failed send, their editor, a queued prompt, a
//   message they sent) or Orbit did (a label, an empty field). `putOwn` puts it back byte for byte. A stored prompt that
//   is not the person's is written out before it gets here: an imported session's prompt, slash command and `!` command
//   when the import stores them (SessionTransfer, round 9), and a child session's prompt (`origin: "agent"`), which a
//   model or a command's subtask wrote, in `projectedPromptInput`.
// - foreign: a folder, a server, a plugin, a model or another client chose it. `putForeign` writes it out with `bodyText`
//   first, so the field never holds a control or format character the person did not put there.
// - orbit: Orbit's own text (a constant, an empty field, a label it makes), no value at all, or a mention that puts
//   nothing in a field (a definition, a type, a signal of the same name).
// - via a forwarder: the value is the caller's, handed on. Every caller of a forwarder is found by its name, so each has a
//   row of its own here.
//
// Two censuses close the class. The symbol census (the bottom of this file) asks the TypeScript checker for every call,
// assignment, alias and destructuring that resolves to a member of OpenTUI's editable types that takes text in
// (`insertText`, `insertChar`, `setText`, `handlePaste`, `replaceText`, `deleteRange`, an input's `value` and the rest), and
// fails for one outside util/put.ts. That is the guarantee: a new spelling, or a new name for a forwarder, cannot reach a
// field without it. The name census (this table) lists the callers of `putOwn` and `putForeign`, the forwarders that
// hand a value on to them and the props that carry a value to an input, each with its source, so that a caller using
// `putOwn` for text the person did not write is a row that says so. TypeScript's own parser reads each file, so a comment
// cannot hide code from it, and it finds every mention of a name below however it is written: `a.x(`, `a?.x(`, `a!.x(`,
// `a["x"](`, `const { x } =`, `{ x: y }`, `.then(x)`, `x.call(`, an import or export under another name. A new mention fails
// this test until it is listed here with its source; a foreign one also needs a drawn row (the test named in its entry)
// that fails when its escape is dropped.

// The names that carry a value on: the two functions every change to an editable goes through (util/put.ts), and Orbit's
// functions, methods and fields that hand a value on to them. A forwarder whose name is common elsewhere has a name of its
// own (`replacePrompt`, `initialPrompt`), so that every mention is one of it. OpenTUI's own mutators (`setText`,
// `insertText`, `insertChar`, `handlePaste`, `deleteRange` and the rest) are not names here: the symbol census below finds
// them by what they resolve to, so a new one, or a new spelling of one, fails the test with no name to forget.
const names = {
  putOwn: "src",
  putForeign: "src",
  initialValue: "src",
  // The full-screen prompt's ref (component/prompt/index.tsx) and Mini's prompt (mini/footer.prompt.tsx).
  replacePrompt: "src",
  // A route's prompt, put in the prompt when the route draws it (routes/home.tsx, routes/session/index.tsx).
  initialPrompt: "src",
  // A select's filter (ui/dialog-select.tsx).
  setFilter: "src",
  // Functions of one file: not exported, so every caller is in that file.
  fillPrompt: "component/prompt/index.tsx",
  pasteInputText: "component/prompt/index.tsx",
  restore: "mini/footer.prompt.tsx",
  fill: "mini/footer.prompt.tsx",
  pastePrompt: "mini/footer.prompt.tsx",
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
  ["component/prompt/index.tsx", "replacePrompt(prompt) {", "orbit", "PromptRef.replacePrompt: its callers are its rows"],
  // The prompt's text area wraps its own setText and insertText to end a Vim selection; the wrapper passes the value on.
  // The @ and / lists (component/prompt/autocomplete.tsx).
  ["component/prompt/autocomplete.tsx", "initialValue: {", "orbit", "a resource's first value, not a field"],
  // PromptRef.replacePrompt's callers.
  ["routes/home.tsx", "if (startup) r.replacePrompt({ text: startup, files: [], agents: [], pasted: [] })", "own", "--prompt"],
  ["routes/home.tsx", "untrack(() => composer.replacePrompt(prompt))", "via initialPrompt", "a route's prompt"],
  ["routes/session/index.tsx", "r.replacePrompt(route.initialPrompt)", "via initialPrompt", "a route's prompt"],
  ["routes/session/index.tsx", "target.replacePrompt(appendPrompt(target.current, { ...projectedPromptInput(queued.payload), pasted: [] }))", "own", "the person's queued prompt, undone; prompt-values.test.tsx"],
  ["routes/session/index.tsx", "prompt()?.replacePrompt({ text: message.command, pasted: [] })", "own", "a shell command the person ran, rewound; an imported one was stored written out (SessionTransfer); prompt/stored-prompts.test.tsx"],
  ["routes/session/index.tsx", "prompt()?.replacePrompt({ text: `/${plain(message.name)} `, pasted: [] })", "foreign", "a skill's name, rewound: plain; rewind-command.test.tsx"],
  ["routes/session/index.tsx", "prompt()?.replacePrompt({ ...projectedPromptInput(message), pasted: [] })", "own", "a prompt the person sent, rewound; an imported one was stored written out (SessionTransfer) and a child session's is written out by projectedPromptInput; prompt/stored-prompts.test.tsx"],
  ["routes/session/index.tsx", "target?.replacePrompt({", "own", "a prompt the person sent, taken back by /undo; prompt-values.test.tsx; an imported one was stored written out (SessionTransfer) and a child session's is written out by projectedPromptInput; prompt/stored-prompts.test.tsx"],
  // A route's prompt: where one is made, and where it is read.
  ["context/route.tsx", "initialPrompt?: PromptInfo", "orbit", "HomeRoute's type"],
  ["context/route.tsx", "initialPrompt?: PromptInfo", "orbit", "SessionRoute's type"],
  ["app.tsx", "initialPrompt: startupPrompt,", "own", "--prompt"],
  ["app.tsx", "initialPrompt: local.permission.modeState.carried() ?? startupPrompt,", "own", "--prompt, or what the person sent on the home a --continue start passed through (`carried`); dialog-bypass.test.tsx"],
  ["app.tsx", "route.navigate({ type: \"session\", sessionID: result.id, initialPrompt: prompt })", "own", "--prompt, or what the person sent on the home a --fork start passed through (`carried`); dialog-bypass.test.tsx"],
  ["routes/session/dialog-fork.tsx", "initialPrompt: prompt", "own", "a prompt the person sent, forked; an imported one was stored written out (SessionTransfer) and a child session's is written out by projectedPromptInput; prompt/stored-prompts.test.tsx"],
  ["component/dialog-error-details.tsx", "initialPrompt: {", "foreign", "a server's error, investigated: bodyText; prompt-values.test.tsx"],
  ["plugin/api.tsx", "host.route.navigate({ ...destination, initialPrompt: undefined })", "orbit", "a plugin's route carries no prompt; body-sinks.test.tsx"],
  ["routes/home.tsx", "if (r && !route.initialPrompt && !startup) {", "orbit", "reads whether there is one"],
  ["routes/home.tsx", "const prompt = route.initialPrompt", "via initialPrompt", "handed to replacePrompt below"],
  ["routes/session/index.tsx", "if (!args.prompt || route.initialPrompt?.text !== args.prompt || current.current.text !== args.prompt) return", "orbit", "compares it"],
  ["routes/session/index.tsx", "if (seeded || !route.initialPrompt || !r) return", "orbit", "reads whether there is one"],
  // DialogPrompt (ui/dialog-prompt.tsx) and the values it is given.
  ["ui/dialog-prompt.tsx", "export function DialogPrompt(props: DialogPromptProps) {", "orbit", "its definition"],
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
  ["component/dialog-open.tsx", "select?.setFilter(next.filter)", "own", "the person's filter, put back when they go back a step"],
  ["component/dialog-open.tsx", "const [filter, setFilter] = createSignal(\"\")", "orbit", "a signal of the same name"],
  ["component/dialog-open.tsx", "onFilter={setFilter}", "orbit", "the signal, given what the person types"],
  ["component/dialog-session-list.tsx", "export function DialogSessionList(props: { initialSearch?: string } = {}) {", "orbit", "its definition"],
  ["component/dialog-session-list.tsx", "const [filter, setFilter] = createSignal(props.initialSearch ?? \"\")", "orbit", "a signal of the same name"],
  ["component/dialog-session-list.tsx", "initialFilter={props.initialSearch}", "via DialogSessionList", "`initialSearch`"],
  ["component/dialog-session-list.tsx", "setFilter(query)", "orbit", "the signal, given what the person types"],
  ["app.tsx", "dialog.replace(() => <DialogSessionList initialSearch={args.resume} />, () => args.opened())", "own", "--resume"],
  // Forms: a field's default enters through formInitialValues (util/form.ts), which writes it out.
  ["routes/session/form.tsx", "initialValue={", "foreign", "a field's default, written out by formInitialValues; form.test.tsx"],
  ["routes/session/form.tsx", "initialValue={input()}", "own", "the person's custom answer, or a default written out by formInitialValues"],
  ["mini/footer.form.tsx", "initialValue={formInput(state(), current())}", "foreign", "a field's default, written out by formInitialValues; mini/footer.values.test.tsx"],
  // Mini's prompt (mini/footer.prompt.tsx).
  ["mini/footer.prompt.tsx", "replacePrompt: (prompt: RunPrompt, cursor?: number) => void", "orbit", "the composer's type"],
  ["mini/footer.prompt.tsx", "replacePrompt: restore,", "via restore", "the composer's replacePrompt is restore: its callers are its rows"],
  ["mini/footer.prompt.tsx", "{ initialValue: [] as Auto[] },", "orbit", "a resource's first value, not a field"],
  ["mini/footer.prompt.tsx", "copy.source.text.value = text", "own", "a mention's text, read from the prompt"],
  ["mini/footer.prompt.tsx", "restore(draft)", "own", "the person's draft"],
  ["mini/footer.prompt.tsx", "restore(draft)", "own", "the person's draft"],
  ["mini/footer.prompt.tsx", "restore(value, next.cursor)", "own", "history, and a resumed session's prompts, of which an imported one was stored written out (SessionTransfer) and a child session's is written out by projectedPromptInput; mini/footer.values.test.tsx"],
  ["mini/footer.prompt.tsx", "restore({", "own", "the person's editor; mini/footer.values.test.tsx"],
  ["mini/footer.prompt.tsx", "restore(current)", "own", "the person's draft, after the editor failed"],
  ["mini/footer.prompt.tsx", "restore(next)", "own", "a refused send put back; mini/footer.values.test.tsx"],
  ["mini/footer.view.tsx", "composer.replacePrompt(next, promptOffsetWidth(next.text))", "own", "the person's queued prompt, undone; mini/footer.values.test.tsx"],
  ["mini/footer.prompt.tsx", "part.source.text.value = text", "foreign", "the mention's text, as inserted"],
  ["mini/footer.permission.tsx", "export function RejectField(props: {", "orbit", "its definition"],
  ["mini/footer.permission.tsx", "text={state().message}", "own", "the person's reject reason; mini/footer.values.test.tsx"],
  // Other inputs.
  ["component/retry-provider.tsx", "if (options.value) this.value = options.value", "orbit", "not text"],
  ["component/retry-provider.tsx", "node.value = props.value", "orbit", "not text"],
  ["simulation/semantics.ts", "Object.defineProperty(renderable, key, { value: definition, configurable: true })", "orbit", "a property's definition, not a field's value"],
  // Buffers that measure or draw and are never a field.
  ["component/dialog-worktree-name.tsx", "putOwn(input, Slug.create(), \"value\")", "orbit", "a name Orbit makes"],
  ["component/prompt/autocomplete.tsx", "putForeign(input, \"@\" + plain(selectedPath) + \"/\", {", "foreign", "a folder opened with Tab: plain; prompt-values.test.tsx"],
  ["component/prompt/autocomplete.tsx", "putForeign(input, append, { replace: [startCursor.row, startCursor.col, endCursor.row, endCursor.col] })", "foreign", "a file, folder, agent, skill or reference name: plain, then written out; prompt-values.test.tsx"],
  ["component/prompt/autocomplete.tsx", "putForeign(input, plain(directory), { replace: [start.row, start.col, end.row, end.col] })", "foreign", "a folder for /cd: plain; prompt-values.test.tsx"],
  ["component/prompt/autocomplete.tsx", "putForeign(props.input(), newText, { replace: [0, 0, cursor.row, cursor.col] })", "foreign", "a command's name: plain; prompt-values.test.tsx"],
  ["component/prompt/autocomplete.tsx", "putOwn(input, \"\", { replace: [start.row, start.col, end.row, end.col] })", "orbit", "takes the typed range out of the field"],
  ["component/prompt/index.tsx", "async function pasteInputText(text: string, changed: () => boolean) {", "orbit", "pasteInputText: its callers are its rows"],
  ["component/prompt/index.tsx", "await pasteInputText(content.data, changed)", "own", "the person's clipboard paste"],
  ["component/prompt/index.tsx", "fillPrompt(shown.value, false, putForeign)", "foreign", "a next-prompt suggestion, plain in `ghost`; prompt-suggestion.test.tsx"],
  ["component/prompt/index.tsx", "fillPrompt(shown.value, true, putForeign)", "foreign", "a next-prompt suggestion, plain in `ghost`; prompt-suggestion.test.tsx"],
  ["component/prompt/index.tsx", "function fillPrompt(value: string, edit: boolean, put: Put) {", "orbit", "fillPrompt: each caller names the function that puts its text"],
  ["component/prompt/index.tsx", "if (attachments.rest) putOwn(input, attachments.rest, \"insert\")", "own", "the person's paste"],
  ["component/prompt/index.tsx", "putForeign(input, evt.data.text, \"insert\")", "foreign", "another client's text (tui.prompt.append): written out by putForeign; prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "putForeign(input, text + \" \", \"insert\")", "foreign", "a skill's name from /skills, `@${plain(skill)}`; prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "putOwn(input, entry.prompt.text)", "own", "Stash pop and list; prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "putOwn(input, entry.prompt.text)", "own", "Stash pop and list; prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "putOwn(input, entry.text)", "own", "a refused send put back; prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "putOwn(input, item.text)", "own", "history (up, down, search); prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "putOwn(input, item.text)", "own", "history (up, down, search); prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "putOwn(input, item.text)", "own", "history (up, down, search); prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "putOwn(input, normalized)", "own", "the person's editor (/editor); prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "putOwn(input, normalizedText, \"insert\")", "own", "the person's paste"],
  ["component/prompt/index.tsx", "putOwn(input, part.text, \"insert\")", "own", "the person's paste, expanded"],
  ["component/prompt/index.tsx", "putOwn(input, prompt.text)", "via replacePrompt", "PromptRef.replacePrompt: its callers are its rows"],
  ["component/prompt/index.tsx", "putOwn(input, saved.prompt.text)", "own", "the tab's draft; prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "putOwn(input, textToInsert, \"insert\")", "orbit", "the `[Image N]` label"],
  ["component/prompt/index.tsx", "putOwn(input, virtualText + \" \", \"insert\")", "orbit", "the `[Pasted ~N lines]` label"],
  ["component/prompt/index.tsx", "void enqueuePaste((changed) => pasteInputText(normalizedText, changed))", "own", "the person's paste"],
  ["component/prompt/vim-adapter.ts", "putOwn(input, edit.insert, \"insert\")", "own", "a Vim edit of the person's text"],
  ["mini/footer.command.tsx", "if (field) putOwn(field, \"\")", "orbit", "empty"],
  ["mini/footer.form.tsx", "putOwn(area, value)", "own", "the person's answer, or a default written out by formInitialValues"],
  ["mini/footer.permission.tsx", "putOwn(area, props.text)", "via RejectField", "`text`"],
  ["mini/footer.prompt.tsx", "const fill = (value: string, edit: boolean, put: Put) => {", "orbit", "fill: each caller names the function that puts its text"],
  ["mini/footer.prompt.tsx", "const pastePrompt = (text?: string) => {", "orbit", "pastePrompt: its callers are its rows"],
  ["mini/footer.prompt.tsx", "const restore = (value: RunPrompt, cursor = stringWidth(value.text), put: Put = putOwn) => {", "orbit", "restore: its callers are its rows; `put` is putOwn unless fill gives putForeign"],
  ["mini/footer.prompt.tsx", "fill(shown.value, false, putForeign)", "foreign", "a next-prompt suggestion, plain in `ghost`; mini/prompt-suggestion.test.tsx"],
  ["mini/footer.prompt.tsx", "fill(shown.value, true, putForeign)", "foreign", "a next-prompt suggestion, plain in `ghost`; mini/prompt-suggestion.test.tsx"],
  ["mini/footer.prompt.tsx", "if (!resolved) putOwn(target, normalized, \"insert\")", "own", "the person's paste"],
  ["mini/footer.prompt.tsx", "if (resolved?.rest) putOwn(target, resolved.rest, \"insert\")", "own", "the person's paste"],
  ["mini/footer.prompt.tsx", "putForeign(area, \"@\" + plain(next.value), { replace: [start.row, start.col, end.row, end.col] })", "foreign", "a folder opened: plain; mini/footer.values.test.tsx"],
  ["mini/footer.prompt.tsx", "putForeign(area, append, { replace: [start.row, start.col, end.row, end.col] })", "foreign", "a file, folder or agent name: plain; mini/footer.values.test.tsx"],
  ["mini/footer.prompt.tsx", "putForeign(area, text, { replace: [start.row, start.col, end.row, end.col] })", "foreign", "a command's name: plain; mini/footer.values.test.tsx"],
  ["mini/footer.prompt.tsx", "putOwn(area, \"\")", "orbit", "empty"],
  ["mini/footer.prompt.tsx", "putOwn(area, \"\", { replace: [start.row, start.col, end.row, end.col] })", "orbit", "takes the typed range out of the field"],
  ["mini/footer.prompt.tsx", "putOwn(area, value + \" \", \"insert\")", "orbit", "the `[Image N]` label"],
  ["mini/footer.prompt.tsx", "restore(", "via fill", "fill, which hands restore the function that puts its text"],
  ["mini/footer.prompt.tsx", "return pastePrompt(event.bytes.length ? decodePasteBytes(event.bytes) : undefined)", "own", "the person's paste"],
  ["mini/footer.prompt.tsx", "run: () => pastePrompt(),", "own", "the person's paste"],
  ["prompt/display.ts", "putOwn(probe, grapheme)", "orbit", "measures a grapheme's width"],
  ["routes/session/form.tsx", "if (textarea) putOwn(textarea, \"\")", "orbit", "empty"],
  ["routes/session/form.tsx", "if (textarea) putOwn(textarea, value, \"insert\")", "own", "the person's paste"],
  ["routes/session/form.tsx", "putOwn(textarea, value, \"insert\")", "own", "the person's paste"],
  ["routes/session/form.tsx", "putOwn(val, input())", "own", "the person's custom answer, put back; form.test.tsx"],
  ["routes/session/permission.tsx", "putOwn(input, \"\")", "orbit", "empty"],
  ["ui/dialog-prompt.tsx", "putOwn(textarea, next)", "own", "the person's editor (ctrl+g)"],
  ["ui/dialog-select.tsx", "if (props.initialFilter) putOwn(input, props.initialFilter, \"value\")", "via DialogSelect", "`initialFilter`"],
  ["ui/dialog-select.tsx", "putOwn(input, value, \"value\")", "via setFilter", "DialogSelectRef.setFilter"],
  ["ui/dialog.tsx", "else putOwn(editor, \"\")", "orbit", "empty"],
  ["ui/dialog.tsx", "if (editor instanceof InputRenderable) putOwn(editor, \"\", \"value\")", "orbit", "empty"],
  ["util/put.ts", ";(target as Field).value = text", "orbit", "the one place an input's value is assigned"],
  ["util/put.ts", "export function putOwn(target: Area | Field, text: string, where: Where | \"value\" = \"set\") {", "orbit", "the two functions' own signatures"],
  ["util/put.ts", "export function putOwn(target: Area, text: string, where?: Where): void", "orbit", "the two functions' own signatures"],
  ["util/put.ts", "export function putOwn(target: Field, text: string, where: \"value\"): void", "orbit", "the two functions' own signatures"],
  ["util/put.ts", "export function putForeign(target: Area, text: string, where?: Where) {", "orbit", "the two functions' own signatures"],
  ["util/put.ts", "putOwn(target, bodyText(text), where)", "orbit", "putForeign: writes the text out, then putOwn puts it"],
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

test("every forwarder is followed to the call of one of the two functions, and each has a caller", () => {
  const via = new Set(sites.flatMap(([, , source]) => (source.startsWith("via ") ? [source.slice(4)] : [])))
  const forwarders = Object.keys(names).filter((name) => !["putOwn", "putForeign", "initialValue"].includes(name))
  // A name a row hands its value to has a row that is its caller, and a row marked `via` names only what is followed.
  expect(forwarders.filter((name) => !sites.some(([, line, source]) => source !== "orbit" && line.includes(name)))).toEqual([])
  expect([...via].filter((name) => ![...forwarders, ...Object.keys(components)].includes(name))).toEqual([])
  expect(Object.keys(components).filter((name) => !via.has(name))).toEqual([])
})

// A row that calls `putForeign` says its text is foreign (the drawn row that pins it is named in the row), and one that
// calls `putOwn` says it is the person's own, Orbit's or a forwarder's. A caller that picks the wrong one is a row that says so.
test("a row's source agrees with the function it calls", () => {
  const calls = sites.filter(([, line]) => /\bput(Own|Foreign)\b/.test(line) && !/^(import |(export )?function )/.test(line))
  expect(
    calls.flatMap(([file, line, source]) =>
      (/\bputForeign\b/.test(line) ? source === "foreign" : source !== "foreign")
        ? []
        : [`${file} | ${line} is ${source}`],
    ),
  ).toEqual([])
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
  ["a function of the two, optional", "area?.putOwn(value)"],
  ["a function of the two, handed on", "const put = putForeign"],
  ["a function of the two, handed on", "load().then(putOwn)"],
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

// Round 8: the forwarders that round 7 left out, each found in the one file whose function it is.
test.each([
  ["the full-screen prompt's fillPrompt", "component/prompt/index.tsx", "fillPrompt(evt.data.text, true, putOwn)"],
  ["the full-screen prompt's pasteInputText", "component/prompt/index.tsx", "load().then(pasteInputText)"],
  ["Mini's paste", "mini/footer.prompt.tsx", "pastePrompt(value)"],
  ["Mini's fill", "mini/footer.prompt.tsx", "fill(value, true, putOwn)"],
  ["Mini's restore", "mini/footer.prompt.tsx", "restore(value)"],
])("the census finds %s", (_, file, line) => {
  expect(census(file, `const a = 1\n${line}\nconst b = 2\n`)).toContain(line)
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

// Round 8: the census by symbol. Names missed one forwarder after another (`target?.set`, `replacePrompt`, `fillPrompt`,
// `pasteInputText`, `insertChar`, `handlePaste`), so the primitive is closed instead: the TypeScript checker resolves
// every property access, element access and destructuring to the declaration it means, and the test fails for any that
// resolves to a member of OpenTUI's editable types that takes text in, outside util/put.ts, which holds the only calls.
// The members are read from the types' own declarations, so one that a later OpenTUI adds fails until it is classified.
//
// What the census cannot see (round 9, stated rather than chased; the coordinator's decision of 18 Dec). Two ways of
// reaching a value pass it by, and both are allowed only inside util/put.ts, as every other change to a value is:
//
// - a synthetic key event: `handleKeyPress(key)` inserts `key.sequence`, but its parameter is a `KeyEvent`, so
//   `takesText` does not class it as taking text and it is in neither list below;
// - an aliased or destructured write to `value`: `({ v: input.value } = x)`, `[input.value] = x` or
//   `for (input.value of xs)`, which `written` does not read as a write.
//
// Nor can it resolve a key computed through a variable, `Reflect.get` by a string or a structural type written by hand.
// No site in src does any of these; a real one found later is a finding, a probe that adds one is not.
const editables = ["EditBuffer", "EditBufferRenderable", "TextareaRenderable", "InputRenderable"]

// Members that put text in, or take a range out of what the field holds. Every use is in util/put.ts.
const puts = [
  "setText",
  "setTextOwned",
  "replaceText",
  "replaceTextOwned",
  "insertChar",
  "insertText",
  "handlePaste",
  "deleteRange",
  "value",
  "initialValue",
]

// Members that take a string or an event and put nothing in the field's value: an id, a tab marker or a placeholder (drawn
// text, which the renderer's guard covers), a lookup by id, a paste handler that is set, and the event emitter's own
// registrations.
const notPuts = [
  "_defaultOptions",
  "_id",
  "_tabIndicator",
  "id",
  "tabIndicator",
  "placeholder",
  "findDescendantById",
  "getRenderable",
  "onPaste",
  "pasteHandler",
  "addListener",
  "emit",
  "listenerCount",
  "listeners",
  "off",
  "on",
  "once",
  "prependListener",
  "prependOnceListener",
  "rawListeners",
  "removeAllListeners",
  "removeListener",
]

const spellingRows = [
  ["a call", "area.insertText(x)"],
  ["an optional call", "area?.insertText(x)"],
  ["a non-null call", "area!.insertText(x)"],
  ["a bracket", 'area["insertText"](x)'],
  ["a template bracket", "area[`insertText`](x)"],
  ["a destructure", "const { insertText } = area"],
  ["a destructure under another name", "const { insertText: put } = area"],
  ["an alias", "const put = area.setText"],
  ["a bound method", "const put = area.setText.bind(area)"],
  ["a function handed on", "[x].forEach(area.insertText)"],
  ["setText on a buffer", "buffer.setText(x)"],
  ["setTextOwned", "buffer.setTextOwned(x)"],
  ["replaceText", "area.replaceText(x)"],
  ["replaceTextOwned", "buffer.replaceTextOwned(x)"],
  ["insertChar on a text area", "area.insertChar(x)"],
  ["insertChar on a buffer", "buffer.insertChar(x)"],
  ["handlePaste on a text area", "area.handlePaste(event)"],
  ["handlePaste on an input", "input.handlePaste(event)"],
  ["deleteRange", "area.deleteRange(0, 0, 0, 1)"],
  ["an input's value assigned", "input.value = x"],
  ["an input's value assigned with ??=", "input.value ??= x"],
  ["an input's value assigned through a bracket", 'input["value"] = x'],
  ["an input's value appended to", "input.value += x"],
  ["initialValue assigned", "area.initialValue = x"],
] as const

const spellingControls = [
  ["a value read", "const v = input.value"],
  ["a text read", "const v = area.plainText"],
  ["a buffer's text read", "const v = buffer.getText()"],
  ["a cursor moved", "area.cursorOffset = 1"],
  ["a map's set", "map.set(x, x)"],
  ["a method of the same name on another object", "const v = { setText(text: string) { return text } }.setText(x)"],
] as const

const virtualFile = path.join(root, "__spelling.tsx")

const spellings = [
  'import type { EditBuffer, InputRenderable, PasteEvent, TextareaRenderable } from "@opentui/core"',
  ...[...spellingRows, ...spellingControls].map(
    ([, line], index) =>
      `export function row${index}(area: TextareaRenderable, input: InputRenderable, buffer: EditBuffer, x: string, event: PasteEvent, map: Map<string, string>) {\n${line}\n}`,
  ),
].join("\n")

let building: ReturnType<typeof build> | undefined
const checked = () => (building ??= build())
async function build() {
  const config = ts.getParsedCommandLineOfConfigFile(
    path.join(import.meta.dir, "..", "tsconfig.json"),
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
        throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"))
      },
    },
  )
  const host = ts.createCompilerHost(config!.options)
  const real = { exists: host.fileExists, read: host.readFile, source: host.getSourceFile }
  const isVirtual = (name: string) => path.normalize(name) === path.normalize(virtualFile)
  host.fileExists = (name) => isVirtual(name) || real.exists.call(host, name)
  host.readFile = (name) => (isVirtual(name) ? spellings : real.read.call(host, name))
  host.getSourceFile = (name, options, onError, create) =>
    isVirtual(name) ? ts.createSourceFile(name, spellings, options) : real.source.call(host, name, options, onError, create)
  const files = await Array.fromAsync(new Glob("**/*.{ts,tsx}").scan({ cwd: root, absolute: true }))
  const created = ts.createProgram([...files, virtualFile], config!.options, host)
  return { program: created, checker: created.getTypeChecker() }
}

const inOpenTui = (file: ts.SourceFile) => file.fileName.replaceAll("\\", "/").includes("/@opentui/core/")

function editableMembers(checker: ts.TypeChecker, program: ts.Program) {
  return program
    .getSourceFiles()
    .filter(inOpenTui)
    .flatMap((file) => file.statements.filter(ts.isClassDeclaration))
    .filter((node) => node.name && editables.includes(node.name.text))
    .flatMap((node) =>
      checker
        .getPropertiesOfType(checker.getDeclaredTypeOfSymbol(checker.getSymbolAtLocation(node.name!)!))
        .map((property) => ({ owner: node.name!.text, property })),
    )
}

// A member takes text in when a parameter of it, or a setter's value, is a string or a paste event.
function takesText(checker: ts.TypeChecker, property: ts.Symbol) {
  const declaration = property.declarations?.[0]
  if (!declaration) return false
  const type = checker.getTypeOfSymbolAtLocation(property, declaration)
  const written = property.declarations?.some(
    (item) => ts.isSetAccessor(item) || ts.isPropertyDeclaration(item) || ts.isPropertySignature(item),
  )
    ? [type]
    : type
        .getCallSignatures()
        .flatMap((signature) =>
          signature.getParameters().map((parameter) => checker.getTypeOfSymbolAtLocation(parameter, declaration)),
        )
  return written.some((item) => /\b(string|PasteEvent)\b/.test(checker.typeToString(item)))
}

/** The lines of `file` that name a text-putting member of an editable, by what the name resolves to. */
function mutatorCalls(checker: ts.TypeChecker, file: ts.SourceFile) {
  const lines = new Set<number>()
  const isPut = (symbol: ts.Symbol | undefined) =>
    !!symbol &&
    puts.includes(symbol.name) &&
    (symbol.declarations ?? []).some(
      (declaration) =>
        inOpenTui(declaration.getSourceFile()) &&
        ts.isClassDeclaration(declaration.parent) &&
        editables.includes(declaration.parent.name?.text ?? ""),
    )
  // `value` and `initialValue` are read all over; only a write puts text in.
  const written = (node: ts.Node) => {
    const target = ts.isPropertyAccessExpression(node.parent) || ts.isElementAccessExpression(node.parent) ? node.parent : undefined
    const outer = target?.parent
    return (
      !!outer &&
      ((ts.isBinaryExpression(outer) &&
        outer.left === target &&
        outer.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        outer.operatorToken.kind <= ts.SyntaxKind.LastAssignment) ||
        ((ts.isPrefixUnaryExpression(outer) || ts.isPostfixUnaryExpression(outer)) &&
          (outer.operator === ts.SyntaxKind.PlusPlusToken || outer.operator === ts.SyntaxKind.MinusMinusToken)))
    )
  }
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) {
      const parent = node.parent
      const symbols =
        ts.isBindingElement(parent) && ts.isObjectBindingPattern(parent.parent)
          ? [checker.getTypeAtLocation(parent.parent)].flatMap((type) =>
              (type.isUnion() ? type.types : [type]).map((item) =>
                item.getProperty((parent.propertyName ?? parent.name).getText(file)),
              ),
            )
          : [checker.getSymbolAtLocation(node)]
      if (symbols.some(isPut) && (!["value", "initialValue"].includes(node.text) || written(node)))
        lines.add(file.getLineAndCharacterOfPosition(node.getStart(file)).line)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return [...lines].toSorted((a, b) => a - b).map((line) => file.text.split("\n")[line].trim())
}

test("every member of an editable that takes text in is classified, read from the types' own declarations", async () => {
  const { checker, program } = await checked()
  const members = editableMembers(checker, program)
  const named = new Set(members.map((member) => member.property.name))
  expect([...puts, ...notPuts].filter((name) => !named.has(name))).toEqual([])
  expect(
    members
      .filter(({ property }) => takesText(checker, property))
      .map(({ owner, property }) => `${owner}.${property.name}`)
      .filter((name) => ![...puts, ...notPuts].includes(name.split(".")[1]))
      .toSorted(),
  ).toEqual([])
}, 120_000)

test("nothing outside util/put.ts puts text in an editable", async () => {
  const { checker, program } = await checked()
  const found = program
    .getSourceFiles()
    .filter((file) => file.fileName.startsWith(root.replaceAll("\\", "/")) || file.fileName.startsWith(root))
    .filter((file) => file.fileName !== virtualFile.replaceAll("\\", "/") && !isVirtualName(file.fileName))
    .map((file) => [path.relative(root, file.fileName).replaceAll("\\", "/"), file] as const)
    .filter(([name]) => name !== "util/put.ts")
    .flatMap(([name, file]) => mutatorCalls(checker, file).map((line) => `${name} | ${line}`))
  expect(found).toEqual([])
}, 120_000)

function isVirtualName(name: string) {
  return path.normalize(name) === path.normalize(virtualFile)
}

test.each(spellingRows)("the symbol census finds %s", async (_, line) => {
  const { checker, program } = await checked()
  expect(mutatorCalls(checker, program.getSourceFile(virtualFile)!)).toContain(line)
}, 120_000)

test.each(spellingControls)("the symbol census passes over %s", async (_, line) => {
  const { checker, program } = await checked()
  expect(mutatorCalls(checker, program.getSourceFile(virtualFile)!)).not.toContain(line)
}, 120_000)
