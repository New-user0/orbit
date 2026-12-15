import vscode from "vscode"

// A literal of another scope does not vouch for a parameter of the same name.
export function fixed() {
  const label = "Open"
  return label
}

export function raw(label: string) {
  vscode.window.showInformationMessage(label)
}
