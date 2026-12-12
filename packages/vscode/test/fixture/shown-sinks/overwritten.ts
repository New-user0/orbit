import vscode from "vscode"
import { noticeText } from "../../../src/notify"

// Two constants of one name in two functions. Both call VS Code outside ui.ts, so both are found, whatever their names
// hold.
export function raw(text: string) {
  const s = text
  vscode.window.showInformationMessage(s)
}

export function written(text: string) {
  const s = noticeText(text)
  vscode.window.showInformationMessage(s)
}
