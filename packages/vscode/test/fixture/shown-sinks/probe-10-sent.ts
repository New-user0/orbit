import { Posted } from "../../../src/notify"
import type { Model } from "../../../src/protocol"

// Review round 10 of clients-ux-21 part 5: three shapes that compile clean, each followed by `post(webview, posted)`,
// that change a message after `shownMessage` wrote it out rather than hand VS Code raw text. The guard finds each by
// its `sent` rule; shown-sinks.test.ts also runs each, then posts, against the run-time half: the frozen copy `sent()`
// answers and the frozen prototype make each throw, and `post` checks whatever a `Posted` answers before VS Code gets
// it.

/** Raw text assigned onto the item `sent()` answers. */
export function assignItem(posted: Posted, text: string) {
  const message = posted.sent()
  if (message?.type === "item") Object.assign(message.item, { text })
}

/** A model named by raw text pushed onto the list `sent()` answers, through a cast to a list that can change. */
export function pushModel(posted: Posted, text: string) {
  const message = posted.sent()
  if (message?.type === "models") (message.models as Model[]).push({ providerID: text, id: text, name: text })
}

/** `sent` replaced on the prototype by one that answers raw text. */
export function patchSent(_: Posted, text: string) {
  Posted.prototype.sent = (() => ({ type: "title", title: text })) as typeof Posted.prototype.sent
}
