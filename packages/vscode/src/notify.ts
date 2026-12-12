import { body, plain } from "@orbit/flow/plain"
import type { Item, ToView } from "./protocol.js"

// Text that went through the one escape (class 9). Each brand's key is a symbol only this file declares, and only the
// escapes below make a value of these types. `src/ui.ts`, the only file that hands text to VS Code, takes nothing else
// where VS Code shows text, and `packages/vscode/test/shown-sinks.test.ts` fails when any other file names a brand or
// makes one some other way.
declare const line: unique symbol
declare const link: unique symbol
declare const post: unique symbol
/** Text `shown` wrote out. */
export type Shown = string & { readonly [line]: true }
/** Text `noticeText` wrote out, which no notification draws as a link. */
export type Notice = Shown & { readonly [link]: true }

// Set once, by `Posted`'s static block, the only code that can call its constructor; declared first, since the block runs
// as the class is defined.
let written: (message: ToView) => Posted

/**
 * A message for the chat webview whose every string `shownMessage` wrote out. It is an instance, not a marked object:
 * its constructor is private, so only `shownMessage` makes one, and the message is a `#` field, which a spread or a
 * literal does not copy. So `{ ...posted, title }` is a plain object the typecheck refuses where a `Posted` is taken.
 * The types stop a mistake in Orbit's own code, and the check at the sink stops any data that reaches it: `post` in
 * ui.ts hands VS Code what `checkedMessage` makes of whatever `sent()` answers (`checkedMessage` says what is in
 * scope). Besides, the instance, the class and its prototype are frozen, and `sent()` answers a frozen copy, so a write
 * onto any of them throws.
 */
