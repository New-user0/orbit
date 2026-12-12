import vscode from "vscode"
import { shown } from "../../../src/notify"
import { terminal } from "../../../src/ui"

// Review round 9 of clients-ux-21 part 5: text typed into a terminal, which the guard let through while it left
// `Terminal` out as a whole type. No file types into a terminal, ui.ts included: a shell would run the text, so the
// extension starts the program it found as the terminal's own process instead (class 10, manifest.test.ts).
export function probe(text: string) {
  vscode.window.activeTerminal?.sendText(text)
  const made = terminal({ name: shown("Orbit"), shellPath: "orb", cwd: "/", env: {} })
  made.sendText(text, false)
  vscode.window.terminals.forEach((each) => each.sendText(text))
  const typed = made.sendText
  return typed
}
