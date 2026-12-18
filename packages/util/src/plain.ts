// Text from a file, a run store, an imported session or a tool server is not trusted, and a clone or a server brings its
// own. It reaches a person through the command line, the terminal UI, the titles of the sessions a run opens and the
// names tools choose for themselves (MCP servers and plugins), so the escaping lives in util, where core, the CLI, the
// TUI and the runner all reach it.

/**
 * Text from a file that is not trusted yet, such as a workflow a clone brings or the run store in its `.orbit`, on one
 * line and without the characters that act on a terminal or on the text around them: control characters, as a carriage
 * return or an escape sequence could overwrite what was printed before it or set the title of the window, and format
 * characters, as a right-to-left override or a zero-width space reorder or hide text. Either could hide a command from
 * the person who is asked to look the file over, and so could a file name that holds one, as a clone can name its files
 * as it likes.
 */
export const plain = (text: string) => escaped(text.trim())

/**
 * A path or a file's name as an approval shows it, where a name must not pass for a line of Orbit's own: what `plain`
 * writes out, and also what is blank without being one space between two words. That is a run of spaces, which could
 * pad the line to where it wraps, a space at either end, which `plain` trims away, every other space, the line and
 * paragraph separators, and the characters that draw nothing (the fillers, the blank Braille pattern).
 */
export const plainPath = (text: string) =>
  text.replace(/\r?\n|[\p{C}\p{Default_Ignorable_Code_Point}\u2800]|[^\S ]|^ | $| {2,}/gu, (match) =>
    match.endsWith("\n") ? "\\n" : Array.from(match, escapedCharacter).join(""),
  )

/**
 * A line of what a run says as it goes, which names the nodes, tasks and models that a workflow, a suite or a run store
 * chose, escaped as `plain` does. A line keeps its indentation, which the lines of a team's conversation start with,
 * and takes anything that a workflow passes to `ctx.log`, which is not always text.
 */
export const progress = (line: unknown) => escaped(String(line))

export const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

/**
 * A message body, which is text a person reads in full, from a model, a tool, a stored prompt or a recap: line breaks
 * and tabs stay, so the body keeps its shape, and a carriage return alone is written out, as it would overwrite the
 * line before it. The characters that act on a terminal are written out the way `plain` does it, so an approver can
 * see that they were there: C0 controls, DEL, C1 controls (U+009B and U+009D start escape sequences on a terminal that
 * takes 8-bit controls) and the bidi controls that reorder text, such as U+202E, and the zero-width space U+200B, which a
 * terminal draws into a cell of its own when the text does not wrap, so the character after it is lost. Other format
 * characters stay, since a zero-width joiner holds an emoji sequence together.
 */
export const body = (text: string) =>
  text
    .replace(/\r\n/g, "\n")
    .replace(/[\0-\x08\x0b-\x1f\x7f-\x9f\u200b]/g, escapedCharacter)
    .replace(BIDI_CONTROLS, escapedCharacter)

/**
 * A message body as a terminal draws it, and as a stored prompt goes back into an input: what `body` writes out, and
 * also the line and paragraph separators, which the renderer draws as a space, and the word joiner and zero-width
 * no-break space, which it draws into a cell of their own, so the character after them is lost. The terminal UI draws
 * every body through it, and `SessionTransfer` stores an imported prompt and shell command through it, so the text
 * that `/rewind`, `/undo`, `/fork` or Mini's history put back in the input is the text the transcript drew.
 */
export const bodyText = (text: string) => body(text).replace(/[\u2028\u2029\u2060\ufeff]/g, escapedCharacter)

/**
 * `value` as the JSON that a command prints for programs, indented by two spaces. `JSON.stringify` escapes only U+0000 to
 * U+001F, so a string that a file or a run store holds could still carry DEL, a C1 control (U+009B and U+009D start the
 * escape sequences that ESC [ and ESC ] do, on a terminal that takes 8-bit controls) or a format character such as a
 * right-to-left override. Each of those is written as `\uXXXX`, one for every UTF-16 unit, which `JSON.parse` reads
 * back as the character it was, so a program sees the same value.
 */
export function json(value: unknown) {
  // A value with no JSON form, such as a function, has no result from `JSON.stringify` and prints as `undefined`. The
  // line breaks that remain are the indentation, because `JSON.stringify` escapes the ones inside a string.
  return `${JSON.stringify(value, null, 2)}`.replace(/\p{C}/gu, (match) => (match === "\n" ? match : units(match)))
}

/**
 * `value` as one line of JSON, for a program that reads its input line by line, as it reads `orb run --format
 * stream-json`. It writes out what `json` does, and U+2028 and U+2029 as well: `JSON.stringify` leaves those two raw,
 * and a reader written in JavaScript splits a line at either. `JSON.parse` reads the line back as the value it was
 * given.
 */
export function jsonLine(value: unknown) {
  return `${JSON.stringify(value)}`.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, (match) => units(match))
}

function units(text: string) {
  return Array.from(
    { length: text.length },
    (_, index) => `\\u${text.charCodeAt(index).toString(16).padStart(4, "0")}`,
  ).join("")
}

function escaped(text: string) {
  return text.replace(/\r?\n|[\p{C}\p{Zl}\p{Zp}]/gu, (match) => (match.endsWith("\n") ? "\\n" : escapedCharacter(match)))
}

function escapedCharacter(match: string) {
  const code = match.codePointAt(0) ?? 0
  return code < 0x100 ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u{${code.toString(16)}}`
}

/**
 * One run of a status line, which a person's own command prints: tabs become spaces, C0 controls and DEL become
 * control pictures, C1 controls become U+FFFD, and lone surrogates and format characters (a right-to-left
 * override, a zero-width space, an isolate) are written out as `plain` does. The Private Use Area stays, since
 * Powerline and Nerd Font put their glyphs there, and so does U+200D, which holds an emoji sequence together;
 * neither acts on the text around it.
 */
export function printable(text: string) {
  return text
    .replace(/\t/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, (char) => {
      const code = char.charCodeAt(0)
      if (code === 0x7f) return "␡"
      return String.fromCharCode(code < 0x20 ? 0x2400 + code : 0xfffd)
    })
    .replace(/[\p{Cs}\p{Cf}]/gu, (match) => (match === "\u200d" ? match : escapedCharacter(match)))
}