export class Posted {
  readonly #message: unknown
  private constructor(message: unknown) {
    this.#message = message
    Object.freeze(this)
  }
  static {
    written = (message) => new Posted(checked(message))
    Object.freeze(this.prototype)
    Object.freeze(this)
  }
  /**
   * A frozen copy of the message, written out, or undefined when it was not plain data. It is marked, so ui.ts may hand
   * it on whole; no function takes it.
   */
  sent() {
    return checked(this.#message) as (ToView & { readonly [post]: true }) | undefined
  }
}

/**
 * The one escape for text the extension hands to VS Code or to the chat webview (class 9). A server, a model, a tool
 * server, a run store or a file chose most of it, so its control and format characters are written out: ESC and the
 * C1 controls (U+009B opens an escape sequence too) would act on the text, and a bidi control such as U+202E would
 * reorder what the person reads. A `line` (a title, a label, a placeholder, a notification) is put on one line by
 * `plain`; `lines` (a dialog's detail, a document, a log line, the chat's text) keeps its line breaks and tabs, as
 * `body` does. Both are idempotent, so text written out already passes unchanged, and so does Orbit's own fixed text.
 */
export function shown(text: string, shape?: "line" | "lines"): Shown
export function shown(text: string | undefined, shape?: "line" | "lines"): Shown | undefined
export function shown(text: string | undefined, shape: "line" | "lines" = "line") {
  if (text === undefined) return undefined
  return (shape === "line" ? plain(text) : body(text)) as Shown
}

/**
 * A message for the chat webview with every string in it written out as `shown` writes `lines`. The webview draws text
 * only through `textContent`, so no markup forms, and this keeps control and format characters out of what it draws.
 * It writes out a structured clone of the message, as `checkedMessage` does, so a message that is not plain data is
 * never sent. Keys, numbers and booleans pass as they are.
 */
export function shownMessage(message: ToView) {
  return written(message)
}

/**
 * The check `post` in ui.ts makes of what it hands the webview, whatever it was handed: a copy of `message` with every
 * string the escape would change written out, and `report` told the path to each such string (`.item.text`,
 * `.models[0].id`); or undefined when `message` is not plain data, and `post` sends nothing. A message `shownMessage`
 * wrote comes back equal to itself, and nothing is reported.
 *
 * What the check is for (class 9; coordinator decision of 12 December, after review round 12 of clients-ux-21 part 5):
 * untrusted text arrives as data, such as a server's answer, a decoded protocol message, a file, a model's output or a
 * stored title. Data carries no method, getter, Proxy or prototype, and the check takes them away anyway: it walks a
 * structured clone of what it was handed, never the value itself, by length, index and own key, and calls no method of
 * it. So a list with its own `map`, a Proxy or a subclass of `Array` is either cloned into plain data and written out,
 * or refused; a function anywhere in the message (a `toJSON` among them) fails the clone, so VS Code serialises only
 * what was checked. The types and the source guard stop a mistake in Orbit's own code. Code inside the extension that
 * sets out to defeat the check is out of scope, since it could as well delete the check.
 */
export function checkedMessage(message: ToView | undefined, report: (field: string) => void) {
  return checked(message, report) as (ToView & { readonly [post]: true }) | undefined
}

// `deep` of a structured clone of `value`, or undefined when `value` cannot be cloned.
function checked(value: unknown, report?: (field: string) => void) {
  const clone = cloned(value)
  return clone && deep(clone.value, report)
}

// A structured clone of `value`, which has no method, getter, Proxy or class of its own; undefined when `value` holds
// what cannot be cloned (a function, a Proxy, a symbol).
function cloned(value: unknown) {
  try {
    return { value: structuredClone(value) }
  } catch {
    return undefined
  }
}

// A frozen copy of a structured clone, made of strings written out, numbers, booleans, null, lists and plain objects.
// It reads a list by its length and indexes, and an object by its own keys, so it calls nothing the value holds.
function deep(value: unknown, report?: (field: string) => void, field = ""): unknown {
  if (typeof value === "string") {
    const text = shown(value, "lines")
    if (text !== value) report?.(field)
    return text
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value
  if (Array.isArray(value))
    return Object.freeze(
      Array.from({ length: value.length }, (_, index) => deep(value[index], report, `${field}[${index}]`)),
    )
  if (typeof value !== "object") return undefined
  const record = value as Record<string, unknown>
  return Object.freeze(
    Object.fromEntries(Object.keys(record).map((key) => [key, deep(record[key], report, `${field}.${key}`)])),
  )
}

/**
 * Text as a VS Code notification shows it: `shown` on one line, and every bracket, parenthesis and backtick gets a
 * backslash before it. A notification draws `[label](target)` as a link, and a `command:` target runs that command
 * when clicked, so no link, command link or code span can form (class 9).
 */
export function noticeText(text: string) {
  return shown(text).replace(/[[\]()`]/g, "\\$&") as Notice
}

/**
 * Whether Orbit should speak up in the editor. A notice shows only when the person turned notices on and cannot see the
 * chat: its panel is hidden, or the window is in the background. The texts are fixed. They carry no session title and no
 * tool input, because those come from the model and from files.
 */
export function notice(input: {
  event: "permission" | "done"
  enabled: boolean
  panelVisible: boolean
  windowFocused: boolean
}): { level: "warning" | "info"; text: string } | undefined {
  if (!input.enabled) return
  if (input.panelVisible && input.windowFocused) return
  return input.event === "permission"
    ? { level: "warning", text: "Orbit needs your review" }
    : { level: "info", text: "Orbit finished" }
}

/**
 * Decides which events earn a notice, so each fires once. A pending permission notices the first time its id is seen,
 * however often the item is updated. The end of a busy period notices; the first idle report after connecting does
 * not, because it is not the end of anything, and neither does the state read after a reconnect (`read`): only the
 * event that ends a run says it finished.
 */
export function createNoticeTracker() {
  const noticed = new Set<string>()
  let busy = false
  return {
    permission(item: Pick<Extract<Item, { type: "permission" }>, "id" | "status">): "permission" | undefined {
      if (item.status !== "pending" || noticed.has(item.id)) return
      noticed.add(item.id)
      return "permission"
    },
    busy(next: boolean, read = false): "done" | undefined {
      const ended = busy && !next && !read
      busy = next
      return ended ? "done" : undefined
    },
  }
}
