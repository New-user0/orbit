import vscode from "vscode"

// `Object.assign` sets a VS Code object's properties without an assignment.
export function raw(status: vscode.StatusBarItem, text: string) {
  Object.assign(status, { text })
}
