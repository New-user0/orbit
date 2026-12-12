import vscode from "vscode"

// A variable that is assigned again holds whatever was assigned last.
export function raw(text: string) {
  let x = "ok"
  x = text
  vscode.window.showInformationMessage(x)
}
