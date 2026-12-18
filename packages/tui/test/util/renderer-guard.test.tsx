/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { OptimizedBuffer, RGBA, SyntaxStyle, TextBuffer, type InputRenderable, type TextareaRenderable } from "@opentui/core"
import type { JSX } from "solid-js"
import { render } from "@opentui/solid"
import { createTestRendererTimed } from "../fixture/render"
import { guardRendererText } from "../../src/util/renderer"

// sweep-m6-a-tui-frames, round 4 (class 9): the renderer's guard writes out what `bodyText` does wherever text enters
// OpenTUI, so a sink that draws text it did not write without escaping it still cannot put a control character in a cell.
// Each row draws one hostile record through a sink that escapes nothing, beside a plain record, its control.
//
// The hostile text holds what the renderer was found to draw wrong: ESC and BEL (a set-title sequence), a right-to-left
// override, a C1 CSI, the zero-width space, word joiner and zero-width no-break space (each drawn into a cell of its own,
// which costs the next character), the line and paragraph separators (drawn as a space) and a lone carriage return.
const hostile = "a\u001b]0;pwn\u0007b\u202ec\u009bd\u200be\u2028f\u2029g\u2060h\ufeffi\rj"
const written = "a\\x1b]0;pwn\\x07b\\u{202e}c\\x9bd\\u{200b}e\\u{2028}f\\u{2029}g\\u{2060}h\\u{feff}i\\x0dj"
const width = written.length + 10

// As the TUI and Mini do, the renderer is guarded before anything is drawn: a renderable takes its first text as it is made.
async function guarded(draw: () => JSX.Element) {
  const app = await createTestRendererTimed({ width, height: 6 })
  guardRendererText(app.renderer)
  await render(draw, app.renderer)
  return app
}

// Each sink draws `[<text>]` on a row of its own, so the row shows the exact width of what was drawn.
const sinks: { primitive: string; draw: (text: string) => JSX.Element }[] = [
  { primitive: "a <text> node (TextBuffer.setStyledText)", draw: (text) => <text wrapMode="none">[{text}]</text> },
  {
    primitive: "a <text> content string (TextBuffer.setStyledText)",
    draw: (text) => <text wrapMode="none" content={`[${text}]`} />,
  },
  {
    primitive: "a <code> block without a highlight (TextBuffer.setText)",
    draw: (text) => <code content={`[${text}]`} syntaxStyle={SyntaxStyle.fromStyles({})} wrapMode="none" />,
  },
  {
    primitive: "the placeholder of an <input> (EditorView.setPlaceholderStyledText)",
    draw: (text) => <input width={width} placeholder={`[${text}]`} />,
  },
]

test.each(sinks)("the guard writes out $primitive at the width it draws", async (sink) => {
  const app = await guarded(() => (
    <box flexDirection="column">
      {sink.draw(hostile)}
      <text>[plainrecord]</text>
    </box>
  ))
  try {
    const frame = await app.waitForFrame((frame) => frame.includes("[plainrecord]"))
    const rows = frame.split("\n").map((row) => row.trimEnd())
    expect(rows.join("")).not.toMatch(/\p{C}/u)
    // The closing bracket sits right after the written-out text: the row measures what it draws.
    expect(rows).toContain(`[${written}]`)
    expect(rows).toContain("[plainrecord]")
  } finally {
    app.renderer.destroy()
  }
})

test("the guard writes out text drawn straight into a buffer (OptimizedBuffer.drawText)", async () => {
  const app = await guarded(() => (
    <box
      height={2}
      renderAfter={(buffer: OptimizedBuffer) => {
        buffer.drawText(`[${hostile}]`, 0, 0, RGBA.fromValues(1, 1, 1, 1))
        buffer.drawText("[plainrecord]", 0, 1, RGBA.fromValues(1, 1, 1, 1))
      }}
    />
  ))
  try {
    const frame = await app.waitForFrame((frame) => frame.includes("[plainrecord]"))
    const rows = frame.split("\n").map((row) => row.trimEnd())
    expect(rows.join("")).not.toMatch(/\p{C}/u)
    expect(rows).toContain(`[${written}]`)
  } finally {
    app.renderer.destroy()
  }
})

test("the guard writes out text appended to a text buffer (TextBuffer.append)", async () => {
  const app = await guarded(() => <text>idle</text>)
  const buffer = TextBuffer.create("unicode")
  try {
    buffer.append("[plainrecord]")
    buffer.append(hostile)
    expect(buffer.getPlainText()).toBe(`[plainrecord]${written}`)
  } finally {
    buffer.destroy()
    app.renderer.destroy()
  }
})

// A highlighted line comment of a file with CR LF line breaks ends its chunk with the CR, and the LF starts the next.
test("the guard keeps a CR LF line break that two chunks share as one line break", async () => {
  const app = await guarded(() => (
    <text>
      <span>{"// one\r"}</span>
      <span>{"\ntwo\r\nthree"}</span>
    </text>
  ))
  try {
    const frame = await app.waitForFrame((frame) => frame.includes("three"))
    expect(frame).not.toContain("\\x0d")
    expect(
      frame
        .split("\n")
        .map((row) => row.trimEnd())
        .slice(0, 3),
    ).toEqual(["// one", "two", "three"])
  } finally {
    app.renderer.destroy()
  }
})

