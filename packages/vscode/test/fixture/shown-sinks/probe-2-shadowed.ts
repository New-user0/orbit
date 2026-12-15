import vscode from "vscode"

// Round 7, probe 2: a parameter that shadows the escape's name.
export function raw(view: vscode.TreeView<unknown>, text: string, noticeText: (value: string) => string) {
  view.message = noticeText(text)
}
