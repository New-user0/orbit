import { EditBuffer, EditorView, OptimizedBuffer, StyledText, TextBuffer, type CliRenderer } from "@opentui/core"
import { body } from "@orbit/flow/plain"
import { isFallbackTitle } from "@orbit/util/session-title-fallback"

/**
 * A message body for the screen: model text, a stored prompt, tool output, a question preview or a tool error. Line breaks
 * and tabs stay; control characters and bidi overrides are written out, such as `\x1b` and `\u{202e}`, so an escape
 * sequence cannot act on the terminal and an approver can see that it was there. The escaping is `plain`'s, in
 * `@orbit/flow/plain`, and also writes out the line and paragraph separators, which the renderer draws as a space, and
 * the word joiner and zero-width no-break space, which it draws into a cell of their own, so the character after them is
 * lost.
 */
export function bodyText(text: string) {
  return body(text).replace(/[\u2028\u2029\u2060\ufeff]/g, (match) => `\\u{${match.charCodeAt(0).toString(16)}}`)
}

const drawn = {
  setText: TextBuffer.prototype.setText,
  append: TextBuffer.prototype.append,
  setStyledText: TextBuffer.prototype.setStyledText,
  drawText: OptimizedBuffer.prototype.drawText,
  setPlaceholderStyledText: EditorView.prototype.setPlaceholderStyledText,
  setEditText: EditBuffer.prototype.setText,
  setEditTextOwned: EditBuffer.prototype.setTextOwned,
  replaceEditText: EditBuffer.prototype.replaceText,
  replaceEditTextOwned: EditBuffer.prototype.replaceTextOwned,
}

const guarded = {
  setText(this: TextBuffer, text: string) {
    drawn.setText.call(this, bodyText(text))
  },
  append(this: TextBuffer, text: string) {
    drawn.append.call(this, bodyText(text))
  },
  setStyledText(this: TextBuffer, text: StyledText) {
    drawn.setStyledText.call(this, new StyledText(writtenOut(text.chunks)))
  },
  drawText(this: OptimizedBuffer, ...input: Parameters<OptimizedBuffer["drawText"]>) {
    input[0] = bodyText(input[0])
    drawn.drawText.apply(this, input)
  },
  setPlaceholderStyledText(this: EditorView, chunks: Parameters<EditorView["setPlaceholderStyledText"]>[0]) {
    drawn.setPlaceholderStyledText.call(this, writtenOut(chunks))
  },
  // The text an input or a text area is given by code (an initial value, a stored prompt put back, a form default).
  // Typing and pasting go through `insertText`, which is left alone: that is what a person sends.
  setEditText(this: EditBuffer, text: string) {
    drawn.setEditText.call(this, bodyText(text))
  },
  setEditTextOwned(this: EditBuffer, text: string) {
    drawn.setEditTextOwned.call(this, bodyText(text))
  },
  replaceEditText(this: EditBuffer, text: string) {
    drawn.replaceEditText.call(this, bodyText(text))
  },
  replaceEditTextOwned(this: EditBuffer, text: string) {
    drawn.replaceEditTextOwned.call(this, bodyText(text))
  },
}

const holders = new Set<Pick<CliRenderer, "once">>()

/**
 * Writes out what `bodyText` does in every text the renderer draws, from the moment it is called until `renderer` is
 * destroyed: the chunks of a `<text>` (and of code, Markdown and tables, which draw through the same text buffer), the
 * text of a code block, text drawn straight into a buffer, the placeholder of an input, and the value code puts into an input
 * or a text area (`setText`, `replaceText`, an initial value: a form default, a stored prompt put back). Every sink that
 * draws text Orbit did not write escapes it too; this is the guarantee for the one that forgot. What a person types or
 * pastes (`insertText`) is not touched, as it is what they send.
 *
 * The OpenTUI text primitives are shared by every renderer of the process, so the guard holds while any renderer that
 * asked for it lives, and the primitives are as OpenTUI made them once the last one is destroyed.
 */
export function guardRendererText(renderer: Pick<CliRenderer, "once">) {
  holders.add(renderer)
  renderer.once("destroy", () => {
    holders.delete(renderer)
    if (holders.size === 0) install(drawn)
  })
  install(guarded)
}

function install(primitives: typeof drawn) {
  TextBuffer.prototype.setText = primitives.setText
  TextBuffer.prototype.append = primitives.append
  TextBuffer.prototype.setStyledText = primitives.setStyledText
  OptimizedBuffer.prototype.drawText = primitives.drawText
  EditorView.prototype.setPlaceholderStyledText = primitives.setPlaceholderStyledText
  EditBuffer.prototype.setText = primitives.setEditText
  EditBuffer.prototype.setTextOwned = primitives.setEditTextOwned
  EditBuffer.prototype.replaceText = primitives.replaceEditText
  EditBuffer.prototype.replaceTextOwned = primitives.replaceEditTextOwned
}

function writtenOut<Chunk extends { text: string }>(chunks: Chunk[]) {
  return chunks.map((chunk, index) => ({
    ...chunk,
    // A line break written as CR LF can end one chunk and start the next, as a highlighted line comment does.
    text: bodyText(
      chunk.text.endsWith("\r") && chunks[index + 1]?.text.startsWith("\n") ? chunk.text.slice(0, -1) : chunk.text,
    ),
  }))
}

/**
 * Program output for the screen. A lone carriage return is how progress meters (`git clone`, `npm`, `curl -#`) redraw
 * a line, and the renderer draws one as a line break, so it becomes one here instead of being written out as `\x0d`.
 * Commands and approval prompts use `bodyText`, where a carriage return is an ordinary character for the shell.
 */
export function outputText(text: string) {
  return bodyText(text.replace(/\r\n?/g, "\n"))
}

/**
 * The title of the terminal window for a session: its title without control and format characters, cut to 40
 * characters. A title can come from a model or from a workflow file, and the renderer writes the title into an escape
 * sequence as it is, so a BEL in it ends the sequence early and what follows acts as one of its own.
 */
export function terminalTitle(title: string | undefined, activity?: "working" | "needs input") {
  const clean = (title ?? "").replace(/\p{C}/gu, "")
  const named = clean ? `Orbit · ${clean.length > 40 ? clean.slice(0, 37) + "…" : clean}` : "Orbit"
  return activity ? `${named} · ${activity}` : named
}

/**
 * The Mini footer's window title: written only where the terminal title is Orbit's to set (Linux), with the session
 * title cleaned by `terminalTitle` and the activity the footer reports.
 */
export function createMiniTitle(
  renderer: Pick<CliRenderer, "isDestroyed" | "setTerminalTitle">,
  platform: string,
  initial?: string,
) {
  let titled = initial
  let activity: "working" | "needs input" | undefined
  const write = () => {
    if (platform !== "linux" || renderer.isDestroyed) return
    renderer.setTerminalTitle(terminalTitle(!titled || isFallbackTitle(titled) ? undefined : titled, activity))
  }
  write()
  return {
    setTitle(title?: string) {
      titled = title
      write()
    },
    setActivity(next: "working" | "needs input" | undefined) {
      if (activity === next) return
      activity = next
      write()
    },
  }
}

export function destroyRenderer(renderer: Pick<CliRenderer, "isDestroyed" | "setTerminalTitle" | "destroy">) {
  renderer.setTerminalTitle("")
  if (renderer.isDestroyed) return
  renderer.destroy()
}
