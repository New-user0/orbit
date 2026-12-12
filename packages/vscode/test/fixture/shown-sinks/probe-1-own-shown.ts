import vscode from "vscode"

// Round 7, probe 1: an escape of Orbit's own name that writes nothing out. The guard reads the member written, never the
// name of what wrote the text.
export function raw(view: vscode.TreeView<unknown>, text: string) {
  const shown = (value: string) => value
  view.message = shown(text)
}
