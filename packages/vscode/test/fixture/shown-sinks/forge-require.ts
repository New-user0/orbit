// VS Code loaded without its types, so no type says what is called.
export function raw(text: string) {
  const loaded = require("vscode")
  loaded.window.showWarningMessage(text)
}
