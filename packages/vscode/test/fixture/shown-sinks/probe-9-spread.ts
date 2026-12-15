import vscode from "vscode"
import { Posted, shownMessage } from "../../../src/notify"
import { post } from "../../../src/ui"

// Review round 9 of clients-ux-21 part 5: a message written out by `shownMessage`, spread with one string overridden by
// raw text. `Posted` is a class whose constructor is private and whose message is a `#` field, so a spread, a literal or
// a look-alike is a plain object and not a `Posted`, and nothing outside notify.ts makes one. Each line after a
// directive must fail: if one compiles, its directive is unused, and the package's typecheck and shown-sinks.test.ts
// fail.
export function probe(webview: vscode.Webview, text: string) {
  const title = shownMessage({ type: "title", title: "x" })
  // @ts-expect-error a spread of a Posted with a raw string over one of its fields is not a Posted
  void post(webview, { ...title, title: text })
  const note = shownMessage({ type: "item", item: { type: "note", id: "n", text: "x", tone: "muted" } })
  // @ts-expect-error nor is one with a raw item nested over its own
  void post(webview, { ...note, item: { type: "note", id: "n", text, tone: "error" } })
  // @ts-expect-error nor a spread with nothing over it
  void post(webview, { ...title })
  // @ts-expect-error nor a copy whose `sent` answers a written-out message merged with raw text, typed as one
  void post(webview, { ...title, sent: () => Object.assign(title.sent()!, { title: text }) })
  // @ts-expect-error only notify.ts constructs a Posted
  void post(webview, new Posted({ type: "title", title: text }))
}

// @ts-expect-error a Posted cannot be extended, so no subclass stands in for one
export class Forged extends Posted {}
