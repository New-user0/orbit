import vscode from "vscode"

// A compound assignment hands VS Code its right side.
export function raw(status: vscode.StatusBarItem, text: string) {
  status.text += text
  status.tooltip ||= text
  status.name ??= text
}