// Only a CR that ends one chunk while the next starts with an LF is half of a line break: a chunk that merely ends where
// the next begins with a line break keeps its last character, and a CR before anything else is written out.
test("the guard drops a chunk's last character only for a CR that the next chunk's LF completes", async () => {
  const app = await guarded(() => (
    <box flexDirection="column">
      <text>
        <span>{"keep"}</span>
        <span>{"\nnext"}</span>
      </text>
      <text>
        <span>{"lone\r"}</span>
        <span>{"after"}</span>
      </text>
    </box>
  ))
  try {
    const frame = await app.waitForFrame((frame) => frame.includes("after"))
    const rows = frame.split("\n").map((row) => row.trimEnd())
    expect(rows.slice(0, 3)).toEqual(["keep", "next", "lone\\x0dafter"])
  } finally {
    app.renderer.destroy()
  }
})

test("the guard writes out a CR that ends the last chunk, where no LF follows it", async () => {
  const app = await guarded(() => (
    <text>
      <span>{"first"}</span>
      <span>{"last\r"}</span>
    </text>
  ))
  try {
    const frame = await app.waitForFrame((frame) => frame.includes("last"))
    expect(frame.split("\n")[0].trimEnd()).toBe("firstlast\\x0d")
  } finally {
    app.renderer.destroy()
  }
})

// The value of an input or a text area is what Enter sends, not a drawn text, so the guard leaves it as it was given
// (round 6 of sweep-m6-a-tui-frames): what the person typed, pasted or wrote before is put back byte for byte, and code that
// puts text there from a source the person did not write writes it out itself (test/value-sources.test.ts lists each
// call). Each row gives a value through one primitive, beside a plain record, and reads back exactly what it gave.
// Mutation: guard `EditBuffer.setText` (or `setTextOwned`, `replaceText`, `replaceTextOwned`) and its rows fail.
type Ref = (area: TextareaRenderable) => void
const own = "shalom\u200fworld\u200bzero\u2028line"
const values: {
  entry: string
  draw: (text: string, ref: Ref) => JSX.Element
  later?: (area: TextareaRenderable, text: string) => void
}[] = [
  {
    entry: "a text area's initial value",
    draw: (text, ref) => <textarea ref={ref} width={width} initialValue={text} />,
  },
  {
    entry: "a text area's setText (a prompt put back from history)",
    draw: (_, ref) => <textarea ref={ref} width={width} />,
    later: (area, text) => area.setText(text),
  },
  {
    entry: "a text area's replaceText",
    draw: (_, ref) => <textarea ref={ref} width={width} />,
    later: (area, text) => area.editBuffer.replaceText(text),
  },
  {
    entry: "an edit buffer's setTextOwned",
    draw: (_, ref) => <textarea ref={ref} width={width} />,
    later: (area, text) => area.editBuffer.setTextOwned(text),
  },
  {
    entry: "an edit buffer's replaceTextOwned",
    draw: (_, ref) => <textarea ref={ref} width={width} />,
    later: (area, text) => area.editBuffer.replaceTextOwned(text),
  },
  {
    entry: "a text area's insertText (typing and pasting)",
    draw: (_, ref) => <textarea ref={ref} width={width} />,
    later: (area, text) => area.insertText(text),
  },
]

test.each(values)("the guard leaves $entry as it was given", async (value) => {
  let area: TextareaRenderable | undefined
  const app = await guarded(() => (
    <box flexDirection="column">
      {value.draw(own, (item) => (area = item))}
      <text>[plainrecord]</text>
    </box>
  ))
  try {
    await app.waitForFrame((frame) => frame.includes("[plainrecord]"))
    if (area) value.later?.(area, own)
    await app.waitFor(() => area?.plainText.includes("zero") === true)
    expect(area?.plainText).toBe(own)
  } finally {
    app.renderer.destroy()
  }
})

// An input is one line: it takes a line separator as the line break it is, so its row gives no separator.
test("the guard leaves an input's value as it was given", async () => {
  const line = "shalom\u200fworld\u200bzero"
  let input: InputRenderable | undefined
  const app = await guarded(() => <input ref={(item: InputRenderable) => (input = item)} width={width} value={line} />)
  try {
    await app.waitFor(() => input?.value.includes("zero") === true)
    expect(input?.value).toBe(line)
  } finally {
    app.renderer.destroy()
  }
})

// The text primitives are the process's, shared by every renderer: the guard lasts while any renderer that asked for it
// lives, and OpenTUI's own primitives are back once the last is destroyed, so a later renderer draws as OpenTUI does.
test("the guard holds until the last renderer that asked for it is destroyed", async () => {
  const draw = (buffer: TextBuffer) => {
    buffer.setText(hostile)
    return buffer.getPlainText()
  }
  const first = await guarded(() => <text>first</text>)
  const second = await guarded(() => <text>second</text>)
  const buffer = TextBuffer.create("unicode")
  try {
    first.renderer.destroy()
    expect(draw(buffer)).toBe(written)
    second.renderer.destroy()
    expect(draw(buffer)).toContain("\u001b]0;pwn\u0007")
  } finally {
    buffer.destroy()
    first.renderer.destroy()
    second.renderer.destroy()
  }
})
