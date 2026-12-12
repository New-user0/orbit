import vscode from "vscode"
import { noticeText, shown } from "../../../src/notify"

// `modal: false` is a notification, which draws links, and `modal: true` a dialog. Each is VS Code's own call outside
// ui.ts, so each is found whatever its text; ui.ts's `warn` takes only `noticeText`'s text and `dialog` only `shown`'s.
export function raw(text: string) {
  vscode.window.showWarningMessage(shown(text), { modal: false })
}

export function notice(text: string) {
  vscode.window.showWarningMessage(noticeText(text), { modal: false })
}

export function dialog(text: string) {
  vscode.window.showWarningMessage(shown(text), { modal: true })
}
