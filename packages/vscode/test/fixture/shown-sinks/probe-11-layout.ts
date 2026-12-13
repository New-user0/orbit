import vscode from "vscode"
import { attach, diff, run, setContext, statusItem } from "../../../src/ui"
import { shown } from "../../../src/notify"

// Review round 11 of clients-ux-21 part 5: a value of ui.ts whose type closes it to what is not text (the page's
// layout, a command, a context key, a flag, a number) given raw text through a cast, `never` or `any`. Each compiles
// clean. The guard finds each by its `narrow` or `any` rule, and each function of ui.ts checks the value at run time,
// so the text reaches VS Code in none of them (the run-time rows of shown-sinks.test.ts).

/** Raw text cast to the layout, which ui.ts writes into the page's HTML as a class. */
export function layout(webview: vscode.Webview, media: vscode.Uri, text: string) {
  attach(webview, media, text as "editor")
}

/** The same, through the older assertion. */
export function command(text: string) {
  return run(<"orbit.chat.focus">text)
}

export function key(text: string) {
  return setContext(text as "orbit.untrusted", true)
}

/** A flag and a number made of text through `unknown`. */
export function flag(text: string) {
  return setContext("orbit.untrusted", text as unknown as boolean)
}

export function priority(text: string) {
  return statusItem(text as unknown as number, shown("Orbit"), "orbit.open")
}

/** `never` and `any`, which every type takes. */
export function column(left: vscode.Uri, right: vscode.Uri, text: string) {
  return diff(left, right, shown("diff"), text as never)
}

export function parsed(webview: vscode.Webview, media: vscode.Uri, text: string) {
  attach(webview, media, JSON.parse(text))
}

/** Controls: a value its type already holds, `as const`, and a key asserted where it only reads a member. */
export function controls(webview: vscode.Webview, media: vscode.Uri, editor: "editor", text: string) {
  attach(webview, media, editor as "editor" | "sidebar")
  attach(webview, media, "editor" as const)
  const sizes = { small: 1, large: 2 }
  return sizes[text as keyof typeof sizes]
}
