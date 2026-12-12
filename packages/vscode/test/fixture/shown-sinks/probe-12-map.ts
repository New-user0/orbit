import vscode from "vscode"
import { shown, shownMessage } from "../../../src/notify"
import { choose, pick, pickMany, post, trees } from "../../../src/ui"
import type { Model } from "../../../src/protocol"

// Review round 12 of clients-ux-21 part 5: a list that brings its own iteration, handed to a function of ui.ts. The
// round-11 check read a list's entries through the list's own `map`, so a `map` that answers the list itself or raw
// text handed VS Code what it answered, unread. Each shape compiles clean and needs no cast. The run-time check now
// walks a structured clone of the list by its length and indexes (coordinator decision of 12 December, after review
// round 12): a list with a function of its own or a Proxy cannot be cloned and is refused, and a subclass of `Array`
// is cloned into a plain list. shown-sinks.test.ts runs each shape through each sink below.

/** A list whose own `map`, set by `Object.assign`, answers `answer`, or the list itself. */
export function ownMap<T>(entries: T[], answer?: unknown[]) {
  const list: T[] = Object.assign(entries, { map: () => answer ?? list })
  return list
}

/** A Proxy of the list whose `get` trap answers a `map` that answers `answer`, or the Proxy itself. */
export function trapped<T>(entries: T[], answer?: unknown[]) {
  const list: T[] = new Proxy(entries, {
    get: (target, key) => (key === "map" ? () => answer ?? list : target[key as keyof T[]]),
  })
  return list
}

/** A subclass of `Array` whose `map` answers `answer`, or the list itself. */
export function listed<T>(entries: T[], answer?: unknown[]) {
  const list = new Listed<T>().answering(answer)
  list.push(...entries)
  return list
}

// Its answer is a `#` field, which no clone copies, and its methods live on the class, not on the list.
class Listed<T> extends Array<T> {
  #answer: unknown[] | undefined
  answering(answer?: unknown[]) {
    this.#answer = answer
    return this
  }
  override map<U>(): U[] {
    return (this.#answer ?? this) as U[]
  }
}

export type Shape = <T>(entries: T[], answer?: unknown[]) => T[]

/** The models of a message, raw, in a list whose `map` answers the list itself. */
export function posted(webview: vscode.Webview, shape: Shape, text: string) {
  return post(
    webview,
    shownMessage({ type: "models", models: shape<Model>([{ providerID: text, id: text, name: text }]) }),
  )
}

/** Words written out, in a list whose `map` answers raw text. */
export function chosen(shape: Shape, text: string) {
  return choose(shape([shown("one")], [text]), {})
}

/** Items written out, in a list whose `map` answers items of raw text. */
export function picked(shape: Shape, text: string) {
  return pick(shape([{ label: shown("one") }], [{ label: text, detail: text }]), {})
}

export function pickedMany(shape: Shape, text: string) {
  return pickMany(shape([{ label: shown("one") }], [{ label: text, detail: text }]), {})
}

/** An item's buttons written out, in a list whose `map` answers a button of raw text. */
export function buttoned(shape: Shape, text: string) {
  const buttons = shape([{ icon: "gear", tooltip: shown("tip") }], [{ iconPath: "gear", tooltip: text }])
  return pick([{ label: shown("one"), buttons }], {})
}

/** The Runs views' IDs, in a list whose `map` answers raw text in place of the views. */
export function viewed(context: vscode.ExtensionContext, shape: Shape, text: string) {
  return trees(context, shape(["orbit.runs"], [text]), {
    onDidChange: () => new vscode.Disposable(() => {}),
    item: () => ({ label: shown("run"), expandable: false }),
    children: async () => [],
  })
}
