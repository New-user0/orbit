import { expect, test } from "bun:test"
import { Glob } from "bun"
import path from "node:path"

// sweep-m6-a-tui-frames, round 6 (class 9): every place the terminal UI and Mini put a value into an input or a text
// area, with where that value comes from and what is done to it. An editable value is what Enter sends, so the renderer's
// guard leaves it alone (util/renderer.ts):
//
// - own: the person wrote it (typed, pasted, history, the stash, a draft, a failed send, their editor, a queued prompt, a
//   message they sent). Put back byte for byte.
// - foreign: a folder, a server, a plugin, a model or another client chose it. Written out with `plain` or `bodyText`
//   before it is put there, so the field never holds a control or format character the person did not put there.
// - orbit: Orbit's own text (a constant, an empty field, a label it makes), or no value at all.
//
// A new call site fails this test until it is added here with its source; a foreign one also needs a drawn row (the test
// named in its entry) that fails when its escape is dropped.

const root = path.join(import.meta.dir, "..", "src")

// The calls that put a value in an input or a text area, and the ones that hand a value on to one: a `DialogPrompt` (its
// `value` is its text box's first value), `Prompt.set` and a route's `prompt`, and Mini's `restore` and `fill`.
const pattern =
  /\.(insertText|setText|setTextOwned|replaceText|replaceTextOwned)\(|initialValue[=:]|\.value = |<DialogPrompt\b|\b(r|composer|target)\.set\(|prompt\(\)\?\.set\(|\bprompt: (\{|prompt\b|startupPrompt)/
// Mini's prompt puts a value in through its own two helpers.
const mini = { file: "mini/footer.prompt.tsx", pattern: /^\s*(restore|fill)\(/ }

type Source = "own" | "foreign" | "orbit"
// [file, the call's line, its source, what is done to it and the row that pins it]
const sites: [string, string, Source, string][] = [
  // The full-screen prompt (component/prompt/index.tsx).
  ["component/prompt/index.tsx", "input.insertText(bodyText(evt.data.text))", "foreign", "another client's text (tui.prompt.append): bodyText; prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "input.setText(normalized)", "own", "the person's editor (/editor); prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "input.insertText(text + \" \")", "foreign", "a skill's name from /skills, `@${plain(skill)}`; prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "input.setText(prompt.text)", "own", "Prompt.set: its callers are listed below"],
  ["component/prompt/index.tsx", "input.setText(saved.prompt.text)", "own", "the tab's draft; prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "input.setText(entry.prompt.text)", "own", "Stash pop; prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "input.setText(entry.prompt.text)", "own", "Stash list; prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "input.setText(item.text)", "own", "history, up arrow; prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "input.setText(item.text)", "own", "history, down arrow; prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "input.setText(item.text)", "own", "history search; prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "stash.push({ prompt: { ...store.prompt, directory: undefined, time: undefined } })", "own", "stores the person's draft"],
  ["component/prompt/index.tsx", "input.setText(entry.text)", "own", "a refused send put back; prompt-values.test.tsx"],
  ["component/prompt/index.tsx", "? { prompt: { ...unwrap(current) }, cursor: current.text.length }", "own", "stores the person's draft"],
  ["component/prompt/index.tsx", "saveDraft(sessionID, { prompt: { ...unwrap(store.prompt) }, cursor: input.cursorOffset })", "own", "stores the person's draft"],
  ["component/prompt/index.tsx", "input.insertText(virtualText + \" \")", "orbit", "the `[Pasted ~N lines]` label"],
  ["component/prompt/index.tsx", "input.insertText(part.text)", "own", "the person's paste, expanded"],
  ["component/prompt/index.tsx", "if (attachments.rest) input.insertText(attachments.rest)", "own", "the person's paste"],
  ["component/prompt/index.tsx", "input.insertText(normalizedText)", "own", "the person's paste"],
  ["component/prompt/index.tsx", "input.insertText(textToInsert)", "orbit", "the `[Image N]` label"],
  ["component/prompt/index.tsx", "input.setText(text)", "foreign", "a next-prompt suggestion (fillPrompt), plain in `ghost`; prompt-suggestion.test.tsx"],
  ["component/prompt/vim-adapter.ts", "input.insertText(edit.insert)", "own", "a Vim edit of the person's text"],
  // The @ and / lists (component/prompt/autocomplete.tsx).
  ["component/prompt/autocomplete.tsx", "input.insertText(append)", "foreign", "a file, folder, agent, skill or reference name: plain; prompt-values.test.tsx"],
  ["component/prompt/autocomplete.tsx", "input.insertText(plain(directory))", "foreign", "a folder for /cd: plain; prompt-values.test.tsx"],
  ["component/prompt/autocomplete.tsx", "initialValue: {", "orbit", "a resource's first value, not a field"],
  ["component/prompt/autocomplete.tsx", "props.input().insertText(newText)", "foreign", "a command's name: plain; prompt-values.test.tsx"],
  ["component/prompt/autocomplete.tsx", "input.insertText(\"@\" + plain(selectedPath) + \"/\")", "foreign", "a folder opened with Tab: plain; prompt-values.test.tsx"],
  // Prompt.set and a route's prompt.
  ["app.tsx", "prompt: startupPrompt,", "own", "--prompt"],
  ["app.tsx", "route.navigate({ type: \"session\", sessionID: match, prompt: startupPrompt })", "own", "--prompt"],
  ["app.tsx", ".then((result) => route.navigate({ type: \"session\", sessionID: result.id, prompt: startupPrompt }))", "own", "--prompt"],
  ["app.tsx", ".then((result) => route.navigate({ type: \"session\", sessionID: result.id, prompt: startupPrompt }))", "own", "--prompt"],
  ["routes/home.tsx", "if (startup) r.set({ text: startup, files: [], agents: [], pasted: [] })", "own", "--prompt"],
  ["routes/home.tsx", "untrack(() => composer.set(prompt))", "own", "a route's prompt: its sources are the `prompt:` rows"],
  ["routes/session/index.tsx", "r.set(route.prompt)", "own", "a route's prompt: its sources are the `prompt:` rows"],
  ["routes/session/index.tsx", "target.set(appendPrompt(target.current, { ...projectedPromptInput(queued.payload), pasted: [] }))", "own", "the person's queued prompt, undone; prompt-values.test.tsx"],
  ["routes/session/index.tsx", "prompt()?.set({ text: message.command, pasted: [] })", "own", "a shell command the person ran, rewound"],
  ["routes/session/index.tsx", "prompt()?.set({ text: `/${plain(message.name)} `, pasted: [] })", "foreign", "a skill's name, rewound: plain; rewind-command.test.tsx"],
  ["routes/session/index.tsx", "prompt()?.set({ ...projectedPromptInput(message), pasted: [] })", "own", "a prompt the person sent, rewound"],
  ["routes/session/dialog-fork.tsx", "prompt: prompt", "own", "a prompt the person sent, forked"],
  ["component/dialog-error-details.tsx", "prompt: {", "foreign", "a server's error, investigated: bodyText; prompt-values.test.tsx"],
  ["mini/stream-v2.transport.ts", "prompt: { messageID: item.id, ...messagePrompt(item.payload) },", "orbit", "a message's prompt for the transcript, not a field"],
  // DialogPrompt (ui/dialog-prompt.tsx) and its callers.
  ["ui/dialog-prompt.tsx", "textarea.setText(next)", "own", "the person's editor (ctrl+g)"],
  ["ui/dialog-prompt.tsx", "initialValue={props.value}", "own", "`value`: each caller below says where it comes from"],
  ["component/dialog-agent-create.tsx", "<DialogPrompt", "own", "the agent's name, as the person typed it"],
  ["component/dialog-agent-create.tsx", "<DialogPrompt", "own", "the agent's prompt or description, as the person wrote it"],
  ["component/dialog-flow-runs.tsx", "<DialogPrompt", "orbit", "no value"],
  ["component/dialog-integration.tsx", "<DialogPrompt", "foreign", "an account's label: plain; dialog-integration.test.tsx"],
  ["component/dialog-integration.tsx", "<DialogPrompt", "orbit", "no value (an API key)"],
  ["component/dialog-integration.tsx", "<DialogPrompt", "orbit", "no value (an authorization code)"],
  ["component/dialog-integration.tsx", "<DialogPrompt", "foreign", "a field's default: bodyText; dialog-integration.test.tsx"],
  ["component/dialog-integration.tsx", "<DialogPrompt", "orbit", "no value (a custom answer)"],
  ["component/dialog-open.tsx", "<DialogPrompt", "orbit", "no value"],
  ["component/dialog-session-rename.tsx", "<DialogPrompt", "foreign", "a session's title: plain"],
  ["plugin/api.tsx", "<DialogPrompt", "foreign", "a plugin's value: bodyText; body-sinks.test.tsx"],
  ["feature-plugins/system/storybook/session-tabs.tsx", "<DialogPrompt", "orbit", "a story fixture's own tab title"],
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
  ["mini/footer.prompt.tsx", "{ initialValue: [] as Auto[] },", "orbit", "a resource's first value, not a field"],
  ["mini/footer.prompt.tsx", "copy.source.text.value = text", "own", "a mention's text, read from the prompt"],
  ["mini/footer.prompt.tsx", "area.setText(value.text)", "own", "restore: its callers are the restore and fill rows"],
  ["mini/footer.prompt.tsx", "fill(shown.value, true)", "foreign", "a next-prompt suggestion, plain in `ghost`; mini/prompt-suggestion.test.tsx"],
  ["mini/footer.prompt.tsx", "fill(shown.value, false)", "foreign", "a next-prompt suggestion, plain in `ghost`; mini/prompt-suggestion.test.tsx"],
  ["mini/footer.prompt.tsx", "restore(shellMode ? { text: value.slice(1), parts: [], mode: \"shell\" } : { text: value, parts: [] })", "foreign", "fill: the suggestion, plain in `ghost`"],
  ["mini/footer.prompt.tsx", "restore(draft)", "own", "the person's draft"],
  ["mini/footer.prompt.tsx", "restore(draft)", "own", "the person's draft"],
  ["mini/footer.prompt.tsx", "restore(value, next.cursor)", "own", "history; mini/footer.values.test.tsx"],
  ["mini/footer.prompt.tsx", "restore({", "own", "the person's editor; mini/footer.values.test.tsx"],
  ["mini/footer.prompt.tsx", "restore(current)", "own", "the person's draft, after the editor failed"],
  ["mini/footer.prompt.tsx", "restore(next)", "own", "a refused send put back; mini/footer.values.test.tsx"],
  ["mini/footer.prompt.tsx", "area.setText(\"\")", "orbit", "empty"],
  ["mini/footer.prompt.tsx", "area.insertText(value + \" \")", "orbit", "the `[Image N]` label"],
  ["mini/footer.prompt.tsx", "if (resolved?.rest) target.insertText(resolved.rest)", "own", "the person's paste"],
  ["mini/footer.prompt.tsx", "if (!resolved) target.insertText(normalized)", "own", "the person's paste"],
  ["mini/footer.prompt.tsx", "area.insertText(text)", "foreign", "a command's name: plain; mini/footer.values.test.tsx"],
  ["mini/footer.prompt.tsx", "area.insertText(append)", "foreign", "a file, folder or agent name: plain; mini/footer.values.test.tsx"],
  ["mini/footer.prompt.tsx", "part.source.text.value = text", "foreign", "the mention's text, as inserted"],
  ["mini/footer.prompt.tsx", "area.insertText(\"@\" + plain(next.value))", "foreign", "a folder opened: plain; mini/footer.values.test.tsx"],
  ["mini/footer.permission.tsx", "area.setText(props.text)", "own", "the person's reject reason; mini/footer.values.test.tsx"],
  ["mini/footer.command.tsx", "field?.setText(\"\")", "orbit", "empty"],
  // Other inputs.
  ["component/dialog-worktree-name.tsx", "input.value = Slug.create()", "orbit", "a name Orbit makes"],
  ["ui/dialog-select.tsx", "input.value = value", "own", "the person's filter, put back"],
  ["ui/dialog-select.tsx", "if (props.initialFilter) input.value = props.initialFilter", "own", "--resume"],
  ["ui/dialog.tsx", "if (editor instanceof InputRenderable) editor.value = \"\"", "orbit", "empty"],
  ["ui/dialog.tsx", "else editor.setText(\"\")", "orbit", "empty"],
  ["routes/session/permission.tsx", "input.setText(\"\")", "orbit", "empty"],
  ["component/retry-provider.tsx", "if (options.value) this.value = options.value", "orbit", "not text"],
  ["component/retry-provider.tsx", "node.value = props.value", "orbit", "not text"],
  // Buffers that measure and are never drawn as a field.
  ["prompt/display.ts", "probe.setText(grapheme)", "orbit", "measures a grapheme's width"],
  ["mini/footer.view.tsx", "buffer.setText(text)", "orbit", "measures the status line, a drawn text the guard covers"],
]

test("every call that puts a value in an input or a text area is listed with its source", async () => {
  const found: string[] = []
  for await (const file of new Glob("**/*.{ts,tsx}").scan({ cwd: root })) {
    const name = file.replaceAll("\\", "/")
    // The guard itself, which calls the primitives it wraps.
    if (name === "util/renderer.ts") continue
    const lines = (await Bun.file(path.join(root, file)).text()).split("\n")
    for (const line of lines)
      if (pattern.test(line) || (name === mini.file && mini.pattern.test(line))) found.push(`${name} | ${line.trim()}`)
  }
  expect(found.toSorted()).toEqual(sites.map(([file, line]) => `${file} | ${line}`).toSorted())
})

