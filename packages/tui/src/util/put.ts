import type { EditBufferRenderable, TextareaRenderable } from "@opentui/core"
import { bodyText } from "./renderer"

/**
 * The only place that changes what an input, a text area or an edit buffer holds (class 9). An editable value is what
 * Enter sends, so the renderer's guard leaves it alone, and the caller says whose text it puts:
 *
 * - `putOwn`: the person wrote it (typed, pasted, history, the stash, a draft, a failed send, their editor), or Orbit did
 *   (a label, an empty field). It is put byte for byte.
 * - `putForeign`: a folder, a server, a plugin, a model or another client chose it. It is written out with `bodyText`
 *   first, so the field never holds a control, bidi or format character the person did not put there.
 *
 * `test/value-sources.test.ts` asks the TypeScript checker for every call and assignment that resolves to a member of
 * OpenTUI's editable types that takes text in, and fails for one outside this file.
 */
export type Area = Pick<EditBufferRenderable, "setText" | "insertText" | "deleteRange">
export type Field = { value: string }
export type Where =
  // Replaces everything the field holds.
  | "set"
  // Inserts at the cursor.
  | "insert"
  // Replaces a range (start line, start column, end line, end column) with the text; an empty text deletes it.
  | { replace: Parameters<Area["deleteRange"]> }

/** What a forwarder takes from its caller: `putOwn` or `putForeign`. */
export type Put = (target: Area, text: string, where?: Where) => void

export function putOwn(target: Area, text: string, where?: Where): void
export function putOwn(target: Field, text: string, where: "value"): void
export function putOwn(target: Area | Field, text: string, where: Where | "value" = "set") {
  if (where === "value") {
    ;(target as Field).value = text
    return
  }
  const area = target as Area
  if (where === "set") return area.setText(text)
  if (where === "insert") return area.insertText(text)
  area.deleteRange(...where.replace)
  if (text) area.insertText(text)
}

export function putForeign(target: Area, text: string, where?: Where) {
  putOwn(target, bodyText(text), where)
}

/**
 * Runs `before` ahead of every change to the text area's content, so the prompt can end a Vim selection first: `true`
 * ahead of one that replaces the content (`setText`, `clear`), `false` ahead of an insert.
 */
export function beforePut(target: TextareaRenderable, before: (replacing: boolean) => void) {
  const setText = target.setText.bind(target)
  const clear = target.clear.bind(target)
  const insertText = target.insertText.bind(target)
  Object.assign(target, {
    setText: (text: string) => {
      before(true)
      setText(text)
    },
    clear: () => {
      before(true)
      clear()
    },
    insertText: (text: string) => {
      before(false)
      insertText(text)
    },
  })
}
