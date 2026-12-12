import vscode from "vscode"
import { noticeText } from "../../../src/notify"

// Two constants of one name in two functions: each is read where it is made, so the written one does not vouch for
// the raw one.
export function raw(text: string) {
  const s = text
  vscode.window.showInformationMessage(s)
}

export function written(text: string) {
  const s = noticeText(text)
  vscode.window.showInformationMessage(s)
}
