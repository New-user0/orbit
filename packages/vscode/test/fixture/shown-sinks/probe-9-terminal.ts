import vscode from "vscode"
import { shown } from "../../../src/notify"
import { terminal } from "../../../src/ui"

// Review round 9 of clients-ux-21 part 5: text typed into a terminal, which the guard let through while it left
// `Terminal` out as a whole type. Only ui.ts's `send` types into a terminal, and takes `Shown`.
export function probe(text: string) {
  vscode.window.activeTerminal?.sendText(text)
  const made = terminal({ name: shown("Orbit"), shellPath: "orb", cwd: "/", env: {} })
  made.sendText(text, false)
  vscode.window.terminals.forEach((each) => each.sendText(text))
  const typed = made.sendText
  return typed
}
