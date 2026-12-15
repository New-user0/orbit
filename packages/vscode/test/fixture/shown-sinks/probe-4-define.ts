import vscode from "vscode"

// Round 7, probe 4: a property defined, which names no member either.
export function raw(view: vscode.TreeView<unknown>, text: string) {
  Object.defineProperty(view, "message", { value: text })
}
