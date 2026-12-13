import vscode from "vscode"
import { shownMessage } from "../../../src/notify"
import { post } from "../../../src/ui"

// Review round 9 of clients-ux-21 part 5: shapes past the typecheck. `Object.assign` answers the intersection of what it
// is given, so a merge with a Posted types as one; a cast and `any` take any type. The guard finds each. At run time
// none of them changes what `post` sends: a plain object has no `sent()`, and an assignment onto a Posted adds a
// property its `#` field does not read.
export function probe(webview: vscode.Webview, text: string) {
  const posted = shownMessage({ type: "title", title: "x" })
  void post(webview, Object.assign({}, posted, { title: text }))
  void post(webview, Object.assign(posted, { title: text }))
  void post(webview, { type: "title", title: text } as unknown as Parameters<typeof post>[1])
  void post(webview, JSON.parse(text))
}
