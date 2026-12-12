import vscode from "vscode"

// Round 7, probe 6: a destructuring assignment whose target is a VS Code property.
export function raw(view: vscode.TreeView<unknown>, text: string) {
  ;({ message: view.message } = { message: text })
}
