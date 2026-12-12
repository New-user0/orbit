import vscode from "vscode"
import { noticeText, shown } from "../../../src/notify"

// `modal: false` is a notification, which draws links, so `shown` alone is not enough there; `modal: true` is a dialog.
export function raw(text: string) {
  vscode.window.showWarningMessage(shown(text), { modal: false })
}

export function notice(text: string) {
  vscode.window.showWarningMessage(noticeText(text), { modal: false })
}

export function dialog(text: string) {
  vscode.window.showWarningMessage(shown(text), { modal: true })
}
